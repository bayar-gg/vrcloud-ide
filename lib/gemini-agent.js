"use strict";

const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const GrokAgent = require("./grok-agent");
const OpenAIAgent = require("./openai-agent");

const { request, events, emitUsage, invalidCall, DONE } = OpenAIAgent.transport;

// Native Gemini API (not the OpenAI-compatible shim): Gemini 3 rejects tool turns whose
// function calls come back without the thought signature it issued, and only the native
// protocol carries those signatures reliably.
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_CONTEXT_TOKENS = 200000;
const LARGE_CONTEXT_TOKENS = 1048576;
// Documented placeholder for function calls that have no recorded signature (for example
// history written before signatures were stored). Without it Gemini 3 returns HTTP 400.
const SKIP_SIGNATURE = "skip_thought_signature_validator";
const BUDGETS = { low: 1024, medium: 8192, high: 24576 };
const BLOCKED = {
  SAFETY: "diblokir filter keamanan Gemini",
  RECITATION: "dihentikan karena kemiripan dengan konten berhak cipta",
  BLOCKLIST: "diblokir daftar istilah terlarang",
  PROHIBITED_CONTENT: "diblokir karena konten terlarang",
  SPII: "diblokir karena memuat data pribadi sensitif",
  MALFORMED_FUNCTION_CALL: "model membuat pemanggilan tool yang tidak valid",
  UNEXPECTED_TOOL_CALL: "model memanggil tool yang tidak tersedia",
};
const SCHEMA_KEYS = new Set(["type", "title", "description", "enum", "items", "minItems", "maxItems", "minimum", "maximum",
  "anyOf", "properties", "additionalProperties", "required", "minLength", "maxLength", "pattern", "$ref", "$defs"]);

function apiKey(value) {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value.trim())) throw new Error("API key Gemini belum diisi atau tidak valid");
  return value.trim();
}

const auth = (key) => ({ "x-goog-api-key": key });

function errorDetail(key) {
  return async (res) => {
    let status = "", message = "";
    try {
      const j = JSON.parse((await res.text()).slice(0, 20000));
      status = typeof j?.error?.status === "string" ? j.error.status : "";
      message = typeof j?.error?.message === "string" ? j.error.message : "";
    } catch {}
    // Google's messages explain schema and quota problems; never let them echo the key.
    message = message.split(key).join("\u2022\u2022\u2022").replace(/\s+/g, " ").slice(0, 400).replace(/[.\s]+$/, "");
    const hint = /api[_ ]?key/i.test(status + " " + message) ? "Periksa API key Gemini di aistudio.google.com/apikey." : {
      400: "Periksa model dan parameter.",
      401: "Periksa API key Gemini.",
      403: "API key tidak punya akses ke model ini, atau Generative Language API belum aktif di project-nya.",
      404: "Model tidak ditemukan. Pilih ulang model Gemini.",
      429: "Kuota atau rate limit Gemini habis. Tunggu sebentar atau periksa paket di Google AI Studio.",
      503: "Model Gemini sedang sibuk. Coba lagi sebentar lagi.",
    }[res.status] || "";
    const error = new Error("Gemini API gagal (HTTP " + res.status + (status ? " " + status : "") + ")" +
      (message ? ": " + message : "") + (hint ? ". " + hint : ""));
    error.status = res.status;
    return error;
  };
}

