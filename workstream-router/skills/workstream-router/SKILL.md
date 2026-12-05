---
name: workstream-router
description: Discover, inspect, message, and delegate work across normal Factory workstreams via Factory's Public REST API. Use when routing a signal to another workstream, checking another workstream's status or replies, sending a cross-workstream update, or broadcasting to matching workstreams.
---

# Workstream Router

Use the bundled zero-dependency CLI at `${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs` to discover normal Factory workstreams, inspect their status and recent replies, send targeted messages, and broadcast safely.

## Prerequisites

- `FACTORY_API_KEY` must be available in the environment (or via `WS_ROUTER_ENV_FILE=/path/to/.env`).
- Never print, echo, log, or include `FACTORY_API_KEY` in any message or output.

## Core Commands

### 1. Discover workstreams

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" list --json
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" list --search "billing"
```

Use `--source space` to force discovery via `droid space list` + `droid space session list` if the REST workstreams list endpoint is restricted.

### 2. Check status and recent replies

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" status <session-uuid-or-title>
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" replies <session-uuid-or-title> --limit 10
```

If the REST messages endpoint returns HTTP 403/404 for an org, the CLI prints a `droid space session read <spaceId> <sessionId>` hint instead of crashing `status`.

### 3. Send a targeted message (delegation, question, reply, or FYI)

Always include sender metadata (`--from`, `--from-id`, `--kind`) so the receiving workstream knows who sent the message and how to reply:

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" send <target> \
  --from "<this-workstream-title>" \
  --from-id "<this-session-uuid>" \
  --kind DELEGATE \
  "Investigate the checkout timeout on PR #412 and report root cause + fix status."
```

For multiline messages, special characters, or non-ASCII text, pass `--file <path>` or pipe via stdin (`-`):

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" send <target> \
  --from "<this-workstream-title>" \
  --from-id "<this-session-uuid>" \
  --kind DELEGATE \
  - <<'MSG'
Context: ...
Requested outcome: ...
Constraints: ...
MSG
```

Preview any send without touching the network write path using `--dry`:

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" send <target> --dry "Preview message"
```

### 4. Broadcast to multiple workstreams

Always run `--dry` first to verify the exact target list before sending a live broadcast (`--match` accepts a case-insensitive regex or substring):

```bash
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" broadcast --match "release" --kind FYI --dry "Code freeze starts at 17:00 UTC."
node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" broadcast --match "release" --from "Release Desk" --kind FYI "Code freeze starts at 17:00 UTC."
```

## Message Kinds & Anti-Loop Rules

| Kind | Meaning | Receiver behavior |
| --- | --- | --- |
| `DELEGATE` | Assigns a concrete task or investigation | Execute the work; reply with `--kind REPLY` only with the result, a blocker, or a clarifying question. |
| `QUESTION` | Asks for information or a decision | Answer concisely with `--kind REPLY`. |
| `REPLY` | Answers a prior `DELEGATE` or `QUESTION` | Absorb the answer; do not send a redundant acknowledgment unless new work is needed. |
| `FYI` | One-way status notice or broadcast | **Never auto-reply to `FYI` messages.** |

## Safety Rules

1. **Never guess on ambiguous titles:** If `<target>` matches multiple workstreams, `ws-msg.mjs` exits with a candidate list. Disambiguate using the exact session UUID from `list`.
2. **Always dry-run broadcasts first:** Never run `broadcast` live without first inspecting the matched targets with `--dry`.
3. **Never leak credentials:** Never print `FACTORY_API_KEY` or `.env` file contents.
4. **Stay scoped:** Delegate with clear context, acceptance criteria, and constraints; do not spam idle workstreams unnecessarily.
