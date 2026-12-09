/**
 * A Maconomy data, filter or search response as compact text for the LLM: per pane, a TSV table
 * — field names once, one line per record — instead of JSON that repeats every field name and
 * link per record. Several times more rows fit under the response limit.
 *
 * ```
 * ## filter — rows 0–24
 * row	jobnumber	jobname	blocked
 * 0	400200025	Ny skola Kista	false
 * ```
 *
 * The card, one record of many fields, is `field<TAB>value` lines. Links are listed by name.
 * Output stops after the last whole row that fits in the limit and says where to go on.
 */
import { type Json, type JsonObject, content, isArray, isLosslessNumber, isObject, obj, plainNumber, text, toJson } from "./json.js";

/** Kept free in the limit for the closing note. */
const RESERVE = 300;

/**
 * Saves a pane's full table — the TSV lines, header first — that did not fit in the response, and
 * returns where, for the LLM to read on; undefined when files are off.
 */
export type Save = (pane: string, lines: string[]) => string | undefined;

/** Which of a pane's [fields] are of type amount (from the specification). */
export type Amounts = (pane: string, fields: string[]) => string[];

/** The note naming a pane's amount fields, or undefined when it shows none. */
export function amountsNote(amounts: Amounts | undefined, pane: string, fields: string[]): string | undefined {
  const a = amounts?.(pane, fields) ?? [];
  return a.length > 0 ? `amounts in hundredths (250000 = 2,500.00): ${a.join(", ")}` : undefined;
}

/** Lines within a character budget; [force] writes past it, for the closing notes. */
class Output {
  private sb = "";
  full = false;

  constructor(private readonly budget: number) {}

  /** Adds [s] if it fits; false (and full from then on) when it does not. */
  line = (s: string): boolean => {
    if (this.full || this.sb.length + s.length + 1 > this.budget) {
      this.full = true;
      return false;
    }
    this.sb += s + "\n";
    return true;
  };

  force(s: string): void {
    this.sb += s + "\n";
  }

  text(): string {
    return this.sb.trimEnd();
  }
}

/** How many of [items] [fits] takes before the first it refuses. */
function takeWhileCount<T>(items: T[], fits: (t: T) => boolean): number {
  let n = 0;
  for (const i of items) {
    if (!fits(i)) break;
    n++;
  }
  return n;
}

/**
 * [body] as text after [header] lines, or undefined when it is not data — no panes, or a
 * specification's — and the caller shows JSON. [pageLimit] is the limit a paged call (filter,
 * search) asked for: a page that is full may have more rows after it. A pane that does not fit
 * whole goes to [save].
 */
export function render(body: Json | undefined, header: string[], max: number, pageLimit?: number, save?: Save, amounts?: Amounts): string | undefined {
  if (!isObject(body)) return undefined;
  const panes = obj(body, "panes");
  if (!panes) return undefined;
  // A specification has panes too, with field definitions instead of records.
  if (Object.values(panes).some((p) => isObject(p) && "fields" in p)) return undefined;
  const out = new Output(max - RESERVE);
  header.forEach((h) => out.line(h));
  const top = linkNames(body.links);
  if (top.length > 0) out.line(`links: ${top.join(", ")}`);
  const skipped: string[] = [];
  for (const [name, p] of Object.entries(panes)) {
    if (!isObject(p)) continue;
    if (out.full) {
      const saved = save?.(name, name === "card" ? cardLines(p) : tableLines(p).lines);
      skipped.push(`${name} (${records(p).length} rows${saved !== undefined ? `, in full: ${saved}` : ""})`);
      continue;
    }
    if (name === "card") card(p, out, save, amounts);
    else table(name, p, out, pageLimit, save, amounts);
  }
  if (skipped.length > 0) {
    out.force(
      `… not shown, over the response limit: ${skipped.join(", ")}. Ask for fewer fields ` +
        "(maconomy_open_instance panes) or fewer rows" +
        (save !== undefined ? ", or read the saved files." : "."),
    );
  }
  return out.text();
}

function cardLines(pane: JsonObject): string[] {
  const data = obj(records(pane)[0], "data");
  if (!data) return [];
  return ["field\tvalue", ...Object.entries(data).map(([field, value]) => `${field}\t${cell(value)}`)];
}

function card(pane: JsonObject, out: Output, save?: Save, amounts?: Amounts): void {
  const rec = records(pane)[0] as JsonObject | undefined;
  out.line("");
  out.line("## card" + (rec === undefined ? " — no record" : ""));
  const paneLinks = linkNames(pane.links);
  if (paneLinks.length > 0) out.line(`links: ${paneLinks.join(", ")}`);
  if (rec === undefined) return;
  const recordLinks = linkNames(rec.links);
  if (recordLinks.length > 0) out.line(`record links: ${recordLinks.join(", ")}`);
  const note = amountsNote(amounts, "card", Object.keys(obj(rec, "data") ?? {}));
  if (note !== undefined) out.line(note);
  const lines = cardLines(pane).slice(1);
  const shown = takeWhileCount(lines, out.line);
  if (shown < lines.length) {
    const saved = save?.("card", cardLines(pane));
    out.force(
      `… ${lines.length - shown} more fields not shown, over the response limit` +
        (saved !== undefined ? `; all fields: ${saved} (maconomy_read_file)` : "") +
        ". Name the fields you need in maconomy_open_instance panes.",
    );
  }
}

/**
 * Every record of a pane with its row: the 0-based row, or in a tree table, where a record holds
 * its children in `records`, the dot index (`0.2.1`), parents before their children.
 */
