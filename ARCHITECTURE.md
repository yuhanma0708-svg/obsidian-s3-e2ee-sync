# Obsidian E2EE S3 Sync — Architecture & Engineering Specification

## 1. Non-Negotiable Constraints (iOS / Android / Desktop Compatibility)
1. **Zero Node.js Built-ins in `src/` and bundled `main.js`**:
   - Never import `fs`, `path`, `crypto`, `http`, `https`, `buffer`, `stream`, `zlib`, `os`, `url`, `net`, `tls`, `child_process`, `util`, or any `node:*` module in `src/`.
   - `manifest.json` MUST have `"isDesktopOnly": false`.
2. **S3 Transport**:
   - Do NOT install or use `@aws-sdk/client-s3`.
   - Use Obsidian `requestUrl` (wrapped behind an injectable transport interface for testing) + pure Web Crypto **AWS Signature V4** (`src/s3/sigv4.ts`).
   - Must support AWS S3, Cloudflare R2, and MinIO, including custom endpoints, custom ports, path prefixes if any, Virtual-Hosted style, and `forcePathStyle: true`.
3. **End-to-End Encryption (E2EE)**:
   - Use browser-native `globalThis.crypto.subtle` (`Web Crypto API`) for **AES-256-GCM** encryption/decryption, **SHA-256** hashing, **HMAC-SHA256**, and **PBKDF2**.
   - Every encryption generates a fresh cryptographically random 12-byte IV (`crypto.getRandomValues(new Uint8Array(12))`).
   - Wire format: `[12-byte IV][ciphertext + 16-byte GCM AuthTag]`.
   - Bind AAD (Additional Authenticated Data) to UTF-8 bytes of the logical normalized path (or `"manifest.enc"` for the root manifest) to prevent cross-object swapping on S3.
   - S3 bucket MUST contain ONLY ciphertext (zero plaintext files, zero plaintext filenames):
     - File objects are stored at `objects/<hmacSha256Hex(key, normalizedPath)>.enc`.
     - Manifest is stored at `manifest.enc` (encrypted JSON).
4. **Vault File I/O**:
   - Exclusively use `this.app.vault.adapter` (`list`, `exists`, `stat`, `readBinary`, `writeBinary`, `remove`, `mkdir`) so `.obsidian/` hidden files are fully accessible across Desktop, iOS, and Android.

---

## 2. Directory Structure
```text
.
├── manifest.json
├── package.json
├── tsconfig.json
├── esbuild.config.mjs
├── vitest.config.ts
├── versions.json
├── styles.css
├── scripts/
│   └── verify-mobile-bundle.mjs
├── src/
│   ├── main.ts                 # Plugin entry, ribbon, commands, status bar, startup & debounced auto-sync
│   ├── settings.ts             # Settings UI, passphrase/key gen, Sync Key export+QR modal, one-click import
│   ├── types.ts                # Settings, Manifest, LocalSyncState, SyncResult, S3Config, Logger interfaces
│   ├── crypto/
│   │   └── aes.ts              # AES-256-GCM, SHA-256, HMAC-SHA256, PBKDF2, chunk-safe Base64/Base64URL
│   ├── s3/
│   │   ├── sigv4.ts            # Pure-Web AWS Signature V4 signing (RFC 3986 encoding, canonical headers/query)
│   │   └── client.ts           # requestUrl S3 client (headBucket/listObjectsV2/headObject/get/put/delete + readOnly guard + retry)
│   ├── sync/
│   │   ├── scanner.ts          # vault.adapter recursive scanner (.obsidian allowlist + mtime/size stat-cache fast-path)
│   │   ├── engine.ts           # 3-way merge, conflict backup, optimistic lock commit, Mobile Pull-Only, skip desktop plugins
│   │   └── syncKey.ts          # obs3:// serialization (deflate-raw via CompressionStream + raw fallback), validation, parsing
│   └── utils/
│       ├── ignore.ts           # Default ignores + .obsidian scope allowlist + custom user ignore rules
│       ├── concurrency.ts      # Bounded worker pool + exponential backoff with jitter
│       └── path.ts             # Pure-JS POSIX path helpers & conflict filename generator
└── tests/
    ├── crypto.test.ts
    ├── sigv4.test.ts
    ├── ignore-scanner.test.ts
    ├── engine.test.ts
    └── syncKey.test.ts
```

---

## 3. Performance & Reliability Requirements ("又快又好")

### 3.1 Blazing-Fast Sync ("快")
1. **Stat-Cache Fast-Path (`scanner.ts`)**:
   - Store local baseline in `.obsidian/plugins/<selfPluginId>/local-manifest.json`.
   - When scanning local files, compare `adapter.stat(path)` (`mtime`, `size`) with the cached entry in `local-manifest.json`.
   - If `!forceRehash && cached && !cached.deleted && cached.mtime === stat.mtime && cached.size === stat.size`, **skip reading file contents and reuse `cached.hash`**.
   - Scan and hash with bounded concurrency (default 8).
   - Always traverse both vault root `""` and explicitly check `.obsidian` (handling platforms where `adapter.list("")` omits hidden dotfiles).
2. **ETag Zero-Byte No-Op Fast-Path (`engine.ts`)**:
   - Run `HEAD manifest.enc` concurrently with local scan.
   - If `remoteHead.etag` matches `localState.remoteEtag` AND local scan has zero diffs vs `localState.files`, return immediately (`status: 'up-to-date'`, 0 uploads, 0 downloads).
