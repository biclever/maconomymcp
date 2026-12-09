import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { AnalystboxClient, analystboxTools, normalizeAnalystboxUrl, readAnalystboxConfig } from "../src/analystbox.js";
import { Args } from "../src/tools.js";

interface Seen {
  method: string;
  path: string;
  authorization?: string;
  body: Record<string, unknown>;
}

describe("analystbox", () => {
  let server: Server;
  let url: string;
  const seen: Seen[] = [];

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        seen.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, body });
        res.setHeader("Content-Type", "application/json");
        if (req.headers.authorization !== "Bearer kb_live_good") {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: { code: "revoked", message: "This key was revoked." } }));
        } else if (req.url === "/v1/ask") {
          res.end(JSON.stringify({ id: "a-1", thread_id: "a-0", text: "The answer.\n\nanswer a-1 · thread a-0", outcome: "answered", credits: 7 }));
        } else if (req.url === "/v1/ask/a-404/feedback") {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { code: "not_found", message: "No such answer." } }));
        } else if (req.url?.endsWith("/feedback")) {
          res.end(JSON.stringify({ id: "a-1", verdict: body.verdict }));
        } else {
          res.statusCode = 502;
          res.end("<html>bad gateway</html>");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const a = server.address();
    url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  });

  after(() => server.close());

  const tools = (key = "kb_live_good") => {
    const config = { url, key };
    return Object.fromEntries(analystboxTools(config, new AnalystboxClient(config)).map((t) => [t.name, t]));
  };

  test("both settings turn the tools on; either alone does not", () => {
    const env = (vars: Record<string, string>) => (n: string) => vars[n];
    assert.equal(readAnalystboxConfig(env({ ANALYSTBOX_URL: "https://box" })), undefined);
    assert.equal(readAnalystboxConfig(env({ ANALYSTBOX_KEY: "k" })), undefined);
    assert.deepEqual(readAnalystboxConfig(env({ ANALYSTBOX_URL: "https://box/mcp/", ANALYSTBOX_KEY: "k" })), { url: "https://box", key: "k" });
    assert.deepEqual(analystboxTools(undefined), []);
    assert.deepEqual(Object.keys(tools()), ["analystbox_ask", "analystbox_feedback"]);
  });

  test("the URL may be the root or the MCP address", () => {
    assert.equal(normalizeAnalystboxUrl("https://box.example/"), "https://box.example");
    assert.equal(normalizeAnalystboxUrl("https://box.example/mcp"), "https://box.example");
    assert.equal(normalizeAnalystboxUrl(" https://box.example/mcp/ "), "https://box.example");
  });

  test("ask posts the question with the key and returns the reply's text", async () => {
    seen.length = 0;
    const text = await tools().analystbox_ask.handler(new Args({ question: "Which table holds time sheet lines?", view: "technical", thread_id: " " }));
    assert.equal(text, "The answer.\n\nanswer a-1 · thread a-0");
    assert.deepEqual(seen, [
      { method: "POST", path: "/v1/ask", authorization: "Bearer kb_live_good", body: { question: "Which table holds time sheet lines?", view: "technical" } },
    ]);
  });

  test("feedback posts the verdict to the answer", async () => {
    seen.length = 0;
    const text = await tools().analystbox_feedback.handler(new Args({ id: "a-1", verdict: "wrong", comment: "Not that table." }));
    assert.equal(text, "Recorded: wrong. Thank you.");
    assert.deepEqual(seen[0].path, "/v1/ask/a-1/feedback");
    assert.deepEqual(seen[0].body, { verdict: "wrong", comment: "Not that table." });
  });

  test("a refusal is the service's message", async () => {
    await assert.rejects(tools("kb_live_old").analystbox_ask.handler(new Args({ question: "q" })), { message: "This key was revoked." });
    await assert.rejects(tools().analystbox_feedback.handler(new Args({ id: "a-404", verdict: "helped" })), { message: "No such answer." });
  });

  test("an error without the error shape names the status", async () => {
    const config = { url: url + "/elsewhere", key: "kb_live_good" };
    await assert.rejects(new AnalystboxClient(config).ask("q", undefined, undefined), { message: "analystbox answered HTTP 502" });
  });

  test("an unreachable service says where it looked", async () => {
    const config = { url: "http://127.0.0.1:1", key: "k" };
    await assert.rejects(new AnalystboxClient(config).ask("q", undefined, undefined), (e: Error) =>
      e.message.startsWith("analystbox could not be reached at http://127.0.0.1:1:"),
    );
  });
});
