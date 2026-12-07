"use strict";

const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const GrokAgent = require("./grok-agent");

const DEFAULT_BASE = "https://api.openai.com/v1";
const DONE = Symbol("SSE [DONE]");
// Compatible gateways rarely publish their real limit, and some silently drop the whole
// prompt except the last message when it is exceeded. Budget conservatively by default.
const DEFAULT_CONTEXT_TOKENS = 65536;
const CHARS_PER_TOKEN = 3;
const MIN_HISTORY_CHARS = 24000;
const OUTPUT_RESERVE_TOKENS = 8192;
const COMPACTED_NOTE = "\n\u2026(older tool output compacted to fit the model's context window; re-run or re-read if needed)\u2026\n";
const OMITTED_NOTE = "[Earlier conversation was omitted to fit the model's context window.]";
const OMITTED_STEPS_NOTE = "[Earlier steps of this task were omitted to fit the model's context window; re-check state with tools before relying on them.]";

function size(m) { try { return JSON.stringify(m).length; } catch { return 0; } }

function addNote(message, note) {
  if (typeof message.content === "string") {
    if (!message.content.includes(note)) message.content = note + "\n\n" + message.content;
  } else if (Array.isArray(message.content)) {
    if (!message.content.some((p) => p?.type === "text" && p.text === note)) message.content.unshift({ type: "text", text: note });
  }
}

function normalizeBaseUrl(value) {
  if (value == null || value === "") return DEFAULT_BASE;
  const invalid = () => new Error("OpenAI base URL must be an HTTP(S) URL without credentials, query or fragment");
  if (typeof value !== "string") throw invalid();
  const raw = value.trim();
  if (!/^https?:\/\/[^/@]+(?:\/|$)/i.test(raw) || /[?#\\\s\x00-\x1f]/.test(raw)) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.username || url.password) throw invalid();
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + (path || "/v1");
}

function apiKey(value) {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value.trim()) || /[\r\n]/.test(value)) throw new Error("OpenAI API key is missing or invalid");
  return value.trim();
}

