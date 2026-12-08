import type { App, PluginManifest } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import S3SyncPlugin from '../src/main';
import { defaultSettings, SettingsTab } from '../src/settings';
import * as crypto from '../src/crypto/aes';
import { encodeSyncKey } from '../src/sync/syncKey';
import type { PluginSettings, SyncResult } from '../src/types';
import { parentPath } from '../src/utils/path';
import { commands, intervalRegistered, notices, requestUrl, settings } from './fixtures/obsidian';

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
  vi.stubGlobal('window', {
    setInterval: vi.fn(() => 11), clearInterval: vi.fn(),
    setTimeout: vi.fn(() => 22), clearTimeout: vi.fn(),
  });
});
afterEach(() => vi.unstubAllGlobals());

function showSettings(encryptionKey = key) {
  const current = { ...config, encryptionKey };
  const plugin = {
    settings: current, manifest: { id: 'self' },
    updateSettings: vi.fn(async (patch: Partial<PluginSettings>) => { Object.assign(current, patch); }),
    testConnection: vi.fn(async () => {}), exportKey: vi.fn(async () => {}), syncNow: vi.fn(async () => {}),
    report: vi.fn((_task: Promise<unknown>) => {}),
  };
  const app = { vault: { configDir: '.obsidian' } } as App;
  new SettingsTab(app, plugin as unknown as S3SyncPlugin).display();
  return plugin;
}

