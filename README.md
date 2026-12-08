# S3 E2EE Sync for Obsidian

Sync notes, attachments, plugins, themes and snippets between Obsidian vaults through an S3-compatible bucket. Each device encrypts file contents and paths before upload. Desktop defaults to bidirectional sync with six transfers in parallel. Mobile defaults to pull-only with four.

## Build and install

Use Node.js 22.12+ or 24 and npm for development. From the project directory run

```sh
npm install
npm run typecheck
npm run build
npm test
```

The build creates `main.js` and checks both the source and bundle for Node.js built-in imports and free Node globals. Copy **main.js**, **manifest.json** and **styles.css** to `<vault>/.obsidian/plugins/s3-e2ee-sync/` on each device. Reload Obsidian and enable **S3 E2EE Sync** in Community plugins. If the vault uses a custom configuration directory, install the plugin there.

## Pair two devices

1. Use a dedicated bucket for this vault. Under **S3 连接**, enter the service endpoint, signing region, bucket and credentials. The endpoint may include a port and service path prefix. Enter the bucket separately. Select **测试 S3 连接**.
2. On the first device, select **生成随机 256 位密钥**, or enter a long passphrase and select **派生密钥**. Passphrase mode uses PBKDF2-HMAC-SHA256 with 600,000 iterations and a salt derived from the endpoint URL and bucket name. Record those exact settings for passphrase recovery. The plugin stores the resulting key locally.
3. Run **立即同步** on the first device. After it completes, select **生成同步密钥**. Keep a private backup. The text and QR code both contain the S3 credentials and the raw decryption key. Anyone with a copy has those credentials and can decrypt the vault.
4. On the second device, paste the exported text into **导入同步密钥**. A QR reader can transfer the same text. Import saves the connection and key, tests the connection and immediately starts a full local scan. It preserves the receiving device’s sync direction. If an older WebView cannot read a compressed key, enable **兼容旧版 WebView** in the export dialog and copy the new text.

| Service | Example endpoint | Region and addressing |
| --- | --- | --- |
| Amazon S3 | `https://s3.eu-west-1.amazonaws.com` | Use the bucket’s region. Virtual-hosted addressing is the default. |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | Use `auto` and enable Force Path Style. |
| MinIO | `https://storage.example.org:9000` | Use the server’s configured region and enable Force Path Style for host/port endpoints. |

Use HTTPS. Dotted bucket names automatically use path-style addressing over HTTPS. For bidirectional sync, the endpoint must return ETags and enforce both conditional PUT headers. The plugin creates the manifest with `If-None-Match: *` and updates it with `If-Match` against the ETag it read. Check these features on your installed MinIO version and any proxy in front of it. [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [Cloudflare R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/) · [MinIO conditional headers](https://docs.min.io/aistor/developers/s3-api-compatibility/#conditional-headers)

Grant object read access for pull-only devices. Bidirectional devices also need object write and delete access. Connection testing tries a bucket HEAD, then a one-object list. If both return 403, it checks `manifest.enc` directly and accepts a successful HEAD or a 404. The first sync checks the encryption key against any existing manifest.

## Sync behavior

- **Scope.** Regular vault files and attachments are included along with `.obsidian/plugins/`, `themes/`, `snippets/` and `appearance.json`. Default exclusions include the vault’s `.trash/`, workspace layouts, Git directories, OS metadata and this plugin’s credentials and cache. Additional rules accept one vault-relative path per line, folder prefixes such as `private/` and globs such as `**/*.bak`. The sync notice reports non-portable names and files over the configured size limit. Mobile defaults to 100 MB per file. Desktop defaults to unlimited (0).
- **Conflicts.** When both devices independently edit a file, the remote version takes the original path. The local version survives alongside it as `note.conflict-YYYYMMDD-HHmmss.md`. In bidirectional mode, an edit wins over a concurrent deletion on either device. Identical edits converge without file transfer.
- **Pull-only.** Remote changes and tracked deletions apply locally. Divergent local data about to be replaced or removed is copied to a conflict file. New local-only notes stay on the device. Both the engine and the transport enforce read-only S3 access. The mobile desktop-plugin filter reads manifest metadata first and inspects the encrypted plugin manifest when required.
- **Automatic sync.** Enable startup sync, sync after a pause in local edits, or periodic sync. Use the interval option to pick up remote changes while the vault is idle. Manual commands are available from the ribbon and command palette. Downloading or locally deleting a plugin or theme file prompts a reload.
- **Fast scans.** Local file size and modification time allow reuse of cached hashes. An unchanged vault and matching manifest ETag require only a remote HEAD request when no maintenance is due. **强制全量同步** hashes every included local file again. Changes detected while scanning can be retried after editing stops.

## Storage and recovery

S3 stores an encrypted `manifest.enc` and opaque `objects/<HMAC-SHA256>.enc` keys. AES-256-GCM uses a fresh 12-byte IV each time and authenticates the logical path. The manifest contains the path index, hashes, deletion markers and desktop-plugin metadata.

Each file revision has an immutable object key derived from its vault path and content hash. An edit uploads one file object, then conditionally commits its reference in the manifest. Concurrent writers fetch and merge the manifest again after a failed commit. Existing vaults can read their earlier fixed-path objects. Update all paired devices before resuming writes so each writer understands the new manifest fields.

When a revision is replaced or deleted, the manifest queues its unreferenced object for cleanup. Bidirectional sync reclaims queued objects after 24 hours. The command **清理远端冗余历史对象** runs cleanup immediately. Cleanup coordinates through conditional manifest PUTs and uses ordinary object DELETEs. Tombstones expire after 90 days. Only an explicit tombstone can trigger a local deletion. If a device returns after the tombstone has expired, bidirectional sync can upload its surviving copy. Bucket versioning and retention policies can keep additional provider-managed versions. Expiring all objects by age can also remove live files.

If an upload or cleanup is interrupted, run bidirectional sync again on that device. Its local state records staged uploads and any deletion it reserved. While a deletion is pending, other devices can sync unrelated revisions. Restoring those exact file contents must wait for the reservation to clear. Cleanup covers revisions recorded by the plugin. Historical objects left untracked by older versions can remain in the bucket.

Local credentials and the encryption key live in the plugin’s `data.json`. The device’s merge baseline lives in `local-manifest.json` in the same directory. Protect the device and any external copies of these files. Existing ciphertext requires its original key. To change keys, create a new dedicated bucket, generate a key, perform a full sync from a complete local vault and pair the remaining devices.

Keep an independent vault backup for recovery from accidental changes across devices. Sync stops if a previously synchronized bucket loses `manifest.enc` or its revision falls below the device’s recorded revision. Restore the matching manifest and objects from backup or point a complete local vault at a new bucket.
