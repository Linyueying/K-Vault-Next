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

> Zero build step, zero runtime dependencies, no VPS or Docker required. Fork the repo, attach your Cloudflare bindings, set your environment variables, and go live in 5 minutes.

## Stable release and upgrades

Current stable release: [v1.1.0](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0). Cloudflare Pages deploys source from a Git branch; there is no binary to install. For a new project, use `main` for production and `dev` for previews. For an existing project, check its current production branch and bindings first.

| What you are running | How to proceed |
| :--- | :--- |
| **New installation** | Bind both D1 (`DB`) and KV (`img_url`) and set `KVAULT_REQUIRE_D1=1`. Sign in and complete the initial D1 cutover before testing uploads. |
| **Existing KV-only installation** | Keep your original `img_url` to stay in compatibility mode. If you choose to upgrade, add `DB` and follow the migration guide. |
| **Existing D1 + KV installation** | Keep both original bindings and back up both stores. Start the one-time migration from **Settings → Database status**. Resolve any reported differences before continuing; do not force-import old records. |

After cutover, D1 owns business data such as file and folder indexes, trash, sharing, and admin sessions. KV still holds runtime settings, caches, and temporary state. File bodies stay where they are. **Do not unbind KV.** Verify existing links, folders, and trash recovery before considering optional legacy KV cleanup. If D1 points to the wrong database, restore the original binding rather than deleting migration markers. Rolling back code does not restore data.

