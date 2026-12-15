/**
 * The Maconomy tools and the server instructions. No knowledge base is built in: it is a separate
 * MCP server, analystbox. What the owner of an installation wants the assistant to do — confirm
 * before changes, ask analystbox — is the installation's instructions file
 * (`~/.maconomymcp/INSTRUCTIONS.md`, [installationInstructions]); its default text is
 * `INSTRUCTIONS.md` in the sources.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { ANALYSTBOX_INSTRUCTIONS, analystboxTools } from "./analystbox.js";
import { analyzerTools } from "./analyzer.js";
import { require } from "./errors.js";
import * as InstallationInstructions from "./installationInstructions.js";
import DEFAULT_INSTRUCTIONS from "./INSTRUCTIONS.md";
import { type Json, type JsonObject, content, isArray, isObject, isPrimitive, obj, toJson, toPrettyJson } from "./json.js";
import { FILE_CALLBACK_HEADER, type MaconomyClient, type MaconomyResponse } from "./maconomyClient.js";
import * as SavedFiles from "./savedFiles.js";
import { HOME_DIR, type Session } from "./session.js";
import * as SpecificationView from "./specificationView.js";
import * as TableView from "./tableView.js";
import { Annotations, type Args, type SchemaBuilder, type Tool, schema, tool } from "./tools.js";

export const DEFAULT_INSTRUCTIONS_TEXT: string = DEFAULT_INSTRUCTIONS;


/**
 * Read-only or not is the server's to say. Whether to ask the user before a change is the
 * installation's: its instructions, whose default text asks for confirmation first.
 */
export function changesInstructions(readOnlyReason: string | undefined): string {
  if (readOnlyReason !== undefined) {
    return "This server is READ-ONLY: every change is refused. Tell the user when a task " + `needs changes, and how to allow them: ${readOnlyReason}`;
  }
  return (
    'Changes are allowed when the user allowed them at sign-in: whoami tells ("changes"). When they are ' +
    "refused and a task needs them, tell the user; if they want to allow them, call sign_in — they tick " +
    '"Allow changes to data" on the sign-in page. This installation\'s instructions, below, say whether ' +
    "to ask the user before a change."
  );
}

function filesInstructions(dir: string | undefined): string {
  if (dir === undefined) {
    return (
      "Local files are off (no MACONOMY_FILES_DIR): files a call produces are listed but can't be " +
      "downloaded, and imports are not possible. Tell the user when a task needs them; they can set " +
      "MACONOMY_FILES_DIR in the server configuration."
    );
  }
  return (
    `Files live in ${dir}, and only files there can be used. maconomy_run_action with action "print" makes a ` +
    'PDF of a record; files a call produces are listed as "file:" lines — maconomy_download_file saves one ' +
    "there. A result too long for one response is saved there whole as a .tsv; read it with " +
    "maconomy_read_file (paged, searchable) — or your own file tools, if you have any. An action that imports " +
    "a file takes it in its files argument: a file in that folder (ask the user to put it there). Which " +
    "actions take files, and in which format, is not discoverable from the specification."
  );
}

/**
 * The server instructions. Not every client passes them to the model, so they only point to the
 * guide, which sign_in returns: a tool result reaches the model on every client.
 */
export function instructions(session: Session): string {
  return (
    "Generic access to Deltek Maconomy through its Containers REST API.\n\n" +
    "Call sign_in before any other Maconomy tool: it signs in and returns how to use this server — " +
    "the tools, how results are written, and this installation's own instructions. maconomy_guide " +
    "returns the same text again without signing in." +
    (session.config.analystbox !== undefined ? "\n\n" + ANALYSTBOX_INSTRUCTIONS : "")
  );
}

