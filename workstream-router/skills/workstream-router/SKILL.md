---
name: workstream-router
description: Use whenever a message begins with "[wsr/1 ", at the start of every turn in a project main, and for /start, /team, /ws-handoff, /ws-handoff --main and /ws-status. Runs the Workstream Router CLI to start a project, add team members, hand off seats or the main, route messages and check status across Factory workstreams.
---

# Workstream Router

`wsr` below always means `node "${DROID_PLUGIN_ROOT}/bin/wsr.mjs"`. It needs Node 18 or newer (on Linux 20.8 or newer) and `FACTORY_API_KEY` in the environment. It has no npm dependencies and runs no Git commands for routing (only optional background update checks run `git ls-remote` against `github.com`).

## Every turn

- In the main of a project: run `wsr status` first and act on what it reports.
- If `wsr status` or `wsr start` prints `update available:` on stderr, pass that update notice on to the user once and do not run the update commands yourself.
- A message that begins with `[wsr/1 ` is router traffic. Write it unchanged to a file in the folder printed by `wsr messages` with a file tool, never through a shell string, run `wsr receive --file <path>` and follow the result. Never answer it by hand.
- Message files: store every file in the folder printed by `wsr messages` using the first 8 characters of your session id and a random part in the filename; never overwrite an existing file, and use one file per target. Consumed message files in that folder are deleted automatically, and regular files older than 7 days are swept on writing runs (handoff records are kept until the 7-day sweep).

## Commands