// Node fetch wraps DNS/TCP/TLS errors in TypeError("fetch failed"). Use only
// known codes, never raw exception messages: they may contain the URL or key.
const transportErrors = new Map();
function transportGroup(codes, hint, retry = false) {
  for (const code of codes.split(" ")) transportErrors.set(code, { code, hint, retry });
}
transportGroup("ENOTFOUND EAI_NONAME", "Hostname tidak ditemukan. Periksa host pada URL dasar dan DNS server VRCloud.");
transportGroup("EAI_AGAIN", "Resolusi DNS sementara gagal di server VRCloud.", true);
transportGroup("ECONNREFUSED", "Koneksi ditolak. Periksa port dan apakah gateway sedang berjalan.", true);
transportGroup("ENETUNREACH EHOSTUNREACH", "Tidak ada rute dari server VRCloud ke gateway. Periksa jaringan dan firewall.");
transportGroup("ETIMEDOUT UND_ERR_CONNECT_TIMEOUT", "Waktu koneksi ke gateway habis. Periksa jaringan server dan ketersediaan gateway.", true);
transportGroup("ECONNRESET EPIPE UND_ERR_SOCKET", "Gateway atau perantara memutus koneksi.", true);
transportGroup("UND_ERR_HEADERS_TIMEOUT", "Gateway tidak mengirim header respons tepat waktu.");
transportGroup("UND_ERR_BODY_TIMEOUT", "Gateway berhenti mengirim isi respons.");
transportGroup("ERR_TLS_CERT_ALTNAME_INVALID CERT_HAS_EXPIRED CERT_NOT_YET_VALID DEPTH_ZERO_SELF_SIGNED_CERT SELF_SIGNED_CERT_IN_CHAIN UNABLE_TO_VERIFY_LEAF_SIGNATURE UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "Sertifikat TLS gateway tidak lolos verifikasi. Periksa nama host, masa berlaku dan rantai sertifikat.");
transportGroup("ERR_SSL_WRONG_VERSION_NUMBER EPROTO", "Negosiasi TLS gagal. Periksa protokol HTTP/HTTPS dan port gateway.");

function transportCause(e, depth = 0) {
  if (!e || depth > 4) return null;
  return transportErrors.get(e.code) || transportCause(e.cause, depth + 1) ||
    (Array.isArray(e.errors) && e.errors.slice(0, 8).map(err => transportCause(err, depth + 1)).find(Boolean)) || null;
}

async function request(base, key, route, body, signal, { label = "OpenAI", auth, errorDetail } = {}) {
  const method = body ? "POST" : "GET";
  const headers = { ...(auth ? auth(key) : { authorization: "Bearer " + key }), accept: body ? "text/event-stream" : "application/json" };
  if (body) {
    headers["content-type"] = "application/json";
    // Same logical generation on a pre-header reconnect. Gateways supporting
    // idempotency can deduplicate it; do not generate a new key on retry.
    headers["idempotency-key"] = crypto.randomUUID();
  }
  const init = { method, headers, body: body && JSON.stringify(body), signal, redirect: "manual" };
  let res;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try { res = await fetch(base + route, init); break; }
    catch (e) {
      signal?.throwIfAborted();
      const cause = transportCause(e);
      if (attempt === 1 && cause?.retry) {
        await delay(350, undefined, { signal });
        continue;
      }
      const why = cause ? ` [${cause.code}]. ${cause.hint}` :
        ". Periksa URL dasar, protokol, port, dan akses jaringan dari server VRCloud.";
      throw new Error(`Koneksi ${label} gagal (${method} ${route.split("?")[0]}, ${attempt} percobaan)` + why);
    }
  }
  if (!res.ok) {
    if (errorDetail) {
      const detail = await errorDetail(res);
      throw detail instanceof Error ? detail : new Error(detail);
    }
    // Error bodies and Location/statusText can echo credentials or prompt data.
    if (res.body) await res.body.cancel().catch(() => {});
    const hint = {
      400: "Check the selected API mode, model ID and optional parameters.",
      401: "Check the API key for this endpoint.",
      403: "Check whether this key can access the requested model or endpoint.",
      404: "Check the base URL, API mode and model ID.",
      429: "Check the provider's rate limit or quota.",
    }[res.status];
    throw new Error("OpenAI API request failed (HTTP " + res.status + ")" + (hint ? ". " + hint : ""));
  }
  return res;
}

