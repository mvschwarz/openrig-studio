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
test("local leave clears only this browser's door and flow cookies, with no back-channel", () => {
  const { s, calls } = signin(),
    r = res();
  const flow = "__Host-orc_doorflow_" + "a".repeat(16);
  const back = issuerLeaveBack;
  s.leave(
    {
      method: "GET",
      url: "/.openrig/signin/leave?" + new URLSearchParams({ back }),
      headers: { cookie: "__Host-orc_door=browser-A; " + flow + "=flow-A; other=keep" },
    },
    r,
  );
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, back);
  assert.equal(calls.length, 0);
  assert.deepEqual(r.headers["set-cookie"], [
    "__Host-orc_door=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
    flow + "=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax",
  ]);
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
  test("local leave refuses a foreign or malformed return " + back, () => {
    const { s, calls } = signin(),
      r = res();
    s.leave(
      {
        method: "GET",
        url: "/.openrig/signin/leave?" + new URLSearchParams({ back }),
        headers: {},
      },
      r,
    );
    assert.equal(r.status, 400);
    assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(calls.length, 0);
  });
test("local leave with no pass returns to the issuer; other methods refuse", () => {
  const { s } = signin();
  const r = res();
  s.leave(
    {
      method: "GET",
      url: "/.openrig/signin/leave?" + new URLSearchParams({ back: issuerLeaveBack }),
      headers: {},
    },
    r,
  );
  assert.equal(r.status, 303);
  assert.equal(r.headers["set-cookie"].length, 1);
  const bad = res();
  s.leave({ method: "POST", url: "/.openrig/signin/leave", headers: {} }, bad);
  assert.equal(bad.status, 405);
});

test("local leave refuses ambiguous return parameters before clearing cookies", () => {
  const { s } = signin(),
    r = res();
  s.leave(
    {
      method: "GET",
      url:
        "/.openrig/signin/leave?" +
        new URLSearchParams([
          ["back", issuerLeaveBack],
          ["back", issuerLeaveBack],
        ]),
      headers: { cookie: "__Host-orc_door=keep" },
    },
    r,
  );
  assert.equal(r.status, 400);
  assert.equal(r.headers["set-cookie"], undefined);
});
