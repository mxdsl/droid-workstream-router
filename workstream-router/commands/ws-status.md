---
description: Show an overview of reachable Factory workstreams and optionally inspect one in detail
---

Use the `workstream-router` skill and `${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs` to check workstream status.

Filter or target: $ARGUMENTS

Workflow:
1. If `$ARGUMENTS` looks like a specific workstream UUID or exact workstream name, run:
   `node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" status "$ARGUMENTS" --json`
   and summarize its status, `waitingOn` state, last updated timestamp, and latest assistant message (or note if the messages endpoint is unavailable).
2. Otherwise, run:
   `node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" list --json` (adding `--search "$ARGUMENTS"` when `$ARGUMENTS` is non-empty)
   and present a clean table with Title, Session ID, Status, Waiting On, and Updated At.
