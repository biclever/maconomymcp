/**
 * Thin client for the Maconomy Containers REST API.
 *
 * Handles what every call needs and an LLM should not have to think about: authentication (a
 * basic login at the login endpoint that asks for a reconnect token, then only the token; a fresh
 * login when it expires), the per-instance `Maconomy-Concurrency-Control` token, and which
 * container an open instance belongs to.
 *
 * All URL shapes are in [ENDPOINTS], so a Maconomy version that differs is fixed in one place.
 */
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { ArgumentError, require } from "./errors.js";
import { type HttpResponse, type HttpTransport, type Headers, rawPath, splitUrl } from "./http.js";
import { type Json, type JsonObject, arr, content, isArray, isObject, isPrimitive, obj, parseJson, text, toJson } from "./json.js";
import { logger as makeLogger } from "./log.js";

/** A file a response points to (`Link: <url>; rel=file; type=…`). */
export interface FileLink {
  url: string;
  type?: string;
}

/** A downloaded file; [fileName] as the server suggested it, if it did. */
export interface Download {
  bytes: Buffer;
  contentType?: string;
  fileName?: string;
}

/**
 * [concurrency] is the response's concurrency token, if it sent one. [warnings] are the warnings
 * Maconomy raised and that were accepted, [notifications] its notifications, both as plain text.
 * [files] are the files the call produced, e.g. a print's PDF, for [download].
 */
export interface MaconomyResponse {
  status: number;
  body: Json | undefined;
  concurrency?: string;
  warnings: string[];
  notifications: string[];
  files: FileLink[];
  /** The response's Content-Type and Location headers, when it sent them. */
  contentType?: string;
  location?: string;
  /** The body as received; with [RequestOptions.binary] the only form of it ([body] is undefined). */
  bytes?: Buffer;
}

/**
 * [warnings] is set when Maconomy stopped at a warning that needs the user's acceptance. [files]
 * are files the failed call still produced, e.g. an import's log.
 */
export class MaconomyError extends Error {
  override name = "MaconomyError";
  constructor(
    readonly status: number,
    message: string,
    readonly body: Json | undefined,
    readonly warnings: string[] = [],
    readonly files: FileLink[] = [],
  ) {
    super(`HTTP ${status}: ${message}`);
  }
}

export class ReadOnlyError extends Error {
  override name = "ReadOnlyError";
}

export interface RequestOptions {
  params?: Record<string, string>;
  body?: Json;
  concurrencyToken?: string;
  accept?: string;
  acceptWarnings?: string[];
  fileCallbacks?: string[];
  headers?: Record<string, string>;
  /** The body's media type; default the containers media type. */
  contentType?: string;
  /** Keep a successful response's body as bytes only, e.g. a file: it is not parsed as JSON. */
  binary?: boolean;
  /** How long the connection may stay silent; default the client's timeout. */
  timeoutMs?: number;
  /** Internal, never from a tool's arguments: the Analyzer cancelling or deleting its own run ([analyzerRefusal]). */
  ownAnalyzerRun?: boolean;
}

export interface ClientOptions {
  /** The REST root, ending in `/maconomy-api`. */
  baseUrl: string;
  shortname: string;
  username: string;
  password: string;
  apiVersion: string;
  readOnly: boolean;
  http: HttpTransport;
  timeoutMs?: number;
  /** What to do to allow changes; ends the message of a [ReadOnlyError]. */
  readOnlyHint?: string;
}

const log = makeLogger("MaconomyClient");

export const READ_ONLY_HINT = "Set MACONOMY_READ_ONLY=false in the MCP server configuration to allow changes.";

/** Paths relative to the REST root (…/maconomy-api). */
/** The containers media type of an action with arguments on a client below 6.0 ([MaconomyClient.runAction]). */
export const ACTION_ARGUMENTS_MEDIA_TYPE = "application/vnd.deltek.maconomy.containers+json; version=6.0";

export const ENDPOINTS: Record<string, string> = {
  login: "auth/{shortname}/login",
  // The authentication root: a login endpoint in every version, the only one before 2.1.
  auth: "auth/{shortname}",
  containers: "containers/{shortname}",
  environment: "environment/{shortname}",
  specification: "containers/{shortname}/{container}/specification",
  filter: "containers/{shortname}/{container}/filter",
  instances: "containers/{shortname}/{container}/instances",
  instance: "containers/{shortname}/{container}/instances/{instance}",
  // {selector} is `any` or `key1=value1;key2=value2`
  data: "containers/{shortname}/{container}/instances/{instance}/data;{selector}",
  pane: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}",
  record: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}/{row}",
  // Until API version 8.0 an init creates a resource under inits/; from 8.0 it is transient.
  inits: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}/inits",
  init: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}/init",
  action: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}/{row}/action;name={action}",
  print: "containers/{shortname}/{container}/instances/{instance}/data/panes/{pane}/{row}/print",
  "filedrop.new": "filedrop/{shortname}/new",
};

/**
 * Version 1 is `GET ?variables=…`. Unversioned, current servers pick 2.x, which refuses GET (405)
 * and wants a POST body whose format isn't documented to us.
 */
export const ENVIRONMENT_MEDIA_TYPE = "application/vnd.deltek.maconomy.environment+json; version=1.0";
export const AUTH_MEDIA_TYPE = "application/vnd.deltek.maconomy.authentication+json; version=3.0";
/** Unversioned, so the server answers in its own version (2.0 on Fondia D01). */
export const AUTH_ROOT_MEDIA_TYPE = "application/vnd.deltek.maconomy.authentication+json";
export const CONCURRENCY_HEADER = "Maconomy-Concurrency-Control";
export const RECONNECT_HEADER = "Maconomy-Reconnect";
export const WARNING_CALLBACK_HEADER = "Maconomy-Warning-Callback";
export const WARNING_HEADER = "Maconomy-Warning";
export const NOTIFICATION_HEADER = "Maconomy-Notification";
export const FILE_CALLBACK_HEADER = "Maconomy-File-Callback";
export const FILEDROP_MEDIA_TYPE = "application/vnd.deltek.maconomy.filedrop+json; version=2.0";

/** Longest file text put into an error message. */
export const MAX_INLINE_FILE = 20_000;

