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

> No build step, no server, and no Docker. Cloudflare Pages runs the site straight from your GitHub repository.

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

1. **Copy the code.** [Fork this repository](https://github.com/Linyueying/K-Vault-Next/fork) on GitHub. After forking, check that your repository has a `main` branch.
2. **Create your Pages site.** [Open Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and choose **Create application → Pages → Import an existing Git repository**. Pick your fork, set the production branch to `main` and the framework to `None`, **leave the build command and output directory blank**, then deploy.
3. **Connect storage and set your admin password.** Create the resources below in Cloudflare, then connect them under your Pages project's **Settings → Bindings**. Copy the binding names exactly; the resource names can be different.

   | Create | Binding name | What it does |
   | :--- | :--- | :--- |
   | D1 database | `DB` | Keeps track of files, folders, and share links |
   | KV namespace | `img_url` | Holds site settings and temporary state |
   | R2 bucket | `R2_BUCKET` | Stores your files; recommended for new installs |

   Under **Settings → Variables and Secrets**, add `BASIC_USER` (your admin username), `BASIC_PASS` (a strong password, stored as a secret), and `KVAULT_REQUIRE_D1=1`. You can use Telegram instead of R2 by setting `TG_BOT_TOKEN` and `TG_CHAT_ID`. For other storage options, see [the configuration examples](.env.example). Then go to **Deployments → Retry deployment** to apply the settings.
4. **Sign in and try a file.** Open `/admin/files` on your site and sign in with your new credentials. Under **Settings → Database status**, click **Start one-time migration**. New sites need this step too; there is no SQL to run. Once the dashboard confirms D1 has taken over, upload a file on the home page and check that its download link works.

## Stable release and upgrades

Current stable release: [v1.1.0](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0). If you already have a site, you don't need to create another Pages project.

### Check for updates in the admin panel

After deploying code that includes this feature, open **System Settings → Version updates**. The card shows the deployed branch and commit. It compares `main` only with upstream `main`, and `dev` only with upstream `dev`. If an update is available, sync that branch in your fork and check the new commit under **Deployments** in Cloudflare. Checking for updates does not merge, deploy, or migrate anything for you.

If the card cannot identify the deployment, set the Pages **Build command** to `npm run build` and the **Build output directory** to `.`, then redeploy. This only records the branch and commit Cloudflare supplied. No new bindings or GitHub token are needed.

- **Already using only KV?** Keep your original `img_url` and continue running in compatibility mode. To move to D1, add a `DB` binding and follow the migration guide.
- **Already using D1 and KV?** Keep both original bindings and back up both stores. Wait for uploads to finish and start the one-time migration during a quiet period. If the dashboard asks you to review differences, don't force the import.
- **After migration:** Your files stay where they were. Test existing links, folders, and trash recovery first. **Keep KV bound and don't rush to clear old copies.** If the wrong D1 is attached, restore the original binding. Rolling back code won't restore your data.

[Migration and recovery guide](docs/guides/d1-migration-checklist.md) · [Release notes](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0)

### Devices and sessions

After D1 (`DB`) takes over, open **Settings → Devices and sessions** in the admin dashboard to see browser sessions, their sign-in and last activity times, and the current session. You can sign out one session or all other sessions. The session table is created automatically. Sessions expire after 24 hours and last activity updates at most once every five minutes.

After changing `BASIC_PASS` in Cloudflare Pages and redeploying, old sessions fail authentication on the new deployment. The first successful sign-in with the new password removes the account's old session records. Sessions created before this upgrade require a fresh sign-in. KV-only installations still support sign-in. The device list and cross-device revocation require D1.

### Administrator Passkeys

On your usual HTTPS hostname, open **Settings → Passkey** in the admin dashboard. Confirm with the site password or an existing passkey before adding a credential. Each hostname supports up to 20 credentials. Revoking one signs out the sessions it created. Password login remains available for recovery. This uses the existing `DB` binding with automatic schema setup. Local testing works on `http://localhost`.

Credential changes, signing out other sessions, D1-backed API token changes, and deleting or recreating the cloud Vault require step-up authentication in the browser. A passkey or the site password can authorize the operation. The grant is specific to the session and operation, expires after two minutes, and works once. The Vault master password and encryption format remain independent.

---

## Local Development

```bash
npm install
read -rs -p 'Set a local development password: ' BASIC_PASS; echo
[ -n "$BASIC_PASS" ] && npm --silent start -- --binding BASIC_USER=admin --binding "BASIC_PASS=$BASIC_PASS" --log-level warn
npm run check      # Runs static guards and template verification
```

Open `http://localhost:8080` and sign in as `admin` with the password you just entered. Do not reuse your production password. See the [local development guide](docs/development.md) for details. To deploy via CLI:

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

Telegram chunk downloads read one chunk per request and pass the upstream body straight through; the download page continues with per-chunk Range requests. For self-hosted Telegram proxies with Range support, set `TG_FILE_RANGE=1` to reduce upstream traffic on cold reads.

**Try live streaming:** In the admin panel, open **Settings → Downloads → Telegram chunked streaming download (experimental)**. It is off by default. Enabling it offers a single-file download option that avoids staging a second full copy; it does not change the default, batch downloads, or other backends. Keep the download page open and check the browser’s download list for the final save result. Turning it off withdraws the option for new downloads without interrupting attachments already started. This uses the existing KV binding; changes can take time to reach every edge location. No migration or redeploy is needed to change the setting.

---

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