// SSE records may span TCP chunks, UTF-8 characters and multiple data lines.
// EOF is not a completion signal: callers must see a protocol terminator.
async function* events(res, signal) {
  if (!res.body) throw new Error("OpenAI returned an empty stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const abort = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  let buffer = "", data = [], type = "";
  function record(allowPartial = false) {
    const raw = data.join("\n");
    if (raw.trim() === "[DONE]") { data = []; return DONE; }
    let event;
    try { event = JSON.parse(raw); } catch {
      if (allowPartial) return null;
      throw new Error("Invalid JSON in OpenAI stream");
    }
    data = [];
    if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid OpenAI stream event");
    if (type && !event.type) event.type = type;
    return event;
  }
  function line(s) {
    if (s === "") {
      const event = data.length ? record() : null;
      type = "";
      return event;
    }
    if (s.startsWith("data:")) {
      data.push(s.slice(5).replace(/^ /, ""));
      // Some gateways omit the blank separator. A complete JSON object (or [DONE])
      // is unambiguous; incomplete multi-line SSE data still waits for the next line.
      if (/[}\]]\s*$/.test(s)) return record(true);
    }
    if (s.startsWith("event:")) type = s.slice(6).trim();
    return null;
  }
  try {
    while (!signal.aborted) {
      let chunk;
      try { chunk = await reader.read(); } catch (e) {
        signal.throwIfAborted();
        const cause = transportCause(e);
        throw new Error("OpenAI stream interrupted" + (cause ? ` [${cause.code}]. ${cause.hint}` : "") +
          " Stream tidak diulang otomatis.");
      }
      buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      const ends = /\r\n|[\r\n]/g;
      let start = 0, match;
      while ((match = ends.exec(buffer))) {
        if (!chunk.done && match[0] === "\r" && ends.lastIndex === buffer.length) break;
        const event = line(buffer.slice(start, match.index));
        start = ends.lastIndex;
        if (event) yield event;
      }
      buffer = buffer.slice(start);
      if (chunk.done) {
        if (buffer) { const event = line(buffer); if (event) yield event; }
        if (data.length) yield record();
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function emitUsage(run, usage = {}) {
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
  const details = usage.input_tokens_details || usage.prompt_tokens_details || {};
  run.push({ type: "usage", usage: {
    inputTokens, outputTokens, totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
    cacheReadTokens: details.cached_tokens ?? usage.cached_tokens ?? 0, cacheWriteTokens: 0,
  } });
}

const invalidCall = () => new Error("OpenAI returned an incomplete or invalid function call");

function validateCalls(calls) {
  const ids = new Set();
  return calls.map(({ id, name, args }) => {
    if (typeof id !== "string" || !id || ids.has(id) || typeof name !== "string" || !name || typeof args !== "string") throw invalidCall();
    ids.add(id);
    // A tool with no parameters is commonly reported with empty or whitespace
    // arguments; treat that as an empty argument object rather than rejecting it.
    let input;
    try { input = JSON.parse(args.trim() || "{}"); } catch { throw invalidCall(); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidCall();
    return { id, name, input };
  });
}

function setId(call, prop, value) {
  if (value == null || value === "") return;
  if (typeof value !== "string" || (call[prop] && call[prop] !== value)) throw invalidCall();
  call[prop] = value;
}

async function chatReply(stream, run) {
  let text = "", thinking = "", finish = null, usage, sawChoice = false;
  const calls = new Map();
  for await (const e of stream) {
    if (e === DONE) {
      if (!sawChoice) throw new Error("OpenAI chat stream contained no choices");
      if (finish === "content_filter") throw new Error("OpenAI response blocked by content filter");
      if (finish === "length") {
        emitUsage(run, usage);
        return { text, thinking, toolCalls: [], stopReason: "max_tokens", usage };
      }
      // Some gateways close a tool-calling turn with "stop" (or no reason) instead of "tool_calls".
      if (calls.size ? (finish && !["tool_calls", "function_call", "stop"].includes(finish)) : (finish && finish !== "stop")) throw invalidCall();
      const toolCalls = validateCalls([...calls].sort(([a], [b]) => a - b).map(([, c]) => c));
      emitUsage(run, usage);
      return { text, thinking, toolCalls, stopReason: calls.size ? "tool_use" : "end_turn", usage };
    }
    if (e.error || e.type === "error") throw new Error("OpenAI reported a chat stream error");
    if (e.usage) usage = e.usage;
    const ch = e.choices?.find((c) => c && (c.index ?? 0) === 0);
    if (!ch) continue;
    sawChoice = true;
    if (finish) throw new Error("Unexpected data after OpenAI chat finish reason");
    const delta = ch.delta || {};
    const content = delta.content || delta.refusal;
    if (typeof content === "string" && content) { text += content; run.push({ type: "assistant", text: content }); }
    const reason = delta.reasoning_content || delta.reasoning?.content || delta.reasoning;
    if (typeof reason === "string" && reason) { thinking += reason; run.push({ type: "thinking", text: reason }); }
    for (const [pos, fragment] of (delta.tool_calls || []).entries()) {
      if (fragment.index == null && calls.size > 1) throw invalidCall();
      const index = fragment.index ?? pos;
      if (!Number.isSafeInteger(index) || index < 0 || (fragment.type && fragment.type !== "function")) throw invalidCall();
      const call = calls.get(index) || { name: "", args: "" };
      setId(call, "id", fragment.id);
      const fn = fragment.function || {};
      if ((fn.name != null && typeof fn.name !== "string") || (fn.arguments != null && typeof fn.arguments !== "string")) throw invalidCall();
      if (typeof fn.name === "string") call.name += fn.name;
      if (typeof fn.arguments === "string") call.args += fn.arguments;
      calls.set(index, call);
    }
    finish = ch.finish_reason;
  }
  throw new Error("OpenAI chat stream ended before [DONE]");
}

function responseContent(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (part.type === "text") return { type: "input_text", text: part.text };
    if (part.type === "image_url") {
      const image = part.image_url;
      return { type: "input_image", image_url: typeof image === "string" ? image : image.url, detail: image.detail || "auto" };
    }
    if (part.type === "refusal") return { type: "input_text", text: part.refusal };
    return part;
  });
}

// Persist a provider-neutral chat transcript, including the native reasoning
// items needed by stateless Responses reasoning models on subsequent tool turns.
function responseInput(messages) {
  const input = [];
  for (const m of messages) {
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: responseContent(m.content) });
      continue;
    }
    if (m.role === "assistant" && m.responseOutput?.length) {
      input.push(...m.responseOutput);
      continue;
    }
    if (m.content || !m.tool_calls?.length) input.push({ role: m.role, content: responseContent(m.content) });
    for (const call of m.tool_calls || []) input.push({
      type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments,
    });
  }
  return input;
}

