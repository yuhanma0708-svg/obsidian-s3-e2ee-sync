# S3 E2EE Sync for Obsidian

English | [简体中文](./README.zh-CN.md)

Sync notes, attachments, plugins, themes, and CSS snippets between Obsidian vaults through an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO). All file contents and file paths are encrypted end-to-end on the device using the Web Crypto API before upload, with zero Node.js dependencies (`isDesktopOnly: false`) for full desktop, iOS, and Android compatibility.

## Key Features

- **End-to-End Encryption (E2EE)**: Every file is encrypted with AES-256-GCM using a fresh 12-byte random IV and path-bound AAD. S3 stores only encrypted `manifest.enc` and opaque `objects/<HMAC-SHA256>.enc` keys—zero plaintext content or filenames.
- **Full Vault Sync**: Syncs notes, attachments, `.obsidian/plugins/`, `.obsidian/themes/`, `.obsidian/snippets/`, and `.obsidian/appearance.json`, while excluding `workspace*.json`, plugin credentials/cache, `.git/`, `.trash/`, `.DS_Store`, and `Thumbs.db`.
- **Dual-Mode Architecture**:
  - **Desktop (Default: Bidirectional 3-Way Merge)**: Parallel incremental sync (default 6 workers) with automatic conflict backup (`note.conflict-YYYYMMDD-HHmmss.md`) and atomic manifest commits.
  - **Mobile (Default: Pull-Only)**: Read-only S3 enforcement at both the sync engine and HTTP transport layers (default 4 workers), plus an option to skip `isDesktopOnly: true` plugins.
- **One-Click Sync Key & QR Code**: Export all S3 settings and the 256-bit encryption key as an `obs3://...` string and inline SVG QR code; import on another device to save, verify connectivity, and run an initial sync automatically.
- **Fast Incremental Scans**: Reuses cached SHA-256 hashes when file `mtime` and `size` are unchanged, and short-circuits unchanged vaults with a single remote `HEAD manifest.enc` request.

## Installation

### Option 1: Install via BRAT (Recommended for Desktop & Mobile)

1. Install the **BRAT** community plugin in Obsidian.
2. Open BRAT settings and select **Add Beta plugin**.
3. Enter the repository: `yuhanma0708-svg/obsidian-s3-e2ee-sync`.
4. Enable **S3 E2EE Sync** in **Settings → Community plugins**.

