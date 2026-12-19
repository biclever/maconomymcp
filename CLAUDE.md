# CLAUDE.md — Maconomy MCP

Developer notes. The user manual is `README.md` (packed into the `.mcpb`): keep build
instructions and other technical details out of it and put them here.

An MCP server for Deltek Maconomy, through its Containers REST API, installed as a Claude Desktop
extension (`.mcpb`): one bundled `server/index.js` on Claude Desktop's own Node, no Java. It began
as a port of a Kotlin server (2026-12-04), which is why some comments compare with Kotlin.

## Build

```bash
npm install
npm test        # tsc --noEmit, bundles the tests, node --test
npm run pack    # → maconomymcp-<version>.mcpb (version from package.json)
```

`scripts/build.mjs` bundles with esbuild: `src/main.ts` → `dist/server/index.js`, one file with
the MCP SDK and lossless-json in it, so the `.mcpb` has no `node_modules`. Markdown is imported as
text: `src/INSTRUCTIONS.md` is the built-in default. The
tests are bundled the same way (`out/test/`), so they see the `.md` import too.

`scripts/pack.mjs` fills `manifest.json`'s version and tool list — it asks the built server for
its tools over stdio, with a files folder and analystbox set so their tools count — validates it
and packs `dist/` with the `@anthropic-ai/mcpb` CLI. Bump the version in `package.json` for every
release: Claude Desktop replaces an installed extension only with a newer version.

Run the bundle directly: `node dist/server/index.js` with the `MACONOMY_*` env vars, e.g. from
Claude Code's `.mcp.json`. `LOG_LEVEL=debug` logs failed calls to stderr (without tokens).

## Design notes

- **JSON keeps number text** (`lossless-json`): Maconomy's `40.0` stays `40.0`, large numbers are
  not rounded. Numbers from tool arguments are plain JS numbers.
- **HTTP on `node:http(s)`** (`src/http.ts`), not fetch: a cookie jar (sticky-route cookies of a
  load balancer), every value of a repeated header, `Content-Length: 0` on a body-less POST (some
  front ends answer 411 otherwise), and `rejectUnauthorized: false` for `MACONOMY_VERIFY_SSL=false`.
- **No credential store**: `SignIn` keeps the `SecretStore` interface but uses `NoSecretStore`, so
  the page has no "remember the password" box. In the extension the Password setting is
  `sensitive`, which Claude Desktop keeps in the OS credential store. A native keyring module
  would bring back per-platform builds.
- **`signin.json`** is `{"systems": [{url, shortname, username}, …]}`, the last used first; up to
  1.1.2 it was one such object, which is still read. The page's list is plain submit buttons in a
  form of its own (`use`, `remove`), rendered by the server, so it needs no script. The env
  password goes only to the system and user the env vars name (`matchesEnv`).
- **The instructions file** is `~/.maconomymcp/INSTRUCTIONS.md` (`HOME_DIR`, beside
  `signin.json`), or the file `MACONOMY_INSTRUCTIONS_FILE` names. Not the extension's folder:
  Claude Desktop replaces that on update. The server creates the home one when missing, with the
  default inside a comment, so the built-in default stays in effect until the user writes their
  own; it never changes an existing file.
- **The guide is a tool result.** Some clients (e.g. a claude.ai session reaching the server
  through the link to the user's computer) don't pass server instructions to the model. So the
  server instructions only say "call sign_in first"; `guide()` in `src/server.ts` — the old
  instructions plus the instructions file — is what `sign_in` returns on its first call of a run,
  and `maconomy_guide` on any. Until one of them ran, `Session.client()` refuses every Maconomy
  tool with `SIGN_IN_FIRST`; analystbox's tools are not gated. Once signed in with the guide
  delivered, `sign_in` opens the page as before (switch system or user).
- **Amounts stay in hundredths**, as the API sends and takes them — no conversion, so restrictions,
  `maconomy_request` and analystbox's knowledge base all mean the same unit. Instead, a pane's
  `amounts in hundredths (…): <fields>` note, before its data, names the fields of type `amount`,
  from the container's specification (cached; a filter on a container not yet described fetches it
  once).
- **Unreplaced placeholders**: an optional extension setting left empty may arrive as
  `${user_config.x}`; `src/env.ts` treats that as unset.
- Errors are classes (`ArgumentError`, `MaconomyError`, `ReadOnlyError`, `SignInRequired`); the
  tool wrapper turns any of them into `Error: <message>`.