/** How to use this server, with the installation's instructions: returned by sign_in and maconomy_guide. */
export function guide(session: Session): string {
  const config = session.config;
  // The setting's file is the user's to make; the one in the server's own folder is created here.
  const file = config.instructionsFile ?? join(HOME_DIR, InstallationInstructions.FILE);
  if (config.instructionsFile === undefined) InstallationInstructions.createIfMissing(file, DEFAULT_INSTRUCTIONS_TEXT);
  const installation = InstallationInstructions.section(file, DEFAULT_INSTRUCTIONS_TEXT);
  return `Generic access to Deltek Maconomy through its Containers REST API: any container, the AI
decides which calls to make.

@CHANGES@

@INSTRUCTIONS@@ANALYSTBOX@

Typical flow:
  1. maconomy_filter to find records. restriction is an expression in Maconomy's
     expression language, e.g. jobnumber = "10250001" and not blocked — not SQL: dates
     are date(2024,7,1), wildcards are like "*acme*". Pass \`fields\` to keep results small.
  2. maconomy_open_instance on the container — name the fields you need per pane; only
     those can be changed — then maconomy_load_data (optionally with a key) to load its
     panes (card, table, …).
  3. Change data with maconomy_init_record / maconomy_create_record /
     maconomy_update_record / maconomy_delete_record / maconomy_run_action. Rows are
     0-based; the card is row 0. In a tree table (isTreeView) a row is a dot index:
     0.2 is the third child of row 0, and a new child goes in with row "0.2.end". Field names are lower-case Maconomy field names — take
     them from the loaded data or maconomy_describe_container, don't guess. Valid values
     of an enum field: maconomy_filter on its subtypeContainer (popup_…); of a field with
     a foreign key, such as a job's tasks: maconomy_search_foreign_key.
  4. maconomy_close_instance when finished.
Authentication and concurrency tokens are handled for you. Records come as tab-separated
tables: field names in the first line, one line per record, "row" its 0-based row for the
record tools; the card as "field<TAB>value" lines. Tab, line break and backslash in a
value are written \\t, \\n and \\\\. Links are listed by name only; "action:<name>" entries
are the actions maconomy_run_action can run on that record or pane now. A result too
long for one response stops after a whole row and says where to go on (next: offset=…).
Between a pane's "## <pane>" heading and its data come notes, "<what>: <list>" lines.
Fields of type amount are in hundredths of the currency unit, read and written (250000 is
2,500.00), in restrictions too; real fields — hours, quantities, percentages — are as they
are. This server converts neither; a pane's note "amounts in hundredths" names its amount
fields. Show the user amounts in currency units.
Most find_* containers are closed to the REST API by default (403): filter the main
container instead (jobs, employees, tasklists, entities, locations, …). An empty foreign-key
search can have the same cause.
Many actions don't return the key of a record they create: read the notification lines,
else filter by createddate / createdby.
Specifications are cached for the session: after a container was changed and redeployed,
call maconomy_describe_container with refresh before judging its fields or actions.
Maconomy's validation errors come back as tool errors: read them, fix the data, retry.
When a change stops at a Maconomy warning, nothing was changed: show the warning to the
user word for word, and repeat the call with accept_warnings only if they accept it.
@FILES@
@ANALYZER@Use maconomy_request only for endpoints the other tools don't cover.

@SIGN_IN@
Container names and instances from before do not carry over to another system.`
    .replace("@CHANGES@", () => changesInstructions(config.readOnlyReason))
    .replace("@FILES@", () => filesInstructions(config.filesDir))
    .replace("@ANALYZER@", () => (config.analyzer ? ANALYZER_GUIDE : ""))
    .replace("@INSTRUCTIONS@", () => installation)
    .replace("@ANALYSTBOX@", () => (config.analystbox !== undefined ? "\n\n" + ANALYSTBOX_INSTRUCTIONS : ""))
    .replace("@SIGN_IN@", () => session.signIn.instructions());
}

/** The guide's paragraph on the Analyzer, when its tools are on. */
const ANALYZER_GUIDE = "Reports across many records — totals by account, job or period, entries over a date\nrange — come from the Analyzer, Maconomy's reporting on its universes: analyzer_reports\nlists the report templates and the user's saved reports, analyzer_report a report's\ncolumns (search them: there are hundreds), and analyzer_run runs one with the columns,\ngrouping and filters you choose. It never saves a report; to keep one, the user saves it\nin the web client. Its rows come with amounts in currency units (-600.00); in its filters,\namounts are whole hundredths, as in the containers. Run it into tsv unless the user asks\nfor csv or xlsx: only tsv names the blank headings of some amount columns.\n";

const ROW_POSITION =
  'Position in a table with line numbers (its links have action:init-row): "end" ' +
  '(the default) or the 0-based row to insert before. In a tree table (isTreeView) a dot index: "0.2" inserts ' +
  'before record 0.2, "0.end" adds a last child to record 0, "0.2.end" one to record 0.2. Leave out for the ' +
  "card and for tables without line numbers.";

const ROW_RECORD =
  "The record: 0-based row, the card is 0. In a tree table (isTreeView) its dot index " + 'from the loaded data, e.g. "0.2" for the third child of row 0.';

