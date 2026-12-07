"use strict";

/**
 * Tool `diagnostics` untuk agent: error dan peringatan dari language server untuk satu file.
 *
 * Sebelum ini LspManager hanya mengisi konteks prompt; agent tidak punya cara menanyakan
 * "apakah file yang baru kuedit masih valid?" selain menjalankan tsc/pyright sendiri lewat
 * shell. Tool ini membuat pemeriksaan itu murah (sub-detik, tanpa proses baru), sehingga
 * lebih sering dilakukan — dan hasilnya dihitung sebagai bukti oleh penegak todo.
 *
 * Jujur saat tidak bisa: tanpa server untuk bahasa itu, jawabannya "tidak tersedia, pakai
 * compiler/linter lewat shell", bukan "tidak ada error".
 */

const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
const Instructions = require("./agent-instructions");

const SEVERITY = { 1: "error", 2: "warning", 3: "info", 4: "hint" };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function text(t, structured) {
  const out = { content: [{ type: "text", text: t }] };
  if (structured) out.structuredContent = structured;
  return out;
}

function formatDiagnostic(d) {
  const r = d && d.range && d.range.start ? d.range.start : null;
  const where = r ? ":" + ((r.line | 0) + 1) + ":" + ((r.character | 0) + 1) : "";
  const sev = SEVERITY[d && d.severity] || "info";
  const code = d && d.code != null ? " [" + d.code + "]" : "";
  return where + " " + sev + code + ": " + String((d && d.message) || "").replace(/\s+/g, " ").trim();
}

function relativeFile(root, abs) {
  const rel = path.relative(root, abs);
  return rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
    ? rel.split(path.sep).join("/") : "";
}

// Check both the name and its resolved target. An unsaved, open document may
// have no disk entry; in that case verify its nearest existing ancestor.
function referenceFile(lsp, realRoot, rel) {
  const abs = path.resolve(lsp.workspace, rel);
  if (!relativeFile(lsp.workspace, abs)) throw new Error("path must be inside the workspace");
  let probe = abs;
  while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
    if (probe === lsp.workspace) throw new Error("Workspace not found");
    probe = path.dirname(probe);
  }
  const real = fs.realpathSync(probe);
  if (real !== realRoot && !relativeFile(realRoot, real)) throw new Error("path resolves outside the workspace");
  const stat = fs.statSync(real);
  if (probe === abs ? !stat.isFile() : !stat.isDirectory()) throw new Error("path must be a workspace file");
  const resolved = path.join(real, path.relative(probe, abs));
  const canonical = relativeFile(realRoot, resolved);
  if (!canonical || canonical.includes("\\")) throw new Error("path is not representable as a workspace file");
  const key = lsp.documents.has(rel) ? rel : canonical;
  if (abs !== probe && !lsp.documents.has(key)) throw new Error("File not found in workspace");
  return { rel: key, abs: resolved };
}

function referenceLocations(lsp, realRoot, list, max) {
  const references = [];
  const paths = new Map(), seen = new Set();
  for (const loc of list) {
    const start = loc && loc.range && loc.range.start;
    if (!start || !Number.isSafeInteger(start.line) || start.line < 0 ||
        !Number.isSafeInteger(start.character) || start.character < 0 || typeof loc.uri !== "string") continue;
    let rel = paths.get(loc.uri);
    if (rel === undefined) {
      try {
        const abs = fileURLToPath(loc.uri);
        rel = relativeFile(lsp.workspace, abs) || relativeFile(realRoot, abs);
        if (rel && !rel.includes("\\")) rel = referenceFile(lsp, realRoot, rel).rel;
        else rel = "";
      } catch (e) { rel = ""; }
      paths.set(loc.uri, rel);
    }
    if (!rel) continue;
    const key = JSON.stringify([rel, start.line, start.character]);
    if (seen.has(key)) continue;
    if (references.length === max) return { references, truncated: true };
    seen.add(key);
    references.push({ path: rel, line: start.line + 1, column: start.character + 1 });
  }
  return { references, truncated: false };
}

