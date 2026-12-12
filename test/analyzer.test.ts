import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  Analyzer,
  MEDIA,
  analyzerTools,
  buildSelection,
  columnsOf,
  describeReport,
  fillHeadings,
  filterValue,
  filtersArg,
  filtersOf,
  idSegment,
  menuEntries,
  parseDelimited,
  renderMenus,
} from "../src/analyzer.js";
import { ArgumentError } from "../src/errors.js";
import { type HttpRequest, HttpResponse, type HttpTransport } from "../src/http.js";
import { type JsonObject, parseJson, toJson } from "../src/json.js";
import { ANALYZER_CATEGORY, MaconomyClient, ReadOnlyError, analyzerRefusal, isMutating } from "../src/maconomyClient.js";
import { buildTools, guide } from "../src/server.js";
import { Session, readConfig } from "../src/session.js";
import { Args } from "../src/tools.js";

const BASE = "https://m.example.com/maconomy-api";

/** A template specification shaped as the server's (Analyzer::FinanceEntries), cut down. */
const SPEC = parseJson(
  JSON.stringify({
    reportTemplateId: "Analyzer::FinanceEntries",
    help: { title: "G/L Entries", reportTitle: "G/L Entries" },
    columnSelection: {
      setup: {
        columnGroupElements: [
          {
            type: "folder",
            groupName: "account",
            title: "Account",
            columnGroupElements: [
              { type: "column", column: { $ref: "#/definitions/columnDefinitions/0" } },
              { type: "column", column: { $ref: "#/definitions/columnDefinitions/1" } },
              {
                type: "folder",
                groupName: "standardinformation",
                title: "Account Information",
                columnGroupElements: [{ type: "column", column: { $ref: "#/definitions/columnDefinitions/2" } }],
              },
            ],
          },
          {
            type: "folder",
            groupName: "entry",
            title: "Entry",
            columnGroupElements: [
              { type: "column", column: { $ref: "#/definitions/columnDefinitions/3" } },
              { type: "column", column: { $ref: "#/definitions/columnDefinitions/4" } },
            ],
          },
        ],
      },
    },
    rowSelection: { setup: { dynamicColumnGroupDefinitions: [{ dynamicColumnGroupIndex: 0, columnGroupElements: { $ref: "#/columnSelection/setup/columnGroupElements" } }] } },
    streamingSelection: { setup: { streamingFormats: [{ streamingId: "xlsx" }, { streamingId: "csv" }, { streamingId: "tsv" }] } },
    definitions: {
      columnDefinitions: [
        { type: "key", qualifiedColumnId: "account.accountnumber", columnType: "string", functionGroupDefinition: { $ref: "#/definitions/functionGroupDefinitions/2" }, title: "Account No." },
        { type: "key", qualifiedColumnId: "account.accounttext", columnType: "string", functionGroupDefinition: { $ref: "#/definitions/functionGroupDefinitions/2" }, title: "Account Name" },
        {
          type: "key",
          qualifiedColumnId: "account.standardinformation.entryaccounttype",
          columnType: "enum",
          columnSubType: "entryaccounttypetype",
          functionGroupDefinition: { $ref: "#/definitions/functionGroupDefinitions/4" },
          popupDefinition: { $ref: "#/definitions/popupDefinitions/0" },
          title: "Account Type",
        },
        { type: "key", qualifiedColumnId: "entryinformation.entrydate", columnType: "date", functionGroupDefinition: { $ref: "#/definitions/functionGroupDefinitions/0" }, title: "Entry Date" },
        { type: "value", qualifiedColumnId: "entry.balancebase", columnType: "amount", functionGroupDefinition: { $ref: "#/definitions/functionGroupDefinitions/0" }, title: "Balance, Base" },
      ],
      functionGroupDefinitions: [
        { functionDefinitions: ["eq", "inrange", "lt", "gt", "le", "ge", "ne"].map((f) => ({ functionId: f, numberOfArguments: f === "inrange" ? 2 : 1 })) },
        { functionDefinitions: [] },
        {
          functionDefinitions: ["like", "inrange", "lt", "gt", "le", "ge", "ne", "isempty", "isnotempty"].map((f) => ({
            functionId: f,
            numberOfArguments: f === "inrange" ? 2 : f.startsWith("is") ? 0 : 1,
          })),
        },
        { functionDefinitions: [{ functionId: "eq", numberOfArguments: 1 }] },
        { functionDefinitions: ["eq", "ne", "isempty", "isnotempty"].map((f) => ({ functionId: f, numberOfArguments: f.startsWith("is") ? 0 : 1 })) },
      ],
      popupDefinitions: [{ "data:enumvalues": { href: `${BASE}/containers/v1/s/popup_entryaccounttypetype/filter` } }],
    },
  }),
) as JsonObject;

