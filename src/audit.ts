/**
 * Audit log of every tool call — one JSON line per call, in `<dir>/<server>-YYYY-MM.jsonl`.
 *
 * Its first use is reviewing whether the LLM finds the right tools: which tools it called in what
 * order (`session` + `seq`), with which arguments, and what came back (`ok`, `error`, the start of
 * the result). It doubles as a general audit of what was read and changed, and by whom (`user`).
 *
 * Off unless configured with a directory. Argument values whose names look secret (password,
 * secret, token) are masked. Writing never fails a tool call: a write error is logged once and the
 * log is skipped. The format is the same as the Kotlin servers'.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "./json.js";
import { logger } from "./log.js";

const log = logger("Audit");

/** How much of each result goes into the log. */
export const RESULT_PREVIEW_CHARS = 1000;

const SECRET_NAME = /pass(word)?|secret|token|credential/i;

let dir: string | undefined;
let server = "";
let user: () => string | undefined = () => undefined;
const session = randomBytes(4).toString("hex");
let seq = 0;
let failed = false;

/** ISO time with the local offset, as Java's ISO_OFFSET_DATE_TIME. */
function now(): string {
  const d = new Date();
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`
  );
}

function file(): string {
  const d = new Date();
  return join(dir!, `${server}-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.jsonl`);
}

/**
 * Turns auditing on when [directory] is given. Call once at startup, before tools run; [who] names
 * the signed-in user and system for each line (undefined when not signed in).
 */
export function configure(serverName: string, directory: string | undefined, who: () => string | undefined = () => undefined): void {
  server = serverName;
  user = who;
  dir = directory;
  if (dir !== undefined) {
    log.info(`Auditing tool calls to ${file()}`);
    write({ ts: now(), server, session, event: "start" });
  }
}

export function enabled(): boolean {
  return dir !== undefined;
}

/** Records one tool call. [result] is the text returned to the LLM (the error message on failure). */
export function record(tool: string, args: JsonObject | undefined, ok: boolean, result: string, millis: number): void {
  if (dir === undefined) return;
  let who: string | undefined;
  try {
    who = user();
  } catch {
    who = undefined;
  }
  const line: Record<string, unknown> = { ts: now(), server, session, seq: ++seq };
  if (who !== undefined) line.user = who;
  line.tool = tool;
  line.args = args ? mask(args) : {};
  line.ok = ok;
  line.ms = millis;
  if (ok) {
    line.resultChars = result.length;
    line.result = result.length <= RESULT_PREVIEW_CHARS ? result : result.slice(0, RESULT_PREVIEW_CHARS) + "…";
  } else {
    line.error = result;
  }
  write(line);
}

function mask(e: unknown, name?: string): unknown {
  if (name !== undefined && SECRET_NAME.test(name)) return "***";
  if (Array.isArray(e)) return e.map((v) => mask(v));
  if (typeof e === "object" && e !== null) return Object.fromEntries(Object.entries(e).map(([k, v]) => [k, mask(v, k)]));
  return e;
}

function write(line: Record<string, unknown>): void {
  try {
    mkdirSync(dir!, { recursive: true });
    appendFileSync(file(), JSON.stringify(line) + "\n", "utf8");
  } catch (e) {
    if (!failed) log.warn(`Could not write the audit log in ${dir}`, e);
    failed = true;
  }
}
