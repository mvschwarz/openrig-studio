#!/usr/bin/env node
// Verify every release file before extracting; serialize settings edits across release and app installs.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createGunzip } from "node:zlib";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const BLOCK = 512;
const decoder = new TextDecoder("utf-8", { fatal: true });
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (b) => decoder.decode(b.subarray(0, b.indexOf(0) < 0 ? b.length : b.indexOf(0)));

function number(field) {
  if (field[0] & 0x80) {
    if (field[0] & 0x40) throw Error("Negative archive number.");
    let n = BigInt(field[0] & 0x7f);
    for (const byte of field.subarray(1)) n = (n << 8n) | BigInt(byte);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("Archive number is too large.");
    return Number(n);
  }
  const value = text(field).trim();
  if (!/^[0-7]*$/.test(value)) throw Error("Invalid archive number.");
  const n = value ? Number.parseInt(value, 8) : 0;
  if (!Number.isSafeInteger(n)) throw Error("Archive number is too large.");
  return n;
}

function safeName(name) {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    path.posix.isAbsolute(name) ||
    /^[A-Za-z]:/.test(name) ||
    name.split("/").includes("..")
  )
    throw Error("Archive path leaves its component.");
  const normalized = path.posix.normalize(name).replace(/\/$/, "");
  if (!normalized || normalized === ".") throw Error("Archive path leaves its component.");
  return normalized;
}

function pax(data) {
  const fields = Object.create(null);
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(32, at);
    const digits = space < 0 ? "" : data.subarray(at, space).toString("ascii");
    const size = Number(digits),
      end = at + size;
    if (
      !/^[0-9]+$/.test(digits) ||
      !Number.isSafeInteger(size) ||
      size <= space - at + 2 ||
      end > data.length ||
      data[end - 1] !== 10
    )
      throw Error("Invalid PAX metadata.");
    const value = decoder.decode(data.subarray(space + 1, end - 1)),
      equals = value.indexOf("=");
    if (equals < 1) throw Error("Invalid PAX metadata.");
    fields[value.slice(0, equals)] = value.slice(equals + 1);
    at = end;
  }
  return fields;
}

class Bytes {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
    this.chunk = Buffer.alloc(0);
    this.at = 0;
  }
  async part(maximum) {
    while (this.at === this.chunk.length) {
      const next = await this.iterator.next();
      if (next.done) return null;
      this.chunk = next.value;
      this.at = 0;
    }
    const part = this.chunk.subarray(this.at, this.at + maximum);
    this.at += part.length;
    return part;
  }
  async read(length, eof = false) {
    const out = Buffer.alloc(length);
    let at = 0;
    while (at < length) {
      const part = await this.part(length - at);
      if (!part) {
        if (!at && eof) return null;
        throw Error("Truncated release archive.");
      }
      part.copy(out, at);
      at += part.length;
    }
    return out;
  }
  async consume(length, visit = () => {}) {
    while (length) {
      const part = await this.part(Math.min(length, 1024 * 1024));
      if (!part) throw Error("Truncated release archive.");
      visit(part);
      length -= part.length;
    }
  }
  async drain() {
    while (await this.part(1024 * 1024)) {
      /* finish gzip CRC validation */
    }
  }
}

