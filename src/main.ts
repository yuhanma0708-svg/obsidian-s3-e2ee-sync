import { Notice, Platform, Plugin, requestUrl, TFolder } from 'obsidian';
import { clearCryptoKeyCache } from './crypto/aes';
import { S3Client } from './s3/client';
import { defaultSettings, SettingsTab, SyncKeyModal } from './settings';
import { SyncEngine } from './sync/engine';
import { encodeSyncKey } from './sync/syncKey';
import type { PluginSettings, SyncResult } from './types';
import { createIgnoreMatcher } from './utils/ignore';
import { ensureDir, normalizeVaultPath, parentPath } from './utils/path';

function skippedSummary(result: SyncResult): string {
  const describe = (paths: string[], reason: string) => {
    if (!paths.length) return '';
    const samples = paths.slice(0, 2).map(path => {
      const escaped = JSON.stringify(path).slice(1, -1);
      return escaped.length > 60 ? escaped.slice(0, 59) + '…' : escaped;
    });
    return `${reason} ${paths.length} 项（${samples.join('、')}${paths.length > samples.length ? ' 等' : ''}）`;
  };
  return [describe(result.skippedUnsafePaths, '名称不兼容'), describe(result.skippedOversizedPaths, '超过大小限制')]
    .filter(Boolean).join('，');
}

export default class S3SyncPlugin extends Plugin {
  settings!: PluginSettings;
  private ribbon!: HTMLElement;
  private status?: HTMLElement;
  private interval?: number;
  private debounce?: number;
  private active?: { kind: 'sync' | 'cleanup'; promise: Promise<void> };
  private saves = Promise.resolve();
  private savedSettings!: PluginSettings;
  private ready = false;
  private unloaded = false;
  private ignored!: ReturnType<typeof createIgnoreMatcher>;

