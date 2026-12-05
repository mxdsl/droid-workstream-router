---
description: Route an incoming signal or request to the right Factory workstream
---

Use the `workstream-router` skill and `${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs` to route this signal:

Signal: $ARGUMENTS

Workflow:
1. If `$ARGUMENTS` is empty, ask the user what signal or task they want to route.
2. Run `node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" list --json` to inspect active workstreams.
3. Match the signal to the single best target workstream (or explain if no existing workstream fits, or if multiple workstreams are equally plausible and need clarification).
4. Draft a concise, self-contained delegation message (goal, context, constraints, expected output) and preview it first with:
   `node "${DROID_PLUGIN_ROOT}/bin/ws-msg.mjs" send <target-session-id> --from "<current-workstream>" --kind DELEGATE --dry -`
5. If the target is unambiguous and the user asked to route/send it, send the message without `--dry` and report the target workstream, session ID, and delivery endpoint. If ambiguous, present the candidate workstreams and ask the user to pick one before sending.
