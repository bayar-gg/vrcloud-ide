"use strict";

// Use the production tool registration, an empty workspace, and a loopback model.
// Check the tool outputs that actually reach the model in both wire formats.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const calls = [
  ["compare_hypotheses", { hypotheses: ["empty file", "wrong encoding"], checks: [
    { name: "byte count", predictions: ["zero", "positive"], observed: "positive", source: "fixture stat" }] }],
  ["find_counterexample", { fixture_path: "cases.json" }],
  ["find_references", { path: "fixture.txt", line: 1, column: 1 }],
  ["inspect_data_file", { path: "values.csv" }],
].map(([name, args], n) => ({ type: "function_call", call_id: "c" + n, name, arguments: JSON.stringify(args) }));

test("HTTP agent receives all four tools and returns their results in Chat and Responses", { timeout: 30000 }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vrcloud-tools-http-"));
  const src = path.resolve(__dirname, ".."), workspace = path.join(tmp, "workspace");
  let proc, exited;
  const seen = [];
  const model = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), chat = !!body.messages;
    const outputs = chat ? body.messages.filter(m => m.role === "tool").map(m => m.content) :
      body.input.filter(m => m.type === "function_call_output").map(m => m.output);
    seen.push({ offered: body.tools.map(v => chat ? v.function.name : v.name), outputs });
    const events = chat ? (outputs.length
      ? [{ choices: [{ delta: { content: "checked" }, finish_reason: "stop" }] }]
      : [{ choices: [{ delta: { tool_calls: calls.map((c, i) => ({
        index: i, id: c.call_id, type: "function", function: { name: c.name, arguments: c.arguments },
      })) }, finish_reason: "tool_calls" }] }]) :
      [{ type: "response.completed", response: { status: "completed", output: outputs.length ?
        [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "checked" }] }] : calls } }];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n");
  });
  t.after(async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill(); await exited; }
    model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
    await fs.rm(tmp, { recursive: true, force: true });
  });
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  await fs.mkdir(workspace);
  for (const dir of ["lib", "public", "node_modules"]) await fs.symlink(path.join(src, dir), path.join(tmp, dir), "junction");
  for (const file of ["server.js", "package.json"]) await fs.copyFile(path.join(src, file), path.join(tmp, file));
  for (const [file, text] of [["cases.json", '[{"actual":1,"expected":2}]'], ["fixture.txt", "example\n"], ["values.csv", "id\n1\n2\n"]])
    await fs.writeFile(path.join(workspace, file), text);
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port, origin = `http://127.0.0.1:${port}`;
  await new Promise(resolve => probe.close(resolve));
  proc = spawn(process.execPath, ["server.js"], { cwd: tmp, stdio: ["ignore", "ignore", "pipe"], env: {
    ...process.env, HOST: "127.0.0.1", PORT: String(port), HTTPS: "false", WORKSPACE: workspace,
    AUTH_USER: "local", AUTH_PASS: "fixture-only", AUTH_SECRET: "test-only-signing-key-not-used-in-production",
  } });
  let startupError = "";
  proc.stderr.on("data", chunk => { startupError = (startupError + chunk).slice(-2000); });
  exited = once(proc, "exit");
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error("Isolated VRCloud exited during startup: " + startupError);
    try { if ((await fetch(origin + "/login")).ok) break; } catch {}
    await delay(50);
  }
  const login = await fetch(origin + "/login", { method: "POST", redirect: "manual",
    body: new URLSearchParams({ username: "local", password: "fixture-only" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const post = (route, body) => fetch(origin + route, { method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  for (const mode of ["chat", "responses"]) {
    seen.length = 0;
    const settings = await post("/api/ai/config", { provider: "openai", openaiBaseUrl: `http://127.0.0.1:${model.address().port}/v1`,
      openaiKey: "fixture-only", openaiApiMode: mode, model: "fixture", mode: "ask", desktopTools: "off", browserTools: "off" });
    assert.equal(settings.status, 200);
    const stream = await post("/api/ai/chat", { sessionId: mode + "-tools", message: "Inspect this fixture." });
    const events = (await stream.text()).trim().split("\n").map(s => JSON.parse(s));
    assert.deepEqual(events.at(-1), { t: "done", v: "finished" });
    assert.equal(seen.length, 2);
    for (const c of calls) assert.ok(seen[0].offered.includes(c.name), c.name);
    assert.ok(!seen[0].offered.some(name => /^(?:desktop_|browser_|shell$)/.test(name)));
    const [hypotheses, witness, references, data] = seen[1].outputs;
    assert.deepEqual(JSON.parse(hypotheses).consistent, ["wrong encoding"]);
    assert.equal(JSON.parse(witness).case_number, 1);
    assert.match(references, /Semantic references unavailable/);
    assert.equal(JSON.parse(data).valid_records, 2);
  }
});
