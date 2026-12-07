"use strict";

// Stand-in for the official Gemini CLI with the message shapes of v0.72 (login prompt in
// NO_BROWSER mode, and the ACP agent used with --acp). Behavior is scripted by prompt text.
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const home = path.join(process.env.GEMINI_CLI_HOME || ".", ".gemini");
const GOOD_CODE = "4/good-code-123456";
let urlSeq = 0;
const url = () => "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode&state=s" + (++urlSeq) + "&client_id=fake";

if (!process.argv.includes("--acp")) {
  const ask = () => {
    process.stdout.write("Please visit the following URL to authorize the application:\r\n\r\n" + url() + "\r\n\r\nEnter the authorization code: ");
  };
  ask();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (code) => {
    if (code.trim() === GOOD_CODE) {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, "oauth_creds.json"), JSON.stringify({ access_token: "ya29.fake", refresh_token: "1//fake" }));
      fs.writeFileSync(path.join(home, "google_accounts.json"), JSON.stringify({ active: "tester@gmail.com", old: [] }));
      process.stdout.write("\r\nLoaded.\r\n");
      setInterval(() => {}, 1000);
    } else {
      process.stderr.write("Failed to authenticate with authorization code: invalid_grant\n");
      process.stdout.write("\r\nFailed to authenticate with user code. Retrying...\r\n");
      ask();
    }
  });
  return;
}

const sessions = new Map();
let nextId = 1000, sessionSeq = 0;
const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const request = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
const permission = (sessionId, toolCall, opts) => request("session/request_permission", { sessionId, toolCall, options: opts || [
  { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" },
] });

async function mcp(server, method, params) {
  const res = await fetch(server.url, { method: "POST",
    headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value]).concat([["content-type", "application/json"]])),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (res.status !== 200) return { httpStatus: res.status };
  return (await res.json()).result;
}

