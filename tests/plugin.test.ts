import type { App, PluginManifest } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import S3SyncPlugin from '../src/main';
import { defaultSettings, SettingsTab } from '../src/settings';
import * as crypto from '../src/crypto/aes';
import { encodeSyncKey } from '../src/sync/syncKey';
import type { SyncResult } from '../src/types';
import { commands, intervalRegistered, notices, settings } from './fixtures/obsidian';

vi.mock('obsidian', async () => import('./fixtures/obsidian'));
const { sync, cleanup, engine } = vi.hoisted(() => ({ sync: vi.fn(), cleanup: vi.fn(), engine: vi.fn() }));
vi.mock('../src/sync/engine', () => ({
  SyncEngine: class { sync = sync; cleanup = cleanup; constructor(options: unknown) { engine(options); } },
}));

const key = crypto.toBase64(new Uint8Array(32).fill(17));
const config = { ...defaultSettings(false), bucket: 'bucket', accessKeyId: 'id', secretAccessKey: 'secret', encryptionKey: key };
const result: SyncResult = { status: 'up-to-date', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0,
  needsReload: false, skippedUnsafePaths: [], skippedOversizedPaths: [] };

beforeEach(() => {
  settings.length = notices.length = 0;
  commands.clear();
  vi.clearAllMocks();
  sync.mockResolvedValue(result);
  cleanup.mockResolvedValue(result);
  vi.stubGlobal('window', { setInterval: vi.fn(() => 11), clearInterval: vi.fn(), clearTimeout: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

function showSettings(encryptionKey = key) {
  const plugin = {
    settings: { ...config, encryptionKey }, manifest: { id: 'self' },
    updateSettings: vi.fn(async () => {}), testConnection: vi.fn(async () => {}), syncNow: vi.fn(async () => {}),
    report: vi.fn((_task: Promise<unknown>) => {}),
  };
  const app = { vault: { configDir: '.obsidian' } } as App;
  new SettingsTab(app, plugin as unknown as S3SyncPlugin).display();
  return plugin;
}

const row = (name: string) => settings.find(s => s.name === name)!;
const click = (name: string) => {
  const button = settings.flatMap(s => s.controls).reverse().find(c => c.label === name);
  expect(button?.click).toBeTypeOf('function');
  button!.click!();
};

describe('Obsidian settings controls', () => {
  it('applies platform size defaults, accepts a custom limit and groups settings with accessible headings', async () => {
    expect(defaultSettings(true).maxFileSizeMB).toBe(100);
    expect(defaultSettings(false).maxFileSizeMB).toBe(0);
    const plugin = showSettings();
    expect(settings.filter(s => s.heading).map(s => s.name)).toEqual(['S3 连接', '端到端加密 · E2EE', '设备配对 · Sync Key', '同步行为']);
    const input = row('单文件大小上限（MB）').controls[0].inputEl;
    input.value = '0.5';
    input.dispatchEvent(new Event('change'));
    expect(plugin.updateSettings).toHaveBeenCalledWith({ maxFileSizeMB: 0.5 });
  });

  it('updates the HTTP warning as the endpoint is edited', () => {
    showSettings();
    const setting = row('服务地址 · Endpoint');
    const input = setting.controls[0].inputEl;
    for (const [endpoint, warn] of [
      ['http://minio.example.org', true], ['http://10.storage.example.org', true], ['http://172.32.0.1', true],
      ['https://minio.example.org', false], ['http://localhost:9000', false], ['http://10.0.0.8', false],
      ['http://192.168.1.8', false], ['http://172.31.0.8', false], ['http://[::1]', false], ['http://[fd00::8]', false],
      ['http://[fc::8]', true], ['http://[::ffff:192.168.1.8]', false], ['http://[::ffff:8.8.8.8]', true],
    ] as const) {
      input.value = endpoint;
      input.dispatchEvent(new Event('input'));
      expect(setting.desc.includes('明文 HTTP'), endpoint).toBe(warn);
    }
  });

  it('displays the passphrase minimum and rejects short input before changing the key', async () => {
    const plugin = showSettings();
    const pass = row('通过口令派生密钥');
    expect(pass.desc).toContain('8 个字符');
    pass.controls[0].inputEl.value = '1234567';
    click('派生密钥');
    await expect(plugin.report.mock.calls.at(-1)![0]).rejects.toThrow(/8 个字符/);
    expect(plugin.updateSettings).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'confirm', 'unchanged'] as const)('imports keys with the expected replacement choice (%s)', async choice => {
    const plugin = showSettings();
    const encryptionKey = choice === 'unchanged' ? key : crypto.toBase64(new Uint8Array(32).fill(42));
    const incoming = { ...config, bucket: 'other', encryptionKey };
    row('导入同步密钥').controls[0].inputEl.value = await encodeSyncKey(incoming, false);
    click('导入同步密钥');
    const task = plugin.report.mock.calls.at(-1)![0];
    if (choice !== 'unchanged') {
      await vi.waitFor(() => expect(settings.some(s => s.controls.some(c => c.label === '替换密钥'))).toBe(true));
      expect(plugin.updateSettings).not.toHaveBeenCalled();
      click(choice === 'confirm' ? '替换密钥' : '取消');
    }
    await task;
    if (choice === 'cancel') {
      expect(plugin.updateSettings).not.toHaveBeenCalled();
      expect(plugin.testConnection).not.toHaveBeenCalled();
      expect(plugin.syncNow).not.toHaveBeenCalled();
    } else {
      expect(plugin.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'other', encryptionKey }));
      expect(plugin.syncNow).toHaveBeenCalledWith(true);
    }
  });
});

async function loadPlugin(dir?: string) {
  const adapter = { exists: vi.fn(async () => false), writeBinary: vi.fn(), remove: vi.fn() };
  const app = { vault: { configDir: 'custom-config', adapter, on: vi.fn() },
    workspace: { onLayoutReady: (callback: () => void) => callback() } };
  const plugin = new S3SyncPlugin(app as unknown as App, { id: 'self', dir } as PluginManifest);
  await plugin.onload();
  await plugin.updateSettings(config);
  return { plugin, adapter };
}

describe('Obsidian plugin lifecycle', () => {
  it.each([['install/plugins/custom', 'install/plugins/custom'], [undefined, '.obsidian/plugins/self'],
    ['', '.obsidian/plugins/self']] as const)(
    'uses the manifest directory or plugin ID fallback (%s)', async (dir, expected) => {
      const { plugin, adapter } = await loadPlugin(dir);
      expect(adapter.writeBinary).toHaveBeenCalledWith(expected + '/data.json', expect.any(ArrayBuffer));
      await plugin.syncNow();
      expect(engine).toHaveBeenCalledWith(expect.objectContaining({ pluginDir: expected }));
    });

  it('registers the timer, sets the abort signal and clears the key cache on unload', async () => {
    const { plugin } = await loadPlugin();
    await plugin.updateSettings({ autoSync: 'interval' });
    expect(intervalRegistered).toHaveBeenCalledWith(11);
    let finish!: (result: SyncResult) => void;
    sync.mockImplementationOnce(() => new Promise<SyncResult>(resolve => { finish = resolve; }));
    const running = plugin.syncNow();
    const { isAborted } = engine.mock.calls[0][0];
    expect(isAborted()).toBe(false);
    const clear = vi.spyOn(crypto, 'clearCryptoKeyCache');
    plugin.onunload();
    expect(clear).toHaveBeenCalledOnce();
    expect(isAborted()).toBe(true);
    expect(window.clearInterval).toHaveBeenCalledWith(11);
    finish(result);
    await running;
    expect(notices).toEqual([]);
  });

  it('summarizes both skip categories once, including during background sync', async () => {
    const { plugin } = await loadPlugin();
    sync.mockResolvedValueOnce({ ...result, skippedUnsafePaths: ['Icon\r', 'a:b', 'NUL'], skippedOversizedPaths: ['large.bin'] });
    await plugin.syncNow(false, false);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('名称不兼容 3 项（Icon\\r、a:b 等）');
    expect(notices[0]).toContain('超过大小限制 1 项（large.bin）');
  });

  it('waits for sync before running explicit zero-grace cleanup and rejects the command in pull-only mode', async () => {
    const { plugin } = await loadPlugin();
    let finish!: (result: SyncResult) => void;
    sync.mockImplementationOnce(() => new Promise<SyncResult>(resolve => { finish = resolve; }));
    const running = plugin.syncNow();
    const command = commands.get('clean-remote-history')!;
    command();
    expect(cleanup).not.toHaveBeenCalled();
    finish(result);
    await running;
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    expect(engine.mock.calls.at(-1)![0]).toMatchObject({ gcGraceMs: 0 });
    expect(sync).toHaveBeenCalledOnce();
    expect(notices).toContain('远端历史对象清理完成');
    await plugin.updateSettings({ syncMode: 'pull-only' });
    command();
    await vi.waitFor(() => expect(notices.at(-1)).toMatch(/仅拉取模式/));
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
