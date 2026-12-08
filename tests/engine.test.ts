import { describe, expect, it, vi } from "vitest";
import { decrypt, encrypt, fromBase64, objectKey, sha256Hex, toBase64 } from "../src/crypto/aes";
import { S3Client, ReadOnlyModeError, type HttpRequest, type HttpRequester } from "../src/s3/client";
import { SyncEngine } from "../src/sync/engine";
import type { Manifest, PluginSettings, VaultAdapter } from "../src/types";
import { parentPath } from "../src/utils/path";

const utf8 = new TextEncoder();
const decode = new TextDecoder();
const ROOT = "manifest.enc";
const CACHE = ".obsidian/plugins/self/local-manifest.json";
const defaults: PluginSettings = {
  endpoint: "https://store.invalid", region: "us-east-1", bucket: "test", forcePathStyle: true,
  accessKeyId: "id", secretAccessKey: "secret", encryptionKey: toBase64(new Uint8Array(32).fill(7)),
  syncMode: "bidirectional", skipDesktopOnlyPlugins: true, startupAutoSync: false,
  autoSyncOnChange: false, autoSyncInterval: false, notifyOnAutoSync: true,
  intervalMinutes: 15, debounceSeconds: 5, concurrency: 4, maxFileSizeMB: 0, customIgnorePaths: "",
};
const key = fromBase64(defaults.encryptionKey);

class MemoryVault implements VaultAdapter {
  files = new Map<string, { bytes: ArrayBuffer; mtime: number }>();
  folders = new Set([""]);
  reads: string[] = [];
  private clock = 1000;
  async mkdir(path: string) {
    if (!this.folders.has(parentPath(path)) || this.files.has(path)) throw new Error("invalid mkdir " + path);
    this.folders.add(path);
  }
  async text(path: string, content: string) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) await this.mkdir(segments.slice(0, i).join("/"));
    await this.writeBinary(path, utf8.encode(content).buffer);
  }
  content(path: string) { return decode.decode(this.files.get(path)!.bytes); }
  async list(path: string) {
    if (!this.folders.has(path)) throw new Error("Missing folder " + path);
    return { files: [...this.files.keys()].filter(p => parentPath(p) === path),
      folders: [...this.folders].filter(p => p && parentPath(p) === path) };
  }
  async exists(path: string) { return this.files.has(path) || this.folders.has(path); }
  async stat(path: string) {
    const file = this.files.get(path);
    if (file) return { type: "file" as const, mtime: file.mtime, size: file.bytes.byteLength };
    return this.folders.has(path) ? { type: "folder" as const, size: 0, mtime: 0 } : null;
  }
  async readBinary(path: string) {
    this.reads.push(path);
    const file = this.files.get(path);
    if (!file) throw new Error("Missing file " + path);
    return file.bytes.slice(0);
  }
  async writeBinary(path: string, bytes: ArrayBuffer, options?: { mtime?: number }) {
    if (!this.folders.has(parentPath(path)) || this.folders.has(path)) throw new Error("invalid write " + path);
    this.files.set(path, { bytes: bytes.slice(0), mtime: options?.mtime ?? this.clock++ });
  }
  async remove(path: string) {
    if (this.files.delete(path)) return;
    if (this.folders.has(path)) {
      const entries = await this.list(path);
      if (!entries.files.length && !entries.folders.length) {
        this.folders.delete(path);
        return;
      }
    }
    throw new Error("Missing file or non-empty folder " + path);
  }
}

class MemoryS3 {
  objects = new Map<string, { etag: string; bytes: ArrayBuffer }>();
  log: { method: string; key: string; headers: Record<string, string> }[] = [];
  before?: (method: string, key: string, request: HttpRequest) => Promise<number | void>;
  private generation = 1;
  store(path: string, bytes: ArrayBuffer) {
    const etag = '"' + this.generation++ + '"';
    this.objects.set(path, { etag, bytes: bytes.slice(0) });
    return etag;
  }
  request: HttpRequester = async req => {
    const key = new URL(req.url).pathname.slice("/test/".length);
    this.log.push({ method: req.method, key, headers: req.headers });
    const forced = await this.before?.(req.method, key, req);
    const previous = this.objects.get(key);
    let status = forced || 200;
    let etag = previous?.etag || "";
    let body = new ArrayBuffer(0);
    if (!forced) {
      if (req.headers["if-none-match"] === "*" && previous ||
          req.headers["if-match"] && previous?.etag !== req.headers["if-match"]) status = 412;
      else if (req.method === "PUT") etag = this.store(key, req.body!);
      else if (req.method === "DELETE") this.objects.delete(key);
      else if (!previous) status = 404;
      else if (req.method === "GET") body = previous.bytes.slice(0);
    }
    return { status, headers: { ETag: etag }, arrayBuffer: body };
  };
  async manifest(): Promise<Manifest> {
    return JSON.parse(decode.decode(await decrypt(key, ROOT, new Uint8Array(this.objects.get(ROOT)!.bytes))));
  }
  async setManifest(manifest: Manifest) {
    this.store(ROOT, (await encrypt(key, ROOT, utf8.encode(JSON.stringify(manifest)))).buffer);
  }
}