function flatten(pane: JsonObject): [string, JsonObject][] {
  const offset = intOf(obj(pane, "meta")?.rowOffset) ?? 0;
  const out: [string, JsonObject][] = [];
  const walk = (recs: JsonObject[], prefix: string | undefined) => {
    recs.forEach((r, i) => {
      const row = prefix === undefined ? String(offset + i) : `${prefix}.${i}`;
      out.push([row, r]);
      walk(records(r), row);
    });
  };
  walk(records(pane), undefined);
  return out;
}

function isTree(pane: JsonObject): boolean {
  return records(pane).some((r) => records(r).length > 0);
}

/** A table pane's TSV lines, header first, and the links its rows share (undefined when they differ). */
function tableLines(pane: JsonObject): { lines: string[]; sameLinks: string[] | undefined } {
  const recs = flatten(pane);
  // Links shared by every row are said once; a links column only when rows differ.
  const rowLinks = recs.map(([, r]) => linkNames(r.links));
  const sameLinks = new Set(rowLinks.map((l) => l.join("\u0000"))).size <= 1;
  const fields = new Set<string>();
  for (const [, r] of recs) {
    const d = obj(r, "data");
    if (d) Object.keys(d).forEach((k) => fields.add(k));
  }
  const header = ["row", ...fields, ...(sameLinks ? [] : ["links"])].join("\t");
  const rows = recs.map(([row, r], i) => {
    const data = obj(r, "data");
    return [row, ...[...fields].map((f) => cell(data?.[f])), ...(sameLinks ? [] : [rowLinks[i].join(",")])].join("\t");
  });
  return { lines: [header, ...rows], sameLinks: sameLinks ? (rowLinks[0] ?? []) : undefined };
}

function table(name: string, pane: JsonObject, out: Output, pageLimit: number | undefined, save?: Save, amounts?: Amounts): void {
  const recs = records(pane);
  const meta = obj(pane, "meta");
  const offset = intOf(meta?.rowOffset) ?? 0;
  const total = intOf(meta?.rowTotalCount);
  const ofTotal = total !== undefined ? ` of ${total}` : "";
  out.line("");
  out.line(
    `## ${name} — ` +
      (recs.length === 0 ? `no rows${ofTotal}` : recs.length === 1 ? `row ${offset}${ofTotal}` : `rows ${offset}–${offset + recs.length - 1}${ofTotal}`),
  );
  const paneLinks = linkNames(pane.links);
  if (paneLinks.length > 0) out.line(`links: ${paneLinks.join(", ")}`);
  if (recs.length === 0) return;

  const t = tableLines(pane);
  const all = t.lines.length - 1;
  if (isTree(pane)) out.line("tree: row is a dot index (0.2 = third child of row 0), children follow their parent");
  if (t.sameLinks && t.sameLinks.length > 0) out.line(`every row's links: ${t.sameLinks.join(", ")}`);
  const note = amountsNote(amounts, name, t.lines[0].split("\t").slice(1));
  if (note !== undefined) out.line(note);
  out.line(t.lines[0]);
  const shown = takeWhileCount(t.lines.slice(1), out.line);
  const rowOf = (line: string) => line.split("\t")[0];
  if (shown < all) {
    const saved = save?.(name, t.lines);
    const nextRow = rowOf(t.lines[shown + 1]);
    // Paging counts top-level records only: go on from the top-level record cut off.
    let topLevel = 0;
    for (let i = 0; i < shown; i++) if (!rowOf(t.lines[i + 1]).includes(".")) topLevel++;
    const next = offset + topLevel - (nextRow.includes(".") ? 1 : 0);
    out.force(
      `… rows ${nextRow}–${rowOf(t.lines[t.lines.length - 1])} not shown, over the response limit` +
        (saved !== undefined ? `; all ${all} rows: ${saved} (maconomy_read_file, from line ${shown + 2})` : "") +
        (pageLimit !== undefined ? `; or next: offset=${next}` : "; or ask for fewer fields"),
    );
  } else if (pageLimit !== undefined && pageLimit > 0 && recs.length >= pageLimit && (total === undefined || offset + recs.length < total)) {
    out.force(`… the page is full, more rows may follow; next: offset=${offset + recs.length}`);
  }
}

function records(pane: Json | undefined): JsonObject[] {
  const r = isObject(pane) ? pane.records : undefined;
  return isArray(r) ? r.filter(isObject) : [];
}

function intOf(v: Json | undefined): number | undefined {
  const c = content(v);
  return c !== undefined && /^[+-]?\d+$/.test(c) ? Number(c) : undefined;
}

/** Link names, `self` left out: it is in every response and says nothing. */
function linkNames(links: Json | undefined): string[] {
  let names: string[] = [];
  if (isObject(links)) names = Object.keys(links);
  else if (isArray(links)) names = links.map((l) => text(l, "rel") ?? (typeof l === "string" ? l : undefined)).filter((x): x is string => x !== undefined);
  return names.filter((n) => n !== "self").sort();
}

/** A value as one TSV cell: as Maconomy sends it, with tab, line break and backslash escaped. */
export function cell(value: Json | undefined): string {
  let s: string;
  if (value === undefined || value === null) s = "";
  // Maconomy sometimes sends 40 as 4E+1.
  else if (isLosslessNumber(value)) s = /[eE]/.test(value.value) ? plainNumber(value.value) : value.value;
  else if (typeof value === "number") s = /[eE]/.test(String(value)) ? plainNumber(String(value)) : String(value);
  else if (typeof value === "string" || typeof value === "boolean") s = String(value);
  else s = toJson(value);
  if (!/[\\\t\n\r]/.test(s)) return s;
  return s.replace(/[\\\t\n\r]/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" })[c]!);
}
