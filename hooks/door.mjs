// Server hooks for a Studio behind OpenRig's sign-in door (door/): every request and upgrade must carry a valid signed pass for
// this Studio, and the person it names must still be signed in. Copyright 2026 OpenRig contributors. Licensed under the Apache
// License, Version 2.0.
//
// WHY THE STUDIO CHECKS TOO. The door checks the pass and hands it on in one header, x-openrig-signin. The Studio verifies it again
// here, with the same public code the door uses (lib/signed-pass/, contract/signed-pass.md), so a forged header, a request that went
// round the door, or a door bug gets nothing. Name this module in studio.json "serverHooks" (or STUDIO_SERVER_HOOKS); the contract
// is contract/server-hooks.md, "The sign-in door's hooks".
//
// WHAT IS CHECKED, on every request and every upgrade but /healthz (which the Studio never gates):
//   - the Origin, when the browser sends one, is one of SIGNIN_ORIGINS (hooks replace the loopback gate's own Origin rule);
//   - the pass verifies: signature, the pinned issuer, this Studio's client id as its audience, its lifetime and its claims;
//   - the person's own session is current: the issuer's signed statement says they're signed in with this pass's epoch. One person's
//     sign-out or removal ends only their own pages and sockets.
// The settings come from the environment and are all required but the two files that carry a restart through an issuer outage:
//   SIGNIN_MODE=cloud-only, SIGNIN_PASS_ISSUER, SIGNIN_PASS_AUD, SIGNIN_PASS_JWKS_URL, SIGNIN_STATE_KEY_FILE, SIGNIN_STATE_ENV,
//   and SIGNIN_ORIGINS for browsers (unset, every request that sends an Origin is refused); optional SIGNIN_PASS_KEYS_FILE,
//   SIGNIN_STATE_PERSIST_FILE and STUDIO_FILES_ONLY=1.
// Anything missing or malformed throws at install, so the Studio refuses to start rather than come up unchecked.
//
// A REFUSAL is a 403 with x-openrig-front-door: renew when the person's epoch moved (a door signs them in again silently; the shell
// reloads), unavailable when the sign-in couldn't be confirmed because the issuer or its keys didn't answer (the page says "try
// again", never "signed out"), and closed for everything else, including a pass whose own session claim is malformed (badClaim:
// retrying can't fix it). Each refusal leaves one value-free log line.
//
// WHAT GOES ON. An admitted request's headers are rewritten in place, in every view a handler can read, before anything proxies
// them: only an allowlist of ordinary HTTP and WebSocket headers stays, no x-openrig-* header from the client (the pass included)
// and no pass cookie, and x-openrig-identity is set to the verified { sub, email, access, owner, workspace }. A provider may trust
// that header only together with the Studio's per-boot child key.
import { createPassVerifier, exactOrigin, passFrom } from "../lib/signed-pass/verifier.mjs";
import { createSubjectState, readStateKey } from "../lib/signed-pass/subject-state.mjs";
import { keptKeysFetch } from "../lib/signed-pass/kept-keys.mjs";
import { originsFrom } from "../tools/desktop.mjs";

export const MODE = "cloud-only";
export const IDENTITY_HEADER = "x-openrig-identity";
export const FRONT_DOOR_HEADER = "x-openrig-front-door";
// Cookies that carry a pass: the issuer's sign-in cookie for a Studio, and the door's own. Neither ever reaches the runtime or a
// provider.
export const PASS_COOKIE = "__Host-orc_studio";
const PASS_COOKIES = new Set([PASS_COOKIE, "__Host-orc_door"]);

// ---- settings ---------------------------------------------------------------------------------------------------------------
const absolute = (v) => typeof v === "string" && v.startsWith("/");
const optionalFile = (env, name) => {
  const v = env[name];
  if (v === undefined || v === "") return null;
  if (!absolute(v)) throw new Error(`${name} must be an absolute path`);
  return v;
};