const row = (name: string) => settings.filter(s => s.name === name).at(-1)!;
const click = (name: string) => {
  const button = settings.flatMap(s => s.controls).reverse().find(c => c.label === name);
  expect(button?.click).toBeTypeOf('function');
  button!.click!();
  return button!;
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

  it('paints the busy label and saves live endpoint and bucket edits before deriving the key', async () => {
    const plugin = showSettings('');
    const derive = vi.spyOn(crypto, 'deriveKey').mockResolvedValue(new Uint8Array(32).fill(42));
    let finishSave!: () => void;
    plugin.updateSettings.mockImplementationOnce(async patch => {
      Object.assign(plugin.settings, patch);
      await new Promise<void>(resolve => { finishSave = resolve; });
    });
    row('服务地址 · Endpoint').controls[0].inputEl.value = ' https://storage.example/prefix/ ';
    row('存储桶 · Bucket').controls[0].inputEl.value = ' new-bucket ';
    row('通过口令派生密钥').controls[0].inputEl.value = 'long passphrase';
    const button = click('派生密钥');
    const task = plugin.report.mock.calls.at(-1)![0];
    expect(button).toMatchObject({ label: '派生中…', disabled: true });
    await Promise.resolve();
    expect(plugin.updateSettings).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(plugin.updateSettings).toHaveBeenCalledWith({
      endpoint: 'https://storage.example/prefix/', bucket: 'new-bucket',
    }));
    expect(derive).not.toHaveBeenCalled();
    finishSave();
    await task;
    expect(derive).toHaveBeenCalledWith('long passphrase',
      new TextEncoder().encode('s3-e2ee-sync/pbkdf2/v1\0https://storage.example/prefix\0new-bucket'));
    expect(button).toMatchObject({ label: '派生密钥', disabled: false });
  });

  it.each([
    ['测试 S3 连接', '测试中…', 'testConnection'],
    ['生成同步密钥', '生成中…', 'exportKey'],
  ] as const)('saves all five live S3 fields before %s', async (label, busyLabel, action) => {
    const plugin = showSettings('');
    const patch = { endpoint: 'https://storage.example', region: 'auto', bucket: 'new-bucket',
      accessKeyId: 'new-id', secretAccessKey: ' secret with spaces ' };
    row('服务地址 · Endpoint').controls[0].inputEl.value = patch.endpoint;
    row('区域 · Region').controls[0].inputEl.value = patch.region;
    row('存储桶 · Bucket').controls[0].inputEl.value = patch.bucket;
    row('访问密钥 ID · Access Key ID').controls[0].inputEl.value = patch.accessKeyId;
    row('秘密访问密钥 · Secret Access Key').controls[0].inputEl.value = patch.secretAccessKey;
    plugin[action].mockImplementationOnce(async () => { expect(plugin.settings).toMatchObject(patch); });
    const button = click(label);
    expect(button).toMatchObject({ label: busyLabel, disabled: true });
    await plugin.report.mock.calls.at(-1)![0];
    expect(plugin.updateSettings).toHaveBeenCalledExactlyOnceWith(patch);
    expect(plugin[action]).toHaveBeenCalledOnce();
    expect(button).toMatchObject({ label, disabled: false });
  });

  it('awaits a pending change save even when settings already match, restoring the button if saving fails', async () => {
    const plugin = showSettings('');
    let failSave!: (reason: Error) => void;
    plugin.updateSettings.mockImplementationOnce(async patch => {
      Object.assign(plugin.settings, patch);
      await new Promise<void>((_, reject) => { failSave = reject; });
    });
    const bucket = row('存储桶 · Bucket').controls[0].inputEl;
    bucket.value = 'new-bucket';
    bucket.dispatchEvent(new Event('change'));
    const change = expect(plugin.report.mock.calls.at(-1)![0]).rejects.toThrow('save failed');
    const button = click('测试 S3 连接');
    const action = expect(plugin.report.mock.calls.at(-1)![0]).rejects.toThrow('save failed');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button).toMatchObject({ label: '测试中…', disabled: true });
    expect(plugin.updateSettings).toHaveBeenCalledOnce();
    expect(plugin.testConnection).not.toHaveBeenCalled();
    failSave(new Error('save failed'));
    await Promise.all([change, action]);
    expect(button).toMatchObject({ label: '测试 S3 连接', disabled: false });
    expect(plugin.testConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['s3.example', 'bucket', /请输入有效的 S3 服务地址/],
    ['https://', 'bucket', /请输入有效的 S3 服务地址/],
    ['https://s3.example', '', /请先填写存储桶名称（Bucket）/],
    ['https://s3.example', 'bucket', /Web Crypto/],
  ] as const)('reports invalid derivation inputs in Chinese (%s, %s)', async (endpoint, bucket, message) => {
    const plugin = showSettings('');
    vi.stubGlobal('crypto', {});
    row('服务地址 · Endpoint').controls[0].inputEl.value = endpoint;
    row('存储桶 · Bucket').controls[0].inputEl.value = bucket;
    row('通过口令派生密钥').controls[0].inputEl.value = 'long passphrase';
    const button = click('派生密钥');
    await expect(plugin.report.mock.calls.at(-1)![0]).rejects.toThrow(message);
    expect(button).toMatchObject({ label: '派生密钥', disabled: false });
    expect(plugin.settings.encryptionKey).toBe('');
  });

  it.each(['cancel', 'confirm', 'unchanged'] as const)('imports keys with the expected replacement choice (%s)', async choice => {
    const plugin = showSettings();
    const encryptionKey = choice === 'unchanged' ? key : crypto.toBase64(new Uint8Array(32).fill(42));
    const incoming = { ...config, bucket: 'other', encryptionKey };
    row('导入同步密钥').controls[0].inputEl.value = await encodeSyncKey(incoming, false);
    const button = click('导入同步密钥');
    expect(button).toMatchObject({ label: '导入中…', disabled: true });
    plugin.syncNow.mockImplementationOnce(async () => {
      const visibleButton = row('导入同步密钥').controls.at(-1);
      expect(visibleButton).not.toBe(button);
      expect(visibleButton).toMatchObject({ label: '导入中…', disabled: true });
      const input = row('存储桶 · Bucket').controls[0].inputEl;
      expect(input.value).toBe(incoming.bucket);
      input.value = 'edited-while-syncing';
    });
    const task = plugin.report.mock.calls.at(-1)![0];
    if (choice !== 'unchanged') {
      await vi.waitFor(() => expect(settings.some(s => s.controls.some(c => c.label === '替换密钥'))).toBe(true));
      expect(plugin.updateSettings).not.toHaveBeenCalled();
      click(choice === 'confirm' ? '替换密钥' : '取消');
    }
    await task;
    expect(button).toMatchObject({ label: '导入同步密钥', disabled: false });
    if (choice === 'cancel') {
      expect(plugin.updateSettings).not.toHaveBeenCalled();
      expect(plugin.testConnection).not.toHaveBeenCalled();
      expect(plugin.syncNow).not.toHaveBeenCalled();
    } else {
      expect(plugin.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'other', encryptionKey }));
      expect(plugin.syncNow).toHaveBeenCalledWith(true);
      expect(row('导入同步密钥').controls.at(-1)).toMatchObject({ label: '导入同步密钥', disabled: false });
      expect(row('存储桶 · Bucket').controls[0].inputEl.value).toBe('edited-while-syncing');
    }
  });

  it('allows enabling debounced local sync and interval sync together in settings', () => {
    const plugin = showSettings();
    expect(settings.some(s => s.name === '停止编辑后等待（秒）')).toBe(false);
    expect(settings.some(s => s.name === '同步间隔（分钟）')).toBe(false);
    row('本地更改后自动同步').controls[0].change!(true);
    expect(plugin.updateSettings).toHaveBeenCalledWith({ autoSyncOnChange: true });
    expect(settings.some(s => s.name === '停止编辑后等待（秒）')).toBe(true);
    row('定时自动同步').controls[0].change!(true);
    expect(plugin.updateSettings).toHaveBeenCalledWith({ autoSyncInterval: true });
    expect(settings.filter(s => s.name === '停止编辑后等待（秒）').length).toBeGreaterThanOrEqual(2);
    expect(settings.some(s => s.name === '同步间隔（分钟）')).toBe(true);
    row('自动同步有变更时弹出通知').controls[0].change!(false);
    expect(plugin.updateSettings).toHaveBeenCalledWith({ notifyOnAutoSync: false });
  });
});