3. **Bounded Parallel Transfer Pool (`concurrency.ts`)**:
   - Execute downloads, uploads, and deletes through a bounded parallel pool (default 6 on desktop, 4 on mobile, user-configurable 1–16).
   - Retry transient errors (HTTP 429, 500, 502, 503, 504, network timeouts) with exponential backoff + jitter (max 3 retries). Never retry 401/403/404/412.
4. **Fast Mobile Desktop-Plugin Skipping**:
   - When desktop uploads `.obsidian/plugins/<id>/manifest.json`, parse `isDesktopOnly` and store `pluginMeta[id] = { isDesktopOnly: Boolean(json.isDesktopOnly), manifestHash }` in `manifest.enc`.
   - On mobile with `skipDesktopOnlyPlugins: true`: check `pluginMeta[id]` first (0 extra HTTP requests!). If missing or hash changed, fetch & decrypt ONLY `.obsidian/plugins/<id>/manifest.json` first; if `isDesktopOnly === true`, skip downloading every file under `.obsidian/plugins/<id>/`.

### 3.2 Rock-Solid Consistency ("好")
1. **Atomic Upload-Before-Manifest Commit + Optimistic Lock**:
   - Upload all changed encrypted objects FIRST (`objects/<hmac>.enc`).
   - Before writing `manifest.enc`, verify remote `manifest.enc` ETag via `HEAD` matches the initial ETag seen at sync start. If changed by another device, re-fetch remote manifest and re-run 3-way merge (up to 3 attempts) instead of overwriting remote edits.
   - Encrypt and upload `manifest.enc` only after all object uploads succeed.
   - Perform best-effort S3 `DELETE` of tombstoned objects AFTER `manifest.enc` is committed.
   - Persist `local-manifest.json` last.
2. **Complete 3-Way Merge Matrix & Conflict Preservation**:
   - Compare Local (`L`), Base (`B`), Remote (`R`).
   - Both modified with identical `hash` -> converge (no transfer).
   - Both modified with different `hash` -> save local content to `原文件名.conflict-YYYYMMDD-HHmmss.扩展名` (or `原文件名.conflict-YYYYMMDD-HHmmss` if no extension) BEFORE overwriting target with remote version. Never silently lose data!
   - Local modified + Remote deleted -> keep local edit and re-upload (do not silently delete user's new edits).
   - Local deleted + Remote modified -> download remote version (do not silently lose remote edits).
   - Single-flight sync lock (`isSyncing`) to prevent overlapping concurrent runs.
3. **Dual-Layer Mobile Pull-Only Guard**:
   - Default to Pull-Only when `Platform.isMobile` is true; user-toggleable in Settings.
   - Layer 1: `SyncEngine` runs strictly pull-only flow (downloads diffs, applies remote deletions, never uploads/deletes remote).
   - Layer 2: `S3Client` instantiated with `readOnly: true` hard-throws `ReadOnlyModeError` if `putObject` or `deleteObject` is ever called.
4. **Reload Prompt**:
   - Whenever any downloaded or locally deleted path is under `.obsidian/plugins/` or `.obsidian/themes/`, set `result.needsReload = true` and show a clear Obsidian `Notice` advising the user to reload Obsidian.

---

## 4. Scope & Filtering (`src/utils/ignore.ts`)
- **Included**:
  - All normal notes (`.md`) and attachments in the vault.
  - `.obsidian/plugins/**`
  - `.obsidian/themes/**`
  - `.obsidian/snippets/**`
  - `.obsidian/appearance.json`
- **Default Ignored**:
  - `.obsidian/workspace.json`, `.obsidian/workspace-mobile.json`
  - All other `.obsidian/*` files outside the 4 allowed targets above
  - Self plugin config & local cache: `.obsidian/plugins/<selfId>/data.json`, `.obsidian/plugins/<selfId>/local-manifest.json`, `.obsidian/plugins/<selfId>/*.tmp`
  - `.git/**`, `**/.git/**`, `.DS_Store`, `**/.DS_Store`, `Thumbs.db`, `**/Thumbs.db`
- **Custom User Ignore Rules**:
  - Multi-line patterns in settings (supports folder prefixes like `private/`, exact paths, and `*`/`**` globs).

---

## 5. One-Click Sync Key (`src/sync/syncKey.ts` & `src/settings.ts`)
- Prefix: `obs3://`
- Format: `obs3://1.<z|r>.<base64url>`
  - `z` = compressed with native `CompressionStream('deflate-raw')` (when supported in runtime); `r` = uncompressed UTF-8 JSON fallback.
  - JSON fields: `version: 1`, `endpoint`, `region`, `bucket`, `accessKeyId`, `secretAccessKey`, `forcePathStyle`, `encryptionKey` (Base64-encoded 32-byte raw key).
- **Export Modal**: shows the `obs3://...` string, Copy button, and a crisp inline SVG QR code rendered with pure-JS `qrcode-generator` (zero Node/Canvas deps).
- **Import Flow**: paste string -> validate & parse -> populate & save settings -> run `client.testConnection()` (`HeadBucket`, fallback to `ListObjectsV2(maxKeys=1)`) -> on success, show Notice and immediately trigger a full sync!

---

## 6. Verification Gates
1. `npm run typecheck` (`tsc --noEmit`) passes with 0 errors.
2. `npm run build` produces `main.js` and `scripts/verify-mobile-bundle.mjs` confirms 0 forbidden Node.js built-ins.
3. `npm test` (Vitest) passes 100% of unit & integration tests (crypto, SigV4 vectors, ignore/scanner stat-cache, 3-way merge & conflict/optimistic-lock/mobile-pull-only/skip-desktop-plugins, syncKey round-trip).
