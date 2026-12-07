"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const createDataInspectionTools = require("../lib/data-inspection-tools");
const Instructions = require("../lib/agent-instructions");

const privateValue = "synthetic-private-row-value";
async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vrcloud-inspect-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, "workspace");
  await fs.mkdir(workspace);
  const tools = createDataInspectionTools({ workspace });
  const tool = tools.inspect_data_file;
  assert.deepEqual(Object.keys(tools), ["inspect_data_file"]);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.description, Instructions.tool("inspect_data_file"));
  async function inspect(name, args) {
    const result = await tool.execute({ path: name, ...args });
    assert.ok(!JSON.stringify(result).includes(privateValue), "must not expose any raw value or parse error excerpt");
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  const write = (name, data) => fs.writeFile(path.join(workspace, name), data);
  return { tmp, workspace, inspect, write };
}

test("CSV counts logical records, types and malformed physical line ranges", async (t) => {
  const { workspace, inspect, write } = await fixture(t);
  const data = [
    '\uFEFF"id","display, ""name""",active,balance,opt',
    `001,"${privateValue}, ""hello`,
    `world""",TRUE,12.5,null`,
    "2,normal,false,-2e3,",
    "",
    `${privateValue},short`,
    `3,a"b,true,1,null`,
    `4,"closed"extra,false,2,null`,
    `5,"unterminated`,
    privateValue,
  ].join("\r\n");
  await write("data.csv", data);
  const s = await inspect("data.csv");
  assert.equal(await fs.readFile(path.join(workspace, "data.csv"), "utf8"), data);
  assert.equal(s.truncated, false);
  assert.equal(s.column_count, 5);
  assert.deepEqual([s.record_count, s.valid_records, s.malformed_records], [6, 2, 4]);
  assert.deepEqual(s.fields.map(f => f.name), ["id", 'display, "name"', "active", "balance", "opt"]);
  assert.deepEqual(s.fields.map(f => f.types), [
    { string: 1, number: 1 }, { string: 2 }, { boolean: 2 }, { number: 2 }, { null: 1, empty: 1 },
  ]);
  assert.deepEqual(s.issues.map(i => [i.record, i.line, i.end_line]), [[3, 6, 6], [4, 7, 7], [5, 8, 8], [6, 9, 10]]);
  assert.match(s.issues[0].reason, /column count/);
  assert.match(s.issues[3].reason, /unclosed/i);
});

test("headerless CSV and bad headers do not expose data as field names", async (t) => {
  const { inspect, write } = await fixture(t);
  await write("values.csv", `mal"formed\n1,"${privateValue}"\r2,x`);
  const bare = await inspect("values.csv", { has_header: false });
  assert.deepEqual(bare.fields.map(f => f.name), ["column_1", "column_2"]);
  assert.equal(bare.valid_records, 2);
  assert.equal(bare.malformed_records, 1);
  await write("bad.csv", `bad"header,h2\n${privateValue},x`);
  const invalid = await inspect("bad.csv");
  assert.equal(invalid.truncated, true);
  assert.equal(invalid.issues[0].header, true);
  assert.deepEqual(invalid.fields, []);
});

test("JSON object and array records retain distinct sparse fields and native value types", async (t) => {
  const { inspect, write } = await fixture(t);
  const obj = `{"id":1,"nested":{"a":[1,2]},"label":${JSON.stringify(`${privateValue} , ] } " \\`)},` +
    `"items":[{}],"flag":true,"__proto__":null}`;
  await write("sample.json", `\uFEFF[\n${obj},\n{"id":null,"label":1},\nfalse,\n{}]`);
  const s = await inspect("sample.json");
  assert.deepEqual([s.record_count, s.valid_records, s.malformed_records], [4, 3, 1]);
  assert.equal(s.truncated, false);
  assert.deepEqual(s.issues.map(i => [i.record, i.line]), [[3, 4]]);
  assert.deepEqual(s.fields, [
    { name: "id", present: 2, types: { number: 1, null: 1 } },
    { name: "nested", present: 1, types: { object: 1 } },
    { name: "label", present: 2, types: { string: 1, number: 1 } },
    { name: "items", present: 1, types: { array: 1 } },
    { name: "flag", present: 1, types: { boolean: 1 } },
    { name: "__proto__", present: 1, types: { null: 1 } },
  ]);
  await write("single.json", obj);
  assert.equal((await inspect("single.json")).valid_records, 1);
  await write("empty.json", " [ \n] ");
  assert.equal((await inspect("empty.json")).issue_count, 0);
});

