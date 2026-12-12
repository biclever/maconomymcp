/**
 * Maconomy's Analyzer: reports on its universes, which the web client builds and runs. Not part
 * of the documented REST API. What is done here follows the server's source (Maconomy 23.0:
 * `com.maconomy.webservices.roe`, `com.maconomy.lib.roe.rest`) and the web client's calls.
 *
 * This server reads report templates and saved reports, builds a selection (columns, grouping,
 * filters) and runs it as a template without saving it: `POST reports/{template}/template` with
 * a `streamingSelection`, so the server streams the rows as a file (tsv, csv or xlsx). A streamed
 * run never answers "still running": the server holds the request until the data flows.
 *
 * A run is kept on the server as a "report run" in `ReportCategory` (the only category the server
 * takes for reports), the user's own runs beside it. Ours gets a unique title; afterwards the run
 * with that title is read from the run list — its end state says whether the file is whole, since
 * a run that fails mid-way still ends the file normally — and deleted. Saving and every other
 * change to reports or runs is refused by the client ([analyzerRefusal]).
 */
import { randomUUID } from "node:crypto";
import { ArgumentError, require } from "./errors.js";
import { type Json, type JsonObject, arr, content, isArray, isObject, obj, text } from "./json.js";
import { ANALYZER_CATEGORY, type MaconomyClient, MaconomyError, charsetOf, decode, encode } from "./maconomyClient.js";
import * as SavedFiles from "./savedFiles.js";
import { cell } from "./tableView.js";
import { type Tool, schema, tool } from "./tools.js";

const MT = "application/vnd.deltek.maconomy.analyzer.";
const JSON_FALLBACK = "application/json; charset=utf-8";
const accept = (...types: string[]) => [...types.map((t) => `${t}; charset=utf-8`), JSON_FALLBACK].join(",");

export const MEDIA = {
  root: accept(MT + "root-v1+json"),
  templatesMenu: accept(MT + "reportsmenutemplate.menu-v1+json"),
  reportsMenu: accept(MT + "reports.menu-v1+json"),
  report: accept(MT + "report-v1+json"),
  runs: accept(MT + "report.runs-v1+json"),
  selection: MT + "report.selection-v1+json; charset=utf-8",
  /** What the web client accepts from a run, a streamed one included. */
  run:
    [
      MT + "report.mirdo.data-v2+json",
      MT + "report.refresh-v1+json",
      "application/vnd.com.deltek.maconomy.analyzer.report.cancelled-v1+json",
      "application/vnd.com.deltek.maconomy.analyzer.report.failed-v1+json",
      "application/vnd.ms-excel",
      "text/csv",
      "text/tab-separated-values",
    ]
      .map((t) => `${t}; charset=utf-8`)
      .join(",") +
    "," +
    JSON_FALLBACK,
};

/** The streaming formats (`McMirdoDataStreaming`): the id sent, and the media type the file comes as. */
export const FORMATS = {
  tsv: { mediaType: "text/tab-separated-values", extension: "tsv" },
  csv: { mediaType: "text/csv", extension: "csv" },
  xlsx: { mediaType: "application/vnd.ms-excel", extension: "xlsx" },
} as const;
export type Format = keyof typeof FORMATS;

/** A run's states (`McProperties.MeReportRunState`, lower-case in JSON); the last three end a run. */
const END_STATES = new Set(["finished", "failed", "cancelled"]);
/** How long a run that sent its file may take to be marked ended in the run list. */
const END_STATE_WAIT_MS = 30_000;

/** A template id or report id in a path: encoded, but `::` kept as the web client sends it. */
export function idSegment(id: string): string {
  return encode(id.trim()).replace(/%3A/gi, ":");
}

/** The object a JSON reference such as `#/definitions/columnDefinitions/0` points to in [root]. */
export function resolveRef(root: Json, ref: string): JsonObject | undefined {
  require(ref.startsWith("#/"), `unsupported reference ${ref}`);
  let v: Json | undefined = root;
  for (const part of ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (isArray(v)) v = v[Number(part)];
    else if (isObject(v)) v = v[part];
    else return undefined;
  }
  return isObject(v) ? v : undefined;
}

/** [o] itself, or what its `$ref` points to. */
function deref(root: Json, o: Json | undefined): JsonObject | undefined {
  if (!isObject(o)) return undefined;
  const ref = text(o, "$ref");
  return ref !== undefined ? resolveRef(root, ref) : o;
}

