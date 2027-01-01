// A desktop grant is a fixed list of individual text files. The SDK gets no directory
// access. Reopen the named file only after approval and verify its identity again.
import { closeSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FileCall } from "./claude-messages.ts";

const unavailable = () => Error("Project file unavailable or changed.");
const safe = (text: string) => !/[\0\p{Cs}]/u.test(text) && !/sk-ant-/i.test(text) && Buffer.byteLength(text) <= 4096;
export function conversationProject(directory: string, allow: readonly string[]) {
  const root = resolve(directory);
  const pin = (file: string) => {
    const s = lstatSync(file, { bigint: true });
    if (realpathSync.native(file) !== file || s.isSymbolicLink() || (file === root ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n)) throw unavailable();
    return s;
  };
  const folder = pin(root);
  const same = (a: typeof folder, b: typeof folder) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
  const files = new Map(
    allow.map((name) => {
      if (!/^[A-Za-z0-9_-]{1,64}\.(txt|md)$/.test(name)) throw unavailable();
      return [name, pin(join(root, name))] as const;
    }),
  );
  return {
    files: [...files.keys()],
    prepare(input: FileCall) {
      const call = Object.freeze({ ...input });
      const initial = files.get(call.path);
      if (!initial || (call.name !== "read" && call.name !== "edit")) throw unavailable();
      if (call.name === "edit" && (!call.oldText || !safe(call.oldText) || !safe(call.newText))) throw unavailable();
      const path = join(root, call.path);
      const checked = () => {
        if (!same(folder, pin(root))) throw unavailable();
        const s = pin(path);
        if (!same(initial, s) || s.size > 4096n) throw unavailable();
        return s;
      };
      const before = checked();
      let spent = false;
      return () => {
        if (spent) throw unavailable();
        spent = true;
        checked();
        const fd = openSync(path, call.name === "edit" ? "r+" : "r");
        try {
          const validate = () => {
            const s = fstatSync(fd, { bigint: true });
            if (!same(checked(), s) || s.nlink !== 1n || s.size !== before.size || s.ctimeNs !== before.ctimeNs || s.mtimeNs !== before.mtimeNs)
              throw unavailable();
          };
          validate();
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
          if (!safe(text)) throw unavailable();
          validate();
          if (call.name === "read") return text;
          const offset = text.indexOf(call.oldText);
          if (offset < 0 || text.lastIndexOf(call.oldText) !== offset) throw unavailable();
          const next = text.slice(0, offset) + call.newText + text.slice(offset + call.oldText.length);
          if (!safe(next)) throw unavailable();
          const data = Buffer.from(next);
          if (writeSync(fd, data, 0, data.length, 0) !== data.length) throw unavailable();
          ftruncateSync(fd, data.length);
          fsyncSync(fd);
          return "Edited " + call.path;
        } finally {
          closeSync(fd);
        }
      };
    },
  };
}
