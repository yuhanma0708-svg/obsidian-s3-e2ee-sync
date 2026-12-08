import { decrypt, encrypt, fromBase64, objectKey, sha256Hex, toBase64 } from "../crypto/aes";
import type { S3Client } from "../s3/client";
import type { FileEntry, LocalSyncState, Manifest, PluginSettings, SyncResult, VaultAdapter } from "../types";
import { mapLimit } from "../utils/concurrency";
import { createIgnoreMatcher } from "../utils/ignore";
import { conflictPath, hasNonPortableName, isCanonicalVaultPath, normalizeVaultPath, parentPath } from "../utils/path";
import { scanVault } from "./scanner";

type Store = Pick<S3Client, "headObject" | "getObject" | "putObject" | "deleteObject">;
type Files = Record<string, FileEntry>;
type Metadata = NonNullable<Manifest["pluginMeta"]>;
interface Cache extends LocalSyncState {
  policy?: string;
  gcOwner?: string;
  nextMaintenance?: number;
  remoteOversized?: string[];
  localOversized?: string[];
  manifestCiphertext?: string;
  remoteUnsafe?: string[];
  // Locally observed files outside the common baseline (e.g. device-only notes).
  observed?: Files;
}
interface Options {
  adapter: VaultAdapter;
  client: Store;
  settings: PluginSettings;
  selfPluginId: string;
  isMobile: boolean;
  configDir?: string;
  pluginDir?: string;
  isAborted?: () => boolean;
  gcGraceMs?: number;
  tombstoneRetentionMs?: number;
  lockRetryDelayMs?: number;
}
interface Work {
  path: string;
  action: "push" | "pull" | "eraseLocal" | "tombstone";
  backup?: boolean;
}

const ROOT = "manifest.enc";
const DAY = 86_400_000;
const validObject = (key: unknown): key is string => typeof key === "string" && /^objects\/[a-f0-9]{64}\.enc$/.test(key);
const validRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const dictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const fresh = (status: SyncResult["status"]): SyncResult =>
  ({ status, uploaded: 0, downloaded: 0, conflicts: 0, deleted: 0, needsReload: false, skippedUnsafePaths: [], skippedOversizedPaths: [] });
const live = (entry?: FileEntry) => entry && !entry.deleted ? entry : undefined;
const same = (a?: FileEntry, b?: FileEntry) => live(a)?.hash === live(b)?.hash;
const hasStatus = (error: unknown, status: number) =>
  typeof error === "object" && error !== null && "status" in error && error.status === status;
class ChangedHead extends Error {}
class ReservedRevision extends ChangedHead {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === "string") ? value : undefined;
}

function parseJson(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>, message: string): unknown {
  try { return JSON.parse(decoder.decode(bytes)); }
  catch { throw new Error(message); }
}

function parseFiles(input: unknown): Files {
  if (!record(input)) throw new Error("Invalid sync file index.");
  const files = dictionary<FileEntry>();
  for (const [path, file] of Object.entries(input)) {
    if (!isCanonicalVaultPath(path) || !record(file) ||
        typeof file.hash !== "string" || !/^[a-f0-9]{64}$/.test(file.hash) ||
        typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0 ||
        typeof file.mtime !== "number" || !Number.isFinite(file.mtime) ||
        (file.deleted !== undefined && typeof file.deleted !== "boolean") ||
        (file.objectKey !== undefined && !validObject(file.objectKey))) {
      throw new Error("Invalid path or file entry in sync index.");
    }
    files[path] = { hash: file.hash, size: file.size, mtime: file.mtime, deleted: file.deleted,
      objectKey: file.objectKey, verifyNextScan: file.verifyNextScan === true || undefined };
  }
  return files;
}

