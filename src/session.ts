/**
 * The one Maconomy session shared by all tool calls.
 *
 * Connection details come from the sign-in page, or from the MACONOMY_URL / _SHORTNAME /
 * _USERNAME / _PASSWORD environment variables (the client's MCP config or the extension's
 * settings), which override it. Without a complete set of environment variables every sign-in
 * goes through the page, where the user also says whether this session may change data — when
 * MACONOMY_READ_ONLY allows changes at all. Behaviour switches are environment variables only:
 *
 *   MACONOMY_READ_ONLY           true (default) refuses every call that changes data; false allows
 *                                them, and on the sign-in page only when "Allow changes to data"
 *                                is ticked
 *   MACONOMY_API_VERSION         version in the containers media type (default 5.0; empty →
 *                                plain application/json)
 *   MACONOMY_VERIFY_SSL          false accepts any certificate (self-signed dev systems)
 *   MACONOMY_TIMEOUT_SECONDS     per-request timeout (default 60)
 *   MACONOMY_MAX_RESPONSE_CHARS  longer tool results are truncated (default 60000)
 *   MACONOMY_FILES_DIR           turns on everything that touches local files: downloads, results
 *                                too long for one response, maconomy_read_file and imports — all
 *                                in this folder only. Unset → off.
 *   MACONOMY_AUDIT_DIR           audit log folder; unset → no audit log
 *   MACONOMY_INSTRUCTIONS_FILE   the installation's instructions; unset → INSTRUCTIONS.md in
 *                                HOME_DIR, created with the default text commented out
 *   ANALYSTBOX_URL, ANALYSTBOX_KEY  both set → the tools analystbox_ask and analystbox_feedback
 *                                ([analystbox])
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type AnalystboxConfig, readAnalystboxConfig } from "./analystbox.js";
import { type Env, booleanOf, intOf, processEnv } from "./env.js";
import { NodeHttpTransport, type HttpTransport } from "./http.js";
import { type Json, type JsonObject, isObject } from "./json.js";
import { logger } from "./log.js";
import { MaconomyClient, MaconomyError, READ_ONLY_HINT, normalizeUrl } from "./maconomyClient.js";
import { type Field, SignIn } from "./signIn.js";

const log = logger("Session");

const CHANGES = "changes";

/** The server's own folder in the user's home: the remembered sign-in, the instructions file. */
export const HOME_DIR = join(homedir(), ".maconomymcp");

/** The refusal of every Maconomy tool before sign_in: the guide comes with sign_in. */
export const SIGN_IN_FIRST =
  "Call sign_in first: it signs in to Maconomy and returns how to use this server (or read it with " +
  "maconomy_guide). Then repeat this call.";

export const SIGN_IN_READ_ONLY_HINT =
  "The user did not allow changes when signing in. To allow them, " +
  'call sign_in and ask the user to tick "Allow changes to data" on the sign-in page.';

const WHOAMI_VARIABLES = [
  "user.info.NameOfUser",
  "user.info.EmployeeNumber",
  "user.employeeinfo.Name1",
  "user.employeeinfo.ElectronicMailAddress",
  "user.info.IsAdministrator",
  "company.info.CompanyNumber",
  "user.roles.NameOfRole",
  "user.groups.GroupName",
];

export interface Config {
  /**
   * Why changes are refused whoever signs in, and how to allow them; undefined when a sign-in can
   * allow them. MACONOMY_READ_ONLY alone decides.
   */
  readOnlyReason: string | undefined;
  readOnly: boolean;
  apiVersion: string;
  verifySsl: boolean;
  timeoutMs: number;
  maxResponseChars: number;
  /** The folder for local files, or undefined: file features off. */
  filesDir: string | undefined;
  auditDir: string | undefined;
  instructionsFile: string | undefined;
  /** The Analyzer tools are offered (MACONOMY_ANALYZER, default off: experimental). */
  analyzer: boolean;
  /** analystbox's root and key, or undefined: its tools are off. */
  analystbox: AnalystboxConfig | undefined;
}