/** Headers maconomy_request may set; authentication and concurrency stay with the client. */
export const REQUEST_HEADERS = ["Accept", "Content-Type", "Accept-Language", FILE_CALLBACK_HEADER];

/** [headers] checked against [REQUEST_HEADERS], keyed by the allowed spelling. */
export function requestHeaders(headers: JsonObject | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const name = REQUEST_HEADERS.find((h) => h.toLowerCase() === k.trim().toLowerCase());
    require(name !== undefined, `header '${k}' can't be set; allowed: ${REQUEST_HEADERS.join(", ")}`);
    out[name] = isPrimitive(v) ? content(v)! : toJson(v);
  }
  return out;
}

export function isFileDropUrl(spec: string): boolean {
  return /^https?:\/\//i.test(spec.trim()) || spec.trim().startsWith("filedrop/");
}

/** The answer to a load that found nothing: Maconomy's bare 204. */
export function noRecord(key: Record<string, string> | undefined): string {
  const entries = Object.entries(key ?? {});
  return (
    "status: 204 — no record" +
    (entries.length > 0 ? ` with ${entries.map(([k, v]) => `${k} = ${v}`).join(", ")}` : "") +
    ". Maconomy returned nothing. For a container loaded by something other than its own key (e.g. a company), " +
    "this means there is nothing for it. To create the record: maconomy_init_record and maconomy_create_record on the card."
  );
}

/** Records in all panes of a data response; undefined when it is not one. */
export function recordCount(body: Json | undefined): number | undefined {
  const panes = obj(body, "panes");
  if (!panes) return undefined;
  return Object.values(panes).reduce((n: number, p) => {
    const r = isObject(p) ? p.records : undefined;
    return n + (isArray(r) ? r.length : 0);
  }, 0);
}

export const EMPTY_SEARCH =
  "No values. If some were expected: the search may run on a container this user can't " +
  "read over REST — most find_* containers are closed by default. maconomy_filter on the container the values " +
  "come from shows it (403); filtering the main container (jobs, employees, tasklists, …) is the way around.";

/** The most container names one search lists. */
export const MAX_CONTAINERS = 100;

export function matchContainers(names: string[], search: string): string {
  const words = search
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((w) => w !== "");
  require(words.length > 0, 'search is empty — pass part of a container name, e.g. "time"');
  const hits = names.filter((n) => words.some((w) => n.toLowerCase().includes(w)));
  if (hits.length === 0) return `No container name of ${names.length} contains ${words.map((w) => `"${w}"`).join(" or ")}.`;
  if (hits.length <= MAX_CONTAINERS) return `${hits.length} of ${names.length} containers match: ${hits.join(", ")}`;
  return (
    `${hits.length} of ${names.length} containers match; the first ${MAX_CONTAINERS}: ` +
    `${hits.slice(0, MAX_CONTAINERS).join(", ")}. For the rest, search with a longer or more specific word.`
  );
}

