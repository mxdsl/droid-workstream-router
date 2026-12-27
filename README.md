# Droid Workstream Router


**Let one Factory workstream lead a team of others.**

You talk to one workstream, the main. It gives tasks to other workstreams, its members, and answers their questions. The router is a Droid plugin that carries the messages between them, so you do not copy text from one session to another.

```mermaid
flowchart BT
    You(["You"])
    Main["Main workstream"]
    subgraph Team["Team members"]
        direction LR
        A["Frontend"]
        B["Tests"]
        C["Docs"]
        A ~~~ B ~~~ C
    end
    You -->|"goals and decisions"| Main
    Main -->|"questions and results"| You
    Main -->|"tasks and answers"| Team
    Team -->|"questions and results"| Main
```

The router records whether an assigned task, a question or an answer was accepted, and sends it again if that confirmation is missing.

## What you get

- **You know what arrived.** Assigned tasks, questions and answers without a confirmation are sent again, up to three attempts within an hour. If delivery cannot be proven, the router says so.
- **Fewer interruptions.** When both sessions share a state folder, the router usually records the first acceptance there, without an extra confirmation message (ACK). The technical reference names the exceptions.
- **A ready-made team.** Give a member your own task, pick an example from the catalog, or add a workstream you already have.
- **Questions in one place.** Members ask the main, and the main sees what is still open.
- **Fresh sessions without lost work.** Hand a member's role or the main to a new session, together with its open work and questions.
- **Nothing to host.** Plain Node.js, no npm packages, no server.

## Install