/** The filter the web client sent for "entry date from 2026-01-01 to 2026-12-31". */
const DATE_FILTER = {
  data: {
    entryGroups: [
      {
        entryGroupName: "",
        entrys: [
          {
            type: "dynamiccolumn",
            dynamicColumnEntries: [
              {
                qualifiedColumnId: "entryinformation.entrydate",
                criterias: [{ functionId: "inrange", values: [{ value: "2026-01-01", type: "date" }, { value: "2026-12-31", type: "date" }] }],
              },
            ],
          },
        ],
      },
    ],
  },
};

const SAVED = parseJson(
  JSON.stringify({
    ...JSON.parse(toJson(SPEC)),
    reportId: "1",
    columnSelection: {
      ...JSON.parse(toJson(SPEC)).columnSelection,
      data: {
        columnSelectionDataColumns: [
          { qualifiedColumnId: "account.accountnumber", subTotal: true },
          { qualifiedColumnId: "entry.balancebase", subTotal: false },
        ],
      },
    },
    rowSelection: { ...JSON.parse(toJson(SPEC)).rowSelection, data: DATE_FILTER.data },
  }),
) as JsonObject;

describe("Analyzer: what may be sent", () => {
  test("reads, runs and previews pass; saving and every change to reports or runs is refused, read-only or not", () => {
    const run = `/maconomy-api/analyzer/s/reportruns/Analyzer::FinanceEntries/template/${ANALYZER_CATEGORY}/u-1`;
    const cases: [string, boolean][] = [
      ["GET maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries", true],
      ["POST /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/template", true],
      ["POST /maconomy-api/analyzer/s/reports/Analyzer%3A%3AFinanceEntries/templatepreview", true],
      ["POST /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/saved/1", true],
      ["POST /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/savedpreview/1", true],
      // The saves (McReportResources.saveNewReport / saveExistingReport), import, menus.
      ["POST /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries", false],
      ["POST /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/1", false],
      ["PUT /maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/1", false],
      ["POST /maconomy-api/analyzer/s/reports/importreport", false],
      ["POST /maconomy-api/analyzer/s/reportmenus/reportsmenu/savereportsmenu", false],
      ["POST /maconomy-api/analyzer/s/reportmenus/reportsmenu/rebuildreportsmenu", false],
      ["POST /maconomy-api/analyzer/s/reportmenus/lastusedreportsmenu/deletelastusedreportsmenu", false],
      // Runs: the user's own share the category, so no run action passes from a path alone.
      [`POST ${run}/deletereportrun`, false],
      [`POST ${run}/cancelreportrun`, false],
      [`POST ${run}/rerunreportrun`, false],
      ["POST /maconomy-api/analyzer/s/reportruns/deleteallreportruns", false],
      ["POST /maconomy-api/analyzer/s/reportruns/deleteoutdatedreportruns", false],
    ];
    for (const [call, allowed] of cases) {
      const i = call.indexOf(" ");
      const [verb, path] = [call.slice(0, i), call.slice(i + 1)];
      assert.equal(analyzerRefusal(verb, path) === undefined, allowed, call);
    }
    // Only the Analyzer code, for the run it made, cancels or deletes one; neither changes data.
    for (const action of ["deletereportrun", "cancelreportrun"]) {
      assert.equal(analyzerRefusal("POST", `${run}/${action}`, true), undefined, action);
      assert.equal(isMutating("POST", `${run}/${action}`), false, action);
    }
    assert.notEqual(analyzerRefusal("POST", `${run}/rerunreportrun`, true), undefined);
    assert.notEqual(analyzerRefusal("POST", "/maconomy-api/analyzer/s/reportruns/deleteallreportruns", true), undefined);
    assert.notEqual(analyzerRefusal("DELETE", `${run}/deletereportrun`, true), undefined);
    assert.equal(isMutating("POST", "/maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries/template"), false);
    assert.equal(isMutating("POST", "/maconomy-api/analyzer/s/reports/Analyzer::FinanceEntries"), true);
  });

  test("a container named analyzer is not the Analyzer", () => {
    assert.equal(analyzerRefusal("POST", "/maconomy-api/containers/s/analyzer/instances"), undefined);
    assert.equal(isMutating("POST", "/maconomy-api/containers/s/analyzer/instances"), false);
    assert.equal(isMutating("POST", "/maconomy-api/containers/s/analyzer/instances/abc/data/panes/card/0"), true);
  });

  test("the client refuses a save or a run delete before sending anything, also when changes are allowed", async () => {
    const http: HttpTransport = {
      send: async () => {
        throw new Error("nothing may be sent");
      },
    };
    const c = new MaconomyClient({ baseUrl: BASE, shortname: "s", username: "u", password: "p", apiVersion: "", readOnly: false, http });
    for (const path of [
      "analyzer/s/reports/Analyzer::FinanceEntries",
      `${BASE}/analyzer/s/reports/Analyzer::FinanceEntries/1?reporttitle=x`,
      `analyzer/s/reportruns/Analyzer::FinanceEntries/template/${ANALYZER_CATEGORY}/u-1/deletereportrun`,
    ]) {
      await assert.rejects(c.request("POST", path, { body: {} }), (e: unknown) => e instanceof ReadOnlyError && /never does/.test(e.message), path);
    }
  });
});