### Option 2: Manual Installation from Releases

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest GitHub Release](https://github.com/yuhanma0708-svg/obsidian-s3-e2ee-sync/releases/latest).
2. Copy those three files to `<vault>/.obsidian/plugins/s3-e2ee-sync/`.
3. Reload Obsidian and enable **S3 E2EE Sync** in **Settings → Community plugins**.

### Option 3: Build from Source

Requires Node.js 22.12+ (or 24) and npm:

```sh
npm install
npm run typecheck
npm run build
npm test
```

The build outputs `main.js` and runs a static check verifying that neither `src/` nor `main.js` contains Node.js built-in imports or free Node globals. Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/s3-e2ee-sync/` (or your custom Obsidian configuration directory).

## Pairing Devices

1. **Configure S3 Connection**: Use a dedicated bucket for your vault. Enter the service endpoint (may include a custom port or path prefix), signing region, bucket name, and credentials, then test the S3 connection.
2. **Create an Encryption Key**: On the first device, either generate a random 256-bit key or derive one from a strong passphrase (PBKDF2-HMAC-SHA256, 600,000 iterations, salt derived from the endpoint URL and bucket name—record those exact values if you plan to recover via passphrase).
3. **Run Initial Sync & Export Sync Key**: Trigger an immediate sync on the first device. Once complete, open the **Generate Sync Key** modal and back up the `obs3://...` string or QR code privately. Note that both contain your S3 credentials and raw decryption key.
4. **Import on Additional Devices**: Paste the exported `obs3://...` string (or scan the QR code) into the **Import Sync Key** field on your second device. Importing saves the configuration, tests the S3 connection, and immediately triggers a full local scan and sync while keeping the device's default sync mode (Pull-Only on mobile). For older mobile WebViews without `DecompressionStream`, enable the legacy WebView compatibility toggle in the export modal to generate an uncompressed key.

### S3 Provider Examples

| Provider | Example Endpoint | Region & Addressing |
| --- | --- | --- |
| Amazon S3 | `https://s3.eu-west-1.amazonaws.com` | Use the bucket's AWS region. Virtual-hosted style is the default. |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | Use `auto` and enable Force Path Style. |
| MinIO | `https://storage.example.org:9000` | Use the server's configured region and enable Force Path Style for host/port endpoints. |

Use HTTPS endpoints in production. Bucket names containing dots automatically switch to path-style addressing over HTTPS to avoid TLS certificate mismatches.

For bidirectional sync, the S3 endpoint must return ETags and enforce conditional `PUT` headers (`If-None-Match: *` on initial manifest creation and `If-Match` against the last read ETag on updates). Verify conditional-write support on your provider or reverse proxy:
- [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [Cloudflare R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
- [MinIO conditional headers](https://docs.min.io/aistor/developers/s3-api-compatibility/#conditional-headers)

Grant object read permissions to Pull-Only devices and object read/write/delete permissions to bidirectional devices. Connection tests try `HeadBucket`, then a 1-key `ListObjectsV2`, and fall back to `HeadObject("manifest.enc")` (accepting `200` or `404`) for tightly scoped object-only credentials.

## Sync Behavior

- **Scope & Filtering**: Syncs regular vault files, attachments, `.obsidian/plugins/`, `.obsidian/themes/`, `.obsidian/snippets/`, and `.obsidian/appearance.json`. Automatically ignores `.trash/`, `workspace.json`, `workspace-mobile.json`, `.git/`, `.DS_Store`, `Thumbs.db`, and this plugin's own credentials and local state cache. Custom ignore rules accept one vault-relative path per line, directory prefixes (`private/`), and globs (`**/*.bak`). Non-portable filenames and oversized files are skipped with a summary notice rather than aborting the sync. Default max file size is `100 MB` on mobile and unlimited (`0`) on desktop.
- **Conflict Resolution**: When both devices edit the same file independently, the remote version is written to the original path and the local edit is preserved alongside it as `note.conflict-YYYYMMDD-HHmmss.md`. In bidirectional mode, an edit always wins over a concurrent deletion. Identical edits converge without transferring data.
- **Pull-Only Mode**: Remote updates and tracked deletions apply locally; divergent local files that would be overwritten or deleted are saved as conflict copies first. Unsynced local-only notes remain untouched. Both the sync engine and S3 transport strictly block `PUT` and `DELETE` requests. When skipping desktop-only plugins on mobile, the engine checks cached manifest metadata first and only inspects the encrypted plugin `manifest.json` when needed.
- **Automatic & Manual Triggers**: Supports sync on startup, debounced sync after local edits, and periodic interval sync (debounced and interval sync can be enabled at the same time), with optional notifications when automatic sync transfers changes, plus ribbon icon and command palette actions. Downloading or deleting a plugin or theme file displays a notice prompting you to reload Obsidian.
- **Fast Scans**: Reuses cached hashes when local `size` and `mtime` match. An unchanged vault with a matching remote manifest ETag completes with a single `HEAD` request when no cleanup is due. Use the force full sync command to re-hash every local file.

## Storage Architecture & Recovery

- **Encrypted Layout**: The bucket stores an encrypted `manifest.enc` (path index, SHA-256 hashes, deletion tombstones, plugin metadata, and GC queue) and immutable content-addressed objects at `objects/<HMAC-SHA256>.enc`.
- **Atomic Commits & Garbage Collection**: Every edit uploads one immutable object and conditionally commits the new manifest. Superseded and deleted object keys are queued in the manifest GC list and reclaimed during bidirectional sync after a 24-hour grace period (or immediately via the remote cleanup command). Tombstones expire after 90 days; only an explicit tombstone triggers local deletion.
- **Interrupted Runs**: Local state records staged uploads and active GC reservations so re-running bidirectional sync after a network drop resumes cleanly without corrupting remote data.
- **Key Management & Rollback Protection**: Credentials and the encryption key are stored locally in the plugin's `data.json`, and the merge baseline is stored in `local-manifest.json`. Keep an independent backup of your vault and sync key. Sync halts safely if a previously synchronized bucket loses `manifest.enc` or presents a lower revision number than the local baseline. To rotate encryption keys, create a fresh dedicated bucket, generate a new key, perform an initial sync from a complete vault, and re-pair your other devices.

## License

[MIT](./LICENSE)
