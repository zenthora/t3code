# Unofficial Fork — Antigravity Orchestrator Options

> [!IMPORTANT]
> **Unofficial Fork Notice:** This repository is an **unofficial personal fork based on the MIT-licensed T3 Code source code**. It is **not** affiliated with, endorsed by, sponsored by, or maintained by T3 Tools, Inc.
>
> For the official project, releases, and mobile/desktop apps, visit [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) and [t3.codes](https://t3.codes).

## What This Fork Adds

Google Antigravity's `agy acp` server currently exposes only `model` and `mode` for Orchestrator models (`Orchestrator (Neon)`, `Orchestrator (Carbon)`, `Orchestrator (Argon)`), leaving Planner/Executor selection stuck on defaults (see upstream discussion [`pingdotgg/t3code#49869`](https://github.com/pingdotgg/t3code/discussions/49869)).

On the default branch (`feat/antigravity-orchestrator-options`), this server-only fork adds:

1. **Dynamic Orchestrator Option Pickers (`AntigravityProvider` + `AntigravityOrchestrator`)**
   - Publishes four `select` `optionDescriptors` on `gemini-pro-orchestrator*` models:
     - **Planner**
     - **Planner Effort**
     - **Executor**
     - **Executor Effort**
   - Because the official web, desktop, and mobile clients render `model.capabilities.optionDescriptors` dynamically, the four pickers appear automatically with **zero client or APK changes**.
2. **Hybrid ACP / Stream-JSON Print Runtime (`AntigravityPrintRuntime` + `AntigravityAdapter`)**
   - Standard Antigravity models and Orchestrator sessions with all four options left on **Default** continue running on native `agy acp` with full capabilities.
   - Selecting any custom Planner/Executor model or effort routes that session through `agy --input-format stream-json --output-format stream-json --settings '{"orchestrator":...}'`, persisting `t3SessionId -> agyConversationId` across turns via `--resume` and syncing OAuth tokens with the Antigravity ACP profile.
3. **Automated Upstream Sync (`.github/workflows/sync-upstream.yml`)**
   - Keeps `main` as a pure mirror of `pingdotgg/t3code:main` and merges upstream updates into `feat/antigravity-orchestrator-options` every 6 hours, pushing only after Antigravity Vitest suites, `effect-tsgo tsrs --noEmit`, and `oxlint` pass.

## Prerequisites

- **Antigravity CLI (`agy`)** `>= 1.6.0` (tested on `1.6.1`, including Gemini Helium as executor)
- **Node.js** `>= 22.16` (upstream targets `26.14.0`; `apps/server` supports `^22.16 || ^23.11 || >=24.10`)
- **pnpm** `12.26.0`

## Self-Hosting Instructions

```bash
# 1. Clone the fork (default branch is feat/antigravity-orchestrator-options)
git clone https://github.com/zenthora/t3code.git
cd t3code

# 2. Copy public build-time env defaults (needed for relay/connect compatibility)
cp .env.example .env

# 3. Install dependencies and build web + server bundles
pnpm install --config.engine-strict=false
pnpm --filter @t3tools/web build
node apps/server/scripts/cli.ts build

# 4. Run the server
# Back up ~/.t3/userdata/statev2.sqlite* first if upgrading an existing data directory!
T3CODE_HOME="$HOME/.t3" \
T3CODE_PORT=3773 \
T3CODE_LAN=true \
node apps/server/dist/bin.mjs serve
```

> **Tip:** Optional environment variables such as `T3CODE_TAILSCALE_SERVE=true` and `T3CODE_TAILSCALE_SERVE_PORT=8443` (or `~/.t3/service.env` via systemd `EnvironmentFile=-%h/.t3/service.env`) work the same as upstream.

### First-Time Activation in the App

1. Connect your existing web, desktop, or official mobile client to your self-hosted server.
2. Open **Settings → Providers → Antigravity** and tap **Refresh models** once to populate the new `optionDescriptors` in `~/.t3/caches/antigravity.json`.
3. In a thread, pick `Orchestrator (Neon)` or `Orchestrator (Carbon)` and configure **Planner**, **Planner Effort**, **Executor**, and **Executor Effort** in thread settings.

## Known Trade-offs (Stream-JSON Print Mode)

When custom Orchestrator options are selected, turns run via `agy` stream-JSON print mode rather than `agy acp`, which has the following limitations:

- No interactive tool approval prompts, `ask_question`, or elicitation forms (use `Auto`, `Accept edits`, `Plan`, or `Full access` runtime modes)
- No image, audio, or embedded-context attachments
- No mid-turn steering
- No MCP-over-ACP / T3 Code eager MCP tools
- No `session/fork` or conversation rollback
- Spawns a fresh `agy --resume` process per turn instead of holding a persistent ACP process

All non-Orchestrator models — and Orchestrator with all four options set to **Default** — stay on native `agy acp` and keep every ACP feature intact.
