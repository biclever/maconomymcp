// Bundles with esbuild: `server` → dist/server/index.js (everything in one file, so the
// .mcpb needs no node_modules), `tests` → out/test/*.test.js for `node --test`.
// Markdown is imported as text: the default INSTRUCTIONS.md is part of the bundle.
import { build } from "esbuild";
import { readdirSync, rmSync, mkdirSync, copyFileSync } from "node:fs";

const target = process.argv[2];
const common = {
  bundle: true,
  platform: "node",
  target: "node18",
  format: "esm",
  loader: { ".md": "text" },
  // Some bundled CommonJS code calls require(); ESM output has none of its own.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
};

if (target === "server") {
  rmSync("dist", { recursive: true, force: true });
  await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/server/index.js" });
  mkdirSync("dist/server", { recursive: true });
  // The file an installation's owner edits; the same text is the built-in default.
  copyFileSync("src/INSTRUCTIONS.md", "dist/server/INSTRUCTIONS.md");
} else if (target === "tests") {
  rmSync("out", { recursive: true, force: true });
  const entryPoints = readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
  await build({ ...common, entryPoints, outdir: "out/test", external: [] });
} else {
  console.error("usage: node scripts/build.mjs server|tests");
  process.exit(2);
}