function wordsOf(search: string | undefined): string[] {
  return (search ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((w) => w !== "");
}

// ─── reports menus ──────────────────────────────────────────────────────────

export interface MenuEntry {
  folder: string;
  title: string;
  templateId: string;
  reportId?: string;
}

/** The reports in a menu response, with the folders they are in ("A / B"). */
export function menuEntries(menu: Json | undefined): MenuEntry[] {
  const out: MenuEntry[] = [];
  const walk = (v: Json | undefined, folder: string[]) => {
    if (isArray(v)) {
      for (const e of v) walk(e, folder);
      return;
    }
    if (!isObject(v)) return;
    const templateId = text(v, "reportTemplateId");
    if (templateId !== undefined) {
      const e: MenuEntry = { folder: folder.join(" / "), title: text(v, "title") ?? templateId, templateId };
      const reportId = text(v, "reportId");
      if (reportId !== undefined) e.reportId = reportId;
      out.push(e);
      return;
    }
    const inner = text(v, "type") === "folder" && text(v, "title") !== undefined ? [...folder, text(v, "title")!] : folder;
    for (const [k, x] of Object.entries(v)) if (k !== "links" && (isArray(x) || isObject(x))) walk(x, inner);
  };
  walk(menu, []);
  return out;
}

/** [entries] whose title, id or folder contains one of [search]'s words; all without one. */
export function matching(entries: MenuEntry[], search: string | undefined): MenuEntry[] {
  const words = wordsOf(search);
  if (words.length === 0) return entries;
  return entries.filter((e) => words.some((w) => `${e.folder} ${e.title} ${e.templateId}`.toLowerCase().includes(w)));
}

/** Templates by folder, then saved reports, one line each. */
export function renderMenus(templates: MenuEntry[], saved: MenuEntry[], search: string | undefined): string {
  const t = matching(templates, search);
  const s = matching(saved, search);
  const lines: string[] = [];
  const of = (n: number, all: number) => (wordsOf(search).length > 0 ? `${n} of ${all}` : `${n}`);
  lines.push(`Templates (${of(t.length, templates.length)}): template_id<TAB>title`);
  let folder: string | undefined;
  for (const e of t) {
    if (e.folder !== folder) {
      folder = e.folder;
      lines.push(`## ${folder || "(no folder)"}`);
    }
    lines.push(`${e.templateId}\t${e.title}`);
  }
  lines.push("", `Saved reports of this user (${of(s.length, saved.length)}): template_id<TAB>report_id<TAB>title`);
  for (const e of s) lines.push(`${e.templateId}\t${e.reportId ?? ""}\t${e.title}`);
  return lines.join("\n");
}

// ─── a report's columns ─────────────────────────────────────────────────────

export interface Column {
  id: string;
  title: string;
  /** string, enum, boolean, date, time, integer, real, amount */
  type: string;
  /** An enum's type name, e.g. entryaccounttypetype: a filter value needs it. */
  subType?: string;
  /** "key" (a dimension: one row per combination of key values) or "value" (summed over them). */
  kind: string;
  folder: string;
  /** Filter operators: functionId → number of values it takes. */
  operators: Map<string, number>;
  /** The popup container whose values an enum takes, e.g. popup_entryaccounttypetype. */
  values?: string;
}

/** The report's columns, in its folder order. */
export function columnsOf(spec: JsonObject): Column[] {
  const out: Column[] = [];
  const seen = new Set<string>();
  const add = (def: JsonObject | undefined, folder: string[]) => {
    const id = text(def, "qualifiedColumnId");
    if (def === undefined || id === undefined || seen.has(id)) return;
    seen.add(id);
    const operators = new Map<string, number>();
    for (const f of arr(deref(spec, def.functionGroupDefinition), "functionDefinitions") ?? []) {
      const fid = text(f, "functionId");
      const n = text(f, "numberOfArguments");
      if (fid !== undefined && n !== undefined) operators.set(fid, Number(n));
    }
    const c: Column = { id, title: text(def, "title") ?? "", type: text(def, "columnType") ?? "", kind: text(def, "type") ?? "", folder: folder.join(" / "), operators };
    const subType = text(def, "columnSubType");
    if (subType !== undefined) c.subType = subType;
    const popup = text(obj(deref(spec, def.popupDefinition), "data:enumvalues"), "href");
    const m = popup !== undefined ? /\/containers\/(?:v\d+\/)?[^/]+\/([^/]+)\/filter/.exec(popup) : null;
    if (m) c.values = m[1];
    out.push(c);
  };
  const walk = (elements: Json | undefined, folder: string[]) => {
    for (const e of isArray(elements) ? elements : []) {
      const el = deref(spec, e);
      if (el === undefined) continue;
      if (text(el, "type") === "folder") walk(el.columnGroupElements, [...folder, text(el, "title") ?? text(el, "groupName") ?? ""]);
      else if (text(el, "type") === "column") add(deref(spec, el.column), folder);
    }
  };
  walk(obj(obj(spec, "columnSelection"), "setup")?.columnGroupElements, []);
  // A column in the definitions but in no folder can still be selected.
  for (const def of arr(obj(spec, "definitions"), "columnDefinitions") ?? []) add(isObject(def) ? def : undefined, []);
  return out;
}

/** The formats the report can be run into, e.g. xlsx, csv, tsv. */
export function formatsOf(spec: JsonObject): string[] {
  return (arr(obj(obj(spec, "streamingSelection"), "setup"), "streamingFormats") ?? []).map((f) => text(f, "streamingId")).filter((f): f is string => f !== undefined);
}

export interface Filter {
  column: string;
  operator: string;
  values: Json[];
}

/** The filters of a selection or a saved report's spec. */
export function filtersOf(selection: JsonObject): Filter[] {
  const out: Filter[] = [];
  for (const g of arr(obj(obj(selection, "rowSelection"), "data"), "entryGroups") ?? []) {
    for (const e of arr(g, "entrys") ?? []) {
      for (const d of arr(e, "dynamicColumnEntries") ?? []) {
        const column = text(d, "qualifiedColumnId") ?? "?";
        for (const c of arr(d, "criterias") ?? []) {
          out.push({ column, operator: text(c, "functionId") ?? "?", values: (arr(c, "values") ?? []).map((v) => (isObject(v) ? (v.value ?? null) : v)) });
        }
      }
    }
  }
  return out;
}

/** A saved report's selection in words: its columns, grouped ones marked, and its filters. */
export function describeSelection(spec: JsonObject, columns: Column[]): string[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const name = (id: string) => (byId.get(id)?.title ? `${id} (${byId.get(id)!.title})` : id);
  const selected = arr(obj(obj(spec, "columnSelection"), "data"), "columnSelectionDataColumns") ?? [];
  const lines: string[] = [];
  if (selected.length > 0) {
    lines.push("columns: " + selected.map((c) => name(text(c, "qualifiedColumnId") ?? "?") + (isObject(c) && c.subTotal === true ? " [grouped]" : "")).join(", "));
  }
  for (const f of filtersOf(spec)) lines.push(`filter: ${name(f.column)} ${f.operator} ${f.values.map((v) => content(v) ?? "").join(" .. ")}`);
  return lines;
}

/**
 * The report's columns, one line each, under their folders, with how to filter them. With
 * [search], only the columns whose id, title or folder contains one of its words.
 */
export function describeReport(spec: JsonObject, search: string | undefined): string {
  const columns = columnsOf(spec);
  const words = wordsOf(search);
  const shown = words.length === 0 ? columns : columns.filter((c) => words.some((w) => `${c.id} ${c.title} ${c.folder}`.toLowerCase().includes(w)));
  const help = obj(spec, "help");
  const templateId = text(spec, "reportTemplateId") ?? "?";
  const reportId = text(spec, "reportId");
  const lines = [
    `report: ${text(help, "reportTitle") ?? text(help, "title") ?? templateId} — template_id ${templateId}` + (reportId !== undefined ? `, saved report ${reportId}` : ""),
  ];
  if (reportId !== undefined) lines.push(...describeSelection(spec, columns));
  const formats = formatsOf(spec);
  if (formats.length > 0) lines.push(`formats: ${formats.join(", ")}`);
  lines.push(
    `columns (${words.length > 0 ? `${shown.length} of ${columns.length} matching` : columns.length}): ` +
      "id<TAB>type<TAB>key|value<TAB>title<TAB>filter operators (values they take)",
  );
  let folder: string | undefined;
  for (const c of shown) {
    if (c.folder !== folder) {
      folder = c.folder;
      lines.push(`## ${folder || "(no folder)"}`);
    }
    const ops = [...c.operators].map(([f, n]) => (n === 1 ? f : `${f}(${n})`)).join(" ");
    lines.push(`${c.id}\t${c.type}\t${c.kind}\t${c.title}\t${ops}` + (c.values !== undefined ? `\tvalues: ${c.values}` : ""));
  }
  return lines.join("\n");
}

// ─── building a selection ───────────────────────────────────────────────────

export interface SelectionInput {
  /** Column ids in the order wanted. */
  columns?: string[];
  /** Columns to group by (subtotal): each must be among [columns]. */
  groupBy?: string[];
  filters?: Filter[];
  /** Replaces columns, groupBy and filters: a selection as the web client sends it. */
  raw?: JsonObject;
  title: string;
}

/**
 * A filter value as the server parses it (`McJacksonDeserializationUtils.toDataValue`): a JSON
 * boolean for boolean, a JSON integer for integer and amount (in hundredths), a JSON number for
 * real, a string for string, date (yyyy-mm-dd) and time, and for enum the literal name with the
 * enum's type as subType. Numbers and booleans given as text are converted; anything else is refused.
 * The server takes an enum's value name or its title, in any case, and answers 400 to an unknown
 * one; but `nil`, the blank value, it takes and ignores: `eq nil` returns every row. So nil is
 * refused here — blanks are `isempty`.
 */
export function filterValue(c: Column, v: Json): JsonObject {
  const bad = (what: string) => new ArgumentError(`column ${c.id} (${c.type}) takes ${what}; got ${JSON.stringify(content(v) ?? v)}`);
  const s = content(v);
  switch (c.type) {
    case "boolean":
      if (s === "true" || s === "false") return { value: s === "true", type: "boolean" };
      throw bad("true or false");
    case "integer":
    case "amount": {
      if (s === undefined || !/^-?\d+$/.test(s.trim())) throw bad(c.type === "amount" ? "a whole number of hundredths, e.g. 250000 for 2,500.00" : "a whole number");
      const n = Number(s.trim());
      if (!Number.isSafeInteger(n)) throw bad("a whole number within range");
      return { value: n, type: c.type };
    }
    case "real": {
      if (s === undefined || s.trim() === "" || !Number.isFinite(Number(s))) throw bad("a number");
      return { value: Number(s), type: "real" };
    }
    case "date":
      if (s === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad('a date as "2026-01-31"');
      return { value: s, type: "date" };
    case "time":
    case "string":
      if (typeof v !== "string") throw bad("text");
      return { value: v, type: c.type };
    case "enum":
      if (typeof v !== "string") throw bad(`a value name from ${c.values ?? "its popup container"}`);
      if (v.trim().toLowerCase() === "nil") {
        throw new ArgumentError(
          `column ${c.id}: "nil", the blank value, can't be a filter value — the server ignores such a filter and returns every row. ` +
            "For blank values use the operator isempty, for non-blank isnotempty (both without values).",
        );
      }
      require(c.subType !== undefined, `column ${c.id} is an enum without a subtype in the report specification`);
      return { value: v, type: "enum", subType: c.subType };
    default:
      throw new ArgumentError(`column ${c.id} has type '${c.type}', which this server can't filter on`);
  }
}

/**
 * The selection to run: [input]'s columns and filters, each defaulting to the saved report's
 * ([base]) when given. Columns, operators and values are checked against [spec].
 */
export function buildSelection(spec: JsonObject, base: JsonObject | undefined, input: SelectionInput): JsonObject {
  if (input.raw !== undefined) {
    const raw = structuredClone(input.raw);
    require(isObject(raw.columnSelection), "selection needs columnSelection (with data.columnSelectionDataColumns)");
    return raw;
  }
  const columns = columnsOf(spec);
  const byId = new Map(columns.map((c) => [c.id.toLowerCase(), c]));
  const column = (id: string): Column => {
    const c = byId.get(id.trim().toLowerCase());
    if (c === undefined) {
      const last = id.trim().toLowerCase().split(".").pop() ?? "";
      const near = columns.filter((x) => last !== "" && x.id.toLowerCase().includes(last)).slice(0, 8);
      throw new ArgumentError(
        `the report has no column '${id}'` + (near.length > 0 ? `; similar: ${near.map((x) => x.id).join(", ")}` : "") + ". analyzer_report lists its columns.",
      );
    }
    return c;
  };

  let selected: JsonObject[];
  if (input.columns !== undefined && input.columns.length > 0) {
    const grouped = new Set((input.groupBy ?? []).map((g) => column(g).id));
    const ids = input.columns.map((id) => column(id).id);
    for (const g of grouped) require(ids.includes(g), `group_by column '${g}' must be one of the columns`);
    selected = ids.map((id) => ({ qualifiedColumnId: id, subTotal: grouped.has(id) }));
  } else {
    require(base !== undefined, "columns is required: the column ids to show (analyzer_report lists them)");
    selected = (arr(obj(obj(base, "columnSelection"), "data"), "columnSelectionDataColumns") ?? []).filter(isObject).map((c) => ({ ...c }));
    require(selected.length > 0, "the saved report has no columns; pass columns");
    if (input.groupBy !== undefined) {
      const grouped = new Set(input.groupBy.map((g) => column(g).id));
      for (const c of selected) c.subTotal = grouped.has(text(c, "qualifiedColumnId") ?? "");
    }
  }

  let rowSelection: JsonObject;
  if (input.filters !== undefined) {
    // One entry per column: criteria on one column are alternatives (or), columns all apply (and).
    const perColumn = new Map<string, JsonObject[]>();
    for (const f of input.filters) {
      const c = column(f.column);
      const op = f.operator.trim().toLowerCase();
      const n = c.operators.get(op);
      require(n !== undefined, `column ${c.id} can't be filtered with '${f.operator}'; its operators: ${[...c.operators.keys()].join(", ") || "none"}`);
      require(f.values.length === n, `'${op}' takes ${n} value${n === 1 ? "" : "s"}, ${f.values.length} given (column ${c.id})`);
      const criteria = perColumn.get(c.id) ?? [];
      criteria.push({ functionId: op, values: f.values.map((v) => filterValue(c, v)) });
      perColumn.set(c.id, criteria);
    }
    const entries = [...perColumn].map(([id, criterias]) => ({ qualifiedColumnId: id, criterias }));
    rowSelection = { data: { entryGroups: [{ entryGroupName: "", entrys: entries.length > 0 ? [{ type: "dynamiccolumn", dynamicColumnEntries: entries }] : [] }] } };
  } else {
    const saved = obj(obj(base, "rowSelection"), "data");
    rowSelection = { data: saved !== undefined ? structuredClone(saved) : { entryGroups: [{ entryGroupName: "", entrys: [] }] } };
  }
  return { columnSelection: { data: { columnSelectionDataColumns: selected, reportLayout: { title: input.title } } }, rowSelection };
}

/** The column ids a selection shows, in order. */
export function selectedColumns(selection: JsonObject): string[] {
  return (arr(obj(obj(selection, "columnSelection"), "data"), "columnSelectionDataColumns") ?? []).map((c) => text(c, "qualifiedColumnId") ?? "");
}

// ─── reading a run's file ───────────────────────────────────────────────────

/**
 * The records of a file Apache Commons CSV wrote (`CSVFormat.TDF` for tsv, `DEFAULT` for csv):
 * fields split at [delimiter], a field that starts with `"` is quoted — it may hold the delimiter,
 * line breaks and `""` for a quote — and records end at `\n` or `\r\n`.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let i = 0;
  const n = text.length;
  if (n === 0) return records;
  for (;;) {
    let field = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        require(i < n, "the report file ends inside a quoted field");
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else field += text[i++];
      }
    } else {
      while (i < n && text[i] !== delimiter && text[i] !== "\n" && text[i] !== "\r") field += text[i++];
    }
    record.push(field);
    if (i >= n) {
      records.push(record);
      return records;
    }
    if (text[i] === delimiter) {
      i++;
      continue;
    }
    require(text[i] === "\n" || text[i] === "\r", `unexpected character after a quoted field in the report file at ${i}`);
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    records.push(record);
    record = [];
    if (i >= n) return records;
  }
}

/**
 * [headings] with the blank ones named from the selected columns' [titles]. The server gives some
 * columns no title (amount columns); its headings follow the selection's order, so a blank is
 * filled only when every other heading is the title of the column at its position.
 */
export function fillHeadings(headings: string[], titles: string[]): string[] {
  if (headings.length !== titles.length) return headings;
  if (!headings.every((h, i) => h === "" || h === titles[i])) return headings;
  return headings.map((h, i) => (h === "" ? titles[i] : h));
}

/** The selected columns' titles, for [fillHeadings]. */
export function titlesOf(spec: JsonObject, ids: string[]): string[] {
  const byId = new Map(columnsOf(spec).map((c) => [c.id, c.title]));
  return ids.map((id) => byId.get(id) ?? "");
}

// ─── calls ──────────────────────────────────────────────────────────────────

export interface RunResult {
  bytes: Buffer;
  contentType: string;
  /** The run's end state on the server: finished. */
  state: string;
  /** What became of the run on the server: "deleted", or why not. */
  cleanup: string;
  seconds: number;
}

interface RunEntry {
  state: string;
  links: JsonObject;
}

/** The Analyzer of one signed-in client: its calls, and the report specifications it fetched. */
export class Analyzer {
  private readonly specs = new Map<string, JsonObject>();
  private root: JsonObject | undefined;

  constructor(private readonly client: MaconomyClient) {}

  private base(): string {
    return `analyzer/${encode(this.client.shortname)}`;
  }

  /** The Analyzer root: its links and the server's limits, e.g. streamingRunMaxNoOfRecords. */
  async limits(): Promise<JsonObject> {
    if (this.root === undefined) {
      const r = await this.client.request("GET", this.base(), { accept: MEDIA.root });
      require(isObject(r.body), "the Analyzer root is not a JSON object");
      this.root = r.body;
    }
    return this.root;
  }

  async menus(): Promise<{ templates: MenuEntry[]; saved: MenuEntry[] }> {
    const templates = await this.client.request("GET", `${this.base()}/reportmenus/reportsmenutemplate`, { params: { allowstringeq: "false" }, accept: MEDIA.templatesMenu });
    const saved = await this.client.request("GET", `${this.base()}/reportmenus/reportsmenu`, { accept: MEDIA.reportsMenu });
    return { templates: menuEntries(templates.body), saved: menuEntries(saved.body) };
  }

  /** A template's specification, or a saved report's ([reportId]): fetched once per sign-in. */
  async spec(templateId: string, reportId?: string, refresh = false): Promise<JsonObject> {
    const key = `${templateId.trim().toLowerCase()}/${reportId?.trim() ?? ""}`;
    if (refresh) this.specs.delete(key);
    const cached = this.specs.get(key);
    if (cached) return cached;
    if (reportId !== undefined) require(/^[0-9]+$/.test(reportId.trim()), `report_id is a number, e.g. "1"; got '${reportId}'`);
    const path = `${this.base()}/reports/${idSegment(templateId)}` + (reportId !== undefined ? `/${reportId.trim()}` : "");
    const response = await this.client.request("GET", path, { params: { allowstringeq: "false" }, accept: MEDIA.report });
    require(isObject(response.body), `the specification of report ${templateId} is not a JSON object`);
    this.specs.set(key, response.body);
    return response.body;
  }

  /**
   * Runs [selection] on [templateId] into a [format] file, without saving the report. The
   * connection may stay silent for [waitSeconds] — until the server sends the first rows. The file
   * counts only when the run ended "finished"; the run is deleted afterwards, cancelled first if
   * it still runs (e.g. when this side gave up waiting).
   */
  async run(templateId: string, selection: JsonObject, format: Format, fileName: string, waitSeconds: number): Promise<RunResult> {
    const started = Date.now();
    const title = `maconomymcp ${randomUUID()}`;
    const body: JsonObject = {
      ...selection,
      streamingSelection: {
        data: { streamingId: format, fileName, includeReportTitles: true, includeReportSubTotals: false, includeReportGrandTotal: false },
      },
    };
    let file: { bytes: Buffer; contentType: string } | undefined;
    let failure: unknown;
    try {
      const response = await this.client.request("POST", `${this.base()}/reports/${idSegment(templateId)}/template`, {
        params: { allowstringeq: "false", categoryid: ANALYZER_CATEGORY, reporttitle: title },
        body,
        contentType: MEDIA.selection,
        accept: MEDIA.run,
        binary: true,
        timeoutMs: waitSeconds * 1000,
      });
      const type = (response.contentType ?? "").split(";")[0].trim().toLowerCase();
      if (type !== FORMATS[format].mediaType) {
        throw new MaconomyError(response.status, `the server answered the run with '${response.contentType ?? "no content type"}' instead of a ${format} file`, undefined);
      }
      file = { bytes: response.bytes ?? Buffer.alloc(0), contentType: response.contentType ?? type };
    } catch (e) {
      failure = e;
    }
    const { state, cleanup } = await this.endRun(title, file !== undefined);
    if (failure === undefined && state !== "finished") {
      failure = new MaconomyError(
        0,
        state === "none"
          ? "the server kept no record of the run, so whether its file is whole can't be told"
          : `the run ended '${state}' on the server, so its file is not whole`,
        undefined,
      );
    }
    if (failure !== undefined) {
      if (failure instanceof Error) failure.message += ` (The run on the server: ${cleanup}.)`;
      throw failure;
    }
    return { ...file!, state, cleanup, seconds: Math.round((Date.now() - started) / 100) / 10 };
  }

  /** This run's entry in the run list — found by its unique [title] — or undefined. */
  private async findRun(title: string): Promise<RunEntry | undefined> {
    const runs = await this.client.request("GET", `${this.base()}/reportruns`, { params: { categoryid: ANALYZER_CATEGORY }, accept: MEDIA.runs });
    const ours = (arr(runs.body, "reportruns") ?? []).filter(
      (r) => isObject(r) && text(r, "reportTitle") === title && text(r, "categoryId") === ANALYZER_CATEGORY && text(r, "reportTemplateId") !== undefined,
    );
    require(ours.length <= 1, `${ours.length} runs carry this run's unique title ${title}`);
    const r = ours[0];
    if (!isObject(r)) return undefined;
    return { state: text(r, "reportRunState") ?? "", links: obj(r, "links") ?? {} };
  }

  /**
   * Waits for the run titled [title] to reach an end state — cancelling it first when it still
   * runs and [received] is false (nothing more will be read) — and deletes it. Returns its end
   * state ("none" when the server kept no run) and what became of it.
   */
  private async endRun(title: string, received: boolean): Promise<{ state: string; cleanup: string }> {
    try {
      let run = await this.findRun(title);
      if (run === undefined) return { state: "none", cleanup: "none kept" };
      if (!END_STATES.has(run.state) && !received) {
        const cancel = text(obj(run.links, "action:cancelreportrun"), "href");
        if (cancel !== undefined) await this.client.request("POST", cancel, { accept: MEDIA.runs, ownAnalyzerRun: true });
      }
      const deadline = Date.now() + END_STATE_WAIT_MS;
      while (run !== undefined && !END_STATES.has(run.state) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        run = await this.findRun(title);
      }
      if (run === undefined) return { state: "none", cleanup: "none kept" };
      if (!END_STATES.has(run.state)) return { state: run.state, cleanup: `not deleted: still '${run.state}' after ${END_STATE_WAIT_MS / 1000} s` };
      const del = text(obj(run.links, "action:deletereportrun"), "href");
      if (del === undefined) return { state: run.state, cleanup: "not deleted: the server offers no delete for it" };
      await this.client.request("POST", del, { accept: MEDIA.runs, ownAnalyzerRun: true });
      return { state: run.state, cleanup: "deleted" };
    } catch (e) {
      return { state: "unknown", cleanup: `not deleted (${e instanceof Error ? e.message : String(e)})` };
    }
  }
}

const analyzers = new WeakMap<MaconomyClient, Analyzer>();

/** The [Analyzer] of [client], made on first use: its cache lives as long as the sign-in. */
export function analyzerOf(client: MaconomyClient): Analyzer {
  let a = analyzers.get(client);
  if (a === undefined) {
    a = new Analyzer(client);
    analyzers.set(client, a);
  }
  return a;
}

// ─── tools ──────────────────────────────────────────────────────────────────

/** Lines of a run's rows shown in the tool result. */
export const PREVIEW_LINES = 30;
/** Default seconds a run may take before the first rows arrive. */
export const DEFAULT_WAIT_SECONDS = 300;

export interface AnalyzerToolsOptions {
  client: () => Promise<MaconomyClient>;
  filesDir: string | undefined;
  maxResponseChars: number;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** The filters argument: [{column, operator, values}]. */
export function filtersArg(v: Json | undefined): Filter[] | undefined {
  if (v === undefined || v === null) return undefined;
  require(isArray(v), "filters must be an array of {column, operator, values}");
  return v.map((f, i) => {
    require(isObject(f), `filters[${i}] must be an object {column, operator, values}`);
    const column = text(f, "column");
    const operator = text(f, "operator");
    require(column !== undefined && operator !== undefined, `filters[${i}] needs column and operator`);
    const values = f.values === undefined || f.values === null ? [] : isArray(f.values) ? f.values : [f.values];
    return { column, operator, values };
  });
}

function cut(textOut: string, narrow: string, max: number): string {
  if (textOut.length <= max) return textOut;
  const end = textOut.lastIndexOf("\n", max);
  const at = end > 0 ? end : max;
  return textOut.slice(0, at) + `\n... [truncated, ${textOut.length - at} more characters. Narrow the request: ${narrow}]`;
}

/** The Analyzer tools: reports, a report's columns, and running one without saving it. */
export function analyzerTools(o: AnalyzerToolsOptions): Tool[] {
  const max = o.maxResponseChars;
  const analyzer = async () => analyzerOf(await o.client());
  const formatNames = Object.keys(FORMATS).join(", ");
  return [
    tool(
      "analyzer_reports",
      "Lists Maconomy Analyzer reports: the templates — one per universe report, e.g. G/L entries or job " +
        "analysis — and the reports this user saved. A report is run from a template (or a saved report) " +
        "with analyzer_run; analyzer_report shows its columns.",
      async (args) => {
        const { templates, saved } = await (await analyzer()).menus();
        return cut(renderMenus(templates, saved, args.string("search")), "pass search", max);
      },
      schema((s) => {
        s.string("search", 'Only reports whose title, id or folder contains one of these words, e.g. "job entries". Case-insensitive.');
      }),
    ),

    tool(
      "analyzer_report",
      "Describes an Analyzer report: its columns, one line each under their folders — id, type, key or " +
        "value, title, and the filter operators each takes; an enum column names the popup container its " +
        "values come from. For a saved report also its columns and filters. A report has hundreds of " +
        "columns: pass search.",
      async (args) => {
        const spec = await (await analyzer()).spec(args.requireString("template_id"), args.string("report_id"), args.boolean("refresh") === true);
        return cut(describeReport(spec, args.string("search")), "pass search to get only the columns you need", max);
      },
      schema((s) => {
        s.string("template_id", 'The template, e.g. "Analyzer::FinanceEntries" (analyzer_reports lists them).', true);
        s.string("report_id", 'A saved report of that template, e.g. "1": shows its selection too.');
        s.string("search", 'Only the columns whose id, title or folder contains one of these words, e.g. "account date amount".');
        s.boolean("refresh", "true → fetch the report again instead of the copy cached for this session.");
      }),
    ),

    tool(
      "analyzer_run",
      "Runs an Analyzer report — a template with the columns, grouping and filters given here, or a saved " +
        "report, changed by them — and returns its rows. The report is never saved: it runs as the web " +
        "client runs an unsaved report, and the run the server keeps is deleted afterwards. The report has " +
        "one row per combination of its key columns' values; its value columns are summed over the rest. " +
        (o.filesDir !== undefined
          ? `The rows are saved as a file in the files folder (${o.filesDir}); the result shows the first ${PREVIEW_LINES}. ` +
            "Read the rest with maconomy_read_file. "
          : "Without a files folder (MACONOMY_FILES_DIR) the rows come in the result, cut at its size limit, and csv and xlsx are not possible. ") +
        "Amounts come in currency units with two decimals (-600.00), unlike the containers; in filters they " +
        "are whole hundredths, as in the containers. Dates are yyyy-mm-dd.",
      async (args) => {
        const a = await analyzer();
        const templateId = args.requireString("template_id");
        const reportId = args.string("report_id");
        const format = (args.string("format") ?? "tsv").toLowerCase() as Format;
        require(format in FORMATS, `format must be one of ${formatNames}`);
        require(format === "tsv" || o.filesDir !== undefined, `${format} needs the files folder: set MACONOMY_FILES_DIR in the server configuration`);
        const spec = await a.spec(templateId);
        const offered = formatsOf(spec);
        require(offered.includes(format), `report ${templateId} can't be run into ${format}; it offers ${offered.join(", ") || "no file formats"}`);
        const base = reportId !== undefined ? await a.spec(templateId, reportId) : undefined;
        const reportTitle = text(obj(spec, "help"), "reportTitle") ?? templateId;
        const title = args.string("file_name") ?? reportTitle;
        // A file name, not a path: "G/L Entries" must not lose "G/".
        const fileStem = title.replace(/[\\/]/g, "-");
        const input: SelectionInput = { title, columns: args.strings("columns") };
        if (args.get("group_by") !== undefined) input.groupBy = args.strings("group_by");
        const filters = filtersArg(args.get("filters"));
        if (filters !== undefined) input.filters = filters;
        const raw = args.obj("selection");
        if (raw !== undefined) input.raw = raw;
        const selection = buildSelection(spec, base, input);
        const wait = args.int("wait_seconds") ?? DEFAULT_WAIT_SECONDS;
        require(wait >= 10 && wait <= 3600, "wait_seconds is between 10 and 3600");
        const limit = content((await a.limits()).streamingRunMaxNoOfRecords);
        const result = await a.run(templateId, selection, format, title, wait);

        const head = [
          `report: ${reportTitle} (${templateId}${reportId !== undefined ? `, from saved report ${reportId}` : ""}), not saved`,
          `took: ${result.seconds} s; the run on the server: ${result.cleanup}`,
        ];
        if (format !== "tsv") {
          const saved = SavedFiles.save(o.filesDir!, { bytes: result.bytes, contentType: result.contentType }, "", `${fileStem}-${stamp()}.${FORMATS[format].extension}`);
          return [...head, `saved: ${saved} (${SavedFiles.sizeOf(saved)} bytes). Tell the user where the file is.`].join("\n");
        }
        const records = parseDelimited(decode(result.bytes, charsetOf(result.contentType)), "\t");
        require(records.length > 0, "the report file has no heading line");
        const headings = fillHeadings(records[0], titlesOf(spec, selectedColumns(selection)));
        const rows = records.slice(1);
        head.push(`rows: ${rows.length}`);
        if (limit !== undefined && rows.length >= Number(limit)) {
          head.push(`WARNING: the server stops a run at ${limit} records (streamingRunMaxNoOfRecords), so these rows are cut. Narrow the report.`);
        }
        const lines = [headings, ...rows].map((r) => r.map((v) => cell(v)).join("\t"));
        if (o.filesDir === undefined) return cut([...head, "--- rows ---", ...lines].join("\n"), "add filters or fewer columns, or set MACONOMY_FILES_DIR", max);
        const saved = SavedFiles.saveTable(o.filesDir, `${fileStem}-${stamp()}`, lines);
        head.push(`saved: ${saved}`);
        const shown = lines.slice(0, PREVIEW_LINES + 1);
        const more = lines.length - shown.length;
        return cut(
          [...head, `--- first ${shown.length - 1} rows ---`, ...shown, ...(more > 0 ? [`… ${more} more rows in the file; read them with maconomy_read_file`] : [])].join("\n"),
          "read the file with maconomy_read_file",
          max,
        );
      },
      schema((s) => {
        s.string("template_id", 'The template, e.g. "Analyzer::FinanceEntries".', true);
        s.string("report_id", "Start from this saved report of the template: its columns and filters apply unless given here.");
        s.stringArray("columns", 'Column ids to show, in order (analyzer_report lists them), e.g. ["account.accountnumber", "entry.balancebase"]. Required without report_id.');
        s.stringArray(
          "group_by",
          "Columns among columns to group by, as the web client's subtotal: the rows come sorted by them, without subtotal lines. " +
            "An empty list removes a saved report's grouping.",
        );
        s.property(
          "filters",
          "array",
          "Filters: {column, operator, values}. Filters on different columns all apply; several on one column are alternatives. " +
            "The operators a column takes are in analyzer_report; inrange takes two values (from, to), isempty none. Values: " +
            'dates "2026-01-31", amounts whole hundredths (250000 is 2,500.00), enums the value name from the column\'s popup ' +
            'container (maconomy_filter on it) — blanks are isempty, not "nil". E.g. [{"column": "entryinformation.entrydate", "operator": "inrange", ' +
            '"values": ["2026-01-01", "2026-12-31"]}]. An empty list removes a saved report\'s filters.',
          false,
          {
            items: {
              type: "object",
              properties: { column: { type: "string" }, operator: { type: "string" }, values: { type: "array", items: {} } },
              required: ["column", "operator"],
            },
          },
        );
        s.obj("selection", "Only when columns, group_by and filters can't say it: the selection JSON as the web client sends it (columnSelection, rowSelection). Replaces them.");
        s.string(
          "format",
          `${formatNames}. Default tsv: use it unless the user asks for another format. ` +
            "Only tsv names the blank headings the server gives some amount columns." +
            (o.filesDir !== undefined ? " csv or xlsx for the user to open; their rows are not shown." : ""),
        );
        s.string("file_name", "Name for the file and the report's title. Default: the report's title.");
        s.integer("wait_seconds", `How long to wait for the report's first rows, 10–3600. Default ${DEFAULT_WAIT_SECONDS}.`);
      }),
    ),
  ];
}