// Deltas, item.done and response.completed may describe the very same output.
// Reconcile snapshots with the deltas already displayed instead of emitting twice.
async function responsesReply(stream, run) {
  let text = "", thinking = "", usage, sawResponse = false;
  const slots = new Map(), itemIds = new Map(), parts = new Map(), reasoningSource = new Map();
  function slot(index) {
    if (!slots.has(index)) slots.set(index, { args: "" });
    return slots.get(index);
  }
  function part(index, partIndex, kind, value, snapshot) {
    if (typeof value !== "string" || !value) return;
    if (kind === "thinking") {
      // Some gateways stream the same reasoning as both summary and full text; show one.
      const source = String(partIndex).startsWith("summary") ? "summary" : "content";
      if (!reasoningSource.has(index)) reasoningSource.set(index, source);
      else if (reasoningSource.get(index) !== source) return;
    }
    const key = `${index}:${partIndex}:${kind}`;
    const old = parts.get(key) || "";
    if (snapshot && !value.startsWith(old)) throw new Error("Inconsistent OpenAI response content");
    const bit = snapshot ? value.slice(old.length) : value;
    parts.set(key, old + bit);
    if (!bit) return;
    if (kind === "assistant") text += bit; else thinking += bit;
    run.push({ type: kind, text: bit });
  }
  function argsSnapshot(call, args) {
    if (args === undefined) return;
    if (typeof args !== "string" || !args.startsWith(call.args)) throw invalidCall();
    call.args = args;
  }
  function item(index, it, done) {
    if (!it || typeof it !== "object") throw new Error("Invalid OpenAI response item");
    const s = slot(index);
    setId(s, "type", it.type);
    setId(s, "itemId", it.id);
    if (it.id) {
      if (itemIds.has(it.id) && itemIds.get(it.id) !== index) throw invalidCall();
      itemIds.set(it.id, index);
    }
    if (it.type === "function_call") {
      setId(s, "id", it.call_id);
      // Some gateways reference a function call's events by call_id instead of item id.
      if (it.call_id) {
        if (itemIds.has(it.call_id) && itemIds.get(it.call_id) !== index) throw invalidCall();
        itemIds.set(it.call_id, index);
      }
      setId(s, "name", it.name);
      argsSnapshot(s, it.arguments);
      if (done) {
        if (it.status && it.status !== "completed") throw invalidCall();
        s.done = true;
      }
    } else if (it.type === "message") {
      (it.content || []).forEach((p, i) => part(index, i, "assistant", p.text ?? p.refusal, true));
    } else if (it.type === "reasoning") {
      (it.summary || []).forEach((p, i) => part(index, "summary" + i, "thinking", p.text, true));
      (it.content || []).forEach((p, i) => part(index, i, "thinking", p.text, true));
    }
    if (done) s.item = it;
  }
  function result(truncated, completed = false) {
    const ordered = [...slots].sort(([a], [b]) => a - b).map(([, s]) => s);
    const candidates = ordered.filter((s) => s.type === "function_call");
    if (!truncated && candidates.some((s) => !s.done && !(completed && s.argsDone))) throw invalidCall();
    const toolCalls = truncated ? [] : validateCalls(candidates);
    // Reasoning models require their original output items, in order, alongside
    // function_call_output. Other models can use the compact chat transcript.
    let responseOutput;
    if (!truncated && ordered.some((s) => s.item?.type === "reasoning")) {
      responseOutput = ordered.map((s) => s.item).filter((it) => it &&
        (it.type === "reasoning" || it.type === "function_call" || (it.type === "message" && it.role === "assistant")));
      if (responseOutput.filter((it) => it.type === "function_call").length !== toolCalls.length) {
        throw new Error("Incomplete OpenAI reasoning model output");
      }
    }
    emitUsage(run, usage);
    return { text, thinking, responseOutput, toolCalls, usage,
      stopReason: truncated ? "max_tokens" : (toolCalls.length ? "tool_use" : "end_turn") };
  }
  for await (const e of stream) {
    if (e === DONE) {
      if (!sawResponse) throw new Error("OpenAI Responses stream contained no response events");
      return result(false);
    }
    const t = e.type;
    if (e.error || e.response?.error || ["error", "response.error", "response.failed", "response.cancelled"].includes(t)) throw new Error("OpenAI Responses stream failed");
    if (typeof t === "string" && t.startsWith("response.")) sawResponse = true;
    if (e.response?.usage || e.usage) usage = e.response?.usage || e.usage;
    if (t === "response.incomplete" || t === "response.completed") {
      if (t === "response.incomplete" || e.response?.status === "incomplete") {
        if (e.response?.incomplete_details?.reason === "max_output_tokens") {
          e.response.output?.forEach((it, i) => { if (it.type === "message") item(i, it, true); });
          return result(true);
        }
        throw new Error("OpenAI response was incomplete");
      }
      if (e.response?.status && e.response.status !== "completed") throw new Error("OpenAI response did not complete");
      const output = e.response?.output;
      if (Array.isArray(output)) {
        output.forEach((it, i) => item(i, it, true));
        // A final response must not silently omit a previously streamed call.
        for (const [i, s] of slots) if (s.type === "function_call" && output[i]?.type !== s.type) throw invalidCall();
      }
      return result(false, true);
    }
    const id = e.item_id || e.item?.id;
    const i = e.output_index ?? itemIds.get(id) ?? 0;
    if (!Number.isSafeInteger(i) || i < 0 || (itemIds.has(id) && itemIds.get(id) !== i)) throw invalidCall();
    if (t === "response.output_item.added" || t === "response.output_item.done") {
      item(i, e.item, t.endsWith(".done"));
    } else if (t === "response.function_call_arguments.delta" || t === "response.function_call_arguments.done") {
      const s = slot(i);
      setId(s, "type", "function_call");
      setId(s, "id", e.call_id);
      if (id !== s.id) setId(s, "itemId", id);
      setId(s, "name", e.name);
      if (t.endsWith(".done")) { argsSnapshot(s, e.arguments); s.argsDone = true; }
      else {
        if (s.done || s.argsDone || typeof e.delta !== "string") throw invalidCall();
        s.args += e.delta;
      }
    } else if (/^response\.(output_text|refusal|reasoning_text|reasoning_summary_text)\.(delta|done)$/.test(t)) {
      const summary = t.includes("summary");
      const pos = summary ? "summary" + (e.summary_index ?? 0) : (e.content_index ?? 0);
      part(i, pos, t.includes("reasoning") ? "thinking" : "assistant", e.delta ?? e.text ?? e.refusal, t.endsWith(".done"));
    } else if (t === "response.content_part.done" || t === "response.reasoning_summary_part.done") {
      const summary = t.includes("summary");
      const kind = summary || e.part?.type === "reasoning_text" ? "thinking" : "assistant";
      part(i, summary ? "summary" + (e.summary_index ?? 0) : (e.content_index ?? 0), kind, e.part?.text ?? e.part?.refusal, true);
    }
  }
  throw new Error("OpenAI Responses stream ended before completion");
}

