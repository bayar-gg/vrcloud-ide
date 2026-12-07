"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const AiChat = require("../lib/ai-chat");

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vrcloud-openai-config-"));
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({ path: req.url, body: text && JSON.parse(text), authorization: req.headers.authorization });
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"my-model"}]}');
    } else if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(
        'data: {"choices":[{"delta":{"content":"Halo!"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    } else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
  const options = { workspace: root, configFile: path.join(root, "settings.json"), storeFile: path.join(root, "sessions.json"), orchestration: "off" };
  const key = "test-provider-key-not-real";
  let chat;
  try {
    chat = new AiChat(options);
    const config = { provider: "openai", openaiBaseUrl: baseUrl + "/", openaiKey: key, openaiApiMode: "chat",
      model: "my-model", mode: "ask", openaiParams: { temperature: 0, max_tokens: 1024, thinking_mode: "on", reasoning_effort: "high" } };
    const status = await chat.setConfig(config);
    assert.equal(status.enabled, true);
    assert.equal(status.openaiBaseUrl, baseUrl);
    assert.equal(status.hasOpenaiKey, true);
    assert.ok(!JSON.stringify(status).includes(key));
    assert.deepEqual(status.openaiParams, config.openaiParams);
    await assert.rejects(chat.setConfig({ openaiParams: { temperature: 3 } }));
    await assert.rejects(chat.setConfig({ openaiParams: { max_tokens: -1 } }));
    await assert.rejects(chat.setConfig({ openaiBaseUrl: "file:///tmp/api" }));
    await assert.rejects(chat.setConfig({ openaiApiMode: "unknown" }));
    assert.deepEqual(chat.status().openaiParams, config.openaiParams);
    assert.equal((await chat.listModels(undefined, "openai"))[0].id, "my-model");
    const send = async (prompt) => {
      const events = [];
      const result = await chat.send("openai-test", prompt, (kind, value) => events.push({ kind, value }), { orchestrate: false });
      assert.equal(result, "finished", JSON.stringify(events));
    };
    await send("Apa itu UTXO Bitcoin?");
    assert.equal(calls.at(-1).body.temperature, 0);
    assert.equal(calls.at(-1).body.max_tokens, 1024);
    assert.equal(calls.at(-1).body.reasoning_effort, "high");
    assert.equal(calls.at(-1).body.thinking_mode, "on");
    assert.ok(!calls.at(-1).body.tools.some((t) => t.function.name === "shell"), "Ask restrictions preserved");

    // Both clients start from the original status and submit only the fields they edited.
    await Promise.all([
      chat.setConfig({ openaiParamPatch: { thinking_mode: "off", reasoning_effort: null } }),
      chat.setConfig({ openaiParamPatch: { max_tokens: "512", temperature: null } }),
    ]);
    const patched = { thinking_mode: "off", max_tokens: 512 };
    assert.deepEqual(chat.status().openaiParams, patched);
    const savedConfig = () => JSON.parse(fs.readFileSync(options.configFile, "utf8"));
    const snapshot = savedConfig();
    assert.deepEqual(snapshot.openaiParams, patched);
    assert.ok(!Object.hasOwn(snapshot, "openaiParamPatch"));

    for (const [invalid, error] of [
      [{ openaiParamPatch: {}, openaiParams: {} }, /Cannot combine/],
      [{ openaiParamPatch: null }, /must be an object/],
      [{ openaiParamPatch: [] }, /must be an object/],
      [{ openaiParamPatch: { max_tokens: null, unexpected: null } }, /Unsupported/],
      [{ openaiParamPatch: { max_tokens: 0 } }, /positive integer/],
      [{ openaiParamPatch: { temperature: 3 } }, /0 to 2/],
      [{ openaiParamPatch: { thinking_mode: true } }, /thinking_mode/],
      [{ openaiParamPatch: { reasoning_effort: "auto" } }, /reasoning_effort/],
      [{ openaiParamPatch: { context_window: 1000 } }, /context_window/],
      [{ openaiParams: { max_tokens: null } }, /positive integer/],
    ]) {
      await assert.rejects(chat.setConfig({ openaiKey: null, mode: "chat", ...invalid }), error);
    }
    assert.deepEqual(savedConfig(), snapshot);
    assert.deepEqual(chat.status().openaiParams, patched);
    assert.equal(chat.contextLimit(), 65536, "unset context window uses the conservative default");
    await chat.setConfig({ openaiParamPatch: { context_window: "72000" } });
    assert.equal(chat.contextLimit(), 72000, "context meter follows the configured window");
    await chat.setConfig({ openaiParamPatch: { context_window: null } });
    assert.deepEqual(chat.status().openaiParams, patched);
    assert.equal(chat.status().mode, "ask");
    await send("Lanjutkan.");
    assert.equal(calls.at(-1).body.thinking_mode, "off");
    assert.equal(calls.at(-1).body.max_tokens, 512);
    assert.ok(!Object.hasOwn(calls.at(-1).body, "reasoning_effort"));
    assert.ok(!Object.hasOwn(calls.at(-1).body, "temperature"));
    await chat.close();
    chat = new AiChat(options);
    assert.equal(chat.status().provider, "openai");
    assert.equal(chat.status().enabled, true);
    assert.deepEqual(chat.status().openaiParams, patched);
    await send("Lanjutkan.");
    assert.ok(calls.at(-1).body.messages.some((m) => m.role === "assistant" && m.content === "Halo!"));
    assert.ok(calls.every((c) => c.authorization === "Bearer " + key));
    const updated = await chat.setConfig({ openaiApiMode: "responses", openaiParams: {} });
    assert.equal(updated.openaiApiMode, "responses");
    assert.deepEqual(updated.openaiParams, {});
    assert.equal(updated.hasOpenaiKey, true);
    // Saving a different origin without supplying a new key must either fail or clear
    // the credential; neither behavior may silently send the previous key to the new host.
    try { await chat.setConfig({ openaiBaseUrl: "https://different.example/v1" }); } catch {}
    assert.ok(chat.status().openaiBaseUrl === baseUrl || !chat.status().hasOpenaiKey);
    await chat.setConfig({ openaiBaseUrl: "https://different.example/v1", openaiKey: "another-test-key" });
    assert.equal(chat.status().openaiBaseUrl, "https://different.example/v1");
    // An environment credential is valid only for the endpoint configured alongside
    // it. A saved custom URL must not inherit that credential after a server restart.
    await chat.close();
    const envOptions = { ...options, provider: "openai", openaiKey: "test-env-key", openaiBaseUrl: baseUrl,
      configFile: path.join(root, "env-settings.json") };
    chat = new AiChat(envOptions);
    assert.equal(chat.status().hasOpenaiKey, true);
    await chat.setConfig({ openaiBaseUrl: "https://another.example/v1", openaiKey: "" });
    assert.equal(chat.status().hasOpenaiKey, false);
    await chat.close();
    chat = new AiChat(envOptions);
    assert.equal(chat.status().enabled, false);
    await assert.rejects(chat.listModels(undefined, "openai"));
    await chat.setConfig({ openaiBaseUrl: baseUrl, openaiKey: "" });
    assert.equal(chat.status().hasOpenaiKey, true);
  } finally {
    if (chat) await chat.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log("ai-provider-openai: ok");
})().catch((e) => { console.error(e); process.exitCode = 1; });
