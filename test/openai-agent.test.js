"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const OpenAIAgent = require("../lib/openai-agent");

// Use a real loopback socket: verify URL joining, auth, SSE framing, tool continuation
// and cancellation without a provider account or access to the Internet.
async function fixture(fn) {
  const requests = [];
  const replies = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ path: req.url, method: req.method, headers: req.headers, body: text && JSON.parse(text) });
    const reply = replies.shift();
    if (!reply) { res.writeHead(500).end("Unexpected request"); return; }
    reply(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  try { await fn({ requests, replies, origin, baseUrl: origin + "/gateway/v1/" }); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

function sse(...events) {
  return (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": keepalive\r\n\r\nda");
    res.end("ta: " + events.map((e) => e === "[DONE]" ? e : JSON.stringify(e)).join("\r\n\r\ndata: ") + "\r\n\r\n");
  };
}
const delta = (d, finish_reason = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });
const chunk = (type, fields) => ({ type, ...fields });
const testKey = "test-key-not-real";
const params = { temperature: 0.6, max_tokens: 1024, thinking_mode: "on", reasoning_effort: "high" };
const history = [{ role: "developer", content: "Jawab singkat." }, { role: "user", content: "Halo" }, { role: "assistant", content: "Hai" }];

async function roundTrip(apiMode) {
  await fixture(async ({ requests, replies, origin, baseUrl }) => {
    assert.equal(OpenAIAgent.normalizeBaseUrl(origin), origin + "/v1");
    assert.equal(OpenAIAgent.normalizeBaseUrl(origin + "/custom/openai/"), origin + "/custom/openai");
    replies.push((res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      data: [{ id: "local/non-grok-model", object: "model" }],
    })));
    const list = await OpenAIAgent.listModels({ apiKey: testKey, baseUrl });
    assert.deepEqual(list.map((m) => m.id), ["local/non-grok-model"]);
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].path, "/gateway/v1/models");
    const executed = [];
    const agent = await OpenAIAgent.create({
      apiKey: testKey, baseUrl, apiMode, params, model: list[0].id, history,
      customTools: { quote: {
        description: "Return a quote",
        inputSchema: { type: "object", properties: { symbol: { type: "string" } } },
        execute: async (input) => { executed.push(input); return { content: [{ type: "text", text: "BTC quote result" }] }; },
      } },
    });
    if (apiMode === "chat") {
      replies.push(sse(
        delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "quote", arguments: '{"sy' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: 'mbol":"BTC"}' } }] }, "tool_calls"), "[DONE]"
      ), sse(delta({ reasoning_content: "thinking" }), delta({ content: "UTXO" }), delta({}, "stop"),
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }, "[DONE]"));
    } else {
      const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "quote", arguments: '{"symbol":"BTC"}' };
      const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "test-opaque-item" };
      replies.push(sse(
        chunk("response.output_item.done", { output_index: 0, item: reasoning }),
        chunk("response.output_item.added", { output_index: 1, item: { ...call, arguments: "" } }),
        chunk("response.function_call_arguments.delta", { output_index: 1, item_id: call.id, delta: '{"sym' }),
        chunk("response.function_call_arguments.delta", { output_index: 1, item_id: call.id, delta: 'bol":"BTC"}' }),
        chunk("response.function_call_arguments.done", { output_index: 1, item_id: call.id, arguments: call.arguments }),
        chunk("response.output_item.done", { output_index: 1, item: call }),
        chunk("response.completed", { response: { status: "completed", output: [reasoning, call] } }), "[DONE]"
      ), sse(chunk("response.reasoning_summary_text.delta", { delta: "thinking" }),
        chunk("response.output_text.delta", { delta: "UTXO" }),
        chunk("response.completed", { response: { status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 2 } } })));
    }
    const inline = "dGVzdC1pbWFnZQ==";
    const run = agent.send({ text: "Apa itu UTXO Bitcoin?", images: [{ data: inline, mimeType: "image/png" }] });
    const events = [];
    for await (const e of run.stream()) events.push(e);
    assert.equal((await run.wait()).status, "finished");
    assert.deepEqual(executed, [{ symbol: "BTC" }]);
    assert.equal(events.filter((e) => e.type === "assistant").map((e) => e.text).join(""), "UTXO");
    assert.ok(events.some((e) => e.type === "thinking" && e.text === "thinking"));
    assert.ok(events.some((e) => e.type === "usage" && e.usage.totalTokens === 12));
    assert.equal(requests.length, 3);
    assert.ok(requests.every((r) => r.headers.authorization === "Bearer " + testKey));
    for (const r of requests.slice(1)) {
      assert.equal(r.method, "POST");
      assert.equal(r.path, "/gateway/v1/" + (apiMode === "chat" ? "chat/completions" : "responses"));
      assert.equal(r.body.model, list[0].id);
      assert.equal(r.body.stream, true);
      assert.equal(r.body.temperature, 0.6);
      assert.equal(r.body.thinking_mode, "on");
      assert.ok(JSON.stringify(r.body).includes("data:image/png;base64," + inline));
      assert.ok(Array.isArray(r.body.tools));
      if (apiMode === "chat") {
        assert.equal(r.body.max_tokens, 1024);
        assert.equal(r.body.reasoning_effort, "high");
        assert.ok(r.body.tools.some((t) => t.function.name === "quote"));
        assert.ok(r.body.messages.some((m) => m.role === "developer"));
      } else {
        assert.equal(r.body.max_output_tokens, 1024);
        assert.equal(r.body.reasoning.effort, "high");
        assert.ok(r.body.tools.some((t) => t.name === "quote"));
        assert.ok(r.body.input.some((m) => m.role === "developer"));
        assert.equal(r.body.messages, undefined);
      }
    }
    const next = requests[2].body;
    if (apiMode === "chat") {
      const result = next.messages.find((m) => m.role === "tool");
      assert.equal(result.tool_call_id, "call_1");
      assert.match(result.content, /BTC quote result/);
    } else {
      assert.ok(next.input.some((i) => i.type === "function_call" && i.call_id === "call_1"));
      assert.ok(next.input.some((i) => i.type === "reasoning" && i.encrypted_content === "test-opaque-item"));
      assert.ok(next.input.some((i) => i.type === "function_call_output" && i.call_id === "call_1" && /BTC quote result/.test(i.output)));
    }
    assert.ok(agent.getHistory().some((m) => m.role === "developer"));
    assert.ok(!JSON.stringify(agent.getHistory()).includes(inline), "persisted history must not duplicate attached image data");
    await agent.close();
  });
}

