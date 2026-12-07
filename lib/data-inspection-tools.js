"use strict";

const path = require("node:path");
const Instructions = require("./agent-instructions");
const { openWorkspaceFile, WorkspaceReadError } = require("./workspace-reader");

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_CHARS = 256 * 1024;
const MAX_RECORDS = 250000;
const MAX_FIELDS = 48;
const MAX_NAME_CHARS = 96;
const MAX_ISSUES = 10;

class InspectionError extends Error {}
class ScanLimit extends Error {}

function issue(s, reason, location) {
  s.issue_count++;
  if (s.issues.length < MAX_ISSUES) s.issues.push({ reason, ...location });
}

function nextRecord(s) {
  if (s.record_count >= MAX_RECORDS) throw new ScanLimit(`Record limit (${MAX_RECORDS}) reached.`);
  return ++s.record_count;
}

function malformed(s, reason, location) {
  s.malformed_records++;
  issue(s, reason, { record: s.record_count, ...location });
}

function field(name) {
  return { name, present: 0, types: {} };
}

function observe(f, type) {
  f.present++;
  f.types[type] = (f.types[type] || 0) + 1;
}

function jsonRecords(s) {
  const byName = new Map();
  return (text, line) => {
    nextRecord(s);
    let value;
    try { value = JSON.parse(text); }
    catch (e) {
      // V8 syntax errors sometimes quote the source. Extract only a numeric location.
      const m = / at position \d+ \(line (\d+) column \d+\)$/.exec(e.message);
      return malformed(s, "Invalid JSON syntax.", m ? { line, error_line: line + Number(m[1]) - 1 } : { line });
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return malformed(s, "Expected an object record.", { line });
    }
    s.valid_records++;
    for (const name of Object.keys(value)) {
      let f = byName.get(name);
      if (!f) {
        if (byName.size === MAX_FIELDS || name.length > MAX_NAME_CHARS) { s.fields_truncated = true; continue; }
        f = field(name);
        byName.set(name, f);
        s.fields.push(f);
      }
      const v = value[name];
      observe(f, v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
    }
  };
}

// Find top-level item boundaries only; JSON.parse validates each item. A byte-limited
// array prefix can still yield completed records without inventing an EOF syntax error.
function jsonDocument(text, eof, s, record) {
  const start = text.search(/[^ \r\n\t]/);
  function newlines(str) {
    let count = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === "\n" || (str[i] === "\r" && str[i + 1] !== "\n")) count++;
    }
    return count;
  }
  if (start < 0) { if (eof) issue(s, "Empty JSON document.", { line: 1 }); return; }
  let line = 1 + newlines(text.slice(0, start));
  if (text[start] !== "[") {
    if (eof) record(text.slice(start), line);
    return;
  }
  let begin = -1, firstLine = line, depth = 0, quoted = false, escaped = false, afterComma = false;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (!quoted && !depth && (c === "," || c === "]")) {
      if (begin !== -1 || c === ",") record(begin === -1 ? "" : text.slice(begin, i), begin === -1 ? line : firstLine);
      else if (afterComma) issue(s, "Trailing comma in JSON array.", { line });
      if (c === "]") {
        const tail = text.slice(i + 1);
        const junk = tail.search(/[^ \r\n\t]/);
        if (junk >= 0) issue(s, "Unexpected content after JSON array.", { line: line + newlines(tail.slice(0, junk)) });
        return;
      }
      begin = -1;
      afterComma = true;
      continue;
    }
    if (begin === -1 && c !== " " && c !== "\n" && c !== "\r" && c !== "\t") { begin = i; firstLine = line; }
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && depth > 0) depth--;
    if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line++;
  }
  if (eof) {
    if (begin !== -1) record(text.slice(begin), firstLine);
    issue(s, "Missing closing bracket for JSON array.", { line });
  }
}

function csvType(value) {
  const v = value.trim();
  if (!v) return "empty";
  if (/^null$/i.test(v)) return "null";
  if (/^(true|false)$/i.test(v)) return "boolean";
  return /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v) ? "number" : "string";
}

function csvRecords(s, hasHeader) {
  s.has_header = hasHeader;
  s.column_count = null;
  let cells = [], cell = "", width = 0, state = "start", reason = "", firstLine = 1, chars = 0;
  function endCell() {
    if (width < MAX_FIELDS) cells.push(cell);
    width++;
    cell = "";
    state = "start";
  }
  function endRecord(endLine) {
    endCell();
    const header = s.column_count === null && hasHeader;
    if (header && reason) {
      issue(s, reason, { header: true, line: firstLine, end_line: endLine });
      throw new ScanLimit("Malformed CSV header; schema unavailable.");
    }
    if (s.column_count === null && !reason) {
      s.column_count = width;
      s.fields_truncated = width > MAX_FIELDS;
      for (let i = 0; i < cells.length; i++) {
        const name = header ? cells[i] : `column_${i + 1}`;
        if (name.length > MAX_NAME_CHARS) s.fields_truncated = true;
        s.fields.push(field(name.length > MAX_NAME_CHARS ? null : name));
      }
    }
    if (!header) {
      nextRecord(s);
      if (reason || width !== s.column_count) {
        malformed(s, reason || "Unexpected CSV column count.", { line: firstLine, end_line: endLine, columns: width });
      } else {
        s.valid_records++;
        cells.forEach((v, i) => observe(s.fields[i], csvType(v)));
      }
    }
    cells = []; width = 0; chars = 0; reason = "";
  }
  return {
    line(text, n) {
      if (!chars && !text.length) return;
      if (!chars) firstLine = n;
      chars += text.length + 1;
      if (chars > MAX_RECORD_CHARS) throw new ScanLimit("CSV record length limit reached.");
      for (const c of text) {
        if (state === "quoted") {
          if (c === '"') state = "closed";
          else if (width < MAX_FIELDS) cell += c;
        } else if (c === ",") endCell();
        else if (c === '"' && (state === "start" || state === "closed")) {
          if (state === "closed" && width < MAX_FIELDS) cell += '"';
          state = "quoted";
        } else {
          if (c === '"' || state === "closed") reason = "Invalid CSV quoting.";
          state = "plain";
          if (width < MAX_FIELDS) cell += c;
        }
      }
      if (state !== "quoted") endRecord(n);
      else if (width < MAX_FIELDS) cell += "\n";
    },
    finish(n) {
      if (state === "quoted") { reason = "Unclosed quoted CSV field."; endRecord(n); }
    },
  };
}

