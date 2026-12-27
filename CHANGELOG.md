# Changelog

One section per release, newest first. Note user-facing changes under "Unreleased"; a release renames that
section to `## v<version>`.

## Unreleased

- Fixed: `wsr team add` with a template no longer leaves an open seat when the API key is missing or refused (HTTP 401).
  It reports that error instead.
- Fixed: `enable` and `disable` of the auto-updater no longer write over a `config.json` that is unreadable or invalid.
  They change nothing and name the reason. `disable` still works when the file is missing.
- Fixed: on Windows, the router finds `droid.exe` in a `PATH` entry that is written in double quotes.
- Changed: `FACTORY_API_BASE_URL` with a query, a fragment or credentials is refused with `BAD_BASE`. A path prefix is
  still allowed.
- Fixed: handing off a seat whose predecessor has not yet confirmed a main change now releases the predecessor from
  the main it knows and finishes the pending main change instead of blocking it.
- Fixed: when a new seat receives a work message, an answer or a release before the confirmation reply to
  `wsr handoff confirm`, the router closes the confirmation so it is not retried or reported as failed later.
- Fixed: `wsr handoff ask` now ends an expired handoff offer first, like `wsr handoff start` and `wsr handoff new`,
  instead of refusing with `HANDOFF_OPEN`. With `--dry`, it writes nothing.
- Fixed: a completed main-handoff reservation whose switch already happened no longer blocks `wsr uninstall` or
  `wsr detach`.
- Fixed: closing a project ends its open events as `FAILED(CLOSING)`. `wsr project close` lists them, and no later
  command reports them or exits 4 because of them. A confirmation that arrives after the close is still recorded.
- Fixed: work and answers left open in a project that was closed after its main was archived no longer stay in
  `wsr status` for good.
- Fixed: a missing API key no longer keeps `wsr tick` from closing a finished project.
- Changed: finished message records in `outbox/` and old files in `messages/` are now deleted 2 days after their last
  change (down from 7 days for `messages/`), including on an otherwise idle `wsr tick`. Open entries, unreported
  results, records still needed by a running handoff or an unsent seat notice, and unreadable files are kept.

## v2.12.0

- Fixed: the note that `wsr team drop` prints for an unclear start is in English.
- Changed: the result of a message that ended later is shown only to the session it concerns, once, at its next `wsr`
  command: the sender, or the current main for messages of a project to a seat. Other commands print nothing about it and
  keep their own exit code. This includes commands from a terminal without a session id. If that session does not return,
  the next command shows the result from 24 hours after the message's deadline, with `(sent by session <id>)`.
  When `wsr receive` handles a reply, it states the stored result of that message again, even if another command has
  already shown it.
- Fixed: a question that a main change redirects and that then fails at once is reported to the session that asked it.

## v2.11.1

- Fixed: the recovery commands that `wsr handoff new` prints quote seat names, and on Windows also paths and names with
  typographic quotes, so that they can be run as shown.
- Fixed: a message file is deleted after use only if it still holds what the command read. A file that was overwritten
  in the meantime stays.
- Changed: `wsr receive` refuses a `HANDOFF` offer whose `until` is more than two hours ahead.

## v2.11.0

Changes since v2.10.4:

- Added: an optional auto-updater for Windows and macOS. It applies releases of this repository on its own; see
  [Update notices](README.md#update-notices).
- Changed: the README installs from the `release` branch, so that only released versions reach users. `main` is the
  development branch.
- Fixed: `wsr uninstall` removes the plugin id that is really installed, also for an install from `#release`. If it
  cannot tell which marketplace that is, it changes nothing and names the manual command.
- Fixed: `wsr team release` now also stops with `OPEN_COPIES` when a copy of a message was never sent, cannot be
  verified or was refused, so that it is not lost silently.
- Internal: one place now decides what a closed project allows. No change in behavior.

## v2.10.4

Earlier versions are recorded as git tags.
