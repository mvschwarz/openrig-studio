// The door's browser sign-in: an OIDC authorization-code flow with PKCE against the configured issuer, the door authenticating itself
// with private_key_jwt signed by THIS machine's own key (never a shared key). Ported from the Hosted edge door's flow, in Node: the flow
// state lives in one MACed cookie per flow (state, nonce, PKCE verifier, return path, host, expiry), the callback trades the code for the
// Studio pass, checks it with the same verifier every request uses, and sets the door's pass cookie for its remaining life.
import crypto from "node:crypto";
import { DOOR_COOKIE } from "./door.mjs";

export const SIGNIN_PREFIX = "/.openrig/signin/";
export const START_PATH = "/.openrig/signin/start";
export const CALLBACK_PATH = "/.openrig/signin/callback";
export const SIGNOUT_PATH = "/.openrig/signin/signout";
export const LEAVE_PATH = "/.openrig/signin/leave";
export const PEOPLE_PATH = "/.openrig/signin/people";
export const MAX_PEOPLE_BYTES = 256 * 1024,
  MAX_PEOPLE = 500;
export const FLOW_COOKIE_PREFIX = "__Host-orc_doorflow_";
export const FLOW_TTL_S = 600,
  ASSERTION_TTL_S = 60,
  MAX_RETURN_PATH = 512;
/** How long the door's cookie outlives its pass: an expired pass is then renewed quietly instead of asking the person to sign in again. */
export const PASS_COOKIE_KEEP_S = 7 * 86_400;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const b64u = (b) => Buffer.from(b).toString("base64url");
const rand = (n) => b64u(crypto.randomBytes(n));
const escHtml = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const cookie = (name, value, maxAge) =>
  `${name}=${value}; Max-Age=${Math.max(0, Math.floor(maxAge))}; Path=/; Secure; HttpOnly; SameSite=Lax`;
export function readCookies(header) {
  const out = new Map();
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).replace(/^[ \t]+|[ \t]+$/g, "");
    if (!out.has(k)) out.set(k, part.slice(i + 1).replace(/^[ \t]+|[ \t]+$/g, ""));
  }
  return out;
}
/** A same-origin return path, never the sign-in routes, never scheme-relative; anything else is "/". */
export function safeReturnPath(raw, host) {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > MAX_RETURN_PATH ||
    // eslint-disable-next-line no-control-regex -- refuses return paths containing control characters
    /[\u0000- \u007f-\u009f]/.test(raw)
  )
    return "/";
  let u;
  try {
    u = new URL(raw, `https://${host}`);
  } catch {
    return "/";
  }
  if (
    u.origin !== `https://${host}` ||
    u.pathname === "/.openrig/signin" ||
    u.pathname.startsWith(SIGNIN_PREFIX)
  )
    return "/";
  const out = u.pathname + u.search;
  return out.startsWith("//") || out.startsWith("/\\") || out.length > MAX_RETURN_PATH ? "/" : out;
}
const flowName = (state) => FLOW_COOKIE_PREFIX + state.slice(0, 16);
const mac = (key, body) => b64u(crypto.createHmac("sha256", key).update(body).digest());

/** A private_key_jwt assertion signed by the machine's own key (an ES256 private KeyObject), kid = its RFC 7638 thumbprint. */
export function clientAssertion({ clientId, aud, key, kid, nowS }) {
  const head = b64u(JSON.stringify({ alg: "ES256", kid, typ: "JWT" })),
    body = b64u(
      JSON.stringify({
        iss: clientId,
        sub: clientId,
        aud,
        jti: rand(18),
        iat: nowS,
        exp: nowS + ASSERTION_TTL_S,
      }),
    );
  return `${head}.${body}.${b64u(crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" }))}`;
}

