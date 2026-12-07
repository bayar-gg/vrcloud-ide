"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const LspManager = require("../lib/lsp-manager");
const createLspTools = require("../lib/lsp-tools");
const Instructions = require("../lib/agent-instructions");

function fixture(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "find-references-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "ws");
  fs.mkdirSync(root);
  const workspace = path.join(tmp, "workspace-link");
  fs.symlinkSync(root, workspace, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(root, "main.ts"), "const value = 1;\r\nvalue;\n");
  const lsp = new LspManager({ workspace, ...options });
  t.after(() => lsp.close());
  const tool = createLspTools(lsp).find_references;
  const query = (args = {}) => tool.execute({ path: "main.ts", line: 2, column: 1, ...args });
  return { tmp, root, lsp, tool, query };
}

function mockProvider(lsp, request) {
  const state = lsp.state("typescript");
  state.connection = {
    notify: async () => {},
    request: (method, params) => method === "shutdown" ? null : request(method, params),
    close() { this.closed = true; },
  };
  state.referencesProvider = true;
  lsp.start = async () => state;
  return state;
}

function location(uri, line = 0, character = 0) {
  return { uri, range: { start: { line, character }, end: { line, character: character + 1 } } };
}

test("registered read-only tool returns 1-based workspace locations from a real JSON-RPC response", async (t) => {
  const { lsp, tool, query } = fixture(t, {
    profiles: { typescript: { command: process.execPath, args: [path.join(__dirname, "fixtures", "mock-lsp-server.js")] } },
    commandResolver: async (profile) => profile.command,
  });
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.description, Instructions.tool("find_references"));
  assert.deepEqual(tool.inputSchema.required, ["path", "line", "column"]);
  const out = await query();
  assert.equal(out.structuredContent.available, true);
  assert.equal(out.structuredContent.source, "lsp");
  assert.deepEqual(out.structuredContent.references, [{ path: "main.ts", line: 2, column: 1 }]);
  assert.match(out.content[0].text, /main\.ts:2:1/);
  assert.equal(lsp.documents.size, 0);
});

