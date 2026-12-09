import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ArgumentError } from "../src/errors.js";
import { type JsonObject, LosslessNumber, parseJson } from "../src/json.js";
import { changesInstructions, DEFAULT_INSTRUCTIONS_TEXT, truncate } from "../src/server.js";
import * as SpecificationView from "../src/specificationView.js";
import * as TableView from "../src/tableView.js";

/** The fixture follows the shape of a live 5.0 specification (timeregistration, abridged). */
const spec = parseJson(`{"meta":{"containerName":"timeregistration"},"links":{"self":{"href":"x"}},
  "relatedContainers":{"popup_approvalstatustype":{"links":{"specification":{"href":"u"}}},
                       "popup_costtypetype":{"links":{"specification":{"href":"u"}}}},
  "panes":{
    "card":{"paneName":"card","title":"Weekly SpeedSheet","entity":"timeregistrationheader",
      "actions":{"action:submittimesheet":{"title":"Submit Time Sheet","rel":"action:submittimesheet"}},
      "fields":{
        "employeenumber":{"name":"employeenumber","title":"Employee No.","key":true,"type":"string","maxLength":255,
          "multiLine":false,"create":false,"update":false,"mandatory":false,"suggestions":"automatic",
          "references":["employeenumber_employee"]},
        "approvalstatus":{"name":"approvalstatus","title":"Approval Status","key":false,"type":"enum","update":false,
          "suggestions":"none","references":[],"enumType":"ApprovalStatusType","subtypeContainer":"popup_approvalstatustype"},
        "periodstart":{"name":"periodstart","title":"Week","type":"date","update":true,"references":[]}},
      "foreignKeys":{"employeenumber_employee":{"name":"employeenumber_employee","title":"Employee","incomplete":false,
        "fieldReferences":[{"field":"employeenumber","foreignField":"employeenumber","supplement":false}],
        "links":{"data:key":{"template":"t"},"filter:search":{"template":"s"}}}}},
    "table":{"paneName":"table","title":"Lines","entity":"timeregistrationline","isTreeView":false,
      "fields":{
        "jobnumber":{"name":"jobnumber","title":"Job No.","type":"string","create":true,"update":true,"references":["jobnumber_jobheader"]},
        "taskname":{"name":"taskname","title":"Task","type":"string","create":true,"references":["taskname_tasklistline"]},
        "numberday1":{"name":"numberday1","title":"Mon","type":"real","update":true,"references":[]}},
      "foreignKeys":{"taskname_tasklistline":{"name":"taskname_tasklistline","title":"Task","incomplete":false,
        "fieldReferences":[{"field":"jobnumber","foreignField":"jobnumber","supplement":false},
                           {"field":"taskname","foreignField":"tasklistname","supplement":true}],
        "links":{"data:search":{"template":"y"}}}}}
  }}`) as JsonObject;