function lines(reader) {
  let carry = "", n = 0, previousCR = false;
  return {
    push(text) {
      if (!text.length) return;
      if (previousCR && text[0] === "\n") text = text.slice(1);
      previousCR = text.endsWith("\r");
      const breaks = /\r\n|[\r\n]/g;
      let start = 0, m;
      function append(end) {
        if (carry.length + end - start > MAX_RECORD_CHARS) throw new ScanLimit("Physical line length limit reached.");
        carry += text.slice(start, end);
      }
      while ((m = breaks.exec(text))) {
        append(m.index);
        reader.line(carry, ++n);
        carry = ""; start = breaks.lastIndex;
      }
      append(text.length);
    },
    finish() {
      if (carry.length) reader.line(carry, ++n);
      if (reader.finish) reader.finish(n);
    },
  };
}

async function inspect(handle, format, maxBytes, hasHeader) {
  const stat = await handle.stat();
  const cap = format === "json" ? Math.min(MAX_JSON_BYTES, maxBytes) : maxBytes;
  const end = Math.min(cap, stat.size);
  const s = {
    format, size_bytes: stat.size, bytes_read: 0, truncated: false, record_count: 0,
    valid_records: 0, malformed_records: 0, fields: [], fields_truncated: false, issues: [], issue_count: 0,
  };
  const record = jsonRecords(s);
  const input = format === "csv" ? lines(csvRecords(s, hasHeader)) :
    format === "jsonl" ? lines({ line: (text, n) => { if (!/^[ \t]*$/.test(text)) record(text, n); } }) : null;
  let document = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function feed(buffer) {
    let text;
    try { text = decoder.decode(buffer, { stream: !!buffer }); }
    catch { throw new InspectionError("Expected UTF-8 encoded data."); }
    if (input) input.push(text);
    else document += text;
  }
  try {
    const block = Buffer.allocUnsafe(64 * 1024);
    while (s.bytes_read < end) {
      const { bytesRead } = await handle.read(block, 0, Math.min(block.length, end - s.bytes_read), s.bytes_read);
      if (!bytesRead) throw new ScanLimit("File changed during inspection.");
      s.bytes_read += bytesRead;
      feed(block.subarray(0, bytesRead));
    }
    const eof = s.bytes_read === stat.size;
    if (eof) feed();
    if (format === "json") jsonDocument(document, eof, s, record);
    else if (eof) input.finish();
    if (!eof) throw new ScanLimit(`Byte limit (${cap}) reached; counts cover completed records only.`);
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new ScanLimit("File changed during inspection.");
  } catch (e) {
    if (!(e instanceof ScanLimit)) throw e;
    s.truncated = true;
    s.truncation_reason = e.message;
  }
  return { content: [{ type: "text", text: JSON.stringify(s) }], structuredContent: s };
}

function createDataInspectionTools({ workspace }) {
  if (!workspace) throw new InspectionError("A workspace is required.");
  return {
    inspect_data_file: {
      description: Instructions.tool("inspect_data_file"),
      inputSchema: {
        type: "object", required: ["path"], additionalProperties: false,
        properties: {
          path: { type: "string", description: "Workspace-relative UTF-8 CSV, JSON, JSONL or NDJSON file." },
          format: { type: "string", enum: ["csv", "json", "jsonl"], description: "By default, use the file extension." },
          has_header: { type: "boolean", description: "CSV: treat the first nonblank record as field names (default true). Set false for headerless data." },
          max_bytes: { type: "integer", minimum: 1, maximum: MAX_BYTES, description: "Maximum bytes to inspect; JSON also has a 2 MiB limit." },
        },
      },
      annotations: { title: "Inspect data file", readOnlyHint: true },
      async execute(args = {}) {
        const rel = args.path;
        if (typeof rel !== "string") throw new InspectionError("Expected a workspace-relative file path.");
        const ext = path.extname(rel).slice(1).toLowerCase();
        const format = args.format ?? (ext === "ndjson" ? "jsonl" : ext);
        if (!["csv", "json", "jsonl"].includes(format)) throw new InspectionError("Expected CSV, JSON or JSONL format.");
        const cap = args.max_bytes ?? MAX_BYTES;
        if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_BYTES) throw new InspectionError("Invalid byte limit.");
        if (args.has_header !== undefined && typeof args.has_header !== "boolean") throw new InspectionError("Invalid has_header flag.");
        try {
          const handle = await openWorkspaceFile(workspace, rel);
          try { return await inspect(handle, format, cap, args.has_header !== false); }
          finally { await handle.close(); }
        } catch (e) {
          if (e instanceof InspectionError || e instanceof WorkspaceReadError) throw e;
          throw new InspectionError("Cannot read the workspace file.");
        }
      },
    },
  };
}

module.exports = createDataInspectionTools;
module.exports.createDataInspectionTools = createDataInspectionTools;
