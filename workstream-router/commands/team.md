---
description: Add a team member from the starter catalog or an existing workstream
argument-hint: <template id or workstream name>
---

Use the workstream-router skill to add a team member: $ARGUMENTS

1. Without an argument, list the catalog templates (`id`, `title`) and ask the user to pick one.
2. Ask the user with AskUser for the team member's model. For a template, also ask for the agent model.
3. Template: run `wsr team add --template <id> --model <m> --agent-model <a>` without an extra confirmation prompt. For `custom` or modified task text, write the text to a new file in the folder printed by `wsr messages` and pass `--text-file <path>`.
4. Existing workstream: write its task text to a new file in the folder printed by `wsr messages`. If keeping the current model (`unchanged`), run `wsr team add --existing <name> --model unchanged --text-file <path>`. If changing the model, ask the user once with AskUser (naming the risk that a running task may be lost or steps repeated) and run `wsr team add --existing <name> --model <m> --text-file <path> --force` (without `--agent-model`).
5. Report the seat name and its state.