describe("SpecificationView", () => {
  test("renders fields with true flags only and without defaults", () => {
    const text = SpecificationView.render("timeregistration", spec);
    assert.ok(text.includes('employeenumber string "Employee No." key suggestions=automatic refs=employeenumber_employee\n'), text);
    assert.ok(text.includes('approvalstatus enum "Approval Status" enum=ApprovalStatusType values=popup_approvalstatustype\n'), text);
    assert.ok(text.includes('periodstart date "Week" update\n'), text);
    assert.ok(!(text.includes("maxLength") || text.includes("!") || text.includes("multiLine")), text);
  });

  test("renders panes, actions and foreign keys without urls", () => {
    const text = SpecificationView.render("timeregistration", spec);
    assert.ok(text.includes('## pane card "Weekly SpeedSheet", entity timeregistrationheader — 3 fields\n'), text);
    assert.ok(text.includes('actions: submittimesheet "Submit Time Sheet"\n'), text);
    assert.ok(text.includes('employeenumber_employee "Employee" (employeenumber) search\n'), text);
    assert.ok(text.includes('taskname_tasklistline "Task" (jobnumber, taskname=tasklistname supplement) search\n'), text);
    assert.ok(!(text.includes("popup_costtypetype") || text.includes("template") || text.includes("href")), text);
  });

  test("pane keeps one pane, case-insensitively", () => {
    const panes = SpecificationView.filter(spec, "CARD", undefined).panes as JsonObject;
    assert.deepEqual(Object.keys(panes), ["card"]);
    assert.throws(() => SpecificationView.filter(spec, "nope", undefined), (e: Error) => e instanceof ArgumentError && e.message.includes("card, table"));
  });

  test("search matches names, titles and foreign key fields", () => {
    const text = SpecificationView.render("timeregistration", SpecificationView.filter(spec, undefined, "task week"));
    assert.ok(text.includes("periodstart"), text); // title "Week"
    assert.ok(text.includes("taskname string"), text);
    assert.ok(text.includes("taskname_tasklistline"), text);
    assert.ok(!text.includes("employeenumber"), text);
    assert.ok(!text.includes("numberday1"), text);
    assert.ok(text.includes('actions: submittimesheet "Submit Time Sheet"\n'), text); // actions are not searched
    // a pane the search misses keeps its actions
    const mon = SpecificationView.render("timeregistration", SpecificationView.filter(spec, undefined, "mon"));
    assert.ok(
      mon.includes('## pane card "Weekly SpeedSheet" — fields not shown (other pane or search), its actions:\n' + 'actions: submittimesheet "Submit Time Sheet"\n'),
      mon,
    );
    assert.ok(!mon.includes("periodstart"), mon);
  });

  test("a pane keeps the other panes' actions", () => {
    const text = SpecificationView.render("timeregistration", SpecificationView.filter(spec, "table", undefined));
    assert.ok(text.includes("## pane table") && text.includes("numberday1"), text);
    assert.ok(text.includes('actions: submittimesheet "Submit Time Sheet"'), text);
    assert.ok(!text.includes("employeenumber"), text);
  });

  test("search finds actions and keeps the enum containers of the fields kept", () => {
    const submit = SpecificationView.filter(spec, undefined, "submit");
    assert.ok(SpecificationView.render("timeregistration", submit).includes("actions: submittimesheet"));
    const approval = SpecificationView.filter(spec, undefined, "approval");
    assert.deepEqual(Object.keys(approval.relatedContainers as JsonObject), ["popup_approvalstatustype"]);
  });

  test("search within a pane, and no hit is an error", () => {
    const text = SpecificationView.render("timeregistration", SpecificationView.filter(spec, "table", "mon"));
    assert.ok(text.includes("numberday1"), text);
    assert.ok(!text.includes("employeenumber"), text);
    assert.throws(() => SpecificationView.filter(spec, "card", "zzz"), ArgumentError);
  });

  test("search ignores the type, so a word like string does not match every field", () => {
    assert.throws(() => SpecificationView.filter(spec, "table", "real"), ArgumentError);
  });

  test("too large for the limit gives the outline of names", () => {
    assert.equal(SpecificationView.renderWithin("t", spec, 100_000), SpecificationView.render("t", spec));
    const outline = SpecificationView.renderWithin("t", spec, 100);
    assert.ok(outline.includes("names only"), outline);
    assert.ok(outline.includes("fields: employeenumber, approvalstatus, periodstart\n"), outline);
    assert.ok(outline.includes("foreign keys: taskname_tasklistline\n"), outline);
    assert.ok(outline.includes('actions: submittimesheet "Submit Time Sheet"\n'), outline);
    assert.ok(!outline.includes("Employee No."), outline);
  });

  test("truncate says how to narrow", () => {
    assert.equal(truncate("abc", "x", 5), "abc");
    assert.ok(truncate("abcdefgh", "pass pane", 3).startsWith("abc\n... [truncated, 5 more characters. Narrow the request: pass pane]"));
  });
});

function filter(rows: number, offset = 0, total?: number) {
  return parseJson(
    `{"meta":{"containerName":"jobs"},"panes":{"filter":{"meta":{"paneName":"filter","rowCount":${rows},"rowOffset":${offset}` +
      (total !== undefined ? `,"rowTotalCount":${total}` : "") +
      `},"records":[` +
      Array.from(
        { length: rows },
        (_, i) => `{"data":{"jobnumber":"4002000${i}","jobname":"Job, no. ${i}","blocked":false},"links":{"data:same-key-some-instance":{"rel":"x"}}}`,
      ).join(",") +
      `]}},"links":{"self":{"href":"x"}}}`,
  );
}