function parseManifest(bytes: Uint8Array<ArrayBuffer>): Manifest {
  const input = parseJson(bytes, "Invalid JSON in encrypted S3 manifest.");
  if (!record(input) || input.version !== 1) throw new Error("Unsupported S3 manifest.");
  const pluginMeta = dictionary<Metadata[string]>();
  if (record(input.pluginMeta)) {
    for (const [id, meta] of Object.entries(input.pluginMeta)) {
      if (record(meta) && typeof meta.isDesktopOnly === "boolean" && typeof meta.manifestHash === "string") {
        pluginMeta[id] = { isDesktopOnly: meta.isDesktopOnly, manifestHash: meta.manifestHash };
      }
    }
  }
  const revision = input.revision === undefined ? 0 : input.revision;
  if (!validRevision(revision)) throw new Error("Invalid manifest revision.");
  const gc: NonNullable<Manifest["gc"]> = [];
  if (input.gc !== undefined) {
    if (!Array.isArray(input.gc)) throw new Error("Invalid manifest GC queue.");
    const seen = new Map<string, NonNullable<Manifest["gc"]>[number]>();
    for (const entry of input.gc) {
      if (!record(entry) || !validObject(entry.key) || !validRevision(entry.queuedAt) ||
          (entry.owner !== undefined && typeof entry.owner !== "string")) throw new Error("Invalid manifest GC entry.");
      const prior = seen.get(entry.key);
      if (prior) {
        if (prior.owner && entry.owner && prior.owner !== entry.owner) throw new Error("Conflicting manifest GC reservations.");
        prior.queuedAt = Math.max(prior.queuedAt, entry.queuedAt);
        prior.owner ??= entry.owner;
      } else {
        const item = { key: entry.key, queuedAt: entry.queuedAt, owner: entry.owner };
        seen.set(item.key, item);
        gc.push(item);
      }
    }
  }
  return { version: 1, revision, files: parseFiles(input.files), pluginMeta, gc };
}

function parseCache(bytes: ArrayBuffer): Cache {
  const input = parseJson(bytes, "Invalid JSON in local sync baseline.");
  if (!record(input) || input.version !== 1 || (input.remoteEtag !== null && typeof input.remoteEtag !== "string") ||
      (input.remoteRevision !== undefined && !validRevision(input.remoteRevision))) {
    throw new Error("Invalid local sync baseline.");
  }
  return {
    version: 1, remoteEtag: input.remoteEtag, files: parseFiles(input.files),
    scope: typeof input.scope === "string" ? input.scope : undefined,
    policy: typeof input.policy === "string" ? input.policy : undefined,
    remoteRevision: input.remoteRevision,
    gcOwner: typeof input.gcOwner === "string" ? input.gcOwner : undefined,
    nextMaintenance: typeof input.nextMaintenance === "number" ? input.nextMaintenance : undefined,
    remoteOversized: pathList(input.remoteOversized),
    localOversized: pathList(input.localOversized),
    manifestCiphertext: typeof input.manifestCiphertext === "string" ? input.manifestCiphertext : undefined,
    remoteUnsafe: pathList(input.remoteUnsafe),
    observed: input.observed ? parseFiles(input.observed) : undefined,
  };
}

function plan(path: string, local: FileEntry | undefined, base: FileEntry | undefined,
              remote: FileEntry | undefined, pullOnly: boolean): Work | undefined {
  if (same(local, remote)) return;
  const hasLocal = Boolean(live(local));
  const hasRemote = Boolean(live(remote));
  const editedHere = !same(local, base);
  if (pullOnly) {
    if (hasRemote) return { path, action: "pull", backup: hasLocal && editedHere };
    if (live(base) && remote?.deleted) return { path, action: "eraseLocal", backup: editedHere };
    return; // New local-only files have never participated in this remote vault.
  }
  if (!remote && hasLocal) return { path, action: "push" };
  const editedThere = !same(remote, base);
  if (!editedThere) return { path, action: hasLocal ? "push" : "tombstone" };
  if (!editedHere) return { path, action: hasRemote ? "pull" : "eraseLocal" };
  if (hasRemote) return { path, action: "pull", backup: hasLocal };
  return { path, action: "push" };
}

const portablePath = (path: string) => path.normalize("NFC").toLowerCase();

// A case-insensitive adapter can map two manifest entries to the same disk file.
// Check the intended result before performing any writes or removing vault files.
function checkNamespace(localPaths: Iterable<string>, jobs: Work[]): void {
  const final = new Set(localPaths);
  for (const { path, action } of jobs) {
    if (action === "pull") final.add(path);
    if (action === "eraseLocal") final.delete(path);
  }
  const seen = new Map<string, { path: string; folder: boolean }>();
  for (const file of final) {
    let path = file;
    while (path) {
      const alias = portablePath(path);
      const prior = seen.get(alias);
      const folder = path !== file;
      if (prior && (prior.path !== path || prior.folder !== folder)) {
        throw new Error("Conflicting vault names: " + prior.path + " / " + file);
      }
      if (prior) break;
      seen.set(alias, { path, folder });
      path = parentPath(path);
    }
  }
}

export class SyncEngine {
  private active = false;
  private readonly dir: string;
  private readonly cacheDir: string;
  private readonly cachePath: string;
  private readonly tempPath: string;
  private readonly gcGrace: number;
  private readonly retention: number;
  private readonly adapter: VaultAdapter;
  private readonly client: Store;
  private snapshot?: { etag: string; ciphertext: string };

