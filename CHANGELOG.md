# Changelog

One section per release, newest first. Note user-facing changes under "Unreleased"; a release renames that
section to `## v<version>`.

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
