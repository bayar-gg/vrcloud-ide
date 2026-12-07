"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");
const BrowserAutomation = require("../lib/browser-automation");
const DesktopRemote = require("../lib/desktop-remote");

// Run the actual snapshot, lookup and focus checks against an in-memory document.
// No browser constructor (which probes binaries/prunes screenshots), CDP or host input.
function syntheticPage() {
  const nodes = [];
  const doc = {
    title: "Test", body: { innerText: "Example page" }, activeElement: null,
    querySelector: sel => nodes.find(n => n.isConnected && sel === "#" + n.id) || null,
    querySelectorAll: sel => nodes.filter(n => n.isConnected && sel.split(",").some(s => s.toUpperCase() === n.tagName)),
    elementFromPoint: (x, y) => nodes.findLast(n => n.isConnected && x >= n.left && x < n.left + 20 && y >= 0 && y < 20) || null,
    getElementById: id => doc.mark && doc.mark.id === id ? doc.mark : null,
    createElement: () => ({ style: {}, appendChild() {}, remove() { doc.mark = null; } }),
    documentElement: { appendChild(mark) { doc.mark = mark; } },
  };
  function add(tag, id, left) {
    const node = {
      tagName: tag.toUpperCase(), id, left, type: tag === "input" ? "text" : "", value: "", innerText: id,
      ownerDocument: doc, isConnected: true, attrs: {}, events: [],
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = v; },
      scrollIntoView() {}, select() { this.selected = true; }, contains(n) { return n === this; },
      getBoundingClientRect() { return { left: this.left, top: 0, right: this.left + 20, bottom: 20, width: 20, height: 20 }; },
      dispatchEvent(e) { this.events.push(e.type); },
    };
    nodes.push(node); return node;
  }
  const context = vm.createContext({ document: doc, location: { href: "about:blank" }, getComputedStyle: () => ({}), Event, innerWidth: 200, innerHeight: 100 });
  return { doc, add, eval: expression => vm.runInContext(expression, context) };
}

function browser() {
  const b = Object.create(BrowserAutomation.prototype);
  const first = syntheticPage(), other = syntheticPage();
  const pages = { first, other };
  const events = [];
  Object.assign(b, {
    active: "first", queue: Promise.resolve(), runSteps: 0, ensure: async () => {}, settle: async () => {},
    page: () => ({ sessionId: b.active }), agentTabs: () => [{}],
    record: async () => ({ step: { n: 1, title: "Test", url: "about:blank" }, data: "" }),
    evaluate: async (expression, _wait, sid = b.active) => pages[sid].eval(expression),
    send: async (method, params, sid) => {
      const { doc } = pages[sid];
      events.push({ method, ...params, sid });
      if (params.type === "mouseReleased") doc.activeElement = doc.elementFromPoint(params.x, params.y);
      if (method === "Input.insertText") doc.activeElement.value = params.text;
      if (b.afterInput) b.afterInput(method, params, doc);
      return {};
    },
  });
  const tools = b.tools();
  const call = (name, args = {}) => tools["browser_" + name].execute(args);
  const snapshot = async () => {
    const result = await call("snapshot");
    assert.ok(!result.isError, result.content[0].text);
    return [...result.content[0].text.matchAll(/\[(e\d+)\]/g)].map(m => m[1]);
  };
  return { b, first, other, events, call, snapshot };
}