/** [text] cut at the response limit, with [narrow] saying how to ask for less. */
export function truncate(text: string, narrow: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n... [truncated, ${text.length - max} more characters. Narrow the request: ${narrow}]`;
}

/** Maconomy link objects reduced to their names: the LLM needs to know they exist, not their hrefs. */
export function compact(e: Json): Json {
  if (isObject(e)) {
    return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, k === "links" && isObject(v) ? Object.keys(v).sort() : compact(v)]));
  }
  if (isArray(e)) return e.map(compact);
  return e;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Builds the tools of [session]. */
export function buildTools(session: Session): Tool[] {
  const config = session.config;
  const max = config.maxResponseChars;
  const filesDir = config.filesDir;

  /** Saves a pane too long for one response as `<container>-<pane>-<time>.tsv`; undefined when files are off. */
  const saver = (body: Json | undefined): TableView.Save | undefined => {
    if (filesDir === undefined) return undefined;
    const container = content(obj(body, "meta")?.containerName) ?? "maconomy";
    const s = stamp();
    return (pane, lines) => SavedFiles.saveTable(filesDir, `${container}-${pane}-${s}`, lines);
  };

  /**
   * The response for the LLM. [compactOut]: a response with panes as TSV tables ([TableView]),
   * cut at whole rows; [pageLimit] is the limit of a paged call. Otherwise JSON with links reduced
   * to their names, or with [raw] in full; long JSON is cut at the response limit.
   */
  /**
   * Which fields of [body] are amounts, from its container's specification (cached per session);
   * the container is the body's, else [instance]'s. Undefined when it can't be told.
   */
  const amounts = async (body: Json | undefined, instance: string | undefined): Promise<TableView.Amounts | undefined> => {
    try {
      const client = await session.client();
      const container = content(obj(body, "meta")?.containerName) ?? (instance !== undefined ? client.openInstances().get(instance) : undefined);
      if (container === undefined) return undefined;
      return SpecificationView.amountFields(await client.specificationJson(container));
    } catch {
      return undefined;
    }
  };

  const render = async (
    response: MaconomyResponse,
    o: { raw?: boolean; extra?: Record<string, string>; compact?: boolean; pageLimit?: number; instance?: string } = {},
  ): Promise<string> => {
    const raw = o.raw ?? false;
    const extra = o.extra ?? {};
    if ((o.compact ?? true) && !raw) {
      const header = [
        ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`),
        `status: ${response.status}`,
        ...response.warnings.map((w) => `warning accepted: ${w}`),
        ...response.notifications.map((n) => `notification: ${n}`),
        ...response.files.map((f) => `file: ${f.url}` + (f.type !== undefined ? ` (${f.type})` : "")),
      ];
      const hasPanes = obj(response.body, "panes") !== undefined;
      const a = hasPanes ? await amounts(response.body, o.instance) : undefined;
      const t = TableView.render(response.body, header, max, o.pageLimit, saver(response.body), a);
      if (t !== undefined) return t;
    }
    const payload: JsonObject = { ...extra, status: response.status };
    if (response.warnings.length > 0) payload.warnings_accepted = response.warnings;
    if (response.notifications.length > 0) payload.notifications = response.notifications;
    if (response.files.length > 0) {
      payload.files = response.files.map((f): JsonObject => (f.type !== undefined ? { url: f.url, type: f.type } : { url: f.url }));
    }
    if (response.body !== undefined) payload.body = raw ? response.body : compact(response.body);
    return truncate(toPrettyJson(payload), "fewer fields, a stricter restriction or a smaller limit", max);
  };

  const compactOf = (args: Args) => args.boolean("compact") !== false;
  const requireData = (args: Args): JsonObject => {
    const d = args.obj("data");
    if (!d) throw new Error("'data' is required (an object of field values)");
    return d;
  };
  const requireRow = (args: Args): string => {
    const r = args.string("row");
    if (r === undefined) throw new Error("'row' is required (0-based; the card is 0)");
    return r;
  };

  const compactProp = (s: SchemaBuilder) =>
    s.boolean(
      "compact",
      "true (default): rows as tab-separated tables, field names in the first line. false: the JSON " + "response — only if the tables look wrong.",
    );
  const acceptWarnings = (s: SchemaBuilder) =>
    s.stringArray(
      "accept_warnings",
      "Only after the user accepted them: the warning texts a previous attempt of this call stopped at, exactly " + "and in order. Leave out otherwise.",
    );
  /** The files argument of an action, offered only with a files folder. */
  const filesProp = (s: SchemaBuilder) => {
    if (filesDir === undefined) return;
    s.stringArray(
      "files",
      `Only for an action that imports files: the files it consumes, each a file in the files folder (${filesDir}) — ` +
        "uploaded for you — or a file drop URL from maconomy_upload_file. Leave out otherwise.",
    );
  };

  /** [specs] as file drop URLs: files in the files folder are uploaded, URLs kept. */
  const fileDrops = async (client: MaconomyClient, specs: string[]): Promise<string[]> => {
    if (specs.length === 0) return specs;
    if (filesDir === undefined) throw new Error("local files are off: set MACONOMY_FILES_DIR in the server configuration to import files");
    const out: string[] = [];
    for (const spec of specs) {
      if (isFileDropUrl(spec)) out.push(spec);
      else {
        const f = SavedFiles.inside(filesDir, spec);
        require(isFile(f), `no file at ${f}`);
        out.push(await client.uploadFile(f));
      }
    }
    return out;
  };

  const tools: Tool[] = [
    session.signIn.signInTool(() => session.label(), {
      pending: () => !session.guideDelivered,
      run: async (retry) => {
        await session.connect(retry);
        const first = !session.guideDelivered;
        session.guideDelivered = true;
        const signedIn = `Signed in to ${session.label()}.`;
        return first ? `${signedIn}\n\n${guide(session)}` : `${signedIn} How to use this server: maconomy_guide.`;
      },
    }),
    tool(
      "maconomy_guide",
      "Returns how to use this server: the tools, how results are written, and this installation's own " +
        "instructions. sign_in returns it too; call this to read it again, e.g. when it is no longer in the " +
        "conversation. Does not sign in.",
      async () => {
        session.guideDelivered = true;
        return guide(session);
      },
      undefined,
      Annotations.readOnlyLocal,
    ),
    session.signIn.signOutTool(() => session.signOut()),
    session.signIn.whoamiTool(
      "the system and user, whether changes are allowed, and from the user's Maconomy environment their name, employee number, " +
        "e-mail, company, roles and groups",
      async () => toPrettyJson(await session.whoami()),
    ),

    tool(
      "maconomy_list_containers",
      "Finds containers on the Maconomy system by name. A system has a couple of thousand, " +
        'so a search is required. Long-text variants ("maconomylongtext:<name>") are not listed.',
      async (args) => {
        const body = (await (await session.client()).listContainers()).body;
        const all = isObject(body) ? body.containerNames : undefined;
        if (!isArray(all)) throw new Error("unexpected container list response");
        return matchContainers(
          all.map((n) => (isPrimitive(n) ? content(n) : undefined)).filter((n): n is string => n !== undefined),
          args.requireString("search"),
        );
      },
      schema((s) => {
        s.string("search", 'Part of a container name, e.g. "time" or "job"; several words find ' + "names containing any of them. Case-insensitive.", true);
      }),
    ),

    tool(
      "maconomy_describe_container",
      "Returns a container's specification, one line per field: its panes, fields with types " +
        "and attributes, foreign keys and actions. Use it to learn field names before filtering or changing " +
        "data. A large container has hundreds of fields: pass pane and/or search to get only those you need.",
      async (args) => {
        const container = args.requireString("container");
        const client = await session.client();
        const spec = SpecificationView.filter(await client.specificationJson(container, args.boolean("refresh") === true), args.string("pane"), args.string("search"));
        const text = args.boolean("raw") === true ? toPrettyJson(spec) : SpecificationView.renderWithin(container, spec, max);
        return truncate(text, "pass pane and search to get only the fields you need", max);
      },
      schema((s) => {
        s.string("container", 'Container name, e.g. "timeregistration", "jobheader", "employee".', true);
        s.string("pane", 'Only this pane, e.g. "card", "table" or "filter".');
        s.string("search", "Only the fields and foreign keys whose name or title contains one of these words, " + 'e.g. "job task". Case-insensitive.');
        s.boolean("raw", "true → the specification as JSON, links included (pane and search still apply). Default false.");
        s.boolean(
          "refresh",
          "true → fetch the specification again instead of the copy cached for this session, " + "e.g. after the container was changed and redeployed. Default false.",
        );
      }),
    ),

    tool(
      "maconomy_filter",
      "Searches a container's filter pane — the list used to find records — and returns matching rows.",
      async (args) => {
        const limit = args.int("limit") ?? 25;
        const client = await session.client();
        const response = await client.filter(
          args.requireString("container"),
          args.string("restriction"),
          args.strings("fields"),
          limit,
          args.int("offset") ?? 0,
          args.string("order_by"),
        );
        return render(response, { compact: compactOf(args), pageLimit: limit });
      },
      schema((s) => {
        s.string("container", "Container name.", true);
        s.string(
          "restriction",
          "Maconomy expression, e.g. 'customernumber = \"1001\" and not blocked', " +
            "'entrydate >= date(2026,1,1)', 'name1 like \"*acme*\"', \"jobinvoiceable = JobInvoiceableType'invoiceable\". " +
            "An enum value is its type, a quote and the value, with no closing quote: the type is the field's enum= in " +
            "maconomy_describe_container, the values those of maconomy_filter on its popup; 'nil' is blank. Not equal is !=, not <>.",
        );
        s.stringArray("fields", "Field names to return. Recommended: results get large otherwise.");
        s.integer("limit", "Maximum rows. Default 25; 0 returns all.");
        s.integer("offset", "Rows to skip, for paging. Default 0.");
        s.string("order_by", 'e.g. "jobnumber" or "jobnumber desc".');
        compactProp(s);
      }),
    ),

    tool(
      "maconomy_open_instance",
      "Opens a container instance — a server-side editing session — and returns its " + "instance_id for the other tools. Close it with maconomy_close_instance when done.",
      async (args) => {
        const container = args.requireString("container");
        const [id, response, unknown] = await (await session.client()).openInstance(container, args.obj("panes"));
        const extra: Record<string, string> = { instance_id: id, container };
        if (unknown.length > 0) extra["not in the specification, so not loaded or changeable"] = unknown.join(", ");
        return render(response, { extra, instance: id });
      },
      schema((s) => {
        s.string("container", "Container name.", true);
        s.obj(
          "panes",
          'Fields to load per pane, e.g. {"card": {"fields": ["jobnumber", "jobname"]}, ' +
            '"table": {"fields": ["taskname", "numberday1"]}}. Only these fields (and the keys) are ' +
            "returned and can be changed. A pane left out gets all its fields, which can be hundreds.",
        );
      }),
    ),

    tool(
      "maconomy_load_data",
      "Loads data into an open instance and returns its panes (card, table, …).",
      async (args) => {
        const k = args.obj("key");
        let key: Record<string, string> | undefined;
        if (k) {
          key = {};
          for (const [name, v] of Object.entries(k)) {
            if (!isPrimitive(v)) throw new Error(`key '${name}' must be a string, number or boolean`);
            key[name] = content(v)!;
          }
        }
        const response = await (await session.client()).loadData(args.requireString("instance_id"), key);
        return response.status === 204 ? noRecord(key) : render(response, { compact: compactOf(args), instance: args.string("instance_id") });
      },
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.obj(
          "key",
          'Primary key of the record to show, e.g. {"jobnumber": "10250001"}. Omit to load the ' +
            "default record — for some containers, such as time sheets, the current one.",
        );
        compactProp(s);
      }),
    ),

    tool(
      "maconomy_init_record",
      "Returns the default values Maconomy proposes for a new record in a pane. Saves nothing.",
      async (args) =>
        render(await (await session.client()).initRecord(args.requireString("instance_id"), args.requireString("pane"), args.string("row")), {
          instance: args.string("instance_id"),
        }),
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.string("pane", '"card", "table" or another pane name.', true);
        s.string("row", ROW_POSITION);
      }),
    ),

    tool(
      "maconomy_create_record",
      "Creates a record: a card record (a new entry) or a table row.",
      async (args) =>
        render(
          await (await session.client()).createRecord(
            args.requireString("instance_id"),
            args.requireString("pane"),
            requireData(args),
            args.string("row"),
            args.strings("accept_warnings"),
          ),
          { instance: args.string("instance_id") },
        ),
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.string("pane", '"card", "table" or another pane name.', true);
        s.obj(
          "data",
          'Field values, e.g. {"jobnumber": "10250001", "taskname": "100", "numberday2": 2, ' + '"description": "Workshop"}.',
          true,
        );
        s.string("row", ROW_POSITION);
        acceptWarnings(s);
      }),
      Annotations.write,
    ),

    tool(
      "maconomy_update_record",
      "Changes field values of an existing record. Send only the fields that change; they must have " + "been loaded (see maconomy_open_instance).",
      async (args) =>
        render(
          await (await session.client()).updateRecord(
            args.requireString("instance_id"),
            args.requireString("pane"),
            requireRow(args),
            requireData(args),
            args.strings("accept_warnings"),
          ),
          { instance: args.string("instance_id") },
        ),
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.string("pane", '"card", "table" or another pane name.', true);
        s.string("row", ROW_RECORD, true);
        s.obj("data", "Field values to set.", true);
        acceptWarnings(s);
      }),
      Annotations.write,
    ),

    tool(
      "maconomy_delete_record",
      "Deletes a record: a table row, or with the card and row 0 the whole entry, its lines included.",
      async (args) =>
        render(
          await (await session.client()).deleteRecord(args.requireString("instance_id"), args.requireString("pane"), requireRow(args), args.strings("accept_warnings")),
          { instance: args.string("instance_id") },
        ),
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.string("pane", '"card", "table" or another pane name.', true);
        s.string("row", ROW_RECORD, true);
        acceptWarnings(s);
      }),
      Annotations.write,
    ),

    tool(
      "maconomy_run_action",
      'Runs a container action on a record, e.g. "submittimesheet" or "approve". The actions a ' +
        'record offers now appear as "action:<name>" in its links in loaded data. "print" makes a PDF of the ' +
        'record and changes nothing. Files an action produces are listed as "file:" lines in the result' +
        (filesDir !== undefined ? "; get them with maconomy_download_file." : "."),
      async (args) => {
        const action = args.requireString("action").replace(/^action:/, "");
        const client = await session.client();
        return render(
          await client.runAction(
            args.requireString("instance_id"),
            args.requireString("pane"),
            requireRow(args),
            action,
            args.strings("accept_warnings"),
            await fileDrops(client, args.strings("files")),
            args.obj("arguments"),
          ),
          { instance: args.string("instance_id") },
        );
      },
      schema((s) => {
        s.string("instance_id", "From maconomy_open_instance.", true);
        s.string("pane", '"card", "table" or another pane name.', true);
        s.string("row", ROW_RECORD, true);
        s.string("action", 'Action name, with or without the "action:" prefix.', true);
        s.obj(
          "arguments",
          "The action's arguments, for an action that takes them (e.g. emailonaction, Send as Email), " +
            'sent as {"arguments": …}; this call then uses Containers API version 6.0 or later.',
        );
        filesProp(s);
        acceptWarnings(s);
      }),
      Annotations.write,
    ),

    ...(filesDir !== undefined ? fileTools(session, filesDir) : []),
    ...(config.analyzer ? analyzerTools({ client: () => session.client(), filesDir, maxResponseChars: max }) : []),
    ...analystboxTools(config.analystbox),

    tool(
      "maconomy_search_foreign_key",
      "Lists the values a field with a foreign key may take — what the web client's lookup shows — " +
        "e.g. the tasks of a time sheet line's job. The pane's foreign keys and the fields in them are in " +
        "maconomy_describe_container (foreignKeys, and a field's references). Run from a loaded record " +
        "(instance_id), the search uses the record's values, so it gives the values valid for that record.",
      async (args) => {
        const instance = args.string("instance_id");
        const client = await session.client();
        const container = args.string("container") ?? (instance !== undefined ? client.openInstances().get(instance) : undefined);
        if (container === undefined) throw new Error("pass container, or an instance_id this server has open");
        const limit = args.int("limit") ?? 25;
        const response = await client.searchForeignKey(
          container,
          args.requireString("pane"),
          args.requireString("foreign_key"),
          instance,
          args.string("row") ?? "0",
          args.obj("data"),
          args.string("restriction"),
          args.strings("fields"),
          limit,
        );
        return (await render(response, { compact: compactOf(args), pageLimit: limit, instance })) + (recordCount(response.body) === 0 ? `\n${EMPTY_SEARCH}` : "");
      },
      schema((s) => {
        s.string("container", "Container whose pane has the foreign key. Not needed with instance_id.");
        s.string("pane", '"card", "table" or "filter".', true);
        s.string("foreign_key", 'Foreign key name, e.g. "taskname_tasklistline".', true);
        s.string("instance_id", "An open instance with the record loaded. Without it, the filter pane's search is used.");
        s.string("row", "The record's row in the pane, as in the other tools. Default 0.");
        s.obj("data", 'Values not saved yet that the search should take into account, e.g. {"jobnumber": "10250001"}.');
        s.string("restriction", "Maconomy expression on the search results.");
        s.stringArray("fields", "Fields of the results to return.");
        s.integer("limit", "Maximum rows. Default 25; 0 returns all.");
        compactProp(s);
      }),
    ),

    tool(
      "maconomy_close_instance",
      "Closes an open instance and frees it on the server.",
      async (args) => {
        const id = args.requireString("instance_id");
        return render(await (await session.client()).closeInstance(id), { extra: { closed: id } });
      },
      schema((s) => s.string("instance_id", "From maconomy_open_instance.", true)),
    ),

    tool("maconomy_list_open_instances", "Lists the instances this server holds open, with their container names.", async () => {
      const open = [...(await session.client()).openInstances()];
      return open.length === 0 ? "(none)" : open.map(([id, c]) => `${id}  ${c}`).join("\n");
    }),

    tool(
      "maconomy_request",
      "Sends any request to the Maconomy REST API, for endpoints the other tools don't cover. " +
        "Authentication and the concurrency token of the instance in the path are added automatically.",
      async (args) => {
        const params: Record<string, string> = {};
        for (const [k, v] of Object.entries(args.obj("params") ?? {})) params[k] = isPrimitive(v) ? content(v)! : toJson(v);
        const headers = requestHeaders(args.obj("headers"));
        const client = await session.client();
        const { Accept: accept, "Content-Type": contentType, ...rest } = headers;
        return render(
          await client.request(args.requireString("method"), args.requireString("path"), {
            params,
            body: args.get("body"),
            accept: accept ?? client.mediaType,
            ...(contentType !== undefined ? { contentType } : {}),
            acceptWarnings: args.strings("accept_warnings"),
            fileCallbacks: await fileDrops(client, args.strings("files")),
            headers: rest,
          }),
          { raw: args.boolean("raw") === true },
        );
      },
      schema((s) => {
        s.string("method", "GET, POST, PUT or DELETE.", true);
        s.string("path", 'Relative to the REST root, e.g. "containers/<shortname>/jobheader/specification", ' + "or an absolute href from a response link.", true);
        s.obj("params", "Query parameters.");
        s.any("body", "JSON body.");
        s.boolean("raw", "true → the full response, links included.");
        s.obj(
          "headers",
          `Extra request headers, only these: ${REQUEST_HEADERS.join(", ")}, e.g. ` + '{"Accept-Language": "da"}. Accept and Content-Type replace the containers media type, e.g. ' +
            'a body of an API version above the configured one.',
        );
        filesProp(s);
        acceptWarnings(s);
      }),
      Annotations.write,
    ),
  ];
  return tools;
}