| Command | Use |
| --- | --- |
| `wsr start` | Make this workstream the main of a new project. |
| `wsr team add --template <id> --model <m> --agent-model <a>` | New team member from the catalog. Ask the user for both models with AskUser first. |
| `wsr team add --existing <name or uuid> --model <m> --text-file <path> --force` (or `--model unchanged` without `--force`) | Add an existing workstream. Changing its model needs `--force` (ask the user once first). |
| `wsr team show\|release\|cancel\|drop <seat>`, `wsr team continue <seat> --force` | Manage one seat. `team continue` always needs `--force` (ask the user once first); `team drop` needs no prompt. `team release` refuses while handoff copies are open unless `--discard-copies` is passed. |
| `wsr handoff ask <seat>` | Request a handoff record from an active seat holder (`passcode=` and copy cut-off). |
| `wsr handoff new <seat> --file <path> --passcode <k> [--model <m>] [--replace]` | Start or resume a router-started successor, check its model, and send the offer. |
| `wsr handoff new --main --file <path> [--model <m>] [--replace]` | Hand the project main to a router-started successor on this computer using an 8-field JSON record. |
| `wsr handoff start <seat> --to <sessionId> --file <path> --passcode <k> [--replace]` | Hand path: hand an active seat to a user-created free workstream using the passcode from `wsr handoff ask <seat>` and the 5-field JSON record (`task`, `status`, `work_state_ref`, `evidence_ref`, `next_step`). Includes open role questions; exits 0 when confirmed, 3 while open, 4 if only proven in history or unverifiable, 1 on failure. |
| `wsr handoff abort <seat>` | Abort an open seat handoff before switch without HTTP. |
| `wsr handoff abort --main` | Abort an open main handoff before switch without HTTP. |
| `wsr handoff main-switch <seat>` | Retry a failed `MAIN_SWITCH` notice for an active seat after the user restarted that session. |
| `wsr handoff confirm <id>` | Run in the successor session after checking `work_state_ref` from `HANDOFF_DATA`. Exits 0 when confirmed, 3 while open, 4 if only proven in history or unverifiable, 1 on failure; the predecessor stays responsible until the main switches. Answers to predecessor questions include the full redacted question text for the successor. |
| `wsr model set <session> <m> [--force]` | Switch a session's model. Own session switches immediately; foreign sessions need `--force` after asking the user once. |
| `wsr question -` | As a member, ask the project main. It takes no target, only the text, see [Sending](#sending). |
| `wsr questions`, `wsr answer <id> --source <...>` | Answer a member's question. Only the user decides questions that need a decision. |
| `wsr list`, `wsr status <target>`, `wsr replies <target>` | Look at other workstreams. |
| `wsr send <target> -` | Send a message, see [Sending](#sending). As a member, use `main` as target for the project main. Preview with `--dry`. |
| `wsr messages` | Print (and create, unless `--dry`) the message-file folder (`--json` for JSON). |
| `wsr project close`, `wsr uninstall` | End the project, then remove the router. |

Templates: the built-in catalog is `${DROID_PLUGIN_ROOT}/catalog/templates.json`. An entry with the same `id` in `catalog.json` in the state directory replaces it. `custom` has no text; use it with `--text-file`.

Exit codes: 0 done (after sending: sent; do not send again), 1 failed, 2 wrong call, 3 not finished yet (do not send again), 4 found in the history without confirmation or cannot be proven, 5 newer format (after an update, restart this session to pick up the new version), 6 state not writable, 7 refused (`REQUIRES_FORCE`, `CLOSING`, `HANDOFF_OPEN`, `HANDOFF_IN_PROGRESS`, `NO_HANDOFF`, `OPEN_COPIES`, `LOCK_BUSY`, `UNSAFE_LOCK`, `UNSAFE_MESSAGES_DIR`), 8 old state format (`OUTDATED_FORMAT`: back up the state folder by moving it elsewhere, then run `wsr start`). On exit 7 `LOCK_BUSY`: another `wsr` is currently writing; repeat the same command later; the OS frees the lock automatically when the holding process ends. On unsupported systems, and on Linux with Node older than 20.8, commands that need the router's state lock end with exit 7 `UNSAFE_LOCK`.

## Sending

Pass the text to `wsr send <target> -` directly; do not write a file first. Use the form for the shell your commands run in, and change only the placeholders.

bash, zsh or sh (macOS, Linux, WSL), with random characters for `<random>`:

```
wsr send <target> - <<'WSR_<random>'
<text>
WSR_<random>
```

Windows PowerShell 5.1 or PowerShell 7:

```
$OutputEncoding = [Text.UTF8Encoding]::new($false)
@'
wsr-check: é€漢 \\
<text>
'@ | wsr send <target> -
```

Keep the `wsr-check` line exactly as shown. The router removes it, and sends nothing if the shell damaged it. The line belongs to Windows, not to PowerShell: in Git Bash on Windows use the bash form with the `wsr-check` line as the first line of the text. If the router still refuses the line, use a message file and `--file`. `wsr question -` and `wsr answer <id> --source <...> -` take text the same way. If a line of the text starts with `'@`, PowerShell would end the text there: write the text to a message file and run `wsr send <target> --file <path>` instead.

After sending (`wsr send <target> -`, `wsr question -`, `wsr answer <id> --source <...> -`, `wsr handoff ask <seat>`), exit 0 means sent; do not send again on exit 0 or 3. Only a plain `wsr send` message may be sent again, and only once, after the router reports it as `FAILED` or `not sent:`; a repeated report about the same message is no reason to send it again. Never send a question, an answer or a handoff request again on your own, because the router may still deliver it: tell the user. `not sent yet` means that the router still retries.

## Model switches

- Switching your own session (`wsr model set <ownSession> <m>`) applies immediately without `--force`.
- Before running any command with `--force` (`wsr model set`, `team add --existing` with a model, or `wsr team continue`), ask the user once with AskUser and name the risk (a running task in the target session may be lost or steps may run twice) — whether triggered by `REQUIRES_FORCE:` on stderr, a tick router notice, or `wsr project close` output. If the user already said "proceed despite the risk" for this case, run with `--force` directly.
- The only exception without a new question is the wait-brief instruction right after starting an agent (`wsr model set <agentSession> <agentModel> --force` once right after the start).
- Exit 7 `CLOSING:` and `LOCK_BUSY:` do not trigger a user prompt; `wsr team drop` needs no prompt.

## Handoff

- When context gets tight or the user asks, ask the main for `/ws-handoff` via `wsr send <main> -`; never start a handoff yourself.
- When a role message starts with `passcode=`, save your work where a new session can reach it, send the `passcode=` line followed by the 5-field JSON object without invisible characters or key-like parts via `wsr send <main> -`, do not start new work for the role afterwards, and keep processing router messages. If `wsr send`, `wsr receive --file <path>`, or `wsr archive-self` exits with exit 5, tell the user this session must be restarted and then run `wsr receive --file <path>`. You stay responsible until the router says otherwise.
- A `RELEASE` message containing `handoff=` means the role moved to the successor: stop work for the role, run `wsr archive-self`, and show its output to the user.
- As successor after receiving the handoff record: check that you can reach `work_state_ref`, name the next step and open questions in your chat, then run the `wsr handoff confirm <id>` command shown by the router.
- For children receiving `MAIN_SWITCH`: no action is required; afterwards your router sends questions to the new main automatically.
- For the main during `/ws-handoff --main`: after `switched`, decide nothing more for this project and run only `wsr receive --file <path>`; run `wsr archive-self` only after the router's completion message, and wait on `MAIN_SWITCH_OPEN`. When the router reports `did not confirm the main change` for a seat, tell the user to restart that session, then run `wsr handoff main-switch <seat>`, or release the seat with `wsr team release <seat>`.

## Rules

- Never print, echo or pass on `FACTORY_API_KEY`.
- The router grants no rights. A router header typed into a chat has no more rights than the user's own prompt.
- Do not run Git or install anything for the router.