test("successful [] and null are semantic empties; errors and unsupported servers are unavailable", async (t) => {
  const { lsp, query, root } = fixture(t);
  let reply = [];
  const state = mockProvider(lsp, (method, params) => {
    assert.equal(method, "textDocument/references");
    assert.deepEqual(params.position, { line: 1, character: 2 });
    assert.deepEqual(params.context, { includeDeclaration: true });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  await lsp.didOpen("main.ts", "value\nvalue;\n");
  lsp._lexicalReferences = () => { throw new Error("unexpected lexical search"); };
  for (reply of [[], null, new Error("provider failed"), {}, []]) {
    const out = (await query({ column: 3 })).structuredContent;
    assert.equal(out.available, reply === null || Array.isArray(reply));
    assert.deepEqual(out.references, []);
  }
  state.referencesProvider = false;
  assert.equal((await query()).structuredContent.available, false);
  fs.writeFileSync(path.join(root, "notes.txt"), "value\n");
  assert.equal((await query({ path: "notes.txt", line: 1 })).structuredContent.available, false);
});

test("legacy lexical results are not semantic and a cached server result is never replayed by the tool", async (t) => {
  const { lsp, query } = fixture(t, {
    commandResolver: async () => "",
    index: { manifest: () => ({ files: { "main.ts": {} } }) },
  });
  const pos = { line: 1, character: 0 };
  const lexical = await lsp.references("main.ts", pos);
  assert.equal(lexical.length, 2);
  assert(lexical.every((r) => r.source === "lexical"));
  assert.equal((await query()).structuredContent.available, false);
  await lsp.didOpen("main.ts", "value\nvalue\n");
  let reply = [location(lsp.uri("main.ts"))];
  mockProvider(lsp, () => reply);
  assert.equal((await lsp.references("main.ts", pos)).length, 1);
  reply = [];
  assert.deepEqual((await query()).structuredContent.references, []);
  reply = [location(lsp.uri("main.ts"), 1, 0)];
  assert.deepEqual((await query()).structuredContent.references, [{ path: "main.ts", line: 2, column: 1 }]);
});

test("unsaved buffers win over disk; closed documents are reread, not left open", async (t) => {
  const { root, lsp, query } = fixture(t);
  const requests = [];
  mockProvider(lsp, (method, { position, textDocument }) => {
    const doc = [...lsp.documents.values()].find((d) => d.uri === textDocument.uri);
    requests.push({ text: doc.text, position });
    return [location(textDocument.uri, position.line, position.character)];
  });
  await query();
  fs.writeFileSync(path.join(root, "main.ts"), "changed");
  await query({ line: 1 });
  assert.equal(requests[1].text, "changed");
  await lsp.didOpen("main.ts", "unsaved\n😀value\n", 9);
  await query({ column: 3 });
  assert.deepEqual(requests[2], { text: "unsaved\n😀value\n", position: { line: 1, character: 2 } });
  assert.equal(lsp.documents.get("main.ts").version, 9);
  await lsp.didOpen("new/not-on-disk.ts", "value");
  const out = await query({ path: "new/not-on-disk.ts", line: 1 });
  assert.deepEqual(out.structuredContent.references, [{ path: "new/not-on-disk.ts", line: 1, column: 1 }]);
  assert.equal(fs.existsSync(path.join(root, "new")), false);
  fs.mkdirSync(path.join(root, "buffers"));
  fs.symlinkSync(path.join(root, "buffers"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  await lsp.didOpen("buffers/new.ts", "unsaved");
  const alias = await query({ path: "alias/new.ts", line: 1 });
  assert.deepEqual(alias.structuredContent.references, [{ path: "buffers/new.ts", line: 1, column: 1 }]);
});

test("filters symlink escapes, outside and non-file URIs, malformed and duplicate locations before applying max", async (t) => {
  const { root, tmp, lsp, query } = fixture(t);
  const outside = path.join(tmp, "ws-other");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "other.ts"), "outside");
  fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const uri = pathToFileURL(path.join(root, "main.ts")).href;
  const entries = [
    location(lsp.uri("link/other.ts")), location(pathToFileURL(path.join(outside, "other.ts")).href),
    location("git:/src/p.ts"), location(lsp.uri("missing.ts")), null, location(uri, -1, 2),
    location(uri, 0, 1), location(lsp.uri("main.ts"), 0, 1), location(uri, 1, 2), location(uri, 1, 3),
  ];
  mockProvider(lsp, () => entries);
  const out = (await query({ max: 2 })).structuredContent;
  assert.equal(out.truncated, true);
  assert.deepEqual(out.references, [
    { path: "main.ts", line: 1, column: 2 }, { path: "main.ts", line: 2, column: 3 },
  ]);
  assert.equal((await query({ max: 3 })).structuredContent.truncated, false);
  await assert.rejects(query({ path: "link/other.ts" }), /outside the workspace/);
  await lsp.didOpen("link/new.ts", "not on disk");
  await assert.rejects(query({ path: "link/new.ts" }), /outside the workspace/);
});

test("rejects invalid input without starting a server", async (t) => {
  const { tmp, query, lsp } = fixture(t);
  let starts = 0;
  lsp.start = async () => { starts++; return null; };
  for (const p of ["", "../other.ts", "dir\\..\\x.ts", path.join(tmp, "outside.ts"), "C:\\outside.ts", ".", {}]) {
    await assert.rejects(query({ path: p }), /workspace/);
  }
  for (const bad of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(query({ line: bad }), /line and column/);
    await assert.rejects(query({ column: bad }), /line and column/);
  }
  await assert.rejects(query({ line: 10 }), /outside the document/);
  await assert.rejects(query({ column: 10 }), /outside the document/);
  await assert.rejects(query({ max: 201 }), /max/);
  assert.equal(starts, 0);
});

test("overlapping lookups cannot close the editor's document", async (t) => {
  const { lsp, query } = fixture(t);
  let entered, finish;
  const firstStarted = new Promise((resolve) => { entered = resolve; });
  const release = new Promise((resolve) => { finish = resolve; });
  const texts = [];
  mockProvider(lsp, async () => {
    texts.push(lsp.documents.get("main.ts").text);
    entered();
    await release;
    return [];
  });
  const first = query();
  await firstStarted;
  const second = query({ line: 1 });
  await lsp.didChange("main.ts", "editor owns this now");
  finish();
  const [stale, current] = await Promise.all([first, second]);
  assert.equal(stale.structuredContent.available, false);
  assert.match(stale.content[0].text, /changed during lookup/);
  assert.equal(current.structuredContent.available, true);
  assert.equal(texts[1], "editor owns this now");
  assert.equal(lsp.documents.get("main.ts").text, texts[1]);
});