async function loadPlugin(dir?: string, configDir = 'custom-config') {
  const folders = new Set(['']);
  const adapter = {
    exists: vi.fn(async (path: string) => folders.has(path)),
    mkdir: vi.fn(async (path: string) => {
      if (!folders.has(parentPath(path)) || folders.has(path)) throw new Error('Cannot create ' + path);
      folders.add(path);
    }),
    writeBinary: vi.fn(async (path: string, _bytes: ArrayBuffer) => {
      if (!folders.has(parentPath(path))) throw new Error('Missing directory for ' + path);
    }),
    remove: vi.fn(),
  };
  const app = { vault: { configDir, adapter, on: vi.fn() },
    workspace: { onLayoutReady: (callback: () => void) => callback() } };
  const plugin = new S3SyncPlugin(app as unknown as App, { id: 'self', dir } as PluginManifest);
  await plugin.onload();
  await plugin.updateSettings(config);
  return { plugin, adapter };
}

describe('Obsidian plugin lifecycle', () => {
  it.each([
    ['install/plugins/custom', 'custom-config', 'install/plugins/custom'],
    [undefined, 'custom-config', 'custom-config/plugins/self'],
    ['', 'custom-config', 'custom-config/plugins/self'],
    [undefined, '', '.obsidian/plugins/self'],
  ] as const)(
    'creates the settings directory for manifest dir %s and vault config dir %s', async (dir, configDir, expected) => {
      const { plugin, adapter } = await loadPlugin(dir, configDir);
      expect(adapter.mkdir).toHaveBeenCalledWith(expected);
      expect(adapter.writeBinary).toHaveBeenCalledWith(expected + '/data.json.tmp', expect.any(ArrayBuffer));
      expect(adapter.writeBinary).toHaveBeenCalledWith(expected + '/data.json', expect.any(ArrayBuffer));
      adapter.mkdir.mockClear();
      await plugin.updateSettings({ concurrency: 3 });
      expect(adapter.mkdir).not.toHaveBeenCalled();
      await plugin.syncNow();
      expect(engine).toHaveBeenCalledWith(expect.objectContaining({ pluginDir: expected }));
    });

  it.each([
    ['endpoint', '服务地址'], ['region', '区域'], ['bucket', '存储桶名称'],
    ['accessKeyId', '访问密钥 ID'], ['secretAccessKey', '秘密访问密钥'],
  ] as const)('names a missing %s before sending a connection test', async (key, label) => {
    const { plugin } = await loadPlugin();
    await plugin.updateSettings({ [key]: '  ' });
    await expect(plugin.testConnection()).rejects.toThrow('请先填写' + label);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('sends the endpoint and bucket from the settings form through the native requester', async () => {
    const { plugin } = await loadPlugin();
    await plugin.updateSettings({ forcePathStyle: true, encryptionKey: '' });
    new SettingsTab(plugin.app, plugin).display();
    row('服务地址 · Endpoint').controls[0].inputEl.value = 'https://storage.example/proxy';
    row('存储桶 · Bucket').controls[0].inputEl.value = 'typed-bucket';
    const report = vi.spyOn(plugin, 'report');
    requestUrl.mockResolvedValueOnce({ status: 200 });
    click('测试 S3 连接');
    await report.mock.calls[0][0];
    expect(requestUrl).toHaveBeenCalledExactlyOnceWith({
      method: 'HEAD', url: 'https://storage.example/proxy/typed-bucket', throw: false,
      headers: expect.objectContaining({ authorization: expect.stringContaining('SignedHeaders=host;') }),
    });
    expect(notices).toContain('S3 连接成功');
  });

  it('registers the timer, sets the abort signal and clears the key cache on unload', async () => {
    const { plugin } = await loadPlugin();
    await plugin.updateSettings({ autoSyncInterval: true });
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

  it('supports debounced and interval auto-sync simultaneously and clears stale debounce when sync starts', async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const folders = new Set(['']);
    const adapter = {
      exists: vi.fn(async (path: string) => folders.has(path)),
      mkdir: vi.fn(async (path: string) => { folders.add(path); }),
      writeBinary: vi.fn(async () => {}),
      remove: vi.fn(),
    };
    const app = {
      vault: { configDir: '.obsidian', adapter, on: vi.fn((name: string, cb: (...args: unknown[]) => void) => { listeners.set(name, cb); }) },
      workspace: { onLayoutReady: (callback: () => void) => callback() },
    };
    let scheduledInterval: (() => void) | undefined;
    let scheduledDebounce: (() => void) | undefined;
    const clearTimeoutMock = vi.fn();
    vi.stubGlobal('window', {
      setInterval: vi.fn((cb: () => void) => { scheduledInterval = cb; return 11; }),
      clearInterval: vi.fn(),
      setTimeout: vi.fn((cb: () => void) => { scheduledDebounce = cb; return 22; }),
      clearTimeout: clearTimeoutMock,
    });
    const plugin = new S3SyncPlugin(app as unknown as App, { id: 'self' } as PluginManifest);
    await plugin.onload();
    await plugin.updateSettings({ ...config, autoSyncOnChange: true, autoSyncInterval: true, debounceSeconds: 5, intervalMinutes: 2 });
    expect(intervalRegistered).toHaveBeenCalledWith(11);
    listeners.get('modify')!({ path: 'note.md' });
    expect(scheduledDebounce).toBeTypeOf('function');
    // Updating interval settings keeps the pending debounce timer intact.
    clearTimeoutMock.mockClear();
    await plugin.updateSettings({ intervalMinutes: 3 });
    expect(clearTimeoutMock).not.toHaveBeenCalled();
    // Firing the interval sync runs sync and clears the now-redundant pending debounce.
    scheduledInterval!();
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    expect(clearTimeoutMock).toHaveBeenCalledWith(22);
    // Wait for the first sync's finally() hook to release the active lock.
    await new Promise(resolve => setTimeout(resolve, 0));
    // Subsequent local change schedules and runs a debounced sync independently.
    listeners.get('modify')!({ path: 'note.md' });
    scheduledDebounce!();
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['debounced', true, false],
    ['interval', false, true],
  ] as const)('migrates legacy autoSync=%s from saved data.json', async (legacy, expectOnChange, expectInterval) => {
    const { autoSyncOnChange: _a, autoSyncInterval: _b, notifyOnAutoSync: _c, ...legacyBase } = config;
    const saved = new TextEncoder().encode(JSON.stringify({ ...legacyBase, autoSync: legacy })).buffer;
    const adapter = {
      exists: vi.fn(async (path: string) => path.endsWith('/data.json')),
      readBinary: vi.fn(async () => saved),
      mkdir: vi.fn(), writeBinary: vi.fn(), remove: vi.fn(),
    };
    const app = { vault: { configDir: '.obsidian', adapter, on: vi.fn() },
      workspace: { onLayoutReady: (callback: () => void) => callback() } };
    const plugin = new S3SyncPlugin(app as unknown as App, { id: 'self' } as PluginManifest);
    await plugin.onload();
    expect(plugin.settings.autoSyncOnChange).toBe(expectOnChange);
    expect(plugin.settings.autoSyncInterval).toBe(expectInterval);
    expect(plugin.settings.notifyOnAutoSync).toBe(true);
  });

  it('notifies on auto-sync only when changes occur and notifyOnAutoSync is enabled', async () => {
    const { plugin } = await loadPlugin();
    sync.mockResolvedValueOnce({ ...result, status: 'up-to-date' });
    await plugin.syncNow(false, false);
    expect(notices).toEqual([]);

    sync.mockResolvedValueOnce({ ...result, status: 'synced', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0 });
    await plugin.syncNow(false, false);
    expect(notices).toEqual([]);

    sync.mockResolvedValueOnce({ ...result, status: 'synced', uploaded: 1, downloaded: 2, deleted: 0, conflicts: 0 });
    await plugin.syncNow(false, false);
    expect(notices).toEqual(['S3 自动同步 · 上传 1，下载 2，删除 0']);

    notices.length = 0;
    await plugin.updateSettings({ notifyOnAutoSync: false });
    sync.mockResolvedValueOnce({ ...result, status: 'synced', uploaded: 1, downloaded: 0, deleted: 0, conflicts: 0 });
    await plugin.syncNow(false, false);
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