test("malformed JSON documents and NDJSON lines report locations without input excerpts", async (t) => {
  const { inspect, write } = await fixture(t);
  await write("bad.json", `[\r\n{"ok":1},\r{ "id": ${privateValue} },\n]\nmore`);
  const s = await inspect("bad.json");
  assert.equal(s.valid_records, 1);
  assert.equal(s.malformed_records, 1);
  assert.deepEqual(s.issues.map(i => i.line), [3, 4, 5]);
  assert.equal(s.issues[0].record, 2);
  await write("trailing.json", '[{"a":1}');
  assert.match((await inspect("trailing.json")).issues[0].reason, /closing bracket/);
  await write("blank.json", "");
  assert.equal((await inspect("blank.json")).issue_count, 1);
  await write("stream.ndjson", `\uFEFF{"ok":1}\r\n\n${privateValue}\r[1]\n{"ok":null}`);
  const jsonl = await inspect("stream.ndjson");
  assert.equal(jsonl.format, "jsonl");
  assert.deepEqual([jsonl.record_count, jsonl.valid_records, jsonl.malformed_records], [4, 2, 2]);
  assert.deepEqual(jsonl.issues.map(i => [i.record, i.line]), [[2, 3], [3, 4]]);
});

test("CSV and JSONL count through multi-megabyte inputs beyond the JSON budget", async (t) => {
  const { inspect, write } = await fixture(t);
  const n = 40000, text = "v".repeat(75);
  for (const [name, header, row] of [
    ["large.csv", "id,label\n", `1,${text}\n`],
    ["large.jsonl", "", `{"id":1,"label":"${text}"}\n`],
  ]) {
    await write(name, header + row.repeat(n) + privateValue);
    const s = await inspect(name);
    assert.ok(s.bytes_read > 2 * 1024 * 1024);
    assert.equal(s.size_bytes, s.bytes_read);
    assert.equal(s.truncated, false);
    assert.equal(s.valid_records, n);
    assert.deepEqual(s.fields[1].types, { string: n });
    assert.equal(s.issues[0].record, n + 1);
    assert.equal(s.issues[0].line, n + (header ? 2 : 1));
  }
});

test("chunk boundaries preserve UTF-8, escaped quotes, split CRLF and line numbers", async (t) => {
  const { inspect, write } = await fixture(t);
  const chunk = 65536;
  for (const split of ['""', "🧪", "\r\n"]) {
    const prefix = 'id,name\n1,"' + "x".repeat(chunk - 1 - Buffer.byteLength('id,name\n1,"'));
    await write("split.csv", prefix + split + 'z"\r\n2,a\r\n' + privateValue);
    const s = await inspect("split.csv");
    assert.equal(s.valid_records, 2);
    assert.equal(s.issues[0].line, split === "\r\n" ? 5 : 4);
  }
});

