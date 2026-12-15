// The door's browser sign-in (OIDC code + PKCE, private_key_jwt by the machine's own key).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createSignin,
  safeReturnPath,
  readCookies,
  clientAssertion,
  CALLBACK_PATH,
  PASS_COOKIE_KEEP_S,
} from "../src/signin.mjs";

const key = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const res = () => {
  const r = { status: 0, headers: {}, body: "" };
  r.writeHead = (s, h) => {
    r.status = s;
    r.headers = h ?? {};
  };
  r.end = (b) => {
    r.body = b ?? "";
  };
  return r;
};
function signin({
  token = { ok: true, status: 200, json: async () => ({ studio_token: "good" }) },
  verify = async (t) =>
    t === "good" ? { ok: true, exp: Math.floor(Date.now() / 1000) + 3600 } : { ok: false },
} = {}) {
  const calls = [];
  const s = createSignin({
    issuer: "https://app.example",
    clientId: "stc123",
    host: "me.example",
    flowKey: crypto.randomBytes(32),
    key: key.privateKey,
    kid: "k1",
    verify,
    fetchImpl: async (u, init) => {
      calls.push({ u, init });
      return token;
    },
  });
  return { s, calls };
}

test("start: to the issuer's authorize with PKCE S256, this host's exact callback, and a MACed flow cookie", () => {
  const { s } = signin(),
    r = res();
  s.start({ url: "/.openrig/signin/start?next=%2Fagents" }, r);
  assert.equal(r.status, 302);
  const u = new URL(r.headers.location);
  assert.equal(u.origin + u.pathname, "https://app.example/oidc/authorize");
  assert.equal(u.searchParams.get("redirect_uri"), `https://me.example${CALLBACK_PATH}`);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.match(
    r.headers["set-cookie"],
    /^__Host-orc_doorflow_[A-Za-z0-9_-]{16}=.+; Max-Age=600; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
  );
});