class OpenAIAgent extends GrokAgent {
  static normalizeBaseUrl = normalizeBaseUrl;

  static async listModels({ apiKey: key, baseUrl } = {}) {
    const res = await request(normalizeBaseUrl(baseUrl), apiKey(key), "/models");
    let catalog;
    try { catalog = await res.json(); } catch { throw new Error("Invalid OpenAI model catalog"); }
    if (!Array.isArray(catalog?.data)) throw new Error("Invalid OpenAI model catalog");
    return catalog.data.filter((m) => typeof m?.id === "string" && m.id).map((m) => ({
      id: m.id, displayName: m.display_name || m.id, parameters: [], variants: [],
    }));
  }

  static async create(options = {}) {
    const agent = new OpenAIAgent(options);
    await agent._resolveModel();
    return agent;
  }

  constructor(options) {
    super({ ...options, agentId: options.agentId || ("openai-" + crypto.randomBytes(6).toString("hex")) });
    this.apiKey = apiKey(options.apiKey);
    this.apiBase = normalizeBaseUrl(options.baseUrl);
    this.apiMode = options.apiMode ?? "chat";
    if (!["chat", "responses"].includes(this.apiMode)) throw new Error("OpenAI API mode must be chat or responses");
  }

  async _resolveModel() {
    if (this.modelId !== "auto") return;
    const models = await OpenAIAgent.listModels({ apiKey: this.apiKey, baseUrl: this.apiBase });
    if (!models.length) throw new Error("No models listed by the configured OpenAI API");
    this.modelId = (models.find((m) => m.id === "auto") || models[0]).id;
  }

