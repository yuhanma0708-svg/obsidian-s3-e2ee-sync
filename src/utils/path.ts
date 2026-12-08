import type { VaultAdapter } from "../types";

/** Indexed paths must identify one vault-relative file without resolving aliases or traversal. */
export function isCanonicalVaultPath(path: string): boolean {
  return !path.includes("\\") && !path.includes("\0") && !/^[a-z]:/i.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export function hasNonPortableName(path: string): boolean {
  return /[\u0000-\u001f\u007f<>:"|?*]/.test(path) || path.split("/").some(part =>
    /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part));
}

/** A canonical vault-relative path. The empty string denotes the vault root. */
export function normalizeVaultPath(value: string): string {
  const path = value.replace(/\\/g, "/");
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) {
    throw new Error("Expected a relative vault path");
  }
  const segments = path.split("/").filter(segment => segment && segment !== ".");
  const canonical = segments.join("/");
  if (segments.includes("..") || hasNonPortableName(canonical)) throw new Error("Unsafe vault path component");
  return canonical;
}

export function parentPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export async function ensureDir(adapter: VaultAdapter, dir: string): Promise<void> {
  if (!dir || await adapter.exists(dir)) return;
  await ensureDir(adapter, parentPath(dir));
  try { await adapter.mkdir(dir); }
  catch (error) { if ((await adapter.stat(dir))?.type !== "folder") throw error; }
}

export function conflictPath(path: string, date = new Date()): string {
  const canonical = normalizeVaultPath(path);
  if (!canonical) throw new Error("A conflict copy needs a file name");
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const dot = canonical.lastIndexOf(".");
  const split = dot > canonical.lastIndexOf("/") + 1 ? dot : canonical.length;
  return `${canonical.slice(0, split)}.conflict-${day}-${time}${canonical.slice(split)}`;
}
