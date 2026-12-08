import { describe, expect, it, vi } from "vitest";
import { scanVault } from "../src/sync/scanner";
import type { VaultAdapter } from "../src/types";
import { mapLimit, retryWithBackoff } from "../src/utils/concurrency";
import { createIgnoreMatcher } from "../src/utils/ignore";
import { conflictPath, hasNonPortableName, isCanonicalVaultPath, normalizeVaultPath, parentPath } from "../src/utils/path";

const pluginId = "s3-e2ee-sync";
const ownDir = `.obsidian/plugins/${pluginId}`;

function scannerFixture(paths: string[], hideDotFolders = false) {
  const data = new Map(paths.map(path => [path, new TextEncoder().encode(path)]));
  const folders = new Set([""]);
  for (const path of paths) {
    for (let folder = parentPath(path); folder; folder = parentPath(folder)) folders.add(folder);
  }
  const adapter = {
    list: vi.fn(async (dir: string) => ({
      files: [...data.keys()].filter(path => parentPath(path) === dir),
      folders: [...folders].filter(path => path && parentPath(path) === dir &&
        !(hideDotFolders && !dir && path.startsWith("."))),
    })),
    exists: vi.fn(async (path: string) => data.has(path) || folders.has(path)),
    stat: vi.fn(async (path: string) => {
      const content = data.get(path);
      return content ? { type: "file" as const, mtime: 42, size: content.byteLength } : null;
    }),
    readBinary: vi.fn(async (path: string) => data.get(path)!.slice().buffer),
    writeBinary: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
  } satisfies VaultAdapter;
  return adapter;
}

describe("sync scope", () => {
  const ignored = createIgnoreMatcher(pluginId);
  it.each([
    "notes/工作.md", "assets/dog.png", ".obsidian/appearance.json",
    ".obsidian/themes/日落/theme.css", ".obsidian/snippets/notes.css",
    ".obsidian/plugins/other/data.json", `${ownDir}/main.js`, `${ownDir}/manifest.json`,
    ".obsidian2/workspace.json", "nested/notes.git/HEAD",
  ])("includes %s", path => expect(ignored(path)).toBe(false));

  it.each([
    ".obsidian/workspace.json", ".obsidian/workspace-mobile.json", ".obsidian/app.json",
    ".obsidian/community-plugins.json", ".obsidian/other/notes.md", ".obsidian/appearance.json/sub",
    `${ownDir}/data.json`, `${ownDir}/local-manifest.json`, `${ownDir}/download.tmp`,
    ".OBSIDIAN/plugins/S3-E2EE-SYNC/DATA.JSON", ".git/HEAD", "nested/.git/config",
    ".DS_Store", "nested/.DS_Store", "Thumbs.db", "assets/Thumbs.db", ".trash", ".trash/deleted.md",
  ])("excludes %s", path => expect(ignored(path)).toBe(true));

  it("allows traversal of configured directories and prunes excluded subtrees", () => {
    for (const path of [".obsidian", ".obsidian/plugins", ".obsidian/snippets", ".obsidian/themes"]) {
      expect(ignored(path, true)).toBe(false);
    }
    for (const path of [".obsidian/workspace", ".obsidian/appearance.json", "nested/.git"]) {
      expect(ignored(path, true)).toBe(true);
    }
  });

  it("supports rooted folder prefixes, exact paths, literal punctuation and * or ** globs", () => {
    const matches = createIgnoreMatcher(pluginId, [
      " private/ ", "notes/秘密.md", "attachments/*.psd", "work/**/draft-*.md",
      "**/caches/", "*.bak", "journal/[top]+.md", "assets/large/**",
    ].join("\r\n"));
    for (const path of [
      "private/projects/a.md", "notes/秘密.md", "attachments/test.psd", "work/draft-a.md",
      "work/2026/12/draft-v2.md", "work/caches/index/1", "caches/file", "x/log.bak",
      "journal/[top]+.md",
    ]) expect(matches(path), path).toBe(true);
    for (const path of [
      "privately/file.md", "other/private/file.md", "notes/秘密.md.bak2", "attachments/raw/file.psd",
      "work/drafts.md", "journal/t.md", "new/work/draft-1.md",
    ]) expect(matches(path), path).toBe(false);
    expect(matches("assets/large", true)).toBe(true);
    expect(matches("assets/large/atlases/main.png")).toBe(true);
  });

  it("protects secrets and limits scope in a customized config directory", () => {
    const matches = createIgnoreMatcher(pluginId, "", ".mobile-settings");
    expect(matches(`.mobile-settings/plugins/${pluginId}/data.json`)).toBe(true);
    expect(matches(".mobile-settings/hotkeys.json")).toBe(true);
    expect(matches(".mobile-settings/themes/base/theme.css")).toBe(false);
    expect(matches(`${ownDir}/data.json`)).toBe(true);
    const customInstall = createIgnoreMatcher(pluginId, "", ".mobile-settings", "extensions/sync");
    expect(customInstall("extensions/sync/data.json")).toBe(true);
    expect(customInstall("extensions/sync/local-manifest.json")).toBe(true);
    expect(customInstall("extensions/sync/local-manifest.tmp")).toBe(true);
    expect(customInstall("extensions/sync/main.js")).toBe(false);
  });
});

