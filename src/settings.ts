import { App, Modal, Notice, PluginSettingTab, Setting, type ButtonComponent, type TextComponent } from 'obsidian';
import qrcode from 'qrcode-generator';
import { deriveKey, fromBase64, generateKey, MIN_PASSPHRASE_LENGTH, sha256Hex, toBase64 } from './crypto/aes';
import type S3SyncPlugin from './main';
import { decodeSyncKey } from './sync/syncKey';
import type { PluginSettings } from './types';
import { defaultIgnoreSummary } from './utils/ignore';

export function defaultSettings(mobile: boolean): PluginSettings {
  return {
    endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', bucket: '',
    accessKeyId: '', secretAccessKey: '', forcePathStyle: false, encryptionKey: '',
    syncMode: mobile ? 'pull-only' : 'bidirectional', skipDesktopOnlyPlugins: true,
    startupAutoSync: false, autoSyncOnChange: false, autoSyncInterval: false, notifyOnAutoSync: true,
    intervalMinutes: 5, debounceSeconds: 10,
    concurrency: mobile ? 4 : 6, maxFileSizeMB: mobile ? 100 : 0, customIgnorePaths: '',
  };
}

function parseEndpoint(endpoint: string): URL | undefined {
  try { return new URL(endpoint); } catch { return; }
}

function usesPublicHttp(endpoint: string): boolean {
  const url = parseEndpoint(endpoint);
  if (url?.protocol !== 'http:') return false;
  const host = url.hostname.replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (/^\[(?:::1\]|f[cd][a-f\d]{2}:|fe[89ab][a-f\d]:)/.test(host)) return false;
  // URL serializes IPv4-mapped IPv6 addresses into hexadecimal hextets.
  const mapped = /^\[::ffff:([a-f\d]{1,4}):[a-f\d]{1,4}\]$/.exec(host);
  if (!mapped && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const prefix = mapped ? parseInt(mapped[1], 16) : undefined;
  const [a, b] = prefix === undefined ? host.split('.').map(Number) : [prefix >>> 8, prefix & 255];
  return !(a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254));
}

function qrSvg(doc: Document, text: string): SVGSVGElement {
  const qr = qrcode(0, 'L');
  qr.addData(text, 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', [-4, -4, count + 8, count + 8].join(' '));
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '同步密钥二维码');
  svg.classList.add('s3-e2ee-qr');
  const modules = doc.createElementNS(ns, 'path');
  const segments: string[] = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) segments.push('M' + col + ',' + row + 'h1v1h-1z');
    }
  }
  modules.setAttribute('d', segments.join(''));
  modules.setAttribute('fill', 'black');
  svg.appendChild(modules);
  return svg;
}

export class SyncKeyModal extends Modal {
  constructor(app: App, private value: string, private raw: string) { super(app); }

  onOpen(): void {
    this.titleEl.setText('导出同步密钥');
    this.contentEl.createEl('p', { text: '此密钥包含 S3 凭据和解密密钥。请仅通过可信渠道传给自己的设备。' });
    const field = this.contentEl.createEl('textarea', { cls: 's3-e2ee-key', attr: { 'aria-label': '同步密钥', readonly: '' } });
    field.value = this.value;
    field.spellcheck = false;
    new Setting(this.contentEl).addButton(button => button.setButtonText('复制密钥').setCta().onClick(async () => {
      try {
        await navigator.clipboard.writeText(this.value);
        new Notice('同步密钥已复制');
      } catch {
        field.focus();
        field.select();
        new Notice('已选中同步密钥，请使用系统复制操作。');
      }
    }));
    const qr = this.contentEl.createDiv();
    const show = (value: string) => {
      this.value = field.value = value;
      qr.empty();
      try { qr.appendChild(qrSvg(qr.ownerDocument, value)); }
      catch { qr.createEl('p', { text: '密钥超过二维码容量，请复制上方文本。' }); }
    };
    show(this.value);
    if (this.raw !== this.value) {
      const compressed = this.value;
      new Setting(this.contentEl).setName('兼容旧版 WebView').setDesc('导出无需解压的同步密钥。')
        .addToggle(t => t.onChange(compatible => show(compatible ? this.raw : compressed)));
    }
  }

