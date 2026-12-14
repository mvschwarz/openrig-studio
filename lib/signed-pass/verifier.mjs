// The signed pass: a person's sign-in to one Studio, issued by a configured issuer and verified on the machine. See
// contract/signed-pass.md for the whole contract. Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// WHAT IT IS. The issuer gives a person a short-lived pass for one Studio: an ES256 JWT whose JOSE header says typ
// "openrig-studio+jwt". A sign-in door in front of the Studio checks it and hands it on in ONE request header, x-openrig-signin.
// The Studio never trusts the door for that: it verifies the pass again HERE, so a forged header, a request that went round the
// door, or a door bug gets nothing. This is a custom pass with its own claims, not an OpenID Connect ID token.
//
// WHAT IS CHECKED, all of it, or the pass is refused:
//   - typ is exactly openrig-studio+jwt (an ID token or a session statement can never pass), and alg is ES256;
//   - the key comes from the configured JWKS URL, never from the token or discovery; kid is only a lookup, and an unknown kid
//     refetches at most every 30 s, except a check asked with { fresh: true } (a door's leave, for the pass, only after the leave
//     token verified), which asks at once. The set is also refreshed in the background once it's 10 minutes old, so a key the issuer
//     withdraws stops verifying. A failed refetch keeps the last good keys, so a valid pass keeps working to its own exp while the
//     issuer is away. A JOSE header with crit is refused (RFC 7515);
//   - iss is exactly the ONE pinned issuer, and aud is exactly one of this Studio's client ids, a string, never an array;
//   - sub ([A-Za-z0-9_-], at most 128), a verified email, epoch, iat, exp and jti are present and well formed;
//     access and workspace are optional string labels for attribution, never permissions;
//   - exp is in the future with no grace, iat isn't in the future beyond 60 s of skew, and exp - iat is at most 8 hours.
// The result: { ok: true, via: "pass", aud, sub, email, access, workspace, session (the epoch), exp }, or { ok: false, reason }
// (plus badClaim for a pass's own defect, and pastExp for an expired one). It never throws for a bad token, and a reason is a word
// from a closed set, never the token or its claims.
import crypto from "node:crypto";

export const PASS_TYP = "openrig-studio+jwt";
export const PASS_HEADER = "x-openrig-signin";
export const PASS_MAX_SECONDS = 8 * 3600;
// The issuer's leave token (a sign-out window's "sign this person out of this Studio, now"): its own typ, so a pass is never one and it is
// never a pass; short-lived. A door checks it with the same keys (verify.leave) before it clears anything.
export const LEAVE_TYP = "openrig-leave+jwt";
export const LEAVE_MAX_SECONDS = 600;
// A keys answer served from a kept copy (kept-keys.mjs) carries this header: its keys verify, but the fetch still counts as failed, so an
// unknown key is "keys unavailable" and the live set is asked for again at the failed-fetch pace.
export const KEPT_KEYS_HEADER = "x-openrig-kept-keys";
export const ACCESS_KINDS = Object.freeze(["owner", "collaborator", "evaluator"]);
export const EPOCH = /^[A-Za-z0-9_-]{22}$/;
export const SUB = /^[A-Za-z0-9_-]{1,128}$/;
const KEYS_MAX_AGE_MS = 10 * 60000;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const REFETCH_MS = 30000;
const SKEW_S = 60;

// A part that isn't base64url JSON is the token's own defect: null, refused by the caller with its reason.
const b64json = (s) => {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    return null;
  }
};
const text = (v, max = 512) =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  // eslint-disable-next-line no-control-regex -- refuses claims containing control characters
  !/[\x00-\x1f\x7f]/.test(v);

// An exact https origin (or loopback http, for local tests only), with no path, user or query: the pinned issuer.
export function exactOrigin(value, what) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new Error(`${what} must be an HTTPS origin`);
  }
  const loop = u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.origin !== value || u.username || u.password || !(u.protocol === "https:" || loop))
    throw new Error(`${what} must be an HTTPS origin`);
  return value;
}

// An https URL for the keys (loopback http for local tests), from the operator's config only.
function keysUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new Error("jwksUrl must be an HTTPS URL");
  }
  const loop = u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.username || u.password || u.hash || !(u.protocol === "https:" || loop))
    throw new Error("jwksUrl must be an HTTPS URL");
  return u.href;
}