  constructor(private readonly options: Options) {
    this.adapter = options.adapter;
    this.client = options.client;
    this.dir = normalizeVaultPath(options.configDir ?? ".obsidian");
    if (!this.dir || !options.selfPluginId || options.selfPluginId.includes("/") ||
        normalizeVaultPath(options.selfPluginId) !== options.selfPluginId) throw new Error("Invalid plugin cache location.");
    this.cacheDir = normalizeVaultPath(options.pluginDir ?? this.dir + "/plugins/" + options.selfPluginId);
    if (!this.cacheDir) throw new Error("Invalid plugin directory.");
    this.gcGrace = options.gcGraceMs ?? DAY;
    this.retention = options.tombstoneRetentionMs ?? 90 * DAY;
    for (const delay of [this.gcGrace, this.retention, options.lockRetryDelayMs ?? 100]) {
      if (!Number.isFinite(delay) || delay < 0) throw new Error("Invalid sync timing option.");
    }
    this.cachePath = this.cacheDir + "/local-manifest.json";
    this.tempPath = this.cacheDir + "/local-manifest.tmp";
  }

  get isSyncing(): boolean { return this.active; }

  private checkAbort(): void {
    if (this.options.isAborted?.()) throw new Error("Sync stopped because the plugin was unloaded.");
  }

  sync({ forceRehash = false }: { forceRehash?: boolean } = {}): Promise<SyncResult> {
    return this.run(forceRehash, false);
  }

  cleanup(): Promise<SyncResult> {
    return this.run(false, true);
  }

