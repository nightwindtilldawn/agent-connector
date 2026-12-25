// Small file helpers shared by agents.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { join } from "node:path";

/** The id that clients give a session, as they write it into the names of its folder and its files. */
const ID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const FOLDER_OF = new RegExp(`^(?:[a-z]+-)?(${ID})$`, "i");
const FILE_OF = new RegExp(`(?:^|-)(${ID})\\.`, "i");

/** Whether a folder, or a file, is by its name a session's that is none of these. One that names no id is anybody's. */
function anothers(form: RegExp, name: string, sessions: ReadonlySet<string>): boolean {
  const id = form.exec(name)?.[1].toLowerCase();
  return id !== undefined && ![...sessions].some((session) => session.toLowerCase().includes(id));
}
export const anothersFile = (name: string, sessions: ReadonlySet<string>) => anothers(FILE_OF, name, sessions);

/**
 * Every file under `root` whose name passes `keep`, searched to `depth` levels. With `sessions` (their ids), for a look
 * that has to be quick and sure: a folder that is another session's by its name isn't listed, and one that is there and
 * can't be listed throws, since nobody knows then what is in it.
 */
export function findFiles(root: string, keep: (name: string) => boolean, depth = 6, sessions?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const walk = (dir: string, level: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (sessions && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return; // missing or unreadable: the agent simply has nothing here
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth && !(sessions && anothers(FOLDER_OF, entry.name, sessions))) walk(path, level + 1);
      } else if (entry.isFile() && keep(entry.name)) {
        out.push(path);
      }
    }
  };
  walk(root, 0);
  return out;
}

export function statOrNull(path: string) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** The last `bytes` of a file as text, from its first whole line. Throws when it can't be read. */
export function readTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const text = buf.toString("utf8");
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/**
 * A log kept compressed (.jsonl.zstd). DeepSeek Harness writes even a live
 * session this way, appending one zstd frame per write.
 */
export const isArchive = (path: string) => /\.jsonl\.zstd?$/i.test(path);

/** A log's text, decompressed when it is an archive. */
export function readText(path: string): Buffer {
  const raw = readFileSync(path);
  return isArchive(path) ? zstdFrames(raw) : raw;
}

/**
 * Every frame of a zstd stream, decoded and joined. Node's zstdDecompressSync
 * stops after the first frame, so the frames are found by walking their
 * headers and blocks (RFC 8878 §3.1). A frame cut short at the end (a write in
 * progress) is left for the next read.
 */
export function zstdFrames(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let at = 0;
  while (at + 4 <= buf.length) {
    const magic = buf.readUInt32LE(at);
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      // A skippable frame: magic, 4-byte size, data.
      if (at + 8 > buf.length) break;
      at += 8 + buf.readUInt32LE(at + 4);
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error(`not a zstd frame at byte ${at}`);
    const end = frameEnd(buf, at);
    if (end === undefined) break;
    out.push(zstdDecompressSync(buf.subarray(at, end)));
    at = end;
  }
  return Buffer.concat(out);
}

/** Where the frame at `start` ends, or undefined when the buffer stops first. */
function frameEnd(buf: Buffer, start: number): number | undefined {
  let at = start + 4;
  if (at >= buf.length) return undefined;
  const fhd = buf[at++];
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictBytes = [0, 1, 2, 4][fhd & 3];
  const fcsBytes = [single ? 1 : 0, 2, 4, 8][fcsFlag];
  at += (single ? 0 : 1) + dictBytes + fcsBytes;
  for (;;) {
    if (at + 3 > buf.length) return undefined;
    const h = buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16);
    at += 3;
    const type = (h >> 1) & 3;
    const size = h >>> 3;
    if (type === 3) throw new Error(`bad zstd block at byte ${at - 3}`);
    at += type === 1 ? 1 : size; // an RLE block stores one byte
    if (at > buf.length) return undefined;
    if (h & 1) break; // last block
  }
  at += checksum ? 4 : 0;
  return at <= buf.length ? at : undefined;
}