  static sanitizeHistory(messages) {
    const out = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || !["developer", "system", "user", "assistant"].includes(m.role)) continue;
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        // Preserve only entire call/result groups. Cancellation and history
        // truncation can otherwise leave orphan outputs or unanswered calls.
        const calls = m.tool_calls;
        const pending = new Set(calls.map((c) => c?.id));
        const results = [];
        while (messages[i + 1]?.role === "tool") {
          const output = messages[++i];
          if (pending.delete(output.tool_call_id)) results.push({ ...output });
        }
        if (pending.size || results.length !== calls.length || calls.some((c) => !c?.id || !c.function?.name || typeof c.function.arguments !== "string")) {
          if (m.content) out.push({ role: "assistant", content: m.content });
        } else out.push({ ...m }, ...results);
      } else if (m.content != null) out.push({ ...m });
    }
    return out;
  }

  getHistory() {
    const split = Math.max(0, this.messages.length - 60);
    const instructions = this.messages.slice(0, split).filter((m) => m.role === "developer" || m.role === "system");
    return OpenAIAgent.sanitizeHistory(instructions.concat(this.messages.slice(split))).map((m) => {
      // The IDE already persists attachments separately. Avoid serializing their base64
      // data into every ai-sessions.json save, while keeping images intact in a live turn.
      if (m.role === "user" && Array.isArray(m.content)) {
        return { ...m, content: m.content.map((p) => p?.type === "image_url" && /^data:/i.test(p.image_url?.url || p.image_url)
          ? { type: "text", text: "[attached image]" } : p) };
      }
      if (m.role === "tool" && typeof m.content === "string" && m.content.length > 6000) {
        return { ...m, content: m.content.slice(0, 6000) + "…" };
      }
      return m;
    });
  }

  assistantMessage(reply) {
    const message = super.assistantMessage(reply);
    if (this.apiMode === "chat" && reply.thinking) message.reasoning_content = reply.thinking;
    if (reply.responseOutput?.length) message.responseOutput = reply.responseOutput;
    return message;
  }

  static contextWindow(params) {
    const n = Number(params?.context_window);
    return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_CONTEXT_TOKENS;
  }

  contextTokens() {
    return Math.min(OpenAIAgent.contextWindow(this.params), this.contextCap || Infinity);
  }

  // Keep the request inside the context window: slim older turns first, then drop whole
  // old turns, then the oldest call groups of the current turn (never a call without its result).
  fitContext(fixedChars) {
    const msgs = this.messages;
    const reserve = Math.min(this.params?.max_tokens || OUTPUT_RESERVE_TOKENS, Math.floor(this.contextTokens() / 4));
    const limit = Math.max(MIN_HISTORY_CHARS, (this.contextTokens() - reserve) * CHARS_PER_TOKEN - fixedChars);
    let total = msgs.reduce((n, m) => n + size(m), 0);
    if (total <= limit) return false;
    const lastUser = () => msgs.findLastIndex((m) => m.role === "user");
    const current = lastUser();
    for (let i = 0; i < msgs.length - 6 && total > limit; i++) {
      const m = msgs[i], before = size(m);
      // Reasoning replay is required only inside the turn that produced it.
      if (m.role === "assistant" && i < current) { delete m.reasoning_content; delete m.responseOutput; }
      if (m.role === "tool" && typeof m.content === "string" && m.content.length > 600) {
        m.content = m.content.slice(0, 400) + COMPACTED_NOTE + m.content.slice(-150);
      }
      total += size(m) - before;
    }
    const head = msgs.findIndex((m) => m.role !== "system" && m.role !== "developer");
    let dropped = false;
    while (total > limit && head >= 0) {
      const end = lastUser();
      let next = -1;
      for (let j = head + 1; j <= end; j++) if (msgs[j].role === "user") { next = j; break; }
      if (next < 0) break;
      total -= msgs.splice(head, next - head).reduce((n, m) => n + size(m), 0);
      dropped = true;
    }
    if (dropped) { total -= size(msgs[head]); addNote(msgs[head], OMITTED_NOTE); total += size(msgs[head]); }
    const user = lastUser();
    let droppedSteps = false;
    for (;;) {
      if (total <= limit || user < 0) break;
      const starts = [];
      for (let j = user + 1; j < msgs.length; j++) if (msgs[j].role === "assistant") starts.push(j);
      if (starts.length <= 2) break;
      total -= msgs.splice(starts[0], starts[1] - starts[0]).reduce((n, m) => n + size(m), 0);
      droppedSteps = true;
    }
    if (droppedSteps) addNote(msgs[user], OMITTED_STEPS_NOTE);
    return true;
  }

  async _callModel(run, tools) {
    for (let attempt = 0; ; attempt++) {
      this.fitContext(size(tools) + this.systemPrompt().length);
      const sent = size(this.messages) + size(tools);
      const reply = await this._request(run, tools);
      // A gateway that silently truncates reports far fewer input tokens than it was sent;
      // its reply was produced without the conversation, so never act on its tool calls.
      const input = reply.usage?.input_tokens ?? reply.usage?.prompt_tokens ?? 0;
      const estimate = Math.floor(sent / 4);
      if (attempt === 0 && !run.cancelled && input > 0 && estimate > 8000 && input < estimate * 0.3) {
        this.contextCap = Math.max(4096, Math.floor(Math.min(this.contextTokens(), estimate) * 0.7));
        run.push({ type: "assistant", text: "\n\n_(the endpoint dropped the conversation because it exceeded its context limit; retrying with history compacted to about " +
          this.contextCap + " tokens. Set the context window in the OpenAI settings to avoid this.)_\n\n" });
        continue;
      }
      return reply;
    }
  }

  async _request(run, tools) {
    const messages = this.requestMessages();
    const p = this.params;
    const body = { model: this.modelId, stream: true };
    if (p.temperature != null) body.temperature = p.temperature;
    if (p.thinking_mode != null) body.thinking_mode = p.thinking_mode;
    const responses = this.apiMode === "responses";
    if (responses) {
      body.input = responseInput(messages);
      body.store = false;
      body.include = ["reasoning.encrypted_content"];
      if (tools.length) body.tools = tools.map((t) => ({ type: "function", ...t.function, strict: false }));
      if (p.max_tokens != null) body.max_output_tokens = p.max_tokens;
      if (p.reasoning_effort != null) body.reasoning = { effort: p.reasoning_effort };
    } else {
      body.messages = messages.map(({ responseOutput, ...m }) => m);
      body.stream_options = { include_usage: true };
      if (tools.length) body.tools = tools;
      if (p.max_tokens != null) body.max_tokens = p.max_tokens;
      if (p.reasoning_effort != null) body.reasoning_effort = p.reasoning_effort;
    }
    const res = await request(this.apiBase, this.apiKey, responses ? "/responses" : "/chat/completions", body, run.ac.signal);
    const stream = events(res, run.ac.signal);
    return responses ? responsesReply(stream, run) : chatReply(stream, run);
  }
}

OpenAIAgent.transport = { request, events, emitUsage, invalidCall, DONE };

module.exports = OpenAIAgent;
