/**
 * Credentials for a remote system: from environment variables when they are all set, otherwise
 * from a sign-in page in the user's browser. stdio carries only the MCP protocol, so the form is
 * served from a throwaway HTTP listener on 127.0.0.1.
 *
 * Local-attack surface — any process or web page on this machine can reach localhost:
 *   - bound to the loopback address only, on a random port;
 *   - every request must carry a random one-time token in the path (a foreign web page can't
 *     guess it, which also covers CSRF);
 *   - the Host header must be `127.0.0.1:<port>` (DNS-rebinding guard);
 *   - the listener stops after a successful sign-in, or after [IDLE_LIFETIME_MS].
 *
 * Secret fields are text inputs masked with CSS (`-webkit-text-security`), not `type=password`:
 * browsers offer to save a password field, and a saved one would never be filled in again because
 * the port changes every time.
 *
 * [logon] runs on submit and throws on failure, so a wrong password is reported on the page and
 * never reaches the LLM. Fields with an env var are pre-filled with it; a secret set by env var is
 * used when its input is left empty and the other values don't differ from their env vars. The
 * non-secret values of every system signed in to on the page are kept in [rememberFile], the last
 * used first: the page lists them to switch with one click, and pre-fills the last one.
 *
 * Passwords are never written to a file. With a [SecretStore] that works on this machine the page
 * offers "Remember the password on this computer"; this port has none yet ([NoSecretStore]): in a
 * Claude Desktop extension the password setting is kept in the OS credential store by Claude.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { type Env, processEnv } from "./env.js";
import { SignInRequired } from "./errors.js";
import { logger } from "./log.js";
import { tool } from "./tools.js";

const log = logger("SignIn");

/**
 * Kind of sign-in form field. A `checkbox` is a choice made for one sign-in: `logon` gets "true"
 * or "false" from the page, and "" when signing in without the page. It is never remembered,
 * never required, and not part of the saved password's key.
 */
export type FieldType = "url" | "text" | "secret" | "checkbox";

export interface Field {
  /** Key in the values passed to `logon` and in the remembered-values file. */
  id: string;
  label: string;
  /** Environment variable that supplies the value; it overrides anything typed or remembered. */
  envVar?: string;
  type?: FieldType;
  required?: boolean;
  hint?: string;
  placeholder?: string;
  /** Applied to typed and env values alike, e.g. to complete a bare server URL. */
  normalize?: (s: string) => string;
}

export interface SecretStore {
  readonly available: boolean;
  readonly description: string;
  read(key: string): string | undefined;
  write(key: string, secret: string): void;
  delete(key: string): void;
}

export const NoSecretStore: SecretStore = {
  available: false,
  description: "nowhere",
  read: () => undefined,
  write: () => {},
  delete: () => {},
};

/** What the first sign_in of a server run does instead of opening the page. */
export interface FirstSignIn {
  /** True until the text was handed out. */
  pending(): boolean;
  /** Signs in when needed ([retry]: what to do after signing in on the page) and returns the text. */
  run(retry: string): Promise<string>;
}

export interface SignInOptions {
  /** Shown on the page, e.g. "Maconomy MCP". */
  productName: string;
  /** The system signed in to, e.g. "Maconomy" — in the page and in messages. */
  systemName: string;
  fields: Field[];
  rememberFile: string;
  /** A remembered system's title and second line in the page's list; default: its values. */
  describeSystem?: (values: Record<string, string>) => [title: string, detail: string];
  waitMillis?: number;
  env?: Env;
  openBrowser?: (url: string) => void;
  secretStore?: SecretStore;
  /** Env var that switches remembering off when set to `false`. */
  rememberEnvVar?: string;
  /** Sign in with a saved password without the page; off: the page every time. */
  silentSavedSignIn?: boolean;
  logon: (values: Record<string, string>) => Promise<void>;
}

/** The listener shuts itself down after this long without a successful sign-in. */
const IDLE_LIFETIME_MS = 10 * 60_000;

/** Placeholder for a password that is already set; a fixed length, so it says nothing about the real one. */
const PRESET_DOTS = "••••••••";