[Migration and recovery guide](docs/guides/d1-migration-checklist.md) · [Release notes](https://github.com/Linyueying/K-Vault-Next/releases/tag/v1.1.0)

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

## Quick Deploy

> **Quick start:** [Fork the repository](https://github.com/Linyueying/K-Vault-Next/fork) and turn off **Copy the `dev` branch only** so your fork includes `main`. Then [open Cloudflare](https://dash.cloudflare.com/?to=/:account/workers-and-pages), choose **Create application → Pages → Import an existing Git repository**, select your fork, and set `main` as the production branch.
>
> The button opens the dashboard; it does not deploy or create resources for you. Follow the steps below to bind D1 (`DB`) and KV (`img_url`), configure credentials, and complete the initial D1 setup.

### Step 1: Create Cloudflare Resources

In the Cloudflare Dashboard sidebar, create the resources you need:

1. **KV Namespace (Required)**: `Workers & Pages → KV → Create a namespace` (e.g. `kvault-kv`).
2. **R2 Bucket (Recommended for up to 10GB files)**: `R2 → Create bucket`.
3. **D1 Database (Required for new installs. Provides file indexing and full administration)**: `Workers & Pages → D1 → Create database` (tables auto-migrate on first request; no manual SQL needed).

### Step 2: Fork & Create Pages Project

1. Fork this repository to your GitHub account.
2. Go to Cloudflare Dashboard → `Workers & Pages → Create → Pages → Connect to Git` and select your fork.
3. For a new project, select `main` as the production branch. Configure the build as follows, then click **Save and Deploy**:
   - **Framework preset**: `None`
   - **Build command**: **leave empty** (this project has no build step; no development dependencies are needed)
   - **Build output directory**: **leave empty** (or `/`)

### Step 3: Attach Pages Bindings (Functions Bindings)

Go to project `Settings → Functions` (or `Settings → Bindings`) and attach bindings using these **exact variable names** (**these are Bindings, not Environment Variables**):

| Resource Type | Variable Name (Exact Match) | Required | Purpose |
| :--- | :--- | :---: | :--- |
| **KV Namespace** | `img_url` | **Required** | Runtime settings, cache, temporary upload state, and KV-only compatibility records |
| **R2 Bucket** | `R2_BUCKET` | Recommended | R2 object storage (single files up to 10GB) |
| **D1 Database** | `DB` | Required for new installs, compatibility for existing KV-only installs | File and trash indexes, upload parts, sharing, sessions, audit logs |

For cross-region uploads, enable [R2 Local Uploads](https://developers.cloudflare.com/r2/buckets/local-uploads/) on the main bucket and measure both upload completion and the first read from another region. This setting requires a bucket without jurisdictional restrictions.

In the admin file list, open a Telegram file’s action menu and choose **Move to R2**. This uses the `DB` file index and the primary `R2_BUCKET` binding. The server copies the bytes and records multipart progress in D1 so you can resume by choosing the action again. New moves reclaim transfers that have been idle for more than a day. After verification, the existing links and sharing settings stay with the file. The Telegram copy goes to the recycle bin. Purging it there attempts to delete its channel messages.

Telegram chunk downloads read one chunk per request and pass the upstream body straight through; the download page continues with per-chunk Range requests. For self-hosted Telegram proxies with Range support, set `TG_FILE_RANGE=1` to reduce upstream traffic on cold reads.

### Step 4: Set Environment Variables

Go to project `Settings → Environment variables` and add the **minimal required set**:

```env
# 1. Admin credentials (required for public deployment; admin APIs fail closed with 503 if unset)
BASIC_USER=admin
BASIC_PASS=replace_with_a_strong_password
KVAULT_REQUIRE_D1=1

# 2. At least one storage backend (free Telegram example; optional if R2_BUCKET is already bound)
TG_BOT_TOKEN=your_bot_token
TG_CHAT_ID=your_channel_or_group_chat_id
```

> - Variable casing is normalized automatically (e.g. `TG_BOT_TOKEN` or `TG_Bot_Token` both work).
> - See [`.env.example`](.env.example) for the complete list (S3, WebDAV, GitHub, HuggingFace, Discord, Webhooks, etc.).
> - **After saving bindings and environment variables, trigger a redeploy (`Deployments → Retry deployment`) so changes take effect.**

### Step 5: Verify Deployment

1. Open `https://your-domain/admin/files` and sign in with `BASIC_USER` / `BASIC_PASS`.
2. **New installation:** Open **Settings → Database status**, start the one-time migration, and wait for D1 to take over. For an existing installation, read the [migration guide](docs/guides/d1-migration-checklist.md) first.
3. Upload a test file on the home page and download it from the resulting link. Check `/api/status` for storage status.

### Required D1 and existing deployments

- Bind both `DB` and `img_url` for new deployments. Set `KVAULT_REQUIRE_D1=1` to keep business APIs unavailable until the initial audit succeeds.
- Start the one-time migration from **Settings → Database status** after in-flight uploads and writes finish. Business API traffic pauses during migration. After D1 takes over, verify existing links, directories, and trash recovery. Cleanup of verified legacy KV copies is optional; back up before starting it.
- Existing KV-only deployments retain compatibility features and receive an upgrade notice. Keep the current KV namespace when adding D1. Permanent deletion of individual files and device management require D1.
- After cutover, requests return 503 if the original `DB` binding is missing or points to a different database. The admin diagnostics and upgrade endpoints remain available for recovery.

[Data ownership and historical conflict handling](docs/guides/d1-migration-checklist.md)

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
npm start          # Starts wrangler pages dev at http://localhost:8080 (default login: admin / 123)
npm run check      # Runs static guards and template verification
```

Local development reads `.dev.vars` / `.env` in the repo root. To deploy via CLI:

```bash
npm run pages:deploy
```

---

## Storage Backends & File Limits

| Backend | Max Single File | Notes |
| :--- | :---: | :--- |
| **Cloudflare R2** | **10GB** | Native multipart upload; best for large files |
| **Telegram** | **2GB** | Direct upload ≤20MB; automatic 18MB virtual chunked upload >20MB (free; requires metadata persistence) |
| **S3-Compatible / WebDAV** | 40MB | AWS S3, MinIO, Backblaze B2, OSS, OpenList, NAS, etc. |
| **GitHub** | 40MB | 40MB via Releases mode; 20MB via Contents mode |
| **HuggingFace** | 35MB | Dataset repository |
| **Discord** | 25MB | Bot token or Webhook URL |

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