/** A path from the environment, its case kept and surrounding quotes dropped. */
function pathOf(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const p = v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).trim() : v;
  return p === "" ? undefined : resolve(p);
}

export function readConfig(env: Env = processEnv): Config {
  const readOnlyReason = (booleanOf(env("MACONOMY_READ_ONLY")) ?? true) ? READ_ONLY_HINT : undefined;
  return {
    readOnlyReason,
    readOnly: readOnlyReason !== undefined,
    // Not through env(): an empty value is meaningful (plain application/json).
    apiVersion: process.env.MACONOMY_API_VERSION !== undefined && !/^\$\{user_config\./.test(process.env.MACONOMY_API_VERSION)
      ? process.env.MACONOMY_API_VERSION
      : "5.0",
    verifySsl: booleanOf(env("MACONOMY_VERIFY_SSL")) ?? true,
    timeoutMs: (intOf(env("MACONOMY_TIMEOUT_SECONDS")) ?? 60) * 1000,
    maxResponseChars: intOf(env("MACONOMY_MAX_RESPONSE_CHARS")) ?? 60_000,
    filesDir: pathOf(env("MACONOMY_FILES_DIR")),
    auditDir: pathOf(env("MACONOMY_AUDIT_DIR")),
    instructionsFile: pathOf(env("MACONOMY_INSTRUCTIONS_FILE")),
    analyzer: booleanOf(env("MACONOMY_ANALYZER")) ?? false,
    analystbox: readAnalystboxConfig(env),
  };
}

export class Session {
  readonly signIn: SignIn;
  private current: MaconomyClient | undefined;
  /**
   * Set once the guide was handed out (sign_in or maconomy_guide). Until then every Maconomy tool
   * refuses: server instructions don't reach every client, a tool result does.
   */
  guideDelivered = false;
  private transport: HttpTransport | undefined;

  constructor(
    readonly config: Config,
    private readonly makeTransport: () => HttpTransport = () => new NodeHttpTransport(config.verifySsl),
    signInOptions: { env?: Env; openBrowser?: (url: string) => void; rememberFile?: string; waitMillis?: number } = {},
  ) {
    const fields: Field[] = [
      {
        id: "url",
        label: "System URL",
        envVar: "MACONOMY_URL",
        type: "url",
        hint: "The server address, e.g. https://maconomy.example.com (/maconomy-api is added when missing)",
        placeholder: "https://host",
        normalize: normalizeUrl,
      },
      {
        id: "shortname",
        label: "Shortname",
        envVar: "MACONOMY_SHORTNAME",
        hint: "The system shortname in container URLs: /maconomy-api/containers/<shortname>/…",
      },
      { id: "username", label: "User name", envVar: "MACONOMY_USERNAME" },
      { id: "password", label: "Password", envVar: "MACONOMY_PASSWORD", type: "secret" },
    ];
    // Offered only when the configuration allows changes: the page can narrow it, not widen it.
    if (!config.readOnly) fields.push({ id: CHANGES, label: "Allow changes to data", type: "checkbox", hint: "Unticked: this session only reads." });

    this.signIn = new SignIn({
      productName: "Maconomy MCP",
      systemName: "Maconomy",
      fields,
      rememberFile: signInOptions.rememberFile ?? join(HOME_DIR, "signin.json"),
      describeSystem: (v) => [`${v.username} @ ${v.shortname}`, v.url.replace(/^https?:\/\//i, "").replace(/\/maconomy-api$/i, "")],
      rememberEnvVar: "MACONOMY_REMEMBER_PASSWORD",
      silentSavedSignIn: false,
      env: signInOptions.env,
      openBrowser: signInOptions.openBrowser,
      waitMillis: signInOptions.waitMillis,
      logon: (values) => this.logon(values),
    });
  }

  private http(): HttpTransport {
    this.transport ??= this.makeTransport();
    return this.transport;
  }

  private async logon(values: Record<string, string>): Promise<void> {
    // "false" only from the page. Signed in from the environment variables alone, nobody was
    // asked: the configuration decides.
    const declined = values[CHANGES] === "false";
    const c = new MaconomyClient({
      baseUrl: values.url,
      shortname: values.shortname,
      username: values.username,
      password: values.password,
      apiVersion: this.config.apiVersion,
      readOnly: this.config.readOnly || declined,
      readOnlyHint: this.config.readOnlyReason ?? (declined ? SIGN_IN_READ_ONLY_HINT : READ_ONLY_HINT),
      http: this.http(),
      timeoutMs: this.config.timeoutMs,
    });
    try {
      await c.verify();
    } catch (e) {
      // Rejected env-var credentials would otherwise be retried on every tool call and lock the
      // account; the next call goes through the sign-in page instead.
      if (e instanceof MaconomyError && (e.status === 401 || e.status === 403)) this.signIn.signOut();
      throw e;
    }
    // sign_in switches systems: the old session goes only once the new one works.
    const previous = this.current;
    this.current = c;
    await previous?.closeAll();
    log.info(`Signed in: ${c.label}, ${c.readOnly ? "read-only" : "changes allowed"}`);
  }

  /** The signed-in client; signs in first when needed. Refuses until the guide was delivered. */
  async client(): Promise<MaconomyClient> {
    if (!this.guideDelivered) throw new Error(SIGN_IN_FIRST);
    return this.connect();
  }

  /** The signed-in client; signs in first when needed (see [SignIn.connect]). For sign_in. */
  async connect(retry?: string): Promise<MaconomyClient> {
    if (this.current) return this.current;
    await this.signIn.connect(retry);
    if (!this.current) throw new Error("Not signed in");
    return this.current;
  }

  /** Who is signed in, and the user's environment — employee, company, roles and groups. */
  async whoami(): Promise<JsonObject> {
    const c = await this.client();
    let error: string | undefined;
    let environment: Json | undefined;
    try {
      environment = (await c.environment(WHOAMI_VARIABLES)).body;
    } catch (e) {
      // One unresolved variable fails the whole request, and they differ between versions and
      // setups: ask one at a time and keep what resolves.
      error = e instanceof Error ? e.message : String(e);
      log.info(`Environment request failed, asking one variable at a time: ${error}`);
      let merged: JsonObject = {};
      for (const v of WHOAMI_VARIABLES) {
        try {
          const body = (await c.environment([v])).body;
          if (isObject(body)) merged = merge(merged, body);
        } catch {
          // this one does not resolve
        }
      }
      environment = merged;
    }
    const result: JsonObject = { signed_in: c.label, changes: c.readOnly ? "refused (read-only)" : "allowed" };
    if (environment !== undefined) result.environment = simplifyEnvironment(environment);
    // Nothing resolved: say why instead of an empty environment that looks like "no data".
    if (error !== undefined && (!isObject(environment) || Object.keys(environment).length === 0)) result.environment_error = error;
    return result;
  }

  /** "user @ shortname on url" while signed in, for the audit log. */
  label(): string | undefined {
    return this.current?.label;
  }

  /** Closes open instances and forgets the session. Returns what was signed out of, or undefined. */
  async signOut(): Promise<string | undefined> {
    const c = this.current;
    if (!c) return undefined;
    this.current = undefined;
    await c.closeAll();
    return c.label;
  }

  async close(): Promise<void> {
    await this.current?.closeAll();
  }
}

/**
 * Maconomy wraps every value as `{"string": {"type": "string", "value": "…"}}`; this keeps just
 * the value, so `user.info.nameofuser` reads `"Jane Doe"`.
 */
export function simplifyEnvironment(e: Json): Json {
  if (!isObject(e)) return e;
  const values = Object.values(e);
  if (values.length === 1 && isObject(values[0]) && "type" in values[0] && "value" in values[0]) return values[0].value;
  return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, simplifyEnvironment(v)]));
}

/** [a] and [b] as one tree; objects under the same key are merged, otherwise [b] wins. */
export function merge(a: JsonObject, b: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k];
    const y = b[k];
    out[k] = isObject(x) && isObject(y) ? merge(x, y) : y !== undefined ? y : x;
  }
  return out;
}