test("browser: explicit refs never fall back to coordinates, selector, text, or focused field", async () => {
  const { first, events, call } = browser();
  first.doc.activeElement = first.add("input", "field", 0);
  for (const ref of ["e404", "", null, "action", "e1\"]", 1]) {
    const target = { ref, x: 10, y: 10, selector: "#field", text_match: "field" };
    for (const tool of ["click", "type", "hover"]) {
      const result = await call(tool, { ...target, text: "unwanted" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /browser_snapshot/);
    }
  }
  assert.equal(first.doc.activeElement.value, "");
  assert.deepEqual(events, []);
});

test("browser: refs identify snapshot nodes, not their ordinal, attributes, tab or replacement document", async () => {
  const { b, first, other, events, call, snapshot } = browser();
  const old = first.add("button", "original", 0);
  const [ref] = await snapshot();
  old.isConnected = false;
  const copy = first.add("button", "original", 0);
  copy.attrs = { ...old.attrs, "data-vrc-ref": ref };
  assert.equal((await call("click", { ref })).isError, true);
  const [fresh] = await snapshot();
  assert.notEqual(fresh, ref);
  assert.equal((await call("click", { ref })).isError, true);
  b.active = "other";
  other.add("button", "original", 0);
  const [otherRef] = await snapshot();
  assert.notEqual(otherRef, fresh);
  assert.equal((await call("click", { ref: fresh })).isError, true);
  assert.deepEqual(events, []);
  assert.ok(!(await call("click", { ref: otherRef })).isError);
  assert.deepEqual(events.map(e => e.sid), ["other", "other", "other"]);
  const next = syntheticPage(); next.add("button", "original", 0).attrs["data-vrc-ref"] = otherRef;
  b.evaluate = async expression => next.eval(expression);
  events.length = 0;
  assert.equal((await call("click", { ref: otherRef })).isError, true);
  assert.deepEqual(events, []);
});

test("browser: hit testing and exact focus stop input when a verified target changes", async () => {
  const { b, first, events, call, snapshot } = browser();
  const input = first.add("input", "field", 0);
  const different = first.add("input", "different", 40);
  const [ref] = await snapshot();
  const overlay = first.add("button", "overlay", 0);
  assert.equal((await call("click", { ref })).isError, true);
  assert.deepEqual(events, []);
  overlay.isConnected = false;
  b.afterInput = (_method, params) => { if (params.type === "mouseMoved") overlay.isConnected = true; };
  assert.equal((await call("click", { ref })).isError, true);
  assert.deepEqual(events.map(e => e.type), ["mouseMoved"]);
  overlay.isConnected = false; events.length = 0;
  b.afterInput = (_method, params, doc) => { if (params.type === "mouseReleased") doc.activeElement = different; };
  assert.equal((await call("type", { ref, text: "unwanted", submit: true })).isError, true);
  assert.ok(events.every(e => e.method === "Input.dispatchMouseEvent"));
  assert.ok(!different.selected && !input.selected);
  assert.equal(different.value, "");
});

test("browser: popups cannot redirect in-flight mouse or keyboard input", async () => {
  const { b, first, events, call, snapshot } = browser();
  first.add("input", "field", 0);
  const [ref] = await snapshot();
  b.afterInput = (_method, params) => { if (params.type === "mousePressed") b.active = "other"; };
  assert.equal((await call("type", { ref, text: "unwanted" })).isError, true);
  assert.deepEqual(events.map(e => e.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.ok(events.every(e => e.sid === "first"));
});

test("browser: restoring another document in the same tab cannot reuse its previous target", async () => {
  const { b, first, other, events, call, snapshot } = browser();
  first.add("button", "old", 0);
  other.add("button", "new", 0);
  let doc = first;
  b.evaluate = async expression => doc.eval(expression);
  assert.ok(!(await call("click", { selector: "#old" })).isError);
  events.length = 0;
  doc = other;
  const [ref] = await snapshot();
  b.afterInput = () => { doc = first; };
  assert.equal((await call("click", { ref })).isError, true);
  assert.deepEqual(events.map(e => e.type), ["mouseMoved"]);
});

test("browser: valid target forms, zero coordinates, typing and select retain their behavior", async () => {
  const { first, events, call, snapshot } = browser();
  const field = first.add("input", "field", 0);
  first.add("button", "send", 40);
  const select = first.add("select", "choice", 80);
  select.options = [{ text: "Plan", value: "plan" }];
  const [fieldRef, , selectRef] = await snapshot();
  for (const target of [{ x: 0, y: 0 }, { selector: "#send" }, { text_match: "send" }]) {
    assert.ok(!(await call("click", target)).isError);
  }
  assert.deepEqual(events.filter(e => e.type === "mousePressed").map(e => [e.x, e.y]), [[0, 0], [50, 10], [50, 10]]);
  assert.ok(!(await call("type", { ref: fieldRef, text: "example", submit: true })).isError);
  assert.ok(field.selected);
  assert.equal(field.value, "example");
  assert.deepEqual(events.filter(e => e.type === "keyDown").map(e => e.key), ["Delete", "Enter"]);
  assert.ok(!(await call("select", { ref: selectRef, label: "Plan" })).isError);
  assert.equal(select.value, "plan");
  assert.deepEqual(select.events, ["input", "change"]);
  assert.ok(!(await call("screenshot", { annotate: true })).isError);
  assert.equal((await call("click", { ref: fieldRef })).isError, true);
});

test("browser: bad drag destination dispatches no input, upload uses the exact node", async () => {
  const { b, first, events, call, snapshot } = browser();
  const file = first.add("input", "file", 0); file.type = "file";
  const [ref] = await snapshot();
  assert.equal((await call("drag", { from_ref: ref, to_ref: "e404", to_x: 0, to_y: 0 })).isError, true);
  assert.deepEqual(events, []);
  const methods = [];
  b.send = async (method, params, sid) => {
    methods.push(method);
    assert.equal(sid, "first");
    if (method === "Runtime.evaluate") {
      assert.equal(first.eval(params.expression), file);
      return { result: { objectId: "exact-input" } };
    }
    assert.equal(params.objectId, "exact-input");
  };
  assert.ok(!(await call("upload", { ref, paths: [] })).isError);
  assert.deepEqual(methods, ["Runtime.evaluate", "DOM.setFileInputFiles", "Runtime.releaseObject"]);
});

test("browser: a rejected target stays rejected when recorded steps are exported", async () => {
  const { b, first, call } = browser();
  first.add("button", "other", 0);
  Object.assign(b, {
    steps: [], stepSeq: 0, live: {}, record: BrowserAutomation.prototype.record,
    state: async () => ({ url: "about:blank", title: "Test" }), wall: async () => "", screenshot: async () => "",
  });
  const bad = { ref: "e404", selector: "#other", x: 10, y: 10 };
  assert.equal((await call("click", bad)).isError, true);
  assert.equal(b.steps[0].failed, true);
  const script = BrowserAutomation.toPlaywright([
    ...b.steps,
    { action: "click", args: { ...bad, pw: { text: "Actual button" } } },
    { action: "click", args: { ...bad, selector: undefined } },
  ]);
  assert.doesNotMatch(script, /#other|mouse\.click/);
  assert.match(script, /getByText\("Actual button"\)/);
});

function desktop() {
  const d = new DesktopRemote();
  const sent = [];
  Object.assign(d, {
    status: () => ({ ok: true }), screen: { w: 200, h: 100 },
    xdo: args => sent.push(args), winSend: line => sent.push(line), macInput: args => sent.push(args),
    rememberShot: () => {}, capture: async () => ({ jpeg: Buffer.alloc(0), sw: 200, sh: 100 }),
  });
  const tools = d.tools();
  return { d, sent, call: (name, args) => tools["desktop_" + name].execute(args) };
}

test("desktop: malformed, incomplete or out-of-range points never dispatch input", async () => {
  const { d, sent, call } = desktop();
  // Fail if any bad tool arguments even reach the dispatch boundary.
  d.input = ev => sent.push(ev);
  d.dragFrac = (...args) => sent.push(args);
  for (const bad of [NaN, -Infinity, Infinity, -0.01, 1.01, "0.5", "", false, null, undefined]) {
    for (const name of ["click", "scroll", "move"]) {
      for (const point of [{ x: bad, y: 0.5 }, { x: 0, y: bad }]) {
        await assert.rejects(call(name, { ...point, name: "no fallback", direction: "up" }), /coordinates/);
      }
    }
    for (const key of ["x", "y", "to_x", "to_y"]) {
      await assert.rejects(call("drag", { x: 0, y: 1, to_x: 1, to_y: 0, [key]: bad }), /coordinates/);
    }
  }
  for (const partial of [{ x: 0 }, { y: 1 }]) {
    await assert.rejects(call("click", { name: "no fallback", ...partial }), /coordinates/);
    await assert.rejects(call("scroll", { direction: "up", ...partial }), /coordinates/);
  }
  await assert.rejects(call("click", {}), /needs x and y/);
  assert.deepEqual(sent, []);
});

test("desktop: raw pointer events and drags reject bad points and unknown screen geometry", async () => {
  const { d, sent } = desktop();
  for (const t of ["move", "down", "up", "wheel"]) {
    for (const point of [{ x: NaN, y: 0 }, { y: 0.6 }, { x: null, y: null }, { x: 2, y: 0.5 }]) {
      assert.throws(() => d.input({ t, ...point }), /coordinates/);
    }
  }
  await assert.rejects(d.dragFrac(0, 0, NaN, 1), /coordinates/);
  for (const screen of [{ w: 0, h: 0 }, { w: 200, h: NaN }]) {
    d.screen = screen;
    assert.throws(() => d.input({ t: "down", x: 0, y: 0 }), /screen size/);
    await assert.rejects(d.dragFrac(0, 0, 1, 1), /screen size/);
  }
  assert.deepEqual(sent, []);
  d.screen = { w: 200, h: 100 };
  d.sendMove = (...args) => sent.push(args);
  for (const [x, y] of [[0, 1], [1, 0], [0.25, 0.5]]) { d.input({ t: "move", x, y }); d.flushMove(); }
  assert.deepEqual(sent, [[0, 99], [199, 0], [50, 50]]);
});

test("desktop: named clicks reject invalid geometry and indexes without reindexing matches", async () => {
  const { d, sent, call } = desktop();
  const lookup = async () => ({ items: [{ name: "Offscreen", x: 200, y: 50 }, { name: "Missing", x: null, y: 0 }, { name: "Valid", x: 0, y: 99 }] });
  d.findWin = d.findLinux = d.findMac = lookup;
  d.input = ev => sent.push(ev);
  const found = await call("find", { query: "" });
  assert.deepEqual(found.structuredContent.items.map(it => it.x), [null, null, 0]);
  for (const index of [1, 2, 0, 1.5, NaN, "3", 9]) await assert.rejects(call("click", { name: "match", index }));
  assert.deepEqual(sent, []);
  const ok = await call("click", { name: "match", index: 3, button: "right" });
  assert.match(ok.content[0].text, /Valid/);
  assert.deepEqual(sent, [{ t: "down", b: 2, x: 0, y: 0.99 }, { t: "up", b: 2, x: 0, y: 0.99 }]);
});

test("desktop: intentional edge clicks, drags and scrolling with or without a point still work", async () => {
  const { d, sent, call } = desktop();
  d.input = ev => sent.push(ev);
  d.dragFrac = (...args) => sent.push(args);
  await call("click", { x: 0, y: 1, double: true });
  await call("drag", { x: 0, y: 1, to_x: 1, to_y: 0 });
  await call("scroll", { direction: "down", amount: 1 });
  await call("scroll", { direction: "up", amount: 1, x: 0.2, y: 0.7 });
  assert.deepEqual(sent, [
    { t: "down", b: 0, x: 0, y: 1 }, { t: "up", b: 0, x: 0, y: 1 },
    { t: "down", b: 0, x: 0, y: 1 }, { t: "up", b: 0, x: 0, y: 1 },
    [0, 1, 1, 0], { t: "wheel", dy: 100, h: false },
    { t: "move", x: 0.2, y: 0.7 }, { t: "wheel", dy: -100, h: false },
  ]);
});
