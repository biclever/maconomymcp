/**
 * Environment variables as the server reads them: trimmed, blank as unset. A Claude Desktop
 * extension passes its settings as environment variables, and an optional setting left empty may
 * arrive as its unreplaced placeholder (`${user_config.files_dir}`): that is unset too.
 */
export type Env = (name: string) => string | undefined;

export const processEnv: Env = (name) => {
  const v = process.env[name]?.trim();
  if (v === undefined || v === "" || /^\$\{user_config\.[^}]*\}$/.test(v)) return undefined;
  return v;
};

/** "true"/"false" in any case, else undefined (Kotlin's `toBooleanStrictOrNull` on a lower-cased value). */
export function booleanOf(v: string | undefined): boolean | undefined {
  const s = v?.toLowerCase();
  return s === "true" ? true : s === "false" ? false : undefined;
}

/** A whole number, else undefined. */
export function intOf(v: string | undefined): number | undefined {
  return v !== undefined && /^[+-]?\d+$/.test(v) ? Number(v) : undefined;
}