function device(remote: MemoryS3, options: Partial<PluginSettings> = {}, isMobile = false, adapter = new MemoryVault(),
    engineOptions: Partial<ConstructorParameters<typeof SyncEngine>[0]> = {}) {
  const settings = { ...defaults, ...options };
  const client = new S3Client(settings, remote.request, { readOnly: settings.syncMode === "pull-only" });
  return { vault: adapter, settings, client, engine: new SyncEngine({ adapter, settings, client, selfPluginId: "self",
    isMobile, lockRetryDelayMs: 0, ...engineOptions }) };
}
async function paired(path = "doc.md") {
  const remote = new MemoryS3();
  const a = device(remote);
  const b = device(remote);
  await a.vault.text(path, "base");
  await a.engine.sync();
  await b.engine.sync();
  remote.log.length = 0;
  return { a, b, remote };
}

describe("vault replication over an in-memory HTTP S3 service", () => {
  it("encrypts names, content and manifest, publishes objects first, then sends only HEAD on an unchanged run", async () => {
    const remote = new MemoryS3();
    const { vault, engine } = device(remote);
    await vault.text("notes/原文件.md", "a secret note");
    await vault.text("logo.png", "binary");
    expect(await engine.sync()).toMatchObject({ uploaded: 2, downloaded: 0 });
    const writes = remote.log.filter(r => r.method === "PUT");
    expect(writes.map(r => r.key)).toEqual([expect.stringMatching(/^objects\/[a-f0-9]{64}\.enc$/),
      expect.stringMatching(/^objects\/[a-f0-9]{64}\.enc$/), ROOT]);
    expect(writes.at(-1)!.headers["if-none-match"]).toBe("*");
    expect(Object.keys((await remote.manifest()).files).sort()).toEqual(["logo.png", "notes/原文件.md"]);
    for (const object of remote.objects.values()) expect(decode.decode(object.bytes)).not.toContain("a secret note");
    remote.log.length = 0;
    vault.reads.length = 0;
    expect(await engine.sync()).toMatchObject({ status: "up-to-date", uploaded: 0, downloaded: 0 });
    expect(remote.log.map(r => [r.method, r.key])).toEqual([["HEAD", ROOT]]);
    expect(vault.reads).toEqual([CACHE]);
  });

  it("combines independent changes, preserves identical concurrent edits, and propagates tombstones", async () => {
    const { a, b, remote } = await paired();
    await a.vault.text("from-a.md", "A");
    await a.vault.text("doc.md", "same");
    await b.vault.text("from-b.md", "B");
    await b.vault.text("doc.md", "same");
    await a.engine.sync();
    expect(await b.engine.sync()).toMatchObject({ uploaded: 1, downloaded: 1, conflicts: 0 });
    expect((await a.engine.sync()).downloaded).toBe(1);
    expect(a.vault.content("from-b.md")).toBe("B");
    expect(b.vault.content("from-a.md")).toBe("A");
    remote.log.length = 0;
    await b.vault.remove("doc.md");
    await b.engine.sync();
    const actions = remote.log.filter(r => r.key === ROOT && r.method === "PUT" || r.method === "DELETE");
    expect(actions.map(r => r.method)).toEqual(["PUT"]);
    expect((await remote.manifest()).files["doc.md"].deleted).toBe(true);
    await a.engine.sync();
    expect(await a.vault.exists("doc.md")).toBe(false);
  });

  it.each(["原文件.md", "README"])("backs up divergent edits before replacing %s and later syncs that backup", async path => {
    const { a, b, remote } = await paired(path);
    await a.vault.text(path, "remote edit");
    await b.vault.text(path, "device edit");
    await a.engine.sync();
    expect(await b.engine.sync()).toMatchObject({ conflicts: 1, downloaded: 1 });
    const backup = [...b.vault.files.keys()].find(p => p.includes(".conflict-"))!;
    expect(backup).toMatch(path.endsWith(".md") ? /^原文件\.conflict-\d{8}-\d{6}\.md$/ : /^README\.conflict-\d{8}-\d{6}$/);
    expect(b.vault.content(backup)).toBe("device edit");
    expect(b.vault.content(path)).toBe("remote edit");
    expect((await b.engine.sync()).uploaded).toBe(1);
    expect((await remote.manifest()).files[backup]).toBeDefined();
  });

  it("restores local modifications over remote deletes and remote modifications over local deletes", async () => {
    const { a, b } = await paired();
    await a.vault.remove("doc.md");
    await a.engine.sync();
    await b.vault.text("doc.md", "after removal");
    expect((await b.engine.sync()).uploaded).toBe(1);
    await a.engine.sync();
    expect(a.vault.content("doc.md")).toBe("after removal");
    await b.vault.remove("doc.md");
    await a.vault.text("doc.md", "after b removed");
    await a.engine.sync();
    expect((await b.engine.sync()).downloaded).toBe(1);
    expect(b.vault.content("doc.md")).toBe("after b removed");
  });

  it.each(["HEAD", "PUT"])("remerges when another writer commits during the final %s", async gate => {
    const { a, b, remote } = await paired();
    await a.vault.text("doc.md", "from A");
    await a.vault.text("new.md", "keep me too");
    await b.vault.text("doc.md", "from B");
    let heads = 0;
    let raced = false;
    remote.before = async (method, path) => {
      if (method === "HEAD" && path === ROOT) heads++;
      if (!raced && path === ROOT && method === gate && (gate === "PUT" || heads === 2)) {
        raced = true;
        await b.engine.sync();
      }
    };
    expect(await a.engine.sync()).toMatchObject({ downloaded: 1, conflicts: 1 });
    expect(raced).toBe(true);
    expect(a.vault.content("doc.md")).toBe("from B");
    expect(a.vault.content([...a.vault.files.keys()].find(p => p.includes(".conflict-"))!)).toBe("from A");
    const reader = device(remote);
    await reader.engine.sync();
    expect(reader.vault.content("new.md")).toBe("keep me too");
    expect(reader.vault.content("doc.md")).toBe("from B");
  });

  it("keeps a committed file readable if a staged replacement never commits", async () => {
    const { a, remote } = await paired();
    const before = remote.objects.get(ROOT)!.etag;
    await a.vault.text("doc.md", "uncommitted");
    remote.before = async (method, path) => method === "PUT" && path === ROOT ? 403 : undefined;
    await expect(a.engine.sync()).rejects.toThrow(/403/);
    expect(remote.objects.get(ROOT)!.etag).toBe(before);
    const reader = device(remote);
    await reader.engine.sync();
    expect(reader.vault.content("doc.md")).toBe("base");
    remote.before = undefined;
    await a.engine.sync();
    await reader.engine.sync();
    expect(reader.vault.content("doc.md")).toBe("uncommitted");
  });

  it("keeps the manifest and baseline untouched when an object upload fails", async () => {
    const remote = new MemoryS3();
    const { vault, engine } = device(remote);
    await vault.text("broken.md", "hello");
    remote.before = async method => method === "PUT" ? 403 : undefined;
    await expect(engine.sync()).rejects.toThrow(/403/);
    expect(remote.log.some(r => r.key === ROOT && r.method === "PUT")).toBe(false);
    expect(await vault.exists(CACHE)).toBe(false);
    remote.before = undefined;
    expect((await engine.sync()).uploaded).toBe(1);
  });

  it("blocks mobile remote mutations in the engine and client, preserving unsent edits on overwrite or removal", async () => {
    const { a, remote } = await paired();
    const phone = device(remote, { syncMode: "pull-only" }, true);
    const put = vi.spyOn(phone.client, "putObject");
    const del = vi.spyOn(phone.client, "deleteObject");
    await phone.vault.text("private.md", "device-only");
    await phone.engine.sync();
    await phone.vault.text("doc.md", "unsent text");
    await a.vault.remove("doc.md");
    await a.engine.sync();
    remote.log.length = 0;
    expect(await phone.engine.sync()).toMatchObject({ uploaded: 0, deleted: 1, conflicts: 1 });
    expect(await phone.vault.exists("doc.md")).toBe(false);
    expect(phone.vault.content("private.md")).toBe("device-only");
    expect(phone.vault.content([...phone.vault.files.keys()].find(p => p.includes(".conflict-"))!)).toBe("unsent text");
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    await expect(phone.client.putObject(ROOT, new Uint8Array())).rejects.toBeInstanceOf(ReadOnlyModeError);
    await expect(phone.client.deleteObject(ROOT)).rejects.toBeInstanceOf(ReadOnlyModeError);
    expect(remote.log.some(r => ["PUT", "DELETE"].includes(r.method))).toBe(false);
  });

  it.each(["fast", "missing", "stale"])("filters desktop plugins using %s metadata", async mode => {
    const remote = new MemoryS3();
    const a = device(remote);
    const plugin = ".obsidian/plugins/desktop/";
    await a.vault.text(plugin + "manifest.json", JSON.stringify({ isDesktopOnly: true }));
    await a.vault.text(plugin + "main.js", "desktop code");
    await a.vault.text("note.md", "works everywhere");
    await a.engine.sync();
    const manifest = await remote.manifest();
    expect(manifest.pluginMeta?.desktop).toEqual({ manifestHash: manifest.files[plugin + "manifest.json"].hash, isDesktopOnly: true });
    if (mode === "missing") delete manifest.pluginMeta;
    if (mode === "stale") manifest.pluginMeta!.desktop = { manifestHash: "outdated", isDesktopOnly: false };
    if (mode !== "fast") await remote.setManifest(manifest);
    remote.log.length = 0;
    const phone = device(remote, { syncMode: "pull-only" }, true);
    expect(await phone.engine.sync()).toMatchObject({ downloaded: 1, needsReload: false });
    expect(await phone.vault.exists(plugin + "main.js")).toBe(false);
    const keys = remote.log.filter(r => r.method === "GET").map(r => r.key);
    expect(keys).not.toContain(manifest.files[plugin + "main.js"].objectKey);
    expect(keys.filter(k => k === ROOT)).toHaveLength(1);
    expect(keys).toHaveLength(mode === "fast" ? 2 : 3);
    phone.settings.skipDesktopOnlyPlugins = false;
    expect(await phone.engine.sync()).toMatchObject({ downloaded: 2, needsReload: true });
  });

  it.each([".obsidian/themes/theme/theme.css", ".obsidian/plugins/portable/main.js"])("requests reload after downloading and deleting %s", async path => {
    const remote = new MemoryS3();
    const a = device(remote);
    const b = device(remote);
    await a.vault.text(path, "example");
    await a.engine.sync();
    expect((await b.engine.sync()).needsReload).toBe(true);
    await a.vault.remove(path);
    await a.engine.sync();
    expect((await b.engine.sync()).needsReload).toBe(true);
  });

  it("returns a busy result for an overlapping sync", async () => {
    const { a } = await paired();
    const first = a.engine.sync();
    expect(a.engine.isSyncing).toBe(true);
    expect((await a.engine.sync()).status).toBe("busy");
    await first;
    expect(a.engine.isSyncing).toBe(false);
  });

  it("preserves ignored remote records on commit and protects the local baseline from remote paths", async () => {
    const { a, remote } = await paired();
    const manifest = await remote.manifest();
    manifest.files[CACHE] = manifest.files["doc.md"];
    await remote.setManifest(manifest);
    a.settings.customIgnorePaths = "doc.md";
    await a.vault.remove("doc.md");
    await a.vault.text("new.md", "new");
    await a.engine.sync();
    expect((await remote.manifest()).files["doc.md"].deleted).toBeFalsy();
    expect(JSON.parse(a.vault.content(CACHE)).version).toBe(1);
    const unsafe = await remote.manifest();
    unsafe.files["../elsewhere"] = unsafe.files["doc.md"];
    await remote.setManifest(unsafe);
    await expect(a.engine.sync()).rejects.toThrow(/path/i);
  });

  it("stops safely if the root manifest disappears", async () => {
    const { a, remote } = await paired();
    remote.objects.delete(ROOT);
    await expect(a.engine.sync()).rejects.toThrow(/missing/);
    expect(a.vault.content("doc.md")).toBe("base");
  });

  it("refuses names that would collapse onto one local file before any writes", async () => {
    const { a, remote } = await paired("Note.md");
    await a.vault.text("note.md", "another file");
    remote.log.length = 0;
    await expect(a.engine.sync()).rejects.toThrow(/Conflicting vault names/);
    expect(remote.log.some(r => r.method === "PUT" || r.method === "DELETE")).toBe(false);
    expect(a.vault.content("Note.md")).toBe("base");
    expect(a.vault.content("note.md")).toBe("another file");
  });

  it("applies a case-only rename in both directions", async () => {
    const { a, b } = await paired("Note.md");
    await a.vault.remove("Note.md");
    await a.vault.text("note.md", "base");
    await a.engine.sync();
    await b.engine.sync();
    expect(await b.vault.exists("Note.md")).toBe(false);
    expect(b.vault.content("note.md")).toBe("base");
    expect((await b.engine.sync()).status).toBe("up-to-date");
  });

  it("still filters a desktop plugin when its manifest file is individually ignored", async () => {
    const remote = new MemoryS3();
    const a = device(remote);
    const path = ".obsidian/plugins/desktop/";
    await a.vault.text(path + "manifest.json", '{"isDesktopOnly":true}');
    await a.vault.text(path + "main.js", "desktop only");
    await a.engine.sync();
    const m = await remote.manifest();
    delete m.pluginMeta;
    await remote.setManifest(m);
    const phone = device(remote, { syncMode: "pull-only", customIgnorePaths: path + "manifest.json" }, true);
    expect(await phone.engine.sync()).toMatchObject({ downloaded: 0, needsReload: false });
    expect(await phone.vault.exists(path + "main.js")).toBe(false);
  });

  it("keeps an edit saved while its conflict copy was being written", async () => {
    const { a, b } = await paired();
    await a.vault.text("doc.md", "remote");
    await a.engine.sync();
    await b.vault.text("doc.md", "first local");
    const write = b.vault.writeBinary.bind(b.vault);
    vi.spyOn(b.vault, "writeBinary").mockImplementation(async (path, data) => {
      await write(path, data);
      if (path.includes(".conflict-")) await write("doc.md", utf8.encode("newer local").buffer);
    });
    await expect(b.engine.sync()).rejects.toThrow(/changed during sync/);
    expect(b.vault.content("doc.md")).toBe("newer local");
    expect(b.vault.content([...b.vault.files.keys()].find(p => p.includes(".conflict-"))!)).toBe("first local");
  });

  it("recovers the baseline from an interrupted cache write", async () => {
    const { a, remote } = await paired();
    await a.vault.text(CACHE, "{");
    remote.log.length = 0;
    expect((await a.engine.sync()).status).toBe("up-to-date");
    expect(remote.log.map(r => r.method)).toEqual(["HEAD"]);
    await a.vault.remove("doc.md");
    await a.engine.sync();
    expect((await remote.manifest()).files["doc.md"].deleted).toBe(true);
  });

  it("refreshes touched timestamps without transferring any S3 bytes", async () => {
    const { a, remote } = await paired();
    await a.vault.text("doc.md", "base");
    expect((await a.engine.sync()).status).toBe("up-to-date");
    a.vault.reads.length = 0;
    expect((await a.engine.sync()).status).toBe("up-to-date");
    expect(a.vault.reads).toEqual([CACHE]);
    expect(remote.log.map(r => r.method)).toEqual(["HEAD", "HEAD"]);
  });

  it("applies a tracked directory to file transition without removing unrelated files", async () => {
    const { a, b } = await paired("old/sub/note.md");
    await a.vault.remove("old/sub/note.md");
    await a.vault.remove("old/sub");
    await a.vault.remove("old");
    await a.vault.text("old", "now a file");
    await a.engine.sync();
    b.settings.customIgnorePaths = "*.local";
    await b.vault.text("old/keep.local", "must survive");
    await expect(b.engine.sync()).rejects.toThrow(/non-empty folder/);
    expect(b.vault.content("old/keep.local")).toBe("must survive");
    await b.vault.remove("old/keep.local");
    await b.engine.sync();
    expect(b.vault.content("old")).toBe("now a file");
  });

  it("does not cache an incoming hash for a subsequent same-size edit with a newer timestamp", async () => {
    const { a, b } = await paired();
    await a.vault.text("doc.md", "new1");
    await a.engine.sync();
    const write = b.vault.writeBinary.bind(b.vault);
    vi.spyOn(b.vault, "writeBinary").mockImplementation(async (path, data) => {
      await write(path, data);
      if (path === "doc.md") await write(path, utf8.encode("new2").buffer);
    });
    await expect(b.engine.sync()).resolves.toMatchObject({ downloaded: 1 });
    expect(b.vault.content("doc.md")).toBe("new2");
    expect((await b.engine.sync()).uploaded).toBe(1);
  });
});