  private async run(forceRehash: boolean, maintenanceOnly: boolean): Promise<SyncResult> {
    if (this.active) return fresh("busy");
    this.active = true;
    try {
      this.checkAbort();
      const settings = { ...this.options.settings };
      if (maintenanceOnly && settings.syncMode === "pull-only") throw new Error("Remote cleanup requires bidirectional mode.");
      const key = fromBase64(settings.encryptionKey);
      if (key.length !== 32) throw new Error("A 256-bit encryption key is required.");
      const scope = await sha256Hex(encoder.encode(JSON.stringify([
        settings.endpoint, settings.bucket, settings.region, settings.forcePathStyle, settings.encryptionKey,
      ])));
      const policy = JSON.stringify([settings.syncMode, settings.customIgnorePaths, this.dir, this.cacheDir,
        this.options.isMobile && settings.skipDesktopOnlyPlugins, settings.maxFileSizeMB, this.gcGrace, this.retention]);
      const saved = await this.loadCache();
      const base: Cache = saved?.scope === scope ? saved : { version: 1, remoteEtag: null, files: dictionary(), scope };
      const journalPath = this.cacheDir + "/uploads-" + scope + ".tmp";
      const staged = settings.syncMode === "bidirectional" ? await this.loadStaged(journalPath) : new Set<string>();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          this.checkAbort();
          const result = await this.attempt(settings, key, base, policy, forceRehash, maintenanceOnly, staged, journalPath);
          if (staged.size) {
            for (const copy of [journalPath, journalPath + ".tmp"]) {
              if (await this.adapter.exists(copy)) await this.adapter.remove(copy);
            }
          }
          return result;
        } catch (error) {
          if (!(error instanceof ChangedHead) && !hasStatus(error, 412) && !hasStatus(error, 409)) throw error;
          if (attempt === 2) {
            if (error instanceof ReservedRevision) throw new Error("Remote cleanup has reserved this file revision. Finish cleanup on the device that started it, then sync again.");
            throw new Error("Remote vault changed during three sync attempts. Please sync again.");
          }
          const delay = (this.options.lockRetryDelayMs ?? 100) * (0.5 + Math.random() * 0.5);
          if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
      }
      throw new Error("Sync attempts exhausted.");
    } finally {
      this.snapshot = undefined;
      this.active = false;
    }
  }

  private async loadCache(): Promise<Cache | undefined> {
    // Either copy can survive an interrupted adapter.writeBinary on mobile.
    for (const path of [this.cachePath, this.tempPath]) {
      if (!await this.adapter.exists(path)) continue;
      try {
        return parseCache(await this.adapter.readBinary(path));
      } catch (error) {
        if (path === this.tempPath || !await this.adapter.exists(this.tempPath)) throw error;
      }
    }
  }

  private async loadStaged(path: string): Promise<Set<string>> {
    const staged = new Set<string>();
    for (const copy of [path, path + ".tmp"]) {
      if (!await this.adapter.exists(copy)) continue;
      const bytes = await this.adapter.readBinary(copy);
      // Each complete line describes one immutable key. The second copy protects
      // older pending keys if a mobile adapter interrupts a later journal rewrite.
      for (const line of decoder.decode(bytes).split("\n")) {
        if (validObject(line)) staged.add(line);
      }
    }
    return staged;
  }

  private async ensureDir(dir: string): Promise<void> {
    if (!dir || await this.adapter.exists(dir)) return;
    await this.ensureDir(parentPath(dir));
    try { await this.adapter.mkdir(dir); }
    catch (error) { if ((await this.adapter.stat(dir))?.type !== "folder") throw error; }
  }

  private async saveCache(state: Cache): Promise<void> {
    const bytes = encoder.encode(JSON.stringify(state)).buffer;
    await this.ensureDir(this.cacheDir);
    await this.adapter.writeBinary(this.tempPath, bytes);
    await this.adapter.writeBinary(this.cachePath, bytes);
  }

  private plugin(path: string): { id: string; folder: string } | undefined {
    for (const dir of [this.dir, ".obsidian"]) {
      const prefix = dir + "/plugins/";
      if (!path.toLowerCase().startsWith(prefix.toLowerCase())) continue;
      const id = path.slice(prefix.length).split("/")[0];
      if (id) return { id, folder: path.slice(0, prefix.length + id.length) };
    }
  }

  private async attempt(s: PluginSettings, key: Uint8Array, base: Cache, policy: string,
      forceRehash: boolean, maintenanceOnly: boolean, staged: Set<string>, journalPath: string): Promise<SyncResult> {
    const previous = Object.assign(dictionary<FileEntry>(), base.files, base.observed);
    const [scanTask, headTask] = await Promise.allSettled([
      maintenanceOnly ? { files: dictionary<FileEntry>(), skippedUnsafePaths: [], skippedOversizedPaths: [] } :
        scanVault(this.adapter, { selfPluginId: this.options.selfPluginId, configDir: this.dir, pluginDir: this.cacheDir,
          maxFileSizeMB: s.maxFileSizeMB, isAborted: this.options.isAborted,
          customIgnores: s.customIgnorePaths, cached: previous, forceRehash }),
      this.client.headObject(ROOT),
    ]);
    // Drain both phases before releasing the single-flight lock on an error.
    if (scanTask.status === "rejected") throw scanTask.reason;
    if (headTask.status === "rejected") throw headTask.reason;
    const scan = scanTask.value;
    const head = headTask.value;
    this.checkAbort();
    const local = scan.files;
    const result = fresh("synced");
    result.skippedUnsafePaths = [...new Set([...scan.skippedUnsafePaths, ...(base.remoteUnsafe ?? [])])].sort();
    const previouslySkipped = new Set([...scan.skippedOversizedPaths, ...(base.remoteOversized ?? [])]);
    result.skippedOversizedPaths = [...previouslySkipped].sort();
    let initial = head?.etag ?? null;
    if (!head && (base.remoteEtag !== null || base.remoteRevision)) throw new Error("The previously synced S3 manifest is missing. Check the bucket or restore manifest.enc.");
    if (!maintenanceOnly && !staged.size && base.policy === policy && initial === base.remoteEtag &&
        (base.nextMaintenance === undefined || Date.now() < base.nextMaintenance) &&
        scan.skippedOversizedPaths.length === (base.localOversized?.length ?? 0) &&
        scan.skippedOversizedPaths.every((path, i) => path === base.localOversized?.[i]) &&
        [...new Set([...Object.keys(local), ...Object.keys(previous)])].every(p => previouslySkipped.has(p) || same(local[p], previous[p]))) {
      // A touch can change mtime without changing content. Record the new stats
      // once so every later run can stay on the stat-cache fast path.
      const touched = Object.keys(local).filter(path => local[path].mtime !== previous[path]?.mtime || previous[path]?.verifyNextScan);
      if (touched.length) {
        for (const path of touched) {
          if (previouslySkipped.has(path) || base.observed?.[path]) (base.observed ??= dictionary())[path] = local[path];
          else if (base.files[path]) base.files[path] = local[path];
          else (base.observed ??= dictionary())[path] = local[path];
        }
        await this.saveCache(base);
      }
      result.status = "up-to-date";
      return result;
    }
    let remote: Manifest = { version: 1, revision: 0, files: dictionary(), pluginMeta: dictionary() };
    if (head) {
      remote = await this.getManifest(key, head.etag, base);
      if (remote.revision < (base.remoteRevision ?? 0)) throw new Error("Remote manifest rollback detected. Restore the latest manifest before syncing.");
    }
    this.checkAbort();
    if (maintenanceOnly) {
      if (head || staged.size) {
        await this.maintain(remote, key, initial, staged, base, s.concurrency, false, "explicit");
        // A maintenance command never reconciles local files; retain their common baseline.
        if (this.snapshot?.etag !== base.remoteEtag) base.policy = undefined;
        base.remoteRevision = remote.revision;
        await this.saveCache(base);
      }
      return result;
    }
    if (s.syncMode === "bidirectional" && base.gcOwner && remote.gc?.some(item => item.owner === base.gcOwner)) {
      // Resume this device's interrupted deletions before planning any resurrection.
      initial = await this.maintain(remote, key, initial, new Set(), base, s.concurrency, false, "resume");
    }

    const ignored = createIgnoreMatcher(this.options.selfPluginId, s.customIgnorePaths, this.dir, this.cacheDir);
    const remoteUnsafe = Object.keys(remote.files).filter(hasNonPortableName);
    const unsafe = new Set([...scan.skippedUnsafePaths, ...remoteUnsafe]);
    result.skippedUnsafePaths = [...unsafe].sort();
    const remoteOversized: string[] = [];
    for (const [path, file] of Object.entries(remote.files)) {
      if (!unsafe.has(path) && !ignored(path) && live(file) && s.maxFileSizeMB > 0 && file.size > s.maxFileSizeMB * 1024 ** 2) remoteOversized.push(path);
    }
    const oversized = new Set([...scan.skippedOversizedPaths, ...remoteOversized]);
    const prefetched = new Map<string, Uint8Array<ArrayBuffer>>();
    const skipped = new Set<string>();
    const meta = remote.pluginMeta!;
    if (this.options.isMobile && s.skipDesktopOnlyPlugins) {
      const folders = new Set<string>();
      const manifests = new Map<string, string>();
      for (const path of Object.keys(remote.files)) {
        if (unsafe.has(path)) continue;
        const plugin = this.plugin(path);
        if (!plugin) continue;
        if (!ignored(path)) folders.add(plugin.folder);
        if (path.slice(plugin.folder.length).toLowerCase() === "/manifest.json" && live(remote.files[path])) {
          manifests.set(plugin.folder, path);
        }
      }
      await mapLimit([...manifests].filter(([folder]) => folders.has(folder)), s.concurrency, async ([folder, path]) => {
        this.checkAbort();
        const id = this.plugin(path)!.id;
        const file = remote.files[path];
        if (meta[id]?.manifestHash !== file.hash) {
          if (s.maxFileSizeMB > 0 && file.size > s.maxFileSizeMB * 1024 ** 2) {
            oversized.add(path);
            if (!remoteOversized.includes(path)) remoteOversized.push(path);
            skipped.add(folder);
            return;
          }
          const bytes = await this.readRevision(key, path, file);
          const isDesktopOnly = this.desktopOnly(bytes);
          meta[id] = { isDesktopOnly, manifestHash: file.hash };
          if (!isDesktopOnly) prefetched.set(path, bytes);
        }
        if (meta[id].isDesktopOnly) skipped.add(folder);
      });
    }

    const paths = new Set([...Object.keys(base.files), ...Object.keys(local), ...Object.keys(remote.files)]);
    const jobs: Work[] = [];
    result.skippedOversizedPaths = [...oversized].sort();
    const tracked = dictionary<FileEntry>();
    const observed = dictionary<FileEntry>();
    for (const path of paths) {
      if (unsafe.has(path) || hasNonPortableName(path) || ignored(path)) continue;
      if (oversized.has(path)) {
        if (base.files[path]) tracked[path] = base.files[path];
        if (local[path]) observed[path] = local[path];
        continue;
      }
      if (skipped.has(this.plugin(path)?.folder ?? "")) {
        if (local[path]) observed[path] = local[path];
        continue;
      }
      const job = plan(path, local[path], base.files[path], remote.files[path], s.syncMode === "pull-only");
      if (job) jobs.push(job);
      else if (local[path]) {
        if (live(remote.files[path])) tracked[path] = local[path];
        else {
          if (!remote.files[path] && live(base.files[path])) tracked[path] = base.files[path];
          observed[path] = local[path];
        }
      }
    }
    checkNamespace([...Object.keys(local), ...scan.skippedOversizedPaths], jobs);
    const writes = jobs.filter(job => job.action === "push" || job.action === "tombstone");
    const garbage = new Set(staged);
    let finalEtag = initial;
    this.checkAbort();
    if (writes.length) {
      const destinations = new Map<string, string>();
      const claims = new Set(remote.gc?.filter(item => item.owner).map(item => item.key));
      await mapLimit(writes.filter(job => job.action === "push"), s.concurrency, async ({ path }) => {
        const destination = await objectKey(key, path + "\0" + local[path].hash);
        if (claims.has(destination)) throw new ReservedRevision();
        destinations.set(path, destination);
      });
      if (destinations.size) {
        for (const dest of destinations.values()) staged.add(dest);
        await this.ensureDir(this.cacheDir);
        const journal = encoder.encode([...staged].join("\n")).buffer;
        await this.adapter.writeBinary(journalPath + ".tmp", journal);
        await this.adapter.writeBinary(journalPath, journal);
      }
      await mapLimit(writes, s.concurrency, async ({ path, action }) => {
        this.checkAbort();
        const plugin = this.plugin(path);
        const manifestPath = plugin && path.slice(plugin.folder.length).toLowerCase() === "/manifest.json";
        const prior = live(remote.files[path]);
        if (prior) {
          for (const object of await this.revisionKeys(key, path, prior)) garbage.add(object);
        }
        if (action === "push") {
          const bytes = await this.checkedLocal(path, local[path]);
          const isDesktopOnly = manifestPath ? this.desktopOnly(bytes) : undefined;
          const destination = destinations.get(path)!;
          if (prior?.objectKey !== destination) {
            const ciphertext = await encrypt(key, path, bytes);
            this.checkAbort();
            try { await this.client.putObject(destination, ciphertext, { ifNoneMatch: "*" }); }
            catch (error) { if (!hasStatus(error, 412)) throw error; }
          }
          tracked[path] = local[path];
          remote.files[path] = { ...local[path], objectKey: destination };
          if (plugin && isDesktopOnly !== undefined) meta[plugin.id] = { manifestHash: local[path].hash, isDesktopOnly };
          result.uploaded++;
        } else {
          remote.files[path] = { hash: prior!.hash, size: prior!.size, deleted: true, mtime: Date.now() };
          if (manifestPath) delete meta[plugin.id];
        }
      });
      result.deleted += writes.filter(job => job.action === "tombstone").length;
    }
    if (s.syncMode === "bidirectional") {
      finalEtag = await this.maintain(remote, key, initial, garbage, base, s.concurrency, writes.length > 0);
    } else if (head) {
      await this.checkHead(initial);
    }

    this.checkAbort();
    const reserved = new Set(Array.from(paths, portablePath));
    const applyLocal = async (job: Work) => {
      this.checkAbort();
      const { path } = job;
      const target = remote.files[path];
      const incoming = job.action === "pull"
        ? (prefetched.get(path) ?? await this.readRevision(key, path, target)) : undefined;
      this.checkAbort();
      if (incoming) await this.ensureDir(parentPath(path));
      let existing: Uint8Array<ArrayBuffer> | undefined;
      if (local[path]) existing = await this.checkedLocal(path, local[path]);
      else if (await this.adapter.exists(path)) {
        // An old tracked subtree can become a file. Never remove a directory with
        // files in it (including ignored files). Some adapters only remove files.
        if ((await this.adapter.stat(path))?.type !== "folder") throw new Error("File appeared during sync: " + path);
        await this.removeEmptyTree(path, base.files);
      }
      if (existing && job.backup) {
        this.checkAbort();
        await this.backup(path, existing, reserved);
        // Creating a backup can take long enough for the editor to save again.
        await this.checkedLocal(path, local[path]);
        result.conflicts++;
      }
      this.checkAbort();
      if (incoming) {
        const requestedMtime = Date.now();
        await this.adapter.writeBinary(path, incoming.buffer, { mtime: requestedMtime });
        const stat = await this.adapter.stat(path);
        if (stat?.type !== "file" || stat.size !== incoming.length) throw new Error("File changed during sync: " + path);
        // A writer may have changed the file between writeBinary and stat. An adapter
        // that rounds/ignores requested mtimes also gets one verification on its next scan.
        tracked[path] = { hash: target.hash, size: stat.size, mtime: stat.mtime,
          verifyNextScan: stat.mtime !== requestedMtime || undefined };
        result.downloaded++;
      } else {
        await this.adapter.remove(path);
        result.deleted++;
      }
      if (this.plugin(path) || [this.dir, ".obsidian"].some(dir =>
        path.toLowerCase().startsWith(dir.toLowerCase() + "/themes/"))) result.needsReload = true;
    };
    // Free old names before materializing new ones, including a case-only rename
    // or moving a file under a directory whose name used to be a tracked file.
    await mapLimit(jobs.filter(j => j.action === "eraseLocal"), s.concurrency, applyLocal);
    await mapLimit(jobs.filter(j => j.action === "pull"), s.concurrency, applyLocal);
    this.checkAbort();
    const state: Cache = { version: 1, files: tracked, observed, policy, scope: base.scope, remoteEtag: finalEtag,
      manifestCiphertext: this.snapshot?.ciphertext, remoteUnsafe: remoteUnsafe.length ? remoteUnsafe : undefined,
      remoteRevision: remote.revision, gcOwner: base.gcOwner, remoteOversized: remoteOversized.length ? remoteOversized : undefined,
      localOversized: scan.skippedOversizedPaths.length ? scan.skippedOversizedPaths : undefined,
      nextMaintenance: s.syncMode === "bidirectional" ? this.nextMaintenance(remote, base.gcOwner) : undefined };
    await this.saveCache(state);
    return result;
  }

  private desktopOnly(bytes: Uint8Array<ArrayBuffer>): boolean {
    const data = parseJson(bytes, "Malformed plugin manifest.json.");
    if (!record(data)) throw new Error("Malformed plugin manifest.json.");
    return Boolean(data.isDesktopOnly);
  }

  private async checkHead(expected: string | null): Promise<void> {
    if (((await this.client.headObject(ROOT))?.etag ?? null) !== expected) throw new ChangedHead();
  }

  private async getManifest(key: Uint8Array, etag: string, base: Cache): Promise<Manifest> {
    if (etag === base.remoteEtag && base.manifestCiphertext) {
      try {
        const manifest = parseManifest(await decrypt(key, ROOT, fromBase64(base.manifestCiphertext)));
        this.snapshot = { etag, ciphertext: base.manifestCiphertext };
        return manifest;
      } catch { /* Recover an incomplete local snapshot from S3. */ }
    }
    const response = await this.client.getObject(ROOT);
    if (response.etag !== etag) throw new ChangedHead();
    const manifest = parseManifest(await decrypt(key, ROOT, response.body));
    this.snapshot = { etag, ciphertext: toBase64(response.body) };
    return manifest;
  }

  private async checkedLocal(path: string, expected: FileEntry): Promise<Uint8Array<ArrayBuffer>> {
    if (this.options.settings.maxFileSizeMB > 0) {
      const before = await this.adapter.stat(path);
      if (before?.type !== "file" || before.mtime !== expected.mtime || before.size !== expected.size) {
        throw new Error("File changed during sync: " + path);
      }
    }
    const bytes = new Uint8Array(await this.adapter.readBinary(path));
    if (bytes.length !== expected.size || await sha256Hex(bytes) !== expected.hash) {
      throw new Error("File changed during sync: " + path);
    }
    const after = await this.adapter.stat(path);
    if (after?.type !== "file" || after.mtime !== expected.mtime || after.size !== expected.size) {
      throw new Error("File changed during sync: " + path);
    }
    return bytes;
  }

  private async removeEmptyTree(path: string, base: Files): Promise<void> {
    if (!Object.keys(base).some(file => file.startsWith(path + "/"))) {
      throw new Error("Move the local folder to allow the incoming file to sync: " + path);
    }
    const entries = await this.adapter.list(path);
    if (entries.files.length) throw new Error("A non-empty folder occupies the incoming file path: " + path);
    for (const folder of entries.folders) {
      if (normalizeVaultPath(folder) !== folder || parentPath(folder) !== path) throw new Error("Invalid vault listing.");
      await this.removeEmptyTree(folder, base);
    }
    const checked = await this.adapter.list(path);
    if (checked.files.length || checked.folders.length) throw new Error("Folder changed during sync: " + path);
    try { await this.adapter.remove(path); }
    catch { throw new Error("Move the empty folder to allow the incoming file to sync: " + path); }
  }

  private async backup(path: string, bytes: Uint8Array<ArrayBuffer>, reserved: Set<string>): Promise<void> {
    let time = Date.now();
    while (true) {
      const candidate = conflictPath(path, new Date(time));
      const alias = portablePath(candidate);
      if (!reserved.has(alias)) {
        reserved.add(alias);
        if (!await this.adapter.exists(candidate)) {
          await this.adapter.writeBinary(candidate, bytes.buffer);
          return;
        }
      }
      time += 1000;
    }
  }

  // Version-one manifests without objectKey used a fixed key plus an optional backup.
  private async revisionKeys(key: Uint8Array, path: string, file: FileEntry): Promise<string[]> {
    return file.objectKey ? [file.objectKey] :
      Promise.all([objectKey(key, path), objectKey(key, path + "\0" + file.hash)]);
  }

  private async readRevision(key: Uint8Array, path: string, file: FileEntry): Promise<Uint8Array<ArrayBuffer>> {
    for (const object of await this.revisionKeys(key, path, file)) {
      try {
        const { body } = await this.client.getObject(object);
        if (body.byteLength !== file.size + 28) continue;
        const bytes = await decrypt(key, path, body);
        if (bytes.length === file.size && await sha256Hex(bytes) === file.hash) return bytes;
      } catch (error) {
        if (!hasStatus(error, 404) || file.objectKey) throw error;
      }
    }
    throw new Error("S3 object hash mismatch: " + path);
  }

  private nextMaintenance(remote: Manifest, owner?: string): number | undefined {
    let earliest = Infinity;
    for (const item of remote.gc ?? []) {
      if (!item.owner || item.owner === owner) earliest = Math.min(earliest, item.queuedAt + this.gcGrace);
    }
    for (const file of Object.values(remote.files)) {
      if (file.deleted) earliest = Math.min(earliest, file.mtime + this.retention);
    }
    return Number.isFinite(earliest) ? earliest : undefined;
  }

  private async commit(remote: Manifest, key: Uint8Array, etag: string | null): Promise<string> {
    this.checkAbort();
    await this.checkHead(etag);
    if (!Number.isSafeInteger(++remote.revision)) throw new Error("Manifest revision limit exceeded.");
    const ciphertext = await encrypt(key, ROOT, encoder.encode(JSON.stringify(remote)));
    this.checkAbort();
    const condition = etag === null ? { ifNoneMatch: "*" as const } : { ifMatch: etag };
    const receipt = await this.client.putObject(ROOT, ciphertext, condition);
    this.snapshot = { etag: receipt.etag, ciphertext: toBase64(ciphertext) };
    return receipt.etag;
  }

  private async maintain(remote: Manifest, key: Uint8Array, etag: string | null, garbage: Set<string>,
      base: Cache, concurrency: number, dirty: boolean, mode: "normal" | "explicit" | "resume" = "normal"): Promise<string | null> {
    const now = Date.now();
    const queue = new Map((remote.gc ?? []).map(item => [item.key, item]));
    for (const object of garbage) {
      if (!queue.has(object)) queue.set(object, { key: object, queuedAt: now });
    }
    for (const [path, file] of Object.entries(remote.files)) {
      if (file.deleted && mode !== "resume" && now - file.mtime >= this.retention) {
        delete remote.files[path];
        dirty = true;
      } else if (live(file) && queue.size) {
        if (file.objectKey) queue.delete(file.objectKey);
        else for (const object of await this.revisionKeys(key, path, file)) queue.delete(object);
      }
    }
    const priorKeys = new Set(remote.gc?.map(item => item.key));
    if (queue.size !== priorKeys.size || [...queue.keys()].some(object => !priorKeys.has(object))) dirty = true;
    const eligible = [...queue.values()].filter(item =>
      item.owner ? item.owner === base.gcOwner : mode !== "resume" && now - item.queuedAt >= this.gcGrace);
    if (eligible.length && !eligible.some(item => item.owner)) {
      // Save the owner before publishing reservations so this device can resume after interruption.
      base.gcOwner = globalThis.crypto.randomUUID();
      await this.saveCache(base);
    }
    for (const item of eligible) {
      if (!item.owner) {
        item.owner = base.gcOwner;
        dirty = true;
      }
    }
    remote.gc = queue.size ? [...queue.values()] : undefined;
    if (dirty) etag = await this.commit(remote, key, etag);
    else if (etag) await this.checkHead(etag);

    if (eligible.length) {
      // The committed claim prevents another writer from resurrecting this deterministic
      // key while DELETE is in flight. An unconditional DELETE after a plain HEAD is racy.
      let failure: unknown;
      let changed = false;
      await mapLimit(eligible, concurrency, async item => {
        this.checkAbort();
        try {
          await this.client.deleteObject(item.key);
          queue.delete(item.key);
          changed = true;
        } catch (error) {
          if (hasStatus(error, 404)) {
            queue.delete(item.key);
            changed = true;
          } else {
            failure = error;
            // A definitive refusal leaves the key reusable. Keep uncertain requests
            // reserved so another client cannot publish a key still being deleted.
            if (hasStatus(error, 401) || hasStatus(error, 403)) {
              delete item.owner;
              changed = true;
            }
          }
        }
      });
      if (changed) {
        remote.gc = queue.size ? [...queue.values()] : undefined;
        etag = await this.commit(remote, key, etag);
      }
      if (mode === "explicit" && failure) throw failure;
    }
    if (mode === "explicit" && [...queue.values()].some(item => item.owner && item.owner !== base.gcOwner)) {
      throw new Error("Another device has reserved remote revisions for cleanup. Finish cleanup on that device.");
    }
    if (base.gcOwner && !remote.gc?.some(item => item.owner === base.gcOwner)) base.gcOwner = undefined;
    return etag;
  }
}