function modelPath(id) {
  return "/models/" + encodeURIComponent(String(id).replace(/^models\//, ""));
}

function isGemini3(id) { return /gemini-([3-9]|\d{2,})/i.test(String(id)); }
function thinks(id) { return /gemini-(2\.5|[3-9]|\d{2,})|gemini-(flash|pro)(-lite)?-latest/i.test(String(id)); }

function thinkingValues(id) {
  const values = [{ value: "default", displayName: "Default" }];
  if (isGemini3(id)) return values.concat([{ value: "low", displayName: "Low" }, { value: "high", displayName: "High" }]);
  if (!/pro/i.test(String(id))) values.push({ value: "off", displayName: "Off" });
  return values.concat([{ value: "low", displayName: "Low" }, { value: "medium", displayName: "Medium" }, { value: "high", displayName: "High" }]);
}

// Tool schemas are written for JSON Schema draft-07; Gemini accepts a subset of it.
function cleanSchema(schema) {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "const") out.enum = [value];
    else if (key === "oneOf") out.anyOf = cleanSchema(value);
    else if (key === "type" && Array.isArray(value)) out.type = value.find((t) => t !== "null") || "string";
    else if (key === "format" && value === "date-time") out.format = value;
    else if (key === "enum" && Array.isArray(value)) out.enum = value.filter((v) => typeof v === "string" || typeof v === "number");
    else if (key === "properties" || key === "$defs") {
      out[key] = {};
      for (const [name, sub] of Object.entries(value || {})) out[key][name] = cleanSchema(sub);
    } else if (key === "additionalProperties") out[key] = typeof value === "boolean" ? value : cleanSchema(value);
    else if (SCHEMA_KEYS.has(key)) out[key] = (key === "items" || key === "anyOf") ? cleanSchema(value) : value;
  }
  if (Array.isArray(out.enum) && !out.enum.length) delete out.enum;
  return out;
}

function declarations(tools) {
  return tools.map((t) => {
    const fn = t.function || t;
    const decl = { name: fn.name, description: fn.description || fn.name };
    const params = cleanSchema(fn.parameters || {});
    if (params && params.properties && Object.keys(params.properties).length) decl.parametersJsonSchema = params;
    return decl;
  });
}

function signatureOf(call) {
  const sig = call?.extra_content?.google?.thought_signature;
  return typeof sig === "string" && sig ? sig : "";
}

function userParts(content) {
  if (typeof content === "string") return [{ text: content || "(empty)" }];
  const parts = [];
  for (const p of Array.isArray(content) ? content : []) {
    if (p?.type === "text" && typeof p.text === "string") parts.push({ text: p.text });
    else if (p?.type === "image_url") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      const m = /^data:([^;,]+);base64,(.+)$/i.exec(url || "");
      parts.push(m ? { inlineData: { mimeType: m[1].toLowerCase(), data: m[2] } } : { text: "[image: " + String(url || "").slice(0, 300) + "]" });
    }
  }
  return parts.length ? parts : [{ text: "(empty)" }];
}

// Convert the provider-neutral (OpenAI chat) transcript into Gemini contents.
function toContents(messages, modelId) {
  const system = [], contents = [], names = new Map();
  const add = (role, parts) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts); else contents.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") {
      const text = typeof m.content === "string" ? m.content : userParts(m.content).map((p) => p.text || "").join("\n");
      if (text) system.push(text);
    } else if (m.role === "user") {
      add("user", userParts(m.content));
    } else if (m.role === "assistant") {
      const parts = [];
      const text = typeof m.content === "string" ? m.content : "";
      if (text) parts.push(m.thought_signature ? { text, thoughtSignature: m.thought_signature } : { text });
      (m.tool_calls || []).forEach((c, i) => {
        let args = {};
        try { args = JSON.parse(c.function?.arguments || "{}") || {}; } catch {}
        const call = { name: c.function?.name, args };
        if (c.extra_content?.google?.id) call.id = c.extra_content.google.id;
        names.set(c.id, { name: call.name, id: call.id });
        const part = { functionCall: call };
        const sig = signatureOf(c) || (i === 0 && isGemini3(modelId) ? SKIP_SIGNATURE : "");
        if (sig) part.thoughtSignature = sig;
        parts.push(part);
      });
      add("model", parts);
    } else if (m.role === "tool") {
      const call = names.get(m.tool_call_id);
      if (!call) continue;
      const result = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      const response = { name: call.name, response: { result } };
      if (call.id) response.id = call.id;
      add("user", [{ functionResponse: response }]);
    }
  }
  return { system: system.join("\n\n"), contents };
}

