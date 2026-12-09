/**
 * Tool registration for the low-level MCP SDK server: tools are plain records with a raw JSON
 * input schema, so their descriptions stay exactly as written. A handler returns text; any error
 * becomes an error result `Error: <message>`, so handlers validate by throwing and never build
 * results. Every call is recorded in the [Audit] log.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as Audit from "./audit.js";
import { type Json, type JsonObject, content, isArray, isObject, isPrimitive } from "./json.js";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Annotations for the usual kinds of tool. */
export const Annotations = {
  /** Reads from the remote system. */
  readOnly: { readOnlyHint: true, openWorldHint: true } as ToolAnnotations,
  /** Reads local files only. */
  readOnlyLocal: { readOnlyHint: true, openWorldHint: false } as ToolAnnotations,
  /** Changes data in the remote system; clients ask the user before running it. */
  write: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as ToolAnnotations,
};

export interface InputSchema {
  type: "object";
  properties: Record<string, JsonObject>;
  required?: string[];
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: InputSchema;
  annotations: ToolAnnotations;
  handler: (args: Args) => Promise<string>;
}

/** A tool; [schema] defaults to no arguments, [annotations] to a read of the remote system. */
export function tool(
  name: string,
  description: string,
  handler: (args: Args) => Promise<string>,
  schema: InputSchema = { type: "object", properties: {} },
  annotations: ToolAnnotations = Annotations.readOnly,
): Tool {
  return { name, description, inputSchema: schema, annotations, handler };
}

/** Answers tools/list and tools/call on [server] with [tools]. */
export function serve(server: Server, tools: Tool[]): void {
  const byName = new Map(tools.map((t) => [t.name, t]));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const t = byName.get(name);
    const start = Date.now();
    if (!t) return { content: [{ type: "text" as const, text: `Error: unknown tool '${name}'` }], isError: true };
    try {
      const text = await t.handler(new Args(isObject(args) ? (args as JsonObject) : undefined));
      Audit.record(name, args as JsonObject | undefined, true, text, Date.now() - start);
      return { content: [{ type: "text" as const, text }] };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      Audit.record(name, args as JsonObject | undefined, false, `Error: ${message}`, Date.now() - start);
      return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  });
}

/** Typed access to a tool call's arguments. Blank strings count as absent. */
export class Args {
  constructor(readonly json: JsonObject | undefined) {}

  get(name: string): Json | undefined {
    const v = this.json?.[name];
    return v === null ? undefined : v;
  }

  string(name: string): string | undefined {
    const v = this.get(name);
    const c = isPrimitive(v) ? content(v) : undefined;
    return c !== undefined && c.trim() !== "" ? c : undefined;
  }

  requireString(name: string): string {
    const s = this.string(name);
    if (s === undefined) throw new Error(`'${name}' is required`);
    return s;
  }

  int(name: string): number | undefined {
    const c = content(this.get(name));
    if (c === undefined || !/^[+-]?\d+$/.test(c.trim())) return undefined;
    const n = Number(c);
    return Number.isSafeInteger(n) && Math.abs(n) <= 2 ** 31 - 1 ? n : undefined;
  }

  boolean(name: string): boolean | undefined {
    const v = this.get(name);
    if (typeof v === "boolean") return v;
    const c = content(v);
    return c === "true" ? true : c === "false" ? false : undefined;
  }

  obj(name: string): JsonObject | undefined {
    const v = this.get(name);
    return isObject(v) ? v : undefined;
  }

  array(name: string): Json[] | undefined {
    const v = this.get(name);
    return isArray(v) ? v : undefined;
  }

  strings(name: string): string[] {
    return (this.array(name) ?? []).map((v) => (isPrimitive(v) ? content(v) : undefined)).filter((s): s is string => s !== undefined);
  }
}

/**
 * Builds a tool's input schema:
 * ```
 * schema((s) => {
 *   s.string("query", "Search terms.", true);
 *   s.integer("limit", "Maximum rows.");
 * })
 * ```
 */
export function schema(build: (s: SchemaBuilder) => void): InputSchema {
  const b = new SchemaBuilder();
  build(b);
  const s: InputSchema = { type: "object", properties: b.properties };
  if (b.required.length > 0) s.required = b.required;
  return s;
}

export class SchemaBuilder {
  readonly properties: Record<string, JsonObject> = {};
  readonly required: string[] = [];

  /** Any property; [extra] adds keys beyond type and description (items, enum, …). */
  property(name: string, type: string | undefined, description: string, required = false, extra: JsonObject = {}): void {
    const p: JsonObject = {};
    if (type !== undefined) p.type = type;
    p.description = description;
    Object.assign(p, extra);
    this.properties[name] = p;
    if (required) this.required.push(name);
  }

  string(name: string, description: string, required = false): void {
    this.property(name, "string", description, required);
  }

  integer(name: string, description: string, required = false): void {
    this.property(name, "integer", description, required);
  }

  boolean(name: string, description: string, required = false): void {
    this.property(name, "boolean", description, required);
  }

  obj(name: string, description: string, required = false): void {
    this.property(name, "object", description, required);
  }

  stringArray(name: string, description: string, required = false): void {
    this.property(name, "array", description, required, { items: { type: "string" } });
  }

  /** A property of any JSON type. */
  any(name: string, description: string, required = false): void {
    this.property(name, undefined, description, required);
  }
}
