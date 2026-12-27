# ◈ Vantage

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)](https://pnpm.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Privacy-First](https://img.shields.io/badge/privacy-first-2EA44F)](#-core-capabilities)

> **Code knows shapes. Data knows subjects.**

Vantage is a privacy-first, generic Personal OS where every user owns their own tables, routines, and Google Drive, Gmail, and Calendar data. Create any table, set goals, and link tables with formulas you approve with one "yes", with no subject hardcoded in code.

---

## 🧭 Architecture

```mermaid
flowchart LR
  subgraph Clients["📱 Clients"]
    Web["Web UI"]
    Bot["Telegram Bot"]
    MiniApp["Telegram Mini App"]
    Shortcuts["iOS Shortcuts"]
  end

  Core["⚙️ Vantage Core<br/>(apps/health-web)"]

  subgraph Data["🗄️ Data & Integrations"]
    PG[("PostgreSQL 16<br/>tables · rows · goals")]
    OAuth["Per-User Google OAuth<br/>Drive · Gmail · Calendar"]
  end

  Web --> Core
  Bot --> Core
  MiniApp --> Core
  Shortcuts --> Core
  Core --> PG
  Core --> OAuth
```

---

## ✨ Core Capabilities

| | Capability | What you get |
|:-:|---|---|
| 🧱 | **Generic Trackers & Goals** | Create any table, add fields, and set goals on any number or calculation. |
| 🔁 | **Rolling Routines** | Recurring schedules you set up in chat and store as data. |
| 🏠 | **Unified Today Home** | One daily screen across Web, Telegram, and the Mini App. |
| ⚡ | **1-Tap Quick-Repeat** | Log the usual entry again in a single tap. |
| 🔐 | **Encrypted PDF Vault & Document Index** | AES-256-GCM encrypted storage with a searchable document index. |
| ☁️ | **Google Drive, Gmail & Calendar** | Per-user OAuth, with automated daily backups. |
| 🔔 | **Proactive Daily Rhythm & Watchdog** | Timely nudges and checks that keep your data healthy. |

---

## 🚀 Quick Start (Local Dev + Postgres 16)

<details>
<summary><b>Expand: run Vantage locally</b></summary>

### Prerequisites
- **Node.js 22+** and **pnpm 11+** (`corepack enable` activates the pinned pnpm)
- **PostgreSQL 16**, local or Docker
- Optional: `poppler-utils` (`pdftotext`) for encrypted PDF imports

### 1. Start Postgres 16

```bash
docker run -d --name vantage-pg \
  -e POSTGRES_PASSWORD=change-me-locally \
  -e POSTGRES_DB=vantage \
  -p 5432:5432 postgres:16
```

### 2. Install, build, and test

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

### 3. Configure (optional)

```bash
cp .env.example .env
```

Fill only the sections you use. For a local database, set:

```bash
LIFE_OS_WEB_DATABASE=postgres://postgres:change-me-locally@localhost:5432/vantage
```

### 4. Run

```bash
pnpm web:demo   # demo mode, no database needed
pnpm web        # full app; needs LIFE_OS_WEB_DATABASE and LIFE_OS_WEB_ACCOUNTS (default port 4173)
```

Open `http://localhost:4173`.

</details>

---

## 🐳 Docker

<details>
<summary><b>Expand: build and run the container</b></summary>

```bash
docker build -t vantage .
docker run -p 8080:8080 \
  -e LIFE_OS_WEB_PORT=8080 \
  --env-file .env \
  vantage
```

The image is a multi-stage build on `node:22-bookworm-slim` and runs `pnpm web`, so it needs the same database and account config as the full app. Pass secrets with `--env-file` or your platform's secret store. Never bake them into the image.

For a single-VM deployment (HTTPS proxy, systemd, encrypted backups), see [`deploy/gcp/`](./deploy/gcp/). For the Alexa voice bridge, see [`deploy/alexa/SETUP.md`](./deploy/alexa/SETUP.md).

</details>

---

## 🔑 Google OAuth Setup

<details>
<summary><b>Expand: connect Google Drive, Gmail, and Calendar</b></summary>

Vantage uses **per-user** OAuth. Each person connects their own Google account, and tokens are stored encrypted.

1. In the [Google Cloud Console](https://console.cloud.google.com/), create an **OAuth client ID** (type: *Web application*).
2. Add this **authorised redirect URI**, using your own public origin:
   ```
   <LIFE_OS_PUBLIC_HOST>/api/v1/drive-vault/oauth/callback
   ```
   For local development, use `http://localhost:4173/api/v1/drive-vault/oauth/callback`.
3. Enable the **Drive**, **Gmail**, and **Calendar** APIs for the project.
4. Put the values in `.env`:
   ```bash
   GOOGLE_DRIVE_CLIENT_ID=your-client-id.apps.googleusercontent.com
   GOOGLE_DRIVE_CLIENT_SECRET=your-client-secret
   VANTAGE_TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
   LIFE_OS_PUBLIC_HOST=http://localhost:4173
   ```

> 🔒 **Token encryption:** `VANTAGE_TOKEN_ENCRYPTION_KEY` encrypts stored OAuth tokens with AES-256-GCM. Generate it once and keep it. Changing it makes stored tokens unreadable, so connected accounts would need to reconnect.

</details>

---

## 📲 iOS Companion App

<details>
<summary><b>Expand: set up the Sheet access file</b></summary>

The iOS app reads its endpoint and token from a local file that is **never committed** (it is in `.gitignore`).

```bash
cp ios/Vantage/Vantage/SheetAccess.example.swift \
   ios/Vantage/Vantage/SheetAccess.swift
```

Then open `SheetAccess.swift` and replace the placeholders:

```swift
enum SheetAccess {
    static let url = URL(string: "https://script.google.com/macros/s/YOUR_DEPLOYMENT/exec")!
    static let token = "YOUR_SHEET_TOKEN"
}
```

Open `ios/Vantage/Vantage.xcodeproj` in Xcode and run.

</details>

---

## 🤝 Contributing & Governance

Vantage keeps one rule: **code knows shapes, data knows subjects.** Before you change anything:

1. Read [`AGENTS.md`](./AGENTS.md), the entry point for every contributor and agent.
2. Read [`governance/data-driven-design.md`](./governance/data-driven-design.md), the full design and rules.
3. Keep [`tests/no-subject-in-generic-code.test.ts`](./tests/no-subject-in-generic-code.test.ts) passing. It fails when subject words leak into generic code.

---

<div align="center">

**Privacy first · Your data, your tables · Built with Node 22, TypeScript, and PostgreSQL 16**

</div>