- **The Analyzer** (`src/analyzer.ts`): not in Deltek's documented API. Everything it does is
  from the 23.0 server source (`com.maconomy.webservices.roe`, `com.maconomy.lib.roe.rest`,
  `com.maconomy.lib.roe`, `com.maconomy.lib.api`; the source jars of a Coupling Service) and was
  checked on a local 23.0 system:
  - A run is `POST reports/{template}/template` with the selection and a `streamingSelection`
    (tsv, csv, xlsx; `includeReportTitles` is the heading row). Streamed, it never answers
    `refresh`: the server holds the request until rows flow, so the request's own (idle) timeout
    is the wait. Streaming is capped at the root's `streamingRunMaxNoOfRecords` (1,000,000).
  - `categoryid` must be `ReportCategory` or `ChartCategory` (`McRoeIdUtils`), so our runs sit
    beside the user's. Each gets a unique `reporttitle`; afterwards that run is found in the run
    list. A run that fails mid-way still ends the file normally (the pipe breaks, the TSV writer
    stops), so the file counts only when `reportRunState` is `finished`. Then the run is deleted
    (`deletereportrun`, POST, offered in end states), cancelled first (`cancelreportrun`, POST,
    offered while running) when we gave up before the file came.
  - `analyzerRefusal` in `src/maconomyClient.ts` refuses every Analyzer write but runs and
    previews, read-only or not: saves (`POST reports/{t}` and `…/{n}`), import, menus, and run
    actions — those only with the internal `ownAnalyzerRun` flag, which no tool argument reaches.
  - Filters: one `dynamicColumnEntries` entry per column; columns AND, criteria on one column OR
    (checked live). Values are typed (`toDataValue`): amount a JSON integer in hundredths, enum the
    literal with the column's `columnSubType` as `subType`, dates `yyyy-mm-dd`. An enum takes
    its value name or title in any case, an unknown one is a 400; `nil` (blank) is taken and
    ignored — `eq nil` returns every row — so it is refused; blanks are `isempty` (checked live).
  - Output: Commons CSV `TDF` (quoted fields possible, `\n`), values `asUserString` — amounts
    plain with two decimals in currency units, ISO dates, enum titles. A report has one row per
    combination of its key columns, value columns summed. Amount columns come with a blank
    heading; it is named from the spec when the other headings match the selection.
- **analystbox** (`src/analystbox.ts`): with `ANALYSTBOX_URL` and `ANALYSTBOX_KEY` set, the tools
  `analystbox_ask` and `analystbox_feedback` call analystbox's HTTP API (`POST /v1/ask`,
  `POST /v1/ask/<id>/feedback`, bearer key). Their names, descriptions and replies are
  analystbox's own MCP tools', word for word; keep them so when analystbox changes them.

## Layout

| File | What |
|---|---|
| `src/main.ts` | stdio startup and shutdown |
| `src/server.ts` | the server instructions, the tools, rendering of results |
| `src/session.ts` | configuration from the environment (`readConfig`), the one signed-in session |
| `src/maconomyClient.ts` | the Containers REST API (all URL shapes in `ENDPOINTS`) |
| `src/tableView.ts`, `src/specificationView.ts` | data as TSV tables, specifications as one line per field |
| `src/savedFiles.ts` | the files folder: saved results, downloads, reads |
| `src/signIn.ts` | the sign-in page in the browser |
| `src/audit.ts`, `src/installationInstructions.ts`, `src/tools.ts` | audit log, `INSTRUCTIONS.md`, tool registration |
| `src/http.ts`, `src/json.ts`, `src/env.ts`, `src/log.ts` | HTTP, lossless JSON, environment, logging |
| `src/analystbox.ts` | analystbox's tools |
| `src/analyzer.ts` | the Analyzer: report menus, columns, selections, runs, and its tools |

## Adapting to a Maconomy version

All URL shapes are in `ENDPOINTS` in `src/maconomyClient.ts`. If a call fails on a version,
capture the same operation from the web client (browser dev tools → Network, filter on
`maconomy-api`) and change the template; `MACONOMY_API_VERSION` sets the media type version. The
client follows the version: from 6.0 the row position goes in the body and a delete is
`POST …/{row}/delete`; from 8.0 an init is `…/init` instead of `…/inits`. An action's arguments
(`{"arguments": …}`, e.g. `emailonaction`) are read only from 6.0 — 5.0 answers "Malformed
request entity" — so `runAction` sends that one call as 6.0 below it (checked live on 23.0 with
curl, by the kb-mining session). 6.0 refuses an unknown name in an open's `fields` ("Invalid field
name"); 5.0 opens anyway, so `openInstance` names such fields itself, from the specification.

Checked live on 5.0 (with the Kotlin server this began as): filters, open/load (key selector
`data;jobnumber=10250001`, unquoted), update. Not yet checked live: init, create, delete,
warnings, the foreign key search.

Reference: Deltek's Maconomy RESTful Web Services Programmer's Guide.