interface Pending {
  server: Server;
  url: string;
  done: Promise<void>;
  finish: () => void;
  finished: boolean;
}

export class SignIn {
  readonly fields: Field[];
  private readonly productName: string;
  private readonly systemName: string;
  private readonly rememberFile: string;
  private readonly describeSystem: (values: Record<string, string>) => [title: string, detail: string];
  private readonly waitMillis: number;
  private readonly env: Env;
  private readonly openBrowser: (url: string) => void;
  private readonly secrets: SecretStore;
  private readonly silentSavedSignIn: boolean;
  private readonly logon: (values: Record<string, string>) => Promise<void>;
  /** The one secret field (a password); a second one couldn't share the saved entry. */
  private readonly secretField: Field | undefined;
  private pending: Pending | undefined;
  /**
   * Set by [signOut] and by a sign-in on the page: from then on the env-var credentials are not
   * used on their own, so a dropped session never silently switches back to the system in the
   * config — the next sign-in goes through the page.
   */
  private pageOnly = false;

  constructor(o: SignInOptions) {
    this.productName = o.productName;
    this.systemName = o.systemName;
    this.fields = o.fields;
    this.rememberFile = o.rememberFile;
    this.describeSystem = o.describeSystem ?? ((values) => [Object.values(values).filter((v) => v !== "").join(" | "), ""]);
    this.waitMillis = o.waitMillis ?? 45_000;
    this.env = o.env ?? processEnv;
    this.openBrowser = o.openBrowser ?? openInBrowser;
    this.silentSavedSignIn = o.silentSavedSignIn ?? true;
    this.logon = o.logon;
    if (o.rememberEnvVar !== undefined && this.env(o.rememberEnvVar)?.toLowerCase() === "false") {
      log.info(`${o.rememberEnvVar}=false: passwords are not remembered`);
      this.secrets = NoSecretStore;
    } else this.secrets = o.secretStore ?? NoSecretStore;
    const secrets = o.fields.filter((f) => f.type === "secret");
    if (secrets.length > 1) throw new Error("SignIn supports at most one secret field");
    this.secretField = secrets[0];
  }

  /**
   * Logs on with the env-var values when all required ones are set, else with the saved password
   * unless [silentSavedSignIn] is off; otherwise opens the sign-in page and waits briefly so a
   * quick sign-in completes this very call. When the user has not signed in by then, throws
   * [SignInRequired] with the link for the LLM to show — blocking for minutes would trip the
   * client's tool-call timeout.
   */
  async connect(retry = "then call the tool again."): Promise<void> {
    const fromEnv = this.envValues();
    if (fromEnv && !this.pageOnly) {
      await this.logon(fromEnv);
      return;
    }
    if (this.silentSavedSignIn && !this.pageOnly) {
      const saved = this.savedValues();
      if (saved) {
        try {
          await this.logon(saved);
          log.info(`Signed in to ${this.systemName} with the password saved in ${this.secrets.description}`);
          return;
        } catch (e) {
          // Don't retry a rejected password on every call (it could lock the account).
          log.warn(`Sign-in with the saved password failed, opening the sign-in page: ${e instanceof Error ? e.message : e}`);
          this.pageOnly = true;
        }
      }
    }
    const url = await this.awaitSignIn(this.waitMillis);
    if (url === undefined) return;
    throw new SignInRequired(
      `Sign-in required. A ${this.systemName} sign-in page was opened in the user's browser: ` +
        `${url} — ask the user to sign in there (the link works only on this computer), ` + retry,
    );
  }

  /**
   * Opens the sign-in page even when signed in or when env vars are set, so the user can sign in
   * to another system or as another user in one step. The current session stays until the new
   * sign-in succeeds — [logon] replaces it then — so an abandoned page changes nothing.
   */
  async openSignInPage(): Promise<void> {
    const url = await this.awaitSignIn(this.waitMillis);
    if (url === undefined) return;
    throw new SignInRequired(
      `A ${this.systemName} sign-in page was opened in the user's browser: ${url} — ask the user to ` +
        "sign in there (the link works only on this computer). Until they do, the current " +
        "session, if any, stays. Once they say they have signed in, carry on; don't call " +
        "sign_in again, it would open a new page.",
    );
  }