async function scan(archive, baseline, openFile = () => null) {
  const source = fs.createReadStream(archive),
    unzip = createGunzip();
  source.on("error", (e) => unzip.destroy(e));
  unzip.on("error", () => source.destroy());
  source.pipe(unzip);
  const reader = new Bytes(unzip),
    names = new Set(),
    normalizedNames = new Set();
  const files = Object.create(null),
    modes = Object.create(null);
  let hadBlock = false;
  let globalPax = Object.create(null),
    nextPax = Object.create(null),
    longName = null;
  try {
    while (true) {
      const header = await reader.read(BLOCK, true);
      if (!header) break;
      hadBlock = true;
      if (header.every((b) => b === 0)) {
        await reader.drain();
        break;
      }
      const checksum = number(header.subarray(148, 156));
      let unsigned = 0,
        signed = 0;
      for (let i = 0; i < BLOCK; i++) {
        const b = i >= 148 && i < 156 ? 32 : header[i];
        unsigned += b;
        signed += b > 127 ? b - 256 : b;
      }
      if (checksum !== unsigned && checksum !== signed)
        throw Error("Invalid archive header checksum.");
      const type = String.fromCharCode(header[156]),
        rawSize = number(header.subarray(124, 136));
      const prefix =
        text(header.subarray(257, 263)) === "ustar" ? text(header.subarray(345, 500)) : "";
      let name = text(header.subarray(0, 100));
      if (prefix) name = prefix + "/" + name;
      if (["x", "g", "L", "K"].includes(type)) {
        if (rawSize > 1024 * 1024) throw Error("Archive metadata is too large.");
        const data = await reader.read(rawSize);
        if (type === "x") nextPax = { ...nextPax, ...pax(data) };
        if (type === "g") globalPax = { ...globalPax, ...pax(data) };
        if (type === "L") longName = text(data);
        await reader.consume((BLOCK - (rawSize % BLOCK)) % BLOCK);
        continue;
      }
      const attributes = { ...globalPax, ...nextPax };
      name = attributes.path ?? longName ?? name;
      nextPax = Object.create(null);
      longName = null;
      if (Object.keys(attributes).some((k) => k.startsWith("GNU.sparse.")))
        throw Error("Sparse archive entries are not supported.");
      if (attributes.size !== undefined && !/^[0-9]+$/.test(attributes.size))
        throw Error("Invalid archive size.");
      const size = attributes.size === undefined ? rawSize : Number(attributes.size);
      if (!Number.isSafeInteger(size) || size < 0) throw Error("Invalid archive size.");
      const normalized = safeName(name);
      if (names.has(name) || normalizedNames.has(normalized))
        throw Error("Duplicate archive entry.");
      names.add(name);
      normalizedNames.add(normalized);
      if (type === "5") {
        await reader.consume(size);
        await reader.consume((BLOCK - (size % BLOCK)) % BLOCK);
        continue;
      }
      if (!["0", "\0", "7"].includes(type) || !Object.hasOwn(baseline, name))
        throw Error("Archive has a link, special or undeclared file.");
      const mode = number(header.subarray(100, 108)) & 0o777;
      const digest = createHash("sha256"),
        output = openFile(name, mode);
      try {
        await reader.consume(size, (chunk) => {
          digest.update(chunk);
          output?.write(chunk);
        });
        const hash = digest.digest("hex");
        if (hash !== baseline[name])
          throw Error("Archive differs from the vendor baseline: " + name);
        files[name] = hash;
        modes[name] = mode;
        output?.finish();
      } finally {
        output?.close();
      }
      await reader.consume((BLOCK - (size % BLOCK)) % BLOCK);
    }
    if (!hadBlock) throw Error("Empty release archive.");
    if (longName !== null || Object.keys(nextPax).length)
      throw Error("Archive metadata has no following entry.");
    if (Object.keys(files).length !== Object.keys(baseline).length)
      throw Error("Archive is missing vendor baseline files.");
    const regular = new Set(Object.keys(files).map(safeName));
    for (const file of regular) {
      let parent = path.posix.dirname(file);
      while (parent !== ".") {
        if (regular.has(parent)) throw Error("Archive file is also a parent directory.");
        parent = path.posix.dirname(parent);
      }
    }
    return { files, modes };
  } finally {
    source.destroy();
    unzip.destroy();
  }
}

export async function artifact(archive, baseline, destination) {
  if (
    !object(baseline) ||
    Object.values(baseline).some((v) => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))
  )
    throw Error("Invalid vendor baseline.");
  const result = await scan(archive, baseline);
  if (!destination) return result;
  const root = path.resolve(destination);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  fs.mkdirSync(root);
  try {
    await scan(archive, baseline, (name, mode) => {
      const file = path.join(root, safeName(name));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, "wx", mode);
      let closed = false;
      return {
        write(chunk) {
          let offset = 0;
          while (offset < chunk.length) offset += fs.writeSync(fd, chunk, offset);
        },
        finish() {
          fs.fchmodSync(fd, mode);
          fs.fsyncSync(fd);
        },
        close() {
          if (!closed) {
            closed = true;
            fs.closeSync(fd);
          }
        },
      };
    });
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return result;
}

export const settingsLockPath = (file) => file + ".lock.d";

function reapSettingsLock(lock) {
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
    if (
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.token !== "string" ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(owner.token)
    )
      return;
    try {
      process.kill(owner.pid, 0);
      return;
    } catch (e) {
      if (e.code !== "ESRCH") return;
    }
    // Retain this nonempty, per-token tombstone. A paused second reclaimer must
    // fail here even after a replacement writer has acquired the live path.
    fs.renameSync(lock, lock + ".reaped-" + owner.token);
  } catch {
    // Missing, unreadable or uncertain ownership never justifies deleting a lock.
  }
}

