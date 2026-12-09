/**
 * The files folder (`MACONOMY_FILES_DIR`): downloads and results too long for one response are
 * saved there, and only files there are read ([read]) or imported ([inside]). An MCP tool result
 * cannot hand the user a file, so the tools return paths.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { require } from "./errors.js";
import { type Download, charsetOf, decode, isText } from "./maconomyClient.js";

const TEXT_EXTENSIONS = new Set(["txt", "csv", "tsv", "json", "xml", "html", "htm", "log"]);

/** Excel reads a UTF-8 file as UTF-8 only with it. */
const BOM = "﻿";

/** Lines read at most when no limit is given. */
export const DEFAULT_LINES = 500;

const EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "text/csv": "csv",
  "text/plain": "txt",
  "text/html": "html",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};

function extension(file: string): string {
  return extname(file).replace(/^\./, "").toLowerCase();
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** [path] resolved, with symbolic links followed as far as it exists (Java's `canonicalFile`). */
function canonical(path: string): string {
  const abs = resolve(path);
  if (existsSync(abs)) return realpathSync.native(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(canonical(parent), abs.slice(parent.length).replace(/^[\\/]+/, ""));
}

/** Writes [lines] as `<name>.tsv` in [dir] — UTF-8 with BOM, CRLF — and returns the file. */
export function saveTable(dir: string, name: string, lines: string[]): string {
  ensure(dir);
  const f = unique(dir, sanitize(`${name}.tsv`));
  writeFileSync(f, BOM + lines.join("\r\n") + "\r\n", "utf8");
  return f;
}

/**
 * [path], absolute or relative to [dir], as a file inside [dir]. Anything outside is refused: the
 * LLM must not read or upload other files of the user's.
 */
export function inside(dir: string, path: string): string {
  let p = path.trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  require(p !== "", "path is empty");
  const root = canonical(dir);
  const f = canonical(isAbsolute(p) ? p : join(root, p));
  const rel = relative(root, f);
  require(
    rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)),
    `${path} is outside the files folder ${root} (MACONOMY_FILES_DIR): only files in it can be used. ` +
      "Ask the user to put the file there, or copy it there if you can.",
  );
  return f;
}

/**
 * Lines of a text file: from line [offset] (1-based) on, at most [limit] lines and [max]
 * characters, cut at a whole line. With [search], only the lines containing one of its words
 * (case-insensitive), with their numbers, and line 1 — a table's header — always.
 */
export function read(file: string, offset: number, limit: number, search: string | undefined, max: number): string {
  require(isFile(file), `no file at ${file}`);
  const bytes = readFileSync(file);
  require(TEXT_EXTENSIONS.has(extension(file)) || !bytes.subarray(0, 8192).includes(0), `${file} is not a text file`);
  let lines = decode(bytes, "utf-8").replace(/^﻿/, "").split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === "") lines = lines.slice(0, -1);
  const words = (search ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  const start = Math.max(offset, 1);
  const numbered = lines
    .map((s, i) => [i + 1, s] as const)
    .filter(([n, s]) => (words.length === 0 ? n >= start : n === 1 || (n >= start && words.some((w) => s.toLowerCase().includes(w)))));
  let sb = "";
  let shown = 0;
  let last = start - 1;
  for (const [n, s] of numbered) {
    const line = words.length === 0 ? s : `${n}: ${s}`;
    if (shown >= limit || sb.length + line.length + 1 > max - 200) break;
    sb += line + "\n";
    shown++;
    last = n;
  }
  const head =
    words.length === 0
      ? `${file} — lines ${start}–${last} of ${lines.length}`
      : `${file} — ${numbered.filter(([n]) => n !== 1).length} lines containing ${words.map((w) => `"${w}"`).join(" or ")}` +
        (start > 1 ? ` from line ${start}` : "") +
        "; shown with their line numbers";
  const more = numbered.length - shown;
  const tail = more > 0 ? `\n… ${more} more ${words.length === 0 ? "lines" : "matches"}; next: offset=${last + 1}` : "";
  return `${head}\n${sb.trimEnd()}${tail}`;
}

function ensure(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // reported below
  }
  let ok = false;
  try {
    ok = statSync(dir).isDirectory();
  } catch {
    ok = false;
  }
  require(ok, `cannot create the files folder ${dir} (MACONOMY_FILES_DIR)`);
}

/**
 * Saves [download] in [dir] under [preferred], else the server's name, else the last part of
 * [url] with an extension for the content type. Never overwrites: a taken name gets " (n)".
 */
export function save(dir: string, download: Download, url: string, preferred: string | undefined): string {
  const name = sanitize(preferred !== undefined && preferred.trim() !== "" ? preferred : (download.fileName ?? defaultName(url, download.contentType)));
  ensure(dir);
  const target = unique(dir, name);
  writeFileSync(target, download.bytes);
  return target;
}

/** The file's text, if its type or name says it is text. */
export function textOf(file: string, contentType: string | undefined): string | undefined {
  const isTextFile = isText(contentType) || TEXT_EXTENSIONS.has(extension(file));
  return isTextFile ? decode(readFileSync(file), charsetOf(contentType)) : undefined;
}

/** A plain file name: no folders, no characters Windows forbids. */
export function sanitize(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = [...base]
    .map((c) => (c < " " || '<>:"/\\|?*'.includes(c) ? "_" : c))
    .join("")
    .trim()
    .replace(/\.+$/, "");
  return clean === "" ? "download" : clean;
}

export function defaultName(url: string, contentType: string | undefined): string {
  const last = url.replace(/\/+$/, "").split("/").pop() ?? "";
  const id = last.split("?")[0] || "download";
  const ext = (contentType !== undefined ? EXTENSIONS[contentType.split(";")[0].trim().toLowerCase()] : undefined) ?? "bin";
  return `maconomy-${id}.${ext}`;
}

export function unique(dir: string, name: string): string {
  let f = join(dir, name);
  const dot = name.lastIndexOf(".");
  const stem = dot >= 0 ? name.slice(0, dot) : name;
  const ext = dot >= 0 ? name.slice(dot) : "";
  let n = 1;
  while (existsSync(f)) f = join(dir, `${stem} (${n++})${ext}`);
  return f;
}

/** Bytes of a file, for the tools' answers. */
export function sizeOf(file: string): number {
  return statSync(file).size;
}