const INSTANCE = /\/instances\/([^/;?]+)/;
const INSTANCE_END = /\/instances\/[^/;?]+$/;
const FIND_CONTAINER = /\/containers\/[^/]+\/find_[^/;?]+/;
/** An existing record: a 0-based row, in a tree table a dot index such as `0.2.1` (guide: Record Positions). */
const RECORD = /^(0|[1-9][0-9]*)([.](0|[1-9][0-9]*))*$/;
/** A position for a new record: as [RECORD], and the last index may be `end`. */
const POSITION = /^((0|[1-9][0-9]*)[.])*(0|end|[1-9][0-9]*)$/;
const INSTANCE_STATE = /\/instances\/[^/;?]+\/(data[;/]|fields$|configuration$)/;
const READ_POST =
  /(\/instances\/?$|\/data(;[^/]*)?$|\/data\/refresh$|\/filter$|\/search(;[^/]*)?(\/[^/]*)?$|\/inits?$|\/fields$|\/configuration$|\/data\/panes\/[^/]+\/\d+\/print$)/;
const SECRET_HEADERS = [RECONNECT_HEADER, "Set-Cookie"];

/**
 * The category of Analyzer runs: the server takes only `ReportCategory` and `ChartCategory`
 * (`McRoeIdUtils`), and the web client runs reports under `ReportCategory`.
 */
export const ANALYZER_CATEGORY = "ReportCategory";
/**
 * The Analyzer (Universe reports), the first segment under the REST root — not a container that
 * happens to be named so. Undocumented: from the web client's calls.
 */
const ANALYZER_ROOT = "(^/?|/maconomy-api/)analyzer/[^/]+";
const ANALYZER = new RegExp(ANALYZER_ROOT + "(/|$)");
/** Runs and previews of a template or saved report: they read data and save no report. */
const ANALYZER_READ_POST = new RegExp(ANALYZER_ROOT + "/reports/[^/]+/(template|templatepreview|saved/[^/]+|savedpreview/[^/]+)$");
/** Cancelling or deleting one template run (`McReportRunResources`: both POST). */
const ANALYZER_RUN_ACTION = new RegExp(ANALYZER_ROOT + `/reportruns/[^/]+/template/${ANALYZER_CATEGORY}/[^/]+/(cancelreportrun|deletereportrun)$`);

/**
 * Why a call to the Analyzer is refused, or undefined when it is allowed: reading, running and
 * previewing reports. Saving a report (`POST reports/{template}` or `…/{reportId}`), importing one,
 * changing the reports menus and every change to runs is refused whether or not the server runs
 * read-only: this server never saves or changes reports. The one exception is [ownRun]: the
 * Analyzer code cancelling or deleting the run it just made, found by its unique title — runs share
 * the category with the user's own, so a path alone can't tell whose run it is.
 */