async function geminiReply(stream, run) {
  let text = "", thinking = "", textSignature = "", finish = "", usage;
  const toolCalls = [];
  for await (const e of stream) {
    if (e === DONE) break;
    if (e.error) throw new Error("Gemini melaporkan error pada stream" + (e.error.status ? " (" + e.error.status + ")" : ""));
    if (e.usageMetadata) usage = e.usageMetadata;
    const block = e.promptFeedback?.blockReason;
    if (block) throw new Error("Prompt ditolak Gemini (" + block + ")");
    const cand = e.candidates?.[0];
    if (!cand) continue;
    for (const p of cand.content?.parts || []) {
      if (p.functionCall) {
        const fc = p.functionCall;
        if (typeof fc.name !== "string" || !fc.name || (fc.args != null && (typeof fc.args !== "object" || Array.isArray(fc.args)))) throw invalidCall();
        toolCalls.push({
          id: "gcall_" + crypto.randomBytes(6).toString("hex"), name: fc.name, input: fc.args || {},
          geminiId: typeof fc.id === "string" && fc.id ? fc.id : "",
          thoughtSignature: typeof p.thoughtSignature === "string" ? p.thoughtSignature : "",
        });
      } else if (typeof p.text === "string") {
        if (p.thought) { if (p.text) { thinking += p.text; run.push({ type: "thinking", text: p.text }); } }
        else {
          if (p.text) { text += p.text; run.push({ type: "assistant", text: p.text }); }
          if (typeof p.thoughtSignature === "string" && p.thoughtSignature) textSignature = p.thoughtSignature;
        }
      }
    }
    if (cand.finishReason && cand.finishReason !== "FINISH_REASON_UNSPECIFIED") finish = cand.finishReason;
  }
  if (!finish) throw new Error("Stream Gemini berhenti sebelum selesai. Stream tidak diulang otomatis.");
  const u = usage || {};
  const openaiUsage = {
    prompt_tokens: u.promptTokenCount || 0,
    completion_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
    total_tokens: u.totalTokenCount || 0,
    prompt_tokens_details: { cached_tokens: u.cachedContentTokenCount || 0 },
  };
  emitUsage(run, openaiUsage);
  if (finish === "MAX_TOKENS") return { text, thinking, textSignature, toolCalls: [], stopReason: "max_tokens", usage: openaiUsage };
  if (finish !== "STOP") throw new Error("Respons Gemini berhenti: " + (BLOCKED[finish] || finish));
  return { text, thinking, textSignature, toolCalls, stopReason: toolCalls.length ? "tool_use" : "end_turn", usage: openaiUsage };
}

class GeminiAgent extends OpenAIAgent {
  static BASE = GEMINI_BASE;
  static cleanSchema = cleanSchema;
  static toContents = toContents;

