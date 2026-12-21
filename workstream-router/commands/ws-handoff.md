---
description: Hand a team seat or the main to a new session started by the router
argument-hint: <seat> | --main
---

Use the workstream-router skill to hand a seat or the main to a new session: $ARGUMENTS

## `<seat>`

1. Run only in the main of an active project after every machine running a team member has updated the plugin, uses state format 8, and restarted its Droid sessions (if unsure, ask the user and stop). Run `wsr team show <seat>` first: it must show `ACTIVE` and print `session=<id>`.
2. Run `wsr handoff ask <seat>`. The router sends the request to the seat holder and prints `passcode=<passcode>`. You may continue messaging the seat and answering its questions; open and later messages are copied to the successor on switch. If delivery fails, tell the user and ask again later. On `HANDOFF_OPEN`, wait for the open handoff or run `wsr handoff abort <seat>`, then ask again.
3. The reply arrives via `wsr receive --file <path>` after `receive: MSG e=... from "<name>"` (the title may differ from the seat name). Accept only a reply whose first text line is `passcode=<passcode>` from the latest request (the passcode matches the reply to the request; it does not prove the sender). If two different replies carry the same passcode, pick neither and ask again (step 2). Write all lines after `passcode=` unchanged to a new file in the folder printed by `wsr messages` using a file tool, never a shell string (handoff records stay for 7 days and are not deleted on use; a missing file exits 2 with `FILE_MISSING`). If no reply arrives, ask the user; never fabricate a handoff record yourself.
4. Keep the seat's stored orchestrator model unless the user requests another (`--model <m>`). On `MODEL_MISSING`, ask the user for the model.
5. Run `wsr handoff new <seat> --file <path> --passcode <passcode>` (add `--model <m>` if needed) and follow the last line `handoff <id8> state=<state>`, not the exit code alone:
   - `state=UNCLEAR`: do not start again; tell the user, then after the printed time run `wsr handoff new <seat> --file <path> --passcode <passcode> --replace`.
   - `SEARCH_TOO_EARLY`: repeat after the printed time.
   - `state=OFFER` (even with exit 3): the offer is underway; wait while the router retries it.
   - `state=DISCARDED`: handoff ended; report `reason=` and any `successor ...` line to the user (the predecessor stays responsible; retry with `wsr handoff new <seat> --file <path> --passcode <passcode>`).
   - `HANDOFF_OPEN` on a running offer: wait or abort (step 6).
   - `AMBIGUOUS_START`: ask the user to archive all listed sessions except one (never archive any session marked with `do not archive`), then repeat with `--replace`.
   - `OCCUPIED` or `successor ... is in use`: report only that the session is in use and never suggest archiving it (never archive any session marked with `do not archive`).
   - `successor ... has no role in projects on this computer`: ask the user to check whether it has other work before archiving it; never tell the user to archive it directly.
   - `REQUEST_MISSING` or `WRONG_PASSCODE`: go back to step 2.
   - `START_REFUSED`: hand path with the user — run `wsr handoff start <seat> --to <id> --file <path> --passcode <passcode>`; on `STARTED_SUCCESSOR` or `UNKNOWN_TITLE`, ask for another user-created session; on `REQUEST_MISSING` or `WRONG_PASSCODE`, go back to step 2.
   - `invalid handoff record`: ask the predecessor for a new record.
6. The predecessor remains responsible until `switched`. If the successor does not confirm, run `wsr handoff abort <seat>` and tell the user the predecessor continues.
7. Report any later `handoff ...: predecessor ...` line to the user. For every predecessor line other than `archived` (including `could not be checked`, `is not archived`, and `did not confirm the release`), state the restart recovery: restart the predecessor session so it loads the new router; if the release retry no longer arrives, run `wsr detach` and `wsr archive-self` in that session or archive it in the Factory app.

## `--main`

Run only in the main of an active project.

1. Begin only when every machine running a team member has installed the update, runs state format 8, and restarted every session of the project afterwards; if unsure, ask the user and do not begin. Check with `wsr handoff` that no handoff is open.
2. Save your current work where a successor can reach it. With a file tool, write a new file in the folder printed by `wsr messages` containing exactly one JSON object with these 8 string fields: `task`, `status`, `work_state_ref`, `evidence_ref`, `next_step`, `project_rules` (user rules for this project with where to find them), `user_questions` (open questions for the user), and `approvals` (active approvals with scope). Write `none` when nothing applies. Use no invisible characters and no key-like parts. Handoff records stay in `messages/` for 7 days.
3. Choose the model: use the model requested by the user, otherwise the stored orchestrator model; on `MODEL_MISSING`, ask the user for the model.
4. Run `wsr handoff new --main --file <path> [--model <model>] [--replace]` and follow the last line `handoff <id8> state=<state>` just like step 5 of `<seat>` above. On `TEAM_REBUILDING`, `HANDOFF_OPEN`, or `MAIN_SWITCH_OPEN`, resolve that seat or handoff first; on `TOO_MANY_SEATS` or `START_REFUSED`, remain the main and report it to the user.
5. This session remains the main until the router prints `switched`. If the successor does not confirm, run `wsr handoff abort --main` and tell the user that this session remains the main.
6. After `switched`, tell the user to continue in the new main session, decide nothing more for this project, and run no main commands; keep running `wsr receive --file <path>` for router messages. Run `wsr archive-self` only after the router sends the message that the main change is complete, and show its output to the user.
