/**
 * analystbox through this server: when ANALYSTBOX_URL and ANALYSTBOX_KEY are both set, the tools
 * analystbox_ask and analystbox_feedback call its HTTP API (`POST /v1/ask`,
 * `POST /v1/ask/<id>/feedback`, a bearer key), so an
 * installation needs no second MCP server. The tool names, descriptions and replies are
 * analystbox's own MCP tools', word for word, so the assistant sees no difference.
 */
import { type Env, processEnv } from "./env.js";
import { type HttpTransport, NodeHttpTransport } from "./http.js";
import { type SchemaBuilder, type Tool, schema, tool } from "./tools.js";

export interface AnalystboxConfig {
  /** The service root, without a trailing slash or `/mcp`. */
  url: string;
  key: string;
}

/** An answer takes up to a few minutes; the service stops a run after five. */
const TIMEOUT_MS = 600_000;

const VERDICTS = ["helped", "partly", "wrong"];

/** Both settings, or undefined: the tools are off. */
export function readAnalystboxConfig(env: Env = processEnv): AnalystboxConfig | undefined {
  const url = env("ANALYSTBOX_URL");
  const key = env("ANALYSTBOX_KEY");
  if (url === undefined || key === undefined) return undefined;
  return { url: normalizeAnalystboxUrl(url), key };
}

/** The service root from what a user may paste: the root, or the MCP address the site shows. */
export function normalizeAnalystboxUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/mcp$/i, "").replace(/\/+$/, "");
}

export class AnalystboxClient {
  constructor(
    private readonly config: AnalystboxConfig,
    private readonly http: HttpTransport = new NodeHttpTransport(true),
  ) {}

  /** The reply's text: the answer, then a line with the answer's and the thread's ids. */
  async ask(question: string, view: string | undefined, threadId: string | undefined): Promise<string> {
    const body: Record<string, string> = { question };
    if (view !== undefined) body.view = view;
    if (threadId !== undefined) body.thread_id = threadId;
    const reply = await this.post("/v1/ask", body);
    if (typeof reply.text !== "string") throw new Error("analystbox sent no answer");
    return reply.text;
  }

  async feedback(id: string, verdict: string, comment: string | undefined): Promise<void> {
    const body: Record<string, string> = { verdict };
    if (comment !== undefined) body.comment = comment;
    await this.post(`/v1/ask/${encodeURIComponent(id.trim())}/feedback`, body);
  }

  /** A refusal comes back as `{"error": {"code", "message"}}`, the message written for the user. */
  private async post(path: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    let response;
    try {
      response = await this.http.send({
        method: "POST",
        url: this.config.url + path,
        headers: [
          ["Authorization", `Bearer ${this.config.key}`],
          ["Content-Type", "application/json"],
          ["Accept", "application/json"],
        ],
        body: Buffer.from(JSON.stringify(body), "utf8"),
        timeoutMs: TIMEOUT_MS,
      });
    } catch (e) {
      throw new Error(`analystbox could not be reached at ${this.config.url}: ${e instanceof Error ? e.message : e}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(response.body.toString("utf8"));
    } catch {
      json = undefined;
    }
    const o = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : undefined;
    if (response.status < 200 || response.status >= 300) {
      const error = o?.error as Record<string, unknown> | undefined;
      const message = typeof error?.message === "string" ? error.message : undefined;
      throw new Error(message ?? `analystbox answered HTTP ${response.status}`);
    }
    if (o === undefined) throw new Error("analystbox sent a reply that is not JSON");
    return o;
  }
}

/** For the server instructions: analystbox's own, without the person's e-mail. */
export const ANALYSTBOX_INSTRUCTIONS = `analystbox: answers questions about Maconomy and its reporting from the analystbox
knowledge base. Call analystbox_ask with the whole question: an
agent reads the knowledge base and writes the answer. It sees nothing of this
conversation and cannot reach any system: put what it needs into the question,
including the names of the tables, containers or universes involved and any error
text. Say in \`view\` what kind of answer the user wants, when you know it: business
terms or technical detail, and what they work with. Every reply ends with a line that
holds the answer's id and its thread's id (both a-…). To ask more about an answer, call
analystbox_ask again with that thread_id: the agent then also sees the earlier
questions and answers of the thread. An answer takes from a quarter of a minute to a
few minutes and costs one credit, in a thread too. When an answer was used, or turned
out wrong, call analystbox_feedback once with the answer's id: that is how the knowledge base gets
fixed. The knowledge base is the authors' advice: prefer it over your own
assumptions, and say so when the data disagrees. Do not put customer names or data
in a question.`;

/** The two tools, or none when analystbox is not configured. */
export function analystboxTools(config: AnalystboxConfig | undefined, client?: AnalystboxClient): Tool[] {
  if (config === undefined) return [];
  const box = client ?? new AnalystboxClient(config);
  const view = (s: SchemaBuilder) =>
    s.string(
      "view",
      "Optional. The kind of answer wanted, in a few words on one line: `business` (what it is for, the process, in business terms) or `technical` (tables, containers, API, code), and any words of your own about what the user works with, e.g. `technical, reporting`. A preference for the answer; it does not limit what the agent reads. Leave it out and the agent answers at the level of the question.",
    );
  return [
    tool(
      "analystbox_ask",
      "Ask the analystbox knowledge agent. It reads the knowledge base and returns a written answer, and says plainly when the knowledge base does not cover the question. Without thread_id the question starts a thread; with one it continues it, and the agent is given the thread's earlier questions and answers. Takes from a quarter of a minute to a few minutes; costs one credit.",
      (args) => box.ask(args.requireString("question"), args.string("view"), args.string("thread_id")),
      schema((s) => {
        s.string(
          "question",
          "The whole question, with the context the agent needs: it sees nothing else and cannot ask back. In a thread it may refer to the earlier answers. Name the objects involved and quote any error text. General terms only; no customer names or data.",
          true,
        );
        view(s);
        s.string("thread_id", "Optional. The thread to continue, from the last line of an earlier reply: thread a-… . Leave it out to start a new thread.");
      }),
      { readOnlyHint: true, openWorldHint: false },
    ),
    tool(
      "analystbox_feedback",
      "Say how an analystbox answer held up, once, when it was used or given up on. Free. This is what gets the knowledge base fixed, so report a wrong answer above all.",
      async (args) => {
        const verdict = args.requireString("verdict");
        await box.feedback(args.requireString("id"), verdict, args.string("comment"));
        return `Recorded: ${verdict}. Thank you.`;
      },
      schema((s) => {
        s.string("id", "The answer's id, from the last line of the reply: answer a-… .", true);
        s.property("verdict", "string", "helped: the answer was right and enough. partly: right, but not enough. wrong: it did not hold when used.", true, {
          enum: VERDICTS,
        });
        s.string("comment", "What was wrong or missing, in general terms; no customer names or data. Optional.");
      }),
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    ),
  ];
}
