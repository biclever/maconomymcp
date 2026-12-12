// Packs dist/ as maconomymcp-<version>.mcpb: the manifest gets the package version and the tool
// list the built server reports (asked over stdio, with the files folder and analystbox on so
// their tools count; analystbox is not called).
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
manifest.version = pkg.version;

const filesDir = mkdtempSync(join(tmpdir(), "mcpb-"));
const child = spawn(process.execPath, ["dist/server/index.js"], {
  env: { ...process.env, MACONOMY_FILES_DIR: filesDir, MACONOMY_ANALYZER: "true", ANALYSTBOX_URL: "http://localhost", ANALYSTBOX_KEY: "pack", LOG_LEVEL: "off" },
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = [];
let buf = "";
const done = new Promise((resolve) => {
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
      if (lines.length === 2) resolve();
    }
  });
});
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pack", version: "1" } } }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
await done;
child.stdin.end();
// A sentence ends at . ! or ? before a capital letter, a tool name (maconomy_run_action) or the
// end, so "e.g. submit" does not end one. A very short first sentence gets the next one too.
const SENTENCE = /^[\s\S]*?[.!?](?=\s+(?:[A-Z]|[a-z]+_[a-z_]+)|\s*$)/;
const firstSentence = (s) => {
  const first = (s.match(SENTENCE)?.[0] ?? s).trim();
  if (first.length >= 40 || first.length === s.trim().length) return first;
  return (first + " " + firstSentence(s.trim().slice(first.length))).trim();
};
// The files folder in a description is this build's temporary one: an installation has its own.
const withoutFilesDir = (s) => s.split(` (${filesDir})`).join("").split(filesDir).join("the files folder");
manifest.tools = lines[1].result.tools.map((t) => ({ name: t.name, description: firstSentence(withoutFilesDir(t.description)) }));

writeFileSync("dist/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
copyFileSync("README.md", "dist/README.md");
const out = `maconomymcp-${pkg.version}.mcpb`;
const cli = join("node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
execFileSync(process.execPath, [cli, "validate", "dist/manifest.json"], { stdio: "inherit" });
execFileSync(process.execPath, [cli, "pack", "dist", out], { stdio: "inherit" });
console.log(`Packed ${out}: ${manifest.tools.length} tools`);
