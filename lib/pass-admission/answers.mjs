// What a refused request gets behind a server-hooks admission, answered by the admission itself (the host leaves its answer alone),
// each with x-openrig-front-door: renew | unavailable | closed, which a sign-in front reads (a page load refused with renew becomes a
// silent sign-in again) and the Studio's pages react to. See contract/pass-admission.md. Copyright 2026 OpenRig contributors. Licensed
// under the Apache License, Version 2.0.
//
//   closed       a page load: the "You're signed out" page, whose Sign in again links to /?signin=again; that link, still closed,
//                is answered renew instead, so the front asks the issuer afresh, unless the refusal is one a fresh pass gives
//                again (its access, its workspace, another client or issuer), which would only send the front round again. An API
//                call: 403 JSON.
//   renew        a page load: 403 "Reload the page to continue." An API call: 403 JSON. Both with the header.
//   unavailable  a page load: a 503 page that tries again by itself (5, 10, 20, 40 s, then every minute) and adds a help line after
//                about 5 minutes. An API call: 503 JSON with retry: true.
// A socket gets the status line and the header, then it ends.
//
// Every word a person reads is the operator's: createAnswers(words) takes them, over neutral defaults that name no service.
const SEC = {
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};
const esc = (t) =>
  String(t).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const HEAD = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`;

export const WORDS = Object.freeze({
  api: "Sign in to this machine first.",
  reload: "Reload the page to continue.",
  origin: "Open your Studio to use its controls.",
  ended: (name) => `You're signed out of ${String(name || "").trim() || "this machine"}.`,
  endedLine: "Sign in again to open it.",
  again: "Sign in again",
  // A refusal a fresh pass gives again (this account isn't one this machine admits): never "signed out", to someone who was never in.
  notYours: (name) => `Your account can't open ${String(name || "").trim() || "this machine"}.`,
  notYoursLine: "Ask its owner to invite you, or sign in with the account they invited.",
});
export const UNAVAILABLE_WORDS = Object.freeze({
  heading: "Can't confirm your sign-in",
  line: "Your sign-in couldn't be checked just now. This page tries again by itself, and nothing on this machine is lost.",
  still: "Still trying. If this goes on, ask whoever runs this machine's sign-in.",
  api: "Your sign-in couldn't be checked just now. Try again in a moment.",
  issuerDown:
    "The sign-in service can't be reached right now, so you can't sign in yet. Anyone already signed in can keep working. Try again in a few minutes.",
  tryAgain: "Try again",
});
export const RETRY_PARAM = "openrig_retry";
export const retryDelayS = (n) => Math.min(60, 5 * 2 ** Math.max(0, n));
const retriedFor = (n) => {
  let t = 0;
  for (let i = 0; i < n; i++) t += retryDelayS(i);
  return t;
};

/** A top-level page load (a person typing the address or reloading), not a fetch, a module or an API read. */
export const isPageLoad = (req) =>
  req.method === "GET" &&
  (req.headers?.["sec-fetch-mode"] === "navigate" ||
    (!req.headers?.["sec-fetch-mode"] &&
      /\btext\/html\b/.test(String(req.headers?.accept ?? "")) &&
      !String(req.url ?? "").startsWith("/api/")));
/** The ended page's own link back: a page load of / with ?signin=again. */
export const isSignInAgain = (req) =>
  isPageLoad(req) &&
  /^\/?(?:\?|$)/.test(String(req.url ?? "")) &&
  (() => {
    try {
      return new URL(req.url, "http://x").searchParams.get("signin") === "again";
    } catch {
      return false;
    }
  })();

const json = (res, code, kind, body) => {
  res.writeHead(code, { ...SEC, "content-type": "application/json", "x-openrig-front-door": kind });
  res.end(JSON.stringify(body));
};
const html = (res, code, kind, body, extra = {}) => {
  res.writeHead(code, {
    ...SEC,
    "content-type": "text/html; charset=utf-8",
    "x-openrig-front-door": kind,
    ...extra,
  });
  res.end(body);
};

function unavailablePage(req, res, issuerDown, U) {
  let url;
  try {
    url = new URL(req.url ?? "/", "http://x");
  } catch {
    url = new URL("/", "http://x");
  }
  const n = Math.min(
    1000,
    Math.max(0, Number.parseInt(url.searchParams.get(RETRY_PARAM) ?? "0", 10) || 0),
  );
  url.searchParams.set(RETRY_PARAM, String(n + 1));
  // One leading slash, always: an absolute-form request target can carry '//host/...', which as a refresh target would leave this site.
  const next = `${url.pathname.replace(/^\/+/, "/")}${url.search}`,
    still = retriedFor(n) >= 300,
    W = U;
  html(
    res,
    503,
    "unavailable",
    `${HEAD}<meta http-equiv="refresh" content="${retryDelayS(n)};url=${esc(next)}"><title>OpenRig Studio</title>` +
      `<main style="font:16px system-ui;padding:24px" data-door-unavailable><h1 style="font-size:20px">${esc(W.heading)}</h1>` +
      (issuerDown
        ? `<p data-door-issuer-down>${esc(W.issuerDown)}</p><p><a href="${esc(next)}" style="display:inline-block;min-height:44px;line-height:44px">${esc(W.tryAgain)}</a></p>`
        : `<p>${esc(W.line)}</p>`) +
      (still ? `<p data-door-still>${esc(W.still)}</p>` : "") +
      "</main>",
    { "retry-after": String(retryDelayS(n)) },
  );
}

