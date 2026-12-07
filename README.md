# WhatsApp AI Assistant, Exact Calculator & Away Auto-Responder

A lightweight, self-hosted WhatsApp automation engine and private mobile-first web control center (PWA) designed to run **24/7 for $0/month** on **~110 MB of RAM**.

Built with **Node.js 22**, **Baileys v7** (native WhatsApp multi-device WebSocket), **Groq** OpenAI-compatible LLMs (`openai/gpt-oss-120b`), **Express 5**, and a zero-dependency frontend.

---

## Architecture

```mermaid
flowchart LR
    WA["WhatsApp Multi-Device<br/>(Baileys v7 WebSocket)"] <--> Router["Message Router & Timers<br/>(index.js)"]
    PWA["Private Web Chat PWA<br/>(public/ + HMAC Cookie Auth)"] <--> WebAPI["Express 5 API<br/>(webServer.js)"]

    Router --> Calc["Exact Math Parser<br/>(calculator.js · 0 tokens)"]
    Router --> AI["AI Orchestrator<br/>(assistant.js)"]
    WebAPI --> Calc
    WebAPI --> AI

    AI --> Groq["Groq OpenAI-Compatible API<br/>(gpt-oss-120b + Smart 429 Retry)"]
    AI --> Store["Bounded JSON Store<br/>(memoryStore.js · /data volume)"]
    Router --> Store
    WebAPI --> Store
```

---

## Key Engineering Highlights

### 1. ~80% Memory Reduction (~600 MB → ~110 MB RAM)
- Migrated transport from headless Chromium (`whatsapp-web.js` / Puppeteer) to **Baileys v7** direct WebSockets.
- Disabled full chat history dumps (`syncFullHistory: false`) and link-preview generation, bounded V8 heap via `NODE_OPTIONS="--max-old-space-size=192"` with `512 MB` swap, and enforced hard caps on every rolling store (`40` recent messages/chat, `25` owner style samples/chat, `100` memories, `50` away logs, `500` ledger entries).
- Fits cleanly inside a single **256 MB** microVM + **1 GB** encrypted volume on Fly.io (~$2.34/mo usage — covered by the $5/mo Free allowance).

### 2. Deterministic Exact Math Engine (No `eval()`, 0 LLM Tokens)
- Implemented a custom **tokenizer and recursive-descent expression parser** in `calculator.js` supporting operator precedence, parentheses, Unicode operators (`×`, `÷`, `−`), natural percentages (`1000 + 15%`, `15% of 2000`), multi-line sums, step-by-step verification, and stateful chaining (`/calc + 100`).
- Runs locally in `<1 ms` at **0 AI tokens** for `/calc`, and is exposed as strict function-calling tools (`calculate` & `ledger`) so the LLM never hallucinates arithmetic or group accounting balances.

### 3. Privacy-Sandboxed Away Auto-Reply & Style Profiling
- **Strict opt-in:** Starts with zero allowed contacts and only activates for explicitly named chats (resolving both WhatsApp `@lid` and `@s.whatsapp.net` JID aliases).
- **Zero-tool firewall:** Away replies run with **no tools** and **zero access** to personal memories, ledgers, or other chats — reading only the target chat's conversation and owner style samples.
- **Drift-free voice learning:** Persists genuine human messages per chat in `owner_styles.json` (filtering out AI replies tagged `isBot: true` and slash commands so bot output never pollutes human tone).
- **Token & loop protection:** Local 0-token filter skips pure emojis/acknowledgments; debounced wait timer batches rapid messages into 1 API call and cancels immediately if the human owner replies; consecutive-reply caps prevent bot-to-bot loops; `[URGENT]` detection flags critical messages to the owner log.

### 4. Resilient Free-Tier LLM Orchestration
- Works with any OpenAI-compatible endpoint (`AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`), defaulting to Groq `openai/gpt-oss-120b` with `reasoning_effort: "low"` to keep thinking tokens tight and prevent empty truncations.
- **Smart HTTP 429 retry:** Parses short per-minute TPM cooldowns (`≤15s`), waits, and retries the primary `120B` model before degrading to smaller fallback models (`qwen/qwen3.8-27b`, `openai/gpt-oss-20b`).
- Supports native WhatsApp emoji reactions (`react_message`, optional Away reaction rules, and optional silent ledger `✅` confirmations).

### 5. Zero-Dependency Private Web Chat & Control Center (PWA)
- Served from the same Express process (<2 MB RAM overhead, zero frontend build pipeline).
- Protected with `crypto.timingSafeEqual` passcode verification, HMAC-SHA256 signed `HttpOnly`/`Secure` 30-day cookies, per-IP brute-force rate limiting, and encrypted platform secrets.
- Provides a clean two-sided chat interface plus visual controls for Away Mode, allowed contacts, live Away reply logs, group ledgers, and saved memories.

---

## Commands & Access Control

| Command | Who Can Use It | Description |
| :--- | :--- | :--- |
| `/calc <expr>` | Everyone | Instant local exact calculator (0 AI tokens, no private data access) |
| `/ai <prompt>` | Owner only (`fromMe`) | Invoke your AI assistant from any WhatsApp chat |
| `/bot` / `/bot on` / `/bot off` | Owner only (`fromMe`) | Status overview or toggle always-on Boss Chat mode |

All personal controls (Away Mode, group ledgers, memories, reactions) can be managed in plain English from the **Private Web Chat** or your owner-locked **Boss Chat**.

---

## Project Structure

```text
├── index.js               # Baileys v7 WhatsApp client, message router, timers, reactions
├── assistant.js           # Groq OpenAI-compatible AI orchestrator, tools & Away sandbox
├── calculator.js          # Safe recursive-descent math parser (no eval)
├── memoryStore.js         # Bounded atomic JSON persistence (memories, ledgers, styles, away)
├── webServer.js           # Authenticated Express 5 API + HMAC session auth
├── public/                # Mobile-first zero-dependency PWA (index.html, app.js, styles.css)
├── Dockerfile             # Minimal node:22-slim production image
├── fly.toml.example       # Single 256 MB Fly.io microVM + 1 GB volume template
└── .env.example           # Environment variable template
```

---

## Quick Start

### Local Development
```bash
git clone https://github.com/ibnmoosa121/whatsappBot.git
cd whatsappBot
npm install
cp .env.example .env
# Edit .env with your GROQ_API_KEY and WEB_PASSWORD
npm start
```
Open `http://localhost:3000`, unlock with your `WEB_PASSWORD`, and scan the WhatsApp QR code in **Controls** (or terminal logs).

### Deploy 24/7 on Fly.io (1× 256 MB Machine + 1 GB Encrypted Volume)
```bash
cp fly.toml.example fly.toml
# Edit `app` in fly.toml to a globally unique app name

fly apps create <your-app-name>
fly ips allocate-v4 --shared -a <your-app-name>
fly ips allocate-v6 -a <your-app-name>
fly volumes create whatsbot_data --region fra --size 1 -a <your-app-name>
fly secrets set --stage GROQ_API_KEY=<your-key> WEB_PASSWORD=<strong-passcode> -a <your-app-name>
fly deploy --ha=false --remote-only
```

---

## License

ISC