test("callback: the code for the pass with a machine-key assertion; the pass checked; the door cookie set; back to the page", async () => {
  const { s, calls } = signin(),
    r1 = res();
  s.start({ url: "/.openrig/signin/start?next=%2Fagents" }, r1);
  const state = new URL(r1.headers.location).searchParams.get("state"),
    flow = r1.headers["set-cookie"].split(";")[0];
  const r2 = res();
  await s.callback(
    { method: "GET", url: `${CALLBACK_PATH}?code=abc&state=${state}`, headers: { cookie: flow } },
    r2,
  );
  assert.equal(r2.status, 303);
  assert.equal(r2.headers.location, "/agents");
  assert.match(
    r2.headers["set-cookie"][0],
    /^__Host-orc_door=good; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
  );
  // The cookie outlives the pass, so an expired pass still reaches the door and is renewed quietly (403 renew), not refused as closed.
  assert.ok(
    Number(/Max-Age=(\d+)/.exec(r2.headers["set-cookie"][0])[1]) > PASS_COOKIE_KEEP_S,
    "kept past the pass's own end",
  );
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.ok(body.get("code_verifier"));
  const [h, c, sig] = body.get("client_assertion").split(".");
  assert.equal(JSON.parse(Buffer.from(h, "base64url")).kid, "k1");
  assert.ok(
    crypto.verify(
      "sha256",
      Buffer.from(`${h}.${c}`),
      { key: key.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64url"),
    ),
    "signed by the machine's own key",
  );
});

test("callback refusals: no flow, a forged flow, an error, a pass that doesn't check out", async () => {
  const { s } = signin(),
    r = res();
  await s.callback(
    { method: "GET", url: `${CALLBACK_PATH}?code=abc&state=${"a".repeat(43)}`, headers: {} },
    r,
  );
  assert.equal(r.status, 400);
  const bad = signin({ verify: async () => ({ ok: false }) }),
    r1 = res();
  bad.s.start({ url: "/" }, r1);
  const state = new URL(r1.headers.location).searchParams.get("state"),
    r2 = res();
  await bad.s.callback(
    {
      method: "GET",
      url: `${CALLBACK_PATH}?code=abc&state=${state}`,
      headers: { cookie: r1.headers["set-cookie"].split(";")[0] },
    },
    r2,
  );
  assert.equal(r2.status, 502);
  const forged = r1.headers["set-cookie"].split(";")[0].replace(/\.[^.]+$/, ".AAAA"),
    r3 = res();
  await bad.s.callback(
    { method: "GET", url: `${CALLBACK_PATH}?code=abc&state=${state}`, headers: { cookie: forged } },
    r3,
  );
  assert.equal(r3.status, 400);
});

test("return paths stay on this host and off the sign-in routes; cookies parse as the browser sends them", () => {
  assert.equal(safeReturnPath("/agents?x=1", "me.example"), "/agents?x=1");
  for (const bad of [
    "https://evil.example/",
    "//evil.example",
    "/.//evil.example",
    "/.openrig/signin/start",
    "/\u0000x",
  ])
    assert.equal(safeReturnPath(bad, "me.example"), "/", bad);
  assert.equal(readCookies("a=1; b = 2").get("b"), "2");
  assert.ok(
    clientAssertion({
      clientId: "c",
      aud: "https://x",
      key: key.privateKey,
      kid: "k",
      nowS: 1,
    }).split(".").length === 3,
  );
});

test("sign-out: same origin only; clears the door's cookie", () => {
  const { s } = signin(),
    no = res();
  s.signout({ method: "POST", headers: { origin: "https://evil.example" } }, no);
  assert.equal(no.status, 403);
  const ok = res();
  s.signout({ method: "POST", headers: { origin: "https://me.example" } }, ok);
  assert.equal(ok.status, 303);
  assert.match(ok.headers["set-cookie"], /^__Host-orc_door=; Max-Age=0/);
  assert.equal(
    ok.headers["clear-site-data"],
    undefined,
    "never Clear-Site-Data: it clears every cookie of the registrable domain",
  );
});

test("sign-out ends the person's issuer session with this machine's signed assertion and pass", async () => {
  const { s, calls } = signin({ token: new Response(null, { status: 204 }) });
  const r = res();
  await s.signout(
    { method: "POST", headers: { origin: "https://me.example", cookie: "__Host-orc_door=good" } },
    r,
  );
  assert.equal(r.status, 303);
  assert.equal(calls.length, 1);
  const { u, init } = calls[0];
  assert.equal(u, "https://app.example/api/studio/signout");
  assert.equal(init.redirect, "manual");
  const body = new URLSearchParams(init.body);
  assert.equal(body.get("pass"), "good");
  assert.equal(body.get("client_id"), "stc123");
  const [h, c, sig] = body.get("client_assertion").split("."),
    claims = JSON.parse(Buffer.from(c, "base64url"));
  assert.equal(claims.aud, u);
  assert.equal(claims.iss, "stc123");
  assert.ok(
    crypto.verify(
      "sha256",
      Buffer.from(`${h}.${c}`),
      { key: key.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64url"),
    ),
  );
  assert.match(r.headers["set-cookie"], /^__Host-orc_door=; Max-Age=0/);
});

test("sign-out never claims success when the issuer cannot end the session", async () => {
  for (const status of [200, 302, 403, 503]) {
    const { s } = signin({ token: new Response(null, { status }) });
    const r = res();
    await s.signout(
      { method: "POST", headers: { origin: "https://me.example", cookie: "__Host-orc_door=good" } },
      r,
    );
    assert.equal(r.status, 502);
    assert.equal(r.headers.location, undefined);
    assert.match(r.body, /couldn't finish signing you out/);
    // It points to the issuer's own Sign out, never its signed-out page (this sign-out didn't finish).
    assert.match(r.body, /To be sure, use Sign out on [^:\n]+: https:\/\/[^/\s]+\/logout\n$/);
    assert.doesNotMatch(r.body, /signed-out/);
    assert.match(r.headers["set-cookie"], /^__Host-orc_door=; Max-Age=0/);
  }
  const { s, calls } = signin({ token: new Response(null, { status: 204 }) });
  const r = res();
  await s.signout(
    { method: "POST", headers: { origin: "https://evil.example", cookie: "__Host-orc_door=good" } },
    r,
  );
  assert.equal(r.status, 403);
  assert.equal(calls.length, 0);
});

const peopleRequest = (headers = {}) => ({
  method: "GET",
  headers: { cookie: "__Host-orc_door=good", "sec-fetch-site": "same-origin", ...headers },
});
test("people list: the machine signs the exact audience; the verified viewer's pass is sent privately; only admission fields return", async () => {
  const { s, calls } = signin({
    token: Response.json({
      people: [
        { email: "owner@example.com", role: "owner", state: "admitted", secret: "discard" },
        { email: "colleague@example.com", role: "collaborator", state: "pending" },
        { email: "reviewer@example.com", role: "evaluator", state: "admitted" },
        { email: "another@example.com", role: "another label", state: "admitted" },
        { email: "unlabelled@example.com", state: "admitted" },
        { email: "x", role: "evaluator", state: "admitted" },
      ],
    }),
  });
  const r = res();
  await s.peopleList(peopleRequest(), r);
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(r.body), {
    ok: true,
    people: [
      { email: "owner@example.com", role: "owner", state: "admitted" },
      { email: "colleague@example.com", role: "collaborator", state: "pending" },
      { email: "reviewer@example.com", role: "evaluator", state: "admitted" },
      { email: "another@example.com", role: "another label", state: "admitted" },
      { email: "unlabelled@example.com", state: "admitted" },
    ],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].u, "https://app.example/api/studio/people-list");
  assert.equal(calls[0].init.redirect, "manual");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("pass"), "good");
  assert.equal(body.get("client_id"), "stc123");
  const [h, c, sig] = body.get("client_assertion").split(".");
  const claims = JSON.parse(Buffer.from(c, "base64url"));
  assert.equal(claims.aud, calls[0].u);
  assert.equal(claims.iss, "stc123");
  assert.ok(
    crypto.verify(
      "sha256",
      Buffer.from(`${h}.${c}`),
      { key: key.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig, "base64url"),
    ),
  );
});
test("people list: every admitted viewer can read it regardless of role label", async () => {
  for (const access of ["owner", "collaborator", "evaluator", "another label", undefined]) {
    const { s, calls } = signin({
      verify: async () => ({ ok: true, access }),
      token: Response.json({ people: [] }),
    });
    const r = res();
    await s.peopleList(peopleRequest(), r);
    assert.equal(r.status, 200, String(access));
    assert.equal(calls.length, 1);
  }
});
test("people list: invalid viewers, cross-site reads and writes never ask Cloud", async () => {
  for (const [request, verify, status, why] of [
    [
      peopleRequest({ cookie: "" }),
      async () => ({ ok: true }),
      401,
      "Sign in to this Studio first.",
    ],
    [peopleRequest(), async () => ({ ok: false }), 401, "Sign in to this Studio first."],
    [
      peopleRequest({ "sec-fetch-site": "cross-site" }),
      async () => ({ ok: true }),
      403,
      "This request didn't come from this Studio.",
    ],
    [{ ...peopleRequest(), method: "POST" }, async () => ({ ok: true }), 405, null],
  ]) {
    const { s, calls } = signin({ verify }),
      r = res();
    await s.peopleList(request, r);
    assert.equal(r.status, status);
    if (why) assert.equal(JSON.parse(r.body).why, why);
    assert.equal(calls.length, 0);
  }
});
test("people list: ended admission and failed, oversized or malformed Cloud answers stay refused", async () => {
  for (const [token, status, why] of [
    [new Response("", { status: 403 }), 403, "ended"],
    [new Response("", { status: 302 }), 502, "unavailable"],
    [Response.json({ wrong: [] }), 502, "unavailable"],
    [new Response("x".repeat(256 * 1024 + 1)), 502, "unavailable"],
    [
      new Response("{}", { headers: { "content-length": String(256 * 1024 + 1) } }),
      502,
      "unavailable",
    ],
  ]) {
    const { s } = signin({ token }),
      r = res();
    await s.peopleList(peopleRequest(), r);
    assert.equal(r.status, status);
    assert.equal(JSON.parse(r.body).why, why);
  }
});

const leaveContinuation = "lc1." + "a".repeat(40) + "." + "b".repeat(43);
const issuerLeaveBack = "https://app.example/signout/return?t=" + leaveContinuation;
// The issuer's leave token and passes, signed with a real key and checked by the real verifier (its JWKS served locally).
const issuerKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const strangerKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwks = {
  keys: [
    { ...issuerKey.publicKey.export({ format: "jwk" }), kid: "iss1", use: "sig", alg: "ES256" },
  ],
};
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (typ, claims, k = issuerKey.privateKey, kid = "iss1") => {
  const input = b64({ alg: "ES256", typ, kid }) + "." + b64(claims);
  return (
    input +
    "." +
    crypto
      .sign("sha256", Buffer.from(input), { key: k, dsaEncoding: "ieee-p1363" })
      .toString("base64url")
  );
};
const T = () => Math.floor(Date.now() / 1000);
const lt = (over = {}, k, kid) =>
  jwt(
    "openrig-leave+jwt",
    {
      iss: "https://app.example",
      aud: "stc123",
      sub: "person-1",
      iat: T() - 30,
      exp: T() + 570,
      jti: "n1",
      ...over,
    },
    k,
    kid,
  );
const passJwt = (over = {}) =>
  jwt("openrig-studio+jwt", {
    iss: "https://app.example",
    aud: "stc123",
    sub: "person-1",
    email: "p@example.com",
    access: "owner",
    workspace: "full",
    epoch: "e".repeat(22),
    jti: "j1",
    iat: T() - 3600,
    exp: T() + 3600,
    ...over,
  });
async function leaveSignin({ fetchImpl, now } = {}) {
  const { createPassVerifier } = await import("../../lib/signed-pass/verifier.mjs");
  const verify = createPassVerifier({
    issuer: "https://app.example",
    aud: "stc123",
    jwksUrl: "https://app.example/oidc/jwks",
    fetchImpl:
      fetchImpl ??
      (async () => ({ ok: true, headers: { get: () => null }, json: async () => jwks })),
    ...(now ? { now } : {}),
  });
  return signin({ verify });
}
const leaveReq = (params, cookie = "") => ({
  method: "GET",
  url: "/.openrig/signin/leave?" + new URLSearchParams(params),
  headers: cookie ? { cookie } : {},
});
const flowName = "__Host-orc_doorflow_" + "a".repeat(16);

test("leave on the issuer's leave token clears only this browser's door and flow cookies, with no back-channel", async () => {
  const { s, calls } = await leaveSignin(),
    r = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt() },
      "__Host-orc_door=" + passJwt() + "; " + flowName + "=flow-A; other=keep",
    ),
    r,
  );
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, issuerLeaveBack);
  assert.equal(calls.length, 0);
  assert.deepEqual(r.headers["set-cookie"], [
    "__Host-orc_door=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
    flowName + "=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
  ]);
});
test("another page's leave link signs no one out: no token, or a forged, expired, other-Studio, other-issuer or wrong-kind one", async () => {
  const { s } = await leaveSignin();
  const cookie = "__Host-orc_door=" + passJwt() + "; " + flowName + "=f";
  const bad = {
    missing: null,
    forged: lt({}, strangerKey.privateKey, "iss1"),
    expired: lt({ iat: T() - 700, exp: T() - 100 }),
    "another Studio": lt({ aud: "stc999" }),
    "another issuer": lt({ iss: "https://elsewhere.example" }),
    "a pass, not a leave token": passJwt(),
    "too long a life": lt({ iat: T() - 10, exp: T() + 3600 }),
    "no nonce": lt({ jti: "" }),
  };
  for (const [why, token] of Object.entries(bad)) {
    const r = res();
    await s.leave(
      leaveReq(token ? { back: issuerLeaveBack, lt: token } : { back: issuerLeaveBack }, cookie),
      r,
    );
    assert.equal(r.status, 403, why);
    assert.equal(r.headers["set-cookie"], undefined, why);
    assert.equal(r.headers.location, undefined, why);
    assert.match(r.body, /isn't valid here/, why);
    // One named action: sign out on the sign-in service itself, its home by its host. Never its signed-out page. No script.
    assert.match(r.headers["content-type"], /^text\/html/, why);
    assert.match(
      r.body,
      /To sign out, use Sign out on <a href="https:\/\/app\.example\/"[^>]*>app\.example<\/a>\./,
      why,
    );
    assert.equal((r.body.match(/<a /g) ?? []).length, 1, why);
    assert.doesNotMatch(r.body, /signed-out/, why);
    assert.match(r.body, /Nothing on this Studio was changed\./, why);
    assert.doesNotMatch(r.body, /<script/i, why);
    assert.match(r.headers["content-security-policy"], /default-src 'none'/, why);
  }
  const two = res();
  await s.leave(
    leaveReq(
      [
        ["back", issuerLeaveBack],
        ["lt", lt()],
        ["lt", lt()],
      ],
      cookie,
    ),
    two,
  );
  assert.equal(two.status, 403, "two tokens");
});
const keptBack = issuerLeaveBack + "&left=kept";
test("an old leave link opened after a fresh sign-in keeps the new pass and says so; another person's pass is kept too", async () => {
  const { s } = await leaveSignin();
  const old = lt({ iat: T() - 300, exp: T() + 300 });
  const r = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: old },
      "__Host-orc_door=" + passJwt({ iat: T() - 60, jti: "j2" }) + "; " + flowName + "=f",
    ),
    r,
  );
  assert.equal(r.status, 303);
  assert.equal(
    r.headers.location,
    keptBack,
    "the issuer is told it was kept, never that it signed out",
  );
  assert.equal(r.headers["set-cookie"], undefined, "the fresh pass and its flows are untouched");
  const other = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt() },
      "__Host-orc_door=" + passJwt({ sub: "person-2" }),
    ),
    other,
  );
  assert.equal(other.headers["set-cookie"], undefined);
  assert.equal(other.headers.location, keptBack);
});
test("within one second, the milliseconds decide: a sign-in after the token is kept, one before it is signed out", async () => {
  const { s } = await leaveSignin();
  const t = T() - 30,
    token = lt({ iat: t, ims: t * 1000 + 400 });
  const later = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: token },
      "__Host-orc_door=" + passJwt({ iat: t, ims: t * 1000 + 900 }),
    ),
    later,
  );
  assert.equal(later.headers["set-cookie"], undefined);
  assert.equal(later.headers.location, keptBack);
  const earlier = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: token },
      "__Host-orc_door=" + passJwt({ iat: t, ims: t * 1000 + 100 }),
    ),
    earlier,
  );
  assert.equal(earlier.headers["set-cookie"].length, 1);
  assert.equal(earlier.headers.location, issuerLeaveBack);
  const noMs = res();
  await s.leave(
    leaveReq({ back: issuerLeaveBack, lt: token }, "__Host-orc_door=" + passJwt({ iat: t })),
    noMs,
  );
  assert.equal(
    noMs.headers["set-cookie"].length,
    1,
    "a pass without milliseconds: whole seconds, the same second is the token's",
  );
});
test("one token covers every subject the browser holds the Studio as (a person who is also its reviewer)", async () => {
  const { s } = await leaveSignin();
  const r = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt({ sub: "person-1", subs: ["person-1", "reviewer-1"] }) },
      "__Host-orc_door=" + passJwt({ sub: "reviewer-1", access: "evaluator" }),
    ),
    r,
  );
  assert.equal(r.headers["set-cookie"].length, 1);
  assert.equal(r.headers.location, issuerLeaveBack);
  for (const subs of [[], ["other"], "person-1", ["a", "b", "c", "d", "e"]]) {
    const bad = res();
    await s.leave(
      leaveReq({ back: issuerLeaveBack, lt: lt({ subs }) }, "__Host-orc_door=" + passJwt()),
      bad,
    );
    assert.equal(bad.status, 403, JSON.stringify(subs));
  }
});
test("no pass, or one that no longer verifies: cleared and returned; other methods refuse", async () => {
  const { s } = await leaveSignin();
  const none = res();
  await s.leave(leaveReq({ back: issuerLeaveBack, lt: lt() }), none);
  assert.equal(none.status, 303);
  assert.equal(none.headers["set-cookie"].length, 1);
  const expired = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt() },
      "__Host-orc_door=" + passJwt({ iat: T() - 8 * 3600, exp: T() - 1 }),
    ),
    expired,
  );
  assert.equal(expired.status, 303);
  assert.equal(expired.headers["set-cookie"].length, 1);
  const bad = res();
  await s.leave({ method: "POST", url: "/.openrig/signin/leave", headers: {} }, bad);
  assert.equal(bad.status, 405);
});
for (const back of [
  "https://elsewhere.example/",
  "http://app.example/",
  "https://app.example:444/",
  "https://name:pass@app.example/",
  "/relative",
  "blob:https://app.example/fixture",
  "https://app.example/unrelated?t=" + leaveContinuation,
  "https://app.example/signout/return",
  "https://app.example/signout/return?t=",
  "https://app.example/signout/return?t=wrong",
  issuerLeaveBack + "&t=" + leaveContinuation,
  issuerLeaveBack + "&next=elsewhere",
  issuerLeaveBack + "#fragment",
])
  test("leave refuses a foreign or malformed return before anything else " + back, async () => {
    const { s, calls } = await leaveSignin(),
      r = res();
    await s.leave(leaveReq({ back, lt: lt() }, "__Host-orc_door=" + passJwt()), r);
    assert.equal(r.status, 400);
    assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(calls.length, 0);
  });
