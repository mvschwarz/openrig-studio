// What an admitted request carries past a server-hooks admission in the Studio SDK, which hands its headers on unchanged to the runtime,
// every provider and the terminals (server-hooks.md: what apps read is what admission wrote). See contract/pass-admission.md.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// Rewritten in place, in every view a handler can read (rawHeaders, headers, headersDistinct), before the SDK routes it:
//   - an allowlist of ordinary HTTP and WebSocket headers, plus PASSED_THROUGH (x-openrig-conversation, one value); everything else is
//     dropped, every other client x-openrig-* header included (the pass itself, and any identity a client made up), and the SDK's
//     configured person header too;
//   - cookies the operator names as its own sign-in's (`dropCookie`) are dropped;
//   - x-openrig-identity: the VERIFIED { sub, email, access, owner, workspace }, as JSON with every non-ASCII character escaped
//     (an e-mail or a name can be outside Latin-1, which Node refuses in a header; JSON.parse reads it unchanged). A provider trusts it only together with the SDK's per-boot child key; its presence
//     alone is never evidence;
//   - the SDK's configured person header (--identity-header, e.g. x-openrig-person), when the admission knows the person: their id,
//     percent-encoded, which GET /api/context and focus writes read.
// Both identities are written from the same verified pass in the same step, so they never disagree.
// Not in the UI host: the host forwards the pass from there to the SDK, whose own copy of the admission verifies it again.
export const IDENTITY_HEADER = "x-openrig-identity";
export const ALLOWED = new Set([
  "host",
  "connection",
  "upgrade",
  "keep-alive",
  "te",
  "expect",
  "content-type",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "accept",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "cache-control",
  "pragma",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
  "if-range",
  "range",
  "origin",
  "referer",
  "cookie",
  "last-event-id",
  "x-requested-with",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-user",
]);
const allowed = (name) => ALLOWED.has(String(name).toLowerCase());
/** The x-openrig-* request headers that pass through by name, as a single value: the conversation an app's chat panel reads or writes
 *  (an app's collaboration provider answers 409 without it). Not client x-openrig-* in general: every other one, the pass and both identities included,
 *  is still dropped. A request carrying more than one value of it loses them all, so a provider never sees an ambiguous one. */
export const PASSED_THROUGH = new Set(["x-openrig-conversation"]);

/** JSON with every character outside printable ASCII written as \uXXXX: JSON.parse reads it unchanged, and Node accepts it in a header
 *  (it refuses characters above 0xFF, which an e-mail or a name can have). */
export const asciiJson = (value) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
/** The identity apps may trust with the child key, as its header carries it: JSON (asciiJson). Access and owner are attribution labels,
 *  never permissions. */
export const identityOf = (v) =>
  asciiJson({
    sub: v.sub ?? null,
    email: v.email ?? null,
    access: v.access ?? null,
    owner: v.access === "owner",
    workspace: v.workspace ?? null,
  });
/** The identity back from its header value, or null. */
export const identityFrom = (value) => {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};

const PASS = "x-openrig-signin";
/** The SDK's own x-openrig-* request headers a person header must never be: the per-boot child key providers trust identity by
 *  (tools/child-key.mjs KEY_HEADER). Writing a person id there would replace the key on every admitted request. */
const RESERVED = new Set(["x-openrig-studio-key"]);
/** A person header name an operator may configure: a lower-case token that isn't an ordinary header the rewrite keeps, the pass, or the
 *  identity header (any of those would overwrite or delete what the admission relies on). Throws otherwise. */
export function checkPersonHeader(name) {
  if (name === null || name === undefined) return null;
  const n = String(name).trim().toLowerCase();
  // The SDK's child key header, said as itself: the proxy overwrites it with the child key and the child strips it, so a person id
  // there would never reach an app.
  if (RESERVED.has(n))
    throw new Error(
      `the person header can't be "${n}": that's the SDK's child key header (the proxy overwrites it and the child strips it), so configure a separate person header, such as x-openrig-person`,
    );
  if (
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(n) ||
    ALLOWED.has(n) ||
    PASSED_THROUGH.has(n) ||
    RESERVED.has(n) ||
    n === PASS ||
    n === IDENTITY_HEADER
  )
    throw new Error(
      `the person header "${String(name).slice(0, 64)}" can't be used: it must be a header name of its own, not an ordinary one, the pass or ${IDENTITY_HEADER}`,
    );
  return n;
}