export function analyzerRefusal(method: string, path: string, ownRun = false): string | undefined {
  const verb = method.toUpperCase();
  const p = path.split("?")[0].replace(/\/+$/, "");
  if (!ANALYZER.test(p) || verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return undefined;
  if (verb === "POST" && ANALYZER_READ_POST.test(p)) return undefined;
  if (ownRun && verb === "POST" && ANALYZER_RUN_ACTION.test(p)) return undefined;
  return (
    `${verb} ${p} would save or change Analyzer reports or runs, which this server never does: it only reads ` +
    "reports and runs them without saving. To keep a report, the user saves it in the Maconomy web client."
  );
}

/** [row] checked as the dot index of an existing record. */
export function record(row: string): string {
  const r = row.trim();
  require(RECORD.test(r), `row '${row}' is not a record: a 0-based row (the card is 0), or in a tree table a dot index such as 0.2`);
  return r;
}

/**
 * True if Maconomy wants the instance's concurrency token: on calls that use or change the
 * instance state. It refuses the token on reading the plain data resource and on GETs.
 */
export function needsConcurrencyToken(method: string, path: string): boolean {
  return method.toUpperCase() !== "GET" && INSTANCE_STATE.test(path.replace(/\/+$/, ""));
}

/**
 * True if the call can change data. Opening an instance, loading data into it, searching,
 * filtering, printing a record and asking for a new record's defaults are POSTs that change
 * nothing; closing an instance only frees server state.
 */
export function isMutating(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return false;
  const p = path.split("?")[0].replace(/\/+$/, "");
  // Cancelling or deleting a run changes no data; whether it may be sent at all is [analyzerRefusal]'s.
  if (ANALYZER.test(p)) return analyzerRefusal(verb, p, true) !== undefined;
  if (verb === "POST" && READ_POST.test(p)) return false;
  if (verb === "DELETE" && INSTANCE_END.test(p)) return false;
  return true;
}

/**
 * Forgives the usual near-misses for the REST root: a bare server address gets `/maconomy-api`,
 * and anything after `/maconomy-api` (a pasted request URL) is dropped.
 */
export function normalizeUrl(url: string): string {
  const u = url.trim().replace(/\/+$/, "");
  const i = u.toLowerCase().indexOf("/maconomy-api");
  if (u === "") return u;
  if (i >= 0) return u.slice(0, i + "/maconomy-api".length);
  if (/^https?:\/\/[^/\s]+$/i.test(u)) return `${u}/maconomy-api`;
  return u;
}

/** Percent-encodes everything but RFC 3986 unreserved characters (spaces as %20). */
export function encode(s: string): string {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-._~]/.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** "jobnumber, entrydate desc" → [{"field":"jobnumber"},{"field":"entrydate","ascending":false}]. */
export function orderByJson(orderBy: string): Json[] {
  return orderBy
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .map((term) => {
      const parts = term.split(/\s+/);
      const o: JsonObject = { field: parts[0] };
      if (parts[1]?.toLowerCase() === "desc") o.ascending = false;
      return o;
    });
}

/**
 * The instance configuration's panes with every data pane of [spec] given fields: those in
 * [panes], or else all of the pane's fields.
 */
export function withAllFields(spec: JsonObject, panes: JsonObject): JsonObject {
  const specPanes = obj(spec, "panes");
  if (!specPanes) return panes;
  const result: JsonObject = { ...panes };
  for (const [name, p] of Object.entries(specPanes)) {
    if (name === "filter") continue;
    const given = obj(panes, name);
    if (given && "fields" in given) continue;
    const f = isObject(p) ? p.fields : undefined;
    const fields = isObject(f) ? Object.keys(f) : isArray(f) ? f.map((x) => text(x, "name")).filter((x): x is string => x !== undefined) : [];
    if (fields.length === 0) continue;
    result[name] = { ...(given ?? {}), fields };
  }
  return result;
}

/**
 * The fields [panes] names that the panes of [spec] don't have, as "pane.field": Maconomy refuses
 * them from API version 6.0 ("Invalid field name") and, at least on 5.0, opens the instance anyway.
 * A pane the specification doesn't have is left to Maconomy.
 */
export function unknownFields(spec: JsonObject, panes: JsonObject): string[] {
  const specPanes = obj(spec, "panes");
  if (!specPanes) return [];
  const out: string[] = [];
  for (const [name, given] of Object.entries(panes)) {
    const p = Object.entries(specPanes).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    if (!isObject(p) || !isObject(given)) continue;
    const f = p.fields;
    const known = new Set(
      (isObject(f) ? Object.keys(f) : isArray(f) ? f.map((x) => text(x, "name")).filter((x): x is string => x !== undefined) : []).map((x) => x.toLowerCase()),
    );
    if (known.size === 0) continue;
    for (const x of arr(given, "fields") ?? []) {
      const field = isPrimitive(x) ? content(x) : undefined;
      if (field !== undefined && !known.has(field.toLowerCase())) out.push(`${name}.${field}`);
    }
  }
  return out;
}

function foreignKeyNamed(keys: Json, name: string): JsonObject | undefined {
  if (isObject(keys)) {
    const e = Object.entries(keys).find(([k]) => k.toLowerCase() === name.toLowerCase());
    return e && isObject(e[1]) ? e[1] : undefined;
  }
  if (isArray(keys)) return keys.filter(isObject).find((k) => text(k, "name")?.toLowerCase() === name.toLowerCase());
  return undefined;
}

function foreignKeyNames(keys: Json): string[] {
  if (isObject(keys)) return Object.keys(keys);
  if (isArray(keys)) return keys.map((k) => text(k, "name")).filter((x): x is string => x !== undefined);
  return [];
}

function linkNames(links: Json | undefined): Set<string> {
  if (isObject(links)) return new Set(Object.keys(links));
  if (isArray(links)) return new Set(links.map((l) => text(l, "rel")).filter((x): x is string => x !== undefined));
  return new Set();
}

/** " (error id …, field card.jobnumber row 0)" from an error response, or "". */
function errorDetails(o: JsonObject): string {
  const focus = obj(o, "focus");
  const parts: string[] = [];
  const id = text(o, "errorId");
  if (id !== undefined) parts.push(`error id ${id}`);
  if (focus) {
    const field = [text(focus, "paneName"), text(focus, "fieldName")].filter((x) => x !== undefined).join(".");
    if (field !== "") {
      const row = text(focus, "rowNumber");
      parts.push(`field ${field}` + (row !== undefined ? ` row ${row}` : ""));
    }
  }
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/** All values of a header; Maconomy may also join them with commas, which it escapes in the texts. */
function headerValues(response: HttpResponse, name: string): string[] {
  return response
    .all(name)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** The `rel=file` targets of `Link` header values: `<url>; rel=file; type=application/pdf`. */
export function fileLinks(values: string[]): FileLink[] {
  const out: FileLink[] = [];
  for (const m of values.join(",").matchAll(/<([^>]*)>([^<]*)/g)) {
    const params = new Map<string, string>();
    for (const p of m[2].split(";")) {
      const eq = p.indexOf("=");
      if (eq < 0) continue;
      let v = p.slice(eq + 1).trim().replace(/,+$/, "").trim();
      if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      params.set(p.slice(0, eq).trim().toLowerCase(), v);
    }
    if (params.get("rel")?.split(" ").includes("file")) {
      const link: FileLink = { url: m[1].trim() };
      const type = params.get("type");
      if (type !== undefined) link.type = type;
      out.push(link);
    }
  }
  return out;
}

/** Whether a content type is text that can be shown. */
export function isText(type: string | undefined): boolean {
  const t = (type ?? "").toLowerCase();
  return ["text/", "csv", "xml", "json"].some((x) => t.includes(x));
}

/** `attachment; filename="…"`, plus an RFC 5987 `filename*` when the name is not plain ASCII. */
export function contentDisposition(name: string): string {
  const ascii = [...name].map((c) => (c.length === 1 && c.charCodeAt(0) >= 32 && c.charCodeAt(0) <= 126 && c !== '"' && c !== "\\" ? c : "_")).join("");
  return `attachment; filename="${ascii}"` + (ascii === name ? "" : `; filename*=UTF-8''${encode(name)}`);
}

/** Percent-decodes [s] to bytes and reads them in [charset]. */
function percentDecode(s: string, charset: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of Buffer.from(s[i], "utf8")) bytes.push(b);
    }
  }
  return decode(Buffer.from(bytes), charset);
}

/** The file name in a `Content-Disposition` header, `filename*` preferred. */
export function dispositionFileName(header: string): string | undefined {
  const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    let v = star[1].trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    const q = v.indexOf("''");
    if (q >= 0) return percentDecode(v.slice(q + 2), v.slice(0, q) || "utf-8");
  }
  const m = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  if (!m) return undefined;
  const name = m[2] !== undefined && m[2] !== "" ? m[2] : m[1].trim();
  return name.trim() === "" ? undefined : name;
}

/** The charset of a `Content-Type`; UTF-8 when it names none or one Node does not know. */
export function charsetOf(contentType: string | undefined): string {
  const m = contentType ? /charset\s*=\s*"?([^;"\s]+)/i.exec(contentType) : null;
  if (m) {
    try {
      new TextDecoder(m[1]);
      return m[1];
    } catch {
      // unknown charset
    }
  }
  return "utf-8";
}

export function decode(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const ENTITIES: [string, string][] = [
  ["&quot;", '"'],
  ["&apos;", "'"],
  ["&comma;", ","],
  ["&lt;", "<"],
  ["&gt;", ">"],
];

/** A warning or notification header value as text: unquoted, HTML entities resolved. */
export function unescapeWarning(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  s = s.replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)));
  for (const [entity, c] of ENTITIES) s = s.split(entity).join(c);
  return s.split("&amp;").join("&");
}

/** The header value Maconomy would send [text] in (§5.6.1 of the web services guide). */
export function escapeWarning(text: string): string {
  let out = '"';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += "&quot;";
    else if (ch === "&") out += "&amp;";
    else if (ch === "'") out += "&apos;";
    else if (ch === ",") out += "&comma;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (c < 32 || c > 126) out += `&#x${c.toString(16)};`;
    else out += ch;
  }
  return out + '"';
}

