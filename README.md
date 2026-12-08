<div align="center">

# ◈ Vantage

**A generic, data-driven personal intelligence & visualisation platform.**  
*Create any table, set goals, link cross-table formulas, import statements, log by voice, and compose live dashboards from 370+ reusable Lego blocks — with zero hardcoded domain logic.*

[![Live Demo](https://img.shields.io/badge/Live_App-myvantage.duckdns.org-5b4fd6?style=for-the-badge&logo=googlechrome&logoColor=white)](https://myvantage.duckdns.org)
[![Node.js](https://img.shields.io/badge/Node.js-22+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org)

<br />

<img src="./docs/assets/vantage-hero.jpg" alt="Vantage — Generic Lego Dashboard & Conversational Workspace" width="100%" />

</div>

---

## Core Philosophy

> **Code knows shapes. Data knows subjects.**

Most tracking apps hardcode one vertical (a calorie app, a finance app, a habit app). **Vantage** separates *structure* from *subject*:
- Every table schema, field type, choice list, goal, cross-table calculation, fill rule, and dashboard layout is **stored data** approved by the user with a single confirmation.
- The runtime only understands generic shapes (`number`, `money`, `percent`, `count`, `duration`, `date`, `time`, `choice`, `text`, `boolean`) and composes live pages from a catalog of **370+ generic UI Lego blocks**.

---

## Key Capabilities

| Pillar | What It Does |
| :--- | :--- |
| **Modular Lego Dashboards** | Compose multi-table dashboards (`ui.kpi@1`, `ui.ranked-bars@1`, `ui.donut@1`, `ui.line-chart@1`, `ui.table@1`, `ui.region-map@1`, `ui.focus-now@1`, and 370+ more) with top-right `⋯` card controls for inline editing, formulas, hiding, and removal. |
| **Conversational AI + 1-Yes Approval** | Log entries, design new tables, revise columns, or build cross-table calculations in natural language. Deterministic row guards prevent duplicates, unit drift, and unstated guesses. |
| **Voice-First Everywhere** | Speak naturally via **Web Mic** (with mobile *Shake-to-Talk* & Mac `Option+V`), **Apple Siri Shortcuts** (`/api/v1/siri/voice` with Cloud Chirp 3 HD TTS), and **Amazon Alexa** multi-speaker household voice bridge. |
| **Generic CSV / PDF Import + Encrypted Vault** | Preview-before-commit importer for bank/portfolio CSVs and password-protected PDFs (`pdftotext`), backed by an **AES-256-GCM** encrypted PDF unlock vault and deterministic `retryKey` deduplication. |
| **Daily AI Audit & 7-Day Recovery** | Automated nightly two-stage audit (zero-token deterministic checks + single-shot Pro model review) surfaces data anomalies in a dedicated review panel without interrupting chat. Soft-deleted tables stay recoverable for 7 days. |
| **Privacy-First & Zero-Training** | Self-hostable on a single VM + PostgreSQL 16. Vertex AI zero-training transport with strict subprocess env sandboxing (`modelChildEnvAllowlist`) so database credentials and keys never reach model subprocesses. |

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Clients & Voice Surfaces"]
    Web["Web & Mobile PWA"]
    Siri["Apple Siri Shortcuts"]
    Alexa["Amazon Alexa Skill"]
  end

  subgraph Core["Vantage Runtime (Node 22 + TypeScript)"]
    API["HTTP & Auth Gateway"]
    Conv["Conversation Runtime & Row Guards"]
    Import["Generic CSV / PDF Importer + AES-256-GCM Vault"]
    Audit["Nightly AI Audit Engine"]
    Lego["370+ Generic UI Lego Renderer"]
  end

  subgraph Data["Per-Workspace Storage & AI"]
    PG[("PostgreSQL 16\n(Contracts, Rows, Layouts, Goals)")]
    AI["Sandboxed Model Subprocess\n(Vertex AI Zero-Training)"]
  end

  Web --> API
  Siri --> API
  Alexa --> API
  API --> Conv
  API --> Import
  API --> Lego
  Conv --> PG
  Import --> PG
  Audit --> PG
  Lego --> PG
  Conv --> AI
  Audit --> AI
```

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js 22+** and **pnpm 11+**
- **PostgreSQL 16** (local or Docker)
- Optional: `poppler-utils` (`pdftotext`) for encrypted PDF statement imports

### Run Locally

```bash
# 1. Install dependencies
pnpm install --frozen-lockfile

# 2. Build TypeScript packages
pnpm build

# 3. Run unit & architecture guard tests
pnpm test

# 4. Start the web app in demo mode
pnpm web:demo
```

### Deploy with Docker

```bash
docker build -t vantage .
docker run -p 8080:8080 -e LIFE_OS_WEB_PORT=8080 vantage
```

See [`deploy/gcp/`](./deploy/gcp/) for single-VM GCP deployment (Caddy HTTPS + systemd + automated encrypted backups) and [`deploy/alexa/SETUP.md`](./deploy/alexa/SETUP.md) for the Alexa voice bridge.

---

## Live Deployment

- **Live Web App:** [https://myvantage.duckdns.org](https://myvantage.duckdns.org) *(invite-only / Google & Auth0 sign-in)*

---

## Governance & Engineering Rules

All contributions must preserve Vantage's data-driven boundary:
1. Read [`AGENTS.md`](./AGENTS.md) and [`governance/data-driven-design.md`](./governance/data-driven-design.md).
2. No domain/subject words or hardcoded table formulas in generic runtime code — enforced automatically by [`tests/no-subject-in-generic-code.test.ts`](./tests/no-subject-in-generic-code.test.ts).