  onClose(): void { this.contentEl.empty(); this.value = this.raw = ''; }
}

class ReplaceKeyModal extends Modal {
  private confirmed = false;
  constructor(app: App, private readonly finish: (confirmed: boolean) => void) { super(app); }
  onOpen(): void {
    this.titleEl.setText('替换本机加密密钥？');
    this.contentEl.createEl('p', { text: '现有远端数据仍需原密钥解密。请先导出并保存原同步密钥。' });
    new Setting(this.contentEl)
      .addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setButtonText('替换密钥').setWarning().onClick(() => { this.confirmed = true; this.close(); }));
  }
  onClose(): void { this.contentEl.empty(); this.finish(this.confirmed); }
}

type S3TextKey = 'endpoint' | 'region' | 'bucket' | 'accessKeyId' | 'secretAccessKey';

export class SettingsTab extends PluginSettingTab {
  private readonly s3Inputs = new Map<S3TextKey, HTMLInputElement>();
  private inputSave?: Promise<void>;
  private readonly busyActions = new Map<string, Set<ButtonComponent>>();

  constructor(app: App, private readonly sync: S3SyncPlugin) { super(app, sync); }

  private action(setting: Setting, label: string, run: () => Promise<void>, busyLabel = label): void {
    setting.addButton(b => {
      const showBusy = (buttons: Set<ButtonComponent>) => {
        buttons.add(b);
        b.setDisabled(true).setButtonText(busyLabel);
      };
      b.setButtonText(label).onClick(() => {
        if (this.busyActions.has(label)) return;
        const buttons = new Set<ButtonComponent>();
        this.busyActions.set(label, buttons);
        showBusy(buttons);
        this.sync.report(new Promise<void>(resolve => setTimeout(resolve, 0)).then(run).finally(() => {
          this.busyActions.delete(label);
          for (const button of buttons) button.setButtonText(label).setDisabled(false);
        }));
      });
      // display() can replace controls while an import or connection test is running.
      const running = this.busyActions.get(label);
      if (running) showBusy(running);
    });
  }

  private async flushInputs(): Promise<void> {
    const patch: Partial<Pick<PluginSettings, S3TextKey>> = {};
    for (const [key, input] of this.s3Inputs) {
      const value = key === 'secretAccessKey' ? input.value : input.value.trim();
      if (value !== this.sync.settings[key]) patch[key] = value;
    }
    // updateSettings changes the in-memory values before its disk write finishes.
    if (!Object.keys(patch).length) return this.inputSave;
    const save = this.inputSave = this.sync.updateSettings(patch);
    try { await save; }
    finally { if (this.inputSave === save) this.inputSave = undefined; }
  }

  private persist(patch: Partial<PluginSettings>): void { this.sync.report(this.sync.updateSettings(patch)); }

