# Manual tests

What only a real Maconomy system or Claude Desktop can confirm. Tick an item when it has been checked.

## 2026-12-04 — the TypeScript port, as a Claude Desktop extension (`.mcpb`)

A port of maconomymcp (and the base-mcp parts it uses) to TypeScript, packed as
`maconomymcp-<version>.mcpb`: no Java, Claude Desktop's own Node. Same tools,
descriptions, instructions and messages. The Kotlin tests were ported (88 pass, against a fake
Maconomy over HTTP), and a stdio run of the bundle against a fake signed in from the env vars,
listed, filtered and wrote the audit log. Nothing was run against a real Maconomy or in Claude
Desktop yet. No "remember the password" on the page: the extension's Password setting replaces it.

- [ ] Claude Desktop (Windows): install the `.mcpb` by double-click. The settings form shows; with
      everything empty the first tool call opens the sign-in page. Failure: install error, or the
      server does not start (Settings → Extensions → logs).
- [ ] Empty optional settings: no file tools without a Files folder, `whoami` works, the API
      version is 5.0. Failure: the file tools appear, or paths like `${user_config.files_dir}`
      show up in messages (the server treats an unreplaced placeholder as unset).
- [ ] "Read-only" off: the sign-in page has "Allow changes to data"; ticked, an update works;
      unticked, it is refused with the sign_in hint. Failure: the box is missing — Claude Desktop
      may pass the boolean as something other than `true`/`false`.
- [ ] All four sign-in settings filled in: no page, and the password is not in
      `claude_desktop_config.json` or any file under the extension's folder.
- [ ] Against a real 5.0 system (as for the jar): filter, open/load with a key, update, a
      warning stopped and accepted, print + download into the Files folder, an import with
      `files`, `whoami` details. Compare a few answers with the jar's word for word.
- [ ] A system behind a load balancer (sticky-route cookie): several calls in a
      row keep the session. Failure: 401s after the first call. Also no 411 on load data / actions.
- [ ] Self-signed test system with "Verify certificates" off.
- [ ] macOS: same install and sign-in (the page opens with `open`).

## 2026-12-09 — analystbox through the server

With the AnalystBox URL and key set (`ANALYSTBOX_URL`, `ANALYSTBOX_KEY`), the server offers
`analystbox_ask` and `analystbox_feedback`: analystbox's own tools, word for word, calling its
`POST /v1/ask` and `/v1/ask/<id>/feedback` with the key. Tested against a fake service only.

- [ ] Claude Desktop with the `.mcpb`: fill in the two settings (the URL from the account page,
      with or without `/mcp`); the two tools appear. Ask a real question: an answer ending in
      the line with the answer and thread ids, one credit gone on the account page.
- [ ] A slow answer (a minute or more): Claude Desktop waits for it. Failure: the call times
      out on the client's side while the service still answers (and takes the credit).
- [ ] A follow-up with `thread_id`, and `analystbox_feedback` on the answer: the record in
      `asks` has the thread and the verdict.
- [ ] A wrong key: the tool error is analystbox's own message (e.g. the key is unknown or revoked).
- [ ] Both settings empty: no analystbox tools; with analystbox also connected as its own MCP
      server, Claude uses that one as before.