describe("vault scanner", () => {
  it.each([false, true])("discovers hidden settings once with hidden root listings = %s", async hide => {
    const included = [
      "Inbox/笔记.md", "files/picture.jpg", ".obsidian/appearance.json",
      ".obsidian/themes/color/theme.css", ".obsidian/plugins/demo/main.js", "__proto__",
    ];
    const adapter = scannerFixture([...included,
      "private/secret.md", ".obsidian/workspace.json", ".obsidian/other/sub/file.md",
      `${ownDir}/local-manifest.json`, `${ownDir}/data.json`, `${ownDir}/download.tmp`,
      "Inbox/.git/config", "files/Thumbs.db",
    ], hide);
    const { files: scanned } = await scanVault(adapter, { selfPluginId: pluginId, customIgnores: "private/" });
    expect(Object.keys(scanned).sort()).toEqual(included.sort());
    expect(scanned["__proto__"].hash).toMatch(/^[a-f0-9]{64}$/);
    expect(adapter.list.mock.calls.filter(([dir]) => dir === ".obsidian")).toHaveLength(1);
    expect(adapter.exists).toHaveBeenCalledWith(".obsidian");
    expect(adapter.list).not.toHaveBeenCalledWith(".obsidian/other");
    expect(adapter.list).not.toHaveBeenCalledWith("private");
    expect(adapter.readBinary.mock.calls.map(([path]) => path).sort()).toEqual(included);
  });

  it("reuses matching file stats and hashes, but reads all bytes when forced", async () => {
    const adapter = scannerFixture(["notes/a.md", "notes/b.md"]);
    const options = { selfPluginId: pluginId };
    const { files: cached } = await scanVault(adapter, options);
    adapter.readBinary.mockClear();
    expect((await scanVault(adapter, { ...options, cached })).files).toEqual(cached);
    expect(adapter.readBinary).not.toHaveBeenCalled();
    expect((await scanVault(adapter, { ...options, cached, forceRehash: true })).files).toEqual(cached);
    expect(adapter.readBinary).toHaveBeenCalledTimes(2);
  });

  it("rehashes a tombstone, changed stat, or download flagged for verification", async () => {
    const adapter = scannerFixture(["a.md", "b.md", "c.md", "d.md"]);
    const options = { selfPluginId: pluginId };
    const { files: cached } = await scanVault(adapter, options);
    cached["a.md"].deleted = true;
    cached["b.md"].mtime--;
    cached["c.md"].size++;
    cached["d.md"].verifyNextScan = true;
    adapter.readBinary.mockClear();
    const { files: scanned } = await scanVault(adapter, { ...options, cached });
    expect(adapter.readBinary.mock.calls.map(([path]) => path).sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(scanned["a.md"].deleted).toBeUndefined();
    expect(scanned["d.md"].verifyNextScan).toBeUndefined();
  });

  it("fails a scan on unstable reads or adapter errors", async () => {
    const adapter = scannerFixture(["a.md"]);
    adapter.readBinary.mockResolvedValueOnce(new ArrayBuffer(0));
    await expect(scanVault(adapter, { selfPluginId: pluginId })).rejects.toThrow("changed during scan");
    adapter.list.mockRejectedValueOnce(new Error("Cannot access vault"));
    await expect(scanVault(adapter, { selfPluginId: pluginId })).rejects.toThrow("Cannot access vault");
  });

  it("reports non-portable children, prunes unsafe folders, and ignores excluded names first", async () => {
    const unsafe = ["Icon\r", "notes/old:name.md", "bad.", "bad ", "NUL", "com1.txt", "CON",
      "notes/a?b.md", "notes/a\\b.md", "COM³.txt"];
    const adapter = scannerFixture([...unsafe.filter(path => path !== "CON"), "CON/file.md", "notes/ok.md",
      ".trash/old.md", ".git/HEAD", "ignored:dir/file.md", "hidden:.bak"]);
    const scan = await scanVault(adapter, { selfPluginId: pluginId, customIgnores: "ignored:dir/\n*.bak" });
    expect(scan.skippedUnsafePaths).toEqual(unsafe.sort());
    expect(Object.keys(scan.files)).toEqual(["notes/ok.md"]);
    expect(adapter.stat.mock.calls).toEqual([["notes/ok.md"], ["notes/ok.md"]]);
    expect(adapter.list.mock.calls.map(([dir]) => dir).sort()).toEqual(["", "notes"]);
  });

  it("checks the size cap before reading or using a cached hash, including on forced scans", async () => {
    const adapter = scannerFixture(["ab", "abc"]);
    const options = { selfPluginId: pluginId };
    const { files: cached } = await scanVault(adapter, options);
    for (const forceRehash of [false, true]) {
      adapter.readBinary.mockClear();
      const result = await scanVault(adapter, { ...options, maxFileSizeMB: 2 / (1024 * 1024), cached, forceRehash });
      expect(Object.keys(result.files)).toEqual(["ab"]);
      expect(result.skippedOversizedPaths).toEqual(["abc"]);
      expect(adapter.readBinary).not.toHaveBeenCalledWith("abc");
    }
  });

  it("rejects unexpected paths in adapter listings", async () => {
    const adapter = scannerFixture([]);
    adapter.list.mockResolvedValueOnce({ folders: [], files: ["outside/fake.md"] });
    await expect(scanVault(adapter, { selfPluginId: pluginId })).rejects.toThrow("Unexpected path");
    expect(adapter.readBinary).not.toHaveBeenCalled();
  });
});

describe("portable paths", () => {
  it("distinguishes legacy non-portable names from traversal and noncanonical manifest paths", () => {
    for (const path of ["Icon\r", "notes/nul.txt", "notes/old?.md", "p/COM¹.txt"]) {
      expect(isCanonicalVaultPath(path)).toBe(true);
      expect(hasNonPortableName(path)).toBe(true);
    }
    for (const path of ["", "/", "a//b", "a/../b", "a/.", "./", "C:/n.md", "a\\b", "a\0b"]) {
      expect(isCanonicalVaultPath(path)).toBe(false);
    }
  });
  it.each(["../notes.md", "a/../notes", "/absolute", "C:/vault", "\\\\server\\share", "a\0b",
    "config./data.json", ".obsidian/plugins/sync/data.json:stream", "NUL.txt"])("rejects unsafe path %s", path => {
    expect(() => normalizeVaultPath(path)).toThrow();
  });

  it("normalizes separators and names conflict copies next to the original", () => {
    const time = new Date(2026, 0, 9, 7, 1, 3);
    expect(normalizeVaultPath("./notes\\2026//day.md")).toBe("notes/2026/day.md");
    expect(conflictPath("notes/原文件名.md", time)).toBe("notes/原文件名.conflict-20260109-070103.md");
    expect(conflictPath("notes.v1/README", time)).toBe("notes.v1/README.conflict-20260109-070103");
    expect(conflictPath(".config", time)).toBe(".config.conflict-20260109-070103");
  });
});

describe("bounded work", () => {
  it("limits parallel work while retaining input order", async () => {
    let active = 0;
    let maximum = 0;
    expect(await mapLimit([4, 3, 2, 1], 2, async item => {
      maximum = Math.max(maximum, ++active);
      await Promise.resolve();
      active--;
      return item * 2;
    })).toEqual([8, 6, 4, 2]);
    expect(maximum).toBe(2);
  });

  it("drains other active workers and stops dispatch after a failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started: number[] = [];
    const finished: number[] = [];
    const pool = mapLimit([0, 1, 2, 3], 2, async item => {
      started.push(item);
      if (item === 0) throw Error("transfer failed");
      await gate;
      finished.push(item);
    });
    let settled = false;
    void pool.catch(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await expect(pool).rejects.toThrow("transfer failed");
    expect(started).toEqual([0, 1]);
    expect(finished).toEqual([1]);
  });

  it("retries transient failures at most three times and propagates permanent ones immediately", async () => {
    const temporary = vi.fn().mockRejectedValue(Error("temporary"));
    await expect(retryWithBackoff(temporary, () => true, { baseDelayMs: 0 })).rejects.toThrow("temporary");
    expect(temporary).toHaveBeenCalledTimes(4);
    const permanent = vi.fn().mockRejectedValue(Error("permanent"));
    await expect(retryWithBackoff(permanent, () => false)).rejects.toThrow("permanent");
    expect(permanent).toHaveBeenCalledTimes(1);
  });
});