describe("immutable revision storage and maintenance", () => {
  it("uploads exactly one content-addressed object on edit without reading old ciphertext", async () => {
    const { a, remote } = await paired();
    const before = (await remote.manifest()).files["doc.md"].objectKey!;
    await a.vault.text("doc.md", "updated");
    await a.engine.sync();
    const hash = await sha256Hex(utf8.encode("updated"));
    const next = await objectKey(key, "doc.md\0" + hash);
    expect(remote.log.filter(r => r.key !== ROOT).map(r => [r.method, r.key])).toEqual([["PUT", next]]);
    expect(remote.log.filter(r => r.method === "GET")).toHaveLength(0);
    expect(remote.log.find(r => r.key === next)!.headers["if-none-match"]).toBe("*");
    const m = await remote.manifest();
    expect(m.files["doc.md"]).toMatchObject({ hash, objectKey: next });
    expect(m.gc).toEqual([{ key: before, queuedAt: expect.any(Number) }]);
    expect(remote.objects.has(before)).toBe(true);
    remote.log.length = 0;
    await a.engine.sync();
    expect(remote.log.map(r => r.method)).toEqual(["HEAD"]);
  });

  it("collects old revisions and prunes tombstones on later otherwise-idle runs", async () => {
    const remote = new MemoryS3();
    const a = device(remote, {}, false, undefined, { gcGraceMs: 1000, tombstoneRetentionMs: 2000 });
    const time = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      await a.vault.text("doc.md", "x");
      await a.engine.sync();
      const original = (await remote.manifest()).files["doc.md"].objectKey!;
      await a.vault.remove("doc.md");
      await a.engine.sync();
      expect((await remote.manifest()).files["doc.md"]).toMatchObject({ deleted: true, mtime: 10_000 });
      time.mockReturnValue(10_999);
      await a.engine.sync();
      expect(remote.objects.has(original)).toBe(true);
      time.mockReturnValue(11_001);
      await a.engine.sync();
      expect(remote.objects.has(original)).toBe(false);
      expect((await remote.manifest()).gc ?? []).toHaveLength(0);
      expect(remote.log.find(r => r.method === "DELETE")!.headers["if-match"]).toBeUndefined();
      time.mockReturnValue(12_001);
      await a.engine.sync();
      expect((await remote.manifest()).files["doc.md"]).toBeUndefined();
    } finally { time.mockRestore(); }
  });

  it("preserves live keys on explicit cleanup, including keys shared with ignored entries", async () => {
    const { a, remote } = await paired();
    const m = await remote.manifest();
    const original = m.files["doc.md"].objectKey!;
    m.files["private.md"] = m.files["doc.md"];
    m.gc = [{ key: original, queuedAt: 1 }];
    await remote.setManifest(m);
    a.settings.customIgnorePaths = "private.md";
    await a.vault.text("doc.md", "next");
    await a.engine.sync();
    const cleaner = device(remote, {}, false, undefined, { gcGraceMs: 0 });
    await cleaner.vault.text("local-only.md", "unsent");
    await cleaner.engine.cleanup();
    expect((await remote.manifest()).files["local-only.md"]).toBeUndefined();
    expect(remote.objects.has(original)).toBe(true);
    expect((await remote.manifest()).gc ?? []).toHaveLength(0);
  });

  it("holds a reservation across an unconditioned R2 delete while allowing unrelated writes", async () => {
    const { a, b, remote } = await paired();
    await a.vault.text("doc.md", "updated");
    await a.engine.sync();
    await b.engine.sync();
    const oldKey = (await remote.manifest()).gc![0].key;
    const cleaner = device(remote, {}, false, undefined, { gcGraceMs: 0 });
    let raced = false;
    remote.before = async (method, object) => {
      if (method !== "DELETE" || object !== oldKey || raced) return;
      raced = true;
      await b.vault.text("other.md", "unrelated");
      await b.engine.sync();
      await b.vault.text("doc.md", "base");
      await expect(b.engine.sync()).rejects.toThrow(/reserved this file revision/);
      expect((await remote.manifest()).files["doc.md"].objectKey).not.toBe(oldKey);
    };
    await cleaner.engine.cleanup();
    expect(raced).toBe(true);
    expect(remote.objects.has(oldKey)).toBe(false);
    await b.engine.sync();
    expect((await remote.manifest()).files["doc.md"].objectKey).toBe(oldKey);
    expect(remote.objects.has(oldKey)).toBe(true);
    expect((await remote.manifest()).files["other.md"]).toBeDefined();
    const reader = device(remote);
    await reader.engine.sync();
    expect(reader.vault.content("doc.md")).toBe("base");
  });

  it("resumes an interrupted GC reservation after an engine restart", async () => {
    const { a, remote } = await paired();
    await a.vault.text("doc.md", "next");
    await a.engine.sync();
    const original = (await remote.manifest()).gc![0].key;
    let aborted = false;
    const cleaner = device(remote, {}, false, undefined, { gcGraceMs: 0, isAborted: () => aborted });
    remote.before = async (method, path) => { if (method === "PUT" && path === ROOT) aborted = true; };
    await expect(cleaner.engine.cleanup()).rejects.toThrow(/unloaded/);
    expect((await remote.manifest()).gc![0].owner).toBeTruthy();
    remote.before = undefined;
    const resumed = device(remote, {}, false, cleaner.vault, { gcGraceMs: 0 });
    await resumed.engine.cleanup();
    expect((await remote.manifest()).gc ?? []).toHaveLength(0);
    expect(remote.objects.has(original)).toBe(false);
  });

  it("recovers staged revisions from a rejected commit and collects abandoned uploads", async () => {
    const { a, remote } = await paired();
    await a.vault.text("doc.md", "abandoned");
    remote.before = async (m, object) => m === "PUT" && object === ROOT ? 403 : undefined;
    await expect(a.engine.sync()).rejects.toThrow(/403/);
    const abandoned = await objectKey(key, "doc.md\0" + await sha256Hex(utf8.encode("abandoned")));
    expect(remote.objects.has(abandoned)).toBe(true);
    const journal = [...a.vault.files.keys()].find(path => path.includes("/uploads-") && !path.endsWith(".tmp.tmp"))!;
    await a.vault.text(journal, "objects/incomplete");
    remote.before = undefined;
    await a.vault.text("doc.md", "replacement");
    await device(remote, {}, false, a.vault, { gcGraceMs: 0 }).engine.sync();
    expect(remote.objects.has(abandoned)).toBe(false);
    expect((await remote.manifest()).gc ?? []).toHaveLength(0);
  });

  it("reads legacy fixed-key files and moves edited files to immutable keys without reading the old object", async () => {
    const { remote } = await paired();
    const m = await remote.manifest();
    const old = await objectKey(key, "doc.md");
    const current = m.files["doc.md"].objectKey!;
    remote.store(old, remote.objects.get(current)!.bytes);
    remote.objects.delete(current);
    delete m.files["doc.md"].objectKey;
    const { revision: _revision, ...legacy } = m;
    remote.store(ROOT, (await encrypt(key, ROOT, utf8.encode(JSON.stringify(legacy)))).buffer);
    const reader = device(remote);
    await reader.engine.sync();
    expect(reader.vault.content("doc.md")).toBe("base");
    await reader.vault.text("doc.md", "new immutable");
    remote.log.length = 0;
    await reader.engine.sync();
    expect(remote.log.filter(r => r.method === "GET" && r.key !== ROOT)).toHaveLength(0);
    expect((await remote.manifest()).gc!.map(item => item.key)).toContain(old);
    expect((await remote.manifest()).files["doc.md"].objectKey).not.toBe(old);
  });
});