function instanceId(body: Json | undefined): string | undefined {
  if (!isObject(body)) return undefined;
  const meta = obj(body, "meta");
  for (const key of ["containerInstanceId", "instanceId", "id"]) {
    const v = text(meta, key) ?? text(body, key);
    if (v !== undefined) return v;
  }
  // Fall back to the instance id in a link.
  const links = obj(body, "links");
  if (!links) return undefined;
  for (const link of Object.values(links)) {
    const href = text(link, "href");
    const m = href !== undefined ? INSTANCE.exec(href) : null;
    if (m) return m[1];
  }
  return undefined;
}

export class MaconomyClient {
  readonly baseUrl: string;
  readonly shortname: string;
  readonly username: string;
  readonly readOnly: boolean;
  /** The containers media type, with the configured API version. */
  readonly mediaType: string;

  private readonly password: string;
  private readonly http: HttpTransport;
  private readonly timeoutMs: number;
  private readonly readOnlyHint: string;
  /** Major version of the containers API; no version asks for the server's latest. */
  private readonly version: number;

  private reconnectToken: string | undefined;
  /** Set when the login endpoint rejected the credentials; see [login]. */
  private loginRejected: MaconomyError | undefined;
  /** A log-on in progress, so concurrent calls share it. */
  private loggingIn: Promise<string> | undefined;
  private readonly concurrency = new Map<string, string>();
  private readonly instanceContainer = new Map<string, string>();
  /** Per instance, per pane: the link relations of the last data response, e.g. `action:init-row`. */
  private readonly paneLinks = new Map<string, Map<string, Set<string>>>();
  private readonly specifications = new Map<string, JsonObject>();
  /** Per instance, per pane: the fields it was opened with, to explain "sliced out" errors. */
  private readonly instanceFields = new Map<string, Map<string, string[]>>();
  /** Warning text → the header value Maconomy sent it in, which is what accepting it must repeat. */
  private readonly warningHeaders = new Map<string, string>();

  constructor(o: ClientOptions) {
    this.baseUrl = o.baseUrl;
    this.shortname = o.shortname;
    this.username = o.username;
    this.password = o.password;
    this.readOnly = o.readOnly;
    this.http = o.http;
    this.timeoutMs = o.timeoutMs ?? 60_000;
    this.readOnlyHint = o.readOnlyHint ?? READ_ONLY_HINT;
    const v = o.apiVersion.trim();
    this.mediaType = v === "" ? "application/json" : `application/vnd.deltek.maconomy.containers+json; version=${v}`;
    this.version = v === "" ? Number.MAX_SAFE_INTEGER : Number.isInteger(Number(v.split(".")[0])) && v.split(".")[0] !== "" ? Number(v.split(".")[0]) : 5;
  }

  /** "user @ shortname on url", for messages. */
  get label(): string {
    return `${this.username} @ ${this.shortname} on ${this.baseUrl}`;
  }

  // ─── core ───────────────────────────────────────────────────────────────

  /**
   * Sends a request. [path] is relative to the API root (a leading `maconomy-api/` is dropped) or
   * an absolute href from a response link. The concurrency token of the instance in the path is
   * added and updated automatically; [concurrencyToken] overrides it.
   *
   * A call that changes data stops at the first warning Maconomy raises instead of accepting it
   * silently, unless the warning is in [acceptWarnings]: the error then carries the warnings, for
   * the user to accept.
   */
  async request(method: string, path: string, o: RequestOptions = {}): Promise<MaconomyResponse> {
    const verb = method.toUpperCase();
    // Judged on the URL that is sent, not on the text given: what the server sees decides.
    const url = this.url(path, o.params ?? {});
    const p = rawPath(url);
    const mutating = isMutating(verb, p);
    const refusal = analyzerRefusal(verb, p, o.ownAnalyzerRun === true);
    if (refusal !== undefined) throw new ReadOnlyError(refusal);
    if (this.readOnly && mutating) {
      throw new ReadOnlyError(`${verb} ${path} would change data, but this server runs read-only. ${this.readOnlyHint}`);
    }
    const instance = INSTANCE.exec(p)?.[1];

    const headers: Headers = [];
    // Maconomy wants the token on requests that use the instance state and answers 400 to it anywhere else.
    const token = o.concurrencyToken ?? (instance !== undefined && needsConcurrencyToken(verb, p) ? this.concurrency.get(instance) : undefined);
    if (token !== undefined) headers.push([CONCURRENCY_HEADER, token]);
    if (mutating) {
      // Maconomy's default accepts every warning ("Budgets exist. Delete anyway?") unseen.
      headers.push([WARNING_CALLBACK_HEADER, "reject-but"]);
      for (const w of o.acceptWarnings ?? []) headers.push([WARNING_HEADER, this.warningHeaders.get(w) ?? escapeWarning(w)]);
    }
    // Files an application action consumes: file drops, uploaded first (guide §5.5.9).
    for (const f of o.fileCallbacks ?? []) headers.push([FILE_CALLBACK_HEADER, `<${f}>`]);
    for (const [k, v] of Object.entries(o.headers ?? {})) headers.push([k, v]);
    // No Content-Type without a body: Maconomy rejects an empty JSON entity as malformed.
    let body: Buffer | undefined;
    if (o.body !== undefined) {
      headers.push(["Content-Type", o.contentType ?? this.mediaType]);
      body = Buffer.from(toJson(o.body), "utf8");
    }
    const response = await this.exchange(url, verb, o.accept ?? this.mediaType, headers, body, o.timeoutMs);

    const newToken = response.first(CONCURRENCY_HEADER);
    if (instance !== undefined && newToken !== undefined) this.concurrency.set(instance, newToken);

    // An error is parsed even from a binary call: it is Maconomy's JSON message, not the file.
    const parsed = o.binary && response.status < 400 ? undefined : this.parse(response);
    const warnings = headerValues(response, WARNING_HEADER).map((raw) => {
      const t = unescapeWarning(raw);
      this.warningHeaders.set(t, raw);
      return t;
    });
    const notifications = headerValues(response, NOTIFICATION_HEADER).map(unescapeWarning);
    const status = response.status;
    const files = fileLinks(response.all("Link"));
    if (status >= 400) {
      if (log.debugEnabled) {
        // Without the session token and cookies: a log file must not let anyone take over the session.
        const shown = response.headers.filter(([k]) => !SECRET_HEADERS.some((s) => s.toLowerCase() === k.toLowerCase()));
        log.debug(`${verb} ${url} → ${status}\n${JSON.stringify(shown)}\n${toJson(parsed)}`);
      }
      const eo = isObject(parsed) ? parsed : undefined;
      const message =
        (eo && (text(eo, "errorMessage") ?? text(eo, "message"))) ?? (status === 401 ? "Not authorized — wrong user name or password?" : "request failed");
      const warning = status === 422 && mutating && warnings.length > 0 && text(eo, "errorSeverity") === "warning";
      let explained: string;
      if (warning) {
        explained =
          "Maconomy stopped at a warning; nothing was changed. Warnings: " +
          warnings.map((w) => `"${w}"`).join("; ") +
          ". Show them to the user word for word. Only if " +
          "the user accepts them, repeat the same call with accept_warnings set to exactly these texts, in this order.";
      } else if (status === 409 && (o.acceptWarnings ?? []).length > 0) {
        explained = `${message} — the accepted warnings no longer match what Maconomy raises. Repeat the call without accept_warnings to see the current ones.`;
      } else if (status === 409) {
        explained =
          `${message} — the record changed since it was loaded, or, after an action ` +
          "such as approve, the instance still holds the previous record. Load it again " +
          "(maconomy_load_data), or open a new instance, and retry.";
      } else if (status === 403 && FIND_CONTAINER.test(p)) {
        explained =
          `${message} — find_* containers ` +
          "are usually closed to the REST API (an access rule, the default). Use the main container's " +
          "filter instead, e.g. jobs, employees, tasklists, entities, locations.";
      } else if (status === 404 && instance !== undefined && this.instanceContainer.has(instance)) {
        explained =
          `${message} — if the ` +
          "instance itself is gone (instances expire after some idle minutes or with a new session), " +
          "open a new one with maconomy_open_instance and load the record again.";
      } else {
        explained = message + (eo ? errorDetails(eo) : "");
      }
      explained += notifications.map((n) => `\nNotification: ${n}`).join("") + (await this.filesOfFailure(files));
      throw new MaconomyError(status, explained, parsed, warning ? warnings : [], files);
    }
    if (verb === "DELETE" && instance !== undefined && INSTANCE_END.test(p)) this.forget(instance);
    if (instance !== undefined) this.rememberPaneLinks(instance, parsed);
    const result: MaconomyResponse = { status, body: parsed, warnings, notifications, files, bytes: response.body };
    if (newToken !== undefined) result.concurrency = newToken;
    const contentType = response.first("Content-Type");
    if (contentType !== undefined) result.contentType = contentType;
    const location = response.first("Location");
    if (location !== undefined) result.location = location;
    return result;
  }

