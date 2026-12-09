/**
 * A container specification cut down for the LLM: optionally one pane and only the fields and
 * foreign keys matching a search, the actions always whole ([filter]), written one line each
 * ([render]). A large container's specification is several hundred thousand characters of JSON
 * (`jobs`: ~700K, 1,100 fields); this view is a fraction of that.
 *
 * Shape (containers API 5.0): `panes.<pane>` has `title`, `entity`, `actions` (name → {title}),
 * `fields` (name → {type, title, key, mandatory, create, update, …, enumType, subtypeContainer,
 * references}) and `foreignKeys` (name → {title, fieldReferences, links}). Anything else is
 * printed generically, so a different version degrades instead of breaking.
 */
import { ArgumentError } from "./errors.js";
import { type Json, type JsonObject, arr, bool, content, isArray, isLosslessNumber, isObject, isPrimitive, obj, text, toJson } from "./json.js";

/** The heading of a pane kept only for its actions by [filter]. */
const FIELDS_NOT_SHOWN = "fields not shown (other pane or search), its actions:";

/** Fields and foreign keys are filtered by a search; actions are always listed whole. */
const SEARCHED = ["fields", "foreignKeys"];
const ACTIONS_ONLY = new Set(["paneName", "title", "actions"]);
const TOP_SKIPPED = new Set(["panes", "links", "meta", "relatedContainers"]);
const PANE_PARTS = new Set(["paneName", "title", "entity", "actions", "fields", "foreignKeys", "links"]);

/** Field attributes printed in their own way, or not at all when they hold the usual value. */
const FIELD_SHOWN = new Set(["name", "type", "title", "enumType", "subtypeContainer", "references"]);
const FIELD_DEFAULTS: Record<string, string> = { maxLength: "255", suggestions: "none" };

function pick(o: JsonObject, keep: (k: string) => boolean): JsonObject {
  return Object.fromEntries(Object.entries(o).filter(([k]) => keep(k)));
}

/**
 * [spec] with only the pane [pane] (any pane when undefined) and, when [search] is given, only the
 * fields and foreign keys a word of it matches — in the name or any text, such as the title. A
 * pane's actions are never filtered, and every other pane that has actions stays with its title
 * and actions only, so the container's actions are always listed whole. `relatedContainers` keeps
 * the enum containers of the fields kept.
 */