/** Refusals a fresh pass from the issuer gives again: Sign in again can't change them, so it isn't offered as a renew. */
export const SAME_ON_A_FRESH_PASS = new Set(["access", "workspace", "audience", "issuer"]);

/**
 * The answers, in the operator's words: each key of `words` and `unavailableWords` replaces the neutral default (WORDS, UNAVAILABLE_WORDS).
 * @param {{ words?: Partial<typeof WORDS>, unavailableWords?: Partial<typeof UNAVAILABLE_WORDS> }} [o]
 */
export function createAnswers({ words = {}, unavailableWords = {} } = {}) {
  // Each word has its default's type (a string, or a function of the Studio's name), checked now rather than at a refusal.
  for (const [given, defaults, what] of [
    [words, WORDS, "words"],
    [unavailableWords, UNAVAILABLE_WORDS, "unavailableWords"],
  ]) {
    if (!given || typeof given !== "object") throw new Error(`${what} must be an object`);
    for (const [k, v] of Object.entries(given)) {
      if (!Object.hasOwn(defaults, k)) throw new Error(`${what}: unknown key ${k}`);
      if (typeof v !== typeof defaults[k])
        throw new Error(`${what}.${k} must be a ${typeof defaults[k]}`);
    }
  }
  const W = Object.freeze({ ...WORDS, ...words }),
    U = Object.freeze({ ...UNAVAILABLE_WORDS, ...unavailableWords });
  /**
   * Answers one refused request. @param {"closed"|"renew"|"unavailable"} kind
   * @param {{ workspace?: string | null, issuerDown?: boolean, reason?: string }} o issuerDown: the issuer itself didn't answer (not just
   *   slow); reason: the verdict's reason word
   */
  function refuse(req, res, kind, { workspace = null, issuerDown = false, reason } = {}) {
    const page = isPageLoad(req);
    if (kind === "closed" && isSignInAgain(req) && !SAME_ON_A_FRESH_PASS.has(String(reason)))
      kind = "renew";
    if (kind === "unavailable")
      return page
        ? unavailablePage(req, res, issuerDown, U)
        : json(res, 503, kind, { ok: false, why: U.api, retry: true });
    if (!page) return json(res, 403, kind, { ok: false, why: W.api });
    if (kind === "renew")
      return html(
        res,
        403,
        kind,
        `${HEAD}<title>OpenRig Studio</title><p style="font:16px system-ui;padding:24px">${esc(W.reload)}</p>`,
      );
    if (SAME_ON_A_FRESH_PASS.has(String(reason)))
      return html(
        res,
        403,
        kind,
        `${HEAD}<title>OpenRig Studio</title><main style="font:16px system-ui;padding:24px" data-door-not-yours>` +
          `<p>${esc(W.notYours(workspace))}</p><p>${esc(W.notYoursLine)}</p></main>`,
      );
    return html(
      res,
      403,
      kind,
      `${HEAD}<title>OpenRig Studio</title><main style="font:16px system-ui;padding:24px"><p>${esc(W.ended(workspace))}</p>` +
        `<p>${esc(W.endedLine)}</p><p><a href="/?signin=again" style="display:inline-block;box-sizing:border-box;min-height:44px;padding:12px 18px;border-radius:6px;background:#111;color:#fff;text-decoration:none">${esc(W.again)}</a></p></main>`,
    );
  }
  /** A change or socket from a page that isn't this Studio's: 403, closed. */
  const refuseOrigin = (res) => json(res, 403, "closed", { ok: false, error: W.origin });
  return { refuse, refuseOrigin, words: W, unavailableWords: U };
}

/** A refused upgrade: its status line and kind, then the socket ends. */
export function refuseSocket(socket, kind) {
  if (socket.destroyed || socket.writableEnded) return;
  const status = kind === "unavailable" ? "503 Service Unavailable" : "403 Forbidden";
  try {
    socket.end(
      `HTTP/1.1 ${status}\r\nconnection: close\r\nx-openrig-front-door: ${kind}\r\ncontent-length: 0\r\n\r\n`,
    );
  } catch {
    socket.destroy();
  }
}

// One value-free log line per refusal: the method, the path (no query), and a reason word from a closed set. Never the token, its
// claims, the e-mail or a verifier's message.
const WORD = {
  "no pass": "no pass",
  "no token": "no token",
  "not a pass": "not a pass",
  algorithm: "signature",
  "unknown key": "signature",
  signature: "signature",
  unverifiable: "unverifiable",
  issuer: "issuer",
  audience: "audience",
  expired: "expired",
  "not yet valid": "not yet valid",
  lifetime: "lifetime",
  "keys unavailable": "keys unavailable",
  "verifier error": "verifier error",
  access: "access",
  workspace: "workspace",
  "session ended": "account signed out",
  "session renewed": "session renewed",
  "session unavailable": "session unavailable",
  deadline: "no answer in time",
  "door error": "door error",
  origin: "another site's page",
};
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
export function refusalLine(req, v, kind) {
  const method = /^[A-Z]{1,10}$/.test(String(req.method)) ? req.method : "?";
  const past =
    v.reason === "expired" && Number.isFinite(v.pastExp) ? `, ${v.pastExp} s past exp` : "";
  return `refused ${method} ${safePath(req.url)} (${refusalWord(v.reason)}${past}${v.badClaim ? ", bad claim" : ""}): ${kind}`;
}
