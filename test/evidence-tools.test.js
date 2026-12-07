"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const createEvidenceTools = require("../lib/evidence-tools");
const ProviderFactory = require("../lib/provider-factory");

const tools = createEvidenceTools({ workspace: __dirname });
const compare = async args => (await tools.compare_hypotheses.execute(args)).structuredContent;
const search = async args => (await tools.find_counterexample.execute(args)).structuredContent;
const hypotheses = ["stale element", "overlay", "disabled"];
const checks = [
  { name: "node present?", predictions: ["no", "yes", "yes"] },
  { name: "hit test", predictions: ["missing", "covered", "visible"] },
];

test("pending checks separate explanations; evidence narrows candidates but is not proof", async () => {
  const first = await compare({ hypotheses, checks });
  assert.equal(first.status, "inconclusive");
  assert.equal(first.next_discriminating_check, "hit test");
  const second = await compare({ hypotheses, checks: [{ ...checks[0], observed: "yes", source: "DOM snapshot" }, checks[1]] });
  assert.deepEqual(second.consistent, ["overlay", "disabled"]);
  assert.equal(second.next_discriminating_check, "hit test");
  const end = await compare({ hypotheses, checks: [{ ...checks[1], observed: "covered", source: "fixture B" }] });
  assert.equal(end.status, "one_consistent");
  assert.deepEqual(end.consistent, ["overlay"]);
  const none = await compare({ hypotheses, checks: [{ ...checks[1], observed: "other", source: "fixture C" }] });
  assert.equal(none.status, "all_conflict");
  assert.deepEqual(none.consistent, []);
});

test("no invented measurement, omitted prediction or duplicate hypothesis", async () => {
  for (const args of [
    { hypotheses: ["a", "a"], checks }, { hypotheses, checks: [checks[0], checks[0]] },
    { hypotheses, checks: [{ ...checks[0], observed: "no" }] },
    { hypotheses, checks: [{ ...checks[0], predictions: ["no"] }] },
  ]) await assert.rejects(compare(args));
});

test("counterexample compares structured measured values; missing fields are not evidence", async () => {
  const cases = [{ actual: { a: 2, b: null }, expected: { b: null, a: 2 } }, { actual: false, expected: null }];
  const found = await search({ cases });
  assert.equal(found.status, "counterexample");
  assert.equal(found.case_number, 2);
  assert.equal((await search({ cases: cases.slice(0, 1) })).status, "none_in_sample");
  assert.equal((await search({ cases: [{}] })).status, "inconclusive");
  assert.equal((await search({ cases: [{ actual: "1", expected: 2 }], relation: "at_most" })).uncheckable, 1);
  assert.equal((await search({ cases: [{ "a/b": [8], "~": 7 }], left: "/a~1b/0", right: "/~0", relation: "at_most" })).case_number, 1);
  assert.equal((await search({ cases: [{}], left: "/constructor", right: "/toString" })).checked, 0);
});

test("fixture search returns a reproducible row, not raw records; enforces input limits", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vrcloud-witness-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tool = createEvidenceTools({ workspace: root }).find_counterexample;
  await fs.writeFile(path.join(root, "cases.json"), '[{"actual":0,"expected":0},{"actual":"private-example","expected":1}]');
  const reply = await tool.execute({ fixture_path: "cases.json" });
  assert.equal(reply.structuredContent.case_number, 2);
  assert.ok(!JSON.stringify(reply).includes("private-example"));
  for (const args of [{ fixture_path: "../cases.json" }, { fixture_path: "cases.json", cases: [] },
    { cases: [] }, { cases: [{}], left: "/~2" }, { cases: [{}], relation: "call" }]) {
    await assert.rejects(tool.execute(args));
  }
  await fs.writeFile(path.join(root, "cases.json"), " ".repeat(1024 * 1024 + 1));
  await assert.rejects(tool.execute({ fixture_path: "cases.json" }), /1 MiB/);
});

test("read-only worker filter retains all four evidence and inspection tools", () => {
  const lsp = require("../lib/lsp-tools")({});
  const all = { ...tools, ...lsp, ...require("../lib/data-inspection-tools")({ workspace: __dirname }) };
  for (const name of ["compare_hypotheses", "find_counterexample", "find_references", "inspect_data_file"]) {
    assert.ok(ProviderFactory.filterCustomTools(all, { readOnly: true })[name]);
    assert.ok(all[name].description.length > name.length);
  }
});