  static async listModels({ apiKey: key, baseUrl = GEMINI_BASE } = {}) {
    key = apiKey(key);
    const res = await request(OpenAIAgent.normalizeBaseUrl(baseUrl), key, "/models?pageSize=1000", null, undefined, { label: "Gemini", auth, errorDetail: errorDetail(key) });
    let catalog;
    try { catalog = await res.json(); } catch { throw new Error("Daftar model Gemini tidak valid"); }
    if (!Array.isArray(catalog?.models)) throw new Error("Daftar model Gemini tidak valid");
    return catalog.models
      .filter((m) => typeof m?.name === "string" && /gemini/i.test(m.name) &&
        (m.supportedGenerationMethods || []).includes("generateContent") &&
        !/embedding|image|tts|audio|live|robotics|computer-use/i.test(m.name))
      .map((m) => {
        const id = m.name.replace(/^models\//, "");
        const parameters = [];
        if (thinks(id)) parameters.push({ id: "thinking", displayName: "Thinking", values: thinkingValues(id) });
        if ((m.inputTokenLimit || 0) >= LARGE_CONTEXT_TOKENS) {
          parameters.push({ id: "context", displayName: "Context", values: [
            { value: "default", displayName: "Standar (200K)" }, { value: "1m", displayName: "1M token" }] });
        }
        return { id, displayName: m.displayName || id, parameters, variants: [] };
      });
  }

  static async create(options = {}) {
    const agent = new this(options);
    await agent._resolveModel();
    return agent;
  }

  constructor(options) {
    // baseUrl is only overridden by tests; users cannot configure it.
    super({ ...options, baseUrl: options.baseUrl || GEMINI_BASE, apiMode: "chat", apiKey: apiKey(options.apiKey),
      agentId: options.agentId || ("gemini-" + crypto.randomBytes(6).toString("hex")) });
    this.modelId = this.modelId.replace(/^models\//, "");
  }

  async _resolveModel() {
    if (this.modelId && this.modelId !== "auto" && this.modelId !== "default") return;
    const models = await this.constructor.listModels({ apiKey: this.apiKey, baseUrl: this.apiBase });
    if (!models.length) throw new Error("Tidak ada model Gemini yang tersedia untuk API key ini");
    const pick = (re) => models.find((m) => re.test(m.id) && !/preview|exp/i.test(m.id));
    this.modelId = (pick(/^gemini-[\d.]+-pro$/) || pick(/^gemini-[\d.]+-flash$/) || models[0]).id;
  }

  static contextWindow(params) {
    return /^(1m|max|large|long)$/i.test(String(params?.context || "")) ? LARGE_CONTEXT_TOKENS : DEFAULT_CONTEXT_TOKENS;
  }

  contextTokens() {
    return Math.min(GeminiAgent.contextWindow(this.params), this.contextCap || Infinity);
  }

  assistantMessage(reply) {
    const message = GrokAgent.prototype.assistantMessage.call(this, reply);
    if (reply.textSignature && message.content) message.thought_signature = reply.textSignature;
    if (message.tool_calls) {
      message.tool_calls.forEach((c, i) => {
        const tc = reply.toolCalls[i], google = {};
        if (tc.thoughtSignature) google.thought_signature = tc.thoughtSignature;
        if (tc.geminiId) google.id = tc.geminiId;
        if (Object.keys(google).length) c.extra_content = { google };
      });
    }
    return message;
  }

  generationConfig() {
    const p = this.params || {}, config = {};
    const temperature = Number(p.temperature);
    if (p.temperature != null && p.temperature !== "" && Number.isFinite(temperature)) config.temperature = temperature;
    const max = Number(p.max_tokens);
    if (Number.isSafeInteger(max) && max > 0) config.maxOutputTokens = max;
    if (thinks(this.modelId)) {
      const level = String(p.thinking || "default").toLowerCase();
      const thinking = { includeThoughts: level !== "off" };
      if (isGemini3(this.modelId)) { if (level === "low" || level === "high") thinking.thinkingLevel = level; }
      else if (level === "off") thinking.thinkingBudget = 0;
      else if (BUDGETS[level]) thinking.thinkingBudget = BUDGETS[level];
      config.thinkingConfig = thinking;
    }
    return config;
  }

  // Gemini reports its real token count; the gateway-truncation heuristic does not apply.
  async _callModel(run, tools) {
    this.fitContext(JSON.stringify(tools).length + this.systemPrompt().length);
    return this._request(run, tools);
  }

  async _request(run, tools) {
    const { system, contents } = toContents(this.requestMessages(), this.modelId);
    const body = { contents, generationConfig: this.generationConfig() };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (tools.length) {
      body.tools = [{ functionDeclarations: declarations(tools) }];
      body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    }
    const route = modelPath(this.modelId) + ":streamGenerateContent?alt=sse";
    const opts = { label: "Gemini", auth, errorDetail: errorDetail(this.apiKey) };
    let res;
    for (let attempt = 1; ; attempt++) {
      try { res = await request(this.apiBase, this.apiKey, route, body, run.ac.signal, opts); break; }
      catch (e) {
        // Overload (503) and transient server errors are common on Gemini and happen before any output.
        if (attempt < 3 && [500, 503].includes(e.status) && !run.ac.signal.aborted) {
          await delay(1500 * attempt, undefined, { signal: run.ac.signal });
          continue;
        }
        throw e;
      }
    }
    return geminiReply(events(res, run.ac.signal), run);
  }
}

module.exports = GeminiAgent;
