// Keeping the issuer's pass-signing keys across a restart (opt-in). The verifier holds its keys in memory; keptKeysFetch wraps its fetchImpl
// so every good key set is also written to a private file, and a keys fetch that fails (the issuer unreachable, or an error status) is
// answered from that file while it is younger than a pass can live. Paired with subject-state's persistFile, someone already signed in keeps
// working, for their pass's remaining life, through a restart during an issuer outage. A newer key set always replaces the file, the live
// set always wins when the issuer answers, and a stale file is never served.
//
// The file is held to the same standard as subject-state's persistFile: written to an unpredictable temporary name with exclusive create
// and mode 0600, then renamed into place; read back only as this user's own regular file (never a link) with no group or other
// permission bits, at most KEYS_FILE_MAX bytes. Anything else is ignored, as if there were no file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PASS_MAX_SECONDS, KEPT_KEYS_HEADER } from "./verifier.mjs";

export const KEYS_KEEP_MS = PASS_MAX_SECONDS * 1000;
export const KEYS_FILE_MAX = 256 * 1024;

const ownPrivateFile = (st) =>
  st.isFile() &&
  (typeof process.getuid !== "function" || st.uid === process.getuid()) &&
  (st.mode & 0o077) === 0 &&
  st.size <= KEYS_FILE_MAX;

/** The kept key set, or null: this user's own private regular file, younger than maxAgeMs, holding a non-empty key set. */
export function readKept(file, { now = Date.now(), maxAgeMs = KEYS_KEEP_MS } = {}) {
  try {
    if (!ownPrivateFile(fs.lstatSync(file))) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || typeof j.at !== "number" || now - j.at > maxAgeMs || now < j.at - 60_000) return null;
    return j.body && Array.isArray(j.body.keys) && j.body.keys.length ? j.body : null;
  } catch {
    return null;
  }
}

/** Writes the key set atomically (exclusive-create temporary file, 0600, then rename). A failure leaves no temporary file behind. */
export function writeKept(file, body, now = Date.now()) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ at: now, body }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return false;
  }
}

/**
 * A fetchImpl for createPassVerifier that keeps its key set. @param {string} file an absolute path, in a folder only this user can write
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, maxAgeMs?: number }} [o]
 */
export function keptKeysFetch(
  file,
  { fetchImpl = fetch, now = () => Date.now(), maxAgeMs = KEYS_KEEP_MS } = {},
) {
  if (typeof file !== "string" || !path.isAbsolute(file))
    throw new Error("the keys file must be an absolute path");
  const kept = () => {
    const body = readKept(file, { now: now(), maxAgeMs });
    return body
      ? new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json", [KEPT_KEYS_HEADER]: "1" },
        })
      : null;
  };
  return async (url, init) => {
    let r;
    try {
      r = await fetchImpl(url, init);
    } catch (e) {
      const k = kept();
      if (k) return k;
      throw e;
    }
    if (!r.ok) return kept() ?? r;
    let body;
    try {
      body = await r.json();
    } catch {
      return kept() ?? new Response("", { status: 502 });
    }
    if (body && Array.isArray(body.keys) && body.keys.length) writeKept(file, body, now());
    return new Response(JSON.stringify(body), {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  };
}