  /** Makes the next [connect] go through the sign-in page. The caller ends its own session. */
  signOut(): void {
    this.pageOnly = true;
  }

  /** All values from env vars, or undefined when a required one is missing. */
  envValues(): Record<string, string> | undefined {
    const values = Object.fromEntries(this.fields.map((f) => [f.id, this.envValue(f) ?? ""]));
    return this.fields.some((f) => needed(f) && values[f.id] === "") ? undefined : values;
  }

  /**
   * The values the page would open with (see [initialValues]), with the password saved for
   * them; undefined when a required value is missing or no password is saved.
   */
  private savedValues(): Record<string, string> | undefined {
    const f = this.secretField;
    if (!f) return undefined;
    const initial = this.initialValues();
    const values: Record<string, string> = {};
    for (const x of this.fields) if (x !== f) values[x.id] = initial[x.id] ?? this.envValue(x) ?? "";
    if (this.fields.some((x) => x !== f && needed(x) && values[x.id] === "")) return undefined;
    const secret = this.savedSecret(values);
    if (secret === undefined) return undefined;
    return { ...values, [f.id]: secret };
  }

  /**
   * The credential-store key for [values]: product name and the non-empty non-secret values,
   * e.g. "Maconomy MCP: https://host/maconomy-api | shortname | user".
   */
  secretKey(values: Record<string, string>): string {
    return (
      `${this.productName}: ` +
      this.fields
        .filter(isKey)
        .map((f) => values[f.id])
        .filter((v) => v !== undefined && v !== "")
        .join(" | ")
    );
  }

  private savedSecret(values: Record<string, string>): string | undefined {
    if (!this.secretField) return undefined;
    const s = this.secrets.read(this.secretKey(values));
    return s !== undefined && s !== "" ? s : undefined;
  }

  private envValue(f: Field): string | undefined {
    if (f.envVar === undefined) return undefined;
    const v = this.env(f.envVar);
    if (v === undefined || v.trim() === "") return undefined;
    const n = (f.normalize ?? ((s: string) => s.trim()))(v);
    return n === "" ? undefined : n;
  }

  /**
   * True unless [values] name another system or user than the env vars do. The env password is
   * used only then: it must not be sent to another system picked or typed on the page.
   */
  private matchesEnv(values: Record<string, string>): boolean {
    return this.fields.filter(isKey).every((f) => {
      const v = this.envValue(f);
      return v === undefined || v === values[f.id];
    });
  }

  /** The env password, when it belongs to [values]. */
  private envSecret(values: Record<string, string>): string | undefined {
    return this.secretField && this.matchesEnv(values) ? this.envValue(this.secretField) : undefined;
  }

  /** The sign-in paragraph for the server instructions. */
  instructions(): string {
    return (
      'If a tool returns "Sign-in required", show the user the sign-in link from the message,\n' +
      "wait until they say they have signed in, then do what the message says. When the user\n" +
      `asks to sign in again, or to switch to another ${this.systemName} system or user, call sign_in.\n` +
      "whoami tells who is signed in."
    );
  }

  /**
   * `sign_in`. With [first]: while not signed in, or while [first] is pending, it signs in like
   * any tool (configured credentials, else the page) and returns [first]'s text; after that, and
   * without [first], it always opens the sign-in page (see [openSignInPage]). [current] labels the
   * session, or undefined.
   */
  signInTool(current: () => string | undefined, first?: FirstSignIn) {
    const description =
      first !== undefined
        ? `Signs in to ${this.systemName} and returns how to use this server: call it before any other ` +
          `${this.systemName} tool. The first call signs in with the configured credentials, when set, ` +
          "else on a sign-in page in the user's browser. Once signed in, a call opens the sign-in page " +
          "even so — then use it only when the user asks to sign in again, or to switch to another " +
          "system or user. The current session stays until the new sign-in succeeds."
        : `Opens the ${this.systemName} sign-in page in the user's browser, even when already ` +
          "signed in — use it only when the user asks to sign in, or to switch to another system " +
          "or user. Other tools sign in on their own when needed. The current session stays " +
          "until the new sign-in succeeds.";
    return tool(
      "sign_in",
      description,
      async () => {
        if (first !== undefined && (current() === undefined || first.pending())) {
          return first.run(
            first.pending()
              ? "then call sign_in again: it returns how to use this server."
              : "then carry on with the task; don't call sign_in again, it would open a new page.",
          );
        }
        await this.openSignInPage();
        const c = current();
        return "Signed in" + (c !== undefined ? ` to ${c}` : "") + ".";
      },
      undefined,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    );
  }

