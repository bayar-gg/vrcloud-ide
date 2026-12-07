"use strict";

/**
 * Google Gemini through the official Gemini CLI, signed in with the user's Google account.
 *
 * Google forbids third-party software from using Gemini CLI's OAuth credentials to call
 * its backend directly, so VRCloud never touches those tokens: the official CLI performs
 * the login (in a pseudo-terminal, NO_BROWSER flow) and every model request, driven over
 * the Agent Client Protocol (`gemini --acp`) the same way editors such as Zed embed it.
 * VRCloud's own tools reach the CLI as an MCP server on a loopback HTTP endpoint.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");

const AUTH_METHOD = "oauth-personal";
const MCP_SERVER_NAME = "vrcloud";
const LOGIN_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/;
const FALLBACK_MODELS = [
  { id: "auto", displayName: "Auto (Gemini CLI)" },
  { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
  { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash" },
  { id: "gemini-2.5-flash-lite", displayName: "Gemini 2.5 Flash Lite" },
];
const HOST_IDLE_MS = 10 * 60 * 1000;
const MODELS_TTL_MS = 10 * 60 * 1000;

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "");
const cap = (s, n) => { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + "\u2026" : s; };

// Locate the CLI's JS entry point and run it with this Node binary, so the service PATH
// (systemd) does not matter.
function findCli(explicit) {
  if (explicit && typeof explicit === "object") return explicit;
  const fromEnv = explicit || process.env.GEMINI_CLI_JS || "";
  const tryFile = (file) => {
    try {
      if (!file || !fs.existsSync(file)) return null;
      const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "..", "package.json"), "utf8"));
      return { command: process.execPath, args: [file], version: pkg.version || "" };
    } catch { return { command: process.execPath, args: [file], version: "" }; }
  };
  if (fromEnv) return tryFile(fromEnv);
  const roots = [];
  try { roots.push(path.dirname(require.resolve("@google/gemini-cli/package.json"))); } catch {}
  try {
    const nodeDir = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
    roots.push(path.join(nodeDir, "lib", "node_modules", "@google", "gemini-cli"));
  } catch {}
  roots.push("/usr/local/lib/node_modules/@google/gemini-cli", "/usr/lib/node_modules/@google/gemini-cli");
  for (const root of roots) {
    const found = tryFile(path.join(root, "bundle", "gemini.js"));
    if (found) return found;
  }
  return null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function maskEmail(email) {
  const m = /^([^@]{1,2})[^@]*(@.*)$/.exec(String(email || ""));
  return m ? m[1] + "\u2026" + m[2] : "";
}

// ------------------------------------------------------------------ login

class GeminiCliAuth {
  constructor(options = {}) {
    this.home = options.home;
    this.cli = options.cli === undefined ? findCli() : options.cli;
    this.pty = options.pty || null;
    this.onChange = typeof options.onChange === "function" ? options.onChange : () => {};
    this.loginTimeoutMs = options.loginTimeoutMs || 10 * 60 * 1000;
    this.pending = null;
  }

  dir() { return path.join(this.home, ".gemini"); }
  credsFile() { return path.join(this.dir(), "oauth_creds.json"); }
  installed() { return !!this.cli; }

  connected() {
    const creds = readJson(this.credsFile());
    return !!(creds && (creds.refresh_token || creds.access_token));
  }

  email() {
    const accounts = readJson(path.join(this.dir(), "google_accounts.json"));
    return accounts && typeof accounts.active === "string" ? accounts.active : "";
  }

  // The CLI must start in Google-login mode instead of asking which auth method to use.
  ensureSettings() {
    fs.mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
    const file = path.join(this.dir(), "settings.json");
    const settings = readJson(file) || {};
    settings.security = settings.security || {};
    settings.security.auth = Object.assign({}, settings.security.auth, { selectedType: AUTH_METHOD });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
  }

  env() {
    return Object.assign({}, process.env, { GEMINI_CLI_HOME: this.home, NO_BROWSER: "true" });
  }

  status() {
    const p = this.pending;
    return {
      installed: this.installed(),
      version: (this.cli && this.cli.version) || "",
      connected: this.connected(),
      emailMasked: maskEmail(this.email()),
      pending: p ? { url: p.url || "", startedAt: p.startedAt, error: p.error || "" } : null,
    };
  }

  async start() {
    if (!this.cli) throw new Error("Gemini CLI belum terpasang di server. Jalankan: npm install -g @google/gemini-cli");
    if (this.pending && !this.pending.closed) {
      if (this.pending.url) return this.status();
      await this.pending.ready;
      return this.status();
    }
    this.ensureSettings();
    // A stale credential would make the CLI skip the login prompt entirely.
    try { fs.unlinkSync(this.credsFile()); } catch {}
    const pty = this.pty || require("node-pty");
    const proc = pty.spawn(this.cli.command, this.cli.args.slice(), {
      name: "xterm-256color", cols: 2000, rows: 50, cwd: this.home, env: Object.assign(this.env(), { TERM: "xterm-256color" }),
    });
    const p = { proc, output: "", url: "", error: "", startedAt: Date.now(), closed: false };
    this.pending = p;
    p.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Gemini CLI tidak menampilkan tautan login dalam 60 detik.")), 60000);
      p.onOutput = () => {
        const text = stripAnsi(p.output).replace(/\r?\n/g, " ");
        const re = new RegExp(LOGIN_URL_RE.source, "g");
        let m, last = null;
        while ((m = re.exec(text))) last = m;
        if (last && last[0] !== p.url) { p.url = last[0]; clearTimeout(timer); resolve(); this.onChange(); }
      };
      p.onExit = () => { clearTimeout(timer); reject(new Error("Gemini CLI berhenti sebelum login dimulai.")); };
    });
    proc.onData((d) => { p.output = (p.output + d).slice(-200000); if (p.onOutput) p.onOutput(); });
    proc.onExit(() => { p.closed = true; if (p.onExit) p.onExit(); if (this.pending === p) { this.pending = null; this.onChange(); } });
    p.timer = setTimeout(() => this.cancel(), this.loginTimeoutMs);
    if (p.timer.unref) p.timer.unref();
    try { await p.ready; }
    catch (e) { this.cancel(); throw e; }
    return this.status();
  }

  async submit(code) {
    const p = this.pending;
    if (!p || p.closed || !p.url) throw new Error("Tidak ada login Gemini yang sedang berjalan. Klik Masuk dengan Google lagi.");
    code = String(code || "").trim();
    if (!/^[\x21-\x7e]{8,1024}$/.test(code)) throw new Error("Kode otorisasi tidak valid. Salin seluruh kode dari halaman Google.");
    const oldUrl = p.url, mark = p.output.length;
    p.error = "";
    p.proc.write(code + "\r");
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      if (this.connected()) {
        // google_accounts.json (shown as the signed-in account) is written right after the token.
        await new Promise((r) => setTimeout(r, 1500));
        this.cancel();
        this.onChange();
        return this.status();
      }
      const tail = stripAnsi(p.output.slice(mark));
      if (/Failed to authenticate/i.test(tail) || p.closed) {
        await new Promise((r) => setTimeout(r, 800));
        if (p.url !== oldUrl && !p.closed) {
          p.error = "Kode ditolak Google. Buka tautan login yang baru, lalu tempel kode barunya.";
          this.onChange();
          throw new Error(p.error);
        }
        this.cancel();
        throw new Error("Login Gemini gagal. Klik Masuk dengan Google untuk mencoba lagi.");
      }
    }
    throw new Error("Gemini CLI belum menyimpan login setelah 45 detik. Coba lagi.");
  }

  cancel() {
    const p = this.pending;
    if (!p) return this.status();
    this.pending = null;
    clearTimeout(p.timer);
    p.onExit = null;
    try { p.proc.kill(); } catch {}
    this.onChange();
    return this.status();
  }

  logout() {
    this.cancel();
    for (const f of ["oauth_creds.json", "google_accounts.json"]) {
      try { fs.unlinkSync(path.join(this.dir(), f)); } catch {}
    }
    this.onChange();
    return this.status();
  }
}

// ------------------------------------------------------------------ ACP connection

class AcpConnection {
  constructor(child, handlers) {
    this.child = child;
    this.handlers = handlers;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.stderr = "";
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this._onLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    const onClose = (why) => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error("Gemini CLI berhenti" + (why ? " (" + why + ")" : "") + ". " + this.lastError());
      this.pending.forEach((p) => p.reject(err));
      this.pending.clear();
      if (handlers.onClose) handlers.onClose(err);
    };
    child.on("exit", (code, signal) => onClose(signal || ("kode " + code)));
    child.on("error", (e) => onClose(e.code || "spawn"));
    child.stdin.on("error", () => {});
  }

  lastError() {
    const lines = stripAnsi(this.stderr).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length ? cap(lines.slice(-3).join(" | "), 400) : "";
  }

  _write(msg) {
    if (this.closed) throw new Error("Gemini CLI tidak berjalan");
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("Gemini CLI tidak menjawab " + method + " dalam " + Math.round(timeoutMs / 1000) + " detik"));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try { this._write({ jsonrpc: "2.0", id, method, params }); }
      catch (e) { this.pending.delete(id); clearTimeout(entry.timer); reject(e); }
    });
  }

  notify(method, params) {
    try { this._write({ jsonrpc: "2.0", method, params }); } catch {}
  }

  async _onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = new Error(String((msg.error && msg.error.message) || "Gemini CLI error"));
        e.code = msg.error.code;
        e.data = msg.error.data;
        p.reject(e);
      } else p.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    if (msg.id == null) {
      try { if (this.handlers.onNotification) this.handlers.onNotification(msg.method, msg.params || {}); } catch {}
      return;
    }
    let reply;
    try {
      const result = this.handlers.onRequest ? await this.handlers.onRequest(msg.method, msg.params || {}) : undefined;
      if (result === undefined) reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } };
      else reply = { jsonrpc: "2.0", id: msg.id, result };
    } catch (e) {
      reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: (e && e.message) || String(e) } };
    }
    try { this._write(reply); } catch {}
  }

  kill() {
    try { this.child.kill("SIGTERM"); } catch {}
  }
}

// ------------------------------------------------------------------ MCP endpoint

function mcpContent(r) {
  const items = r && Array.isArray(r.content) ? r.content : [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r || {}) }];
  return items.map((c) => {
    if (c && c.type === "image" && c.data) return { type: "image", data: String(c.data), mimeType: c.mimeType || "image/png" };
    if (c && c.type === "text") return { type: "text", text: String(c.text == null ? "" : c.text) };
    return { type: "text", text: JSON.stringify(c) };
  });
}

// Streamable-HTTP MCP (JSON responses only) on 127.0.0.1; every agent session gets its own
// bearer token, so one session can never call another session's tool set.
class McpEndpoint {
  constructor() {
    this.routes = new Map();
    this.server = null;
    this.url = "";
  }

  async start() {
    if (this.server) return this.url;
    this.server = http.createServer((req, res) => this._handle(req, res));
    this.server.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => { this.server.once("listening", resolve); this.server.once("error", reject); });
    this.server.unref();
    this.url = "http://127.0.0.1:" + this.server.address().port + "/mcp";
    return this.url;
  }

  register(handler) {
    const token = crypto.randomBytes(24).toString("hex");
    this.routes.set(token, handler);
    return token;
  }

  unregister(token) { this.routes.delete(token); }

  async _handle(req, res) {
    const auth = String(req.headers.authorization || "");
    const handler = auth.startsWith("Bearer ") ? this.routes.get(auth.slice(7)) : null;
    if (!handler) { res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 8e6) { res.writeHead(413).end(); return; } }
    let msg;
    try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
    const one = async (m) => {
      if (!m || m.id == null) return null;
      try { return { jsonrpc: "2.0", id: m.id, result: await handler(m.method, m.params || {}) }; }
      catch (e) { return { jsonrpc: "2.0", id: m.id, error: { code: e.code || -32603, message: (e && e.message) || String(e) } }; }
    };
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(one))).filter(Boolean) : await one(msg);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }

  close() {
    if (this.server) { try { this.server.close(); } catch {} }
    this.server = null;
    this.routes.clear();
  }
}

// ------------------------------------------------------------------ host (one CLI process)

class GeminiCliHost {
  constructor(options = {}) {
    this.auth = options.auth;
    this.cli = options.cli || (this.auth && this.auth.cli);
    this.home = options.home || (this.auth && this.auth.home);
    this.conn = null;
    this.starting = null;
    this.sessions = new Map();
    this.mcp = new McpEndpoint();
    this.idleTimer = null;
    this.models = null;
  }

  async connection() {
    if (this.conn && !this.conn.closed) return this.conn;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start() {
    if (!this.cli) throw new Error("Gemini CLI belum terpasang di server. Jalankan: npm install -g @google/gemini-cli");
    if (this.auth) {
      if (!this.auth.connected()) throw new Error("Belum masuk ke akun Google untuk Gemini. Buka setelan AI dan klik Masuk dengan Google.");
      this.auth.ensureSettings();
    }
    const child = spawn(this.cli.command, this.cli.args.concat(["--acp", "--skip-trust"]), {
      cwd: this.home, stdio: ["pipe", "pipe", "pipe"],
      env: Object.assign({}, process.env, { GEMINI_CLI_HOME: this.home, NO_BROWSER: "true" }),
    });
    const conn = new AcpConnection(child, {
      onNotification: (method, params) => {
        if (method !== "session/update") return;
        const s = this.sessions.get(params.sessionId);
        if (s) s._onUpdate(params.update || {});
      },
      onRequest: async (method, params) => {
        if (method === "session/request_permission") {
          const s = this.sessions.get(params.sessionId);
          return s ? s._onPermission(params) : { outcome: { outcome: "cancelled" } };
        }
        return undefined;
      },
      onClose: (err) => {
        if (this.conn === conn) this.conn = null;
        this.sessions.forEach((s) => s._onHostClosed(err));
      },
    });
    this.conn = conn;
    try {
      await conn.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "vrcloud-ide", version: "1" },
      }, 90000);
      await conn.request("authenticate", { methodId: AUTH_METHOD }, 90000);
    } catch (e) {
      conn.kill();
      if (this.conn === conn) this.conn = null;
      if (/auth|login|credential|consent/i.test(e.message)) {
        throw new Error("Login Google untuk Gemini tidak berlaku lagi. Masuk ulang dari setelan AI. (" + cap(e.message, 200) + ")");
      }
      throw e;
    }
    return conn;
  }

  attach(agent) {
    this.sessions.set(agent.sessionId, agent);
    clearTimeout(this.idleTimer);
  }

  detach(agent) {
    if (this.sessions.get(agent.sessionId) === agent) this.sessions.delete(agent.sessionId);
    if (this.sessions.size) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), HOST_IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  async listModels(cwd, refresh) {
    if (!refresh && this.models && Date.now() - this.models.at < MODELS_TTL_MS) return this.models.list;
    let list = FALLBACK_MODELS.map((m) => ({ ...m }));
    try {
      const conn = await this.connection();
      const res = await conn.request("session/new", { cwd: cwd || this.home, mcpServers: [] }, 120000);
      const avail = res && res.models && Array.isArray(res.models.availableModels) ? res.models.availableModels : [];
      const parsed = avail.map((m) => ({ id: String(m.modelId || m.value || m.id || ""), displayName: String(m.name || m.title || m.modelId || m.value || "") }))
        .filter((m) => m.id);
      if (parsed.length) list = parsed;
    } catch (e) {
      if (/login|masuk|belum terpasang/i.test(e.message)) throw e;
    }
    list = list.map((m) => ({ id: m.id, displayName: m.displayName || m.id, parameters: [], variants: [] }));
    this.models = { at: Date.now(), list };
    return list;
  }

  close() {
    clearTimeout(this.idleTimer);
    if (this.conn) this.conn.kill();
    this.conn = null;
    this.mcp.close();
    this.models = null;
  }
}

// ------------------------------------------------------------------ agent (one ACP session)

class Run {
  constructor(agent, payload) {
    this.agent = agent;
    this.queue = [];
    this.waiters = [];
    this.done = false;
    this.status = "finished";
    this.error = null;
    this.cancelled = false;
    this.promise = agent._exec(this, payload)
      .catch((e) => { if (!this.cancelled) { this.status = "error"; this.error = e; } })
      .finally(() => { this.done = true; this._wake(); });
  }
  push(ev) { this.queue.push(ev); this._wake(); }
  _wake() { const w = this.waiters; this.waiters = []; w.forEach((r) => r()); }
  supports(name) { return name === "cancel"; }
  async cancel() {
    if (this.done) return;
    this.cancelled = true;
    this.status = "cancelled";
    this.agent._cancel();
  }
  async *stream() {
    let i = 0;
    for (;;) {
      if (i < this.queue.length) { yield this.queue[i++]; continue; }
      if (this.done) return;
      await new Promise((r) => this.waiters.push(r));
    }
  }
  async wait() {
    await this.promise;
    if (this.error && !this.cancelled) throw this.error;
    return { status: this.status };
  }
}

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);

function diffText(oldText, newText) {
  const a = String(oldText || "").split(/\r?\n/), b = String(newText || "").split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const removed = oldText ? a.slice(start, endA) : [], added = b.slice(start, endB);
  return {
    diffString: cap(removed.map((l) => "- " + l).concat(added.map((l) => "+ " + l)).join("\n"), 8000),
    linesAdded: added.length, linesRemoved: removed.length,
  };
}

function contentText(content) {
  return (Array.isArray(content) ? content : []).map((c) => {
    if (!c) return "";
    if (c.type === "content" && c.content && c.content.type === "text") return c.content.text || "";
    if (c.type === "diff") return "";
    return "";
  }).filter(Boolean).join("\n");
}

class GeminiCliAgent {
  static async create(options) {
    const agent = new GeminiCliAgent(options);
    await agent._start();
    return agent;
  }

  constructor(options = {}) {
    if (!options.host) throw new Error("Gemini CLI host missing");
    this.host = options.host;
    this.workspace = path.resolve(options.workspace || process.cwd());
    this.modelId = String((options.model && options.model.id) || options.model || "auto");
    this.readOnly = !!options.readOnly;
    this.customTools = options.customTools && typeof options.customTools === "object" ? options.customTools : {};
    this.resumeId = options.agentId || "";
    this.prelude = options.prelude || "";
    this.beforeShell = typeof options.beforeShell === "function" ? options.beforeShell : null;
    this.sessionId = "";
    this.agentId = "";
    this.run = null;
    this.calls = new Map();
    this.mcpToken = "";
    this.closed = false;
    this.loading = false;
    this.toolSeq = 0;
  }

  async _start() {
    const conn = await this.host.connection();
    const mcpServers = [];
    const names = Object.keys(this.customTools).filter((n) => this.customTools[n] && typeof this.customTools[n].execute === "function");
    if (names.length) {
      const url = await this.host.mcp.start();
      this.mcpToken = this.host.mcp.register((method, params) => this._mcp(method, params));
      mcpServers.push({ type: "http", name: MCP_SERVER_NAME, url, headers: [{ name: "Authorization", value: "Bearer " + this.mcpToken }] });
    }
    let res = null;
    if (this.resumeId && /^[A-Za-z0-9_-]+$/.test(this.resumeId)) {
      this.sessionId = this.resumeId;
      this.loading = true;
      this.host.attach(this);
      try { res = await conn.request("session/load", { sessionId: this.resumeId, cwd: this.workspace, mcpServers }, 120000); }
      catch { res = null; this.host.detach(this); this.sessionId = ""; }
      this.loading = false;
    }
    if (!res) {
      res = await conn.request("session/new", { cwd: this.workspace, mcpServers }, 120000);
      this.sessionId = String(res.sessionId);
      this.host.attach(this);
    }
    this.agentId = this.sessionId;
    const current = res && res.models && res.models.currentModelId;
    if (this.modelId && this.modelId !== "default" && this.modelId !== current) {
      try { await conn.request("session/set_model", { sessionId: this.sessionId, modelId: this.modelId }, 30000); }
      catch (e) { throw new Error("Gemini CLI menolak model " + this.modelId + ": " + e.message); }
    }
    const modes = res && res.modes && Array.isArray(res.modes.availableModes) ? res.modes.availableModes.map((m) => m.id) : [];
    if (modes.includes("default") && res.modes.currentModeId !== "default") {
      try { await conn.request("session/set_mode", { sessionId: this.sessionId, modeId: "default" }, 30000); } catch {}
    }
  }

  send(payload) {
    if (this.closed) throw new Error("Agent sudah ditutup");
    if (this.run && !this.run.done) throw new Error("Gemini masih memproses pesan sebelumnya");
    return new Run(this, payload);
  }

  async _exec(run, payload) {
    this.run = run;
    if (this.host.sessions.get(this.sessionId) !== this || !this.host.conn || this.host.conn.closed) {
      // The CLI process restarted; it keeps sessions on disk, so reload this one.
      if (this.mcpToken) this.host.mcp.unregister(this.mcpToken);
      this.mcpToken = "";
      this.resumeId = this.sessionId;
      await this._start();
    }
    const conn = await this.host.connection();
    let text = payload && typeof payload === "object" ? String(payload.text == null ? "" : payload.text) : String(payload == null ? "" : payload);
    if (this.prelude) { text = this.prelude + "\n\n" + text; this.prelude = ""; }
    if (this.readOnly) text = "[VRCloud: read-only mode. Do not modify files or run commands that change state.]\n\n" + text;
    const prompt = [{ type: "text", text: text || "(see the attached image)" }];
    const images = payload && typeof payload === "object" && Array.isArray(payload.images) ? payload.images : [];
    images.forEach((im) => { if (im && im.data && im.mimeType) prompt.push({ type: "image", mimeType: String(im.mimeType).toLowerCase(), data: String(im.data) }); });
    let res;
    try { res = await conn.request("session/prompt", { sessionId: this.sessionId, prompt }); }
    catch (e) {
      if (run.cancelled) return;
      if (e.code === 429 || /rate limit|quota/i.test(e.message)) throw new Error("Kuota Gemini akun Google ini habis atau terkena rate limit. Tunggu sebentar lalu coba lagi.");
      throw e;
    }
    const u = (res && res.usage) || {};
    if (typeof u.inputTokens === "number" || typeof u.outputTokens === "number") {
      run.push({ type: "usage", usage: {
        inputTokens: u.inputTokens || 0, outputTokens: u.outputTokens || 0,
        totalTokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
        cacheReadTokens: u.cachedReadTokens || 0, cacheWriteTokens: 0,
      } });
    }
    const stop = res && res.stopReason;
    if (stop === "cancelled") { run.cancelled = true; run.status = "cancelled"; return; }
    if (stop === "max_tokens") run.push({ type: "assistant", text: "\n\n_(Gemini stopped: the context window is full; start a new chat or continue in a shorter message)_" });
    if (stop === "max_turn_requests") run.push({ type: "assistant", text: "\n\n_(Gemini stopped: turn limit or loop detected; send \u201ccontinue\u201d to keep going)_" });
    if (stop === "refusal") run.push({ type: "assistant", text: "\n\n_(Gemini declined to answer)_" });
    run.status = "finished";
  }

  _cancel() {
    if (this.host.conn && this.sessionId) this.host.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  _push(ev) { if (this.run && !this.run.done && !this.loading) this.run.push(ev); }

  _onUpdate(u) {
    if (this.loading) return;
    const kind = u.sessionUpdate;
    if (kind === "agent_message_chunk" && u.content && u.content.type === "text" && u.content.text) {
      this._push({ type: "assistant", text: u.content.text });
    } else if (kind === "agent_thought_chunk" && u.content && u.content.type === "text" && u.content.text) {
      this._push({ type: "thinking", text: u.content.text + "\n" });
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      this._toolUpdate(u, kind === "tool_call");
    } else if (kind === "plan" && Array.isArray(u.entries)) {
      const todos = u.entries.map((e, i) => ({ id: "gemini-" + (i + 1), content: String(e.content || ""), status: String(e.status || "pending") }));
      this._push({ type: "tool_call", call_id: "gemini-plan-" + (++this.toolSeq), name: "updateTodos", args: { todos, merge: false },
        status: "completed", result: { status: "success", value: { todos } } });
    }
  }

  _toolUpdate(u, isNew) {
    const id = String(u.toolCallId || "");
    if (!id) return;
    let c = this.calls.get(id);
    if (!c) { c = { id, kind: "other", title: "", locations: [], content: [], shown: false, hidden: false, rejected: false }; this.calls.set(id, c); }
    if (u.kind) c.kind = u.kind;
    if (u.title) c.title = String(u.title);
    if (Array.isArray(u.locations) && u.locations.length) c.locations = u.locations;
    if (Array.isArray(u.content) && u.content.length) c.content = u.content;
    const status = u.status || (isNew ? "pending" : "");
    if (c.hidden) return;
    // A pending call waits for its permission request, which says whether it is one of
    // VRCloud's own MCP tools (those emit richer cards from the MCP handler itself).
    if (status === "pending") return;
    if (status === "in_progress") { if (!c.shown) { c.shown = true; this._push(this._event(c, "running")); } return; }
    if (status === "completed" || status === "failed") {
      if (!c.shown) { c.shown = true; this._push(this._event(c, "running")); }
      this._push(this._event(c, status === "completed" && !c.rejected ? "completed" : "error"));
      this.calls.delete(id);
    }
  }

  _event(c, status) {
    const loc = c.locations[0] && c.locations[0].path ? String(c.locations[0].path) : "";
    const diff = c.content.find((x) => x && x.type === "diff");
    const text = contentText(c.content);
    let name = "tool", args = { title: c.title }, value = { content: [{ type: "text", text }] };
    switch (c.kind) {
      case "read": name = "read"; args = { path: loc || c.title }; break;
      case "edit": case "delete": case "move": {
        name = c.kind === "delete" ? "delete" : (diff && !diff.oldText ? "write" : "edit");
        args = { path: (diff && diff.path) || loc || c.title };
        if (diff) value = diffText(diff.oldText, diff.newText);
        break;
      }
      case "execute": name = "shell"; args = { command: c.title }; value = { stdout: text, stderr: "", exitCode: status === "error" ? 1 : 0 }; break;
      case "search": name = "grep"; args = { pattern: c.title }; break;
      case "fetch": name = "webFetch"; args = { url: c.title }; break;
      case "think": name = "think"; break;
      default: break;
    }
    const ev = { type: "tool_call", call_id: c.id, name, args, status };
    if (status !== "running") ev.result = status === "error" ? { status: "error", error: text || "failed", value } : { status: "success", value };
    return ev;
  }

  async _onPermission(params) {
    const tc = params.toolCall || {};
    const id = String(tc.toolCallId || "");
    this._toolUpdate({ ...tc, sessionUpdate: "tool_call", status: "pending" }, true);
    const c = this.calls.get(id) || { kind: tc.kind || "other", title: tc.title || "" };
    const mcp = tc._meta && tc._meta["gemini-cli"] && tc._meta["gemini-cli"].mcp;
    const options = Array.isArray(params.options) ? params.options : [];
    const pick = (kind) => options.find((o) => o.kind === kind);
    const allow = { outcome: { outcome: "selected", optionId: (pick("allow_once") || pick("allow_always") || options[0] || {}).optionId || "proceed_once" } };
    const reject = (why) => {
      c.rejected = true;
      if (why) c.content = [{ type: "content", content: { type: "text", text: why } }];
      const opt = pick("reject_once");
      return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
    };
    if (mcp && mcp.server_name === MCP_SERVER_NAME) {
      c.hidden = true;
      return allow;
    }
    if (this.readOnly && !READ_ONLY_KINDS.has(c.kind)) {
      if (!c.shown) { c.shown = true; this._push(this._event(c, "running")); }
      return reject("Blocked: read-only mode.");
    }
    if (!c.shown) { c.shown = true; this._push(this._event(c, "running")); }
    if (c.kind === "execute" && this.beforeShell) {
      let verdict;
      try { verdict = await this.beforeShell({ command: c.title, cwd: this.workspace }); }
      catch (e) { verdict = { permission: "deny", agent_message: "Safety guard failed: " + ((e && e.message) || String(e)) }; }
      if (verdict && verdict.permission === "deny") return reject("Denied: " + (verdict.agent_message || "Command denied by the user."));
    }
    return allow;
  }

  async _mcp(method, params) {
    if (method === "initialize") {
      return { protocolVersion: (params && params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" } };
    }
    if (method === "ping") return {};
    if (method === "tools/list") {
      const tools = Object.keys(this.customTools).filter((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(n) && typeof this.customTools[n].execute === "function").map((name) => {
        const t = this.customTools[name];
        const tool = { name, description: cap(t.description || name, 4000), inputSchema: t.inputSchema || t.input_schema || { type: "object", properties: {} } };
        if (t.annotations) tool.annotations = t.annotations;
        return tool;
      });
      return { tools };
    }
    if (method === "tools/call") {
      const name = String(params.name || "");
      const tool = this.customTools[name];
      if (!tool) { const e = new Error("Unknown tool: " + name); e.code = -32602; throw e; }
      const input = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      const callId = "gemini-mcp-" + crypto.randomBytes(6).toString("hex");
      const args = { toolName: name, args: input };
      this._push({ type: "tool_call", call_id: callId, name: "mcp", args, status: "running" });
      let r, isError = false;
      try { r = await tool.execute(input, { toolCallId: callId }); isError = !!(r && r.isError); }
      catch (e) { r = { content: [{ type: "text", text: "Error: " + ((e && e.message) || String(e)) }], isError: true }; isError = true; }
      const content = mcpContent(r);
      const value = { content, isError, structuredContent: r && r.structuredContent };
      this._push({ type: "tool_call", call_id: callId, name: "mcp", args, status: isError ? "error" : "completed",
        result: isError ? { status: "error", value } : { status: "success", value } });
      const out = { content, isError };
      if (r && r.structuredContent && typeof r.structuredContent === "object") out.structuredContent = r.structuredContent;
      return out;
    }
    if (method && method.startsWith("notifications/")) return {};
    const e = new Error("Method not found: " + method);
    e.code = -32601;
    throw e;
  }

  _onHostClosed() {
    this.host.sessions.delete(this.sessionId);
  }

  getHistory() { return []; }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.run && !this.run.done) this._cancel();
    if (this.mcpToken) this.host.mcp.unregister(this.mcpToken);
    this.host.detach(this);
  }
}

module.exports = { GeminiCliAuth, GeminiCliHost, GeminiCliAgent, AcpConnection, McpEndpoint, findCli, FALLBACK_MODELS };
