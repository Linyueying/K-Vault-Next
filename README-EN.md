<div align="center">

<img src="assets/img/logo.png" alt="K-Vault-Next Logo" width="120">

# K-Vault-Next

**Lightweight File Layer on Cloudflare Pages: Image Host · Cloud Drive · WebDAV · MCP**

[![Deploy to Cloudflare Pages](https://img.shields.io/badge/Cloudflare%20Pages-Deploy-F38020?logo=cloudflare&logoColor=white)](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
![Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
![Storage Backends](https://img.shields.io/badge/storage%20backends-7-blue)
![Max File Size](https://img.shields.io/badge/single%20file-up%20to%2010GB-orange)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)

[Deployment guide](#quick-deploy) · [Fork on GitHub](https://github.com/Linyueying/K-Vault-Next/fork)

[中文](README.md) | **English**

</div>

> No compilation or bundling, no server, and no Docker. Cloudflare Pages runs the site straight from your GitHub repository.

---

## Core Features

| Feature | Description |
| :--- | :--- |
| **Large-File Chunked Transfer** | **R2** native multipart up to **10GB**; **Telegram** virtual chunked uploads up to **2GB** (adaptive rate-limit cooldown, resume, aligned HTTP Range downloads, and zero-KV Edge Cache path caching) |
| **7 Storage Backends** | Telegram, Cloudflare R2, S3-compatible, WebDAV, GitHub, HuggingFace, and Discord — enable only what you use |
| **WebDAV Server** | Mount `/dav` directly in macOS Finder, Windows File Explorer, mobile apps, or rclone with separate credentials and read-only toggle |
| **AI & Automation Ready** | Full REST API v1 + zero-dependency stateless `/mcp` endpoint (11 tools, granular token policies) + zero-dependency CLI |
| **Share Landing Pages** | `/s/:slug` supports passwords, expiration, and custom slugs |
| **Built-In Utilities** | **Airdrop** ephemeral 6-digit code file relay (auto-deleted after delivery); **Zero-Knowledge Vault** (`/vault.html`, client-side AES-GCM + TOTP); **Show** public gallery |
| **Secure by Default** | Fail-closed admin APIs, SSRF-guarded URL import, brute-force protection, zero telemetry, and live runtime settings in the admin panel |

---

**Upload-only file requests:** In Admin → Shares → File requests, create an expiring link with file-count and byte limits. Requires authoritative D1. The existing Telegram bot and private chat are the default, and admins can select private R2. Multipart upload supports up to 2 GiB per file. Submissions remain quarantined until explicitly accepted. [Usage and recovery guide (Chinese)](docs/guides/file-requests.md)

## Quick Deploy

First install? **Cloudflare Pages + R2 is the simplest setup.** You don't need a server or a Telegram bot. The button opens the Cloudflare dashboard; it won't deploy anything for you.

1. **Copy the code.** [Fork this repository](https://github.com/Linyueying/K-Vault-Next/fork) on GitHub. After forking, check that your fork includes upstream’s `main` release branch. The default branch displayed on GitHub is not necessarily the production branch.
2. **Create your Pages site.** [Open Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and choose **Create application → Pages → Import an existing Git repository**. Pick your fork, set the production branch to `main` and the framework to `None`, **leave the build command blank and publish the repository root** (enter `.` if an output directory is required), then deploy. For optional version metadata, see the [deployment and recovery guide](docs/guides/pages-deployment.md).
3. **Connect storage and set your admin password.** Create the resources below in Cloudflare, then connect them under your Pages project's **Settings → Bindings**. Copy the binding names exactly; the resource names can be different.

   | Create | Binding name | What it does |
   | :--- | :--- | :--- |
   | D1 database (required) | `DB` | Keeps track of files, folders, and share links |
   | KV namespace (required) | `img_url` | Holds site settings and temporary state |
   | R2 bucket (recommended, replaceable with another file backend) | `R2_BUCKET` | Stores your files |

   **Both D1 and KV are mandatory.** Bind real resources, not text variables with the same names, separately in production and any previews you use. A missing or invalid binding returns HTTP 503 with setup instructions; sign-in, uploads, downloads and management APIs are unavailable. Redeploy after fixing the binding. Do not delete or replace existing resources. Both bindings alone do not establish D1 cutover. Ordinary business requests return `D1_UNAVAILABLE` until verified, including paused or unresolved migrations; sign-in and authenticated database maintenance remain available when binding identity and credentials are valid. If configuring native R2 with Wrangler, use the [local configuration checker](docs/guides/storage-backends.md#r2-绑定排障) for read-only validation without replacing existing settings.

   Under **Settings → Variables and Secrets**, add `BASIC_USER` (your admin username) and `BASIC_PASS` (a strong password, stored as a secret). The ordinary business gate is independent of `KVAULT_REQUIRE_D1`. Only opting in to new advanced staged-upload sessions requires both `KVAULT_REQUIRE_D1=1` and `UPLOAD_STAGED_SESSIONS_D1=1`. After turning both flags off, existing in-progress sessions on a verified D1 deployment remain discoverable; keep the original DB, img_url and cutover markers while draining them. You can use Telegram instead of R2 by setting `TG_BOT_TOKEN` and `TG_CHAT_ID`. For other storage options, see [the configuration examples](.env.example). Then go to **Deployments → Retry deployment** to apply the settings.
4. **Sign in, complete D1 cutover, and try a file.** Sign in with your new credentials and open **Settings → System maintenance → Database maintenance** (or go directly to `/?view=settings&group=maintenance`). Confirm starting or restarting the migration, then continue one batch at a time or separately confirm continuous progress until verified. New sites need this step too; there is no SQL to run. Database maintenance remains independently accessible if ordinary settings are unavailable before cutover. Follow the diagnostics; if status is unverified, check the original bindings and reload. Once the dashboard confirms D1 has taken over, upload a file on the home page and check its download link. Keep both original bindings; old KV index cleanup is optional.

## Stable release and upgrades

Deploy `main` to production. Use `dev` for development and previews with isolated resources. See [GitHub Releases](https://github.com/Linyueying/K-Vault-Next/releases) for tagged releases and release notes. An existing site can upgrade in place without a new Pages project.

**Breaking change since v1.3.0:** KV-only operation is no longer supported. Back up existing sites, retain their KV binding (`img_url`), and configure D1 (`DB`); new sites also need both bindings. Every site must complete verified D1 cutover before normal use. Follow the [D1 migration checklist (Chinese)](docs/guides/d1-migration-checklist.md) when upgrading.

On deployments that include this feature, **System Settings → Version updates** checks the same branch upstream: `main` against `main`, and `dev` against `dev`. If you want the card to identify a Git-integrated deployment that shows an unknown version, enable the optional stamp: **Build command** `npm run build`, **Build output directory** `.`. This does not compile the front end. Checking for updates does not merge, deploy, or migrate data.

Before upgrading, back up the data and record the current deployment and bindings. After upgrading, check existing links, folders, and trash. Rolling back code does not undo a D1 migration or restore data. See the [deployment, upgrade, and recovery guide (Chinese)](docs/guides/pages-deployment.md) and the [D1 migration checklist (Chinese)](docs/guides/d1-migration-checklist.md).

### Devices and sessions

After D1 (`DB`) takes over, open **Settings → Access & security → Signed-in devices** in the admin dashboard to see your current and other browser sessions. You can sign out a specific other session or all other sessions. The session table is created automatically. Remembered sessions last for 24 hours by default; you can adjust the duration under **Login sessions**. Session verification does not continuously update the last activity time, so it is not an online-status indicator.

After changing `BASIC_PASS` in Cloudflare Pages and redeploying, old sessions fail authentication on the new deployment. The first successful sign-in with the new password removes the account's old session records. Only legacy sessions stored solely in KV require a fresh sign-in after upgrading; existing, unexpired and unrevoked D1 sessions can continue if the original D1 binding and login credentials are retained. This version requires both D1 and KV bindings. The device list and cross-device revocation use D1.

### Administrator Passkeys

On your usual HTTPS hostname, open **Settings → Access & security → Passkeys** in the admin dashboard. Confirm with the site password or an existing passkey before adding a credential. Each hostname supports up to 20 credentials. Revoking one signs out the sessions it created. Password login remains available for recovery. This uses the existing `DB` binding with automatic schema setup. Local testing works on `http://localhost`.

Credential changes, signing out other sessions, D1-backed API token changes, and deleting or recreating the cloud Vault require step-up authentication in the browser. A passkey or the site password can authorize the operation. The grant is specific to the session and operation, expires after two minutes, and works once. The Vault master password and encryption format remain independent.

---

## Local Development

```bash
npm install
read -rs -p 'Set a local development password: ' BASIC_PASS; echo
[ -n "$BASIC_PASS" ] && npm --silent start -- --binding BASIC_USER=admin --binding "BASIC_PASS=$BASIC_PASS" --log-level warn
npm run check      # Runs static guards and template verification
```

Open `http://localhost:8080` and sign in as `admin` with the password you just entered. Do not reuse your production password. See the [local development guide](docs/development.md) for details. To deploy via CLI, first verify the target project and environment. CLI uploads do not provide the Git build metadata used by the admin update card:

```bash
npm run pages:deploy
```

---

## Storage Backends & File Limits

| Backend | Max Single File | Notes |
| :--- | :---: | :--- |
| **Cloudflare R2** | **10GB** | Native multipart upload; best for large files |
| **Telegram** | **2GB** | Direct upload ≤20MB; automatic 18MB virtual chunked upload >20MB (free; requires metadata persistence) |
| **S3-Compatible** | 40 MiB by default; 256 MiB with opt-in multipart | Higher limit applies only to eligible local files; see [native multipart](docs/reference/s3-native-multipart.md). |
| **WebDAV** | 40 MiB | OpenList, NAS, Nutstore, etc. |
| **GitHub** | 40MB | 40MB via Releases mode; 20MB via Contents mode |
| **HuggingFace** | 35MB | Dataset repository |
| **Discord** | 25MB | Bot token or Webhook URL |

### R2 and Telegram: advanced options

For cross-region uploads, enable [R2 Local Uploads](https://developers.cloudflare.com/r2/buckets/local-uploads/) on the main bucket and measure both upload completion and the first read from another region. This setting requires a bucket without jurisdictional restrictions.

In the admin file list, open a Telegram file’s action menu and choose **Move to R2**. This uses the `DB` file index and the primary `R2_BUCKET` binding. The server copies the bytes and records multipart progress in D1 so you can resume by choosing the action again. New moves reclaim transfers that have been idle for more than a day. After verification, the existing links and sharing settings stay with the file. The Telegram copy goes to the recycle bin. Purging it there attempts to delete its channel messages.

Regular Telegram downloads read one chunk per request and pass the upstream body straight through. The download page continues with per-chunk Range requests. For self-hosted Telegram proxies with Range support, set `TG_FILE_RANGE=1` to reduce upstream traffic on cold reads.

Browser downloads can receive the next batch while writing to disk. On supported desktops a dedicated worker writes to the origin private file system (OPFS). Optional path prefetch for subsequent parts (`TG_DOWNLOAD_PATH_PREFETCH=1`) is off by default. Compare transfer times and rate limits in a preview before enabling it. See [download verification and rollback](docs/telegram-download-verification.md).

**Automatic download links:** For eligible public multi-part Telegram files, the regular download page offers **Copy automatic download link** (复制自动下载链接). When you open this special link in a browser, a regular download may start automatically; if it does not start automatically, click the displayed **Start download** (开始下载) or **Save using the browser** (由浏览器保存), or **Select save location** (选择保存位置) when prompted. The original link does not auto-start. No experimental mode is required, and this is not a whole-file URL for general-purpose download managers. See [automatic browser downloads (Chinese)](docs/telegram-download-verification.md#打开后自动下载普通浏览器下载).

To **try live streaming**, open **Settings → Storage and transfers (存储与传输) → Experimental downloads (实验下载)** in the admin panel. The **Enable live download option (开放实时下载选项)** is off by default. Turn it on, review the change, and confirm saving. In supported browsers, choose **Live streaming (experimental)** (流式下载（实验）) on a chunked Telegram file’s single-file download page to avoid staging a second full copy. Default downloads, batch downloads and other backends keep their existing behavior. Turning the option off withdraws it for new downloads. This setting uses the existing KV binding and can take time to reach every edge location. No migration or redeploy is needed to change the setting.

In Android or Via browsers, choose **Live streaming (experimental)** for eligible public Telegram single files with 2 to 8 parts. If the page reports that a system download has been requested, confirm the download and check progress in the [system download manager](docs/telegram-download-verification.md#android-系统下载器). This is not the default download mode. When the page receives the parts, keep it open and check the browser’s download list for the final save result.

---

## Select multiple files in the admin panel

On versions that include long-press selection, admins can open **Files** (文件) on mobile and hold an indexed file or a confirmed folder for about 0.4 seconds to enter multi-select mode. Tap other selectable entries to select or deselect them. Tap **Done** (完成) at the top to leave multi-select mode and clear the selection. Dragging to scroll cancels a pending long press; outside multi-select mode, a short tap still opens the file or folder as usual. Upload receipts awaiting index confirmation cannot be long-pressed to select them.

## View transfers in the admin panel

Open **Transfers** (传输, `/?view=transfers`; old `/admin/transfers` bookmarks still work) in the top navigation on desktop or the bottom navigation on narrow screens. Use **Queue** (队列) to follow uploads. When there are download or move records, expand **Downloads and other transfers** (下载与其他传输) to see their status. Before starting a new task in **Queue** or **URL import** (URL 转存), click the current folder beside **Destination** (目标目录), browse the folder tree or search the current folder’s subfolders, and confirm with **Select this folder** (选择此目录). In desktop browsers that support folder drag and drop, drag a folder from your file manager into the upload area in **Queue**. If your browser supports directory selection, you can also click **Select folder** (选择文件夹) to select an entire folder.

**Local history** (本机历史) contains upload records in the current browser, not a cloud file list. Search by filename or link, and expand **Filters, sorting and link format** (筛选、排序与链接格式) to filter by file type and adjust the sort order and link format. Select individual records or choose **Select all matches** (选择全部匹配项), then use the available actions to copy links, download ordinary files, export, or remove local records. Removing local records does not delete cloud files or shares. Admin history is available only in a verified admin session in this browser.

Switching workspace sections does not interrupt tasks on the current page; closing or reloading the page does not guarantee that tasks continue. A download handed to the browser is not marked as completed: check the browser’s download list for the final result. Tasks from other browser tabs are read-only.

## Integrations

| Interface | Endpoint / Usage | Notes |
| :--- | :--- | :--- |
| **WebDAV Mount** | `https://your-domain/dav` (Windows: `\\your-domain@SSL\dav`) | Enable online in Admin → System Settings with dedicated credentials; always use HTTPS |
| **REST API v1** | `/api/v1/**` (`Authorization: Bearer kvault_<id>_<secret>`) | Granular scopes: `upload`, `read`, `delete`, `paste`, `share` |
| **MCP Endpoint** | `POST /mcp` (JSON-RPC 2.0, stateless Streamable HTTP) | Disabled by default; toggle endpoint and each of the 11 tools live in Admin |

Zero-dependency CLI upload (Node 22+):

```bash
export KVAULT_ENDPOINT="https://your-domain"
export KVAULT_TOKEN="kvault_<id>_<secret>"
node scripts/kvault-upload.mjs upload ./demo.png --folder blog
```

---

## Documentation

- [`docs/README.md`](docs/README.md) — Full documentation index
- [`.env.example`](.env.example) — Complete environment variable reference
- [`docs/guides/storage-backends.md`](docs/guides/storage-backends.md) — Setup guides for all 7 storage backends & WebDAV server
- [`docs/guides/d1-migration-checklist.md`](docs/guides/d1-migration-checklist.md) — D1 migration & rollout checklist
- [`docs/reference/agent-integration.md`](docs/reference/agent-integration.md) — API v1, MCP, and CLI integration guide
- [`docs/reference/openapi.yaml`](docs/reference/openapi.yaml) — OpenAPI specification
- [`docs/reference/architecture.md`](docs/reference/architecture.md) — System architecture & repository layout
- [`docs/development.md`](docs/development.md) — Local development, verification checks & contributing guide

---

## Copyright & License

Copyright © 2026 **Linyueying**. All rights reserved.

This project is licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)**. You are free to use, modify, and self-host it; if you run a modified version as a network service for users, you must make the complete modified source code available under AGPL-3.0 and preserve the copyright and license notices.

Early backend foundations originated from [katelya77/K-Vault](https://github.com/katelya77/K-Vault) (CC0 1.0 Universal public domain dedication). K-Vault-Next is a streamlined Cloudflare Pages-only edition removing Docker, telemetry, and moderation while adding large-file chunking, WebDAV server, share landing pages, Airdrop, zero-knowledge Vault, Show gallery, and MCP. See [NOTICE](NOTICE) for full copyright and upstream attribution details.