// The door's settings, from the operator's environment only. Throws with the setting's own name when one is missing or malformed.
const filesOnlyFrom = (v) => {
  if (v === undefined || v === "" || v === "0") return false;
  if (v === "1") return true;
  throw new Error(
    `STUDIO_FILES_ONLY must be 1, 0 or unset (it is ${JSON.stringify(String(v).slice(0, 40))})`,
  );
};
export function readDoorConfig(env = process.env) {
  if (env.SIGNIN_MODE !== MODE)
    throw new Error(
      `these hooks admit by the OpenRig Studio pass only: set SIGNIN_MODE=${MODE}` +
        (env.SIGNIN_MODE ? ` (it is ${JSON.stringify(String(env.SIGNIN_MODE).slice(0, 40))})` : ""),
    );
  const issuer = env.SIGNIN_PASS_ISSUER;
  exactOrigin(issuer, "SIGNIN_PASS_ISSUER");
  // One client id: the pass's aud for this Studio's own address. A list keeps only its first entry, as the session check's client.
  const client = String(env.SIGNIN_PASS_AUD ?? "")
    .split(",")[0]
    .trim();
  if (!client) throw new Error("SIGNIN_PASS_AUD must name this Studio's client id");
  if (!env.SIGNIN_PASS_JWKS_URL)
    throw new Error("SIGNIN_PASS_JWKS_URL must name the issuer's keys (an HTTPS URL)");
  const keysFile = optionalFile(env, "SIGNIN_PASS_KEYS_FILE");
  // The per-person session check is mandatory: verifying the pass alone would let a signed-out or removed person in until the
  // pass expires.
  const keyFile = env.SIGNIN_STATE_KEY_FILE,
    stateEnv = env.SIGNIN_STATE_ENV;
  if (keyFile === undefined && stateEnv === undefined)
    throw new Error(
      `SIGNIN_MODE ${MODE} needs the per-person session check: set SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV`,
    );
  if (!keyFile || !stateEnv) throw new Error("Set both SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV");
  return {
    issuer,
    client,
    jwksUrl: env.SIGNIN_PASS_JWKS_URL,
    keysFile,
    keyFile,
    stateEnv,
    persistFile: optionalFile(env, "SIGNIN_STATE_PERSIST_FILE"),
    origins: originsFrom(env),
    // A box whose Studio serves read-only Files to everyone, whatever their pass says. Only "1" turns it on and only unset, "" or "0"
    // leave it off: any other value is malformed and stops the Studio, never a silent full access.
    filesOnly: filesOnlyFrom(env.STUDIO_FILES_ONLY),
  };
}

// ---- what a files-only person may read --------------------------------------------------------------------------------------
// Exactly what the read-only Files surface needs: its page, its assets, the place and the Files reads. Nothing else, and only GET
// or HEAD.
const FILES_READS = new Set([
  "/vendor/theme16/tokens.css",
  "/vendor/theme16/shell.css",
  "/vendor/theme16/files.css",
  "/vendor/theme16/fonts/Inter-Medium.woff2",
  "/vendor/theme16/fonts/Inter-SemiBold.woff2",
  "/vendor/theme16/fonts/Inter-Bold.woff2",
  "/vendor/theme16/fonts/GeistMono-Regular.woff2",
  "/vendor/theme16/fonts/GeistMono-SemiBold.woff2",
  "/surfaces/files.html",
  "/vendor/marked/marked.min.js",
  "/api/studio/place",
  "/api/files/roots",
  "/api/files/tree",
  "/api/files/read",
  "/api/files/raw",
  "/api/files/search",
  "/api/files/tags",
]);
export const FILES_HOME = "/surfaces/files.html";
export const filesReadAllowed = (method, pathname) =>
  (method === "GET" || method === "HEAD") && FILES_READS.has(pathname);

