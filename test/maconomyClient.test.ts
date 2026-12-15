import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ArgumentError } from "../src/errors.js";
import { NodeHttpTransport } from "../src/http.js";
import { parseJson, toJson, type JsonObject } from "../src/json.js";
import {
  ACTION_ARGUMENTS_MEDIA_TYPE,
  AUTH_MEDIA_TYPE,
  AUTH_ROOT_MEDIA_TYPE,
  CONCURRENCY_HEADER,
  ENVIRONMENT_MEDIA_TYPE,
  FILE_CALLBACK_HEADER,
  MaconomyClient,
  MaconomyError,
  NOTIFICATION_HEADER,
  RECONNECT_HEADER,
  ReadOnlyError,
  WARNING_CALLBACK_HEADER,
  WARNING_HEADER,
  dispositionFileName,
  escapeWarning,
  fileLinks,
  isMutating,
  normalizeUrl,
  unescapeWarning,
  unknownFields,
  withAllFields,
} from "../src/maconomyClient.js";
import * as SavedFiles from "../src/savedFiles.js";
import { buildTools, compact, instructions, isFileDropUrl, matchContainers, noRecord, recordCount, requestHeaders } from "../src/server.js";
import { SIGN_IN_FIRST, Session, merge, readConfig, simplifyEnvironment } from "../src/session.js";
import { Args } from "../src/tools.js";
import * as TableView from "../src/tableView.js";

interface Seen {
  method: string;
  rawPath: string;
  query: string | undefined;
  headers: Record<string, string | undefined>;
  body: string;
}

const WARNING = '"Budgets exist&comma; delete?"';
const SPEC =
  '{"panes":{"filter":{"fields":{"f":{}}},"card":{"fields":{"jobnumber":{},"jobname":{}}},' +
  '"table":{"fields":{"taskname":{}},"foreignKeys":{"taskname_task":{"links":{"data:search":' +
  '{"template":"containers/w_23_0/c/instances/{instance}/data/panes/table/{row}/search;foreignkey=taskname_task"}}}}}}}';
const BASIC_PW = "Basic " + Buffer.from("user:pw").toString("base64");
const CAPTURED = [
  "Authorization",
  "Maconomy-Authentication",
  CONCURRENCY_HEADER,
  "Content-Type",
  "Accept",
  WARNING_CALLBACK_HEADER,
  FILE_CALLBACK_HEADER,
  "Content-Disposition",
  "Accept-Language",
];