// The issuer's people-list contract: one signed back-channel read of who can open this Studio, no local admission store.
export function cleanPeople(j) {
  if (!j || typeof j !== "object" || !Array.isArray(j.people)) return null;
  const people = [];
  for (const e of j.people) {
    if (people.length >= MAX_PEOPLE) break;
    if (
      !e ||
      typeof e !== "object" ||
      typeof e.email !== "string" ||
      !/^[^\s@]+@[^\s@]+$/.test(e.email) ||
      e.email.length > 320 ||
      !["admitted", "pending"].includes(e.state)
    )
      continue;
    people.push({
      email: e.email,
      ...(typeof e.role === "string" && e.role.length <= 80 ? { role: e.role } : {}),
      state: e.state,
    });
  }
  return { people };
}
async function readCapped(r, max) {
  if (Number(r.headers.get("content-length") ?? 0) > max) {
    try {
      await r.body?.cancel();
    } catch {}
    return null;
  }
  if (!r.body) return "";
  const reader = r.body.getReader(),
    parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      try {
        await reader.cancel();
      } catch {}
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/**
 * @param {{ issuer: string, clientId: string, host: string, flowKey: Buffer, key: crypto.KeyObject, kid: string,
 *   verify: ((token: string, opts?: { fresh?: boolean }) => Promise<any>) & { leave?: (token: string) => Promise<any> }, fetchImpl?: typeof fetch, nowS?: () => number }} cfg
 */
export function createSignin(cfg) {
  const nowS = cfg.nowS ?? (() => Math.floor(Date.now() / 1000)),
    fetchImpl = cfg.fetchImpl ?? fetch;
  const callback = `https://${cfg.host}${CALLBACK_PATH}`,
    tokenUrl = `${cfg.issuer}/oidc/token`;
  const refuse = (res, status, flowCookie) => {
    res.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...(flowCookie ? { "set-cookie": cookie(flowCookie, "", 0) } : {}),
    });
    res.end("Signing in didn't finish. Go back to the page you came from and try again.\n");
  };
  /** GET /.openrig/signin/start?next=…: to the issuer, with a fresh flow cookie. */
  function start(req, res) {
    const next = new URL(req.url ?? "/", "http://x").searchParams.get("next") ?? "/";
    const state = rand(32),
      nonce = rand(32),
      verifier = rand(48);
    const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
    const body = b64u(
      JSON.stringify({
        v: 1,
        h: cfg.host,
        s: state,
        n: nonce,
        p: verifier,
        r: safeReturnPath(next, cfg.host),
        e: nowS() + FLOW_TTL_S,
      }),
    );
    const q = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: callback,
      scope: "openid email",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    res.writeHead(302, {
      location: `${cfg.issuer}/oidc/authorize?${q}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": cookie(flowName(state), `${body}.${mac(cfg.flowKey, body)}`, FLOW_TTL_S),
    });
    res.end();
  }
  function readFlow(cookies, state) {
    if (typeof state !== "string" || !STATE_RE.test(state)) return null;
    const raw = cookies.get(flowName(state));
    if (!raw) return null;
    const dot = raw.lastIndexOf(".");
    if (dot <= 0) return null;
    const body = raw.slice(0, dot),
      sig = raw.slice(dot + 1),
      want = mac(cfg.flowKey, body);
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)))
      return null;
    let f;
    try {
      f = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    return f &&
      f.v === 1 &&
      f.h === cfg.host &&
      f.s === state &&
      Number.isInteger(f.e) &&
      f.e > nowS()
      ? f
      : null;
  }
  /** GET /.openrig/signin/callback?code&state: the code for the pass, checked as every request is, then the door's cookie. */
  async function callbackHandler(req, res) {
    if (req.method !== "GET") return refuse(res, 405);
    const url = new URL(req.url ?? "/", "http://x"),
      state = url.searchParams.get("state"),
      code = url.searchParams.get("code");
    const cookies = readCookies(req.headers.cookie);
    const name = typeof state === "string" && STATE_RE.test(state) ? flowName(state) : null;
    const flow = readFlow(cookies, state);
    if (
      !flow ||
      url.searchParams.has("error") ||
      typeof code !== "string" ||
      !code ||
      code.length > 2048
    )
      return refuse(res, 400, name);
    let tokens;
    try {
      const r = await fetchImpl(tokenUrl, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callback,
          client_id: cfg.clientId,
          code_verifier: flow.p,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: clientAssertion({
            clientId: cfg.clientId,
            aud: tokenUrl,
            key: cfg.key,
            kid: cfg.kid,
            nowS: nowS(),
          }),
        }),
      });
      if (!r.ok) return refuse(res, 502, name);
      tokens = await r.json();
    } catch {
      return refuse(res, 502, name);
    }
    // PKCE binds the code to this flow's own verifier; the pass is checked exactly as every later request is (issuer, audience = this client,
    // lifetime). The id_token's nonce check is the review's to weigh: PKCE already stops a planted code.
    const v =
      typeof tokens?.studio_token === "string" ? await cfg.verify(tokens.studio_token) : null;
    if (!v?.ok) return refuse(res, 502, name);
    res.writeHead(303, {
      location: flow.r,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      // The cookie outlives the pass (PASS_COOKIE_KEEP_S), so an expired pass still reaches the door and reads "renew", not "closed".
      "set-cookie": [
        cookie(DOOR_COOKIE, tokens.studio_token, v.exp - nowS() + PASS_COOKIE_KEEP_S),
        cookie(name, "", 0),
      ],
    });
    res.end();
  }
  /** The issuer's sign-out window leaving this Studio: GET /.openrig/signin/leave?back=<issuer>/signout/return?t=…&lt=…
   * Clears this door's own cookies only on the issuer's leave token for THIS client (verify.leave), so no other page can sign the person
   * out by sending them here. With a live pass, only that person's, and only a pass issued no later than the token: an old leave link
   * opened after a fresh sign-in (history, Back) never clears the new pass; a kept pass is reported (left=kept). No pass, or one that
   * is definitively invalid or expired: cleared (nothing usable is lost). A pass the door can't check now (keys unavailable, a key no
   * fresh lookup answered for, a clock that makes it not yet valid, a verifier failure): kept, and no return, so the issuer reads not
   * reached. A missing or bad token clears nothing and says so.
   * Known limit: the keep decision is made on the cookie this request carried. If another tab completes a sign-in while this leave is in
   * flight, the response's Max-Age=0 can remove that newer pass too (cookies are replaced by name; RFC 6265 4.1.1): sign in again.
   * Makes no sign-out API request to the issuer (checking a pass or token may fetch its keys). */
  async function leave(req, res) {
    const headers = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    if (req.method !== "GET") {
      res.writeHead(405, { ...headers, allow: "GET" });
      return res.end();
    }
    let back, lt;
    try {
      const q = new URL(req.url ?? "/", "https://local.invalid").searchParams;
      const backs = q.getAll("back"),
        lts = q.getAll("lt");
      const raw = backs.length === 1 ? backs[0] : null;
      // eslint-disable-next-line no-control-regex -- Redirect targets cannot contain control bytes.
      if (!raw || raw.length > 8192 || /[\u0000-\u0020\u007f-\u009f]/.test(raw))
        throw new Error("return");
      back = new URL(raw);
      const tokens = back.searchParams.getAll("t");
      if (
        back.protocol !== "https:" ||
        back.origin !== new URL(cfg.issuer).origin ||
        back.username ||
        back.password ||
        back.hash ||
        back.pathname !== "/signout/return" ||
        [...back.searchParams.keys()].length !== 1 ||
        tokens.length !== 1 ||
        !/^lc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(tokens[0])
      )
        throw new Error("return");
      lt = lts.length === 1 ? lts[0] : null;
    } catch {
      res.writeHead(400, headers);
      return res.end();
    }
    // The door couldn't check (its issuer keys unavailable): nothing is cleared, and no return goes back, so the issuer's window reads
    // this Studio as not reached and offers Retry. Only a pass that is absent, or definitively invalid or expired, is ever cleared.
    const unchecked = () => {
      res.writeHead(503, {
        ...headers,
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "30",
      });
      return res.end(
        "This Studio couldn't check its sign-in just now, so nothing was changed. Try signing out again in a moment.\n",
      );
    };
    const token = lt && typeof cfg.verify?.leave === "function" ? await cfg.verify.leave(lt) : null;
    if (token?.reason === "keys unavailable" || token?.reason === "verifier error")
      return unchecked();
    if (!token?.ok || token.aud !== cfg.clientId) {
      // One action, named: where the person signs out themselves, the sign-in service's home (its Sign out is there). Never its
      // signed-out page, which would say they're signed out while this Studio still holds their pass. A fixed page: no script,
      // nothing from the request.
      const out = `${cfg.issuer}/`,
        where = new URL(cfg.issuer).host;
      res.writeHead(403, {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
          `<title>Sign-out link not valid</title><main style="font:16px system-ui;padding:24px;max-width:36em">` +
          `<h1 style="font-size:20px">This sign-out link isn't valid here.</h1><p>Nothing on this Studio was changed.</p>` +
          `<p>To sign out, use Sign out on <a href="${escHtml(out)}" style="display:inline-block;min-height:44px;line-height:44px">${escHtml(where)}</a>.</p></main>\n`,
      );
    }
    const jar = readCookies(req.headers?.cookie),
      passValue = jar.get(DOOR_COOKIE);
    // fresh: an unknown key is looked up now, past the refetch throttle (the token above already verified, so no outside page can make
    // the door fetch), so a pass on a just-rotated key is judged like any other. A pass on a key still unknown after that is KEPT, never
    // cleared: a key-set answer can be a cached copy from before the issuer swapped its key, so it can't prove the key isn't the
    // issuer's. Also kept: keys unavailable, a time-dependent refusal (this Studio's clock may have stepped back) and the verifier's own
    // failure. A pass the door can't verify opens nothing, so keeping it costs nothing.
    const pass =
      passValue && passValue.length <= 8192 ? await cfg.verify(passValue, { fresh: true }) : null;
    if (
      pass &&
      !pass.ok &&
      (pass.reason === "keys unavailable" || pass.transient || pass.reason === "unknown key")
    )
      return unchecked();
    // A live pass the window isn't signing out (another subject's, or one issued after the token: a later sign-in) is kept, and the
    // return says so (left=kept), so the issuer shows this Studio as still signed in, never as signed out. Milliseconds order the two
    // when both carry them; a pass without them is compared in whole seconds.
    const later =
      Number.isSafeInteger(pass?.ims) && Number.isSafeInteger(token.ims)
        ? pass.ims > token.ims
        : pass?.iat > token.iat;
    const keep = !!pass?.ok && (!token.subs.includes(pass.sub) || later);
    const cleared = [];
    if (!keep) {
      cleared.push(cookie(DOOR_COOKIE, "", 0));
      for (const name of jar.keys())
        if (name.startsWith(FLOW_COOKIE_PREFIX)) cleared.push(cookie(name, "", 0));
    }
    if (keep) back.searchParams.set("left", "kept");
    res.writeHead(303, {
      ...headers,
      location: back.href,
      ...(cleared.length ? { "set-cookie": cleared } : {}),
    });
    return res.end();
  }
  /** Same-origin sign-out: end this person's sessions at the issuer (its Studio sign-out back-channel), then clear the local cookie. */
  async function signout(req, res) {
    if (req.method !== "POST" || req.headers.origin !== `https://${cfg.host}`) {
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("Not from this page.\n");
    }
    const pass = readCookies(req.headers.cookie).get(DOOR_COOKIE);
    let revoked = !pass;
    if (pass && pass.length <= 8192) {
      const url = `${cfg.issuer}/api/studio/signout`;
      try {
        const r = await fetchImpl(url, {
          method: "POST",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: new URLSearchParams({
            client_id: cfg.clientId,
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: clientAssertion({
              clientId: cfg.clientId,
              aud: url,
              key: cfg.key,
              kid: cfg.kid,
              nowS: nowS(),
            }),
            pass,
          }),
        });
        try {
          await r.body?.cancel();
        } catch {
          /* nothing to drain */
        }
        revoked = r.status === 204;
      } catch {
        revoked = false;
      }
    }
    // Only this door's own cookie (host-only, __Host-): never Clear-Site-Data, which clears every cookie of the registrable domain.
    const h = {
      "cache-control": "no-store",
      "set-cookie": cookie(DOOR_COOKIE, "", 0),
      "referrer-policy": "no-referrer",
    };
    if (revoked) {
      res.writeHead(303, { ...h, location: "/" });
      return res.end();
    }
    res.writeHead(502, {
      ...h,
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    });
    res.end(
      // The issuer's own Sign out (it asks, then leaves every Studio), never its signed-out page: this one wasn't finished.
      `We couldn't finish signing you out.\nTo be sure, use Sign out on ${new URL(cfg.issuer).host}: ${cfg.issuer}/logout\n`,
    );
  }
  /** GET the issuer's current admission list, authenticated by this machine and the viewer's verified pass. */
  async function peopleList(req, res) {
    const headers = {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    const answer = (status, body) => {
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET", "cache-control": "no-store" });
      return res.end();
    }
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin")
      return answer(403, { ok: false, why: "This request didn't come from this Studio." });
    const pass = readCookies(req.headers.cookie).get(DOOR_COOKIE);
    const v = pass && pass.length <= 8192 ? await cfg.verify(pass) : null;
    if (!v?.ok) return answer(401, { ok: false, why: "Sign in to this Studio first." });
    const url = `${cfg.issuer}/api/studio/people-list`;
    let r;
    try {
      r = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: clientAssertion({
            clientId: cfg.clientId,
            aud: url,
            key: cfg.key,
            kid: cfg.kid,
            nowS: nowS(),
          }),
          pass,
        }),
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return answer(502, { ok: false, why: "unreachable" });
    }
    if (r.status !== 200) {
      try {
        await r.body?.cancel();
      } catch {}
      return r.status === 403
        ? answer(403, { ok: false, why: "ended" })
        : answer(502, { ok: false, why: "unavailable" });
    }
    let body = null;
    try {
      const text = await readCapped(r, MAX_PEOPLE_BYTES);
      body = text === null ? null : cleanPeople(JSON.parse(text));
    } catch {}
    return body
      ? answer(200, { ok: true, ...body })
      : answer(502, { ok: false, why: "unavailable" });
  }
  return { start, callback: callbackHandler, signout, leave, peopleList };
}
