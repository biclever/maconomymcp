/**
 * JSON as Maconomy sends it, number text kept: `JSON.parse` would turn 40.0 into 40 and round
 * large numbers, while the LLM should see a value exactly as Maconomy has it. Numbers from
 * Maconomy are [LosslessNumber]s (their text in `.value`); numbers from tool arguments, which the
 * MCP SDK parsed, are plain JS numbers. Both serialize as written.
 */
import { LosslessNumber, isLosslessNumber, parse as losslessParse, stringify as losslessStringify } from "lossless-json";

export { LosslessNumber, isLosslessNumber };

export type Json = null | boolean | string | number | LosslessNumber | Json[] | JsonObject;
export type JsonObject = { [key: string]: Json };

export function parseJson(text: string): Json {
  return losslessParse(text) as Json;
}

/** Compact JSON, as Kotlin's `JsonElement.toString()`. */
export function toJson(value: Json | undefined): string {
  return losslessStringify(value) ?? "null";
}

/** Indented by one space, as the Kotlin server's `pretty`. */
export function toPrettyJson(value: Json): string {
  return losslessStringify(value, undefined, 1) ?? "null";
}

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !isLosslessNumber(v);
}

export function isArray(v: unknown): v is Json[] {
  return Array.isArray(v);
}

/** A string, number or boolean: Kotlin's `JsonPrimitive` without `JsonNull`. */
export function isPrimitive(v: unknown): v is string | number | boolean | LosslessNumber {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" || isLosslessNumber(v);
}

/** A primitive's text — a number as written, a boolean as true/false; undefined otherwise (`contentOrNull`). */
export function content(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (isLosslessNumber(v)) return v.value;
  return undefined;
}

/** `o[key]`'s text when it is a primitive. */
export function text(o: unknown, key: string): string | undefined {
  return isObject(o) ? content(o[key]) : undefined;
}

/** `o[key]` when it is an object. */
export function obj(o: unknown, key: string): JsonObject | undefined {
  if (!isObject(o)) return undefined;
  const v = o[key];
  return isObject(v) ? v : undefined;
}

/** `o[key]` when it is an array. */
export function arr(o: unknown, key: string): Json[] | undefined {
  if (!isObject(o)) return undefined;
  const v = o[key];
  return Array.isArray(v) ? v : undefined;
}

/** A JSON boolean (not a string "true"), else undefined. */
export function bool(o: unknown, key: string): boolean | undefined {
  if (!isObject(o)) return undefined;
  const v = o[key];
  return typeof v === "boolean" ? v : undefined;
}

/** A number written in exponent notation as plain decimals: 4E+1 → 40, 1.5e-2 → 0.015. */
export function plainNumber(s: string): string {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(s.trim());
  if (!m) return s;
  const [, sign, intPart, fracPart = "", expText] = m;
  // All digits, and where the decimal point goes in them.
  let digits = intPart + fracPart;
  let point = intPart.length + Number(expText);
  if (digits === "") return s;
  while (digits.length > 1 && digits[0] === "0" && point > 1) {
    digits = digits.slice(1);
    point--;
  }
  let out: string;
  if (point <= 0) out = "0." + "0".repeat(-point) + digits;
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length);
  else out = digits.slice(0, point) + "." + digits.slice(point);
  return sign === "-" ? "-" + out : out;
}