const rowLines = (text: string) => text.split("\n").filter((l) => /^\d+\t.*/.test(l));

describe("TableView", () => {
  test("a filter result is a table with field names once", () => {
    assert.equal(
      TableView.render(filter(2), ["status: 200"], 60_000, 25),
      [
        "status: 200",
        "",
        "## filter — rows 0–1",
        "every row's links: data:same-key-some-instance",
        "row\tjobnumber\tjobname\tblocked",
        "0\t40020000\tJob, no. 0\tfalse",
        "1\t40020001\tJob, no. 1\tfalse",
      ].join("\n"),
    );
  });

  test("a full page says where the next starts", () => {
    const text = TableView.render(filter(3, 25), [], 60_000, 3)!;
    assert.ok(text.includes("## filter — rows 25–27"), text);
    assert.ok(text.endsWith("next: offset=28"), text);
    // All rows there: no next page.
    assert.ok(!TableView.render(filter(3, 0, 3), [], 60_000, 3)!.includes("next:"));
  });

  test("output stops after the last whole row that fits", () => {
    const text = TableView.render(filter(100), [], 1_000, 100)!;
    const rows = rowLines(text);
    const last = Number(rows[rows.length - 1].split("\t")[0]);
    assert.deepEqual(
      rows.map((r) => r.split("\t")[0]),
      Array.from({ length: last + 1 }, (_, i) => String(i)),
    );
    assert.ok(rows[rows.length - 1].endsWith("false"), "a row is never cut");
    assert.ok(text.endsWith(`… rows ${last + 1}–99 not shown, over the response limit; or next: offset=${last + 1}`), text);
    assert.ok(text.length < 1_000);
  });

  test("a table cut short is saved whole and the note says where to read on", () => {
    const saved = new Map<string, string[]>();
    const text = TableView.render(filter(100), [], 1_000, 100, (pane, lines) => {
      saved.set(pane, lines);
      return `C:\\files\\jobs-${pane}.tsv`;
    })!;
    const lines = saved.get("filter")!;
    assert.equal(lines.length, 101);
    assert.equal(lines[0], "row\tjobnumber\tjobname\tblocked");
    assert.equal(lines[100], "99\t400200099\tJob, no. 99\tfalse");
    const shown = rowLines(text).length;
    assert.ok(text.includes(`all 100 rows: C:\\files\\jobs-filter.tsv (maconomy_read_file, from line ${shown + 2})`), text);
    // Not saved when everything fits.
    saved.clear();
    TableView.render(filter(2), [], 60_000, undefined, (p, l) => {
      saved.set(p, l);
      return "x";
    });
    assert.equal(saved.size, 0);
  });

  test("the card is field-value lines, rows differing in links get a links column", () => {
    const body = parseJson(
      '{"panes":{"card":{"records":[{"data":{"jobnumber":"1","description":"two\\nlines\\tand \\\\ slash"},' +
        '"links":{"action:approve":{},"self":{}}}],"links":{"action:init":{}}},' +
        '"table":{"meta":{"rowOffset":0,"rowTotalCount":2},"records":[{"data":{"x":1},"links":{"action:delete":{}}},' +
        '{"data":{"x":null}}],"links":{"action:init-create-row":{}}}},"links":{"data:restore":{},"self":{}}}',
    );
    assert.equal(
      TableView.render(body, [], 60_000),
      [
        "links: data:restore",
        "",
        "## card",
        "links: action:init",
        "record links: action:approve",
        "jobnumber\t1",
        "description\ttwo\\nlines\\tand \\\\ slash",
        "",
        "## table — rows 0–1 of 2",
        "links: action:init-create-row",
        "row\tx\tlinks",
        "0\t1\taction:delete",
        "1",
      ].join("\n"),
    );
  });

  test("a tree table lists children after their parent with dot indices", () => {
    const body = parseJson(`{"panes":{"table":{"meta":{"rowOffset":0},"records":[
        {"data":{"n":"A"},"records":[{"data":{"n":"B"}},{"data":{"n":"C"},"records":[{"data":{"n":"D"}}]},{"data":{"n":"E"}}]},
        {"data":{"n":"F"}}]}}}`);
    const text = TableView.render(body, [], 60_000)!;
    assert.ok(text.includes("## table — rows 0–1\ntree: row is a dot index"), text);
    assert.ok(text.endsWith("row\tn\n0\tA\n0.0\tB\n0.1\tC\n0.1.0\tD\n0.2\tE\n1\tF"), text);
  });

  test("a tree cut short goes on from the top-level record that was cut", () => {
    const children = Array.from({ length: 40 }, (_, i) => `{"data":{"n":"child number ${i}"}}`).join(",");
    const body = parseJson(`{"panes":{"table":{"meta":{"rowOffset":5},"records":[{"data":{"n":"A"}},{"data":{"n":"B"},"records":[${children}]},{"data":{"n":"C"}}]}}}`);
    const text = TableView.render(body, [], 700, 3)!;
    assert.match(text, /… rows 6\.\d+–7 not shown, over the response limit; or next: offset=6$/);
  });

  test("numbers in exponent notation are written plainly", () => {
    assert.equal(TableView.cell(parseJson("4E+1")), "40");
    assert.equal(TableView.cell(parseJson("-4E+1")), "-40");
    assert.equal(TableView.cell(parseJson("40.0")), "40.0");
    assert.equal(TableView.cell("4E+1"), "4E+1");
    assert.equal(TableView.cell(new LosslessNumber("1.50E+1")), "15.0");
    assert.equal(TableView.cell(new LosslessNumber("1E-2")), "0.01");
    assert.equal(TableView.cell(new LosslessNumber("0.5E-1")), "0.05");
  });

  test("a pane's amount fields are named in a note before its data", () => {
    const spec = parseJson(
      '{"panes":{"card":{"fields":{"jobnumber":{"type":"string"},"budget":{"type":"amount"}}},' +
        '"table":{"fields":{"hours":{"type":"real"},"price":{"type":"amount"}}}}}',
    ) as JsonObject;
    const amounts = SpecificationView.amountFields(spec);
    const body = parseJson(
      '{"panes":{"card":{"records":[{"data":{"jobnumber":"1","budget":250000}}]},' +
        '"table":{"records":[{"data":{"hours":1.5,"price":50700}}]},' +
        '"filter":{"records":[{"data":{"jobnumber":"1","budget":100}}]},' +
        '"other":{"records":[{"data":{"hours":2}}]}}}',
    );
    const text = TableView.render(body, [], 60_000, undefined, undefined, amounts)!;
    const note = "amounts in hundredths (250000 = 2,500.00): ";
    assert.ok(text.includes(`## card\n${note}budget\njobnumber\t1`), text);
    assert.ok(text.includes(`${note}price\nrow\thours\tprice\n0\t1.5\t50700`), text);
    // A pane the specification doesn't have: the field's type from any pane.
    assert.ok(text.includes(`${note}budget\nrow\tjobnumber\tbudget`), text);
    // No amount shown, no note.
    assert.ok(/## other — row 0\nrow\thours\n/.test(text), text);
    assert.equal(TableView.render(body, [], 60_000)!.includes(note), false);
  });

  test("a body without panes is left to JSON", () => {
    assert.equal(TableView.render(parseJson('{"containerNames":["a"]}'), [], 60_000), undefined);
    assert.equal(TableView.render("text", [], 60_000), undefined);
  });
});

describe("instructions", () => {
  test("read-only is the server's to say, confirmation the installation's", () => {
    assert.ok(changesInstructions("why").startsWith("This server is READ-ONLY"));
    const allowed = changesInstructions(undefined);
    assert.ok(allowed.startsWith("Changes are allowed when the user allowed them at sign-in"), allowed);
    assert.ok(!allowed.includes("confirmation"), allowed);
  });

  test("the default instructions ask for confirmation before a change", () => {
    assert.ok(DEFAULT_INSTRUCTIONS_TEXT.includes("get their confirmation once"));
  });
});