  async onload(): Promise<void> {
    this.savedSettings = this.settings = await this.readSettings();
    this.setIgnoreMatcher();
    this.ribbon = this.addRibbonIcon('refresh-cw', '立即同步', () => this.report(this.syncNow()));
    this.ribbon.addClass('s3-e2ee-ribbon');
    if (!Platform.isMobile) {
      this.status = this.addStatusBarItem();
      this.status.setText('S3 · 就绪');
    }
    this.addSettingTab(new SettingsTab(this.app, this));
    for (const [id, name, action] of [
      ['sync-now', '立即同步', () => this.syncNow()],
      ['force-sync', '强制全量同步', () => this.syncNow(true)],
      ['clean-remote-history', '清理远端冗余历史对象', () => this.run('cleanup')],
      ['export-sync-key', '导出同步密钥', () => this.exportKey()],
      ['test-s3', '测试 S3 连接', () => this.testConnection()],
    ] as const) this.addCommand({ id, name, callback: () => this.report(action()) });

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.ready = true;
      const vault = this.app.vault;
      this.registerEvent(vault.on('create', file => this.changed(file.path, file instanceof TFolder)));
      this.registerEvent(vault.on('modify', file => this.changed(file.path, file instanceof TFolder)));
      this.registerEvent(vault.on('delete', file => this.changed(file.path, file instanceof TFolder)));
      this.registerEvent(vault.on('rename', (file, oldPath) => {
        this.changed(oldPath, file instanceof TFolder);
        this.changed(file.path, file instanceof TFolder);
      }));
      this.configureTimers();
      if (this.settings.startupAutoSync && this.configured()) this.report(this.syncNow(false, false));
    });
  }

  onunload(): void {
    this.unloaded = true;
    window.clearInterval(this.interval);
    window.clearTimeout(this.debounce);
    this.interval = this.debounce = undefined;
    clearCryptoKeyCache();
  }

  private get configDir(): string {
    return this.app.vault.configDir || '.obsidian';
  }

  private get pluginDir(): string {
    return normalizeVaultPath(this.manifest.dir || this.configDir + '/plugins/' + this.manifest.id);
  }

  private get dataPath(): string {
    return this.pluginDir + '/data.json';
  }

  private async readSettings(): Promise<PluginSettings> {
    const defaults = defaultSettings(Platform.isMobile);
    const adapter = this.app.vault.adapter;
    for (const path of [this.dataPath, this.dataPath + '.tmp']) {
      if (!await adapter.exists(path)) continue;
      try {
        const saved: unknown = JSON.parse(new TextDecoder().decode(await adapter.readBinary(path)));
        if (typeof saved !== 'object' || !saved || Array.isArray(saved)) throw new Error();
        const data = saved as Record<string, unknown>;
        const clean = Object.fromEntries(Object.entries(defaults).filter(([k, v]) => typeof data[k] === typeof v)
          .map(([k]) => [k, data[k]]));
        const settings: PluginSettings = { ...defaults, ...clean };
        if (!['bidirectional', 'pull-only'].includes(settings.syncMode)) settings.syncMode = defaults.syncMode;
        if (typeof data.autoSyncOnChange !== 'boolean' && data.autoSync === 'debounced') settings.autoSyncOnChange = true;
        if (typeof data.autoSyncInterval !== 'boolean' && data.autoSync === 'interval') settings.autoSyncInterval = true;
        for (const [key, max] of [['concurrency', 16], ['intervalMinutes', 1440], ['debounceSeconds', 600]] as const) {
          if (!Number.isInteger(settings[key]) || settings[key] < 1 || settings[key] > max) settings[key] = defaults[key];
        }
        if (!Number.isFinite(settings.maxFileSizeMB) || settings.maxFileSizeMB < 0) {
          settings.maxFileSizeMB = defaults.maxFileSizeMB;
        }
        return settings;
      } catch {
        if (path.endsWith('.tmp') || !await adapter.exists(this.dataPath + '.tmp')) {
          throw new Error('无法读取 S3 同步设置，请从备份恢复 data.json。');
        }
      }
    }
    return defaults;
  }

  async updateSettings(patch: Partial<PluginSettings>): Promise<void> {
    const updated = { ...this.settings, ...patch };
    this.settings = updated;
    const bytes = new TextEncoder().encode(JSON.stringify(updated, null, 2)).buffer;
    const path = this.dataPath;
    const adapter = this.app.vault.adapter;
    const save = this.saves.catch(() => {}).then(async () => {
      await ensureDir(adapter, parentPath(path));
      await adapter.writeBinary(path + '.tmp', bytes);
      await adapter.writeBinary(path, bytes);
      this.savedSettings = updated;
      // The primary copy is durable at this point. A leftover temporary copy is
      // excluded by the scanner and replaced on the next settings change.
      try { await adapter.remove(path + '.tmp'); } catch { /* best-effort cleanup */ }
    });
    this.saves = save;
    if ('customIgnorePaths' in patch) this.setIgnoreMatcher();
    if ('autoSyncOnChange' in patch || 'autoSyncInterval' in patch || 'intervalMinutes' in patch || 'debounceSeconds' in patch) {
      this.configureTimers(patch);
    }
    try {
      await save;
    } catch (error) {
      if (this.settings === updated) {
        this.settings = this.savedSettings;
        this.setIgnoreMatcher();
        this.configureTimers();
      }
      throw error;
    }
  }

  private setIgnoreMatcher(): void {
    this.ignored = createIgnoreMatcher(this.manifest.id, this.settings.customIgnorePaths, this.configDir, this.pluginDir);
  }

  private configured(): boolean {
    const s = this.settings;
    return Boolean(s.endpoint && s.bucket && s.region && s.accessKeyId && s.secretAccessKey && s.encryptionKey);
  }

  private changed(path: string, folder: boolean): void {
    if (!this.settings.autoSyncOnChange || this.unloaded || !this.configured()) return;
    if (this.ignored(path, folder)) return;
    window.clearTimeout(this.debounce);
    this.debounce = window.setTimeout(() => {
      this.debounce = undefined;
      if (this.active) this.changed(path, folder);
      else this.report(this.syncNow(false, false));
    }, 1000 * this.settings.debounceSeconds);
  }

  private configureTimers(patch?: Partial<PluginSettings>): void {
    const resetInterval = !patch || 'autoSyncInterval' in patch || 'intervalMinutes' in patch;
    const resetDebounce = !patch || 'autoSyncOnChange' in patch || 'debounceSeconds' in patch;
    if (resetInterval) {
      window.clearInterval(this.interval);
      this.interval = undefined;
      if (this.ready && !this.unloaded && this.settings.autoSyncInterval) {
        this.interval = this.registerInterval(window.setInterval(() => {
          if (this.configured() && !this.active) this.report(this.syncNow(false, false));
        }, 60_000 * this.settings.intervalMinutes));
      }
    }
    if (resetDebounce) {
      window.clearTimeout(this.debounce);
      this.debounce = undefined;
    }
  }

  report(task: Promise<unknown>): void {
    void task.catch(error => {
      if (!this.unloaded) new Notice('S3 同步 · ' + (error instanceof Error ? error.message : String(error)), 9000);
    });
  }

  private client(s: PluginSettings): S3Client {
    return new S3Client(s, request => requestUrl(request), { readOnly: s.syncMode === 'pull-only' });
  }

  async testConnection(): Promise<void> {
    const s = this.settings;
    const missing = [
      [s.endpoint, '服务地址（Endpoint）'],
      [s.region, '区域（Region）'],
      [s.bucket, '存储桶名称（Bucket）'],
      [s.accessKeyId, '访问密钥 ID（Access Key ID）'],
      [s.secretAccessKey, '秘密访问密钥（Secret Access Key）'],
    ].filter(([value]) => !value.trim()).map(([, label]) => label);
    if (missing.length) throw new Error('请先填写' + missing.join('、'));
    await this.client(s).testConnection();
    new Notice('S3 连接成功');
  }

  async exportKey(): Promise<void> {
    const settings = this.settings;
    const text = await encodeSyncKey(settings);
    const raw = text.startsWith('obs3://1.z.') ? await encodeSyncKey(settings, false) : text;
    new SyncKeyModal(this.app, text, raw).open();
  }

  syncNow(forceRehash = false, notify = true): Promise<void> {
    return this.run('sync', forceRehash, notify);
  }

  private async run(kind: 'sync' | 'cleanup', forceRehash = false, notify = true): Promise<void> {
    if (this.active) {
      if (!forceRehash && kind === this.active.kind) return this.active.promise;
      await this.active.promise.catch(() => {});
      return this.run(kind, forceRehash, notify);
    }
    if (this.unloaded) return;
    if (!this.configured()) throw new Error('请先配置 S3 和加密密钥，或导入同步密钥。');
    const settings = { ...this.settings };
    const cleanup = kind === 'cleanup';
    if (cleanup && settings.syncMode === 'pull-only') throw new Error('仅拉取模式下无法清理远端历史对象。');
    if (!cleanup) {
      window.clearTimeout(this.debounce);
      this.debounce = undefined;
    }
    const engine = new SyncEngine({ settings, adapter: this.app.vault.adapter, client: this.client(settings),
      configDir: this.configDir, pluginDir: this.pluginDir, selfPluginId: this.manifest.id, isMobile: Platform.isMobile,
      isAborted: () => this.unloaded, gcGraceMs: cleanup ? 0 : undefined });
    this.ribbon.addClass('is-syncing');
    this.status?.setText(cleanup ? 'S3 · 正在清理历史对象' : 'S3 · 正在同步');
    const run = (cleanup ? engine.cleanup() : engine.sync({ forceRehash })).then(result => {
      if (this.unloaded) return;
      const changed = !cleanup && (result.uploaded > 0 || result.downloaded > 0 || result.deleted > 0 || result.conflicts > 0);
      const message = cleanup ? '远端历史对象清理完成' : !changed ? '已是最新' :
        '上传 ' + result.uploaded + '，下载 ' + result.downloaded + '，删除 ' + result.deleted +
        (result.conflicts ? '，保留冲突副本 ' + result.conflicts : '');
      this.status?.setText('S3 · ' + message);
      const skipped = skippedSummary(result);
      const autoNotice = !notify && changed && settings.notifyOnAutoSync;
      const summary = autoNotice ? 'S3 自动同步 · ' + message : message;
      if (skipped) new Notice((notify || autoNotice ? summary + '\n' : '') + '已跳过：' + skipped, 10000);
      else if (notify || autoNotice) new Notice(summary);
      if (result.needsReload) new Notice('插件或主题文件已更新，请重新加载 Obsidian 以应用更改。', 10000);
    }).catch(error => {
      if (!this.unloaded) this.status?.setText('S3 · 同步失败');
      throw error;
    }).finally(() => {
      this.active = undefined;
      if (!this.unloaded) this.ribbon.removeClass('is-syncing');
    });
    this.active = { kind, promise: run };
    return run;
  }
}
