/**
 * Maconomy MCP over stdio. stdout carries only JSON-RPC: anything else written there corrupts the
 * stream, so console.log is sent to stderr before anything runs. On exit — the client closing
 * stdin, or killing the process — the instances held open on Maconomy are closed.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as Audit from "./audit.js";
import { logger } from "./log.js";
import { buildTools, instructions } from "./server.js";
import { Session, readConfig } from "./session.js";
import { serve } from "./tools.js";

console.log = console.error;
console.info = console.error;

/** package.json's version, put in by the build (scripts/build.mjs). */
declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "dev";
const log = logger("maconomymcp");

async function main(): Promise<void> {
  const session = new Session(readConfig());
  log.info(
    `maconomymcp ${VERSION} starting (stdio, Node ${process.versions.node}), ` +
      (session.config.readOnly ? "read-only" : "changes allowed when the sign-in allows them"),
  );
  Audit.configure("maconomymcp", session.config.auditDir, () => session.label());

  const server = new Server({ name: "maconomymcp", version: VERSION }, { capabilities: { tools: { listChanged: false } }, instructions: instructions(session) });
  serve(server, buildTools(session));

  let closing = false;
  const exit = async (code: number) => {
    if (closing) return;
    closing = true;
    // Give the log-offs a few seconds at most.
    const timer = setTimeout(() => process.exit(code), 5_000);
    session.signIn.close();
    try {
      await session.close();
    } catch {
      // best effort
    }
    clearTimeout(timer);
    process.exit(code);
  };
  process.stdin.on("end", () => void exit(0));
  process.stdin.on("close", () => void exit(0));
  process.on("SIGINT", () => void exit(0));
  process.on("SIGTERM", () => void exit(0));

  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  log.warn("maconomymcp failed to start", e);
  process.exit(1);
});
