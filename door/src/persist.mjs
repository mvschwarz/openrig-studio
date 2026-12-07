// Keeping the issuer's signing keys across a door restart. The verifier holds its keys in memory; this wraps its fetchImpl so every good key
// set is also written to a file beside the door's config (0600, replaced atomically), and a fetch that fails (the issuer unreachable, or an
// error status) is answered from that file while it is younger than a pass can live. So someone already signed in keeps working, for their
// pass's remaining life, through a door restart during an issuer outage. The per-person statements persist the same way (subject-state's
// own persistFile). A newer key set always replaces the file; a stale file is never served.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PASS_MAX_SECONDS } from "@openrig/studio/lib/signed-pass/verifier.mjs";

export const KEYS_KEEP_MS = PASS_MAX_SECONDS * 1000;

/** The kept copy, or null: a regular file of ours (never a link), younger than maxAgeMs, holding a key set. */
// Held to subject-state's persistFile standard (as lib/signed-pass/kept-keys.mjs, which this moves to once the door depends on a
// @openrig/studio that ships it): this user's own private regular file, no group or other bits; an unpredictable temporary name created
// exclusively.
export function readKept(file, { now = Date.now(), maxAgeMs = KEYS_KEEP_MS } = {}) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0 || st.size > 256 * 1024) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!j || typeof j.at !== "number" || now - j.at > maxAgeMs || now < j.at - 60_000) return null;
    return j.body && Array.isArray(j.body.keys) && j.body.keys.length ? j.body : null;
  } catch { return null; }
}
export function writeKept(file, body, now = Date.now()) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ at: now, body }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch { try { fs.unlinkSync(tmp); } catch {} }
}

/**
 * A fetchImpl for createPassVerifier that keeps its key set. @param {string} file an absolute path
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, maxAgeMs?: number }} [o]
 */
export function keptKeysFetch(file, { fetchImpl = fetch, now = () => Date.now(), maxAgeMs = KEYS_KEEP_MS } = {}) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("the keys file must be an absolute path");
  const kept = () => {
    const body = readKept(file, { now: now(), maxAgeMs });
    return body ? new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "x-openrig-kept-keys": "1" } }) : null;   // marked: a verifier that reads it keeps the fetch "failed"
  };
  return async (url, init) => {
    let r;
    try { r = await fetchImpl(url, init); } catch (e) { const k = kept(); if (k) return k; throw e; }
    if (!r.ok) return kept() ?? r;
    let body;
    try { body = await r.json(); } catch { return kept() ?? new Response("", { status: 502 }); }
    if (body && Array.isArray(body.keys) && body.keys.length) writeKept(file, body, now());
    return new Response(JSON.stringify(body), { status: r.status, headers: { "content-type": "application/json" } });
  };
}