describe("safe reconciliation and resource limits", () => {
  it("preserves legacy nonportable remote and baseline entries while syncing portable names", async () => {
    const { a, remote } = await paired();
    const m = await remote.manifest();
    m.files["old?.md"] = m.files["doc.md"];
    await remote.setManifest(m);
    const cache = JSON.parse(a.vault.content(CACHE));
    cache.files["old?.md"] = cache.files["doc.md"];
    await a.vault.text(CACHE, JSON.stringify(cache));
    await a.vault.text("new.md", "portable");
    expect(await a.engine.sync()).toMatchObject({ uploaded: 1, skippedUnsafePaths: ["old?.md"] });
    expect(a.vault.reads).not.toContain("old?.md");
    expect((await remote.manifest()).files["old?.md"]).toEqual(m.files["old?.md"]);
    expect(await a.engine.sync()).toMatchObject({ status: "up-to-date", skippedUnsafePaths: ["old?.md"] });
  });

  it("guards rollback to the exact cached ETag after a maintenance-only run observes a later revision", async () => {
    const { a, b, remote } = await paired();
    const stale = remote.objects.get(ROOT)!;
    await a.vault.text("doc.md", "updated");
    await a.engine.sync();
    await b.engine.cleanup();
    remote.objects.set(ROOT, stale);
    await expect(b.engine.sync()).rejects.toThrow(/rollback/i);
  });

  it.each(["bidirectional", "pull-only"] as const)("preserves local data when a remote entry disappears (%s)", async mode => {
    const { b, remote } = await paired();
    b.settings.syncMode = mode;
    const m = await remote.manifest();
    delete m.files["doc.md"];
    await remote.setManifest(m);
    const result = await b.engine.sync();
    expect(result).toMatchObject({ deleted: 0, conflicts: 0, uploaded: mode === "bidirectional" ? 1 : 0 });
    expect(b.vault.content("doc.md")).toBe("base");
  });

  it("rejects a replayed manifest before applying files or writing the baseline", async () => {
    const { a, remote } = await paired();
    const previous = remote.objects.get(ROOT)!;
    await a.vault.text("doc.md", "newer");
    await a.engine.sync();
    const baseline = a.vault.content(CACHE);
    remote.objects.set(ROOT, previous);
    remote.log.length = 0;
    await expect(a.engine.sync()).rejects.toThrow(/rollback/i);
    expect(a.vault.content("doc.md")).toBe("newer");
    expect(a.vault.content(CACHE)).toBe(baseline);
    expect(remote.log.map(r => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("leaves never-synced pull-only content alone when its name has an old tombstone", async () => {
    const { a, remote } = await paired();
    await a.vault.remove("doc.md");
    await a.engine.sync();
    const phone = device(remote, { syncMode: "pull-only" });
    await phone.vault.text("doc.md", "private version");
    expect(await phone.engine.sync()).toMatchObject({ conflicts: 0, deleted: 0 });
    expect(phone.vault.content("doc.md")).toBe("private version");
    expect([...phone.vault.files.keys()].some(path => path.includes(".conflict-"))).toBe(false);
  });

  it("skips unsafe and oversized local or remote files without losing the tracked baseline", async () => {
    const { a, b, remote } = await paired();
    await a.vault.text("big.md", "123456789");
    await a.engine.sync();
    const bigKey = (await remote.manifest()).files["big.md"].objectKey!;
    b.settings.maxFileSizeMB = 5 / 1024 ** 2;
    await b.vault.text("doc.md", "long local change");
    await b.vault.text("CON", "unsafe");
    await b.vault.text("ok.md", "small");
    b.vault.reads.length = 0;
    remote.log.length = 0;
    expect(await b.engine.sync()).toMatchObject({ uploaded: 1, deleted: 0,
      skippedUnsafePaths: ["CON"], skippedOversizedPaths: ["big.md", "doc.md"] });
    expect(remote.log.some(r => r.key === bigKey)).toBe(false);
    expect(b.vault.reads).not.toContain("doc.md");
    expect((await remote.manifest()).files["doc.md"].deleted).toBeFalsy();
    b.settings.maxFileSizeMB = 0;
    expect(await b.engine.sync()).toMatchObject({ uploaded: 1, downloaded: 1, conflicts: 0 });
  });

  it("records verified download contents with stat alone", async () => {
    const { remote } = await paired();
    const phone = device(remote, { syncMode: "pull-only" }, true);
    const stat = vi.spyOn(phone.vault, "stat");
    await phone.engine.sync();
    expect(stat).toHaveBeenCalledWith("doc.md");
    expect(phone.vault.reads).not.toContain("doc.md");
    await phone.engine.sync();
    expect(phone.vault.reads).not.toContain("doc.md");
    expect(JSON.parse(phone.vault.content(CACHE)).files["doc.md"].hash).toBe((await remote.manifest()).files["doc.md"].hash);
  });

  it("keeps skipped files on the HEAD-only path and downloads a small remote file after its oversized local namesake disappears", async () => {
    const { remote } = await paired();
    const b = device(remote, { syncMode: "pull-only", maxFileSizeMB: 5 / 1024 ** 2 });
    await b.vault.text("doc.md", "large local");
    await b.engine.sync();
    remote.log.length = 0;
    expect(await b.engine.sync()).toMatchObject({ status: "up-to-date", skippedOversizedPaths: ["doc.md"] });
    expect(remote.log.map(r => r.method)).toEqual(["HEAD"]);
    await b.vault.remove("doc.md");
    expect(await b.engine.sync()).toMatchObject({ downloaded: 1, skippedOversizedPaths: [] });
    expect(b.vault.content("doc.md")).toBe("base");
  });

  it("waits for the configured jitter interval before retrying a conditional commit", async () => {
    const remote = new MemoryS3();
    const a = device(remote, {}, false, undefined, { lockRetryDelayMs: 20 });
    let raced = false;
    remote.before = async (method, path) => {
      if (!raced && method === "PUT" && path === ROOT) { raced = true; return 412; }
    };
    await a.vault.text("doc.md", "new");
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      expect((await a.engine.sync()).uploaded).toBe(1);
      expect(timer.mock.calls.some(([, delay]) => delay !== undefined && delay >= 10 && delay <= 20)).toBe(true);
    } finally { timer.mockRestore(); }
  });

  it("releases the sync lock after native request timeouts and retries", async () => {
    const remote = new MemoryS3();
    let hung = true;
    const request = vi.fn<HttpRequester>(async req => hung ? new Promise(() => {}) : remote.request(req));
    const client = new S3Client(defaults, request, { requestTimeoutMs: 5, baseDelayMs: 0 });
    const { engine } = device(remote, {}, false, undefined, { client });
    await expect(engine.sync()).rejects.toThrow(/timed out/i);
    expect(request).toHaveBeenCalledTimes(4);
    expect(engine.isSyncing).toBe(false);
    hung = false;
    await expect(engine.sync()).resolves.toMatchObject({ uploaded: 0 });
  });

  it.each(["manifest", "baseline", "plugin"])("sanitizes invalid %s JSON errors", async kind => {
    const { a, remote } = await paired();
    const sensitive = "PRIVATE_PASSWORD_DO_NOT_LEAK";
    if (kind === "manifest") remote.store(ROOT, (await encrypt(key, ROOT, utf8.encode(sensitive))).buffer);
    if (kind === "baseline") {
      await a.vault.text(CACHE, sensitive);
      await a.vault.remove(".obsidian/plugins/self/local-manifest.tmp");
    }
    if (kind === "plugin") await a.vault.text(".obsidian/plugins/other/manifest.json", sensitive);
    await expect(a.engine.sync()).rejects.toThrow(/Invalid JSON|Malformed plugin/);
    await expect(a.engine.sync()).rejects.not.toThrow(sensitive);
  });

  it("checks unload after staging uploads and before publishing a manifest", async () => {
    const remote = new MemoryS3();
    let unloaded = false;
    const a = device(remote, {}, false, undefined, { isAborted: () => unloaded });
    await a.vault.text("doc.md", "new");
    remote.before = async (method, path) => { if (method === "PUT" && path !== ROOT) unloaded = true; };
    await expect(a.engine.sync()).rejects.toThrow(/unloaded/);
    expect(remote.objects.has(ROOT)).toBe(false);
    expect(a.engine.isSyncing).toBe(false);
  });
});
