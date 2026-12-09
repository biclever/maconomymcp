/**
 * The instructions an installation's owner may edit, sent to the assistant as part of the server
 * instructions: the file MACONOMY_INSTRUCTIONS_FILE names, else `~/.maconomymcp/INSTRUCTIONS.md`,
 * which the server creates on first start ([createIfMissing]) so the user finds it. A missing or
 * empty file means the built-in default, never "no instructions", so a rule such as "confirm
 * before any change" cannot be lost by deleting the file. HTML comments are for the person
 * editing and are not sent.
 *
 * Read once, at startup: an edit takes effect when the server restarts. What must hold whatever
 * the file says (read-only, warnings) stays in the server's code.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const FILE = "INSTRUCTIONS.md";

/** The paragraph for the server instructions. [where] names the file for the assistant. */
export function section(file: string | undefined, fallback: string, where = file !== undefined ? `the file ${file}` : FILE): string {
  return (
    `This installation's instructions (${where}, written by its owner — follow them):\n\n` +
    text(file, fallback) +
    "\n\n" +
    "When you learn something about this installation that a later conversation would need — a valid value, " +
    "a rule its users follow, a fact the user states — offer it to the user as a short note to add to " +
    `${where}. You cannot write to that file yourself.`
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

/**
 * Creates [file] when there is none: how to edit it, and the built-in default [fallback] inside a
 * comment. Until the owner writes text of their own the default stays in effect — also a newer
 * version's. Best-effort: a file that cannot be written just means the default.
 */
export function createIfMissing(file: string, fallback: string): void {
  try {
    if (existsSync(file)) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, template(fallback), "utf8");
  } catch {
    // the default applies
  }
}

/** A new instructions file: nothing in it but comments, so the built-in default applies. */
export function template(fallback: string): string {
  return `<!--
Instructions for the assistant, from you, the owner of this installation.

The server sends the text of this file to the assistant when it starts, so restart Claude (or
turn the extension off and on) after a change. Text inside comments like this one is not sent.
While the file has no text outside comments, the built-in default below applies, and a new
version of the server may bring a newer default.

Add what the assistant should know or do here: rules your users follow, valid values,
which other tools to use. The manual (README.md) has examples.
-->

<!-- The built-in default. To change it, write your own text outside this comment; copy from it
what you want to keep:

${clean(fallback)}
-->
`;
}

function clean(t: string): string {
  return t.replace(/^﻿/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
}