function isFile(f: string): boolean {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
}

/** The tools that use local files; only with a files folder ([Config.filesDir]). */
function fileTools(session: Session, dir: string): Tool[] {
  const max = session.config.maxResponseChars;
  return [
    tool(
      "maconomy_upload_file",
      `Uploads a file from the files folder (${dir}) to Maconomy and returns its file drop URL, for ` +
        "the files of an action that imports it. maconomy_run_action also takes the files themselves and " +
        "uploads them, so this is rarely needed. The file is sent to Maconomy: only upload files the user " +
        "asked you to.",
      async (args) => {
        const file = SavedFiles.inside(dir, args.requireString("path"));
        require(isFile(file), `no file at ${file}`);
        const location = await (await session.client()).uploadFile(file);
        return toPrettyJson({ file_drop: location, file, bytes: SavedFiles.sizeOf(file) });
      },
      schema((s) => s.string("path", "The file's name in the files folder, or its full path there.", true)),
      Annotations.write,
    ),

    tool(
      "maconomy_download_file",
      `Downloads a file a Maconomy result listed ("file:" lines) — e.g. the PDF of a print — into ` +
        `the files folder (${dir}). Returns the saved path; the content too when it is text (CSV, XML, …). ` +
        "Tell the user where the file is.",
      async (args) => {
        const url = args.requireString("url");
        const download = await (await session.client()).download(url);
        const saved = SavedFiles.save(dir, download, url, args.string("file_name"));
        const info: JsonObject = { saved };
        if (download.contentType !== undefined) info.type = download.contentType;
        info.bytes = SavedFiles.sizeOf(saved);
        const header = toPrettyJson(info);
        const text = SavedFiles.textOf(saved, download.contentType);
        if (text === undefined) return header;
        return truncate(`${header}\n--- content ---\n${text}`, "read it in parts with maconomy_read_file", max);
      },
      schema((s) => {
        s.string("url", "The file's url from a result.", true);
        s.string(
          "file_name",
          'Name to save it under, e.g. "Expense sheet 1042.pdf". Default: the server\'s ' + "name for it. An existing file is never overwritten.",
        );
      }),
    ),

    tool(
      "maconomy_read_file",
      `Reads a text file in the files folder (${dir}): a result saved because it was too long for ` +
        "one response (.tsv: field names in line 1), or a downloaded file. In parts — offset and limit are " +
        "lines — or only the lines containing search words, with their line numbers.",
      async (args) => {
        const search = args.string("search");
        return SavedFiles.read(
          SavedFiles.inside(dir, args.requireString("path")),
          args.int("offset") ?? 1,
          args.int("limit") ?? SavedFiles.DEFAULT_LINES,
          search !== undefined && search.trim() !== "" ? search : undefined,
          max,
        );
      },
      schema((s) => {
        s.string("path", "The file's name in the files folder, or its full path there.", true);
        s.integer("offset", "First line to read, 1-based. Default 1.");
        s.integer("limit", `Lines to read at most. Default ${SavedFiles.DEFAULT_LINES}.`);
        s.string("search", "Only lines containing one of these words, case-insensitive — e.g. a job number. " + "Line 1 (a table's field names) is always shown.");
      }),
      Annotations.readOnlyLocal,
    ),
  ];
}