  /**
   * The files a failed call produced, for its error message: a text file — an import's log, which
   * holds why it failed — inline, any other as a link to download.
   */
  private async filesOfFailure(files: FileLink[]): Promise<string> {
    let out = "";
    for (const f of files) {
      const link = `\nFile: ${f.url}` + (f.type !== undefined ? ` (${f.type})` : "");
      let t: string | undefined;
      if (isText(f.type)) {
        try {
          const d = await this.download(f.url);
          t = decode(d.bytes, charsetOf(d.contentType));
        } catch {
          t = undefined;
        }
      }
      if (t === undefined) out += link;
      else if (t.length <= MAX_INLINE_FILE) out += `${link}:\n${t}`;
      else out += `${link}, its first ${MAX_INLINE_FILE} characters:\n${t.slice(0, MAX_INLINE_FILE)}`;
    }
    return out;
  }

  /**
   * Sends a request with the reconnect token, logging on first when there is none and again,
   * once, when it expired. Keeps the token the response renews.
   */
  private async exchange(url: string, verb: string, accept: string, headers: Headers, body?: Buffer, timeoutMs?: number): Promise<HttpResponse> {
    const send = async () =>
      this.http.send({
        method: verb,
        url,
        headers: [["Accept", accept], ["Authorization", `X-Reconnect ${this.reconnectToken ?? (await this.login())}`], ...headers],
        body,
        timeoutMs: timeoutMs ?? this.timeoutMs,
      });
    let response = await send();
    if (response.status === 401 && this.reconnectToken !== undefined) {
      // The reconnect token expired: log on again with the password, once.
      this.reconnectToken = undefined;
      response = await send();
    }
    const renewed = response.first(RECONNECT_HEADER);
    if (renewed !== undefined) this.reconnectToken = renewed;
    return response;
  }

  /** The response body as JSON; text that is not JSON as a string; undefined when empty. */
  private parse(response: HttpResponse): Json | undefined {
    const t = decode(response.body, charsetOf(response.first("Content-Type")));
    if (t.trim() === "") return undefined;
    try {
      return parseJson(t);
    } catch {
      return t;
    }
  }

  /** The error for a failed file drop call, with Maconomy's message when it sent one. */
  private failure(response: HttpResponse, what: string): MaconomyError {
    const parsed = this.parse(response);
    const eo = isObject(parsed) ? parsed : undefined;
    const message = (eo && (text(eo, "errorMessage") ?? text(eo, "message"))) ?? what;
    return new MaconomyError(response.status, message + (eo ? errorDetails(eo) : ""), parsed);
  }

  /** Which actions each pane offered in the last data response, e.g. whether new rows take a position. */
  private rememberPaneLinks(instance: string, body: Json | undefined): void {
    const panes = obj(body, "panes");
    if (!panes) return;
    this.paneLinks.set(instance, new Map(Object.entries(panes).map(([name, p]) => [name, linkNames(isObject(p) ? p.links : undefined)])));
  }

  /**
   * Logs on at the login endpoint — the only one that takes the password — and returns the
   * reconnect token every other endpoint needs. A rejected password is never sent again by this
   * client: repeated failures lock the Maconomy account.
   *
   * `auth/{shortname}/login` exists from authentication version 2.1. Older servers (2.0) answer it
   * with 406 or 404; then the log-on goes once to the authentication root, unversioned, which is a
   * login endpoint in every version. A 401/403 is never followed by a second attempt.
   */
  private login(): Promise<string> {
    if (this.reconnectToken !== undefined) return Promise.resolve(this.reconnectToken);
    if (this.loginRejected) return Promise.reject(this.loginRejected);
    this.loggingIn ??= this.doLogin().finally(() => {
      this.loggingIn = undefined;
    });
    return this.loggingIn;
  }