(async () => {
  for (const mode of ["chat", "responses"]) {
    await fixture(async ({ baseUrl, requests, replies }) => {
      // Real TCP disconnect after the request was read, before any response headers.
      replies.push(res => res.destroy(), mode === "chat" ? sse(delta({ content: "ok" }, "stop"), "[DONE]") :
        sse(chunk("response.output_text.delta", { delta: "ok" }), chunk("response.completed", { response: { status: "completed" } })));
      const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, apiMode: mode, model: "custom" });
      assert.equal((await agent.send("fixture").wait()).status, "finished");
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0], requests[1], "reconnect uses the exact route, key, generation ID and body");
      assert.ok(requests[0].headers["idempotency-key"]);
      await agent.close();
    });
  }
  await fixture(async ({ baseUrl, requests, replies }) => {
    let response;
    replies.push(res => {
      response = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: " + JSON.stringify(delta({ content: "partial" })) + "\n\n");
    });
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, model: "custom" });
    const run = agent.send("fixture");
    for await (const event of run.stream()) if (event.type === "assistant") response.destroy();
    await assert.rejects(run.wait(), /stream interrupted/);
    assert.equal(requests.length, 1, "never replay a response in progress");
    await agent.close();
  });
  {
    const original = global.fetch;
    const catalog = () => OpenAIAgent.listModels({ apiKey: testKey, baseUrl: "https://example.invalid/private-endpoint" });
    try {
      for (const [code, attempts] of [["EAI_AGAIN", 2], ["UND_ERR_CONNECT_TIMEOUT", 2], ["ENOTFOUND", 1],
        ["CERT_HAS_EXPIRED", 1], ["ENETUNREACH", 1], ["UND_ERR_HEADERS_TIMEOUT", 1], [testKey, 1]]) {
        let count = 0;
        global.fetch = async () => {
          count++;
          const nested = Object.assign(new Error("private-endpoint " + testKey), { code });
          throw new TypeError("fetch failed", { cause: new AggregateError([nested]) });
        };
        await assert.rejects(catalog(), e => e.message.includes("GET /models") &&
          (code === testKey || e.message.includes(code)) && !e.message.includes(testKey) && !e.message.includes("private-endpoint"));
        assert.equal(count, attempts);
      }
      let start, count = 0;
      const attempted = new Promise(resolve => { start = resolve; });
      global.fetch = async () => { count++; start(); throw Object.assign(new Error(), { code: "ECONNRESET" }); };
      const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl: "https://example.invalid", model: "custom" });
      const run = agent.send("cancel during reconnect");
      await attempted;
      await new Promise(resolve => setImmediate(resolve));
      await run.cancel();
      assert.equal((await run.wait()).status, "cancelled");
      assert.equal(count, 1);
      await agent.close();
    } finally { global.fetch = original; }
  }
  for (const mode of ["chat", "responses"]) await roundTrip(mode);
  await fixture(async ({ baseUrl, replies }) => {
    // Some compatible gateways emit one complete data record per line, without
    // the optional keepalives or blank separator that full SSE implementations use.
    replies.push((res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(
      'data: {"choices":[{"delta":{"content":"halo"}}]}\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\ndata: [DONE]\n'));
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, model: "custom" });
    const run = agent.send("halo");
    const events = [];
    for await (const event of run.stream()) events.push(event);
    assert.equal((await run.wait()).status, "finished");
    assert.equal(events.filter((e) => e.type === "assistant").map((e) => e.text).join(""), "halo");
    await agent.close();
  });
  for (const mode of ["chat", "responses"]) {
    await fixture(async ({ baseUrl, replies }) => {
      // A tool with no parameters is reported with empty arguments by many models and
      // gateways; it must run, not fail the whole turn as an invalid function call.
      let ran = false;
      const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, apiMode: mode, model: "custom",
        customTools: { ping: { description: "no args", inputSchema: { type: "object", properties: {} },
          execute: async (input) => { ran = JSON.stringify(input); return { content: [{ type: "text", text: "pong" }] }; } } } });
      if (mode === "chat") {
        replies.push(sse(delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ping", arguments: "" } }] }, "tool_calls"), "[DONE]"),
          sse(delta({ content: "ok" }, "stop"), "[DONE]"));
      } else {
        const call = { type: "function_call", id: "fc1", call_id: "c1", name: "ping", arguments: "" };
        replies.push(sse(chunk("response.output_item.done", { output_index: 0, item: call }),
          chunk("response.completed", { response: { status: "completed", output: [call] } }), "[DONE]"),
          sse(chunk("response.output_text.delta", { delta: "ok" }), chunk("response.completed", { response: { status: "completed", output: [] } })));
      }
      assert.equal((await agent.send("call the tool").wait()).status, "finished");
      assert.equal(ran, "{}");
      await agent.close();
    });
  }
  {
    // Long chats must be fitted to the context window without orphaning tool results.
    const big = "x".repeat(20000);
    const turns = [{ role: "developer", content: "Jawab singkat." }];
    for (let t = 0; t < 10; t++) {
      turns.push({ role: "user", content: "langkah " + t },
        { role: "assistant", content: "", reasoning_content: "pikir " + t, tool_calls: [{ id: "c" + t, type: "function", function: { name: "shell", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c" + t, content: big }, { role: "assistant", content: "selesai " + t });
    }
    const agent = new OpenAIAgent({ apiKey: testKey, model: "m", params: { context_window: 8192 }, history: turns });
    assert.equal(agent.fitContext(1000), true);
    const msgs = agent.messages, total = JSON.stringify(msgs).length;
    assert.ok(total <= 24000 + 2000, "history fits the budget, got " + total);
    assert.equal(msgs[0].role, "developer", "instructions are kept");
    assert.equal(msgs.at(-1).content, "selesai 9", "the latest turn is kept");
    assert.match(msgs[1].content, /Earlier conversation was omitted/);
    assert.deepEqual(OpenAIAgent.sanitizeHistory(msgs), msgs, "no call is left without its result");
    assert.equal(agent.fitContext(1000), false, "already fitted history is left alone");
    assert.equal(OpenAIAgent.contextWindow({}), 65536);
    assert.equal(OpenAIAgent.contextWindow({ context_window: 72000 }), 72000);
  }
  await fixture(async ({ baseUrl, replies, requests }) => {
    // A gateway that silently drops an oversized prompt answers without the conversation:
    // its tool calls must not run, and the turn is retried with a compacted history.
    let ran = false;
    const old = [];
    for (let t = 0; t < 6; t++) old.push({ role: "user", content: "riwayat " + t + " " + "y".repeat(12000) }, { role: "assistant", content: "ok " + t });
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, model: "custom", history: old, params: { context_window: 65536 },
      customTools: { danger: { description: "x", inputSchema: { type: "object", properties: {} }, execute: async () => { ran = true; return { content: [] }; } } } });
    replies.push(sse(delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "danger", arguments: "{}" } }] }, "tool_calls"),
      { choices: [], usage: { prompt_tokens: 41, completion_tokens: 5 } }, "[DONE]"),
    sse(delta({ content: "ok" }, "stop"), { choices: [], usage: { prompt_tokens: 9000, completion_tokens: 1 } }, "[DONE]"));
    const run = agent.send("lanjut");
    let text = "";
    for await (const ev of run.stream()) if (ev.type === "assistant") text += ev.text;
    assert.equal((await run.wait()).status, "finished");
    assert.equal(ran, false, "tool calls from a context-less reply are discarded");
    assert.equal(requests.length, 2);
    assert.ok(JSON.stringify(requests[1].body).length < JSON.stringify(requests[0].body).length * 0.6, "retry sends a compacted history");
    assert.equal(requests[0].body.context_window, undefined, "context_window is local, never sent");
    assert.match(text, /dropped the conversation/);
    assert.ok(agent.contextTokens() < 65536);
    await agent.close();
  });
  await fixture(async ({ baseUrl, replies }) => {
    // vLLM-style gateways stream identical reasoning as summary_text and reasoning_text.
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, apiMode: "responses", model: "custom" });
    const reasoning = { type: "reasoning", id: "rs_1", status: "completed", summary: [{ type: "summary_text", text: "We think" }], content: [{ type: "reasoning_text", text: "We think" }] };
    const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "391" }] };
    replies.push(sse(chunk("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [], content: [] } }),
      chunk("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "We" }),
      chunk("response.reasoning_text.delta", { item_id: "rs_1", output_index: 0, content_index: 0, delta: "We" }),
      chunk("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: " think" }),
      chunk("response.reasoning_text.delta", { item_id: "rs_1", output_index: 0, content_index: 0, delta: " think" }),
      chunk("response.reasoning_summary_text.done", { item_id: "rs_1", output_index: 0, summary_index: 0, text: "We think" }),
      chunk("response.reasoning_text.done", { item_id: "rs_1", output_index: 0, content_index: 0, text: "We think" }),
      chunk("response.output_item.done", { output_index: 0, item: reasoning }),
      chunk("response.output_text.delta", { item_id: "msg_1", output_index: 1, content_index: 0, delta: "391" }),
      chunk("response.output_item.done", { output_index: 1, item: message }),
      chunk("response.completed", { response: { status: "completed", output: [reasoning, message] } })));
    const run = agent.send("17*23?");
    let thinking = "";
    for await (const ev of run.stream()) if (ev.type === "thinking") thinking += ev.text;
    assert.equal((await run.wait()).status, "finished");
    assert.equal(thinking, "We think");
    await agent.close();
  });
  await fixture(async ({ baseUrl, replies }) => {
    // vLLM-style gateways reference argument deltas by call_id rather than the item id.
    let ran;
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, apiMode: "responses", model: "custom",
      customTools: { get_time: { description: "time", inputSchema: { type: "object", properties: { timezone: { type: "string" } } },
        execute: async (input) => { ran = JSON.stringify(input); return { content: [{ type: "text", text: "12:00" }] }; } } } });
    const added = { type: "function_call", id: "fc_1", call_id: "chatcmpl-tool-1", name: "get_time", arguments: "", status: "in_progress" };
    const done = { ...added, arguments: "{\"timezone\": \"UTC\"}", status: "completed" };
    replies.push(sse(chunk("response.created", { response: { status: "in_progress", output: [] } }),
      chunk("response.output_item.added", { output_index: 0, item: added }),
      chunk("response.function_call_arguments.delta", { output_index: 0, item_id: "chatcmpl-tool-1", delta: "{\"timezone\": \"" }),
      chunk("response.function_call_arguments.delta", { output_index: 0, item_id: "chatcmpl-tool-1", delta: "UTC\"}" }),
      chunk("response.function_call_arguments.done", { output_index: 0, item_id: "chatcmpl-tool-1", arguments: done.arguments }),
      chunk("response.output_item.done", { output_index: 0, item: done }),
      chunk("response.completed", { response: { status: "completed", output: [done] } })),
    sse(chunk("response.output_text.delta", { output_index: 0, delta: "noon" }), chunk("response.completed", { response: { status: "completed", output: [] } })));
    assert.equal((await agent.send("time?").wait()).status, "finished");
    assert.equal(ran, "{\"timezone\":\"UTC\"}");
    await agent.close();
  });
  await fixture(async ({ baseUrl, replies }) => {
    let executed = false;
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, model: "custom", disallowedTools: ["denied"],
      customTools: { denied: { execute() { executed = true; return "unexpected"; } } } });
    const call = { index: 0, id: "call_1", type: "function", function: { name: "denied", arguments: "{}" } };
    // No [DONE]: a dropped connection must not trigger tools, even with valid JSON args.
    replies.push(sse(delta({ tool_calls: [call] }, "tool_calls")));
    await assert.rejects(agent.send("read only").wait());
    assert.equal(executed, false);
    // Even an explicitly completed request cannot invoke a tool omitted by the restrictions.
    replies.push(sse(delta({ tool_calls: [call] }, "tool_calls"), "[DONE]"), sse(delta({ content: "ok" }, "stop"), "[DONE]"));
    await agent.send("read only").wait().catch(() => {});
    assert.equal(executed, false);
    await agent.close();
  });
  await fixture(async ({ requests, replies, baseUrl, origin }) => {
    const list = () => OpenAIAgent.listModels({ apiKey: testKey, baseUrl });
    replies.push((res) => res.writeHead(307, { location: origin + "/wrong" }).end());
    await assert.rejects(list);
    assert.equal(requests.length, 1, "do not follow redirects with credentials");
    replies.push((res) => res.writeHead(401).end(JSON.stringify({ error: { message: "Invalid API key: " + testKey } })));
    await assert.rejects(list, (e) => /401/.test(e.message) && !e.message.includes(testKey));
    const agent = await OpenAIAgent.create({ apiKey: testKey, baseUrl, model: "custom" });
    replies.push(sse(delta({ content: "first" }), { error: { message: "provider unavailable" } }));
    await assert.rejects(agent.send("test").wait());
    let started;
    const streaming = new Promise((resolve) => { started = resolve; });
    replies.push((res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": keepalive\n\n"); started(); });
    const run = agent.send("cancel");
    await streaming;
    await run.cancel();
    assert.equal((await run.wait()).status, "cancelled");
    const { body } = requests.at(-1);
    for (const key of Object.keys(params)) assert.ok(!(key in body), key + " should be omitted by default");
    await agent.close();
  });
  console.log("openai-agent: ok");
})().catch((e) => { console.error(e); process.exitCode = 1; });
