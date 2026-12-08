# Obsidian S3 端到端加密同步插件（S3 E2EE Sync）

[English](./README.md) | 简体中文

通过兼容 S3 协议的对象存储桶（AWS S3、Cloudflare R2、MinIO），在多端 Obsidian 仓库之间同步笔记、附件、插件、主题与 CSS 片段。所有文件内容与路径均在本地通过浏览器原生 Web Crypto API 完成端到端加密后再上传，彻底零 Node.js 依赖（`isDesktopOnly: false`），全面兼容桌面端、iOS 与 Android。

## 核心特性

- **端到端加密（E2EE）**：全部文件均使用 AES-256-GCM 加密，每次加密生成随机 12 字节 IV，并将逻辑路径绑定为 AAD。远端存储桶仅保存加密后的 `manifest.enc` 与不透明对象键 `objects/<HMAC-SHA256>.enc`，不暴露任何明文内容或文件名。
- **完整仓库同步**：同步所有普通笔记与附件，以及 `.obsidian/plugins/`、`.obsidian/themes/`、`.obsidian/snippets/`、`.obsidian/appearance.json`；默认排除 `workspace*.json`、本插件自身凭据与缓存、`.git/`、`.trash/`、`.DS_Store`、`Thumbs.db`。
- **双模式同步机制**：
  - **桌面端（默认：双向三方比对）**：默认 6 并发增量同步，双端冲突自动保留远端并将本地副本另存为 `原文件名.conflict-YYYYMMDD-HHmmss.扩展名`，绝不静默丢数据。
  - **移动端（默认：只读拉取 Pull-Only）**：同步引擎与 S3 网络层双重硬拦截，绝不向远端发起任何 `PUT`/`DELETE` 请求（默认 4 并发），并支持自动跳过 `isDesktopOnly: true` 的桌面端专属插件。
- **一键同步密钥与二维码**：支持将 S3 连接配置与 256 位加密密钥打包为 `obs3://...` 字符串及纯 JS SVG 二维码；新设备粘贴导入后自动保存配置、测试连通性并立即触发首次全量同步。
- **极致同步速度**：本地基于 `mtime + size` 缓存复用 SHA-256 哈希；仓库无变更且远端清单 ETag 一致时，仅发起 1 次 `HEAD` 请求即可毫秒级结束。

## 安装方式

### 方式一：通过 BRAT 插件安装（推荐，电脑与手机均适用）

1. 在 Obsidian 社区插件市场安装并启用 **BRAT**。
2. 打开 BRAT 设置，点击 **Add Beta plugin**。
3. 填入仓库地址：`yuhanma0708-svg/obsidian-s3-e2ee-sync`。
4. 在 **设置 → 第三方插件** 中启用 **S3 E2EE Sync**。

### 方式二：从 GitHub Release 手动安装