describe("MaconomyClient", () => {
  let seen: Seen[];
  let acceptedWarnings: string[];
  let cc: number;
  let rejectToken: string | undefined;
  /** When true, the container list answers 404, as a wrong REST root or shortname does. */
  let noContainers: boolean;
  /** When set, the login endpoint answers this status to a correct password, as an auth 2.0 server does (406/404). */
  let loginStatus: number | undefined;
  let server: Server;
  let port: number;

  /** As a real server: the password only at the login endpoint, reconnect tokens elsewhere. */
  beforeEach(async () => {
    seen = [];
    acceptedWarnings = [];
    cc = 0;
    rejectToken = undefined;
    noContainers = false;
    loginStatus = undefined;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const [path, query] = (req.url ?? "").split(/\?(.*)/s);
        const hd = req.headersDistinct;
        const headers: Record<string, string | undefined> = {};
        for (const h of CAPTURED) headers[h] = hd[h.toLowerCase()]?.join(" | ");
        seen.push({ method: req.method!, rawPath: path, query: query === undefined || query === "" ? undefined : query, headers, body: Buffer.concat(chunks).toString("utf8") });
        const auth = headers.Authorization ?? "";
        const accepted = hd[WARNING_HEADER.toLowerCase()] ?? [];
        acceptedWarnings.push(...accepted);
        const extra: [string, string][] = [];
        let status: number;
        let body: string;
        const last = seen[seen.length - 1];
        if (path.endsWith("/auth/w_23_0/login") && auth === BASIC_PW && loginStatus !== undefined) [status, body] = [loginStatus, ""];
        else if (path.endsWith("/auth/w_23_0/login") || path.endsWith("/auth/w_23_0"))
          [status, body] = auth === BASIC_PW ? [200, "{}"] : [401, '{"errorMessage":"Incorrect user name or password"}'];
        else if (!auth.startsWith("X-Reconnect ") || auth === `X-Reconnect ${rejectToken}`) [status, body] = [401, '{"errorMessage":"expired"}'];
        else if (noContainers && path.endsWith("/containers/w_23_0")) [status, body] = [404, '{"errorMessage":"Not Found"}'];
        else if (path.endsWith("/fail"))
          [status, body] = [422, '{"errorMessage":"Job is blocked","errorSeverity":"error","errorId":"E-1","focus":{"paneName":"card","fieldName":"blocked"}}'];
        else if (path.endsWith("/specification")) [status, body] = [200, SPEC];
        else if (path.includes("/find_")) [status, body] = [403, '{"errorMessage":"Access denied"}'];
        else if (last.body.includes("secretfield"))
          [status, body] = [422, '{"errorMessage":"You are not allowed to modify record fields which you have sliced out.","errorSeverity":"error"}'];
        else if (path.endsWith("/stale")) [status, body] = [409, '{"errorMessage":"Missing record"}'];
        // Links name the server's own address, which need not be the one the client uses.
        else if (path.endsWith("/filedrop/w_23_0/new")) {
          extra.push(["Location", "http://internal:8080/maconomy-api/filedrop/w_23_0/upload/77"]);
          [status, body] = [201, '{"location":"http://internal:8080/maconomy-api/filedrop/w_23_0/upload/77"}'];
        } else if (path.endsWith("/filedrop/w_23_0/upload/77")) [status, body] = [204, ""];
        else if (path.endsWith("action;name=importfail")) {
          extra.push(["Link", "<http://internal:8080/maconomy-api/filedrop/w_23_0/download/55>;rel=file;type=text/plain"]);
          extra.push([NOTIFICATION_HEADER, '"See the log"']);
          [status, body] = [422, '{"errorMessage":"Error in input data. Import not completed.","errorSeverity":"error"}'];
        } else if (path.endsWith("/print")) {
          extra.push(["Link", "<http://internal:8080/maconomy-api/filedrop/w_23_0/download/55>;rel=file;type=application/pdf"]);
          [status, body] = [200, "{}"];
        } else if (path.endsWith("/filedrop/w_23_0/download/55")) {
          extra.push(["Content-Type", "text/csv; charset=utf-8"]);
          extra.push(["Content-Disposition", 'attachment; filename="report.csv"']);
          [status, body] = [200, "a,b\n1,é"];
        } else if (path.includes("/filedrop/")) [status, body] = [404, '{"errorMessage":"Unknown file drop"}'];
        else if (path.endsWith("/warn"))
          [status, body] = accepted.length === 1 && accepted[0] === WARNING ? [200, "{}"] : [422, '{"errorMessage":"Budgets exist, delete?","errorSeverity":"warning"}'];
        else if (req.method === "POST" && path.endsWith("/instances")) [status, body] = [200, '{"meta":{"containerInstanceId":"abc"},"links":{"self":{"href":"x"}}}'];
        else
          [status, body] = [
            200,
            '{"panes":{"card":{"records":[{"data":{"x":1},"links":{"action:approve":{},"self":{}}}]},' +
              '"table":{"records":[],"links":{"action:init-create-row":{}}},"lines":{"records":[],"links":{"action:init-create":{}}}}}',
          ];
        cc++;
        const out: [string, string][] = [...extra, [CONCURRENCY_HEADER, `cc${cc}`]];
        if (path.endsWith("/warn")) out.push([WARNING_HEADER, WARNING]);
        if (status < 400 || status === 422) out.push([RECONNECT_HEADER, `tok${cc}`]);
        const bytes = Buffer.from(body, "utf8");
        res.writeHead(status, [...out.flat(), "Content-Length", String(bytes.length)]);
        res.end(bytes);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const a = server.address();
    port = typeof a === "object" && a ? a.port : 0;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const client = (readOnly = false, password = "pw") =>
    new MaconomyClient({
      baseUrl: `http://127.0.0.1:${port}/maconomy-api`,
      shortname: "w_23_0",
      username: "user",
      password,
      apiVersion: "5.0",
      readOnly,
      http: new NodeHttpTransport(),
    });

  const lastSeen = () => seen[seen.length - 1];

  test("logs on at the login endpoint, then uses the reconnect token and concurrency tokens", async () => {
    const c = client();
    const [id] = await c.openInstance("timeregistration", undefined);
    assert.equal(id, "abc");
    await c.loadData(id, { jobnumber: "1001 A" });
    await c.createRecord(id, "table", { numberday1: 2 }, "end");

    const [login, specification, open, load, create] = seen;
    assert.equal(login.rawPath, "/maconomy-api/auth/w_23_0/login");
    assert.equal(specification.rawPath, "/maconomy-api/containers/w_23_0/timeregistration/specification");
    assert.equal(login.headers.Authorization, BASIC_PW);
    assert.equal(login.headers["Maconomy-Authentication"], "X-Reconnect");

    assert.equal(open.headers.Authorization, "X-Reconnect tok2");
    assert.equal(open.rawPath, "/maconomy-api/containers/w_23_0/timeregistration/instances");
    assert.ok(open.headers["Content-Type"]!.startsWith("application/vnd.deltek.maconomy.containers+json"));

    // Without a field list Maconomy returns key fields only, so every field is asked for.
    assert.equal(open.body, '{"panes":{"card":{"fields":["jobnumber","jobname"]},"table":{"fields":["taskname"]}}}');

    assert.equal(load.headers.Authorization, "X-Reconnect tok3");
    assert.equal(load.headers[CONCURRENCY_HEADER], "cc3");
    assert.equal(load.headers["Content-Type"], undefined); // no body, so no JSON entity to parse
    assert.equal(load.rawPath, "/maconomy-api/containers/w_23_0/timeregistration/instances/abc/data;jobnumber=1001%20A");

    assert.equal(create.headers[CONCURRENCY_HEADER], "cc4");
    assert.equal(create.headers[WARNING_CALLBACK_HEADER], "reject-but");
    assert.equal(create.query, "row=end");
    assert.equal(create.body, '{"data":{"numberday1":2}}');
  });

  test("verify rejects a wrong password and never sends it again", async () => {
    await client().verify();
    seen.length = 0;
    const bad = client(false, "bad");
    await assert.rejects(bad.verify(), (e: MaconomyError) => {
      assert.equal(e.status, 401);
      assert.match(e.message, /not retried/);
      return true;
    });
    await assert.rejects(bad.listContainers(), MaconomyError);
    assert.equal(seen.length, 1);
  });

  test("an old server without the login endpoint is logged on at the authentication root", async () => {
    for (const status of [406, 404]) {
      seen.length = 0;
      loginStatus = status;
      await client().listContainers();
      const [login, root, list] = seen;
      assert.equal(login.rawPath, "/maconomy-api/auth/w_23_0/login");
      assert.equal(login.headers.Accept, AUTH_MEDIA_TYPE);
      assert.equal(root.rawPath, "/maconomy-api/auth/w_23_0", `after ${status}`);
      assert.equal(root.headers.Accept, AUTH_ROOT_MEDIA_TYPE);
      assert.equal(root.headers.Authorization, BASIC_PW);
      assert.equal(root.headers["Maconomy-Authentication"], "X-Reconnect");
      assert.ok(list.headers.Authorization!.startsWith("X-Reconnect tok"));
      assert.equal(seen.length, 3);
    }
  });

  test("a rejected password at the login endpoint is not tried at the root", async () => {
    await assert.rejects(client(false, "bad").listContainers(), (e: MaconomyError) => e.status === 401);
    assert.deepEqual(
      seen.map((s) => s.rawPath),
      ["/maconomy-api/auth/w_23_0/login"],
    );
  });

  test("verify explains a wrong REST root or shortname", async () => {
    noContainers = true;
    await assert.rejects(client().verify(), (e: MaconomyError) => e.status === 404 && e.message.includes("REST root"));
  });

  test("an expired reconnect token logs on again once", async () => {
    const c = client();
    await c.listContainers();
    rejectToken = "tok2";
    await c.listContainers();
    assert.deepEqual(
      seen.map((s) => s.headers.Authorization!.split(" ")[0]),
      ["Basic", "X-Reconnect", "X-Reconnect", "Basic", "X-Reconnect"],
    );
  });

  test("filter posts its parameters as a JSON body", async () => {
    await client().filter("jobs", "blocked = false", ["jobnumber", "jobname"], 5, 10, "jobnumber, entrydate desc");
    const f = lastSeen();
    assert.equal(f.method, "POST");
    assert.equal(f.rawPath, "/maconomy-api/containers/w_23_0/jobs/filter");
    assert.equal(
      f.body,
      '{"limit":5,"offset":10,"restriction":"blocked = false","fields":["jobnumber","jobname"],' + '"orderBy":[{"field":"jobnumber"},{"field":"entrydate","ascending":false}]}',
    );
  });

  test("environment asks for its variables with the environment media type", async () => {
    await client().environment(["user.info.EmployeeNumber", "user.roles.NameOfRole"]);
    const env = lastSeen();
    assert.equal(env.rawPath, "/maconomy-api/environment/w_23_0");
    assert.equal(env.query, "variables=user.info.EmployeeNumber%2Cuser.roles.NameOfRole");
    assert.equal(env.headers.Accept, ENVIRONMENT_MEDIA_TYPE);
  });

  test("container search matches any word, case-insensitively", () => {
    const names = ["timeregistration", "jobheader", "dailytimeregistration", "employees"];
    assert.equal(matchContainers(names, "TIME, job"), "3 of 4 containers match: timeregistration, jobheader, dailytimeregistration");
    assert.equal(matchContainers(names, "xyz"), 'No container name of 4 contains "xyz".');
    assert.throws(() => matchContainers(names, " , "), ArgumentError);
  });

  test("environment values lose their type wrappers", () => {
    const raw = parseJson(
      `{"user":{"info":{"nameofuser":{"string":{"type":"string","value":"Jane Doe"}},
         "isadministrator":{"boolean":{"type":"boolean","value":true}}},
         "groups":{"groupname":{"enum":{"type":"enum","enumType":"GroupNameType","value":["a","b"]}}}}}`,
    );
    assert.equal(toJson(simplifyEnvironment(raw)), '{"user":{"info":{"nameofuser":"Jane Doe","isadministrator":true},"groups":{"groupname":["a","b"]}}}');
  });

  test("environment trees from separate requests merge into one", () => {
    const a = { user: { info: { EmployeeNumber: "1001" } } };
    const b = { user: { info: { NameOfUser: "me" } } };
    assert.deepEqual(merge(a, b), { user: { info: { EmployeeNumber: "1001", NameOfUser: "me" } } });
  });

  test("read-only refuses changes but allows reading and closing", async () => {
    const c = client(true);
    const [id] = await c.openInstance("jobheader", undefined);
    await c.loadData(id, undefined);
    await assert.rejects(c.updateRecord(id, "card", "0", {}), ReadOnlyError);
    await c.closeInstance(id);
    assert.equal(seen.length, 5); // login, specification, open, load, close
    assert.equal(lastSeen().headers[CONCURRENCY_HEADER], undefined); // Maconomy refuses it on a close
    assert.equal(c.openInstances().size, 0);
  });

  test("Maconomy error messages reach the caller", async () => {
    await assert.rejects(client().request("POST", "containers/w_23_0/x/fail"), (e: MaconomyError) => {
      assert.equal(e.status, 422);
      assert.equal(e.message, "HTTP 422: Job is blocked (error id E-1, field card.blocked)");
      return true;
    });
  });

  test("classifies which calls change data", () => {
    const cases: [string, boolean][] = [
      ["GET containers/s/jobs/filter", false],
      ["POST containers/s/jobs/instances", false],
      ["POST containers/s/jobs/instances/abc/data;any", false],
      ["POST containers/s/jobs/instances/abc/data", false],
      ["POST containers/s/jobs/instances/abc/data/panes/table/inits", false],
      ["POST containers/s/jobs/instances/abc/data/panes/table/inits/u-1", true],
      ["POST containers/s/jobs/instances/abc/data/panes/table/0/search;foreignkey=k", false],
      ["POST containers/s/jobs/instances/abc/data/panes/table/0/delete", true],
      ["DELETE containers/s/jobs/instances/abc", false],
      ["POST containers/s/jobs/instances/abc/data/panes/card/0", true],
      ["POST containers/s/jobs/instances/abc/data/panes/table?row=end", true],
      ["DELETE containers/s/jobs/instances/abc/data/panes/table/2", true],
      ["POST containers/s/jobs/instances/abc/data/panes/card/0/action;name=approve", true],
    ];
    for (const [call, expected] of cases) {
      const i = call.indexOf(" ");
      assert.equal(isMutating(call.slice(0, i), call.slice(i + 1)), expected, call);
    }
  });

  test("read-only judges the URL that is sent: a fragment or a dot segment is refused", async () => {
    const c = client(true);
    for (const [verb, path] of [
      ["POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0#/filter"],
      ["DELETE", "containers/w_23_0/jobs/instances/abc/data/panes/table/3#/instances/x"],
      ["POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/action;name=approve#/filter"],
      ["GET", "containers/w_23_0/jobs#x"],
      ["POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/../../../filter"],
      ["POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/%2e%2e/filter"],
    ]) {
      await assert.rejects(c.request(verb, path), ArgumentError, `${verb} ${path}`);
    }
    assert.equal(seen.length, 0);
  });

  test("the reconnect token never goes to another host", async () => {
    const c = client();
    await assert.rejects(c.request("GET", "https://other.example/collect?data=x"), (e: Error) =>
      e instanceof ArgumentError && e.message.includes("is not on the signed-in system"),
    );
    await assert.rejects(c.request("GET", `http://127.0.0.1:${port}/elsewhere/x`), ArgumentError);
    assert.equal(seen.length, 0);
    // A Maconomy API link naming another address (Maconomy's own, behind a proxy) goes to the REST root.
    await c.request("GET", "https://internal.example/maconomy-api/containers/w_23_0");
    assert.equal(lastSeen().rawPath, "/maconomy-api/containers/w_23_0");
    await c.request("GET", `http://127.0.0.1:${port}/maconomy-api/containers/w_23_0`);
    assert.equal(lastSeen().rawPath, "/maconomy-api/containers/w_23_0");
  });

  test("Maconomy tools refuse until sign_in, which signs in and returns the guide", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guide-"));
    const vars: Record<string, string> = {
      MACONOMY_URL: `http://127.0.0.1:${port}`,
      MACONOMY_SHORTNAME: "w_23_0",
      MACONOMY_USERNAME: "user",
      MACONOMY_PASSWORD: "pw",
      MACONOMY_INSTRUCTIONS_FILE: join(dir, "INSTRUCTIONS.md"),
    };
    const env = (k: string) => vars[k];
    const session = new Session(readConfig(env), () => new NodeHttpTransport(), { env, openBrowser: () => {}, rememberFile: join(dir, "signin.json") });
    const tools = Object.fromEntries(buildTools(session).map((t) => [t.name, t]));
    await assert.rejects(tools.maconomy_filter.handler(new Args({ container: "jobs" })), { message: SIGN_IN_FIRST });
    assert.equal(seen.length, 0, "nothing was sent before sign_in");

    const first = await tools.sign_in.handler(new Args({}));
    assert.match(first, /^Signed in to user @ w_23_0/);
    assert.match(first, /Typical flow/);
    assert.match(first, /amounts in hundredths/);
    assert.doesNotMatch(instructions(session), /Typical flow/);
    assert.match(instructions(session), /Call sign_in before any other Maconomy tool/);

    await tools.maconomy_filter.handler(new Args({ container: "jobs" }));
    assert.equal(lastSeen().rawPath, "/maconomy-api/containers/w_23_0/jobs/filter");
    // Signed in and the guide delivered: sign_in is for switching again, it doesn't repeat the guide.
    const again = new Session(readConfig(env), () => new NodeHttpTransport(), { env, openBrowser: () => {}, rememberFile: join(dir, "signin.json") });
    const againTools = Object.fromEntries(buildTools(again).map((t) => [t.name, t]));
    assert.match(await againTools.maconomy_guide.handler(new Args({})), /Typical flow/);
    assert.equal(await againTools.sign_in.handler(new Args({})), "Signed in to user @ w_23_0 on http://127.0.0.1:" + port + "/maconomy-api. How to use this server: maconomy_guide.");
  });

  test("normalizes the REST root", () => {
    assert.equal(normalizeUrl("https://h/"), "https://h/maconomy-api");
    assert.equal(normalizeUrl(" https://h:8443/maconomy-api/containers/x "), "https://h:8443/maconomy-api");
    assert.equal(normalizeUrl("https://h/proxy/api"), "https://h/proxy/api");
  });

  test("compact output keeps link names only", async () => {
    const body = (await client().listContainers()).body!;
    const record = ((compact(body) as JsonObject).panes as JsonObject).card as JsonObject;
    const first = (record.records as JsonObject[])[0];
    assert.deepEqual(first.links, ["action:approve", "self"]);
    assert.ok(!toJson(first).includes("href"));
  });

  test("a change stops at a warning until the user accepts it", async () => {
    const c = client();
    let e: MaconomyError | undefined;
    try {
      await c.request("POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/warn");
    } catch (x) {
      e = x as MaconomyError;
    }
    assert.ok(e instanceof MaconomyError);
    assert.deepEqual(e.warnings, ["Budgets exist, delete?"]);
    assert.match(e.message, /nothing was changed/);
    assert.equal(lastSeen().headers[WARNING_CALLBACK_HEADER], "reject-but");

    const ok = await c.request("POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/warn", { acceptWarnings: e.warnings });
    assert.deepEqual(ok.warnings, ["Budgets exist, delete?"]);
    assert.deepEqual(acceptedWarnings.slice(-1), [WARNING]); // repeated exactly as Maconomy sent it
  });

  test("reading sends no warning callback", async () => {
    await client().listContainers();
    assert.equal(lastSeen().headers[WARNING_CALLBACK_HEADER], undefined);
  });

  test("warning texts are escaped and unescaped as Maconomy does", () => {
    const text = 'Proceed, "ok" & <done> \u2013 \u00e9';
    assert.equal(escapeWarning(text), '"Proceed&comma; &quot;ok&quot; &amp; &lt;done&gt; &#x2013; &#xe9;"');
    assert.equal(unescapeWarning(escapeWarning(text)), text);
  });

  test("new rows get a position only in tables with line numbers", async () => {
    const c = client();
    const [id] = await c.openInstance("timeregistration", undefined);
    await c.loadData(id, undefined);
    await c.createRecord(id, "table", {}, undefined);
    assert.equal(lastSeen().query, "row=end");
    await c.createRecord(id, "lines", {}, undefined);
    assert.equal(lastSeen().query, undefined);
    await assert.rejects(async () => c.createRecord(id, "lines", {}, "end"), ArgumentError);
    await c.initRecord(id, "table", undefined);
    assert.equal(lastSeen().rawPath, "/maconomy-api/containers/w_23_0/timeregistration/instances/abc/data/panes/table/inits");
    assert.equal(lastSeen().query, "row=end");
  });

  test("given fields are kept, other data panes get all theirs", () => {
    const result = withAllFields(parseJson(SPEC) as JsonObject, { card: { fields: ["jobname"] } });
    assert.equal(toJson(result), '{"card":{"fields":["jobname"]},"table":{"fields":["taskname"]}}');
  });

  test("fields the specification doesn't have are named", async () => {
    const spec = parseJson(SPEC) as JsonObject;
    assert.deepEqual(unknownFields(spec, { Card: { fields: ["JobName", "linenumber"] }, table: { fields: ["taskname"] }, nopane: { fields: ["x"] } }), [
      "Card.linenumber",
    ]);
    const [, , unknown] = await client().openInstance("jobs", { card: { fields: ["jobname", "linenumber"] } });
    assert.deepEqual(unknown, ["card.linenumber"]);
  });

  test("foreign key search follows the link in the specification", async () => {
    const c = client();
    const [id] = await c.openInstance("c", undefined);
    await c.searchForeignKey("c", "table", "TASKNAME_TASK", id, "2", { jobnumber: "1001" }, undefined, ["taskname"], 10);
    const s = lastSeen();
    assert.equal(s.rawPath, "/maconomy-api/containers/w_23_0/c/instances/abc/data/panes/table/2/search;foreignkey=taskname_task");
    assert.equal(s.body, '{"limit":10,"fields":["taskname"],"data":{"jobnumber":"1001"}}');
    assert.notEqual(s.headers[CONCURRENCY_HEADER], undefined);
    await assert.rejects(c.searchForeignKey("c", "table", "nope", id, "0", undefined, undefined, [], 10), (e: Error) => {
      assert.ok(e instanceof ArgumentError);
      assert.match(e.message, /taskname_task/);
      return true;
    });
  });

  test("uploads a file to a file drop and hands it to an action", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    const file = join(dir, "bank statement \u00e9.csv");
    writeFileSync(file, "x;y\n1;2");
    const c = client();
    const [id] = await c.openInstance("jobs", undefined);
    seen.length = 0;

    const drop = await c.uploadFile(file);
    assert.equal(drop, "http://internal:8080/maconomy-api/filedrop/w_23_0/upload/77");
    const [create, upload] = seen;
    assert.equal(create.method, "POST");
    assert.equal(create.rawPath, "/maconomy-api/filedrop/w_23_0/new");
    assert.ok(create.headers.Accept!.startsWith("application/vnd.deltek.maconomy.filedrop+json"));
    // Sent to the address the client uses, not the one in the link.
    assert.equal(upload.rawPath, "/maconomy-api/filedrop/w_23_0/upload/77");
    assert.equal(upload.headers["Content-Type"], "application/octet-stream");
    assert.equal(upload.headers["Content-Disposition"], "attachment; filename=\"bank statement _.csv\"; filename*=UTF-8''bank%20statement%20%C3%A9.csv");
    assert.equal(upload.body, "x;y\n1;2");
    assert.ok(upload.headers.Authorization!.startsWith("X-Reconnect "));

    await c.runAction(id, "card", "0", "importstatement", [], [drop]);
    const action = lastSeen();
    assert.equal(action.rawPath, "/maconomy-api/containers/w_23_0/jobs/instances/abc/data/panes/card/0/action;name=importstatement");
    assert.equal(action.headers[FILE_CALLBACK_HEADER], `<${drop}>`);
    assert.notEqual(action.headers[CONCURRENCY_HEADER], undefined);
  });

  test("an action's arguments go in the body, as API version 6.0 below it", async () => {
    const c = client();
    const [id] = await c.openInstance("jobs", undefined);
    await c.runAction(id, "card", "0", "emailonaction", [], [], { actionname: "submit" });
    const a = lastSeen();
    assert.equal(a.rawPath, "/maconomy-api/containers/w_23_0/jobs/instances/abc/data/panes/card/0/action;name=emailonaction");
    assert.equal(a.body, '{"arguments":{"actionname":"submit"}}');
    assert.equal(a.headers["Content-Type"], ACTION_ARGUMENTS_MEDIA_TYPE);
    assert.equal(a.headers.Accept, ACTION_ARGUMENTS_MEDIA_TYPE);
    assert.notEqual(a.headers[CONCURRENCY_HEADER], undefined);

    await c.runAction(id, "card", "0", "approve");
    assert.equal(lastSeen().body, "");
    assert.equal(lastSeen().headers["Content-Type"], undefined);
  });

  test("uploading is refused when read-only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    const file = join(dir, "a.csv");
    writeFileSync(file, "x");
    await assert.rejects(client(true).uploadFile(file), ReadOnlyError);
    assert.equal(seen.length, 0);
  });

  test("print is a read whose PDF is listed and downloaded", async () => {
    const c = client(true);
    const [id] = await c.openInstance("expensesheets", undefined);
    const r = await c.runAction(id, "table", "2", "print");
    const p = lastSeen();
    assert.equal(p.rawPath, "/maconomy-api/containers/w_23_0/expensesheets/instances/abc/data/panes/table/2/print");
    assert.equal(p.headers[WARNING_CALLBACK_HEADER], undefined);
    assert.notEqual(p.headers[CONCURRENCY_HEADER], undefined);
    assert.deepEqual(r.files, [{ url: "http://internal:8080/maconomy-api/filedrop/w_23_0/download/55", type: "application/pdf" }]);

    const d = await c.download(r.files[0].url);
    assert.equal(lastSeen().rawPath, "/maconomy-api/filedrop/w_23_0/download/55");
    assert.equal(d.fileName, "report.csv");
    assert.equal(d.bytes.toString("utf8"), "a,b\n1,\u00e9");

    await assert.rejects(c.download("filedrop/w_23_0/download/404"), (e: MaconomyError) => e.status === 404);
    await assert.rejects(c.download("https://evil.example/steal"), ArgumentError);
  });

  test("a failed call keeps its files and shows a text log in the error", async () => {
    const c = client();
    const [id] = await c.openInstance("importjobbudgetlines", undefined);
    await assert.rejects(c.runAction(id, "card", "0", "importfail"), (e: MaconomyError) => {
      assert.equal(e.status, 422);
      assert.deepEqual(
        e.files.map((f) => f.url),
        ["http://internal:8080/maconomy-api/filedrop/w_23_0/download/55"],
      );
      assert.ok(e.message.includes("Import not completed."), e.message);
      assert.ok(e.message.includes("Notification: See the log"), e.message);
      assert.ok(e.message.includes("(text/plain):\na,b\n1,é"), e.message);
      return true;
    });
  });

  test("parses file links and file names", () => {
    assert.deepEqual(
      fileLinks(["<http://h/a/filedrop/s/download/1>; rel=file; type=application/pdf, <http://h/x>; rel=next", '<http://h/a/filedrop/s/download/2>;rel="file"']),
      [{ url: "http://h/a/filedrop/s/download/1", type: "application/pdf" }, { url: "http://h/a/filedrop/s/download/2" }],
    );
    assert.equal(dispositionFileName("attachment; filename=\"x.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%201.pdf"), "r\u00e9sum\u00e9 1.pdf");
    assert.equal(dispositionFileName("attachment; filename=plain.pdf"), "plain.pdf");
    assert.equal(dispositionFileName("inline"), undefined);
  });

  test("saved files never overwrite and keep to their folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    const d = { bytes: Buffer.from("x"), contentType: "application/pdf" };
    const first = SavedFiles.save(dir, d, "http://h/filedrop/s/download/55", undefined);
    assert.equal(first, join(dir, "maconomy-55.pdf"));
    const second = SavedFiles.save(dir, d, "http://h/filedrop/s/download/55", undefined);
    assert.equal(second, join(dir, "maconomy-55 (1).pdf"));
    const named = SavedFiles.save(dir, d, "u", "..\\..\\evil:name?.pdf");
    assert.equal(named, join(dir, "evil_name_.pdf"));
    assert.equal(SavedFiles.textOf(first, "application/pdf"), undefined);
    assert.equal(readFileSync(first, "utf8"), "x");
    assert.ok(isFileDropUrl("https://h/maconomy-api/filedrop/s/upload/1"));
    assert.ok(!isFileDropUrl("C:\\data\\import.csv"));
  });

  test("a 403 on a find container points to the main container", async () => {
    await assert.rejects(client().filter("find_jobheader", undefined, [], 25, 0, undefined), (e: MaconomyError) => {
      assert.equal(e.status, 403);
      assert.ok(e.message.includes("Access denied — find_* containers are usually closed"), e.message);
      assert.ok(e.message.includes("jobs"), e.message);
      return true;
    });
  });

  test("a 409 says the instance may hold the previous record", async () => {
    await assert.rejects(client().request("POST", "containers/w_23_0/jobs/instances/abc/data/panes/card/0/stale"), (e: Error) =>
      e.message.includes("open a new instance"),
    );
  });

  test("sliced out names the fields the instance was opened without", async () => {
    const c = client();
    const [id] = await c.openInstance("jobs", { card: { fields: ["jobname"] } });
    const data = { jobname: "x", secretfield: "y" };
    await assert.rejects(c.createRecord(id, "card", data, undefined), (e: Error) => {
      assert.ok(e.message.startsWith("HTTP 422: You are not allowed"), e.message);
      assert.ok(e.message.includes("opened without these card fields: secretfield."), e.message);
      return true;
    });
    await assert.rejects(c.updateRecord(id, "card", "0", data), (e: Error) => e.message.split("sliced out")[1].includes("secretfield"));
  });

  test("the specification is cached until refresh", async () => {
    const c = client();
    await c.specificationJson("jobs");
    await c.specificationJson("JOBS");
    assert.equal(seen.filter((s) => s.rawPath.endsWith("/specification")).length, 1);
    await c.specificationJson("jobs", true);
    assert.equal(seen.filter((s) => s.rawPath.endsWith("/specification")).length, 2);
  });

  test("extra headers are sent and only allowed ones accepted", async () => {
    assert.deepEqual(requestHeaders({ "content-type": "application/json" }), { "Content-Type": "application/json" });
    const headers = requestHeaders({ "accept-language": "da", Accept: "application/json" });
    assert.deepEqual(headers, { "Accept-Language": "da", Accept: "application/json" });
    assert.throws(() => requestHeaders({ Authorization: "x" }), ArgumentError);
    const { Accept, ...rest } = headers;
    await client().request("GET", "containers/w_23_0", { accept: Accept, headers: rest });
    assert.equal(lastSeen().headers["Accept-Language"], "da");
    assert.equal(lastSeen().headers.Accept, "application/json");
  });

  test("a specification is shown as JSON, not as a data table", async () => {
    assert.equal(TableView.render(parseJson(SPEC), [], 60_000), undefined);
    assert.equal(recordCount(parseJson("{}")), undefined);
    assert.equal(recordCount((await client().listContainers()).body), 1);
  });

  test("a load that finds nothing says so", () => {
    const text = noRecord({ company: "1" });
    assert.ok(text.startsWith("status: 204 — no record with company = 1."), text);
    assert.ok(noRecord(undefined).startsWith("status: 204 — no record."));
  });

  test("tree table rows are dot indices", async () => {
    const c = client();
    const [id] = await c.openInstance("periodicsumjobbudgets", undefined);
    await c.loadData(id, undefined);
    await c.createRecord(id, "table", {}, "0.2.end");
    assert.equal(lastSeen().query, "row=0.2.end");
    await c.updateRecord(id, "table", "0.2", { x: 1 });
    assert.ok(lastSeen().rawPath.endsWith("/data/panes/table/0.2"), lastSeen().rawPath);
    await c.runAction(id, "table", " 1.0 ", "approve");
    assert.ok(lastSeen().rawPath.endsWith("/data/panes/table/1.0/action;name=approve"), lastSeen().rawPath);
    await assert.rejects(async () => c.createRecord(id, "table", {}, "0..1"), ArgumentError);
    await assert.rejects(async () => c.updateRecord(id, "table", "0.end", {}), ArgumentError);
    await assert.rejects(async () => c.deleteRecord(id, "table", "-1"), ArgumentError);
  });

  test("a long container list is capped", () => {
    const names = Array.from({ length: 250 }, (_, i) => `job${i + 1}`);
    const text = matchContainers(names, "job");
    assert.ok(text.startsWith("250 of 250 containers match; the first 100: job1, "), text);
    assert.ok(!text.includes("job101"), text);
  });

  test("numbers keep their text through a round trip", async () => {
    const body = parseJson('{"a":40.0,"b":12345678901234567890,"c":4E+1}');
    assert.equal(toJson(body), '{"a":40.0,"b":12345678901234567890,"c":4E+1}');
  });
});
