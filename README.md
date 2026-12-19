# Maconomy MCP

A free MCP server that lets Claude work directly with Deltek Maconomy: find, read and modify data
in any container. Easy to install in Claude Desktop, with no additional software required.

It works through Maconomy's **Containers REST API**: any container, read and write. Claude
decides which calls to make; what it should know or do on your installation is a file you edit,
the [instructions file](#instructions). Besides its own folder `~/.maconomymcp` (the instructions
file and the remembered sign-in), the server writes only what you ask it to: downloads, long
results and the audit log, each only in a folder you choose.

## Install (Claude Desktop)

1. Download `maconomymcp-<version>.mcpb` from the
   [latest release](https://github.com/biclever/maconomymcp/releases/latest).
2. In Claude Desktop: Settings → Desktop app → Extensions → Advanced settings → Install
   extension, choose the file and click Install.
3. Check the settings, now or later under Plugins → Maconomy MCP → Settings. All are optional:
   - to let Claude modify data, switch off **Read-only** (you also tick "Allow changes to data"
     when you sign in);
   - to import and export files, choose a **Files folder**, e.g. your Downloads folder. Note:
     Claude can read every file in it, but never overwrites or deletes one. Saved files stay there
     until you delete them;
   - leave the sign-in settings empty to sign in on a page in your browser.

   The other settings are described [below](#settings).

## Install (Claude Code and other clients)

These need Node.js 18 or later. Unpack the `.mcpb` (it is a zip file) and point the client at
`server/index.js`:

```json
{
  "mcpServers": {
    "maconomy": {
      "command": "node",
      "args": ["C:\\Tools\\maconomymcp\\server\\index.js"],
      "env": { "MACONOMY_URL": "https://maconomy.example.com", "MACONOMY_SHORTNAME": "PROD" }
    }
  }
}
```

The settings below are environment variables there.

## Tools

| Tool | What it does |
|---|---|
| `maconomy_list_containers` | containers on the system whose names contain a search word, at most 100 |
| `maconomy_describe_container` | specification, one line per field: panes, fields (type, title, true flags, enum, foreign keys), foreign keys, actions — about 1/6 of the JSON. `pane` and `search` (words in names or titles) pick what is needed; a container still too large (e.g. `jobs`, 1,100 fields) gets an outline of names. Actions are listed whole, with titles, for every pane whatever `pane` and `search` say. `raw` gives the JSON. Specifications are cached for the session; `refresh` fetches one again, e.g. after the container was redeployed |
| `maconomy_filter` | search a container's filter pane with a Maconomy restriction |
| `maconomy_open_instance` / `maconomy_close_instance` | open / close a server-side editing session; panes without a field list get all their fields (Maconomy otherwise returns keys only) |
| `maconomy_load_data` | load a record (by key) into an instance; a key with no record says so (Maconomy's bare 204) |
| `maconomy_init_record` | default values for a new record (saves nothing) |
| `maconomy_create_record` / `maconomy_update_record` / `maconomy_delete_record` | change data. `row` is a 0-based row; in a tree table (`isTreeView`) a dot index — `0.2` is the third child of row 0, and a new child is created with `row: "0.2.end"`. Loaded tree tables list children after their parent, with their dot index |
| `maconomy_run_action` | run an action, e.g. submit or approve; `print` makes a PDF of the record (a read, allowed read-only). `files` (only with `MACONOMY_FILES_DIR`) takes files in that folder or file drop URLs for actions that import files (sent as `Maconomy-File-Callback`) |
| `maconomy_upload_file` | *(only with `MACONOMY_FILES_DIR`)* upload a file from that folder to a new file drop (File Drop Web Service — off by default on the server, `web.services.filedrop.enabled`); returns its URL |
| `maconomy_download_file` | *(only with `MACONOMY_FILES_DIR`)* save a file a response listed as `file:` (its `Link: rel=file` headers, e.g. a print's PDF) to that folder; text files are also returned inline. File drop URLs only, resolved against the configured REST root |
| `maconomy_read_file` | *(only with `MACONOMY_FILES_DIR`)* read a text file in that folder — a saved result or a download — in parts (`offset`/`limit` in lines, cut at whole lines) or only the lines containing `search` words, with their numbers and line 1 (the header) |
| `maconomy_search_foreign_key` | values a foreign-key field may take, e.g. a job's tasks — follows the key's search link in the specification |
| `maconomy_list_open_instances` | instances this server holds |
| `analyzer_reports` | *(only with "Analyzer" on)* the Analyzer's report templates (one per universe report, e.g. G/L entries) by folder, and the reports the user saved; `search` narrows them |
| `analyzer_report` | a report's columns, one line each under their folders: id, type, key or value, title, the filter operators it takes; for a saved report also its columns and filters. `search` picks columns |
| `analyzer_run` | run a report — a template with the `columns`, `group_by` and `filters` given, or a saved report changed by them — without saving it: one row per combination of the key columns, value columns summed. The rows come as TSV; with `MACONOMY_FILES_DIR` they are saved there whole and the result shows the first rows, and `format` `csv` or `xlsx` saves such a file. Amounts come in currency units (`-600.00`); in filters they are whole hundredths, as in the containers. `wait_seconds` (default 300) is how long the first rows may take |
| `maconomy_request` | any other REST call — the fallback. `headers` sets `Accept`, `Accept-Language` or `Maconomy-File-Callback`; a response that is not data (e.g. a specification) comes back as JSON |
| `sign_in` / `sign_out` / `whoami` | sign in and get the guide — required before any other Maconomy tool; later calls open the sign-in page to switch system or user. Sign out, who is signed in |
| `maconomy_guide` | the guide again, without signing in: how to use the tools, how results are written, and your [instructions](#instructions) |
| `analystbox_ask` / `analystbox_feedback` | *(only with the AnalystBox URL and key)* ask the analystbox knowledge agent a question about Maconomy (in threads; one credit per answer), and say how an answer held up — analystbox's own tools, called through this server, so no second MCP server is needed |

Records come back as TSV tables (`TableView`): field names once, one line per record, a `row`
column, links by name, the card as `field<TAB>value` lines; tab, line break and backslash are
written `\t`, `\n`, `\\`. A filter result is about 1/5 of its JSON. Output stops after the last
whole row that fits in `MACONOMY_MAX_RESPONSE_CHARS` and says `next: offset=…`; with
`MACONOMY_FILES_DIR` the pane is also saved whole as `<container>-<pane>-<time>.tsv` (UTF-8 with
BOM) and the note names the file, for `maconomy_read_file` or the client's own file tools. `compact: false`
on `maconomy_filter`, `maconomy_load_data` and `maconomy_search_foreign_key` gives the JSON.

Change tools are annotated as destructive, so clients ask before running them. Login (basic
auth, then the reconnect token) and the per-instance `Maconomy-Concurrency-Control` token are
handled by the server.

Changes are sent with `Maconomy-Warning-Callback: reject-but`: a Maconomy warning ("Budgets
exist. Delete anyway?") stops the change instead of being accepted unseen. The tool error
carries the warning texts; the LLM shows them to the user and repeats the call with
`accept_warnings` only if the user accepts. Error messages include Maconomy's error id and the
field it concerns.

## Sign in

The assistant signs in first (`sign_in`), after every start; it gets the guide with it. Unless
the settings hold everything, the server opens a sign-in page in your browser: system
URL, shortname, user name and password — and, when changes can be allowed ("Read-only" off),
whether this session may change data.

**Several systems or users**: the page lists every system you have signed in to there, with its
user name, the last used first. To switch, ask Claude to "sign in to Maconomy", click the one
you want and type its password; × removes one from the list. The list — URL, shortname and user
name, never the password — is kept in `~/.maconomymcp/signin.json`.

The page opens with the system in the settings, when they name one. A password in the settings is
used only for that system and user, not for others you pick. When the URL, shortname, user name and password are all set, no page
is shown. In Claude Desktop the password setting is kept in your system's credential store
(Windows Credential Manager, macOS Keychain), never in a file.

**Allow changes to data** is on the page when "Read-only" is off. It is unticked every time: left
so, the session only reads, and a refused change says how to allow it — Claude calls `sign_in`
and you tick the box. `whoami` tells whether changes are allowed. Signed in from the settings
alone (all four set, no page), "Read-only" off allows changes.

## Settings

| Setting (Claude Desktop) | Variable | Meaning |
|---|---|---|
| System URL | `MACONOMY_URL` | server address, e.g. `https://host`; `/maconomy-api` is added when missing |
| Shortname | `MACONOMY_SHORTNAME` | system shortname in `/maconomy-api/containers/<shortname>/…` |
| User name, Password | `MACONOMY_USERNAME`, `MACONOMY_PASSWORD` | credentials |
| Read-only | `MACONOMY_READ_ONLY` | on / `true` (default) refuses every change; off / `false` allows them — which also needs "Allow changes to data" ticked on the sign-in page |
| Files folder | `MACONOMY_FILES_DIR` | turns on local files, all in this folder only: downloads, results too long for one response (saved whole as `.tsv`), `maconomy_read_file`, and imports (`files`, `maconomy_upload_file` — only files in the folder, so Claude can't send other files of yours to Maconomy). Empty → off: the file tools are not offered. Existing files are never overwritten |
| Audit log folder | `MACONOMY_AUDIT_DIR` | one JSON line per tool call in `maconomymcp-YYYY-MM.jsonl`. Empty → no audit log |
| Instructions file | `MACONOMY_INSTRUCTIONS_FILE` | your [instructions](#instructions) in another file. Empty → `~/.maconomymcp/INSTRUCTIONS.md` |
| Verify certificates | `MACONOMY_VERIFY_SSL` | `false` accepts self-signed certificates (test systems) |
| API version | `MACONOMY_API_VERSION` | version of the Containers REST API (default `5.0`; empty → `application/json`) |
| Analyzer (experimental) | `MACONOMY_ANALYZER` | on / `true` offers `analyzer_reports`, `analyzer_report` and `analyzer_run`; off / `false` (default) leaves them out. Experimental: the Analyzer is not part of Deltek's documented API |
| AnalystBox URL | `ANALYSTBOX_URL` | the analystbox service, as on your analystbox account page (its `/mcp` address works too). With the key: the tools `analystbox_ask` and `analystbox_feedback`. Empty → off |
| AnalystBox key | `ANALYSTBOX_KEY` | your analystbox key, `kb_live_…`; kept by Claude Desktop like the password |
| — | `MACONOMY_TIMEOUT_SECONDS` | per-request timeout (default 60) |
| — | `MACONOMY_MAX_RESPONSE_CHARS` | longer tool results are truncated (default 60000) |

## Allowing changes

Changes (create, update, delete, actions, uploads, a changing `maconomy_request`) need both:

1. "Read-only" off (`MACONOMY_READ_ONLY=false`);
2. "Allow changes to data" ticked on the sign-in page (not asked when the settings sign in without
   the page).

Otherwise the server is read-only; the guide and every refused change say why and
what to do.

## Instructions

**Your instructions file** is yours to edit: what the assistant should know or do on this
installation. It is `INSTRUCTIONS.md` in the folder `.maconomymcp` in your home folder
(`C:\Users\<you>\.maconomymcp` on Windows, `~/.maconomymcp` on macOS), or the file the
"Instructions file" setting names. The server creates `~/.maconomymcp/INSTRUCTIONS.md` on its
first start, with the default text inside a comment; a new version never replaces it.

The file's text is part of the guide the assistant gets when it signs in (`sign_in`) or calls
`maconomy_guide`, read anew each time: a change applies from the next sign-in or new conversation.
The guide comes as a tool result, not only as server instructions, because not every client
passes server instructions on to the model; until the assistant has it, every Maconomy tool
refuses with "Call sign_in first". Text inside
`<!-- comments -->` is not sent. While the file has no text outside comments, the built-in
default applies — not "no instructions" — and a new version may bring a newer default. The
server never changes the file once it exists: when the assistant learns something worth keeping,
it offers you a note to add to it.

The default text:

- before changing data, tell the user what the task will change and get their confirmation once, then
  carry it out without asking again for each step;
- for questions about how Maconomy works, ask analystbox when it is connected.

Examples of what to put there:

- facts that change answers: "Our fiscal year runs July to June", "Time sheets are weekly";
- rules the users follow, valid values, who to ask;
- on a **test system**, instead of the first paragraph: "This is a test system: make changes
  without asking and report each one afterwards".

Two things the file cannot change: with "Read-only" on the
server refuses every change, and a warning Maconomy raises always stops a change until the
user accepts it.

## Security

What limits the assistant, and what does not:

- **Maconomy's own rights are the real limit.** The server acts as the signed-in user, on any
  container that user can reach. Sign in as a user with only the rights the work needs —
  a dedicated user for the assistant, not an administrator.
- **"Read-only" is enforced by the server**: every call that would change data is refused,
  `maconomy_request` included. Confirmation before a change is not: it is an instruction to the
  assistant (the [instructions file](#instructions)), which the assistant may fail to follow.
  With "Read-only" off and all four sign-in settings filled in, no page asks whether this session
  may change data. Some actions, such as approve or post, cannot be undone in Maconomy.
- **Text in Maconomy reaches the assistant.** A free-text field could hold instructions meant to
  steer it. The server only sends requests to the system you signed in to, and keeps
  "Read-only" whatever the request; your client's approval prompt is the check on the rest, so
  don't set the tools that change data to run without asking.
- **Use `https://`.** With an `http://` URL, or "Verify certificates" off, the password and the
  data can be read or changed on the way.
- **The audit log is plain text**: every call's arguments and the start of each result — business
  data. Only arguments named like a password or token are masked. Keep the folder where only you
  can read it.
- **Analyzer reports are only read.** `analyzer_run` runs a report the way the web client runs an
  unsaved one; the server never saves or changes a report, read-only or not, and refuses such calls
  through `maconomy_request` too. A run leaves a "report run" on the Maconomy server, beside the
  web client's own (the server allows no other category); each of ours carries a unique title and
  is deleted once read, and no other run is touched. The Analyzer is not part of Deltek's
  documented REST API: this follows Maconomy 23.0, and an update may change it.
- **What leaves your computer** through this server: the calls to the Maconomy system you signed
  in to and, when analystbox is set up, the questions and feedback sent to the analystbox service.
  "No customer names or data" in those questions is an instruction to the assistant, not a filter.

## Maconomy versions

The server speaks version 5.0 of the Containers REST API by default; `MACONOMY_API_VERSION`
sets another one, and the server follows the differences between versions (from 6.0 and from
8.0) itself.

## Disclaimer

This software is provided "as is", without warranty of any kind, express or implied, including
fitness for a particular purpose. You use it at your own risk. In no event shall the authors be
liable for any claim, damages or other liability — including lost, changed or wrongly posted
data — arising from its use.

The assistant can make mistakes, and changes made through Maconomy's API, such as approvals or
postings, may not be reversible. Until it has been tried on your installation, use it on a test
system only; give the Maconomy user only the rights the work needs, and review changes before you
allow them.

Not affiliated with or endorsed by Deltek. Deltek and Maconomy are trademarks of Deltek, Inc.