  /** `whoami`; [describe] signs in when needed and describes the session, [contents] says what it returns. */
  whoamiTool(contents: string, describe: () => Promise<string>) {
    return tool(
      "whoami",
      `Tells who is signed in to ${this.systemName}: ${contents}. Use it when the user asks ` +
        'which system or user is connected, or refers to themselves ("my …") and you need ' +
        "their identity.",
      describe,
    );
  }

  /** `sign_out`; [endSession] ends the session and returns what it was signed in to, or undefined. */
  signOutTool(endSession: () => Promise<string | undefined>) {
    return tool(
      "sign_out",
      `Signs out of the current ${this.systemName} system. The next tool call opens the ` +
        "sign-in page in the user's browser, where they can enter another system or user — " +
        "use this when the user wants to switch systems or sign in as someone else. Credentials " +
        "from the server config are not reused after this.",
      async () => {
        const previous = await endSession();
        this.signOut();
        return previous !== undefined
          ? `Signed out of ${previous}. The next tool call opens the sign-in page.`
          : "Not signed in. The next tool call opens the sign-in page.";
      },
      undefined,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    );
  }

  // ─── the page ───────────────────────────────────────────────────────────

  /**
   * Starts the listener and opens the browser if no sign-in is in progress, then waits up to
   * [waitMillis] for the user to sign in. Returns the sign-in URL when it timed out, or undefined
   * once signed in.
   */
  async awaitSignIn(waitMillis: number): Promise<string | undefined> {
    const p = await this.startIfNeeded();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), waitMillis);
    });
    const signedIn = await Promise.race([p.done.then(() => false), timedOut]);
    clearTimeout(timer);
    return signedIn ? p.url : undefined;
  }

  private starting: Promise<Pending> | undefined;

  private startIfNeeded(): Promise<Pending> {
    if (this.pending) return Promise.resolve(this.pending);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<Pending> {
    const token = randomBytes(24).toString("hex");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    // Stdin keeps the server process alive; a pending sign-in alone should not.
    server.unref();
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/signin/${token}`;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const p: Pending = { server, url, done, finish, finished: false };
    server.on("request", (req, res) => {
      this.handle(req, res, p, token, port).catch((e) => {
        log.warn("Sign-in page request failed", e);
        if (!res.headersSent) respond(res, 500, "Internal error");
      });
    });
    this.pending = p;
    log.info(`Sign-in page listening at ${url}`);

    // Give up on an abandoned sign-in; the next tool call starts a fresh one with a new token.
    setTimeout(() => {
      if (!p.finished) this.stop(p);
    }, IDLE_LIFETIME_MS).unref();

    this.openBrowser(url);
    return p;
  }

  /** Stops a sign-in page still waiting, e.g. on exit. */
  close(): void {
    if (this.pending) this.stop(this.pending);
  }

  private stop(p: Pending): void {
    if (this.pending === p) this.pending = undefined;
    p.server.close();
    p.server.closeAllConnections?.();
  }

  private async handle(req: IncomingMessage, res: ServerResponse, p: Pending, token: string, port: number): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (req.headers.host !== `127.0.0.1:${port}` || path !== `/signin/${token}`) {
      respond(res, 404, "Not found");
      return;
    }
    if (req.method === "GET") {
      respond(res, 200, this.formHtml(this.initialValues(), undefined, undefined));
      return;
    }
    if (req.method !== "POST") {
      respond(res, 405, "Method not allowed");
      return;
    }
    const form = parseForm(await readBody(req));
    // The list of systems is a form of its own: it only changes what the sign-in form shows.
    const use = form.get("use");
    const remove = form.get("remove");
    if (use !== undefined || remove !== undefined) {
      if (remove !== undefined) this.writeSystems(this.loadSystems().filter((s) => this.systemId(s) !== remove));
      const chosen = use === "" ? {} : this.systems().find((s) => this.systemId(s) === use);
      respond(res, 200, this.formHtml(chosen ?? this.initialValues(), undefined, undefined));
      return;
    }
    const typed: Record<string, string> = {};
    this.fields.forEach((f, i) => {
      const v = form.get(inputName(i)) ?? "";
      typed[f.id] = f.type === "checkbox" ? String(v === "1") : (f.normalize ?? ((s: string) => s.trim()))(v);
    });
    // An empty secret input: the env secret, else the one saved for these values.
    const values: Record<string, string> = { ...typed };
    const sf = this.secretField;
    if (sf && values[sf.id] === "") values[sf.id] = this.envSecret(typed) ?? this.savedSecret(typed) ?? "";
    const remember = form.get("remember") === "1";
    const missing = this.fields.find((f) => needed(f) && (values[f.id] ?? "") === "");
    let error: string | undefined;
    if (missing) error = `${missing.label} is required.`;
    else {
      try {
        await this.logon(values);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }
    if (error === undefined) {
      log.info(`Signed in to ${this.systemName} via the sign-in page`);
      this.pageOnly = true;
      this.saveRemembered(values);
      const note = this.rememberSecret(typed, remember);
      respond(res, 200, this.doneHtml(note), () => {
        p.finished = true;
        p.finish();
        this.stop(p);
      });
    } else {
      const shown = Object.fromEntries(Object.entries(values).map(([id, v]) => [id, this.isSecret(id) ? "" : v]));
      respond(res, 200, this.formHtml(shown, error, remember));
    }
  }

  private isSecret(id: string): boolean {
    return this.fields.some((f) => f.id === id && f.type === "secret");
  }

  /**
   * After a successful sign-in: saves the typed secret when [remember] is ticked, removes the
   * saved one when it isn't. Returns a note for the done page when the store failed.
   */
  private rememberSecret(typed: Record<string, string>, remember: boolean): string | undefined {
    const f = this.secretField;
    if (!f || !this.secrets.available) return undefined;
    const key = this.secretKey(typed);
    try {
      const secret = typed[f.id] ?? "";
      if (!remember) this.secrets.delete(key);
      else if (secret !== "") this.secrets.write(key, secret);
      return undefined;
    } catch (e) {
      log.warn(`Could not update the saved password in ${this.secrets.description}`, e);
      return `The password could not be ${remember ? "saved" : "removed"}: ${e instanceof Error ? e.message : e}`;
    }
  }

  // ─── remembered values ──────────────────────────────────────────────────
  // Best-effort: unreadable or unwritable is just "nothing remembered". Never secrets.

  /** A system's key values, every one present: what the file holds and the page's list offers. */
  private keyValues(values: Record<string, unknown>): Record<string, string> {
    return Object.fromEntries(
      this.fields.filter(isKey).map((f) => {
        const v = values[f.id];
        return [f.id, typeof v === "string" ? v : ""];
      }),
    );
  }

  /** Tells systems apart, in the file and in the page's list. */
  private systemId(values: Record<string, string>): string {
    return JSON.stringify(Object.values(this.keyValues(values)));
  }

  /** The remembered systems, the last used first. Up to 1.1.2 the file held just one, as `{url, …}`. */
  private loadSystems(): Record<string, string>[] {
    try {
      const o = JSON.parse(readFileSync(this.rememberFile, "utf8"));
      const list: unknown[] = Array.isArray(o?.systems) ? o.systems : [o];
      return list
        .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null)
        .map((s) => this.keyValues(s))
        .filter((s) => Object.values(s).some((v) => v !== ""));
    } catch {
      return [];
    }
  }

  /** The page's list: the remembered systems, and the one the env vars name when it isn't among them. */
  private systems(): Record<string, string>[] {
    const list = this.loadSystems();
    const env = this.envKeyValues();
    const complete = this.fields.every((f) => !isKey(f) || !needed(f) || env[f.id] !== "");
    return complete && !list.some((s) => this.matchesEnv(s)) ? [...list, env] : list;
  }

  private envKeyValues(): Record<string, string> {
    return this.keyValues(Object.fromEntries(this.fields.map((f) => [f.id, this.envValue(f)])));
  }

  /** What the page opens with: the last used system that agrees with the env vars, else their values. */
  private initialValues(): Record<string, string> {
    return this.loadSystems().find((s) => this.matchesEnv(s)) ?? this.envKeyValues();
  }

  private saveRemembered(values: Record<string, string>): void {
    const used = this.keyValues(values);
    this.writeSystems([used, ...this.loadSystems().filter((s) => this.systemId(s) !== this.systemId(used))]);
  }

  private writeSystems(systems: Record<string, string>[]): void {
    try {
      mkdirSync(dirname(this.rememberFile), { recursive: true });
      writeFileSync(this.rememberFile, JSON.stringify({ systems }), "utf8");
    } catch (e) {
      log.warn(`Could not remember sign-in details in ${this.rememberFile}`, e);
    }
  }

  // ─── HTML ───────────────────────────────────────────────────────────────

  /** [remember]: the checkbox state to show, or undefined for "ticked when a password is saved". */
  private formHtml(values: Record<string, string>, error: string | undefined, remember: boolean | undefined): string {
    const fromEnv = this.envSecret(values) !== undefined;
    const saved = !fromEnv && this.savedSecret(values) !== undefined;
    const focus = this.fields.findIndex(
      (f) => f.type !== "checkbox" && (values[f.id] ?? "") === "" && !(f.type === "secret" && (fromEnv || saved)),
    );
    const inputs = this.fields
      .map((f, i) => {
        const name = inputName(i);
        const required = f.required ?? true;
        if (f.type === "checkbox") {
          const checked = values[f.id] === "true" ? " checked" : "";
          return (
            `  <label class="check"><input type="checkbox" id="${name}" name="${name}" value="1"${checked}> ${esc(f.label)}</label>` +
            (f.hint !== undefined ? `\n  <div class="hint">${esc(f.hint)}</div>` : "")
          );
        }
        const preset = f.type === "secret" && (fromEnv || saved);
        // A preset password shows as gray placeholder dots (not the real value, which never goes
        // into the page); the hint says where it comes from.
        const placeholder = preset ? PRESET_DOTS : f.placeholder;
        const hint = !preset
          ? f.hint
          : fromEnv
            ? "Set in the server configuration. Type to use a different one."
            : "Saved on this computer. Type to use a different one.";
        let attrs = ` id="${name}" name="${name}" autocomplete="off"`;
        // A preset password belongs to these values: the page script drops the dots once one changes.
        if (isKey(f) && (saved || (fromEnv && this.envValue(f) !== undefined))) attrs += " data-key";
        if (preset) attrs += ` data-saved="${PRESET_DOTS}"`;
        if (f.type === "url") attrs += ' type="url"';
        if (f.type === "secret") attrs += ' class="secret" spellcheck="false" autocapitalize="off"';
        if (required && !preset) attrs += " required";
        if (f.type !== "secret") attrs += ` value="${esc(values[f.id] ?? "")}"`;
        if (placeholder !== undefined) attrs += ` placeholder="${esc(placeholder)}"`;
        if (i === focus) attrs += " autofocus";
        const optional = required ? "" : ' <span class="opt">(optional)</span>';
        const hintId = preset ? ' id="saved-hint"' : "";
        return `  <label for="${name}">${esc(f.label)}${optional}</label>\n  <input${attrs}>` + (hint !== undefined ? `\n  <div class="hint"${hintId}>${esc(hint)}</div>` : "");
      })
      .join("\n");
    const systems = this.systemsHtml(values);
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(this.productName)} sign-in</title><style>${STYLE}</style></head>
<body><main${systems !== "" ? ' class="wide"' : ""}>
<h1>Sign in to ${esc(this.systemName)}</h1>
<p class="sub">For the ${esc(this.productName)} server running on this computer.</p>
${error !== undefined ? `<p class="err">${esc(error)}</p>` : ""}
<div class="columns">
${systems}<form method="post" autocomplete="off">
${inputs}
${this.rememberHtml(remember ?? saved)}
  <button type="submit">Sign in</button>
</form>
</div>
</main>${saved || fromEnv ? `<script>${SAVED_SCRIPT}</script>` : ""}</body></html>`;
  }

  /** The remembered systems, one click each, beside the sign-in form; [values]: what the sign-in form shows. */
  private systemsHtml(values: Record<string, string>): string {
    const systems = this.systems();
    if (systems.length === 0) return "";
    const remembered = new Set(this.loadSystems().map((s) => this.systemId(s)));
    const current = this.systemId(values);
    const rows = systems.map((s) => {
      const id = this.systemId(s);
      const [title, detail] = this.describeSystem(s);
      return (
        `  <div class="system"><button class="use" name="use" value="${esc(id)}"${id === current ? ' aria-current="true"' : ""}>${esc(title)}` +
        (detail !== "" ? `<span>${esc(detail)}</span>` : "") +
        "</button>" +
        (remembered.has(id) ? `<button class="remove" name="remove" value="${esc(id)}" title="Remove from this list" aria-label="Remove ${esc(title)} from this list">×</button>` : "") +
        "</div>"
      );
    });
    return `<form method="post">
<h2>Systems</h2>
<div class="systems">
${rows.join("\n")}
  <div class="system"><button class="use" name="use" value="">Another system or user…</button></div>
</div>
</form>
`;
  }

  /** The "remember" checkbox — only with a password field and a working credential store. */
  private rememberHtml(checked: boolean): string {
    if (!this.secretField || !this.secrets.available) return "";
    return (
      `  <label class="check"><input type="checkbox" name="remember" value="1"${checked ? " checked" : ""}> Remember the password on this computer</label>\n` +
      `  <div class="hint">Kept in ${esc(this.secrets.description)}, never in a file. Untick to forget it.</div>`
    );
  }

  private doneHtml(note: string | undefined): string {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(this.productName)} sign-in</title><style>${STYLE}</style></head>
<body><main>
<h1>Signed in</h1>
<p class="sub">You can close this tab and go back to your conversation.</p>
${note !== undefined ? `<p class="err">${esc(note)}</p>` : ""}
</main></body></html>`;
  }
}

/** Must have a value to sign in; a checkbox always has one. */
function needed(f: Field): boolean {
  return (f.required ?? true) && f.type !== "checkbox";
}

/** Identifies the system and user: remembered in the file, and the saved password's key. */
function isKey(f: Field): boolean {
  const t = f.type ?? "text";
  return t === "url" || t === "text";
}

/** Generic input names, so password managers don't recognize a login form by its names. */
function inputName(index: number): string {
  return `f${index}`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error("form too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function parseForm(body: string): Map<string, string> {
  return new Map(new URLSearchParams(body));
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * A preset password (saved, or from an env var) belongs to the system and user the page shows.
 * Once the user changes one of them (`data-key` inputs), there is none for what they will submit:
 * the dots and the hint go, and the password becomes required. Changing them back
 * restores both. The only script on the page; the CSP allows it by hash.
 */
const SAVED_SCRIPT = `(function () {
  var s = document.querySelector('input[data-saved]'); if (!s) return;
  var h = document.getElementById('saved-hint');
  var keys = Array.prototype.slice.call(document.querySelectorAll('input[data-key]'));
  function norm(v) { return v.trim().replace(/\\/+$/, ''); }
  var initial = keys.map(function (i) { return norm(i.value); });
  function update() {
    var same = keys.every(function (i, k) { return norm(i.value) === initial[k]; });
    s.placeholder = same ? s.getAttribute('data-saved') : '';
    s.required = !same;
    if (h) h.hidden = !same;
  }
  keys.forEach(function (i) { i.addEventListener('input', update); });
})();`;

const SAVED_SCRIPT_HASH = "sha256-" + createHash("sha256").update(SAVED_SCRIPT, "utf8").digest("base64");

function respond(res: ServerResponse, status: number, body: string, after?: () => void): void {
  const bytes = Buffer.from(body, "utf8");
  res.writeHead(status, {
    "Content-Type": body.startsWith("<!doctype") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "Content-Length": bytes.length,
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src '${SAVED_SCRIPT_HASH}'; form-action 'self'`,
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    Connection: "close",
  });
  res.end(bytes, after);
}