  private async doLogin(): Promise<string> {
    const credentials = Buffer.from(`${this.username}:${this.password}`, "utf8").toString("base64");
    const send = (url: string, accept: string) =>
      this.http.send({
        method: "GET",
        url,
        headers: [
          ["Accept", accept],
          ["Authorization", `Basic ${credentials}`],
          ["Maconomy-Authentication", "X-Reconnect"],
        ],
        timeoutMs: this.timeoutMs,
      });

    let url = this.url(this.path("login"), {});
    let accept = AUTH_MEDIA_TYPE;
    let response = await send(url, accept);
    if (response.status === 406 || response.status === 404) {
      url = this.url(this.path("auth"), {});
      accept = AUTH_ROOT_MEDIA_TYPE;
      response = await send(url, accept);
    }
    const status = response.status;
    const token = response.first(RECONNECT_HEADER);
    if (status >= 200 && status <= 299 && token !== undefined) {
      this.reconnectToken = token;
      return token;
    }
    const bodyText = decode(response.body, charsetOf(response.first("Content-Type")));
    let parsed: Json | undefined;
    if (bodyText.trim() !== "") {
      try {
        parsed = parseJson(bodyText);
      } catch {
        parsed = undefined;
      }
    }
    const detail = text(parsed, "errorMessage");
    const message =
      status === 401 || status === 403
        ? `Maconomy rejected the log-on of ${this.label}` +
          (detail !== undefined ? `: ${detail}` : "") +
          ". It is not retried, so the account does not get locked — check the user name and password."
        : status >= 200 && status <= 299
          ? `the login response holds no ${RECONNECT_HEADER} token`
          : status === 406
            ? `login failed: the server does not accept authentication media type "${accept}" at ${url}`
            : `login failed at ${url} (Accept: ${accept})` + (detail !== undefined ? `: ${detail}` : "");
    const e = new MaconomyError(status, message, parsed);
    if (status === 401 || status === 403) this.loginRejected = e;
    throw e;
  }

