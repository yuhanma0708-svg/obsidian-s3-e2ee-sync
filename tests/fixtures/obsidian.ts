// Obsidian supplies its runtime in the app. These controls exercise registered
// event handlers without starting Electron or a browser.
import { vi } from 'vitest';

export const notices: string[] = [];
export const settings: Setting[] = [];
export const commands = new Map<string, () => void>();
export const Platform = { isMobile: false };
export const intervalRegistered = vi.fn((id: number) => id);
export const requestUrl = vi.fn();

export class Notice {
  constructor(message: string) { notices.push(message); }
}
export class TFolder {}

class Element extends EventTarget {
  value = '';
  get valueAsNumber(): number { return this.value ? Number(this.value) : NaN; }
  empty() {}
  setText() {}
  addClass() {}
  removeClass() {}
  setAttribute() {}
  createEl() { return new Element(); }
}

export class Plugin {
  constructor(public app: unknown, public manifest: unknown) {}
  addRibbonIcon() { return new Element(); }
  addStatusBarItem() { return new Element(); }
  addSettingTab() {}
  addCommand(command: { id: string; callback: () => void }) { commands.set(command.id, command.callback); }
  registerEvent() {}
  registerInterval(id: number) { return intervalRegistered(id); }
}
export class Modal {
  titleEl = new Element();
  contentEl = new Element();
  onOpen() {}
  onClose() {}
  open() { this.onOpen(); }
  close() { this.onClose(); }
}
export class PluginSettingTab {
  containerEl = new Element();
  constructor(public app: unknown) {}
}
class Control {
  inputEl = new Element();
  label = '';
  disabled = false;
  checked = false;
  click?: () => void;
  change?: (value: unknown) => void;
  setValue(value: string | boolean) {
    if (typeof value === 'boolean') this.checked = value;
    else this.inputEl.value = value;
    return this;
  }
  getValue() { return this.inputEl.value; }
  setButtonText(label: string) { this.label = label; return this; }
  setPlaceholder() { return this; }
  setTooltip() { return this; }
  setIcon() { return this; }
  setWarning() { return this; }
  setDisabled(disabled: boolean) { this.disabled = disabled; return this; }
  addOption() { return this; }
  onChange(callback: (value: unknown) => void) { this.change = callback; return this; }
  onClick(callback: () => void) { this.click = callback; return this; }
}
export class Setting {
  name = '';
  desc = '';
  heading = false;
  controls: Control[] = [];
  constructor() { settings.push(this); }
  setName(name: string) { this.name = name; return this; }
  setDesc(desc: string) { this.desc = desc; return this; }
  setHeading() { this.heading = true; return this; }
  private add(callback: (control: Control) => void) {
    const control = new Control();
    this.controls.push(control);
    callback(control);
    return this;
  }
  addText = this.add;
  addTextArea = this.add;
  addButton = this.add;
  addExtraButton = this.add;
  addDropdown = this.add;
  addToggle = this.add;
}