// ---- the headers an admitted request carries on ----------------------------------------------------------------------------
export const ALLOWED_HEADERS = new Set([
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
// Origin stays: the providers' own Origin checks need it.
export const allowedHeader = (name) => {
  const n = String(name).toLowerCase();
  return !n.startsWith("x-openrig-") && ALLOWED_HEADERS.has(n);
};
// The cookie header without any pass cookie or a Cloudflare Access cookie (nothing here is signed in through Access); null when
// nothing is left.
function cookies(value) {
  const kept = String(value)
    .split(/;\s*/)
    .filter((pair) => {
      if (!pair) return false;
      const name = pair.slice(0, Math.max(0, pair.indexOf("="))).trim();
      return !PASS_COOKIES.has(name) && name !== "CF_Authorization";
    });
  return kept.length ? kept.join("; ") : null;
}

// The identity a provider may trust together with the child key. owner is true only for the workspace's owner: a collaborator is
// admitted with the box's full powers, but is never the owner.
export const identityOf = (v) =>
  JSON.stringify({
    sub: typeof v.sub === "string" ? v.sub : null,
    email: typeof v.email === "string" ? v.email : null,
    access: typeof v.access === "string" ? v.access : null,
    owner: v.access === "owner",
    workspace: typeof v.workspace === "string" ? v.workspace : null,
  });

// Rewrites req's headers in place. Node builds headers and headersDistinct lazily from rawHeaders, so both are built first, and
// all three views are rewritten: the runtime, every provider, the terminals and the Desktop copy one of them.
export function admitHeaders(req, v) {
  void req.headers;
  void req.headersDistinct;
  const id = identityOf(v);
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : null;
  if (raw) {
    const next = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i],
        value = raw[i + 1];
      if (!allowedHeader(name)) continue;
      if (name.toLowerCase() === "cookie") {
        const c = cookies(value);
        if (c !== null) next.push(name, c);
        continue;
      }
      next.push(name, value);
    }
    next.push(IDENTITY_HEADER, id);
    raw.splice(0, raw.length, ...next);
  }
  for (const view of [req.headers, req.headersDistinct]) {
    if (!view || typeof view !== "object") continue;
    for (const name of Object.keys(view)) if (!allowedHeader(name)) delete view[name];
  }
  if (req.headers) {
    if (req.headers.cookie !== undefined) {
      const c = cookies(req.headers.cookie);
      if (c === null) delete req.headers.cookie;
      else req.headers.cookie = c;
    }
    req.headers[IDENTITY_HEADER] = id;
  }
  if (req.headersDistinct) {
    if (req.headersDistinct.cookie !== undefined) {
      const c = cookies([].concat(req.headersDistinct.cookie).join("; "));
      if (c === null) delete req.headersDistinct.cookie;
      else req.headersDistinct.cookie = [c];
    }
    req.headersDistinct[IDENTITY_HEADER] = [id];
  }
  return req;
}

// ---- refusals ---------------------------------------------------------------------------------------------------------------
const UNAVAILABLE = new Set(["session unavailable", "keys unavailable"]);
// renew | unavailable | closed, for a refused verdict v (see the top of this file).
export const doorHeader = (v) =>
  v.reason === "session renewed"
    ? "renew"
    : UNAVAILABLE.has(v.reason) && v.badClaim !== true
      ? "unavailable"
      : "closed";

// The log line's reason words: a closed set. A verifier's reason is mapped here, never echoed; anything else reads "unverifiable".
const WORD = {
  "no pass": "no pass",
  "no token": "no token",
  "not a pass": "not a pass",
  algorithm: "signature",
  "unknown key": "signature",
  signature: "signature",
  issuer: "issuer",
  audience: "audience",
  expired: "expired",
  "not yet valid": "not yet valid",
  lifetime: "lifetime",
  "keys unavailable": "keys unavailable",
  "workspace access missing": "workspace access missing",
  "workspace authorization missing": "workspace authorization missing",
  "session ended": "account signed out",
  "session renewed": "session renewed",
  "session unavailable": "session unavailable",
  "read-only Files has no sockets": "read-only Files",
};
// Own keys only: an inherited name (constructor, toString, __proto__) is not a reason word.
export const refusalWord = (reason) =>
  typeof reason === "string" && Object.hasOwn(WORD, reason) ? WORD[reason] : "unverifiable";