1. 前往 [最新 Release 页面](https://github.com/yuhanma0708-svg/obsidian-s3-e2ee-sync/releases/latest) 下载 `main.js`、`manifest.json` 和 `styles.css`。
2. 将这三个文件复制到仓库目录 `<仓库>/.obsidian/plugins/s3-e2ee-sync/` 中。
3. 重载 Obsidian，并在 **设置 → 第三方插件** 中启用 **S3 E2EE Sync**。

### 方式三：从源码构建

需要 Node.js 22.12+（或 24）与 npm：

```sh
npm install
npm run typecheck
npm run build
npm test
```

构建脚本会生成 `main.js`，并自动静态扫描源码与打包产物，确保不含任何 Node.js 内置模块引用与全局 Node 对象。将生成的 `main.js`、`manifest.json`、`styles.css` 复制到 `<仓库>/.obsidian/plugins/s3-e2ee-sync/`（或你自定义的 Obsidian 配置目录）即可。

## 多端配对指南

1. **配置 S3 连接**：建议为当前仓库单独建立一个专用存储桶。在设置页 **S3 连接** 中填写 Endpoint（可包含自定义端口或路径前缀）、签名区域（Region）、存储桶名称（Bucket）以及访问凭据，点击 **测试 S3 连接** 验证连通性。
2. **生成或派生加密密钥**：在首台设备上点击 **生成随机 256 位密钥**，或输入强口令后点击 **派生密钥**（基于 PBKDF2-HMAC-SHA256、600,000 次迭代，盐值由 Endpoint 与 Bucket 组合生成，如需靠口令恢复请务必准确记录这两项配置）。
3. **首次同步并导出密钥**：在首台设备上执行 **立即同步**。同步完成后点击 **生成同步密钥**，妥善私密备份导出的 `obs3://...` 文本或二维码。注意：同步密钥同时包含 S3 凭据与解密主密钥，切勿泄露给他人。
4. **其他设备一键导入**：在第二台设备（如手机）的 **导入同步密钥** 输入框中粘贴导出的字符串（或扫码获取文本后粘贴）。导入流程会自动保存全部连接与加密配置、测试 S3 连通性，并立即执行一次全量扫描与同步，同时保留当前设备默认的同步模式（移动端保持只读拉取）。如旧版移动端 WebView 不支持解压，可在导出弹窗中勾选 **兼容旧版 WebView** 生成未压缩密钥。

### 常见对象存储配置参考

| 服务商 | Endpoint 示例 | Region 与寻址方式 |
| --- | --- | --- |
| Amazon S3 | `https://s3.eu-west-1.amazonaws.com` | 填写存储桶所在 AWS 区域，默认虚拟主机风格（Virtual-Hosted）即可。 |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | Region 填写 `auto`，并开启 **Force Path Style**。 |
| MinIO | `https://storage.example.org:9000` | 填写服务端配置的区域，IP/端口地址需开启 **Force Path Style**。 |

生产环境请务必使用 HTTPS。若存储桶名称包含小数点 `.`，插件在 HTTPS 下会自动切换为 Path Style 以避免 TLS 通配符证书校验失败。

双向同步要求服务端返回 ETag 并支持条件写入请求头（首次创建清单使用 `If-None-Match: *`，更新清单使用 `If-Match` 校验上次读取的 ETag）。使用自建 MinIO 或反向代理时请确认支持该特性：
- [Amazon S3 条件写入文档](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [Cloudflare R2 条件操作文档](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
- [MinIO 条件请求头文档](https://docs.min.io/aistor/developers/s3-api-compatibility/#conditional-headers)

权限配置方面，只读拉取设备只需对象读权限，双向同步设备需对象读写删权限。**测试 S3 连接** 会依次尝试 `HeadBucket` 与单对象 `ListObjectsV2`；若两者均返回 403，会自动降级探测 `manifest.enc`（返回 200 或 404 均视为对象级凭据连通成功）。

## 同步行为说明

- **同步范围与过滤**：包含所有常规笔记、附件以及 `.obsidian/plugins/`、`themes/`、`snippets/`、`appearance.json`。默认忽略 `.trash/`、工作区布局文件（`workspace.json` / `workspace-mobile.json`）、`.git/`、系统元数据（`.DS_Store`、`Thumbs.db`）以及本插件自身的凭据与状态缓存。自定义忽略规则每行一条，支持目录前缀（如 `private/`）与通配符（如 `**/*.bak`）。遇到跨平台非法文件名或超大文件时会自动跳过并在同步提示中汇总，不会中断整库同步。单文件大小上限默认移动端为 `100 MB`，桌面端为不限制（`0`）。
- **冲突处理**：当同一文件在本地和远端均被独立修改时，远端版本覆盖原路径，本地修改自动另存为 `原文件名.conflict-YYYYMMDD-HHmmss.扩展名`。在双向模式下，修改优先于并发删除；若双端修改后的内容哈希一致则直接收敛，不产生冗余传输。
- **只读拉取模式（Pull-Only）**：仅拉取远端变更并应用已跟踪的删除操作；若本地存在将被覆盖或删除的分歧修改，会先备份为冲突文件；从未同步过的纯本地笔记不会被远端历史墓碑误删。同步引擎与网络层双重强制只读，绝不发出 `PUT`/`DELETE`。移动端开启「跳过桌面端专属插件」时，优先读取清单中的插件元数据，必要时仅拉取单个插件的加密 `manifest.json` 判定，避免下载无效插件文件。
- **自动与手动触发**：支持启动自动同步、本地编辑防抖同步、定时轮询同步（防抖与定时同步可同时开启），并支持自动同步发生实际变更时弹出通知，也可通过左侧 Ribbon 图标与命令面板手动触发。当拉取或本地删除插件/主题文件时，会弹出通知提示重载 Obsidian。
- **极速增量扫描**：依据本地文件大小与修改时间直接复用缓存哈希；当仓库未改动且远端清单 ETag 一致（且无待清理维护任务）时，仅需 1 次 `HEAD` 请求。如需强制全量校验所有本地文件哈希，可执行命令面板中的 **强制全量同步**。

## 存储结构与灾难恢复

- **密文布局**：存储桶中仅存放加密的 `manifest.enc`（记录路径索引、SHA-256 哈希、删除墓碑、插件元数据及 GC 队列）以及按路径与内容哈希派生的不可变内容寻址对象 `objects/<HMAC-SHA256>.enc`。
- **原子提交与历史垃圾回收**：每次修改仅需单次上传新对象，再通过条件写入原子提交新清单。被覆盖或删除的旧对象键会记入清单 GC 队列，双向同步会在 24 小时宽限期后自动回收（保护正在拉取的其他设备），也可通过命令 **清理远端冗余历史对象** 立即执行回收。删除墓碑保留 90 天后自动清理，且只有显式墓碑才会触发本地删除。
- **异常中断恢复**：本地状态会记录已暂存上传与进行中的 GC 预留标记，若同步过程中断网，只需重新运行一次双向同步即可自动续接并保持远端一致性。
- **密钥安全与回滚保护**：本地凭据与密钥保存在插件目录的 `data.json` 中，同步基准清单保存在同目录的 `local-manifest.json` 中，请妥善保护设备与备份。请额外保留独立的仓库备份以防误操作。若已同步过的存储桶意外丢失 `manifest.enc`，或远端版本号低于本地记录的版本号，插件会自动中止同步以防数据回滚丢失。如需轮换加密密钥，请新建专用存储桶、生成新密钥、从完整本地仓库完成首次全量同步后再重新配对其他设备。

## 开源协议

[MIT](./LICENSE)
