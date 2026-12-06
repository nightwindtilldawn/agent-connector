// The coordinator supplies the generated workspace. Session and grant checks run at the
// native permission callback. Only these pre-existing task files can receive an allow.
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

const readable = ["README.md", "dispatcher.mjs", "retry-rules.json"];
const spelling = path => sep === "\\" ? path.replaceAll("/", "\\") : path;

function checkedWorkspace(workspace) {
  return typeof workspace === "string" && basename(workspace) === "workspace" &&
    dirname(dirname(workspace)) === realpathSync.native(tmpdir()) &&
    /^ac-engine-read-[A-Za-z0-9]+$/.test(basename(dirname(workspace))) &&
    realpathSync.native(workspace) === workspace && lstatSync(workspace).isDirectory();
}

export function validateNativeFile(workspace, toolName, input) {
  try {
    if (!checkedWorkspace(workspace)) return null;
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.file_path !== "string") return null;
    // Accept only the literal filename or its absolute workspace spelling, before any normalisation.
    const target = readable.find(name => input.file_path === name || spelling(input.file_path) === join(workspace, name));
    if (!target) return null;
    if (toolName === "Read") {
      if (Object.keys(input).some(key => !["file_path", "offset", "limit"].includes(key))) return null;
      for (const key of ["offset", "limit"]) {
        if (Object.hasOwn(input, key) && (!Number.isSafeInteger(input[key]) || input[key] < (key === "offset" ? 0 : 1))) return null;
      }
    } else if (toolName === "Edit") {
      if (target !== "retry-rules.json" || Object.keys(input).some(key => !["file_path", "old_string", "new_string", "replace_all"].includes(key)) ||
        typeof input.old_string !== "string" || !input.old_string || typeof input.new_string !== "string" ||
        input.old_string.length > 4000 || input.new_string.length > 4000 ||
        (Object.hasOwn(input, "replace_all") && typeof input.replace_all !== "boolean")) return null;
    } else return null;
    const path = join(workspace, target);
    const entry = lstatSync(path);
    return entry.isFile() && entry.nlink === 1 && realpathSync.native(path) === path ? target : null;
  } catch { return null; }
}
