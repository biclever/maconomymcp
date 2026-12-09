import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { ArgumentError } from "../src/errors.js";
import * as SavedFiles from "../src/savedFiles.js";

const temp = () => realpathSync.native(mkdtempSync(join(tmpdir(), "mcp-")));

describe("SavedFiles", () => {
  test("tables are saved as UTF-8 TSV with BOM, never overwritten", () => {
    const dir = temp();
    const a = SavedFiles.saveTable(dir, "jobs-filter-1", ["row\tjobname", "0\tSkåne"]);
    const b = SavedFiles.saveTable(dir, "jobs-filter-1", ["x"]);
    assert.equal(a, join(dir, "jobs-filter-1.tsv"));
    assert.equal(b, join(dir, "jobs-filter-1 (1).tsv"));
    assert.equal(readFileSync(a, "utf8"), "\uFEFFrow\tjobname\r\n0\tSkåne\r\n");
  });

  test("only files inside the folder are used", () => {
    const root = temp();
    writeFileSync(join(root, "in.csv"), "x");
    assert.equal(SavedFiles.inside(root, "in.csv"), join(root, "in.csv"));
    assert.equal(SavedFiles.inside(root, join(root, "in.csv")), join(root, "in.csv"));
    if (process.platform === "win32") assert.throws(() => SavedFiles.inside(root, "..\\secret.txt"), ArgumentError);
    assert.throws(() => SavedFiles.inside(root, "../secret.txt"), ArgumentError);
    assert.throws(() => SavedFiles.inside(root, join(dirname(root), "x.txt")), ArgumentError);
    // A folder whose name only starts like the root is outside too.
    assert.throws(() => SavedFiles.inside(root, root + "-other/x.txt"), ArgumentError);
  });

  test("reads in parts, cut at whole lines, and says where to go on", () => {
    const f = SavedFiles.saveTable(temp(), "t", ["row\tname", ...Array.from({ length: 50 }, (_, i) => `${i}\tname ${i}`)]);
    const first = SavedFiles.read(f, 1, 10, undefined, 60_000);
    assert.ok(first.startsWith(`${f} — lines 1–10 of 51\nrow\tname\n0\tname 0`), first);
    assert.ok(first.endsWith("8\tname 8\n… 41 more lines; next: offset=11"), first);
    const last = SavedFiles.read(f, 50, 10, undefined, 60_000);
    assert.ok(last.endsWith("48\tname 48\n49\tname 49"), last);
    const small = SavedFiles.read(f, 1, 500, undefined, 300);
    assert.ok(small.length < 300 && small.includes("; next: offset="), small);
  });

  test("search shows matching lines with numbers and the header", () => {
    const f = SavedFiles.saveTable(temp(), "t", ["row\tname", ...Array.from({ length: 50 }, (_, i) => `${i}\tname ${i}`)]);
    const text = SavedFiles.read(f, 1, 500, "NAME 4", 60_000);
    // "name" matches every line; words are alternatives, like the container search.
    assert.ok(text.includes("1: row\tname"), text);
    const only = SavedFiles.read(f, 1, 500, "e 42", 60_000);
    assert.ok(only.includes("1: row\tname\n"), only);
    assert.ok(only.includes("44: 42\tname 42"), only);
  });

  test("binary files are not read", () => {
    const f = join(temp(), "x.pdf");
    writeFileSync(f, Buffer.from([37, 80, 68, 70, 0, 1, 2]));
    assert.throws(() => SavedFiles.read(f, 1, 10, undefined, 60_000), ArgumentError);
  });
});