test("partial scans count only completed records, even mid-quote or mid-codepoint", async (t) => {
  const { inspect, write } = await fixture(t);
  for (const [name, prefix, more] of [
    ["limited.csv", 'k\n1\n"open\n', '🧪end"\n'],
    ["limited.jsonl", '{"k":1}\n{"k":"', '🧪"}'],
    ["limited.json", '[{"k":1},{"k":"', '🧪"}]'],
  ]) {
    await write(name, prefix + more);
    const max_bytes = Buffer.byteLength(prefix) + 1;
    const s = await inspect(name, { max_bytes });
    assert.equal(s.truncated, true);
    assert.match(s.truncation_reason, /byte limit/i);
    assert.equal(s.bytes_read, max_bytes);
    assert.deepEqual([s.record_count, s.issue_count], [1, 0]);
  }
  await write("big.json", '[{"id":1},{"blob":"' + "x".repeat(3 * 1024 * 1024) + '"}]');
  const big = await inspect("big.json");
  assert.equal(big.truncated, true);
  assert.equal(big.bytes_read, 2 * 1024 * 1024);
  assert.equal(big.record_count, 1);
  assert.equal(big.issue_count, 0);
});

test("enforces bounds on line size, multiline records, record count, diagnostics and schema", async (t) => {
  const { inspect, write } = await fixture(t);
  for (const [name, data] of [
    ["long.jsonl", '{"k":1}\n' + "x".repeat(300000)],
    ["long.csv", 'k\n1\n"' + ("x".repeat(8000) + "\n").repeat(40)],
    ["many.jsonl", "{}\n".repeat(250001)],
  ]) {
    await write(name, data);
    const s = await inspect(name);
    assert.equal(s.truncated, true);
    assert.equal(s.record_count, name.startsWith("many") ? 250000 : 1);
    assert.equal(s.issue_count, 0);
  }
  const wide = Array.from({ length: 60 }, (_, i) => `field_${i}`);
  await write("wide.csv", wide.join(",") + "\n" + ("1,".repeat(59) + "1\n") + (privateValue + "\n").repeat(100));
  const csv = await inspect("wide.csv");
  assert.equal(csv.column_count, 60);
  assert.equal(csv.valid_records, 1);
  assert.equal(csv.issue_count, 100);
  assert.equal(csv.issues.length, 10);
  assert.equal(csv.fields_truncated, true);
  assert.equal(csv.fields.length, 48);
  await write("wide.json", JSON.stringify({ [privateValue.repeat(10)]: 10, ...Object.fromEntries(wide.map(k => [k, 0])) }));
  const json = await inspect("wide.json");
  assert.equal(json.fields_truncated, true);
  assert.equal(json.fields.length, 48);
});

test("confines inspection to regular workspace files and sanitizes path and decoding errors", async (t) => {
  const { tmp, workspace, inspect, write } = await fixture(t);
  const sibling = path.join(tmp, "workspace-other");
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, "outside.json"), '{"outside":1}');
  await write("ok.json", '{"ok":1}');
  await fs.mkdir(path.join(workspace, "dir.csv"));
  for (const bad of [path.join(workspace, "ok.json"), "../workspace-other/outside.json", "x/../ok.json", "..\\outside.csv", "C:\\outside.csv"]) {
    await assert.rejects(inspect(bad), /workspace-relative/);
  }
  await assert.rejects(inspect("dir.csv"), /regular file/);
  await assert.rejects(inspect(`${privateValue}.csv`), { message: "Cannot read the workspace file." });
  await write("binary.csv", Buffer.from([0xff]));
  await assert.rejects(inspect("binary.csv"), /UTF-8/);
  await assert.rejects(inspect("ok.json", { max_bytes: 2 ** 32 }), /byte limit/);
  if (process.platform !== "win32") {
    await fs.symlink(path.join(sibling, "outside.json"), path.join(workspace, "escape.json"));
    await fs.symlink(sibling, path.join(workspace, "outside"));
    await fs.symlink("ok.json", path.join(workspace, "alias.json"));
    await assert.rejects(inspect("escape.json"), /outside the workspace/);
    await assert.rejects(inspect("outside/outside.json"), /outside the workspace/);
    assert.equal((await inspect("alias.json")).valid_records, 1);
  }
});