const safePath = (url) => {
  let p;
  try {
    p = new URL(String(url || "/"), "http://x").pathname;
  } catch {
    p = "?";
  }
  return p.replace(/[^\x21-\x7e]/g, "?").slice(0, 200);
};
// One line per refusal: the time, the method, the path without its query, the reason word and, for an expired pass, the seconds
// past its exp. Never the pass, its claims, the e-mail or a verifier's message.
export function refusalLine(req, v, at = new Date()) {
  const method = /^[A-Z]{1,10}$/.test(String(req.method)) ? req.method : "?";
  const past =
    v.reason === "expired" && Number.isFinite(v.pastExp) ? `, ${v.pastExp} s past exp` : "";
  return `front door: refused ${method} ${safePath(req.url)} at ${at.toISOString()} (${refusalWord(v.reason)}${past})`;
}

// The refusal page: a card in the shell's own colours, in words for the person turned away. Why it refused is only in a comment.
const STYLE =
  "<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;box-sizing:border-box;padding:24px;" +
  'background:#121214;color:rgba(255,255,255,.68);font:15px/1.5 Helvetica,"Helvetica Neue",Arial,sans-serif}' +
  "main{width:100%;max-width:420px;box-sizing:border-box;padding:28px 28px 24px;border:1px solid rgba(255,255,255,.16);border-radius:4px;" +
  "background:rgba(255,255,255,.025)}h1{margin:0 0 10px;font-size:18px;font-weight:600;color:rgba(255,255,255,.95)}p{margin:0 0 16px}" +
  "p:last-child{margin-bottom:0}a{color:rgba(255,255,255,.95)}</style>";
const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const page = ({ heading, line, why }) =>
  `<!doctype html><html lang="en"><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign-in needed</title>${STYLE}` +
  `<main><h1>${heading}</h1><p>${line}</p></main><!-- front door: ${esc(why).replace(/--/g, "- -")} -->\n`;
const SIGN_IN = (why) => ({
  heading: "This Studio needs you to sign in",
  line: "Sign in to OpenRig with an account this Studio admits.",
  why,
});
export const refusalWords = (v) =>
  v.reason === "session renewed"
    ? { heading: "Signing you in again", line: "Reload the page to continue.", why: v.reason }
    : v.reason === "session ended"
      ? {
          heading: "You're signed out of this Studio",
          line: "Sign in to OpenRig again to open it.",
          why: v.reason,
        }
      : v.badClaim === true
        ? SIGN_IN(v.reason)
        : UNAVAILABLE.has(v.reason)
          ? {
              heading: "Can't confirm your sign-in",
              line: "OpenRig couldn't check your sign-in just now. Try again in a moment.",
              why: v.reason,
            }
          : v.reason === "expired"
            ? {
                heading: "Your sign-in has expired",
                line: "Reload the page to sign in again.",
                why: v.reason,
              }
            : SIGN_IN(v.reason);

