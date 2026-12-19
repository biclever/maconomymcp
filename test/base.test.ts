// The sign-in page, the audit log and the installation's instructions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as Audit from "../src/audit.js";
import { SignInRequired } from "../src/errors.js";
import * as InstallationInstructions from "../src/installationInstructions.js";
import { type Field, type SecretStore, SignIn } from "../src/signIn.js";

interface Page {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/** A request with an explicit Host header, which fetch does not allow. */
function send(url: string, method: string, body?: string, host?: string): Promise<Page> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: host ?? u.host };
    if (body !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      headers["Content-Length"] = String(Buffer.byteLength(body));
    }
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const get = (url: string, host?: string) => send(url, "GET", undefined, host);
const post = (url: string, form: Record<string, string>) => send(url, "POST", new URLSearchParams(form).toString());

/** Stands in for the OS credential store. */
class MemoryStore implements SecretStore {
  readonly entries = new Map<string, string>();
  readonly description = "the test store";
  constructor(readonly available = true) {}
  read(key: string) {
    return this.entries.get(key);
  }
  write(key: string, secret: string) {
    this.entries.set(key, secret);
  }
  delete(key: string) {
    this.entries.delete(key);
  }
}

describe("SignIn", () => {
  let tmp: string;
  let logons: Record<string, string>[];
  let opened: string | undefined;
  let store: MemoryStore;
  const made: SignIn[] = [];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "signin-"));
    logons = [];
    opened = undefined;
    store = new MemoryStore();
  });

  afterEach(() => {
    // Stop the listeners the test left open.
    for (const s of made.splice(0)) s.close();
  });

  const remembered = () => join(tmp, "remembered.json");

  function signIn(
    o: { env?: Record<string, string>; failWith?: string; rejectPassword?: string; secrets?: SecretStore; silent?: boolean; extra?: Field[] } = {},
  ): SignIn {
    const env = o.env ?? {};
    const s = new SignIn({
      productName: "Test MCP",
      systemName: "Test system",
      fields: [
        { id: "url", label: "System URL", envVar: "T_URL", type: "url", normalize: (v) => v.trim().replace(/\/+$/, "") },
        { id: "user", label: "User name", envVar: "T_USER" },
        { id: "password", label: "Password", envVar: "T_PASSWORD", type: "secret" },
        { id: "company", label: "Company", envVar: "T_COMPANY", required: false },
        ...(o.extra ?? []),
      ],
      rememberFile: remembered(),
      waitMillis: 0,
      env: (n) => env[n],
      openBrowser: (url) => {
        opened = url;
      },
      secretStore: o.secrets ?? store,
      rememberEnvVar: "T_REMEMBER",
      silentSavedSignIn: o.silent ?? true,
      logon: async (values) => {
        if (o.failWith !== undefined) throw new Error(o.failWith);
        if (values.password === o.rejectPassword) throw new Error("Wrong password");
        logons.push(values);
      },
    });
    made.push(s);
    return s;
  }

  const key = "Test MCP: https://sys | me";

  test("complete env values log on without a page", async () => {
    await signIn({ env: { T_URL: "https://sys/", T_USER: "me", T_PASSWORD: "pw" } }).connect();
    assert.deepEqual(logons, [{ url: "https://sys", user: "me", password: "pw", company: "" }]);
    assert.equal(opened, undefined);
  });

  test("missing env values open the page, and the LLM gets the link", async () => {
    await assert.rejects(signIn({ env: { T_URL: "https://sys" } }).connect(), (e: Error) => e instanceof SignInRequired && e.message.includes(opened!));
    assert.equal(logons.length, 0);
  });

  test("page is prefilled from env, submits, and remembers non-secret values", async () => {
    const s = signIn({ env: { T_URL: "https://sys", T_PASSWORD: "envpw" } });
    const url = (await s.awaitSignIn(0))!;

    const page = (await get(url)).body;
    assert.ok(page.includes('value="https://sys"'));
    assert.ok(page.includes("Set in the server configuration"));
    assert.ok(!page.includes("envpw"), "secrets are never written into the page");

    const missing = await post(url, { f0: "https://sys", f1: "", f2: "" });
    assert.ok(missing.body.includes("User name is required."));

    // Empty password input → the env password is used.
    const done = await post(url, { f0: "https://sys/", f1: "me", f2: "", f3: "ACME" });
    assert.ok(done.body.includes("Signed in"));
    assert.deepEqual(logons, [{ url: "https://sys", user: "me", password: "envpw", company: "ACME" }]);

    const r = readFileSync(remembered(), "utf8");
    assert.ok(r.includes('"user":"me"'));
    assert.ok(!r.includes("envpw"));
  });

  test("a failed logon is shown on the page", async () => {
    const url = (await signIn({ failWith: "Wrong password" }).awaitSignIn(0))!;
    const page = (await post(url, { f0: "https://sys", f1: "me", f2: "bad" })).body;
    assert.ok(page.includes("Wrong password"));
    assert.ok(!page.split("<form")[1].includes("bad"), "the typed secret is not echoed back");
  });

  test("requests without the token or with a foreign Host are rejected", async () => {
    const url = (await signIn().awaitSignIn(0))!;
    assert.equal((await get(url.slice(0, url.lastIndexOf("/")) + "/wrong")).status, 404);
    assert.equal((await get(url, `localhost:${new URL(url).port}`)).status, 404);
  });

  test("after sign out env values are not used on their own", async () => {
    const s = signIn({ env: { T_URL: "https://sys", T_USER: "me", T_PASSWORD: "pw" } });
    s.signOut();
    await assert.rejects(s.connect(), SignInRequired);
    assert.equal(logons.length, 0);
  });

  test("the sign-in page opens even with complete env values, and env is not used after it", async () => {
    const s = signIn({ env: { T_URL: "https://sys", T_USER: "me", T_PASSWORD: "pw" } });
    await s.connect();
    await assert.rejects(s.openSignInPage(), (e: Error) => e instanceof SignInRequired && e.message.includes(opened!));
    assert.equal(logons.length, 1, "the current session stays until the new sign-in");

    await post(opened!, { f0: "https://other", f1: "you", f2: "pw2" });
    assert.equal(logons[logons.length - 1].url, "https://other");

    // A dropped session must not silently switch back to the system in the config.
    await assert.rejects(s.connect(), SignInRequired);
    assert.equal(logons.length, 2);
  });

  test("a ticked remember box saves the typed password in the store, never in the file", async () => {
    const url = (await signIn().awaitSignIn(0))!;
    assert.ok((await get(url)).body.includes("Remember the password on this computer"));
    await post(url, { f0: "https://sys", f1: "me", f2: "pw", remember: "1" });
    assert.deepEqual([...store.entries], [[key, "pw"]]);
    assert.ok(!readFileSync(remembered(), "utf8").replace('"password"', "").includes("pw"));
  });

  test("after a restart the saved password signs in without a page", async () => {
    const first = (await signIn().awaitSignIn(0))!;
    await post(first, { f0: "https://sys", f1: "me", f2: "pw", remember: "1" });
    logons.length = 0;
    opened = undefined;
    await signIn().connect(); // a new server process: remembered values + saved password
    assert.deepEqual(logons, [{ url: "https://sys", user: "me", password: "pw", company: "" }]);
    assert.equal(opened, undefined);
  });

  test("with silent sign-in off the saved password is used on the page only", async () => {
    store.entries.set(key, "pw");
    writeFileSync(remembered(), '{"url":"https://sys","user":"me"}');
    const s = signIn({ silent: false });
    await assert.rejects(s.connect(), SignInRequired);
    assert.equal(logons.length, 0);
    assert.ok((await get(opened!)).body.includes("Saved on this computer"));
    await post(opened!, { f0: "https://sys", f1: "me", f2: "", remember: "1" });
    assert.equal(logons[0].password, "pw");
  });

  test("with silent sign-in off complete env values still log on without a page", async () => {
    await signIn({ env: { T_URL: "https://sys", T_USER: "me", T_PASSWORD: "pw" }, silent: false }).connect();
    assert.equal(logons.length, 1);
    assert.equal(opened, undefined);
  });

  test("a checkbox is a choice for one sign-in - unticked by default, never remembered, not in the key", async () => {
    const box: Field[] = [{ id: "changes", label: "Allow changes", type: "checkbox", hint: "Only reads otherwise." }];
    const url = (await signIn({ extra: box }).awaitSignIn(0))!;
    const page = (await get(url)).body;
    assert.ok(page.includes('<input type="checkbox" id="f4" name="f4" value="1"> Allow changes</label>'), page);
    assert.ok(page.includes("Only reads otherwise."));

    await post(url, { f0: "https://sys", f1: "me", f2: "pw", f4: "1", remember: "1" });
    assert.equal(logons[0].changes, "true");
    assert.deepEqual([...store.entries.keys()], [key]);
    assert.ok(!readFileSync(remembered(), "utf8").includes("changes"));

    // The next page: unticked again; left so, logon gets "false".
    const s = signIn({ extra: box });
    s.signOut();
    const next = (await s.awaitSignIn(0))!;
    assert.ok(!(await get(next)).body.includes("checked> Allow changes"));
    await post(next, { f0: "https://sys", f1: "me", f2: "", remember: "1" });
    assert.equal(logons[logons.length - 1].changes, "false");
  });

  test("a checkbox is empty when signing in without the page, and keeps its tick after an error", async () => {
    const box: Field[] = [{ id: "changes", label: "Allow changes", type: "checkbox" }];
    await signIn({ env: { T_URL: "https://sys", T_USER: "me", T_PASSWORD: "pw" }, extra: box }).connect();
    assert.equal(logons[0].changes, "");

    const url = (await signIn({ failWith: "Wrong password", extra: box }).awaitSignIn(0))!;
    const page = (await post(url, { f0: "https://sys", f1: "me", f2: "bad", f4: "1" })).body;
    assert.ok(page.includes('value="1" checked> Allow changes'));
  });

  test("a rejected saved password opens the page and is not retried", async () => {
    const first = (await signIn().awaitSignIn(0))!;
    await post(first, { f0: "https://sys", f1: "me", f2: "old", remember: "1" });
    logons.length = 0;
    const s = signIn({ rejectPassword: "old" });
    await assert.rejects(s.connect(), SignInRequired);
    await assert.rejects(s.connect(), SignInRequired);
    assert.equal(logons.length, 0);
    assert.equal(store.entries.get(key), "old", "a rejected password is replaced by signing in, not deleted");
  });

  test("the page offers the saved password, and unticking forgets it", async () => {
    store.entries.set(key, "pw");
    writeFileSync(remembered(), '{"url":"https://sys","user":"me"}');
    const s = signIn();
    s.signOut();
    const url = (await s.awaitSignIn(0))!;

    const response = await get(url);
    const page = response.body;
    assert.ok(page.includes("Saved on this computer"));
    assert.ok(page.includes('name="remember" value="1" checked'));
    assert.ok(!page.includes('pw"'));
    // The page drops the dots once the system or user changes; its script is allowed by hash.
    assert.ok(page.includes('<input id="f1" name="f1" autocomplete="off" data-key'), page);
    assert.ok(page.includes("data-saved="));
    const script = page.split("<script>")[1].split("</script>")[0];
    const hash = "sha256-" + createHash("sha256").update(script, "utf8").digest("base64");
    assert.ok(String(response.headers["content-security-policy"]).includes(`script-src '${hash}'`));

    await post(url, { f0: "https://sys", f1: "me", f2: "" }); // empty password, box unticked
    assert.equal(logons[0].password, "pw");
    assert.equal(store.entries.size, 0);
  });

  test("no saved password, no dots and no script", async () => {
    writeFileSync(remembered(), '{"url":"https://sys","user":"me"}');
    const page = (await get((await signIn().awaitSignIn(0))!)).body;
    assert.ok(!page.includes("••"));
    assert.ok(!page.includes("<script"));
    assert.ok(!page.includes("Saved on this computer"));
  });

  const saved = () => JSON.parse(readFileSync(remembered(), "utf8")).systems;
  const sys = (url: string, user: string) => ({ url, user, company: "" });
  const id = (url: string, user: string) => JSON.stringify([url, user, ""]);

  test("every system and user signed in to is remembered, the last used first", async () => {
    writeFileSync(remembered(), '{"url":"https://a","user":"me"}'); // the format up to 1.1.2
    for (const [url, user] of [["https://b", "me"], ["https://a", "you"], ["https://a", "me"]]) {
      await post((await signIn().awaitSignIn(0))!, { f0: url, f1: user, f2: "pw" });
    }
    assert.deepEqual(saved(), [sys("https://a", "me"), sys("https://a", "you"), sys("https://b", "me")]);
  });

  test("a system is picked and removed on the page, without signing in", async () => {
    writeFileSync(remembered(), JSON.stringify({ systems: [sys("https://a", "me"), sys("https://b", 'y"<ou')] }));
    const url = (await signIn().awaitSignIn(0))!;
    const first = (await get(url)).body;
    assert.ok(first.includes('value="https://a"'));
    assert.ok(first.includes("https://b | y&quot;&lt;ou"));

    const picked = (await post(url, { use: id("https://b", 'y"<ou') })).body;
    assert.ok(picked.includes('value="https://b"'));
    assert.ok(picked.includes('value="y&quot;&lt;ou"'));
    const blank = (await post(url, { use: "" })).body;
    assert.ok(!blank.includes('value="https://a"') && !blank.includes('value="https://b"'));

    const removed = (await post(url, { remove: id("https://a", "me") })).body;
    assert.ok(removed.includes('value="https://b"'));
    assert.deepEqual(saved(), [sys("https://b", 'y"<ou')]);
    assert.equal(logons.length, 0);
  });

  test("the env password is never sent to another system or user", async () => {
    writeFileSync(remembered(), JSON.stringify({ systems: [sys("https://other", "you")] }));
    const s = signIn({ env: { T_URL: "https://sys", T_USER: "me", T_PASSWORD: "envpw" } });
    const url = (await s.awaitSignIn(0))!;
    const page = (await get(url)).body;
    assert.ok(page.includes('value="https://sys"') && page.includes("Set in the server configuration"));
    assert.ok(page.includes("data-saved=") && page.includes("<script>"));

    const other = (await post(url, { use: id("https://other", "you") })).body;
    assert.ok(!other.includes("Set in the server configuration"));
    assert.ok((await post(url, { f0: "https://other", f1: "you", f2: "" })).body.includes("Password is required."));
    assert.equal(logons.length, 0);

    // The configured system is in the list too, with its password, but can't be removed.
    assert.ok(!other.includes(`name="remove" value="${id("https://sys", "me").replace(/"/g, "&quot;")}"`));
    assert.ok((await post(url, { use: id("https://sys", "me") })).body.includes("Set in the server configuration"));
    await post(url, { f0: "https://sys", f1: "me", f2: "" });
    assert.equal(logons[0].password, "envpw");
  });

  test("an env password is not copied into the store", async () => {
    const url = (await signIn({ env: { T_PASSWORD: "envpw" } }).awaitSignIn(0))!;
    await post(url, { f0: "https://sys", f1: "me", f2: "", remember: "1" });
    assert.equal(logons[0].password, "envpw");
    assert.equal(store.entries.size, 0);
  });

  test("without a working store there is no remember box", async () => {
    const url = (await signIn({ secrets: new MemoryStore(false) }).awaitSignIn(0))!;
    assert.ok(!(await get(url)).body.includes("remember"));
  });

  test("remembering switched off by env var hides the box and ignores a saved password", async () => {
    store.entries.set(key, "pw");
    writeFileSync(remembered(), '{"url":"https://sys","user":"me"}');
    const s = signIn({ env: { T_REMEMBER: "false" } });
    await assert.rejects(s.connect(), SignInRequired);
    assert.equal(logons.length, 0);
    assert.ok(!(await get(opened!)).body.includes("remember"));
    assert.equal(store.entries.get(key), "pw", "left in the store, just not used");
  });
});