async function prompt(params) {
  const s = sessions.get(params.sessionId);
  const text = params.prompt.filter((p) => p.type === "text").map((p) => p.text).join("");
  s.history.push(text);
  s.cancelled = false;
  const id = params.sessionId;
  if (/^quota/.test(text.split("\n").pop())) throw Object.assign(new Error("Rate limit exceeded. Try again later."), { code: 429 });
  update(id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Plan**\nlook around" } });
  if (/USE_TOOLS/.test(text)) {
    update(id, { sessionUpdate: "tool_call", toolCallId: "read-1", status: "in_progress", title: "src/a.js", kind: "read", locations: [{ path: s.cwd + "/src/a.js" }], content: [] });
    update(id, { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", title: "src/a.js", kind: "read", content: [{ type: "content", content: { type: "text", text: "Read 3 lines" } }] });
    for (const cmd of ["npm test", "rm -rf /"]) {
      const tid = cmd === "npm test" ? "shell-1" : "shell-2";
      const call = { toolCallId: tid, status: "pending", title: cmd, kind: "execute", content: [], locations: [] };
      update(id, { sessionUpdate: "tool_call", ...call });
      const out = await permission(id, call);
      if (out.outcome.optionId === "proceed_once") {
        update(id, { sessionUpdate: "tool_call", toolCallId: tid, status: "in_progress", title: cmd, kind: "execute" });
        update(id, { sessionUpdate: "tool_call_update", toolCallId: tid, status: "completed", title: cmd, kind: "execute", content: [{ type: "content", content: { type: "text", text: "ok 1 passed" } }] });
      } else {
        update(id, { sessionUpdate: "tool_call_update", toolCallId: tid, status: "failed", kind: "execute", content: [{ type: "content", content: { type: "text", text: "Tool \"run_shell_command\" was canceled by the user." } }] });
      }
      s.permissions.push(cmd + ":" + (out.outcome.optionId || out.outcome.outcome));
    }
    const diff = { type: "diff", path: s.cwd + "/src/a.js", oldText: "a\nb\nc", newText: "a\nB\nc", _meta: { kind: "modify" } };
    const edit = { toolCallId: "edit-1", status: "pending", title: "src/a.js: b => B", kind: "edit", content: [diff], locations: [{ path: s.cwd + "/src/a.js" }] };
    update(id, { sessionUpdate: "tool_call", ...edit });
    const ok = await permission(id, edit, [{ optionId: "proceed_once", name: "Allow", kind: "allow_once" }, { optionId: "cancel", name: "Reject", kind: "reject_once" }]);
    s.permissions.push("edit:" + ok.outcome.optionId);
    if (ok.outcome.optionId === "proceed_once") update(id, { sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed", kind: "edit", content: [diff] });
    else update(id, { sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "failed", kind: "edit", content: [] });
    const server = s.mcpServers.find((m) => m.name === "vrcloud");
    if (server) {
      s.unauthorized = (await fetch(server.url, { method: "POST", body: "{}" })).status;
      const listed = await mcp(server, "tools/list", {});
      s.tools = listed.tools.map((t) => t.name);
      const mcpCall = { toolCallId: "mcp-1", status: "pending", title: "echo_tool {\"value\":\"hi\"}", kind: "other" };
      update(id, { sessionUpdate: "tool_call", ...mcpCall });
      await permission(id, { ...mcpCall, _meta: { "gemini-cli": { mcp: { server_name: "vrcloud", tool_name: "echo_tool" } } } });
      update(id, { sessionUpdate: "tool_call", toolCallId: "mcp-1", status: "in_progress", title: mcpCall.title, kind: "other" });
      s.mcpResult = await mcp(server, "tools/call", { name: "echo_tool", arguments: { value: "hi" } });
      update(id, { sessionUpdate: "tool_call_update", toolCallId: "mcp-1", status: "completed", kind: "other", content: [] });
    }
    update(id, { sessionUpdate: "plan", entries: [{ content: "Fix b", priority: "high", status: "completed" }, { content: "Run tests", priority: "medium", status: "in_progress" }] });
  }
  if (/WAIT_NOW/.test(text)) {
    await new Promise((resolve) => { s.onCancel = resolve; setTimeout(resolve, 5000); });
    if (s.cancelled) return { stopReason: "cancelled" };
  }
  update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Halo dari Gemini" } });
  return { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedReadTokens: 20 } };
}

const newSession = (params, sessionId) => {
  const s = { cwd: params.cwd, mcpServers: params.mcpServers || [], history: [], permissions: [], model: "auto", mode: "default" };
  sessions.set(sessionId, s);
  return { sessionId, models: { availableModels: [{ modelId: "auto", name: "Auto" }, { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }], currentModelId: "auto" },
    modes: { availableModes: [{ id: "default" }, { id: "autoEdit" }, { id: "yolo" }], currentModeId: "default" } };
};

const handlers = {
  initialize: () => ({ protocolVersion: 1, authMethods: [{ id: "oauth-personal" }], agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } }),
  authenticate: (p) => {
    if (p.methodId !== "oauth-personal") throw new Error("bad method");
    if (!fs.existsSync(path.join(home, "oauth_creds.json"))) throw new Error("Manual authorization is required but the current session is non-interactive.");
    return {};
  },
  "session/new": (p) => newSession(p, "sess-" + (++sessionSeq)),
  "session/load": (p) => {
    if (!/^sess-/.test(p.sessionId)) throw Object.assign(new Error("Session not found"), { code: -32602 });
    const res = newSession(p, p.sessionId);
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED HISTORY" } });
    delete res.sessionId;
    return res;
  },
  "session/set_model": (p) => { if (p.modelId === "nope") throw new Error("Invalid model"); sessions.get(p.sessionId).model = p.modelId; return {}; },
  "session/set_mode": (p) => { sessions.get(p.sessionId).mode = p.modeId; return {}; },
  "session/prompt": prompt,
  // Test-only introspection.
  "_debug/session": (p) => sessions.get(p.sessionId),
};

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.id != null && !msg.method) { const r = pending.get(msg.id); pending.delete(msg.id); if (r) r(msg.result); return; }
  if (msg.method === "session/cancel") { const s = sessions.get(msg.params.sessionId); if (s) { s.cancelled = true; if (s.onCancel) s.onCancel(); } return; }
  const fn = handlers[msg.method];
  try {
    if (!fn) throw Object.assign(new Error("Method not found"), { code: -32601 });
    send({ jsonrpc: "2.0", id: msg.id, result: await fn(msg.params || {}) });
  } catch (e) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: e.code || -32000, message: e.message } });
  }
});