export function createPassVerifier({
  issuer,
  aud,
  jwksUrl,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  exactOrigin(issuer, "issuer");
  const audiences =
    typeof aud === "string"
      ? aud.split(",").map((x) => x.trim())
      : Array.isArray(aud)
        ? [...aud]
        : [];
  if (!audiences.length || audiences.length > 16 || audiences.some((x) => !text(x, 256)))
    throw new Error("aud must name the exact client ids this Studio accepts");
  const url = keysUrl(jwksUrl);
  // lastFailed: the newest fetch got no usable key set (transport, status, body, or an empty set). An unknown kid then means the Studio
  // couldn't ask, not that the issuer doesn't know the key: "keys unavailable" (a door says unavailable, "try again"), never a
  // sign-out. An unknown kid after a fetch that DID answer is "unknown key" (closed).
  let keys = new Map(),
    fetchedAt = -Infinity,
    keysAt = -Infinity,
    flight = null,
    lastFailed = false;
  const load = () =>
    flight ||
    (flight = (async () => {
      fetchedAt = now();
      let got = false;
      try {
        const r = await fetchImpl(url, {
          signal: AbortSignal.timeout(5000),
          cache: "no-store",
          redirect: "error",
        });
        if (!r.ok) return;
        const j = await r.json(),
          next = new Map();
        for (const k of j && Array.isArray(j.keys) ? j.keys : [])
          if (
            k &&
            k.kty === "EC" &&
            k.crv === "P-256" &&
            typeof k.kid === "string" &&
            (!k.use || k.use === "sig")
          )
            try {
              next.set(k.kid, crypto.createPublicKey({ key: k, format: "jwk" }));
            } catch {}
        if (next.size && r.headers?.get?.(KEPT_KEYS_HEADER) === "1") {
          if (!keys.size) keys = next; // a kept copy fills an empty set only: it never replaces live keys, nor counts as an answer
        } else if (next.size) {
          keys = next;
          keysAt = now();
          got = true;
        } // never trade the last good keys for an empty or broken set
      } catch {
      } finally {
        lastFailed = !got;
        flight = null;
      }
    })());

  // opts.fresh: on an unknown kid, ask the issuer now, past the refetch throttle (a door's leave asks this only after the issuer's leave
  // token verified, so no outside page can make it fetch). "unknown key" then carries checked: true only when a key-set fetch made for
  // this check answered without the kid: an authoritative negative, given that the issuer publishes a key before it signs with it.
  async function verifyAs(token, kind, opts = {}) {
    try {
      if (typeof token !== "string" || token.length > 8192)
        return { ok: false, reason: "no token" };
      const parts = token.split(".");
      if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
        return { ok: false, reason: "no token" };
      const [h, p, s] = parts,
        header = b64json(h);
      if (!header || header.typ !== (kind === "leave" ? LEAVE_TYP : PASS_TYP))
        return { ok: false, reason: kind === "leave" ? "not a leave token" : "not a pass" };
      if (header.alg !== "ES256" || typeof header.kid !== "string" || header.crit !== undefined)
        return { ok: false, reason: "algorithm" };
      // A fetch already under way is awaited by every request that needs it, so a cold Studio's first requests share one fetch.
      let checked = false;
      if (!keys.has(header.kid)) {
        const joined = !!flight;
        if (joined) await flight;
        // fresh: a fetch that had already started may predate the key, so it asks once more itself.
        if (opts.fresh ? !keys.has(header.kid) : !joined && now() - fetchedAt >= REFETCH_MS) {
          await load();
          checked = !lastFailed;
        }
      } else if (now() - keysAt >= KEYS_MAX_AGE_MS && now() - fetchedAt >= REFETCH_MS) load(); // in the background: known keys keep verifying
      const key = keys.get(header.kid);
      if (!key)
        return lastFailed
          ? { ok: false, reason: "keys unavailable" }
          : { ok: false, reason: "unknown key", checked };
      // ES256 in JWS is r||s, 64 bytes: any other length is the token's own defect. A verify that returns false is a bad signature; one
      // that THROWS is the verifier's own failure and reaches the outer catch (transient), never a definite "signature".
      const sig = Buffer.from(s, "base64url");
      if (sig.length !== 64) return { ok: false, reason: "signature" };
      if (
        !crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, sig)
      )
        return { ok: false, reason: "signature" };
      const c = b64json(p),
        t = now() / 1000;
      if (!c || typeof c !== "object") return { ok: false, reason: "unverifiable" };
      if (c.iss !== issuer) return { ok: false, reason: "issuer" };
      if (typeof c.aud !== "string" || !audiences.includes(c.aud))
        return { ok: false, reason: "audience" };
      if (!Number.isSafeInteger(c.exp) || !Number.isSafeInteger(c.iat))
        return { ok: false, reason: "unverifiable" };
      if (!(c.exp > t))
        return { ok: false, reason: "expired", pastExp: Math.max(0, Math.floor(t - c.exp)) };
      // Time-dependent, not the token's defect: this Studio's clock may have stepped back. transient tells a leave to keep the pass.
      if (c.iat > t + SKEW_S) return { ok: false, reason: "not yet valid", transient: true };
      if (
        c.exp - c.iat > (kind === "leave" ? LEAVE_MAX_SECONDS : PASS_MAX_SECONDS) ||
        c.exp <= c.iat
      )
        return { ok: false, reason: "lifetime" };
      // ims: the issue time in milliseconds, when the issuer gives it (passes and leave tokens), to order two in the same second.
      // The issuer mints iat and ims from one clock reading, so they must agree to the second; a pair that doesn't is refused, never
      // used to order anything. Ordering by ims assumes the issuer's one clock (it does not survive replicas with different clocks).
      const ims =
        c.ims === undefined
          ? null
          : Number.isSafeInteger(c.ims) && Math.floor(c.ims / 1000) === c.iat
            ? c.ims
            : undefined;
      if (ims === undefined) return { ok: false, reason: "unverifiable" };
      if (kind === "leave") {
        if (typeof c.sub !== "string" || !SUB.test(c.sub) || !text(c.jti, 256))
          return { ok: false, reason: "unverifiable" };
        // subs: every subject the browser may hold this Studio as (a person who is also its reviewer); sub is one of them.
        const subs = c.subs === undefined ? [c.sub] : c.subs;
        if (
          !Array.isArray(subs) ||
          !subs.length ||
          subs.length > 4 ||
          subs.some((x) => typeof x !== "string" || !SUB.test(x)) ||
          !subs.includes(c.sub)
        )
          return { ok: false, reason: "unverifiable" };
        return {
          ok: true,
          via: "leave",
          aud: c.aud,
          sub: c.sub,
          subs,
          iat: c.iat,
          ims,
          exp: c.exp,
        };
      }
      if (typeof c.sub !== "string" || !SUB.test(c.sub) || !text(c.jti, 256))
        return { ok: false, reason: "unverifiable" };
      const email = typeof c.email === "string" ? c.email.toLowerCase() : "";
      if (!EMAIL.test(email) || email.length > 320) return { ok: false, reason: "unverifiable" };
      // A pass without a well-formed epoch is the pass's own defect, not an outage: badClaim tells a door to refuse it as closed, not unavailable.
      if (typeof c.epoch !== "string" || !EPOCH.test(c.epoch))
        return { ok: false, reason: "session unavailable", badClaim: true };
      return {
        ok: true,
        via: "pass",
        aud: c.aud,
        sub: c.sub,
        email,
        access: typeof c.access === "string" ? c.access : null,
        workspace: typeof c.workspace === "string" ? c.workspace : null,
        session: c.epoch,
        iat: c.iat,
        ims,
        exp: c.exp,
      };
    } catch {
      // Malformed inputs are refused above with their own reasons; reaching here is the verifier's own failure, not the token's.
      return { ok: false, reason: "verifier error", transient: true };
    }
  }
  const verify = (token, opts) => verifyAs(token, "pass", opts);
  verify.leave = (token) => verifyAs(token, "leave");
  return verify;
}

// Where the Studio reads the pass: the x-openrig-signin header ONLY, which the sign-in door in front of it sets after taking the pass
// from its own cookie. The Studio never reads a cookie. A repeated header arrives joined with ", ", which is never a JWT: refused.
export function passFrom(headers = {}) {
  const v = headers[PASS_HEADER];
  return typeof v === "string" && v ? v : null;
}