You need Node.js and a Factory API key ([requirements](#requirements)).

1. Add the marketplace and install the plugin:

   ```sh
   droid plugin marketplace add 'mxdsl/droid-workstream-router#release'
   droid plugin install workstream-router@droid-workstream-router@release --scope user
   ```

2. Set `FACTORY_API_KEY` (see [API key](#api-key)), then restart the Factory app.

The `release` branch holds the latest release; `main` is the development branch. To update an install:

```sh
droid plugin marketplace update droid-workstream-router@release
droid plugin update workstream-router@droid-workstream-router@release
```

If you installed from `main` (plugin `workstream-router@droid-workstream-router`), switch once, then restart the Factory app. The state directory stays. If you use the [auto-updater](#update-notices), turn marketplace auto-update off again in `/plugins` afterwards.

```sh
droid plugin uninstall workstream-router@droid-workstream-router --scope user
droid plugin marketplace remove droid-workstream-router
droid plugin marketplace add 'mxdsl/droid-workstream-router#release'
droid plugin install workstream-router@droid-workstream-router@release --scope user
```

## Your first project

Type these in the workstream that should lead:

1. `/start` makes it the main of a new project.
2. `/team custom Find and fix the flaky tests in this repository` adds a member with that task. Replace the text with your own. Droid asks which models to use, then the member starts working.
3. `/ws-status` shows open messages and your other workstreams.

`/team` without a name lists the [starter catalog](#starter-catalog). Its tasks are concrete examples, such as moving a billing service to Stripe v2, and a member starts on them right away. Read the text in [`templates.json`](workstream-router/catalog/templates.json) first, or tell Droid what to change.

## Commands

| Slash command | What it does |
| --- | --- |
| `/start` | Makes the current workstream the main of a new project. |
| `/team` | Adds a team member from the catalog or an existing workstream. |
| `/ws-handoff` | Hands an active team seat or the main (`--main`) to a new session started by the router. |
| `/ws-status` | Shows the project and other workstreams. |

## Requirements

- Windows, macOS or Linux.
- Node.js 18 or newer (on Linux, 20.8 or newer). No npm install, no dependencies.
- `FACTORY_API_KEY` in the environment (see [API key](#api-key)).
- No Git and no per-project configuration for routing. `/start` works in any directory.

## API key

Create a key at <https://app.factory.ai/settings/api-keys>, set it in the `FACTORY_API_KEY` environment variable, and do not paste it into a chat:

- **Windows:** open "Edit environment variables for your account" and add a user variable named `FACTORY_API_KEY` with your key as its value.
- **macOS (zsh):** add `export FACTORY_API_KEY='<your key>'` to `~/.zshenv`.
- **Linux:** add the same line to the file your login shell reads, for example `~/.profile`, and log in again.

Then quit the Factory app completely, open it again, and open new terminals. Every session that runs `wsr` needs the key: the main and every member, also when they share a computer. For verification commands and troubleshooting, see [API key details](#api-key-details).

## Technical reference

The starter catalog and API key details come first. Open a group below for everything else.

## Starter catalog

`workstream-router/catalog/templates.json` ships the starter task texts (`wsr team add --template <id>`), with example tasks for engineering, security, data and product. To change one, put an entry with the same `id` into `catalog.json` in the state directory:

```json
{ "formatVersion": 1, "templates": [{ "id": "migration", "title": "Migration", "text": "Your text" }] }
```

`custom` has no text: use `--template custom --text-file <path>`. `--text-file` replaces the text for one team member with any template.

## API key details

`wsr` reads the key only from the `FACTORY_API_KEY` environment variable of the process that runs it. Running processes keep their old environment, so quit the Factory app completely, open it again, and open new terminals after setting it. On macOS, a `droid exec` started with a clean environment (`env -i`) does not see variables from `~/.zshenv`, even with `SHELL=/bin/zsh`; pass the variable to such a run directly.

To check, run the line for your shell inside a Droid session. It prints only `set` or `missing`:

- PowerShell: `if ($env:FACTORY_API_KEY) { 'set' } else { 'missing' }`
- zsh: `[ -n "$FACTORY_API_KEY" ] && echo set || echo missing`

If it still prints `missing`, log out of your computer, log in again, and repeat the check.

Without `FACTORY_API_KEY`, `wsr list`, for example, prints `NO_KEY: FACTORY_API_KEY is not set` and exits 1. If `wsr receive` reports `NO_KEY`, it has sent no ACK; run the same `receive` again once the key is set.

<details>
<summary>Messages, delivery and updates (confirmations, sending, message files, hooks, update notices, upgrading)</summary>

## Delivery and confirmations

When a router accepts an assignment, a task, a question, an answer or a `wsr send` message from another Droid session, it confirms it. An assignment, its task, a question or an answer that stays unconfirmed is sent again, up to three attempts within an hour, and repeated copies are recognized. A plain `wsr send` message is sent again only when it certainly was not accepted. If delivery still cannot be proven, the router says so. Background sending and confirmation work runs whenever a session in Droid starts, gets a prompt or stops (see [Hooks](#hooks)).

When sender and recipient share a state folder, the recipient normally records that confirmation directly, without sending a confirmation message. Even with a shared state folder, an ACK message is still sent for handoff and main-change messages, for repeated copies, and whenever the sender's record cannot confirm the message (it does not match or cannot be updated, for example during an open main handoff, a closed project or a changed seat). Between separate state folders, the confirmation is an ACK message. A plain `wsr send` from outside a Droid session has no sender session, so its acceptance is not confirmed and no ACK is sent, not even for a repeated copy. The model check (`CHECK`) that the router sends to a session gets no ACK either; the router reads the session's answer instead.

## Sending messages

`wsr send <target> -` reads the message from standard input, so no message file is needed. In a member's session, `main` as target is the main of its project, whatever the titles are. Use a form in which the shell leaves the text alone.

bash, zsh or sh, with random characters for `<random>`:

```bash
wsr send <target> - <<'WSR_<random>'
<text>
WSR_<random>
```

Windows PowerShell 5.1 or PowerShell 7:

```powershell
$OutputEncoding = [Text.UTF8Encoding]::new($false)
@'
wsr-check: é€漢 \\
<text>
'@ | wsr send <target> -
```

Windows PowerShell 5.1 pipes text as ASCII by default, which turns all other characters into `?`. On Windows, `wsr send <target> -`, `wsr question -` and `wsr answer <id> --source <...> -` therefore require the `wsr-check` line, remove it from the text, and send nothing if it is missing or damaged. This also applies to Git Bash on Windows, where the line comes first in the bash form; if Git Bash was started in a way that changes backslashes, the text is refused and `--file` is the way out. WSL counts as Linux and needs no such line. `wsr send <target> --file <path>` still works, for example for text with a line that starts with `'@`. Text given directly as an argument is refused, because the shell can change it.

## Message files

`wsr messages` prints `~/.droid-workstream-router/messages` (creating the folder with mode `0700` unless `--dry` is passed; `--json` outputs `{"messagesDir":"<path>"}`).

- Name every file in that folder using the first 8 characters of your session id and a random part (for example `<sid8>-<rand>.txt`); never overwrite an existing file, and use one file per target.
- Files directly inside `messages/` are deleted automatically once the command has used them, provided the file still holds the exact bytes that the run read (if it changed or cannot be read, it stays). This depends on the command's own result; results of other messages reported in the same run do not count, even if they change the exit code. `wsr send --file`, `wsr question --file` and `wsr answer --file` delete the file when their own result is 0 or 3, `wsr team add --text-file` when it is 0, and `wsr receive --file` when the message was consumed.
- If the first send attempt made by `wsr answer` itself is rejected (`FAILED(AUTH)` or `FAILED(NO_ACCESS)`), the question reopens and the `--file` input is kept; tell the user before you answer again. A held answer (exit 3, sent later) stays locked even if that later send is rejected.
- Handoff record files (`wsr handoff new --file`, `wsr handoff start --file`) are never deleted on use; writing runs sweep regular files directly in `messages/` older than 2 days (once per run, never sweeping the run's own input file).
- Finished entries in `outbox/` are deleted 2 days after their last change in the same sweep; entries that are still open, have an unreported result, are still needed by a running handoff or an unsent seat notice, or cannot be read stay.
- An otherwise idle `wsr tick` runs this cleanup for `messages/` and `outbox/` too, taking the state lock only when something can be deleted.
- If `messages/` is a symlink, junction, non-directory, or resolves outside the state directory, `wsr messages` exits `7` (`UNSAFE_MESSAGES_DIR`) and deletion/sweep silently do nothing.

## Delivery fallback

`wsr send` first uses the messages endpoint. It falls back to `/droid/execute` in the same attempt, with the same event id, only on HTTP 400, 403, 404, 405 or 501. A timeout (30 s) or a network error has no fallback.

## Hooks

`workstream-router/.factory-plugin/plugin.json` registers `workstream-router/bin/hook.mjs` for `SessionStart`, `UserPromptSubmit` and `Stop`. On Windows, macOS and Linux, the hook starts a detached `wsr tick` and exits immediately with code 0 and no output; on other platforms it does nothing. `wsr uninstall` writes `uninstalled.json` in the state directory: a tick that read the mark before `wsr uninstall` makes no API call and changes nothing; a tick that started just before the uninstall but reads the mark after it may still do one pass, whose result is kept and reported by the next command.

## Update notices

When installed from a GitHub-backed Droid plugin marketplace, `wsr status` (without `<target>`) and `wsr start` (without `--json` or `--dry`) check at most once every 24 hours for a newer SemVer release tag (`v<major>.<minor>.<patch>`) on the configured ref or `HEAD`.

- The check runs in a detached background process via `git ls-remote` against `https://github.com/<owner>/<repo>.git` without `FACTORY_API_KEY` in its environment and never blocks or fails the foreground command.
- A private release repository needs valid `git` credentials on the host (check with `gh auth status`); otherwise the check stays silent.
- Per-marketplace state is stored in `~/.droid-workstream-router/update-check.<marketplace>.json`.
- When a newer version is available, `wsr` prints a single `update available:` notice on stderr (at most once every 24 hours, and suppressed when the post-update restart notice is already shown) with the manual update commands:
  ```sh
  droid plugin marketplace update <marketplace>
  droid plugin update workstream-router@<marketplace>
  ```
  Droid only refreshes marketplace plugins at session start outside its 6-hour freshness window, so restarting a session alone may not fetch a newly published update immediately; run the manual commands above and then restart active sessions to load the new version.
- To disable update checks and notices completely, set `WSR_UPDATE_CHECK=off` (also accepts `0`, `false`, or `no`).

An optional auto-updater is available at `workstream-router/updater/auto-update.mjs` (Windows and macOS, for installs from `#release`): install it with `node <installPath>/updater/auto-update.mjs install` (run `install` again after changing the Node version, for example when using `nvm` where there is no stable node path), and complete the one-time step in `/plugins` of turning marketplace auto-update off so Droid does not bypass the updater's format and manual-upgrade guards. By default it checks hourly and applies safe updates during the `03:00-05:00` local time window configured in `config.json` inside the `.droid-workstream-router-updater` folder in your home directory, recording each run in `log.jsonl` in that same folder (on Windows, Task Scheduler always shows `0` as the last result, so alerts appear only in `~/.droid-workstream-router-updater/log.jsonl`). Pause it with `node <home>/.droid-workstream-router-updater/auto-update.mjs disable`, resume it with `node <home>/.droid-workstream-router-updater/auto-update.mjs enable`, or remove the scheduled job and updater folder with `node <home>/.droid-workstream-router-updater/auto-update.mjs uninstall` (replacing `<home>` with your home directory, such as `$HOME` in PowerShell or `~` in bash/zsh), and restart active sessions after an applied update to load the new version.

## Upgrading from 1.0.0

1. `bin/ws-msg.mjs` and `bin/lib.mjs` are removed; the CLI is now `wsr`. `list`, `status`, and `replies` remain with updated options and the router header, and `send` reads the message from standard input or, via `wsr send <target> --file <path>`, from a file (see [Sending messages](#sending-messages)). Removed commands and options: `broadcast` (with `--match` and `--all`); inline text and `--from` on `send`. Run `wsr messages` to print the message-file directory (`~/.droid-workstream-router/messages`; see [Message files](#message-files)).
2. Slash commands are `/start`, `/team`, `/ws-handoff`, and `/ws-status`; `/route` has been removed.
3. Three hooks (`SessionStart`, `UserPromptSubmit`, `Stop`) run `node bin/hook.mjs` with a 5 s timeout; on Windows, macOS and Linux the hook starts a detached `wsr tick` and exits immediately, and on other platforms it does nothing.
4. `FACTORY_API_KEY` must be set in the environment; 2.x no longer reads `WS_ROUTER_ENV_FILE` or `--env-file`.
5. State is stored in `~/.droid-workstream-router` and created by the first command; 1.0.0 had no local state, so nothing needs to be migrated.
6. Droid fetches 2.x on the next session start (see [Update notices](#update-notices) for immediate manual update commands and the 6-hour freshness cache). After updating, restart every active session so it loads 2.x. To opt out, run `droid plugin uninstall`.
7. The starter catalog is bundled: `/team` offers the templates from `workstream-router/catalog/templates.json`; pass custom text with `--template custom --text-file <path>`.

</details>

<details>
<summary>Team and handoffs (other computers, role handoff, main handoff)</summary>

## Members on another computer

New members start on the main's computer. To include one from another computer, install the router there with the same API key, open a workstream on it and add it with `/team <workstream name>` and its task.

## Role handoff

Do not start a handoff until every machine with a team member has installed the update, uses state format `8`, and has restarted all sessions of the project. The router does not check this itself.

To hand an active child seat to a new session without losing open work or questions, use `/ws-handoff` in the project main. For both seat and main handoffs, the previous session stays responsible until the new one has confirmed and the router has switched the role:

1. Run `wsr handoff ask <seat>` in the main to send the request with a passcode and store the copy cut-off.
2. The predecessor saves its work where a new session can reach it and replies via `wsr send` with the `passcode=` line followed by the 5-field JSON record (`task`, `status`, `work_state_ref`, `evidence_ref`, `next_step`).
3. Run `wsr handoff new <seat> --file <path> --passcode <k> [--model <m>] [--replace]` to start or resume a successor session, check its model, and send the offer; for the manual hand path with a user-created session, run `wsr handoff start <seat> --to <sessionId> --file <path> --passcode <k> [--replace]`, and use `wsr handoff abort <seat>` to cancel before switch without HTTP.
4. After receiving `HANDOFF_DATA` and checking `work_state_ref`, the successor runs `wsr handoff confirm <id>` (UUID or 8-character prefix), causing the main to switch the seat, copy open and post-request `WORK`/`ANSWER` events (and append the full redacted question text to answers for predecessor questions), and send a `RELEASE` to the predecessor.
5. The predecessor runs `wsr archive-self`, and the tick on the project host verifies local `archivedAt` evidence and absence from the home list to report the outcome once to the main.

- **Restart recovery:** On any predecessor report other than `archived` (`is not archived`, `could not be checked`, or `did not confirm the release`), restart the predecessor session so it loads the updated router; if the release retry no longer arrives, run `wsr detach` and `wsr archive-self` in that session (or archive it manually in the Factory app).
- **Exit behavior & copies:** `wsr handoff ask` exits `0` once its request is accepted (`3` if not sent yet, unclear, or held; `1` on failure; a report about an older message can still raise the exit code). `wsr handoff start`, `wsr handoff new`, and `wsr handoff confirm` reflect delivery outcomes (`0` on `CONFIRMED`, `3` while open or unclear, `4` on `PROVEN_IN_HISTORY` or `UNVERIFIABLE`, `1` on failure), with `handoff new` always ending with `handoff <id8> state=<state>`. `wsr team release <seat>` refuses with exit `7` (`OPEN_COPIES`) while copies are open unless `--discard-copies` is passed.
- **Limits:**
  - Archive verification only covers predecessors on the project host — for a predecessor on another machine, the main reports `could not be checked` (limit 1).
  - A complete search can still miss a session created with server delay or after a crash, leaving two started sessions; only the offered session gets the role, the other stays blocked from `wsr handoff start` while its marker remains in the title, and `wsr handoff` lists the marker for 7 days even after an empty search — unless the first empty search runs more than 7 days after `createdAt` (limit 3).
  - If the main never answers after confirmation, a confirmed successor stays reserved until archived manually in the Factory app (limit 4).
  - `wsr handoff start` relies on `title` from the session GET response; renaming a router-started session to remove its `[wsr:<8 hex>/` marker means `wsr handoff start` only recognizes it if an entry already records it as `to` (otherwise it could receive a manual offer without a model check). Missing or unreadable titles are rejected with `UNKNOWN_TITLE` (limit 14).

## Main handoff

Do not start a handoff until every machine with a team member has installed the update, uses state format `8`, and has restarted all sessions of the project. The router does not check this itself.

To move the project main to a fresh session on the same computer, run `/ws-handoff --main` in the current main after writing an 8-field JSON handoff record (`task`, `status`, `work_state_ref`, `evidence_ref`, `next_step`, `project_rules`, `user_questions`, `approvals`, using `none` when nothing applies) and calling `wsr handoff new --main --file <path> [--model <m>] [--replace]`. While a main handoff is open, team membership changes and new child handoffs are refused, and you can cancel before the switch with `wsr handoff abort --main` without HTTP. Once the router-started successor confirms with `wsr handoff confirm <id>`, the main switches atomically in a single state write, notifies the successor with a takeover message, and sends `MAIN_SWITCH` to every active seat. The new main holds messages for unconfirmed seats until they confirm (while still allowing `wsr team release <seat>` in the previous main's name), and the previous main continues accepting late child questions and forwarding them to the new main. Once every active seat has confirmed or been released, the router sends the previous main a completion message so it can archive itself with `wsr archive-self`.

- **Limits:**
  1. **Same computer only:** Main handoff always starts the successor on the same computer as the project; cross-host main handoff is not supported.
  2. **Older child router:** A child running an older router does not follow `MAIN_SWITCH` (`NACK UNKNOWN_TYPE` or exit `5`); it keeps the previous main, the previous main still accepts and forwards its questions, messages from the new main wait, the new main is notified (`did not confirm the main change`), and the seat can be released in the previous main's name with `wsr team release <seat>`.
  3. **Manual archive before completion:** Archiving the previous main manually before the router sends the completion message causes questions from unconfirmed children to hit an archived session and leaves replies to the previous main's open events unprocessed.

</details>

<details>
<summary>Setup details (requirements, how the commands work)</summary>

## Requirement details

- Windows, macOS or Linux. On other systems, commands that need the router's state lock end with exit 7 `UNSAFE_LOCK`.
- Node.js 18 or newer, on Linux 20.8 or newer (an older version there ends with the same exit 7). Plain Node.js, without npm dependencies or a server of its own; it uses the Factory API and keeps its state in a folder on your computer (`~/.droid-workstream-router`).
- All sessions use the same `FACTORY_API_KEY`.
- Optional background update checks use `git ls-remote` against `github.com`.

## How the commands work

The slash commands use the `workstream-router` skill, which runs the router's command-line tool named `wsr`. The skill also has the project main run `wsr status` at the start of every turn and has it write each message that begins with `[wsr/1 ` unchanged to a file in the folder printed by `wsr messages` with a file tool, never through a shell string, and run `wsr receive --file <path>`. `wsr tick` silently works off what is due, like the due pass every command makes first, and the next command reports the result once. State lives in `~/.droid-workstream-router`.

</details>

<details>
<summary>State, models and safety (model switching, state format, rollback, trust boundary)</summary>

## Model switching & rollout

- **Own session vs. foreign session:** `wsr model set` on the calling session (`FACTORY_SESSION_ID`) switches immediately without `--force` and without a `CHECK` message. Every path that patches another session (`wsr model set` on a foreign target, `wsr team add --existing` with a model other than `unchanged`, and `wsr team continue`) requires `--force`; without it, the command exits `7` (`REQUIRES_FORCE:`) before touching state or HTTP. Ask the user once (naming the risk that a running task may be lost or steps repeated) before running with `--force`, unless the user already approved it for that case. The only exceptions without an extra prompt are the first run of `wsr team add --template` (the new workstream only holds the wait brief) and the wait-brief instruction to run `wsr model set <agentSession> <agentModel> --force` once right after starting an agent. `wsr tick` never patches; after the wait window it moves `MODEL` seats to `MODEL_FAILED` (`REQUIRES_FORCE`) and notifies the main. `wsr team drop` needs no prompt.
- **State directory creation:** A missing `~/.droid-workstream-router` directory is created by `wsr status` (without `<target>` and without `--dry`), `wsr messages` (without `--dry`), and state-writing commands (`wsr start`, `team add`, `host set`, `send`, `receive`, and other writing project commands); `wsr model set` (including `CHECK`), `wsr status <target>`, `--dry`, `REQUIRES_FORCE` rejections, and `wsr tick` do not create a missing state directory.

## Archived main & state format

When the main workstream of an open project is archived, the next `wsr tick` on the host holding that project verifies the local archive mark and the workstream home list, marks the project as closing (`MAIN_ARCHIVED`), sends each `ACTIVE` seat one `RELEASE`, rejects further project-bound writes with `CLOSING` (exit 7), and moves the project to `CLOSED` once no blocking seats remain.

- **Restoring an archived main:** Unarchiving the main session after the closing decision does not undo closing. The project stays closing (`CLOSING`) or `CLOSED`; start a new project with `/start`.
- **Machine boundary:** Closing state is local to the project host. Child `wsr question` and `wsr model set` calls run on another machine do not see the local closing state; a remote child sees `NO_MAIN` from `wsr question` only after it processes its `RELEASE`.
- **Unblocked and legacy deliveries:** Free `wsr send` messages without a project record `projectId: "-"` and are not blocked. Any open outbox entry whose `projectId` is neither `"-"` nor a valid UUID ends on the next run as `FAILED(LEGACY_ENTRY)` without a delivery attempt.
- **`model set` target classification:** For a target session that has no active local project seat when `wsr model set` starts, the initial `PATCH` runs without the OS lock and can still go out if the target joins a closing project between classification and `PATCH`. For foreign targets, the subsequent `CHECK` always re-classifies under the OS lock (when a state directory exists) and is still blocked with `CLOSING`.
- **State format `8`:** This release reads and writes only state format version `8`. Older state directories with format versions `2`–`7` are rejected immediately with exit `8` (`OUTDATED_FORMAT`) without touching any file or running HTTP/Git; first update the plugin on every machine and restart all active sessions, because a running older session can write the old format again. Then back up `~/.droid-workstream-router` by moving it elsewhere and run `wsr start` to begin fresh. Unknown or newer format versions exit `5`.
- **Update boundary:** An already-running `wsr team add`, `wsr team continue`, or `wsr model set` during an update can still send one `PATCH`, plus (for foreign targets) one `CHECK` delivery (up to two HTTP requests on `/messages` -> `/droid/execute` fallback) and read requests. `team add` and `team continue` then exit `5`, while `model set` may still exit `0` (exit `5` is not a reliable signal). **Recommendation:** Do not update while `team add`, `team continue`, or `model set` is running.
- **State restore:** Stop running router processes before restoring `~/.droid-workstream-router`.

## Rollback

Revert the squash commit of the pull request that added the plugin, or run `wsr uninstall` when this computer has no active project and no membership. Before that, `release`, `cancel` or `drop` every seat and run `wsr project close`. The state directory stays; older versions do not read it. Removing the plugin with `droid plugin uninstall` past the router comes with no guarantee. `wsr uninstall` removes the plugin id of the marketplace the running router was installed from; if it cannot tell, it changes nothing and names the manual command. It does not remove the auto-updater, so `uninstall` the updater first if you installed it. Archived sessions cannot be brought back.

## Trust boundary

- One user and one API key for all sessions.
- The router does not authenticate senders and grants no rights. A router header typed into a chat has no more rights than the user's own prompt.
- Keys are never printed, and error texts are cleaned before output.
- Between the last check and deleting a message file, another process of the same user can still swap the file or folder; that is not protected because such a process can delete the files anyway.
- Authenticating senders is not part of this version.


</details>

<details>
<summary>Exit codes</summary>

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success, sent (`wsr send`, `wsr question`, `wsr answer`, `wsr handoff ask`), or `CONFIRMED` |
| 1 | Error or `FAILED` |
| 2 | Wrong call |
| 3 | No final state yet; after sending, do not send again on exit 3 (on your own, send only a plain `wsr send` message again, once, after the router reports `FAILED` or `not sent:`; `not sent yet` means the router still retries) |
| 4 | `PROVEN_IN_HISTORY` or `UNVERIFIABLE` |
| 5 | Newer format or protocol version |
| 6 | State not writable |
| 7 | Precondition refused, also `REQUIRES_FORCE`, `CLOSING`, `HANDOFF_OPEN`, `HANDOFF_IN_PROGRESS`, `NO_HANDOFF`, `OPEN_COPIES`, `LOCK_BUSY`, `UNSAFE_LOCK` and `UNSAFE_MESSAGES_DIR` |
| 8 | Old state format (`OUTDATED_FORMAT`, state formats `2`–`7`); update the plugin on every machine and restart all active sessions, then back up `~/.droid-workstream-router` by moving it elsewhere and run `wsr start` to begin fresh |

Exit 7 `LOCK_BUSY`: another `wsr` is currently writing; repeat the same command later. The OS frees the lock automatically when the holding process ends. On unsupported systems, and on Linux with Node older than 20.8, commands that need the router's state lock end with exit 7 `UNSAFE_LOCK`. Exit 8 `OUTDATED_FORMAT` leaves the state directory untouched (silent on `wsr tick`).

Limits of the lock on Linux: it is an abstract Unix socket, which belongs to one network namespace. Containers with their own network namespace do not see each other's lock, so never let them share a state directory. The lock also works only on one computer and is named after the real path of the state directory: do not use one state directory from several computers over a network file system, or under two paths through a bind mount. Any local user can take the name of the socket and so block `wsr` with `LOCK_BUSY`; this gives no access to the state.

</details>

## Contributing

`main` is the development branch. Run `node --test` (Node.js 18 or newer, on Linux 20.8 or newer), then open a pull request against `main`. The `ci-gate` check must pass. Note user-facing changes in `CHANGELOG.md` under "Unreleased".

## Releases

For maintainers, who need `git` push access and a logged-in `gh`:

1. In a pull request, set `version` in `workstream-router/.factory-plugin/plugin.json` and rename the "Unreleased" notes in `CHANGELOG.md` to `## v<version>`.
2. After the merge and a successful `ci-gate` on `main`, check out that commit with a clean working tree.
3. Run `node scripts/release.mjs` for a dry run, then `node scripts/release.mjs --publish`. This pushes the annotated tag `v<version>` and the `release` branch together, never forced.

The auto-updater applies a release on its own. A change of `FORMAT_VERSION`, or anything else that needs manual upgrade steps, therefore sets `wsrUpgrade` in `plugin.json`:

- Its value is the version of the release that ships the change, higher than every published version. Check that before releasing.
- Later releases keep the marker. New manual steps raise it; it is never lowered or removed.
- `"wsrUpgrade": "manual"` blocks every machine. Use it only while no version can be named, then replace it with one.

## License

MIT — see [`LICENSE`](LICENSE).
