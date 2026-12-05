# droid-workstream-router

A standalone, zero-dependency **Factory Droid Plugin** (`workstream-router`) that lets normal Factory workstreams discover each other, inspect status and recent replies, send targeted messages, and broadcast safely via Factory's Public REST API.

## What It Includes

- **`bin/ws-msg.mjs`** — Zero-dependency Node.js CLI (`Node >= 18`, built-in `fetch`, optional `droid space` CLI fallback).
- **`skills/workstream-router/SKILL.md`** — Model-invoked skill with sender-header conventions, anti-loop rules, and safety guardrails.
- **`commands/route.md`** (`/route`) — Slash command to classify and delegate an incoming signal to the right workstream.
- **`commands/ws-status.md`** (`/ws-status`) — Slash command to list workstreams or inspect one workstream's state and latest reply.
- **`templates/router-workstream-prompt.md`** — Copy-pasteable opening prompt for a dedicated Signal / Router workstream.

## Prerequisites

1. **Node.js >= 18** (uses built-in `fetch` and `node:test`; zero npm dependencies).
2. **`FACTORY_API_KEY`** — create a key at [app.factory.ai/settings/api-keys](https://app.factory.ai/settings/api-keys) and expose it in your environment (or in a `.env` file referenced by `WS_ROUTER_ENV_FILE`):

   **macOS / Linux:**
   ```bash
   export FACTORY_API_KEY="fk-..."
   # or load from a .env file:
   export WS_ROUTER_ENV_FILE="$HOME/.factory/.env"
   ```

   **Windows (PowerShell):**
   ```powershell
   $env:FACTORY_API_KEY="fk-..."
   # or load from a .env file:
   $env:WS_ROUTER_ENV_FILE="$HOME\.factory\.env"
   ```

   The CLI never prints, logs, or commits your API key.

## Installation (2 Commands)

Install directly from GitHub:

```bash
droid plugin marketplace add mxdsl/droid-workstream-router
droid plugin install workstream-router@droid-workstream-router --scope user
```

*(Alternative: from a local clone, run `droid plugin marketplace add /path/to/droid-workstream-router` instead of the first command.)*

Verify installation:

```bash
droid plugin list --scope user
```

Expected output shows `workstream-router@droid-workstream-router` as `Enabled`.

### Quickstart

Open any Factory Droid session or workstream and run:

- `/ws-status` — list your reachable workstreams and their live states.
- `/route <signal>` — match a request to the right workstream, preview with `--dry`, and delegate it.

## CLI Usage

```bash
# List reachable workstreams
node workstream-router/bin/ws-msg.mjs list
node workstream-router/bin/ws-msg.mjs list --search "frontend" --limit 10 --json

# Check a workstream's status and latest assistant reply (by UUID or unambiguous title)
node workstream-router/bin/ws-msg.mjs status "Billing Refactor"
node workstream-router/bin/ws-msg.mjs status <session-uuid> --json

# Read recent messages from a workstream
node workstream-router/bin/ws-msg.mjs replies <session-uuid> --limit 10

# Preview a send without making any write HTTP call
node workstream-router/bin/ws-msg.mjs send "Billing Refactor" \
  --from "Signal Router" \
  --from-id "<sender-session-uuid>" \
  --kind DELEGATE \
  --dry \
  "Please investigate invoice retry timeouts."

# Send a multiline message via stdin (-) or --file
node workstream-router/bin/ws-msg.mjs send <session-uuid> --kind QUESTION - <<'EOF'
Quick check:
- Is migration 042 safe to run before the API deploy?
EOF

node workstream-router/bin/ws-msg.mjs send <session-uuid> --file ./brief.md --kind DELEGATE

# Broadcast safely (requires --match <pattern> or --all; always preview with --dry first)
node workstream-router/bin/ws-msg.mjs broadcast --match "release" --kind FYI --dry "Freeze starts at 17:00 UTC."
```

## Slash Commands

Once installed in Droid:

- `/route <signal>` — Discovers active workstreams, matches the signal to the right owner, previews with `--dry`, and delegates.
- `/ws-status [filter-or-target]` — Lists reachable workstreams or inspects a specific workstream's status and latest reply.

## Setting Up a Signal / Router Workstream

Open a new Factory workstream and paste the prompt from [`workstream-router/templates/router-workstream-prompt.md`](./workstream-router/templates/router-workstream-prompt.md). It instructs the workstream to use `workstream-router` for discovery, delegation, status checks, anti-loop hygiene (`FYI` never auto-replies), and safe dry-run broadcasts.

## API Endpoints & Fallback Behavior

| Action | Primary Endpoint | Fallback |
| --- | --- | --- |
| `list` | `GET /api/v0/sessions/workstreams/home` | `GET /api/v0/sessions/workstreams`, then `droid space list` + `droid space session list` (on HTTP 403/404 or `--source space`) |
| `send` / `broadcast` | `POST /api/v0/sessions/{sessionId}/messages` (non-blocking even when target is `running`) | `POST /api/v0/droid/execute` (`target: { kind: "session", sessionId }`) in `--endpoint auto` mode |
| `status` | `GET /api/v0/sessions/{sessionId}` + optional `GET /api/v0/sessions/{sessionId}/messages?role=assistant&limit=5` | Gracefully reports status even if `/messages` returns HTTP 403/404 |
| `replies` | `GET /api/v0/sessions/{sessionId}/messages?limit=<n>` | Prints `droid space session read` hint on HTTP 403/404 |

## Troubleshooting

- **`Missing FACTORY_API_KEY`**: Export `FACTORY_API_KEY` or pass `--env-file /path/to/.env` (or set `WS_ROUTER_ENV_FILE`).
- **HTTP 401**: Your `FACTORY_API_KEY` is invalid or expired. Generate a fresh key in Factory settings.
- **HTTP 403/404 on `/messages`**: Some organizations gate the REST messages endpoint. `status` continues to work and prints a `droid space session read <spaceId> <sessionId>` command for reading transcripts when a shared space is attached.
- **Ambiguous title match**: `ws-msg.mjs` intentionally refuses to guess when a title matches multiple workstreams. Pass the exact session UUID shown in the error output.

## Running Tests

```bash
node --test test/ws-msg.test.mjs
```