const json403 = (res, error) => {
  res.writeHead(403, {
    "content-type": "application/json",
    "cache-control": "no-store",
    [FRONT_DOOR_HEADER]: "closed",
  });
  res.end(JSON.stringify({ ok: false, error }));
};
const endSocket = (socket, extra = "") => {
  try {
    socket.end(`HTTP/1.1 403 Forbidden\r\nconnection: close\r\n${extra}content-length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
};
const pathOf = (req) => {
  try {
    return new URL(req.url, "http://studio").pathname;
  } catch {
    return "";
  }
};

// ---- the admission ----------------------------------------------------------------------------------------------------------
// The door's admission: { describe, http(req, res, next), upgrade(req, socket, head, next), close() }. next(v) receives the verified
// sign-in: { via, aud, sub, email, access, workspace, session, exp, sessions }. `opts` carries transport and timers for local tests
// only (fetchImpl, now, setTimer, clearTimer, log) and may hand in a ready stateKey or subjectState.
export function createDoorAdmission(env = process.env, opts = {}) {
  const log = opts.log || console.log;
  const c = readDoorConfig(env);
  const keysFetch = c.keysFile
    ? keptKeysFetch(c.keysFile, {
        fetchImpl: opts.fetchImpl ?? fetch,
        ...(opts.now ? { now: opts.now } : {}),
      })
    : opts.fetchImpl;
  const verifyPass = createPassVerifier({
    issuer: c.issuer,
    aud: c.client,
    jwksUrl: c.jwksUrl,
    ...(keysFetch ? { fetchImpl: keysFetch } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const people =
    opts.subjectState ||
    createSubjectState(
      {
        issuer: c.issuer,
        client: c.client,
        env: c.stateEnv,
        key: opts.stateKey ?? readStateKey(c.keyFile),
      },
      {
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.setTimer ? { setTimer: opts.setTimer } : {}),
        ...(opts.clearTimer ? { clearTimer: opts.clearTimer } : {}),
        log,
        persistFile: opts.persistFile ?? c.persistFile,
        // Once the issuer has failed a person's last ask, the outage rule answers at once instead of a 10 s wait per poll: the same
        // decision, without a hanging issuer stalling every active person's requests.
        answerWhileFailing: opts.answerWhileFailing ?? true,
      },
    );
  const foreignOrigin = (req) =>
    req.headers.origin !== undefined && !c.origins.has(req.headers.origin);
  const check = async (req) => {
    const token = passFrom(req.headers);
    if (!token) return { ok: false, reason: "no pass" };
    const v = await verifyPass(token);
    if (!v.ok) return v;
    const current = await people.check(v.sub, v.session);
    if (!current.ok) return current;
    return { ...v, sessions: people.forSub(v.sub), workspace: c.filesOnly ? "files" : v.workspace };
  };
  return {
    mode: MODE,
    describe: `front door: this machine's own sign-in, the OpenRig Studio pass only (${MODE}), per-person sessions`,
    close: () => people.close(),
    async http(req, res, next) {
      if (foreignOrigin(req)) return json403(res, "Open your Studio to use its controls.");
      const v = await check(req);
      if (v.ok) {
        if (v.workspace === "files") {
          const pathname = pathOf(req);
          if (pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
            res.writeHead(303, { location: FILES_HOME, "cache-control": "no-store" });
            return res.end();
          }
          if (!filesReadAllowed(req.method, pathname))
            return json403(res, "This sign-in is limited to read-only Files.");
        }
        admitHeaders(req, v);
        return next(v);
      }
      log(refusalLine(req, v));
      res.writeHead(403, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        [FRONT_DOOR_HEADER]: doorHeader(v),
      });
      res.end(req.method === "HEAD" ? undefined : page(refusalWords(v)));
    },
    async upgrade(req, socket, head, next) {
      if (foreignOrigin(req)) return endSocket(socket);
      const v = await check(req);
      if (v.ok && v.workspace !== "files") {
        admitHeaders(req, v);
        return next(v);
      }
      const refused = v.ok ? { ok: false, reason: "read-only Files has no sockets" } : v;
      log(refusalLine(req, refused));
      endSocket(socket, `${FRONT_DOOR_HEADER}: ${doorHeader(refused)}\r\n`);
    },
  };
}

// What the Studio reads about the admitted person: the whole verified sign-in (workspace, exp, session, sessions, email for the
// SDK's tunnels and audit lines), with one rule for the place: access is the verified role only when it is "owner" or "evaluator",
// else null, so a collaborator is never shown an owner's or an evaluator's controls.
export const principalOf = (v) => ({
  ...v,
  access: v.access === "owner" || v.access === "evaluator" ? v.access : null,
});

export default function install(ctx = {}) {
  const door = createDoorAdmission(ctx.env ?? process.env);
  return {
    describe: door.describe,
    admission: {
      http: (req, res, next) => door.http(req, res, (v) => next(principalOf(v))),
      upgrade: (req, socket, head, next) =>
        door.upgrade(req, socket, head, (v) => next(principalOf(v))),
    },
    // A Studio behind the door has no environment name or account page of its own to show.
    place: () => ({ label: null, account: null }),
    close: () => door.close(),
  };
}
