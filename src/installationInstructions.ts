/**
 * The instructions an installation's owner may edit, sent to the assistant as part of the server
 * instructions: the file MACONOMY_INSTRUCTIONS_FILE names, else `INSTRUCTIONS.md` next to the
 * server. A missing or empty file means the built-in default, never "no instructions", so a rule
 * such as "confirm before any change" cannot be lost by deleting the file. HTML comments are for
 * the person editing and are not sent.
 *
 * Read once, at startup: an edit takes effect when the server restarts. What must hold whatever
 * the file says (read-only, warnings) stays in the server's code.
 */
import { readFileSync, statSync } from "node:fs";

export const FILE = "INSTRUCTIONS.md";

/** The paragraph for the server instructions. [where] names the file for the assistant. */
export function section(file: string | undefined, fallback: string, where = `${FILE} next to the server`): string {
  return (
    `This installation's instructions (${where}, written by its owner — follow them):\n\n` +
    text(file, fallback) +
    "\n\n" +
    "When you learn something about this installation that a later conversation would need — a valid value, " +
    "a rule its users follow, a fact the user states — offer it to the user as a short note to add to " +
    `${FILE}. You cannot write to that file yourself.`
  );
}

/** The file's text without comments, or [fallback] when there is no file or nothing in it. */
export function text(file: string | undefined, fallback: string): string {
  let own: string | undefined;
  try {
    if (file !== undefined && statSync(file).isFile()) own = clean(readFileSync(file, "utf8"));
  } catch {
    own = undefined;
  }
  return own !== undefined && own !== "" ? own : clean(fallback);
}

function clean(t: string): string {
  return t.replace(/^﻿/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
}