// Publish ownership atomically; reclaim only a definitively dead process, never on age.
export async function withSettingsLock(file, action, { timeoutMs = 5000 } = {}) {
  const lock = settingsLockPath(file),
    staged = fs.mkdtempSync(lock + ".pending-"),
    token = randomUUID();
  let acquired = false;
  try {
    fs.chmodSync(staged, 0o700);
    fs.writeFileSync(
      path.join(staged, "owner.json"),
      JSON.stringify({ pid: process.pid, token }) + "\n",
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    const until = performance.now() + timeoutMs;
    while (!acquired) {
      try {
        fs.renameSync(staged, lock);
        acquired = true;
      } catch (e) {
        if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e;
        reapSettingsLock(lock);
        if (performance.now() >= until)
          throw Error(
            `studio.json is busy; no field was changed. Inspect ${lock} before retrying.`,
            { cause: e },
          );
        await delay(Math.min(40, Math.max(1, until - performance.now())));
      }
    }
    return await action();
  } finally {
    if (acquired) {
      let own = false;
      try {
        own = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token === token;
      } catch {
        /* preserve uncertain ownership */
      }
      if (own) {
        fs.renameSync(lock, staged);
        fs.rmSync(staged, { recursive: true });
      }
    } else {
      fs.rmSync(staged, { recursive: true, force: true });
    }
  }
}

// Replace only the last matching top-level value,
// preserving unrelated values verbatim (including numbers outside JavaScript's range).
export function replaceSetting(source, name, value) {
  if (!object(JSON.parse(source))) throw Error("Settings text must be a JSON object.");
  const whitespace = () => {
    while (/\s/.test(source[at] ?? "")) at++;
  };
  const stringEnd = (start) => {
    let end = start + 1;
    while (source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
    return end + 1;
  };
  const valueEnd = (start) => {
    if (source[start] === '"') return stringEnd(start);
    let end = start,
      depth = 0;
    while (end < source.length) {
      const char = source[end];
      if (depth === 0 && /[\s,}]/.test(char)) break;
      if (char === '"') {
        end = stringEnd(end);
        continue;
      }
      if (char === "{" || char === "[") depth++;
      if (char === "}" || char === "]") depth--;
      end++;
      if (depth === 0 && (char === "}" || char === "]")) break;
    }
    return end;
  };
  let at = source.indexOf("{") + 1,
    found,
    count = 0;
  whitespace();
  while (source[at] !== "}") {
    const keyEnd = stringEnd(at),
      key = JSON.parse(source.slice(at, keyEnd));
    at = keyEnd;
    whitespace();
    at++;
    whitespace();
    const end = valueEnd(at);
    if (key === name) found = [at, end];
    count++;
    at = end;
    whitespace();
    if (source[at] === ",") {
      at++;
      whitespace();
    }
  }
  const encoded = JSON.stringify(value);
  return found
    ? source.slice(0, found[0]) + encoded + source.slice(found[1])
    : source.slice(0, at) +
        (count ? "," : "") +
        JSON.stringify(name) +
        ":" +
        encoded +
        source.slice(at);
}

export async function mergeAppsRoot(file, request, enable = false) {
  const field = enable ? "app" : "value";
  if (
    !Object.hasOwn(request, "expected") ||
    !Object.hasOwn(request, field) ||
    request[field] === undefined
  )
    throw Error(`Settings operation needs expected and ${field}; no field was changed.`);
  return withSettingsLock(file, () => {
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const source = before === null ? null : decoder.decode(before);
    const data = before === null ? request.initial : JSON.parse(source);
    if (!object(data) || (data.appsRoot ?? null) !== request.expected)
      throw Error("appsRoot changed after planning; no field was changed.");
    if (enable) {
      const apps = Object.hasOwn(data, "apps") ? data.apps : [];
      if (!Array.isArray(apps)) throw Error("apps is not a list; no field was changed.");
      data.apps = apps.includes(request.app) ? apps : [...apps, request.app];
    } else data.appsRoot = request.value;
    const temporary = path.join(path.dirname(file), ".studio-release-config-" + randomUUID());
    const mode = before === null ? 0o600 : fs.statSync(file).mode & 0o777;
    let fd;
    try {
      fd = fs.openSync(temporary, "wx", mode);
      fs.writeFileSync(
        fd,
        source === null
          ? JSON.stringify(data, null, 2) + "\n"
          : replaceSetting(
              source,
              enable ? "apps" : "appsRoot",
              enable ? data.apps : data.appsRoot,
            ),
      );
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      const now = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (before === null ? now !== null : now === null || !before.equals(now))
        throw Error("studio.json changed concurrently; no field was changed.");
      fs.renameSync(temporary, file);
      if (process.platform !== "win32") {
        const dir = fs.openSync(path.dirname(file), "r");
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(temporary, { force: true });
    }
    return {
      field: enable ? "apps" : "appsRoot",
      changed: true,
      apps: Array.isArray(data.apps) ? data.apps.length : 0,
    };
  });
}

export async function main(args, request) {
  if (!object(request)) throw Error("Release helper needs a JSON request object.");
  if (!args[0] || args.length !== (["--apps-root", "--enable-app"].includes(args[0]) ? 2 : 1))
    throw Error("Expected one archive path, or a settings operation and configuration path.");
  if (["--apps-root", "--enable-app"].includes(args[0]))
    return mergeAppsRoot(args[1], request, args[0] === "--enable-app");
  return artifact(args[0], request.baseline, request.destination);
}

function isMain() {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}
if (isMain()) {
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(
      JSON.stringify(await main(process.argv.slice(2), JSON.parse(input))) + "\n",
    );
  } catch (e) {
    process.stderr.write(e.message + "\n");
    process.exitCode = 1;
  }
}
