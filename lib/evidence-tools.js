"use strict";

const { isDeepStrictEqual } = require("node:util");
const Instructions = require("./agent-instructions");
const { openWorkspaceFile } = require("./workspace-reader");

const label = { type: "string", minLength: 1, maxLength: 200 };
const MAX_CASES = 4096, MAX_BYTES = 1024 * 1024;
const ops = ["equals", "not_equals", "at_most", "at_least"];
const missing = Symbol("missing");

function result(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}
function validLabel(s) { return typeof s === "string" && s.trim() && s.length <= label.maxLength; }
function list(a, min, max) { return Array.isArray(a) && a.length >= min && a.length <= max; }

// Each check has one expected outcome per hypothesis. Only observed outcomes
// eliminate candidates. Prefer the next check that separates the most remaining pairs.
function compare({ hypotheses, checks } = {}) {
  if (!list(hypotheses, 2, 8) || !hypotheses.every(validLabel) || new Set(hypotheses).size !== hypotheses.length)
    throw new Error("Provide 2–8 distinct hypothesis labels.");
  if (!list(checks, 1, 16)) throw new Error("Provide 1–16 checks.");
  const rows = hypotheses.map(name => ({ name, matches: [], conflicts: [] }));
  const seen = new Set(), pending = [], evidence = [];
  for (const c of checks) {
    if (!c || !validLabel(c.name) || seen.has(c.name) || !list(c.predictions, rows.length, rows.length) ||
        !c.predictions.every(validLabel)) throw new Error("Each check needs a unique name and one predicted outcome per hypothesis, in order.");
    seen.add(c.name);
    if (!Object.hasOwn(c, "observed")) { pending.push(c); continue; }
    if (!validLabel(c.observed) || !validLabel(c.source)) throw new Error("An observed outcome requires a short label and an evidence source.");
    evidence.push({ check: c.name, observed: c.observed, source: c.source });
    rows.forEach((row, i) => row[c.predictions[i] === c.observed ? "matches" : "conflicts"].push(c.name));
  }
  const remaining = rows.map((r, i) => i).filter(i => !rows[i].conflicts.length);
  let best = null, score = 0;
  for (const c of pending) {
    let pairs = 0;
    for (let a = 0; a < remaining.length; a++) for (let b = a + 1; b < remaining.length; b++)
      if (c.predictions[remaining[a]] !== c.predictions[remaining[b]]) pairs++;
    if (pairs > score) { best = c.name; score = pairs; }
  }
  return result({
    status: !remaining.length ? "all_conflict" : remaining.length === 1 ? "one_consistent" : "inconclusive",
    hypotheses: rows, evidence, consistent: remaining.map(i => rows[i].name), next_discriminating_check: best,
  });
}

function pointer(value) {
  if (typeof value !== "string" || value.length > 256 || !value.startsWith("/") || /~(?![01])/.test(value))
    throw new Error("Field selectors must be JSON pointers such as /actual/count.");
  return value.slice(1).split("/").map(k => k.replace(/~1/g, "/").replace(/~0/g, "~"));
}
function lookup(record, keys) {
  let v = record;
  for (const k of keys) {
    if (v === null || typeof v !== "object" || !Object.hasOwn(v, k) ||
        (Array.isArray(v) && !/^(?:0|[1-9]\d*)$/.test(k))) return missing;
    v = v[k];
  }
  return v;
}

async function loadFixture(workspace, path) {
  if (typeof path !== "string" || !/\.json$/i.test(path)) throw new Error("fixture_path must name a workspace JSON fixture.");
  const file = await openWorkspaceFile(workspace, path);
  try {
    const atStart = await file.stat();
    if (atStart.size > MAX_BYTES) throw new Error("Fixture exceeds 1 MiB; select a smaller set of test cases.");
    const buf = Buffer.alloc(atStart.size);
    for (let i = 0; i < buf.length;) {
      const { bytesRead } = await file.read(buf, i, buf.length - i, i);
      if (!bytesRead) throw new Error("Fixture changed during inspection.");
      i += bytesRead;
    }
    const now = await file.stat();
    if (atStart.size !== now.size || atStart.mtimeMs !== now.mtimeMs) throw new Error("Fixture changed during inspection.");
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf)); }
    catch { throw new Error("Fixture must contain valid UTF-8 JSON."); }
  } finally { await file.close(); }
}

async function searchCases(workspace, { cases, fixture_path, left = "/actual", right = "/expected", relation = "equals" } = {}) {
  if ((cases === undefined) === (fixture_path === undefined)) throw new Error("Supply exactly one of cases or fixture_path.");
  if (!ops.includes(relation)) throw new Error("Unsupported relation.");
  const a = pointer(left), b = pointer(right);
  const records = cases === undefined ? await loadFixture(workspace, fixture_path) : cases;
  if (!list(records, 1, MAX_CASES)) throw new Error("Expected a JSON array with 1–4096 test cases.");
  if (cases !== undefined && Buffer.byteLength(JSON.stringify(cases)) > MAX_BYTES) throw new Error("Inline cases exceed 1 MiB.");
  let checked = 0, uncheckable = 0;
  const base = { source: fixture_path ?? "inline", left, relation, right, total: records.length };
  for (const [i, record] of records.entries()) {
    const x = lookup(record, a), y = lookup(record, b);
    if (x === missing || y === missing ||
        ((relation === "at_most" || relation === "at_least") && !(Number.isFinite(x) && Number.isFinite(y)))) {
      uncheckable++; continue;
    }
    checked++;
    const ok = relation === "at_most" ? x <= y : relation === "at_least" ? x >= y :
      isDeepStrictEqual(x, y) === (relation === "equals");
    // A row index is enough to reproduce the witness without copying fixture values to chat.
    if (!ok) return result({ ...base, status: "counterexample", case_number: i + 1, checked, uncheckable });
  }
  return result({ ...base, status: uncheckable ? "inconclusive" : "none_in_sample", checked, uncheckable });
}

module.exports = function createEvidenceTools({ workspace }) {
  return {
    compare_hypotheses: {
      description: Instructions.tool("compare_hypotheses"),
      annotations: { title: "Compare hypotheses", readOnlyHint: true },
      inputSchema: {
        type: "object", required: ["hypotheses", "checks"], additionalProperties: false, properties: {
          hypotheses: { type: "array", minItems: 2, maxItems: 8, items: label },
          checks: { type: "array", minItems: 1, maxItems: 16, items: {
            type: "object", required: ["name", "predictions"], additionalProperties: false,
            properties: { name: label, predictions: { type: "array", items: label, description: "Outcome labels in hypothesis order." },
              observed: { ...label, description: "Exact observed outcome label; omit for an unrun check." },
              source: { ...label, description: "Test, file:line or observation supporting this outcome." } },
          } },
        },
      },
      execute: async args => compare(args),
    },
    find_counterexample: {
      description: Instructions.tool("find_counterexample"),
      annotations: { title: "Find counterexample", readOnlyHint: true },
      inputSchema: {
        type: "object", additionalProperties: false, properties: {
          cases: { type: "array", minItems: 1, maxItems: MAX_CASES, items: { type: "object" },
            description: "Measured cases (e.g. [{\"actual\":2,\"expected\":3}]); omit if using fixture_path." },
          fixture_path: { type: "string", description: "Alternative to inline cases: workspace-relative JSON array, up to 1 MiB." },
          left: { type: "string", description: "JSON pointer in each case (default /actual)." },
          right: { type: "string", description: "JSON pointer in each case (default /expected)." },
          relation: { type: "string", enum: ops },
        },
      },
      execute: args => searchCases(workspace, args),
    },
  };
};