/**
 * Rewrites an admitted request's headers in place. Node builds headers and headersDistinct lazily from rawHeaders, so both first.
 * @param {any} req
 * @param {any} v the verified pass
 * @param {{ person?: string | null, personHeader?: string | null, dropCookie?: (name: string) => boolean }} [o]
 */
export function admitHeaders(
  req,
  v,
  { person = null, personHeader = null, dropCookie = () => false } = {},
) {
  const set = [[IDENTITY_HEADER, identityOf(v)]];
  const ph = checkPersonHeader(personHeader);
  if (ph && person) set.push([ph, encodeURIComponent(person)]);
  // How many values each pass-through header has (rawHeaders when present, else headersDistinct): only a single one passes.
  const count = (name) => {
    if (Array.isArray(req.rawHeaders)) {
      let n = 0;
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        if (String(req.rawHeaders[i]).toLowerCase() === name) n++;
      return n;
    }
    return [].concat(req.headersDistinct?.[name] ?? req.headers?.[name] ?? []).length;
  };
  const single = new Set([...PASSED_THROUGH].filter((n) => count(n) === 1));
  const keep = (name) => {
    const n = String(name).toLowerCase();
    return (allowed(n) || single.has(n)) && n !== ph;
  };
  const keptCookie = (pair) => {
    const name = pair.slice(0, Math.max(0, pair.indexOf("="))).trim();
    return !dropCookie(name);
  };
  const cookies = (value) => {
    const kept = String(value)
      .split(/;\s*/)
      .filter((p) => p && keptCookie(p));
    return kept.length ? kept.join("; ") : null;
  };
  void req.headers;
  void req.headersDistinct;
  if (Array.isArray(req.rawHeaders)) {
    const raw = req.rawHeaders,
      next = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (!keep(raw[i])) continue;
      if (String(raw[i]).toLowerCase() === "cookie") {
        const c = cookies(raw[i + 1]);
        if (c !== null) next.push(raw[i], c);
        continue;
      }
      next.push(raw[i], raw[i + 1]);
    }
    raw.splice(0, raw.length, ...next, ...set.flat());
  }
  for (const view of [req.headers, req.headersDistinct]) {
    if (!view || typeof view !== "object") continue;
    for (const name of Object.keys(view)) if (!keep(name)) delete view[name];
  }
  if (req.headers?.cookie !== undefined) {
    const c = cookies(req.headers.cookie);
    if (c === null) delete req.headers.cookie;
    else req.headers.cookie = c;
  }
  if (req.headersDistinct?.cookie !== undefined) {
    const c = cookies([].concat(req.headersDistinct.cookie).join("; "));
    if (c === null) delete req.headersDistinct.cookie;
    else req.headersDistinct.cookie = [c];
  }
  for (const [name, value] of set) {
    if (req.headers) req.headers[name] = value;
    if (req.headersDistinct) req.headersDistinct[name] = [value];
  }
  return req;
}

/** The UI host's part: the pass stays for the hop to the SDK, and an identity header a client sent (either one) never does. */
export function dropIdentity(req, { personHeader = null } = {}) {
  const drop = new Set([
    IDENTITY_HEADER,
    ...(personHeader ? [String(personHeader).toLowerCase()] : []),
  ]);
  void req.headers;
  void req.headersDistinct;
  if (Array.isArray(req.rawHeaders)) {
    const raw = req.rawHeaders,
      next = [];
    for (let i = 0; i + 1 < raw.length; i += 2)
      if (!drop.has(String(raw[i]).toLowerCase())) next.push(raw[i], raw[i + 1]);
    raw.splice(0, raw.length, ...next);
  }
  for (const name of drop) {
    if (req.headers) delete req.headers[name];
    if (req.headersDistinct) delete req.headersDistinct[name];
  }
  return req;
}
