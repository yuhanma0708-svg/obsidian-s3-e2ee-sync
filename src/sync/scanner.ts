import { sha256Hex } from "../crypto/aes";
import type { FileEntry, VaultAdapter } from "../types";
import { mapLimit } from "../utils/concurrency";
import { createIgnoreMatcher } from "../utils/ignore";
import { normalizeVaultPath, parentPath } from "../utils/path";

export interface ScanOptions {
  selfPluginId: string;
  configDir?: string;
  pluginDir?: string;
  customIgnores?: string;
  forceRehash?: boolean;
  cached?: Record<string, FileEntry>;
  concurrency?: number;
  maxFileSizeMB?: number;
  isAborted?: () => boolean;
}

export interface ScanResult {
  files: Record<string, FileEntry>;
  skippedUnsafePaths: string[];
  skippedOversizedPaths: string[];
}

export async function scanVault(
  adapter: VaultAdapter,
  options: ScanOptions,
): Promise<ScanResult> {
  const configDir = normalizeVaultPath(options.configDir ?? ".obsidian");
  const ignored = createIgnoreMatcher(options.selfPluginId, options.customIgnores, configDir, options.pluginDir);
  const concurrency = options.concurrency ?? 8;
  const sizeLimit = (options.maxFileSizeMB ?? 0) * 1024 * 1024;
  const skippedUnsafePaths = new Set<string>();
  const skippedOversizedPaths: string[] = [];
  const checkAborted = () => {
    if (options.isAborted?.()) throw new Error("Sync aborted.");
  };
  checkAborted();
  const folders = new Set([""]);
  const files = new Set<string>();
  // Some mobile adapters omit dot-directories from list("").
  for (const dir of new Set([".obsidian", configDir])) {
    if (!ignored(dir, true) && await adapter.exists(dir)) folders.add(dir);
  }

  let level = [...folders];
  function childPath(parent: string, rawPath: string, isFolder = false): string | undefined {
    if (ignored(rawPath, isFolder)) return;
    let path: string;
    try {
      path = normalizeVaultPath(rawPath);
    } catch {
      skippedUnsafePaths.add(rawPath);
      return;
    }
    if (parentPath(path) !== parent && rawPath.includes("\\")) {
      // A literal backslash in a Unix filename is a separator on other devices.
      skippedUnsafePaths.add(rawPath);
      return;
    }
    if (!path || parentPath(path) !== parent) throw new Error("Unexpected path in vault listing");
    return path;
  }
  while (level.length) {
    const next: string[] = [];
    await mapLimit(level, concurrency, async folder => {
      checkAborted();
      const entries = await adapter.list(folder);
      for (const name of entries.files) {
        const path = childPath(folder, name);
        if (path) files.add(path);
      }
      for (const name of entries.folders) {
        const path = childPath(folder, name, true);
        if (!path || folders.has(path)) continue;
        folders.add(path);
        next.push(path);
      }
    });
    level = next;
  }

  const scanned: Record<string, FileEntry> = Object.create(null);
  await mapLimit([...files], concurrency, async path => {
    checkAborted();
    const stat = await adapter.stat(path);
    if (!stat || stat.type !== "file") throw new Error(`File changed during scan: ${path}`);
    const { mtime, size } = stat;
    if (sizeLimit > 0 && size > sizeLimit) {
      skippedOversizedPaths.push(path);
      return;
    }
    const cached = options.cached?.[path];
    if (!options.forceRehash && cached && !cached.deleted && !cached.verifyNextScan && cached.mtime === mtime &&
        cached.size === size && /^[a-f0-9]{64}$/.test(cached.hash)) {
      scanned[path] = { mtime, size, hash: cached.hash };
      return;
    }
    const bytes = new Uint8Array(await adapter.readBinary(path));
    const after = await adapter.stat(path);
    if (bytes.byteLength !== size || after?.type !== "file" || after.size !== size || after.mtime !== mtime) {
      throw new Error(`File changed during scan: ${path}`);
    }
    scanned[path] = { mtime, size, hash: await sha256Hex(bytes) };
  });
  return { files: scanned, skippedUnsafePaths: [...skippedUnsafePaths].sort(),
    skippedOversizedPaths: skippedOversizedPaths.sort() };
}
