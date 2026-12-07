"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GeminiCliAuth, GeminiCliHost, GeminiCliAgent } = require("../lib/gemini-cli");
const ProviderFactory = require("../lib/provider-factory");
const AiChat = require("../lib/ai-chat");

const cli = { command: process.execPath, args: [path.join(__dirname, "fixtures", "fake-gemini-cli.js")], version: "0.72.1-test" };
const GOOD_CODE = "4/good-code-123456";

async function collect(run) {
  const events = [];
  for await (const e of run.stream()) events.push(e);
  try { return { events, result: await run.wait() }; }
  catch (e) { return { events, result: { status: "error", message: e.message } }; }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vrcloud-gemini-cli-"));
  const home = path.join(root, "gemini-cli");
  const workspace = path.join(root, "ws");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  try {
    // Login: the official CLI prints the Google URL; a wrong code yields a fresh URL; the
    // right code makes the CLI store its own credentials.
    const auth = new GeminiCliAuth({ home, cli });
    assert.equal(auth.status().connected, false);
    let st = await auth.start();
    assert.match(st.pending.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?.*state=s1/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8")).security.auth.selectedType, "oauth-personal");
    assert.equal((fs.statSync(path.join(home, ".gemini")).mode & 0o777), 0o700);
    await assert.rejects(auth.submit("bad code"), /Kode otorisasi tidak valid/);
    await assert.rejects(auth.submit("4/wrong-code-000000"), /Kode ditolak Google/);
    assert.match(auth.status().pending.url, /state=s2/);
    st = await auth.submit(GOOD_CODE);
    assert.equal(st.connected, true);
    assert.equal(st.pending, null);
    assert.equal(st.emailMasked, "te\u2026@gmail.com");

    // Agent over ACP: tool cards, shell guard, read-only enforcement, VRCloud tools over MCP.
    const host = new GeminiCliHost({ auth });
    const guarded = [];
    const echoed = [];
    const customTools = { echo_tool: {
      description: "Echo a value", inputSchema: { type: "object", properties: { value: { type: "string" } } },
      execute: async (input, ctx) => { echoed.push({ input, ctx }); return { content: [{ type: "text", text: "echo:" + input.value }], structuredContent: { ok: true } }; },
    } };
    const agent = await GeminiCliAgent.create({
      host, workspace, model: "gemini-2.5-pro", customTools, prelude: "[earlier chat]",
      beforeShell: async ({ command }) => { guarded.push(command); return /rm -rf/.test(command) ? { permission: "deny", agent_message: "dangerous" } : { permission: "allow" }; },
    });
    const debug = () => host.conn.request("_debug/session", { sessionId: agent.sessionId });
    assert.equal((await debug()).model, "gemini-2.5-pro");
    let out = await collect(agent.send({ text: "USE_TOOLS", images: [{ data: "aW1n", mimeType: "image/PNG" }] }));
    assert.equal(out.result.status, "finished", JSON.stringify(out));
    const s = await debug();
    assert.equal(s.history[0], "[earlier chat]\n\nUSE_TOOLS");
    assert.deepEqual(guarded, ["npm test", "rm -rf /"]);
    assert.deepEqual(s.permissions, ["npm test:proceed_once", "rm -rf /:cancel", "edit:proceed_once"]);
    assert.deepEqual(s.tools, ["echo_tool"]);
    assert.equal(s.unauthorized, 401, "MCP endpoint requires the session token");
    assert.deepEqual(s.mcpResult, { content: [{ type: "text", text: "echo:hi" }], isError: false, structuredContent: { ok: true } });
    assert.equal(echoed[0].input.value, "hi");

    const tools = out.events.filter((e) => e.type === "tool_call");
    const final = (id) => tools.filter((e) => e.call_id === id).map((e) => e.status);
    assert.deepEqual(final("read-1"), ["running", "completed"]);
    assert.equal(tools.find((e) => e.call_id === "read-1").args.path, workspace + "/src/a.js");
    assert.deepEqual(final("shell-1"), ["running", "completed"]);
    assert.equal(tools.find((e) => e.call_id === "shell-1").args.command, "npm test");
    assert.deepEqual(final("shell-2"), ["running", "error"]);
    const edit = tools.filter((e) => e.call_id === "edit-1").pop();
    assert.equal(edit.name, "edit");
    assert.equal(edit.args.path, workspace + "/src/a.js");
    assert.deepEqual(edit.result.value, { diffString: "- b\n+ B", linesAdded: 1, linesRemoved: 1 });
    assert.ok(!tools.some((e) => e.call_id === "mcp-1"), "the CLI's card for a VRCloud tool is replaced by VRCloud's own");
    const mcpCard = tools.filter((e) => e.name === "mcp");
    assert.deepEqual(mcpCard.map((e) => e.status), ["running", "completed"]);
    assert.equal(mcpCard[0].args.toolName, "echo_tool");
    assert.equal(echoed[0].ctx.toolCallId, mcpCard[0].call_id);
    const plan = tools.find((e) => e.name === "updateTodos");
    assert.deepEqual(plan.result.value.todos.map((t) => t.status), ["completed", "in_progress"]);
    assert.equal(out.events.filter((e) => e.type === "assistant").map((e) => e.text).join(""), "Halo dari Gemini");
    assert.ok(out.events.some((e) => e.type === "thinking" && /look around/.test(e.text)));
    assert.deepEqual(out.events.find((e) => e.type === "usage").usage, { inputTokens: 120, outputTokens: 30, totalTokens: 150, cacheReadTokens: 20, cacheWriteTokens: 0 });

    // Cancel reaches the CLI as session/cancel.
    const run = agent.send("WAIT_NOW please");
    setTimeout(() => run.cancel(), 200);
    out = await collect(run);
    assert.equal(out.result.status, "cancelled");
    assert.equal((await debug()).cancelled, true);

    // Rate limits are explained in plain language.
    out = await collect(agent.send("quota"));
    assert.match(out.result.message, /Kuota Gemini/);

    // Read-only sessions refuse edits and commands before they run.
    const ro = await GeminiCliAgent.create({ host, workspace, readOnly: true });
    out = await collect(ro.send("USE_TOOLS"));
    const roSession = await host.conn.request("_debug/session", { sessionId: ro.sessionId });
    assert.deepEqual(roSession.permissions, ["npm test:cancel", "rm -rf /:cancel", "edit:cancel"]);
    assert.match(roSession.history[0], /read-only mode/);
    assert.equal(roSession.mcpServers.length, 0);

    // Resuming loads the CLI's stored session without replaying it into the new run.
    const resumed = await GeminiCliAgent.create({ host, workspace, agentId: agent.sessionId });
    assert.equal(resumed.sessionId, agent.sessionId);
    out = await collect(resumed.send("hello"));
    assert.ok(!out.events.some((e) => e.type === "assistant" && /REPLAYED/.test(e.text)));
    const fresh = await GeminiCliAgent.create({ host, workspace, agentId: "missing-session" });
    assert.notEqual(fresh.sessionId, "missing-session");
    await assert.rejects(GeminiCliAgent.create({ host, workspace, model: "nope" }), /menolak model nope/);

    // A crashed CLI is restarted and the session reloaded on the next message.
    host.conn.kill();
    await new Promise((r) => setTimeout(r, 300));
    out = await collect(resumed.send("after crash"));
    assert.equal(out.result.status, "finished", JSON.stringify(out));
    assert.deepEqual((await host.listModels(workspace, true)).map((m) => m.id), ["auto", "gemini-2.5-pro"]);
    await Promise.all([agent, ro, resumed, fresh].map((a) => a.close()));
    host.close();

    // AiChat: status, sign-in endpoints, a chat turn, and sign-out.
    const chat = new AiChat({ workspace, configFile: path.join(root, "settings.json"), storeFile: path.join(root, "sessions.json"),
      orchestration: "off", geminiHome: path.join(root, "chat-gemini"), geminiCli: cli, providerFactory: new ProviderFactory() });
    try {
      st = await chat.setConfig({ provider: "gemini" });
      assert.equal(st.provider, "gemini");
      assert.equal(st.enabled, false);
      assert.match(st.reason, /Masuk dengan Google/);
      st = await chat.geminiLogin({});
      assert.ok(st.gemini.pending.url);
      assert.match(st.reason, /Menunggu login Google/);
      st = await chat.geminiLogin({ code: GOOD_CODE });
      assert.equal(st.enabled, true);
      assert.equal(st.providers.gemini.keyMasked, "te\u2026@gmail.com");
      assert.equal(st.contextLimit, 1048576);
      assert.ok(!fs.readFileSync(path.join(root, "settings.json"), "utf8").includes("ya29"), "tokens stay in the CLI's folder");
      assert.deepEqual((await chat.listModels(undefined, "gemini")).map((m) => m.id), ["auto", "gemini-2.5-pro"]);
      const events = [];
      const result = await chat.send("g1", "Halo", (kind, value) => events.push({ kind, value }), { orchestrate: false });
      assert.equal(result, "finished", JSON.stringify(events));
      assert.ok(events.some((e) => e.kind === "text" && /Halo dari Gemini/.test(e.value)));
      assert.match(chat.meta("g1").geminiAgentId, /^sess-/);
      st = await chat.logoutGemini();
      assert.equal(st.enabled, false);
      assert.equal(fs.existsSync(path.join(root, "chat-gemini", ".gemini", "oauth_creds.json")), false);
    } finally {
      await chat.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log("gemini-cli tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