function createFindReferences(lsp) {
  // Only serialize requests sharing a document: one lookup must not close a
  // temporarily opened disk file while another is still querying it.
  const pending = new Map();
  return {
    description: Instructions.tool("find_references"),
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        line: { type: "integer", minimum: 1, description: "1-based line of the symbol" },
        column: { type: "integer", minimum: 1, description: "1-based UTF-16 column of the symbol" },
        max: { type: "integer", minimum: 1, maximum: 200, description: "Maximum locations to return (default 50)" },
      },
      required: ["path", "line", "column"],
    },
    annotations: { title: "Find references", readOnlyHint: true },
    execute: async ({ path: input, line, column, max = 50 } = {}) => {
      if (typeof input !== "string" || !input || input.includes("\0") || path.win32.isAbsolute(input) ||
          /^[a-z]:/i.test(input) || input.split(/[/\\]/).includes("..")) throw new Error("path must be workspace-relative without '..'");
      if (![line, column].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error("line and column must be positive 1-based integers");
      if (!Number.isSafeInteger(max) || max < 1 || max > 200) throw new Error("max must be an integer from 1 to 200");
      const realRoot = fs.realpathSync(lsp.workspace);
      const name = path.posix.normalize(input.replace(/\\/g, "/"));
      const file = referenceFile(lsp, realRoot, name);
      const run = async () => {
        // Recheck after a queued lookup: the file or an intervening symlink may have changed.
        const { rel, abs } = referenceFile(lsp, realRoot, name);
        if (abs !== file.abs) throw new Error("path changed during lookup; retry with the current path");
        const base = { path: rel, line, column };
        const unavailable = (hint) => text("Semantic references unavailable for " + rel + ". " +
          (hint || "Use grep for text matches; those are not symbol references."), {
          ...base, available: false, source: "unavailable", references: [], truncated: false,
        });
        if (!lsp.profileKey(rel)) return unavailable();
        const open = lsp.documents.get(rel);
        const content = open ? open.text : fs.readFileSync(abs, "utf8");
        const row = content.split(/\r\n|\r|\n/)[line - 1];
        if (row === undefined || column > row.length + 1) throw new Error("line or column is outside the document");
        let document = open, version = open && open.version;
        try {
          if (!open) {
            const opening = lsp.didOpen(rel, content);
            document = lsp.documents.get(rel);
            version = document && document.version;
            if (!await opening) return unavailable();
          }
          const list = await lsp.semanticReferences(rel, { line: line - 1, character: column - 1 });
          if (!document || lsp.documents.get(rel) !== document || document.version !== version) {
            return unavailable("The document changed during lookup; retry at its current position.");
          }
          if (list === null) return unavailable();
          const result = referenceLocations(lsp, realRoot, list, max);
          const lines = result.references.map((r) => r.path + ":" + r.line + ":" + r.column);
          const summary = lines.length ? "Semantic references in this workspace" + (result.truncated ? " (truncated)" : "") + ":"
            : list.length ? "The language server returned no usable workspace locations."
              : "No semantic references in this workspace were returned.";
          return text([summary].concat(lines).join("\n"), { ...base, available: true, source: "lsp", ...result });
        } catch (e) { return unavailable(); }
        finally {
          // An editor open replaces the object; an edit advances its version.
          if (!open && document && lsp.documents.get(rel) === document && document.version === version) await lsp.didClose(rel);
        }
      };
      const request = (pending.get(file.abs) || Promise.resolve()).then(run);
      const settled = request.catch(() => {});
      pending.set(file.abs, settled);
      try { return await request; }
      finally { if (pending.get(file.abs) === settled) pending.delete(file.abs); }
    },
  };
}

function createLspTools(lsp, options) {
  if (!lsp) return {};
  options = options || {};
  const waitMs = Math.max(500, Number(options.waitMs) || 4000);
  return {
    find_references: createFindReferences(lsp),
    diagnostics: {
      description: Instructions.tool("diagnostics"),
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative path of the file to check" },
          max: { type: "integer", minimum: 1, maximum: 200, description: "Maximum diagnostics to return (default 50)" },
        },
        required: ["path"],
      },
      annotations: { title: "Diagnostics", readOnlyHint: true },
      execute: async (args) => {
        args = args || {};
        const rel = lsp.normalize(args.path);
        if (!rel) throw new Error("path must be a file inside the workspace");
        const key = lsp.profileKey(rel);
        if (!key) {
          return text("No language server is configured for " + rel + " (supported: JavaScript/TypeScript, Python, Go, Rust). " +
            "Run the language's compiler, linter, or test via shell to check this file.", { path: rel, available: false, diagnostics: [] });
        }
        const abs = lsp.absolute(rel);
        let content;
        try { content = fs.readFileSync(abs, "utf8"); }
        catch (e) { throw new Error("Cannot read " + rel + ": " + (e && e.message)); }
        const startedAt = Date.now();
        // didOpen mengirim didChange bila dokumen sudah terbuka: server selalu melihat isi
        // terbaru dari disk, bukan versi yang diingat dari pembukaan sebelumnya.
        let ok = false;
        try { ok = await lsp.didOpen(rel, content); } catch (e) { ok = false; }
        if (!ok) {
          const st = (lsp.status().servers || {})[key] || {};
          const why = st.error || (st.status === "failed" ? "the server failed to start" : "the server is not installed or not running");
          return text("The " + key + " language server is unavailable (" + why + "). " +
            "Run the compiler, linter, or test via shell to check " + rel + " instead.", { path: rel, available: false, diagnostics: [] });
        }
        // Tunggu publishDiagnostics yang lebih baru dari permintaan ini. Server mengirim
        // daftar kosong saat file bersih, jadi "tidak ada entri baru" berarti server lambat.
        let entry = null;
        const deadline = startedAt + waitMs;
        while (Date.now() < deadline) {
          entry = lsp.diagnosticsCache.get(rel) || null;
          if (entry && entry.updatedAt >= startedAt) break;
          await sleep(80);
        }
        const fresh = !!(entry && entry.updatedAt >= startedAt);
        const list = entry && Array.isArray(entry.diagnostics) ? entry.diagnostics : [];
        const max = Math.max(1, Math.min(200, parseInt(args.max, 10) || 50));
        const errors = list.filter((d) => d && d.severity === 1).length;
        const warnings = list.filter((d) => d && d.severity === 2).length;
        const head = rel + ": " + (list.length ? errors + " error(s), " + warnings + " warning(s)" + (list.length - errors - warnings ? ", " + (list.length - errors - warnings) + " other" : "") : "no diagnostics") +
          (fresh ? "" : (entry ? " (cached result; the server did not respond within " + Math.round(waitMs / 1000) + "s)" : " (no result from the server within " + Math.round(waitMs / 1000) + "s)"));
        const lines = list.slice(0, max).map((d) => "  " + rel + formatDiagnostic(d));
        if (list.length > max) lines.push("  \u2026 " + (list.length - max) + " more");
        return text([head].concat(lines).join("\n"), {
          path: rel, available: true, fresh, errors, warnings,
          diagnostics: list.slice(0, max).map((d) => ({
            severity: SEVERITY[d && d.severity] || "info", message: d && d.message, code: d && d.code,
            line: d && d.range && d.range.start ? (d.range.start.line | 0) + 1 : null,
            character: d && d.range && d.range.start ? (d.range.start.character | 0) + 1 : null,
          })),
        });
      },
    },
  };
}

module.exports = createLspTools;