test("leave refuses ambiguous return parameters before clearing cookies", async () => {
  const { s } = await leaveSignin(),
    r = res();
  await s.leave(
    leaveReq(
      [
        ["back", issuerLeaveBack],
        ["back", issuerLeaveBack],
        ["lt", lt()],
      ],
      "__Host-orc_door=keep",
    ),
    r,
  );
  assert.equal(r.status, 400);
  assert.equal(r.headers["set-cookie"], undefined);
});

test("a pass the door can't check now (keys unavailable) is kept and the Studio reads not reached: no Set-Cookie, no return", async () => {
  // The leave token's key (iss1) is cached; the pass is signed with a rotated key (iss2) the door hasn't seen; the keys fetch then fails.
  const rotated = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  let clock = Date.now(),
    up = true;
  const { s } = await leaveSignin({
    now: () => clock,
    fetchImpl: async () => {
      if (!up) throw new Error("issuer keys unreachable");
      return { ok: true, headers: { get: () => null }, json: async () => jwks };
    },
  });
  const warm = res();
  await s.leave(leaveReq({ back: issuerLeaveBack, lt: lt() }), warm);
  assert.equal(warm.status, 303, "the leave key is cached");
  clock += 60_000;
  up = false;
  const newer = jwt(
    "openrig-studio+jwt",
    {
      iss: "https://app.example",
      aud: "stc123",
      sub: "person-1",
      email: "p@example.com",
      access: "owner",
      workspace: "full",
      epoch: "e".repeat(22),
      jti: "j9",
      iat: T() - 10,
      exp: T() + 3600,
    },
    rotated.privateKey,
    "iss2",
  );
  const r = res();
  await s.leave(leaveReq({ back: issuerLeaveBack, lt: lt() }, "__Host-orc_door=" + newer), r);
  assert.equal(r.status, 503);
  assert.equal(r.headers["set-cookie"], undefined, "kept");
  assert.equal(r.headers.location, undefined, "no return, so no success");
  assert.match(r.body, /couldn't check its sign-in/);
});
test("inside the refetch throttle, a pass on a key the cache hasn't seen is looked up fresh, never erased on a stale cache", async () => {
  // The leave key (iss1) was fetched 5 s ago; the issuer has since published a rotated key (iss2) and signed a newer pass with it.
  const rotated = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  let clock = Date.now(),
    published = jwks,
    fetches = 0;
  const { s } = await leaveSignin({
    now: () => clock,
    fetchImpl: async () => {
      fetches++;
      const body = published;
      return { ok: true, headers: { get: () => null }, json: async () => body };
    },
  });
  const warm = res();
  await s.leave(leaveReq({ back: issuerLeaveBack, lt: lt() }), warm);
  assert.equal(warm.status, 303);
  clock += 5_000; // well inside the 30 s throttle
  published = {
    keys: [
      ...jwks.keys,
      { ...rotated.publicKey.export({ format: "jwk" }), kid: "iss2", use: "sig", alg: "ES256" },
    ],
  };
  const t = T();
  const newer = jwt(
    "openrig-studio+jwt",
    {
      iss: "https://app.example",
      aud: "stc123",
      sub: "person-1",
      email: "p@example.com",
      access: "owner",
      workspace: "full",
      epoch: "e".repeat(22),
      jti: "j9",
      iat: t - 1,
      exp: t + 3600,
    },
    rotated.privateKey,
    "iss2",
  );
  const before = fetches,
    r = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt({ iat: t - 30, exp: t + 570 }) },
      "__Host-orc_door=" + newer,
    ),
    r,
  );
  assert.equal(fetches, before + 1, "looked up now, past the throttle");
  assert.equal(r.status, 303);
  assert.equal(r.headers["set-cookie"], undefined, "the newer pass is kept");
  assert.equal(new URL(r.headers.location).searchParams.get("left"), "kept");
  // A key still unknown after the fresh lookup is KEPT (503, no return): a key-set answer can be a cached copy from before the
  // issuer swapped its key, so it can't prove the key isn't the issuer's.
  const ghost = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const unknown = jwt(
    "openrig-studio+jwt",
    {
      iss: "https://app.example",
      aud: "stc123",
      sub: "person-1",
      email: "p@example.com",
      epoch: "e".repeat(22),
      jti: "j8",
      iat: t - 1,
      exp: t + 3600,
    },
    ghost.privateKey,
    "gone",
  );
  const g = res();
  await s.leave(leaveReq({ back: issuerLeaveBack, lt: lt() }, "__Host-orc_door=" + unknown), g);
  assert.equal(g.status, 503);
  assert.equal(g.headers["set-cookie"], undefined, "kept: an unknown key never clears a pass");
  assert.equal(g.headers.location, undefined);
});
test("a pass this Studio's clock calls not yet valid, or a verifier failure, is kept: 503, no return", async () => {
  // The door's clock stepped back after it accepted a fresh pass: the pass now reads as issued in the future.
  let clock = Date.now();
  const { s } = await leaveSignin({ now: () => clock });
  const t = T();
  const fresh = passJwt({ iat: t, exp: t + 3600 });
  clock -= 600_000;
  const r = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt({ iat: t - 900, exp: t - 400 }) },
      "__Host-orc_door=" + fresh,
    ),
    r,
  );
  assert.equal(r.status, 503);
  assert.equal(r.headers["set-cookie"], undefined, "kept");
  assert.equal(r.headers.location, undefined);
  // The verifier's own failure (not the token's defect) is indeterminate too.
  const verify = async () => ({ ok: false, reason: "verifier error", transient: true });
  verify.leave = async () => ({
    ok: true,
    via: "leave",
    aud: "stc123",
    sub: "person-1",
    subs: ["person-1"],
    iat: t,
    ims: null,
  });
  const broken = signin({ verify }).s,
    b = res();
  await broken.leave(leaveReq({ back: issuerLeaveBack, lt: "x" }, "__Host-orc_door=" + fresh), b);
  assert.equal(b.status, 503);
  assert.equal(b.headers["set-cookie"], undefined);
  // An unknown key that no lookup answered for (defense in depth: fresh always asks) is kept too.
  const unasked = async () => ({ ok: false, reason: "unknown key", checked: false });
  unasked.leave = verify.leave;
  const u = res();
  await signin({ verify: unasked }).s.leave(
    leaveReq({ back: issuerLeaveBack, lt: "x" }, "__Host-orc_door=" + fresh),
    u,
  );
  assert.equal(u.status, 503);
  assert.equal(u.headers["set-cookie"], undefined);
});
test("signed timestamps must agree: a leave token or pass whose ims isn't its iat's second is refused, never used to order", async () => {
  const { s } = await leaveSignin();
  const t = T() - 30;
  const bad = res();
  await s.leave(
    leaveReq(
      { back: issuerLeaveBack, lt: lt({ iat: t, ims: (t + 5) * 1000 }) },
      "__Host-orc_door=" + passJwt(),
    ),
    bad,
  );
  assert.equal(bad.status, 403);
  assert.equal(bad.headers["set-cookie"], undefined);
  // A pass with a mismatched ims is definitively invalid: it can't be used, so it is cleared.
  const odd = res();
  await s.leave(
    leaveReq({ back: issuerLeaveBack, lt: lt() }, "__Host-orc_door=" + passJwt({ iat: t, ims: t })),
    odd,
  );
  assert.equal(odd.status, 303);
  assert.equal(odd.headers["set-cookie"].length, 1);
});
test("known limit, pinned: a sign-in completed in another tab while a leave is in flight can be signed out too", async () => {
  // The leave request carries old pass A; before its response lands, another tab's callback stores pass B. Cookies are replaced by
  // name (RFC 6265 4.1.1), so the late Max-Age=0 removes B. The README and PR say so; the person signs in again.
  const { s } = await leaveSignin();
  const r = res();
  await s.leave(
    leaveReq({ back: issuerLeaveBack, lt: lt() }, "__Host-orc_door=" + passJwt({ iat: T() - 600 })),
    r,
  );
  const jar = new Map([["__Host-orc_door", "pass-B-from-the-other-tab"]]);
  for (const c of r.headers["set-cookie"] ?? []) {
    const [pair] = c.split(";"),
      name = pair.slice(0, pair.indexOf("="));
    if (/Max-Age=0/.test(c)) jar.delete(name);
  }
  assert.equal(
    jar.has("__Host-orc_door"),
    false,
    "current behaviour: the newer pass from the other tab is gone",
  );
});