export function filter(spec: JsonObject, pane: string | undefined, search: string | undefined): JsonObject {
  const panes = obj(spec, "panes");
  if (!panes) return spec;
  const words = (search ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((w) => w !== "");
  const noPane = pane === undefined || pane.trim() === "";
  if (noPane && words.length === 0) return spec;
  let chosen: Set<string>;
  if (noPane) chosen = new Set(Object.keys(panes));
  else {
    const found = Object.keys(panes).find((k) => k.toLowerCase() === pane!.toLowerCase());
    if (found === undefined) throw new ArgumentError(`no pane '${pane}'; the panes are ${Object.keys(panes).join(", ")}`);
    chosen = new Set([found]);
  }

  let hits = 0;
  const kept: JsonObject = {};
  for (const [name, p] of Object.entries(panes)) {
    if (!isObject(p)) continue;
    if (chosen.has(name)) {
      if (words.length === 0) {
        kept[name] = p;
        continue;
      }
      const parts: JsonObject = {};
      for (const part of SEARCHED) if (p[part] !== undefined) parts[part] = keep(p[part], words);
      const matched = Object.values(parts).reduce((n: number, v) => n + size(v), 0) + (p.actions !== undefined ? size(keep(p.actions, words)) : 0);
      if (matched > 0) {
        hits += matched;
        kept[name] = { ...pick(p, (k) => k !== "links"), ...parts };
        continue;
      }
    }
    if (size(p.actions) > 0) kept[name] = pick(p, (k) => ACTIONS_ONLY.has(k));
  }
  if (words.length === 0) return { ...spec, panes: kept };
  if (hits === 0) {
    throw new ArgumentError(`no field, foreign key or action matches ${words.map((w) => `"${w}"`).join(" or ")}` + (noPane ? "" : ` in pane '${pane}'`));
  }
  const enums = new Set(
    Object.values(kept)
      .flatMap((p) => entries((p as JsonObject).fields))
      .map(([, f]) => text(f, "subtypeContainer"))
      .filter((x): x is string => x !== undefined),
  );
  const relatedSource = obj(spec, "relatedContainers");
  const result: JsonObject = { ...pick(spec, (k) => k !== "links" && k !== "relatedContainers"), panes: kept };
  if (relatedSource) result.relatedContainers = pick(relatedSource, (k) => enums.has(k));
  return result;
}

/**
 * [render], or when that is longer than [max] the outline: per pane its actions and the names of
 * its fields and foreign keys, for a second call with pane and search.
 */
export function renderWithin(container: string, spec: JsonObject, max: number): string {
  const full = render(container, spec);
  return full.length <= max ? full : outline(container, spec);
}

/** Pane titles, actions, field and foreign key names — no attributes. */
export function outline(container: string, spec: JsonObject): string {
  let s =
    `Specification of ${container}, names only: in full it is too large for one response. For a field's ` +
    "type, title and flags call again with pane and/or search (words in the field names or titles).\n";
  const panes = obj(spec, "panes");
  if (!panes) return s;
  for (const [name, p] of Object.entries(panes)) {
    if (!isObject(p)) continue;
    const fields = entries(p.fields);
    s += `\n## pane ${name}`;
    const title = text(p, "title");
    if (title !== undefined) s += ` "${title}"`;
    if (!("fields" in p)) {
      s += ` — ${FIELDS_NOT_SHOWN}\n`;
      const a = actions(p);
      if (a !== undefined) s += a + "\n";
      continue;
    }
    s += ` — ${fields.length} field${fields.length === 1 ? "" : "s"}\n`;
    const a = actions(p);
    if (a !== undefined) s += a + "\n";
    s += "fields: " + fields.map(([n]) => n).join(", ") + "\n";
    const keys = entries(p.foreignKeys);
    if (keys.length > 0) s += "foreign keys: " + keys.map(([n]) => n).join(", ") + "\n";
  }
  return s;
}

/** One line per field, foreign key and action. */
export function render(container: string, spec: JsonObject): string {
  let s = `Specification of ${container}`;
  const top = attributes(pick(spec, (k) => !TOP_SKIPPED.has(k)));
  if (top !== "") s += ` (${top})`;
  s +=
    ".\nField lines: name type \"title\", then the flags that are true (key, mandatory, create = settable on a new " +
    "record, update = changeable, …); enum=<type> values=<container to maconomy_filter>; refs = its foreign keys.\n" +
    'Foreign key lines: name "title" (field=field in the target, …); search = maconomy_search_foreign_key works.\n';
  const panes = obj(spec, "panes");
  if (!panes) return s;
  for (const [name, p] of Object.entries(panes)) {
    if (!isObject(p)) continue;
    const fields = entries(p.fields);
    s += `\n## pane ${name}`;
    const title = text(p, "title");
    if (title !== undefined) s += ` "${title}"`;
    if (!("fields" in p)) {
      s += ` — ${FIELDS_NOT_SHOWN}\n`;
      const a = actions(p);
      if (a !== undefined) s += a + "\n";
      continue;
    }
    const entity = text(p, "entity");
    if (entity !== undefined) s += `, entity ${entity}`;
    s += ` — ${fields.length} field${fields.length === 1 ? "" : "s"}`;
    const extra = attributes(pick(p, (k) => !PANE_PARTS.has(k)));
    if (extra !== "") s += ` (${extra})`;
    s += "\n";
    const a = actions(p);
    if (a !== undefined) s += a + "\n";
    for (const [n, f] of fields) s += field(n, f) + "\n";
    const keys = entries(p.foreignKeys);
    if (keys.length > 0) {
      s += "foreign keys:\n";
      for (const [n, k] of keys) s += foreignKey(n, k) + "\n";
    }
  }
  return s;
}

/** `actions: name "title", …`, or undefined when the pane has none. */
function actions(o: JsonObject): string | undefined {
  const list = entries(o.actions);
  if (list.length === 0) return undefined;
  return (
    "actions: " +
    list
      .map(([n, a]) => {
        const title = text(a, "title");
        return n.replace(/^action:/, "") + (title !== undefined ? ` "${title}"` : "");
      })
      .join(", ")
  );
}

function field(name: string, e: Json): string {
  if (!isObject(e)) return name;
  const parts = [name];
  const type = text(e, "type");
  if (type !== undefined) parts.push(type);
  const title = text(e, "title");
  if (title !== undefined && title.toLowerCase() !== name.toLowerCase()) parts.push(`"${title}"`);
  for (const [k, v] of Object.entries(e)) {
    if (FIELD_SHOWN.has(k)) continue;
    if (v === null) continue;
    if (!isPrimitive(v)) parts.push(`${k}=${toJson(v)}`);
    else if (typeof v === "boolean") {
      if (v) parts.push(k);
    } else if (FIELD_DEFAULTS[k] === content(v)) continue;
    else parts.push(`${k}=${value(v)}`);
  }
  const enumType = text(e, "enumType");
  if (enumType !== undefined) parts.push(`enum=${enumType}`);
  const subtype = text(e, "subtypeContainer");
  if (subtype !== undefined) parts.push(`values=${subtype}`);
  const refs = (arr(e, "references") ?? []).map((r) => (isPrimitive(r) ? content(r) : undefined)).filter((x): x is string => x !== undefined);
  if (refs.length > 0) parts.push(`refs=${refs.join(",")}`);
  return parts.join(" ");
}

function foreignKey(name: string, e: Json): string {
  if (!isObject(e)) return name;
  const parts = [name];
  const title = text(e, "title");
  if (title !== undefined) parts.push(`"${title}"`);
  const refs = (arr(e, "fieldReferences") ?? []).filter(isObject);
  if (refs.length > 0) {
    parts.push(
      "(" +
        refs
          .map((r) => {
            const f = text(r, "field") ?? "";
            const t = text(r, "foreignField");
            return (t === undefined || t === f ? f : `${f}=${t}`) + (bool(r, "supplement") === true ? " supplement" : "");
          })
          .join(", ") +
        ")",
    );
  }
  if (bool(e, "incomplete") === true) parts.push("incomplete");
  if (linkNames(e.links).some((l) => l.endsWith(":search"))) parts.push("search");
  parts.push(attributes(pick(e, (k) => !["name", "title", "fieldReferences", "incomplete", "links"].includes(k))));
  return parts.filter((p) => p !== "").join(" ");
}

function keep(e: Json, words: string[]): Json {
  if (isObject(e)) return Object.fromEntries(Object.entries(e).filter(([n, v]) => matches(n, v, words)));
  if (isArray(e)) return e.filter((v) => matches(text(v, "name") ?? "", v, words));
  return e;
}

function size(e: Json | undefined): number {
  if (isObject(e)) return Object.keys(e).length;
  if (isArray(e)) return e.length;
  return 0;
}

/** A word in the name or in any text of the entry, links aside (they hold URLs). */
function matches(name: string, v: Json, words: string[]): boolean {
  const all = [name.toLowerCase(), ...texts(v).map((t) => t.toLowerCase())];
  return words.some((w) => all.some((t) => t.includes(w)));
}

function texts(e: Json): string[] {
  if (isObject(e)) return Object.entries(e).flatMap(([k, v]) => (k === "links" || k === "type" ? [] : texts(v)));
  if (isArray(e)) return e.flatMap(texts);
  if (typeof e === "string") return [e];
  return [];
}

/** name → entry, from an object keyed by name or an array of objects with a `name`. */
function entries(e: Json | undefined): [string, Json][] {
  if (isObject(e)) return Object.entries(e);
  if (isArray(e)) return e.map((v) => [text(v, "name") ?? toJson(v), v]);
  return [];
}

/** Generic `key=value` / bare true flags, for attributes this view has no special form for. */
function attributes(o: JsonObject): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === null) continue;
    if (k === "links") {
      const names = linkNames(v);
      if (names.length > 0) out.push(`links=[${names.join(",")}]`);
    } else if (typeof v === "boolean") {
      if (v) out.push(k);
    } else if (isPrimitive(v)) out.push(`${k}=${value(v)}`);
    else if (isArray(v) && v.every(isPrimitive)) out.push(`${k}=[${v.map((x) => content(x)).join(",")}]`);
    else out.push(`${k}=${toJson(v)}`);
  }
  return out.join(" ");
}

function value(v: string | number | boolean | import("./json.js").LosslessNumber): string {
  if (typeof v === "string" && (v === "" || /[\s"]/.test(v))) return JSON.stringify(v);
  return isLosslessNumber(v) ? v.value : String(v);
}

function linkNames(links: Json | undefined): string[] {
  if (isObject(links)) return Object.keys(links).sort();
  if (isArray(links)) return links.map((l) => text(l, "rel")).filter((x): x is string => x !== undefined).sort();
  return [];
}

/**
 * Which of a pane's fields are of type amount in [spec]: a field is looked up in the pane of the
 * same name, else in any pane that has it (a filter or search result may come from a pane the specification
 * names differently).
 */
export function amountFields(spec: JsonObject): (pane: string, fields: string[]) => string[] {
  const panes = obj(spec, "panes") ?? {};
  const typeIn = (pane: string, field: string) => text(obj(obj(panes, pane), "fields")?.[field], "type");
  const typeOf = (pane: string, field: string) =>
    typeIn(pane, field) ?? Object.keys(panes).map((p) => typeIn(p, field)).find((t) => t !== undefined);
  return (pane, fields) => fields.filter((f) => typeOf(pane, f)?.toLowerCase() === "amount");
}