describe("Audit", () => {
  afterEach(() => Audit.configure("test", undefined));

  test("writes a start line and one line per call, with secrets masked", () => {
    const tmp = mkdtempSync(join(tmpdir(), "audit-"));
    Audit.configure("testmcp", tmp, () => "me @ sys");
    assert.ok(Audit.enabled());
    Audit.record("kb_search", { query: "time sheet" }, true, "(no matches)", 3);
    Audit.record("login", { user: "me", password: "pw", nested: { apiToken: "t" } }, false, "Error: wrong", 5);
    Audit.record("big", undefined, true, "x".repeat(Audit.RESULT_PREVIEW_CHARS + 50), 1);

    const files = readdirSync(tmp);
    assert.equal(files.length, 1);
    assert.match(files[0], /^testmcp-\d{4}-\d{2}\.jsonl$/);
    const text = readFileSync(join(tmp, files[0]), "utf8");
    const [start, search, login, big] = text.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(start.event, "start");
    assert.equal(search.tool, "kb_search");
    assert.equal(search.args.query, "time sheet");
    assert.equal(search.result, "(no matches)");
    assert.equal(search.user, "me @ sys");
    assert.equal(search.seq, 1);
    assert.equal(search.session, start.session);
    assert.match(search.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    assert.equal(login.ok, false);
    assert.equal(login.error, "Error: wrong");
    assert.equal(login.args.password, "***");
    assert.equal(login.args.nested.apiToken, "***");
    assert.ok(!text.includes('"pw"'));
    assert.equal(big.resultChars, Audit.RESULT_PREVIEW_CHARS + 50);
    assert.equal(big.result.length, Audit.RESULT_PREVIEW_CHARS + 1);
  });

  test("off when no folder is set", () => {
    Audit.configure("testmcp", undefined);
    assert.ok(!Audit.enabled());
  });
});

describe("InstallationInstructions", () => {
  const fallback = "<!-- for the owner -->\nConfirm before any change.";
  const file = (text: string) => {
    const f = join(mkdtempSync(join(tmpdir(), "instr-")), InstallationInstructions.FILE);
    writeFileSync(f, text);
    return f;
  };

  test("the file's text is used, comments left out", () => {
    assert.equal(InstallationInstructions.text(file("﻿<!-- how to edit\nthis file -->\nReport each change after making it.\n"), fallback), "Report each change after making it.");
  });

  test("no file, an empty file or only comments mean the default", () => {
    assert.equal(InstallationInstructions.text(undefined, fallback), "Confirm before any change.");
    assert.equal(InstallationInstructions.text(join(tmpdir(), "absent-instructions.md"), fallback), "Confirm before any change.");
    assert.equal(InstallationInstructions.text(file("  \n"), fallback), "Confirm before any change.");
    assert.equal(InstallationInstructions.text(file("<!-- nothing yet -->"), fallback), "Confirm before any change.");
  });

  test("the section names the file and carries the text", () => {
    const f = file("Our fiscal year runs July to June.");
    const section = InstallationInstructions.section(f, fallback);
    assert.ok(section.startsWith(`This installation's instructions (the file ${f}`), section);
    assert.ok(section.includes(`a short note to add to the file ${f}.`), section);
    assert.ok(section.includes("Our fiscal year runs July to June."));
    assert.ok(!section.includes("Confirm before any change."));
  });

  test("a missing file is created with the default commented out, so the default applies", () => {
    const f = join(mkdtempSync(join(tmpdir(), "instr-")), "home", InstallationInstructions.FILE);
    InstallationInstructions.createIfMissing(f, fallback);
    const written = readFileSync(f, "utf8");
    assert.ok(written.includes("Confirm before any change."), written);
    assert.ok(!written.includes("for the owner"), written);
    assert.equal(InstallationInstructions.text(f, "A newer default."), "A newer default.");
  });

  test("an existing file is never overwritten", () => {
    const f = file("Report each change after making it.");
    InstallationInstructions.createIfMissing(f, fallback);
    assert.equal(readFileSync(f, "utf8"), "Report each change after making it.");
  });
});
