"use strict";

const fs = require("node:fs");
const path = require("node:path");

class WorkspaceReadError extends Error {}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// Return a verified descriptor, not a path to reopen after validation.
async function openWorkspaceFile(workspace, rel) {
  if (typeof rel !== "string" || !rel || rel.length > 4096 || /[\0:]/.test(rel) ||
      path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
    throw new WorkspaceReadError("Expected a workspace-relative file path without traversal.");
  }
  try {
    const root = await fs.promises.realpath(workspace);
    const file = await fs.promises.realpath(path.join(root, rel));
    if (!inside(root, file)) throw new WorkspaceReadError("Path resolves outside the workspace.");
    const expected = await fs.promises.stat(file, { bigint: true });
    if (!expected.isFile()) throw new WorkspaceReadError("Expected a regular file.");
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      const opened = await fs.promises.realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : file);
      if (!stat.isFile() || !inside(root, opened) || expected.dev !== stat.dev || expected.ino !== stat.ino) {
        throw new WorkspaceReadError("File changed or resolves outside the workspace.");
      }
      return handle;
    } catch (e) {
      await handle.close();
      throw e;
    }
  } catch (e) {
    if (e instanceof WorkspaceReadError) throw e;
    throw new WorkspaceReadError("Cannot read the workspace file.");
  }
}

module.exports = { openWorkspaceFile, WorkspaceReadError };
