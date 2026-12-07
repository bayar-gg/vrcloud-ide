"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const GeminiAgent = require("../lib/gemini-agent");
const ProviderFactory = require("../lib/provider-factory");
const AiChat = require("../lib/ai-chat");

const testKey = "AIza-test-key-not-real";

async function fixture(fn) {
  const requests = [], replies = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body: text && JSON.parse(text) });
    const reply = replies.shift();
    if (!reply) { res.writeHead(500).end("Unexpected request"); return; }
    reply(res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1beta";
  try { await fn({ requests, replies, baseUrl }); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

const json = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
// Gemini streams with alt=sse: no [DONE] terminator, completion is the finishReason.
const sse = (...events) => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((e) => "data: " + JSON.stringify(e) + "\r\n\r\n").join(""));
};
const cand = (parts, finishReason) => ({ candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }] });
const catalog = { models: [
  { name: "models/gemini-3-pro-preview", displayName: "Gemini 3 Pro Preview", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
  { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
  { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
  { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
  { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
] };

async function collect(run) {
  const events = [];
  for await (const e of run.stream()) events.push(e);
  try { return { events, result: await run.wait() }; }
  catch (e) { return { events, result: { status: "error", message: e.message } }; }
}

(async () => {
  // Catalog: chat models only, auto picks a stable Pro, thinking options follow the generation.
  await fixture(async ({ requests, replies, baseUrl }) => {
    replies.push(json(200, catalog));
    const list = await GeminiAgent.listModels({ apiKey: testKey, baseUrl });
    assert.deepEqual(list.map((m) => m.id), ["gemini-3-pro-preview", "gemini-2.5-flash", "gemini-2.5-pro"]);
    assert.equal(requests[0].headers["x-goog-api-key"], testKey);
    assert.equal(requests[0].headers.authorization, undefined);
    assert.equal(requests[0].path, "/v1beta/models?pageSize=1000");
    const values = (id) => list.find((m) => m.id === id).parameters.find((p) => p.id === "thinking").values.map((v) => v.value);
    assert.deepEqual(values("gemini-3-pro-preview"), ["default", "low", "high"]);
    assert.ok(values("gemini-2.5-flash").includes("off"));
    assert.ok(!values("gemini-2.5-pro").includes("off"), "2.5 Pro cannot disable thinking");

    replies.push(json(200, catalog));
    const auto = await GeminiAgent.create({ apiKey: testKey, baseUrl, model: "auto" });
    assert.equal(auto.modelId, "gemini-2.5-pro");
  });

  // Tool round-trip: thought signatures and function call ids are echoed back exactly.
  await fixture(async ({ requests, replies, baseUrl }) => {
    const executed = [];
    const agent = await GeminiAgent.create({
      apiKey: testKey, baseUrl, model: "models/gemini-3-pro-preview", params: { thinking: "low", temperature: 0.2, max_tokens: 2048 },
      history: [{ role: "user", content: "Halo" }, { role: "assistant", content: "Hai" }],
      customTools: { quote: {
        description: "Return a quote",
        inputSchema: { type: "object", additionalProperties: false, $schema: "http://json-schema.org/draft-07/schema#",
          properties: { symbol: { type: ["string", "null"], const: "BTC" }, opts: { oneOf: [{ type: "string" }, { type: "object" }] } },
          required: ["symbol"] },
        execute: async (input) => { executed.push(input); return { content: [{ type: "text", text: "BTC 100k" }] }; },
      } },
    });
    replies.push(sse(
      cand([{ text: "checking", thought: true }]),
      cand([{ functionCall: { name: "quote", args: { symbol: "BTC" }, id: "fc-7" }, thoughtSignature: "sig-A" }], "STOP"),
    ), sse(
      cand([{ text: "BTC " }]),
      { ...cand([{ text: "100k", thoughtSignature: "sig-B" }], "STOP"), usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 40 } },
    ));
    const { events, result } = await collect(agent.send({ text: "Harga BTC?", images: [{ data: "aW1n", mimeType: "image/png" }] }));
    assert.equal(result.status, "finished", JSON.stringify(events));
    assert.deepEqual(executed, [{ symbol: "BTC" }]);
    assert.equal(events.filter((e) => e.type === "assistant").map((e) => e.text).join(""), "BTC 100k");
    assert.ok(events.some((e) => e.type === "thinking" && e.text === "checking"));
    assert.ok(events.some((e) => e.type === "usage" && e.usage.inputTokens === 30 && e.usage.outputTokens === 10));

    const first = requests[0];
    assert.equal(first.path, "/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse");
    assert.equal(first.headers["x-goog-api-key"], testKey);
    assert.ok(first.body.systemInstruction.parts[0].text.length > 100);
    assert.deepEqual(first.body.generationConfig, { temperature: 0.2, maxOutputTokens: 2048, thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } });
    assert.deepEqual(first.body.contents.map((c) => c.role), ["user", "model", "user"]);
    assert.deepEqual(first.body.contents[2].parts[0], { inlineData: { mimeType: "image/png", data: "aW1n" } });
    const decl = first.body.tools[0].functionDeclarations.find((d) => d.name === "quote");
    assert.deepEqual(decl.parametersJsonSchema, {
      type: "object", additionalProperties: false, required: ["symbol"],
      properties: { symbol: { type: "string", enum: ["BTC"] }, opts: { anyOf: [{ type: "string" }, { type: "object" }] } },
    });
    assert.equal(first.body.toolConfig.functionCallingConfig.mode, "AUTO");

    const second = requests[1].body.contents;
    assert.deepEqual(second.at(-2), { role: "model", parts: [{ functionCall: { name: "quote", args: { symbol: "BTC" }, id: "fc-7" }, thoughtSignature: "sig-A" }] });
    assert.deepEqual(second.at(-1), { role: "user", parts: [{ functionResponse: { name: "quote", response: { result: "BTC 100k" }, id: "fc-7" } }] });

    // Persisted history keeps the signatures, so a resumed session can continue the tool turn.
    const history = agent.getHistory();
    const call = history.find((m) => m.tool_calls).tool_calls[0];
    assert.deepEqual(call.extra_content, { google: { thought_signature: "sig-A", id: "fc-7" } });
    assert.equal(history.at(-1).thought_signature, "sig-B");
    const resumed = GeminiAgent.toContents(history, "gemini-3-pro-preview").contents;
    assert.equal(resumed.find((c) => c.parts.some((p) => p.functionCall)).parts[0].thoughtSignature, "sig-A");
  });

  // History without signatures (older sessions) gets the documented bypass on Gemini 3 only.
  {
    const msgs = [{ role: "user", content: "x" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "t", arguments: "{}" } },
        { id: "b", type: "function", function: { name: "t", arguments: "" } }] },
      { role: "tool", tool_call_id: "a", content: "1" }, { role: "tool", tool_call_id: "b", content: "2" }];
    const g3 = GeminiAgent.toContents(msgs, "gemini-3-flash").contents;
    assert.equal(g3[1].parts[0].thoughtSignature, "skip_thought_signature_validator");
    assert.equal(g3[1].parts[1].thoughtSignature, undefined);
    assert.equal(g3[2].parts.length, 2, "parallel function responses share one user turn");
    assert.equal(GeminiAgent.toContents(msgs, "gemini-2.5-flash").contents[1].parts[0].thoughtSignature, undefined);
  }

  // Thinking budgets for 2.5, and non-thinking models get no thinkingConfig.
  {
    const make = (model, params) => new GeminiAgent({ apiKey: testKey, model, params });
    assert.deepEqual(make("gemini-2.5-flash", { thinking: "off" }).generationConfig(), { thinkingConfig: { includeThoughts: false, thinkingBudget: 0 } });
    assert.deepEqual(make("gemini-2.5-pro", { thinking: "high" }).generationConfig(), { thinkingConfig: { includeThoughts: true, thinkingBudget: 24576 } });
    assert.deepEqual(make("gemini-2.0-flash", {}).generationConfig(), {});
    assert.equal(make("gemini-2.5-pro", {}).contextTokens(), 200000);
    assert.equal(make("gemini-2.5-pro", { context: "1m" }).contextTokens(), 1048576);
  }

  // Errors: 503 retried, Google's message surfaced without the key, blocks and truncation reported.
  await fixture(async ({ requests, replies, baseUrl }) => {
    const agent = await GeminiAgent.create({ apiKey: testKey, baseUrl, model: "gemini-2.5-flash" });
    replies.push(json(503, { error: { code: 503, status: "UNAVAILABLE", message: "The model is overloaded." } }),
      sse(cand([{ text: "ok" }], "STOP")));
    assert.equal((await collect(agent.send("a"))).result.status, "finished");
    assert.equal(requests.length, 2);

    replies.push(json(400, { error: { status: "INVALID_ARGUMENT", message: "API key " + testKey + " not valid." } }));
    let out = await collect(agent.send("b"));
    assert.equal(out.result.status, "error");
    const err = JSON.stringify(out);
    assert.ok(err.includes("HTTP 400 INVALID_ARGUMENT"), err);
    assert.ok(!err.includes(testKey), "key never echoed");

    replies.push(sse(cand([{ text: "partial" }], "SAFETY")));
    out = await collect(agent.send("c"));
    assert.equal(out.result.status, "error");
    assert.ok(JSON.stringify(out).includes("filter keamanan"));

    replies.push(sse(cand([{ text: "no finish" }])));
    out = await collect(agent.send("d"));
    assert.equal(out.result.status, "error");

    replies.push(sse(cand([{ text: "cut" }], "MAX_TOKENS")));
    out = await collect(agent.send("e"));
    assert.equal(out.result.status, "finished");
    assert.ok(out.events.some((e) => e.type === "assistant" && /token limit/.test(e.text)));
  });

  // AiChat: key saved on the server, masked in status, used for listing and runs.
  await fixture(async ({ requests, replies, baseUrl }) => {
    class LocalGemini extends GeminiAgent {
      static listModels(o) { return super.listModels({ ...o, baseUrl }); }
      constructor(o) { super({ ...o, baseUrl }); }
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vrcloud-gemini-"));
    const chat = new AiChat({ workspace: root, configFile: path.join(root, "settings.json"), storeFile: path.join(root, "sessions.json"),
      orchestration: "off", geminiKey: "", providerFactory: new ProviderFactory({ GeminiAgent: LocalGemini }) });
    try {
      let status = await chat.setConfig({ provider: "gemini" });
      assert.equal(status.provider, "gemini");
      assert.equal(status.enabled, false);
      assert.match(status.reason, /aistudio\.google\.com/);
      await assert.rejects(chat.setConfig({ geminiKey: "bad key\n" }));
      status = await chat.setConfig({ geminiKey: testKey, model: "gemini-2.5-flash", mode: "ask" });
      assert.equal(status.enabled, true);
      assert.equal(status.providers.gemini.source, "web");
      assert.ok(!JSON.stringify(status).includes(testKey));
      assert.equal(status.contextLimit, 200000);
      assert.ok(!JSON.parse(fs.readFileSync(path.join(root, "settings.json"), "utf8")).openaiKey);

      replies.push(json(200, catalog));
      assert.ok((await chat.listModels(undefined, "gemini")).some((m) => m.id === "gemini-2.5-flash"));
      replies.push(sse(cand([{ text: "Halo dari Gemini" }], "STOP")));
      const events = [];
      const result = await chat.send("g1", "Halo", (kind, value) => events.push({ kind, value }), { orchestrate: false });
      assert.equal(result, "finished", JSON.stringify(events));
      const call = requests.at(-1);
      assert.equal(call.path, "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
      assert.ok(!call.body.tools[0].functionDeclarations.some((d) => d.name === "shell"), "Ask restrictions preserved");
      assert.ok(Array.isArray(chat.meta("g1").geminiHistory));

      status = await chat.setConfig({ geminiKey: "" });
      assert.equal(status.enabled, false);
    } finally {
      await chat.disposeAll().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  console.log("gemini-agent tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