/** Opens [url] in the default browser. */
export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => log.warn(`Could not open the browser; sign in at ${url}`));
    child.unref();
  } catch {
    log.warn(`Could not open the browser; sign in at ${url}`);
  }
}

const STYLE = `
        :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --fg:#1d2330; --muted:#5d6675;
                --border:#d5d9e0; --accent:#2563eb; --err-bg:#fdecec; --err-fg:#a1261d; }
        @media (prefers-color-scheme: dark) {
          :root { --bg:#14171c; --card:#1d2128; --fg:#e6e8ec; --muted:#9aa3b2; --border:#353b46;
                  --accent:#5b8def; --err-bg:#3a1f1f; --err-fg:#f2a19a; } }
        body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
               background:var(--bg); color:var(--fg); font:15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
        main { width:100%; max-width:380px; margin:16px; padding:28px; background:var(--card);
               border:1px solid var(--border); border-radius:10px; }
        h1 { font-size:19px; margin:0 0 4px; }
        p.sub { margin:0 0 20px; color:var(--muted); font-size:13px; }
        label { display:block; font-size:13px; font-weight:600; margin:14px 0 5px; }
        .opt { font-weight:400; color:var(--muted); }
        input { box-sizing:border-box; width:100%; padding:8px 10px; font:inherit; color:inherit;
                background:transparent; border:1px solid var(--border); border-radius:6px; }
        input::placeholder { color:var(--muted); opacity:.7; }
        input:focus { outline:2px solid var(--accent); outline-offset:-1px; border-color:transparent; }
        button { margin-top:22px; width:100%; padding:9px; font:inherit; font-weight:600; color:#fff;
                 background:var(--accent); border:0; border-radius:6px; cursor:pointer; }
        main.wide { max-width:760px; }
        .wide .columns { display:grid; grid-template-columns:1fr 1fr; gap:28px; align-items:start; }
        .wide .columns > form { min-width:0; }
        .wide label:first-child { margin-top:0; }
        h2 { font-size:13px; font-weight:600; margin:0 0 5px; }
        .systems { max-height:480px; overflow-y:auto; border:1px solid var(--border); border-radius:6px; }
        .system { display:flex; }
        .system + .system { border-top:1px solid var(--border); }
        .system button { margin:0; background:transparent; color:inherit; font-weight:400; border-radius:0; }
        .system button:hover { background:var(--bg); }
        .system button:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
        .system .use { flex:1; min-width:0; padding:7px 10px; text-align:left; overflow-wrap:anywhere; }
        .system .use[aria-current] { font-weight:600; box-shadow:inset 3px 0 var(--accent); }
        .system .use span { display:block; color:var(--muted); font-size:12px; font-weight:400; }
        .system .remove { width:36px; padding:0; color:var(--muted); }
        @media (max-width: 680px) {
          main.wide { max-width:380px; }
          .wide .columns { grid-template-columns:minmax(0, 1fr); gap:20px; }
          .systems { max-height:200px; } }
        .err { margin:0 0 6px; padding:9px 11px; border-radius:6px; background:var(--err-bg);
               color:var(--err-fg); font-size:13px; }
        .hint { color:var(--muted); font-size:12px; margin-top:4px; }
        .secret { -webkit-text-security:disc; text-security:disc; }
        label.check { display:flex; align-items:center; gap:8px; font-weight:400; margin-top:16px; }
        label.check input { width:auto; margin:0; }
    `;