  display(): void {
    const panel = this.containerEl;
    panel.empty();
    const s = this.sync.settings;
    const row = (name: string, desc?: string) => {
      const setting = new Setting(panel).setName(name);
      return desc ? setting.setDesc(desc) : setting;
    };
    const heading = (name: string) => new Setting(panel).setName(name).setHeading();
    heading('S3 连接');
    const s3Text = (name: string, key: S3TextKey, hint?: string) => {
      let field: TextComponent;
      const setting = row(name, hint);
      setting.addText(text => {
        field = text.setValue(s[key]);
        this.s3Inputs.set(key, text.inputEl);
        text.inputEl.spellcheck = false;
        text.inputEl.autocomplete = 'off';
        text.inputEl.setAttribute('aria-label', name);
        if (key === 'secretAccessKey') text.inputEl.type = 'password';
        if (key === 'endpoint') {
          const describeEndpoint = () => setting.setDesc(usesPublicHttp(text.getValue())
            ? '此公网地址使用明文 HTTP，会暴露访问密钥 ID、请求和响应。请使用 HTTPS。' : hint ?? '');
          describeEndpoint();
          text.inputEl.addEventListener('input', describeEndpoint);
        }
        text.inputEl.addEventListener('change', () => this.sync.report(this.flushInputs()));
      });
      if (key === 'secretAccessKey') setting.addExtraButton(b => b.setIcon('eye').setTooltip('显示密钥').onClick(() => {
        const reveal = field.inputEl.type === 'password';
        field.inputEl.type = reveal ? 'text' : 'password';
        b.setIcon(reveal ? 'eye-off' : 'eye').setTooltip(reveal ? '隐藏密钥' : '显示密钥');
      }));
    };
    s3Text('服务地址 · Endpoint', 'endpoint', '可包含端口及服务路径前缀。');
    s3Text('区域 · Region', 'region', 'Cloudflare R2 通常使用 auto。');
    s3Text('存储桶 · Bucket', 'bucket');
    s3Text('访问密钥 ID · Access Key ID', 'accessKeyId');
    s3Text('秘密访问密钥 · Secret Access Key', 'secretAccessKey');
    row('路径式寻址 · Force Path Style', '将 Bucket 放在 URL 路径中，适用于 MinIO 等服务。')
      .addToggle(t => t.setValue(s.forcePathStyle).onChange(v => this.persist({ forcePathStyle: v })));
    this.action(row('连接检测'), '测试 S3 连接', async () => {
      await this.flushInputs();
      await this.sync.testConnection();
    }, '测试中…');

    heading('端到端加密 · E2EE');
    const fingerprint = row('加密密钥指纹', s.encryptionKey ? '正在计算…' : '尚未设置密钥');
    if (s.encryptionKey) this.sync.report((async () => {
      const hash = await sha256Hex(fromBase64(s.encryptionKey));
      fingerprint.setDesc(hash.slice(0, 16).toUpperCase().match(/.{4}/g)!.join(' '));
    })());
    let passphrase: HTMLInputElement;
    const passRow = row('通过口令派生密钥', `口令至少需要 ${MIN_PASSPHRASE_LENGTH} 个字符。使用相同的服务地址、Bucket 和口令可通过 PBKDF2-SHA256（600,000 次）重建密钥。`);
    passRow.addText(t => {
      passphrase = t.inputEl;
      passphrase.type = 'password';
      passphrase.autocomplete = 'new-password';
      t.setPlaceholder('输入长口令');
    });
    this.action(passRow, '派生密钥', async () => {
      await this.flushInputs();
      const pass = passphrase.value;
      if (Array.from(pass).length < MIN_PASSPHRASE_LENGTH) throw new Error(`口令至少需要 ${MIN_PASSPHRASE_LENGTH} 个字符`);
      const { endpoint, bucket } = this.sync.settings;
      const url = /^https?:\/\//i.test(endpoint) ? parseEndpoint(endpoint) : undefined;
      if (!url || url.username || url.password || url.search || url.hash) {
        throw new Error('请输入有效的 S3 服务地址（需以 http:// 或 https:// 开头）');
      }
      if (!bucket.trim()) throw new Error('请先填写存储桶名称（Bucket）');
      if (!globalThis.crypto?.subtle) throw new Error('当前环境不支持 Web Crypto，无法派生加密密钥。');
      const salt = new TextEncoder().encode('s3-e2ee-sync/pbkdf2/v1\0' + url.href.replace(/\/+$/, '') + '\0' + bucket);
      await this.replaceKey(toBase64(await deriveKey(pass, salt)));
      passphrase.value = '';
    }, '派生中…');
    this.action(row('随机加密密钥'), '生成随机 256 位密钥', () => this.replaceKey(toBase64(generateKey())), '生成中…');

    heading('设备配对 · Sync Key');
    this.action(row('导出配置和密钥', '在新设备上导入文本或通过二维码传递密钥。'), '生成同步密钥', async () => {
      await this.flushInputs();
      await this.sync.exportKey();
    }, '生成中…');
    let imported: HTMLInputElement;
    const importRow = row('导入同步密钥', '保存后测试连接并立即全量扫描。同步方向沿用本机设置。')
      .addText(t => {
        imported = t.inputEl;
        imported.type = 'password';
        imported.autocomplete = 'off';
        t.setPlaceholder('obs3://…');
      });
    this.action(importRow, '导入同步密钥', async () => {
      const { version: _version, ...config } = await decodeSyncKey(imported.value);
      if (!await this.confirmKeyReplacement(config.encryptionKey)) return;
      await this.sync.updateSettings(config);
      imported.value = '';
      this.display();
      await this.sync.testConnection();
      await this.sync.syncNow(true);
    }, '导入中…');

    heading('同步行为');
    row('同步方向', '仅拉取模式只从远端读取，适合移动设备。').addDropdown(d => d
      .addOption('bidirectional', '双向同步').addOption('pull-only', '仅拉取').setValue(s.syncMode)
      .onChange(v => this.persist({ syncMode: v === 'pull-only' ? v : 'bidirectional' })));
    row('在移动端跳过桌面专用插件').addToggle(t => t.setValue(s.skipDesktopOnlyPlugins)
      .onChange(v => this.persist({ skipDesktopOnlyPlugins: v })));
    row('启动时自动同步', '打开 Obsidian 并加载完仓库后自动同步一次。')
      .addToggle(t => t.setValue(s.startupAutoSync).onChange(v => this.persist({ startupAutoSync: v })));
    const numberField = (label: string, key: 'intervalMinutes' | 'debounceSeconds' | 'concurrency', max: number) =>
      row(label).addText(t => {
        t.setValue(String(s[key]));
        t.inputEl.type = 'number';
        t.inputEl.min = '1';
        t.inputEl.max = String(max);
        t.inputEl.addEventListener('change', () => {
          const value = t.inputEl.valueAsNumber;
          if (Number.isInteger(value) && value >= 1 && value <= max) this.persist({ [key]: value });
          else { t.setValue(String(this.sync.settings[key])); new Notice('请输入 1 至 ' + max + ' 之间的整数'); }
        });
      });
    row('本地更改后自动同步', '监听笔记与附件变动，停止编辑后自动同步；可与定时自动同步同时开启。')
      .addToggle(t => t.setValue(s.autoSyncOnChange).onChange(v => {
        this.persist({ autoSyncOnChange: v });
        this.display();
      }));
    if (s.autoSyncOnChange) numberField('停止编辑后等待（秒）', 'debounceSeconds', 600);
    row('定时自动同步', '按固定周期后台同步，及时拉取其他设备的更改；可与本地更改后自动同步同时开启。')
      .addToggle(t => t.setValue(s.autoSyncInterval).onChange(v => {
        this.persist({ autoSyncInterval: v });
        this.display();
      }));
    if (s.autoSyncInterval) numberField('同步间隔（分钟）', 'intervalMinutes', 1440);
    row('自动同步有变更时弹出通知', '仅在自动同步实际发生上传、下载、删除或冲突时提示，无变更时保持静默。')
      .addToggle(t => t.setValue(s.notifyOnAutoSync).onChange(v => this.persist({ notifyOnAutoSync: v })));
    numberField('并行传输数量（1–16）', 'concurrency', 16);
    row('单文件大小上限（MB）', '超过上限的本地和远端文件将跳过。设为 0 可取消限制。').addText(t => {
      t.setValue(String(s.maxFileSizeMB));
      t.inputEl.type = 'number';
      t.inputEl.min = '0';
      t.inputEl.step = 'any';
      t.inputEl.addEventListener('change', () => {
        const value = t.inputEl.valueAsNumber;
        if (Number.isFinite(value) && value >= 0) this.persist({ maxFileSizeMB: value });
        else { t.setValue(String(this.sync.settings.maxFileSizeMB)); new Notice('请输入大于等于 0 的文件大小上限'); }
      });
    });
    row('默认同步范围', defaultIgnoreSummary(this.sync.manifest.id, this.app.vault.configDir));
    row('自定义忽略路径', '每行一个目录、完整路径或通配符。* 匹配一层，** 可跨目录。').addTextArea(t => {
      t.setValue(s.customIgnorePaths).setPlaceholder('private/\n**/*.bak');
      t.inputEl.rows = 4;
      t.inputEl.addEventListener('change', () => this.persist({ customIgnorePaths: t.getValue() }));
    });
  }

  private async confirmKeyReplacement(key: string): Promise<boolean> {
    const previous = this.sync.settings.encryptionKey;
    if (!previous || previous === key) return true;
    return new Promise<boolean>(resolve => new ReplaceKeyModal(this.app, resolve).open());
  }

  private async replaceKey(key: string): Promise<void> {
    if (!await this.confirmKeyReplacement(key)) return;
    await this.sync.updateSettings({ encryptionKey: key });
    this.display();
    new Notice('本机加密密钥已保存');
  }
}
