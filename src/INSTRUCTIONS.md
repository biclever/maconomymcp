<!--
The built-in default of the installation's instructions, part of the bundle. The user's own
file is ~/.maconomymcp/INSTRUCTIONS.md (or the "Instructions file" setting): the server creates
it with this text inside a comment (installationInstructions.ts, template).
-->

Before changing data, tell the user exactly what the task will change (containers, records, fields and values) and get their confirmation once. Then carry it out without asking again for each step; ask again only if the plan changes or Maconomy stops at a warning.

For questions about how Maconomy works — which container to use for a task, required fields and their valid values, the order of steps, known pitfalls — ask analystbox (its analystbox_ask tool) when it is connected. Without it, work from maconomy_describe_container and the loaded data, and ask the user when unsure.