  /**
   * The URL for [path]: relative to the REST root, or an absolute href from a response link. Every
   * URL is on the signed-in system, so the reconnect token goes nowhere else: an absolute URL on
   * another host is rebased onto the REST root when it is a Maconomy API URL (behind a proxy
   * Maconomy's own links name its internal address), and refused otherwise. A fragment (`#…`) or
   * a dot segment is refused: the URL sent would not be the path the read-only check judged.
   */
  private url(path: string, params: Record<string, string>): string {
    require(!path.includes("#"), `'#' is not allowed in a path: ${path}`);
    const base = /^https?:\/\//i.test(path)
      ? this.onSystem(path)
      : this.baseUrl + "/" + path.replace(/^\/+/, "").replace(/^maconomy-api\//, "");
    require(
      !rawPath(base).split("/").some((seg) => /^(\.|%2e){1,2}(;.*)?$/i.test(seg)),
      `'.' and '..' are not allowed as path segments: ${path}`,
    );
    const entries = Object.entries(params);
    if (entries.length === 0) return base;
    const query = entries.map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&");
    return base + (base.includes("?") ? "&" : "?") + query;
  }

  /** [url] when it is under the REST root; a Maconomy API URL elsewhere rebased onto it; else refused. */
  private onSystem(url: string): string {
    const u = splitUrl(url);
    const root = splitUrl(this.baseUrl);
    const rootPath = root.path.replace(/\/+$/, "");
    if (u.origin.toLowerCase() === root.origin.toLowerCase() && (u.path === rootPath || u.path.startsWith(rootPath + "/"))) return url;
    const i = url.toLowerCase().indexOf("/maconomy-api/");
    require(i >= 0, `${url} is not on the signed-in system (${this.baseUrl}): give a path relative to the REST root`);
    return this.baseUrl + "/" + url.slice(i + "/maconomy-api/".length);
  }

  private forget(instance: string): void {
    this.concurrency.delete(instance);
    this.instanceContainer.delete(instance);
    this.paneLinks.delete(instance);
    this.instanceFields.delete(instance);
  }

  // ─── operations ─────────────────────────────────────────────────────────

  private path(name: string, parts: Record<string, string> = {}): string {
    let p = ENDPOINTS[name].replace("{shortname}", encode(this.shortname));
    for (const [key, value] of Object.entries(parts)) {
      p = p.split(`{${key}}`).join(key === "selector" ? value : encode(value));
    }
    return p;
  }

  private containerOf(instance: string): string {
    const c = this.instanceContainer.get(instance);
    if (c === undefined) {
      throw new Error(
        `Unknown instance '${instance}'. Open one with maconomy_open_instance first ` +
          "(instances are forgotten when the server restarts or you sign out).",
      );
    }
    return c;
  }

  openInstances(): Map<string, string> {
    return new Map(this.instanceContainer);
  }

  /**
   * Checks the URL, shortname and credentials: logs on (a wrong URL or shortname gets 404 at the
   * login endpoint, wrong credentials 401), then lists the containers.
   */
  async verify(): Promise<void> {
    try {
      await this.login();
      await this.listContainers();
    } catch (e) {
      if (!(e instanceof MaconomyError) || e.status !== 404) throw e;
      throw new MaconomyError(
        404,
        `no Maconomy REST API at ${this.baseUrl} for shortname '${this.shortname}' — the System URL must be ` +
          "the REST root, e.g. https://host/maconomy-api, and the shortname must match",
        e.body,
      );
    }
  }

  listContainers(): Promise<MaconomyResponse> {
    return this.request("GET", this.path("containers"));
  }

  /**
   * Values from the signed-in user's environment, e.g. `user.info.EmployeeNumber`. Maconomy fails
   * the whole request when one variable does not resolve.
   */
  environment(variables: string[]): Promise<MaconomyResponse> {
    return this.request("GET", this.path("environment"), { params: { variables: variables.join(",") }, accept: ENVIRONMENT_MEDIA_TYPE });
  }

  specification(container: string): Promise<MaconomyResponse> {
    return this.request("GET", this.path("specification", { container }));
  }

  filter(container: string, restriction: string | undefined, fields: string[], limit: number, offset: number, orderBy: string | undefined) {
    // The filter takes its parameters as a JSON body on a POST.
    const body: JsonObject = { limit, offset };
    if (restriction !== undefined) body.restriction = restriction;
    if (fields.length > 0) body.fields = fields;
    if (orderBy !== undefined && orderBy.trim() !== "") body.orderBy = orderByJson(orderBy);
    return this.request("POST", this.path("filter", { container }), { body });
  }

  /**
   * The container's specification, fetched once per sign-in; [refresh] fetches it again, e.g.
   * after the container was changed and redeployed.
   */
  async specificationJson(container: string, refresh = false): Promise<JsonObject> {
    const key = container.toLowerCase();
    if (refresh) this.specifications.delete(key);
    const cached = this.specifications.get(key);
    if (cached) return cached;
    const body = (await this.specification(container)).body;
    if (!isObject(body)) throw new MaconomyError(200, `the specification of '${container}' is not a JSON object`, undefined);
    this.specifications.set(key, body);
    return body;
  }

  /**
   * Opens an instance and returns its id with the response. A data pane that [panes] gives no
   * `fields` for gets all of its fields: Maconomy otherwise returns only the key fields and
   * refuses updates to any other. The third value lists the fields of [panes] the specification
   * doesn't have ([unknownFields]).
   */
  async openInstance(container: string, panes: JsonObject | undefined): Promise<[string, MaconomyResponse, string[]]> {
    const spec = await this.specificationJson(container);
    const configured = withAllFields(spec, panes ?? {});
    const response = await this.request("POST", this.path("instances", { container }), { body: { panes: configured } });
    const id = instanceId(response.body);
    if (id === undefined) throw new MaconomyError(response.status, "the response holds no container instance id", response.body);
    this.instanceContainer.set(id, container);
    this.instanceFields.set(
      id,
      new Map(
        Object.entries(configured).map(([name, p]) => [
          name,
          (arr(p, "fields") ?? []).map((f) => (isPrimitive(f) ? content(f) : undefined)).filter((f): f is string => f !== undefined),
        ]),
      ),
    );
    // The URL held no instance id yet, so request() could not store the token.
    if (response.concurrency !== undefined) this.concurrency.set(id, response.concurrency);
    return [id, response, unknownFields(spec, panes ?? {})];
  }

  /** Loads the record selected by [key] (field → value), or the default record when undefined. */
  loadData(instance: string, key: Record<string, string> | undefined): Promise<MaconomyResponse> {
    const entries = Object.entries(key ?? {});
    const selector = entries.length === 0 ? "any" : entries.map(([k, v]) => `${encode(k)}=${encode(v)}`).join(";");
    return this.request("POST", this.path("data", { container: this.containerOf(instance), instance, selector }));
  }

  updateRecord(instance: string, pane: string, row: string, data: JsonObject, acceptWarnings: string[] = []) {
    return this.explainSlicedOut(instance, pane, data, () =>
      this.request("POST", this.recordPath(instance, pane, row), { body: { data }, acceptWarnings }),
    );
  }

  /**
   * Maconomy's "not allowed to modify record fields which you have sliced out" means a field in
   * [data] is not among those the instance was opened with; the error names them.
   */
  private async explainSlicedOut(instance: string, pane: string, data: JsonObject, call: () => Promise<MaconomyResponse>) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof MaconomyError) || !e.message.toLowerCase().includes("sliced out")) throw e;
      const opened = this.instanceFields.get(instance)?.get(pane);
      const missing = opened ? Object.keys(data).filter((k) => !opened.some((o) => o.toLowerCase() === k.toLowerCase())) : [];
      const what =
        missing.length === 0
          ? `a field in data is not among the fields this instance was opened with for the ${pane} pane`
          : `the instance was opened without these ${pane} fields: ${missing.join(", ")}`;
      const prefix = `HTTP ${e.status}: `;
      const original = e.message.startsWith(prefix) ? e.message.slice(prefix.length) : e.message;
      throw new MaconomyError(
        e.status,
        `${original} — ${what}. Open a new instance (maconomy_open_instance) ` +
          `whose panes include them, or leave the ${pane} pane out of panes to get all its fields.`,
        e.body,
        e.warnings,
        e.files,
      );
    }
  }

  /** Default values for a new record; [row] as in [createRecord]. */
  initRecord(instance: string, pane: string, row: string | undefined): Promise<MaconomyResponse> {
    const p = this.path(this.version >= 8 ? "init" : "inits", { container: this.containerOf(instance), instance, pane });
    const position = this.position(instance, pane, row);
    if (this.version >= 6) return this.request("POST", p, position !== undefined ? { body: { row: position } } : {});
    return this.request("POST", p, { params: position !== undefined ? { row: position } : {} });
  }

  /**
   * Creates a record. [row] is the position in a table with line numbers — `end` when not given —
   * and must be left out for one without, where Maconomy decides the position.
   */
  createRecord(instance: string, pane: string, data: JsonObject, row: string | undefined, acceptWarnings: string[] = []) {
    const p = this.path("pane", { container: this.containerOf(instance), instance, pane });
    const position = this.position(instance, pane, row);
    return this.explainSlicedOut(instance, pane, data, () => {
      if (this.version >= 6) {
        const body: JsonObject = { data };
        if (position !== undefined) body.row = position;
        return this.request("POST", p, { body, acceptWarnings });
      }
      return this.request("POST", p, { params: position !== undefined ? { row: position } : {}, body: { data }, acceptWarnings });
    });
  }

  /** The row position to send: only tables with line numbers (the `…-row` actions) take one. */
  private position(instance: string, pane: string, row: string | undefined): string | undefined {
    const links = this.paneLinks.get(instance)?.get(pane);
    const lineNumbers = links ? links.has("action:init-row") || links.has("action:init-create-row") : undefined;
    if (pane === "card") return undefined;
    if (row !== undefined && lineNumbers === false) {
      throw new ArgumentError(`the ${pane} pane has no line numbers, so Maconomy decides where a new row goes; leave out row`);
    }
    if (row !== undefined) {
      const r = row.trim();
      require(
        POSITION.test(r),
        `row '${row}' is not a position: a 0-based row to insert before, "end", or in a tree table a dot ` +
          "index such as 0.2 (before record 0.2) or 0.2.end (as the last child of record 0.2)",
      );
      return r;
    }
    return lineNumbers === true ? "end" : undefined;
  }

  deleteRecord(instance: string, pane: string, row: string, acceptWarnings: string[] = []) {
    if (this.version >= 6) return this.request("POST", this.recordPath(instance, pane, row) + "/delete", { acceptWarnings });
    return this.request("DELETE", this.recordPath(instance, pane, row), { acceptWarnings });
  }

  /**
   * Runs an action on a record. `print` is the standard action that makes a PDF of the record (in
   * the response's files); any other is an application action. [files] are the file drop URLs
   * (see [uploadFile]) of the files the action consumes. [args] are the action's arguments, sent
   * as `{"arguments": …}`: Maconomy reads that body only in API version 6.0 and later (5.0 answers
   * "Malformed request entity"), so below 6.0 this one call goes as 6.0.
   */
  runAction(instance: string, pane: string, row: string, action: string, acceptWarnings: string[] = [], files: string[] = [], args?: JsonObject) {
    const container = this.containerOf(instance);
    let p: string;
    if (action.toLowerCase() === "print") {
      require(files.length === 0, "print takes no files");
      p = this.path("print", { container, instance, pane, row: record(row) });
    } else {
      p = this.path("action", { container, instance, pane, row: record(row), action });
    }
    if (args === undefined) return this.request("POST", p, { acceptWarnings, fileCallbacks: files });
    require(action.toLowerCase() !== "print", "print takes no arguments");
    const mediaType = this.version >= 6 ? this.mediaType : ACTION_ARGUMENTS_MEDIA_TYPE;
    return this.request("POST", p, { acceptWarnings, fileCallbacks: files, body: { arguments: args }, contentType: mediaType, accept: mediaType });
  }

  /**
   * Searches the values a foreign key allows — what the web client's lookup lists — by following
   * the key's search link in the specification. With an [instance], the search runs from that
   * record (row [row] of [pane]), so it can depend on the record's values and on the uncommitted
   * ones in [data]; without, from the filter pane.
   */
  async searchForeignKey(
    container: string,
    pane: string,
    foreignKey: string,
    instance: string | undefined,
    row: string,
    data: JsonObject | undefined,
    restriction: string | undefined,
    fields: string[],
    limit: number,
  ): Promise<MaconomyResponse> {
    const spec = await this.specificationJson(container);
    const keys = obj(obj(spec, "panes"), pane)?.foreignKeys;
    if (keys === undefined || keys === null) throw new ArgumentError(`container '${container}' has no pane '${pane}' with foreign keys`);
    const key = foreignKeyNamed(keys, foreignKey);
    if (!key) {
      throw new ArgumentError(`pane '${pane}' of '${container}' has no foreign key '${foreignKey}'. Its foreign keys: ` + foreignKeyNames(keys).join(", "));
    }
    const links = obj(key, "links");
    const rel = instance !== undefined ? "data:search" : "filter:search";
    const link = obj(links, rel);
    const url = text(link, "template") ?? text(link, "href");
    if (url === undefined) {
      throw new ArgumentError(
        `foreign key '${foreignKey}' has no ${rel} link` + (instance === undefined && links && "data:search" in links ? "; pass instance_id to search from a record" : ""),
      );
    }
    const target = url.split("{instance}").join(instance ?? "").split("{row}").join(record(row));
    const body: JsonObject = { limit };
    if (restriction !== undefined) body.restriction = restriction;
    if (fields.length > 0) body.fields = fields;
    if (instance !== undefined && data !== undefined) body.data = data;
    return this.request("POST", target, { body });
  }

  // ─── files ──────────────────────────────────────────────────────────────

  /**
   * Uploads [file] to a new file drop and returns the drop's URL, for the files of an action that
   * consumes some. Needs the File Drop Web Service, which a Maconomy server has off by default
   * (`web.services.filedrop.enabled`).
   */
  async uploadFile(file: string): Promise<string> {
    if (this.readOnly) {
      throw new ReadOnlyError(`uploading a file is only useful for an action that changes data, but this server runs read-only. ${this.readOnlyHint}`);
    }
    let isFile = false;
    try {
      isFile = statSync(file).isFile();
    } catch {
      isFile = false;
    }
    require(isFile, `no file at ${file}`);
    const created = await this.exchange(this.url(this.path("filedrop.new"), {}), "POST", FILEDROP_MEDIA_TYPE, []);
    if (created.status === 404) {
      throw new MaconomyError(
        404,
        "no File Drop Web Service on this server — an administrator has to enable it " + "(web.services.filedrop.enabled = true in the server configuration)",
        this.parse(created),
      );
    }
    if (created.status >= 400) throw this.failure(created, "creating a file drop failed");
    const location = created.first("Location") ?? text(this.parse(created), "location");
    if (location === undefined) throw new MaconomyError(created.status, "the file drop response holds no location", this.parse(created));

    const uploaded = await this.exchange(
      this.fileDropUrl(location),
      "POST",
      FILEDROP_MEDIA_TYPE,
      [
        ["Content-Type", "application/octet-stream"],
        ["Content-Disposition", contentDisposition(basename(file))],
      ],
      readFileSync(file),
    );
    if (uploaded.status >= 400) throw this.failure(uploaded, `uploading ${file} failed`);
    return location;
  }

  /** Downloads a file a response pointed to, e.g. the PDF of a print. File drop URLs only. */
  async download(url: string): Promise<Download> {
    const response = await this.exchange(this.fileDropUrl(url), "GET", "*/*", []);
    if (response.status >= 400) {
      throw this.failure(
        response,
        response.status === 404 ? `no file at ${url} — the server keeps files only for a while; repeat the call that produced it` : "download failed",
      );
    }
    const d: Download = { bytes: response.body };
    const ct = response.first("Content-Type");
    if (ct !== undefined) d.contentType = ct;
    const disposition = response.first("Content-Disposition");
    const name = disposition !== undefined ? dispositionFileName(disposition) : undefined;
    if (name !== undefined) d.fileName = name;
    return d;
  }

  /**
   * A file drop URL resolved against [baseUrl]: Maconomy builds its links from its own configured
   * address, which behind a proxy may not be reachable from here, and the reconnect token must not
   * go to another host.
   */
  fileDropUrl(url: string): string {
    const i = url.indexOf("filedrop/");
    require(i >= 0, `not a file drop URL: ${url} — use the url of a file in a response's files`);
    return this.baseUrl + "/" + url.slice(i);
  }

  closeInstance(instance: string): Promise<MaconomyResponse> {
    return this.request("DELETE", this.path("instance", { container: this.containerOf(instance), instance }));
  }

  /** Best-effort close of every open instance — on sign-out and exit. */
  async closeAll(): Promise<void> {
    for (const id of [...this.instanceContainer.keys()]) {
      try {
        await this.closeInstance(id);
      } catch {
        // best effort
      }
    }
  }

  private recordPath(instance: string, pane: string, row: string): string {
    return this.path("record", { container: this.containerOf(instance), instance, pane, row: record(row) });
  }
}