describe("Analyzer: reports and columns", () => {
  test("menus: templates by folder, saved reports with their ids", () => {
    const templates = menuEntries(
      parseJson(
        JSON.stringify({
          menuTemplate: [
            {
              type: "folder",
              title: "Universe Analyzers",
              reportMenuElements: [
                { type: "report", title: "G/L Entries", reportTemplateId: "Analyzer::FinanceEntries", links: { self: { href: "x" } } },
                { type: "folder", title: "API", reportMenuElements: [{ type: "report", title: "Employee Utilization", reportTemplateId: "Analyzer::EmployeeDashboard::EmployeeUtilization" }] },
              ],
            },
          ],
        }),
      ),
    );
    assert.deepEqual(templates, [
      { folder: "Universe Analyzers", title: "G/L Entries", templateId: "Analyzer::FinanceEntries" },
      { folder: "Universe Analyzers / API", title: "Employee Utilization", templateId: "Analyzer::EmployeeDashboard::EmployeeUtilization" },
    ]);
    const saved = menuEntries(parseJson('{"reports":[{"type":"report","title":"Test Save","reportTemplateId":"Analyzer::FinanceEntries","reportId":"1"}]}'));
    assert.deepEqual(saved, [{ folder: "", title: "Test Save", templateId: "Analyzer::FinanceEntries", reportId: "1" }]);
    const text = renderMenus(templates, saved, "utilization");
    assert.match(text, /Templates \(1 of 2\)/);
    assert.match(text, /## Universe Analyzers \/ API\nAnalyzer::EmployeeDashboard::EmployeeUtilization\tEmployee Utilization/);
    assert.match(text, /Saved reports of this user \(0 of 1\)/);
  });

  test("columns under their folders, with operators, an enum's subtype and popup", () => {
    const cols = columnsOf(SPEC);
    assert.deepEqual(
      cols.map((c) => [c.id, c.folder]),
      [
        ["account.accountnumber", "Account"],
        ["account.accounttext", "Account"],
        ["account.standardinformation.entryaccounttype", "Account / Account Information"],
        ["entryinformation.entrydate", "Entry"],
        ["entry.balancebase", "Entry"],
      ],
    );
    assert.equal(cols[2].values, "popup_entryaccounttypetype");
    assert.equal(cols[2].subType, "entryaccounttypetype");
    assert.equal(cols[3].operators.get("inrange"), 2);

    const text = describeReport(SPEC, undefined);
    assert.match(text, /^report: G\/L Entries — template_id Analyzer::FinanceEntries/);
    assert.match(text, /formats: xlsx, csv, tsv/);
    assert.match(text, /## Account \/ Account Information\naccount\.standardinformation\.entryaccounttype\tenum\tkey\tAccount Type\teq ne isempty\(0\) isnotempty\(0\)\tvalues: popup_entryaccounttypetype/);
    assert.match(describeReport(SPEC, "balance"), /columns \(1 of 5 matching\)/);

    const saved = describeReport(SAVED, undefined);
    assert.match(saved, /saved report 1/);
    assert.match(saved, /columns: account\.accountnumber \(Account No\.\) \[grouped\], entry\.balancebase \(Balance, Base\)/);
    assert.match(saved, /filter: entryinformation\.entrydate \(Entry Date\) inrange 2026-01-01 \.\. 2026-12-31/);
  });
});

describe("Analyzer: selections", () => {
  test("columns, grouping and a filter make the body the web client sends", () => {
    const s = buildSelection(SPEC, undefined, {
      title: "T",
      columns: ["account.accountnumber", "Account.AccountText", "entry.balancebase"],
      groupBy: ["account.accountnumber"],
      filters: [{ column: "entryinformation.entrydate", operator: "inrange", values: ["2026-01-01", "2026-12-31"] }],
    });
    assert.equal(
      toJson(s),
      toJson({
        columnSelection: {
          data: {
            columnSelectionDataColumns: [
              { qualifiedColumnId: "account.accountnumber", subTotal: true },
              { qualifiedColumnId: "account.accounttext", subTotal: false },
              { qualifiedColumnId: "entry.balancebase", subTotal: false },
            ],
            reportLayout: { title: "T" },
          },
        },
        rowSelection: DATE_FILTER,
      }),
    );
  });

  test("filters on one column become its criteria (or); columns are separate entries (and)", () => {
    const s = buildSelection(SPEC, undefined, {
      title: "T",
      columns: ["entry.balancebase"],
      filters: [
        { column: "account.accountnumber", operator: "inrange", values: ["1450", "1450"] },
        { column: "entry.balancebase", operator: "gt", values: [-60000] },
        { column: "account.accountnumber", operator: "inrange", values: ["7125", "7125"] },
      ],
    });
    const entries = (s.rowSelection as any).data.entryGroups[0].entrys[0].dynamicColumnEntries;
    assert.equal(
      toJson(entries),
      toJson([
        {
          qualifiedColumnId: "account.accountnumber",
          criterias: [
            { functionId: "inrange", values: [{ value: "1450", type: "string" }, { value: "1450", type: "string" }] },
            { functionId: "inrange", values: [{ value: "7125", type: "string" }, { value: "7125", type: "string" }] },
          ],
        },
        { qualifiedColumnId: "entry.balancebase", criterias: [{ functionId: "gt", values: [{ value: -60000, type: "amount" }] }] },
      ]),
    );
  });

  test("filter values are typed as the server parses them", () => {
    const col = (id: string) => columnsOf(SPEC).find((c) => c.id === id)!;
    assert.deepEqual(filterValue(col("entry.balancebase"), "-60000"), { value: -60000, type: "amount" });
    assert.throws(() => filterValue(col("entry.balancebase"), "-600.00"), /whole number of hundredths/);
    assert.deepEqual(filterValue(col("entryinformation.entrydate"), "2026-01-31"), { value: "2026-01-31", type: "date" });
    assert.throws(() => filterValue(col("entryinformation.entrydate"), "31.01.2026"), /a date as "2026-01-31"/);
    assert.deepEqual(filterValue(col("account.standardinformation.entryaccounttype"), "control"), { value: "control", type: "enum", subType: "entryaccounttypetype" });
    assert.throws(() => filterValue(col("account.accountnumber"), 1450), /takes text/);
    assert.throws(() => filterValue(col("account.standardinformation.entryaccounttype"), " NIL"), /use the operator isempty/);
  });

  test("no filters is the web client's empty entry group", () => {
    const s = buildSelection(SPEC, undefined, { title: "T", columns: ["entry.balancebase"] });
    assert.equal(toJson(s.rowSelection), '{"data":{"entryGroups":[{"entryGroupName":"","entrys":[]}]}}');
  });

  test("a saved report's columns and filters apply unless given", () => {
    const same = buildSelection(SPEC, SAVED, { title: "T" });
    assert.deepEqual(filtersOf(same), [{ column: "entryinformation.entrydate", operator: "inrange", values: ["2026-01-01", "2026-12-31"] }]);
    assert.match(toJson(same.columnSelection), /"account.accountnumber","subTotal":true/);
    const changed = buildSelection(SPEC, SAVED, { title: "T", groupBy: [], filters: [] });
    assert.deepEqual(filtersOf(changed), []);
    assert.doesNotMatch(toJson(changed.columnSelection), /"subTotal":true/);
  });

  test("unknown columns, operators and wrong value counts are refused with what is allowed", () => {
    const build = (o: object) => () => buildSelection(SPEC, undefined, { title: "T", ...o });
    assert.throws(build({ columns: ["account.number"] }), (e: unknown) => e instanceof ArgumentError && /no column 'account.number'.*similar/.test(e.message));
    assert.throws(build({ columns: [] }), /columns is required/);
    assert.throws(build({ columns: ["entry.balancebase"], groupBy: ["account.accountnumber"] }), /must be one of the columns/);
    assert.throws(
      build({ columns: ["entry.balancebase"], filters: [{ column: "account.accountnumber", operator: "eq", values: ["1"] }] }),
      /can't be filtered with 'eq'; its operators: like, inrange/,
    );
    assert.throws(build({ columns: ["entry.balancebase"], filters: [{ column: "entryinformation.entrydate", operator: "inrange", values: ["2026-01-01"] }] }), /takes 2 values, 1 given/);
  });

  test("the filters argument", () => {
    assert.deepEqual(filtersArg(parseJson('[{"column":"a","operator":"eq","values":"x"},{"column":"b","operator":"isempty"}]')), [
      { column: "a", operator: "eq", values: ["x"] },
      { column: "b", operator: "isempty", values: [] },
    ]);
    assert.throws(() => filtersArg(parseJson('{"column":"a"}')), /must be an array/);
    assert.throws(() => filtersArg(parseJson('[{"column":"a"}]')), /needs column and operator/);
  });
});

describe("Analyzer: files", () => {
  test("ids keep their :: in a path", () => {
    assert.equal(idSegment("Analyzer::FinanceEntries"), "Analyzer::FinanceEntries");
    assert.equal(idSegment("A B/C"), "A%20B%2FC");
  });

  test("Commons CSV records: quoted fields with tabs, line breaks and quotes", () => {
    assert.deepEqual(parseDelimited('Account No.\tName\t\n1450\t"a\tb ""x""\nc"\t-600.00\n2440\t\t0.00\n', "\t"), [
      ["Account No.", "Name", ""],
      ["1450", 'a\tb "x"\nc', "-600.00"],
      ["2440", "", "0.00"],
    ]);
    assert.deepEqual(parseDelimited("a,b\r\n1,2", ","), [["a", "b"], ["1", "2"]]);
    assert.deepEqual(parseDelimited("", "\t"), []);
    assert.throws(() => parseDelimited('a\t"b', "\t"), /ends inside a quoted field/);
  });

  test("blank headings get the selected columns' titles, only when the others match by position", () => {
    assert.deepEqual(fillHeadings(["Account No.", ""], ["Account No.", "Balance, Base"]), ["Account No.", "Balance, Base"]);
    assert.deepEqual(fillHeadings(["Entry Date", ""], ["Account No.", "Balance, Base"]), ["Entry Date", ""]);
    assert.deepEqual(fillHeadings(["a", ""], ["a"]), ["a", ""]);
  });
});

type RunState = "finished" | "failed" | "running-then-finished" | "hangs";

/** A server for runs: login, the Analyzer root, the run (a TSV), the run list, cancel and delete. */
function fakeServer(o: { state?: RunState; file?: string; runType?: string } = {}) {
  const seen: HttpRequest[] = [];
  let title = "";
  let listed = 0;
  let cancelled = false;
  const http: HttpTransport = {
    send: async (r) => {
      seen.push(r);
      const path = r.url.slice(BASE.length).split("?")[0];
      const query = new URLSearchParams(r.url.split("?")[1] ?? "");
      const json = (status: number, body: unknown, type = "application/json") =>
        new HttpResponse(status, [["Content-Type", type], ["Maconomy-Reconnect", "tok"]], Buffer.from(JSON.stringify(body), "utf8"));
      if (path.startsWith("/auth/")) return json(200, {});
      if (path === "/analyzer/s") return json(200, { links: {}, runMaxNoOfRecords: 5000, streamingRunMaxNoOfRecords: 1000000 });
      if (path.endsWith("/reports/Analyzer::FinanceEntries")) return json(200, JSON.parse(toJson(SPEC)));
      if (r.method === "POST" && path.endsWith("/reports/Analyzer::FinanceEntries/template")) {
        title = query.get("reporttitle") ?? "";
        if (o.state === "hangs") throw new Error(`no answer from ${BASE} within ${r.timeoutMs / 1000} s`);
        return new HttpResponse(201, [["Content-Type", o.runType ?? "text/tab-separated-values;charset=utf-8"]], Buffer.from(o.file ?? "Account No.\t\n1470\t60000.00\n2440\t-125.00\n", "utf8"));
      }
      if (path.endsWith("/reportruns")) {
        listed++;
        const state =
          o.state === "failed" ? "failed"
          : o.state === "running-then-finished" ? (listed === 1 ? "running" : "finished")
          : o.state === "hangs" ? (cancelled ? "cancelled" : "running")
          : "finished";
        const run = (t: string, id: string, s: string) => {
          const href = `${BASE}/analyzer/s/reportruns/Analyzer::FinanceEntries/template/${ANALYZER_CATEGORY}/${id}`;
          const links: JsonObject = s === "running" ? { "action:cancelreportrun": { href: `${href}/cancelreportrun` } } : { "action:deletereportrun": { href: `${href}/deletereportrun` } };
          return { reportTitle: t, categoryId: ANALYZER_CATEGORY, reportTemplateId: "Analyzer::FinanceEntries", reportRunState: s, links };
        };
        return json(200, { reportruns: [run(title, "ours", state), run("maconomymcp 00000000-0000-0000-0000-000000000000", "other", "finished"), run("Untitled", "users", "finished")] });
      }
      if (path.endsWith("/cancelreportrun")) {
        cancelled = true;
        return json(200, {}, "application/vnd.com.deltek.maconomy.analyzer.report.cancelled-v1+json;charset=utf-8");
      }
      if (path.endsWith("/deletereportrun")) return json(200, { reportruns: [] });
      return json(404, { errorMessage: `unexpected ${r.method} ${path}` });
    },
  };
  const client = new MaconomyClient({ baseUrl: BASE, shortname: "s", username: "u", password: "p", apiVersion: "", readOnly: true, http });
  const header = (r: HttpRequest, name: string) => r.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  const runActions = () => seen.filter((r) => /reportrun$/.test(r.url)).map((r) => `${r.method} ${r.url.split("/").slice(-2).join("/")}`);
  return { seen, client, header, runActions };
}

const selectionOf = async (a: Analyzer) =>
  buildSelection(await a.spec("Analyzer::FinanceEntries"), undefined, { title: "G/L", columns: ["account.accountnumber", "entry.balancebase"], groupBy: ["account.accountnumber"] });

describe("Analyzer: runs", () => {
  test("a run on a read-only server: one POST, the file, its run finished and deleted — only ours", async () => {
    const f = fakeServer();
    const a = new Analyzer(f.client);
    const result = await a.run("Analyzer::FinanceEntries", await selectionOf(a), "tsv", "G/L", 120);
    assert.equal(result.state, "finished");
    assert.equal(result.cleanup, "deleted");
    assert.match(result.bytes.toString("utf8"), /1470\t60000.00/);

    const run = f.seen.find((r) => r.method === "POST" && r.url.includes("/template?"))!;
    const q = new URLSearchParams(run.url.split("?")[1]);
    assert.equal(q.get("categoryid"), "ReportCategory");
    assert.match(q.get("reporttitle")!, /^maconomymcp [0-9a-f-]{36}$/);
    assert.equal(q.get("timeoutseconds"), null);
    assert.equal(run.timeoutMs, 120_000);
    assert.equal(f.header(run, "Content-Type"), MEDIA.selection);
    assert.equal(f.header(run, "Accept"), MEDIA.run);
    assert.equal(f.header(run, "Maconomy-Warning-Callback"), undefined);
    const body = parseJson(run.body!.toString("utf8")) as JsonObject;
    assert.equal(
      toJson(body.streamingSelection),
      '{"data":{"streamingId":"tsv","fileName":"G/L","includeReportTitles":true,"includeReportSubTotals":false,"includeReportGrandTotal":false}}',
    );
    assert.deepEqual(f.runActions(), ["POST ours/deletereportrun"]);
  });

  test("a run that failed mid-way is an error even though its file ended normally; it is deleted", async () => {
    const f = fakeServer({ state: "failed" });
    const a = new Analyzer(f.client);
    await assert.rejects(a.run("Analyzer::FinanceEntries", await selectionOf(a), "tsv", "T", 60), /ended 'failed'.*not whole.*The run on the server: deleted/s);
    assert.deepEqual(f.runActions(), ["POST ours/deletereportrun"]);
  });

  test("a run still marked running after its file waits for the end state, then is deleted", async () => {
    const f = fakeServer({ state: "running-then-finished" });
    const a = new Analyzer(f.client);
    const result = await a.run("Analyzer::FinanceEntries", await selectionOf(a), "tsv", "T", 60);
    assert.equal(result.state, "finished");
    // Not cancelled: its file had come.
    assert.deepEqual(f.runActions(), ["POST ours/deletereportrun"]);
  });

  test("a run given up on is cancelled, then deleted", async () => {
    const f = fakeServer({ state: "hangs" });
    const a = new Analyzer(f.client);
    await assert.rejects(a.run("Analyzer::FinanceEntries", await selectionOf(a), "tsv", "T", 1), /no answer .* within 1 s.*The run on the server: deleted/s);
    assert.deepEqual(f.runActions(), ["POST ours/cancelreportrun", "POST ours/deletereportrun"]);
  });

  test("an answer that is not the file asked for is an error", async () => {
    const f = fakeServer({ runType: "application/vnd.deltek.maconomy.analyzer.report.refresh-v1+json;charset=utf-8", file: "{}" });
    const a = new Analyzer(f.client);
    await assert.rejects(a.run("Analyzer::FinanceEntries", await selectionOf(a), "tsv", "T", 60), /answered the run with 'application\/vnd.deltek.maconomy.analyzer.report.refresh-v1\+json/);
  });

  test("analyzer_run saves the rows, the blank heading named, and shows the first rows", async () => {
    const f = fakeServer({ file: 'Account No.\t\n1470\t"60000.00"\n2440\t-125.00\n' });
    const dir = mkdtempSync(join(tmpdir(), "analyzer-"));
    const run = analyzerTools({ client: async () => f.client, filesDir: dir, maxResponseChars: 60_000 }).find((t) => t.name === "analyzer_run")!;
    const out = await run.handler(
      new Args(
        parseJson(
          JSON.stringify({
            template_id: "Analyzer::FinanceEntries",
            columns: ["account.accountnumber", "entry.balancebase"],
            group_by: ["account.accountnumber"],
            filters: [{ column: "entryinformation.entrydate", operator: "inrange", values: ["2026-01-01", "2026-12-31"] }],
          }),
        ) as JsonObject,
      ),
    );
    assert.match(out, /not saved/);
    assert.match(out, /the run on the server: deleted/);
    assert.match(out, /rows: 2/);
    assert.doesNotMatch(out, /WARNING/);
    assert.match(out, /Account No\.\tBalance, Base\n1470\t60000\.00/);
    const saved = /saved: (.+)/.exec(out)![1];
    assert.equal(readFileSync(saved, "utf8"), "\uFEFFAccount No.\tBalance, Base\r\n1470\t60000.00\r\n2440\t-125.00\r\n");
  });

  test("analyzer_run refuses csv and xlsx without a files folder, an unknown format and a bad wait", async () => {
    const f = fakeServer();
    const run = analyzerTools({ client: async () => f.client, filesDir: undefined, maxResponseChars: 60_000 }).find((t) => t.name === "analyzer_run")!;
    const args = (o: object) => new Args(parseJson(JSON.stringify({ template_id: "Analyzer::FinanceEntries", columns: ["entry.balancebase"], ...o })) as JsonObject);
    await assert.rejects(run.handler(args({ format: "xlsx" })), /xlsx needs the files folder/);
    await assert.rejects(run.handler(args({ format: "csv" })), /csv needs the files folder/);
    await assert.rejects(run.handler(args({ format: "pdf" })), /format must be one of tsv, csv, xlsx/);
    await assert.rejects(run.handler(args({ wait_seconds: 5 })), /between 10 and 3600/);
  });
});

describe("Analyzer: the setting", () => {
  test("off by default: no tools, no paragraph of the guide; on offers them", () => {
    const dir = mkdtempSync(join(tmpdir(), "analyzer-setting-"));
    const make = (analyzer: string | undefined) => {
      const vars: Record<string, string> = { MACONOMY_INSTRUCTIONS_FILE: join(dir, "INSTRUCTIONS.md") };
      if (analyzer !== undefined) vars.MACONOMY_ANALYZER = analyzer;
      const env = (k: string) => vars[k];
      const session = new Session(readConfig(env), undefined, { env, openBrowser: () => {}, rememberFile: join(dir, "signin.json") });
      return { names: buildTools(session).map((t) => t.name), guide: guide(session) };
    };
    for (const on of [make("true")]) {
      assert.ok(["analyzer_reports", "analyzer_report", "analyzer_run"].every((n) => on.names.includes(n)));
      assert.match(on.guide, /analyzer_run runs one/);
    }
    for (const off of [make(undefined), make("false")]) {
    assert.ok(!off.names.some((n) => n.startsWith("analyzer_")));
    assert.doesNotMatch(off.guide, /analyzer_/);
    assert.match(off.guide, /Use maconomy_request only for endpoints/);
    }
  });
});
