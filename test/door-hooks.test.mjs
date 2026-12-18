// The sign-in door's server hooks (hooks/door.mjs): the Studio pass on every request and upgrade, each person's own session, the
// read-only Files rule and the headers providers receive. The first half drives the admission directly against a stand-in issuer
// with injected time; the second boots the public Studio (tools/studio.mjs) with the module named in studio.json, against a
// stand-in issuer on 127.0.0.1. Invented people and keys only.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import install, {
  admitHeaders,
  createDoorAdmission,
  filesReadAllowed,
  IDENTITY_HEADER,
  PASS_COOKIE,
  principalOf,
  readDoorConfig,
  refusalLine,
  refusalWord,
} from "../hooks/door.mjs";
import { PASS_HEADER } from "../lib/signed-pass/verifier.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOKS = path.join(ROOT, "hooks/door.mjs");
const A = "A".repeat(22),
  B = "B".repeat(22),
  C = "C".repeat(22);
const OWNER_SUB = "owner0000",
  COLLAB_SUB = "collab0001";
const CLIENT = "client_studio",
  ENV = "test-box";
const delay = (n) => new Promise((r) => setTimeout(r, n));
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const scratch = (t, prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const keyFile = (t) => {
  const f = path.join(scratch(t, "door-key-"), "state.key");
  fs.writeFileSync(f, "invented-state-key-0123456789", { mode: 0o600 });
  return f;
};

// An issuer's signing key: signs passes and session statements.
function signer() {
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sign = (header, claims) => {
    const body = enc(header) + "." + enc(claims);
    return (
      body +
      "." +
      crypto
        .sign("sha256", Buffer.from(body), { key: ec.privateKey, dsaEncoding: "ieee-p1363" })
        .toString("base64url")
    );
  };
  const jwks = () => ({
    keys: [{ ...ec.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }],
  });
  return { sign, jwks };
}

// The issuer's two answers, shared by the stand-in fetch and the stand-in server: its keys, and one signed statement per asked sub.
function issuerAnswers({ issuer, sign, people, nowS }) {
  return (u) => {
    if (u.pathname === "/oidc/jwks") return { status: 200, body: JSON.stringify(sign.jwks()) };
    if (u.pathname === "/api/session/states") {
      const iat = nowS();
      const out = (u.searchParams.get("subs") || "")
        .split(",")
        .filter(Boolean)
        .map((sub) => {
          const p = people.get(sub);
          return sign.sign(
            { alg: "ES256", typ: "openrig-session-state+jwt", kid: "k1" },
            {
              iss: issuer,
              aud: u.searchParams.get("client"),
              env: ENV,
              sub,
              iat,
              exp: iat + 60,
              ...(p?.live ? { live: true, epoch: p.epoch } : { live: false }),
            },
          );
        });
      return { status: 200, body: JSON.stringify(out) };
    }
    return { status: 404, body: "" };
  };
}

// ---- the admission, driven directly ------------------------------------------------------------------------------------------
const ISS = "https://issuer.example.test";
function world(start = 1800000000000) {
  let clock = start,
    keysUp = true,
    stateUp = true;
  const s = () => Math.floor(clock / 1000);
  const sign = signer();
  const people = new Map([
    [OWNER_SUB, { live: true, epoch: A }],
    [COLLAB_SUB, { live: true, epoch: B }],
  ]);
  const calls = { states: 0 };
  const answer = issuerAnswers({ issuer: ISS, sign, people, nowS: s });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/oidc/jwks" && !keysUp) return new Response("", { status: 503 });
    if (u.pathname === "/api/session/states") {
      calls.states++;
      if (!stateUp) return new Response("", { status: 503 });
    }
    const a = answer(u);
    return new Response(a.body, {
      status: a.status,
      headers: { "content-type": "application/json" },
    });
  };
  const timers = [];
  const opts = {
    fetchImpl,
    now: () => clock,
    log: () => {},
    setTimer: (fn, ms) => {
      const h = { fn, at: clock + ms };
      timers.push(h);
      return h;
    },
    clearTimer: (h) => {
      const i = timers.indexOf(h);
      if (i >= 0) timers.splice(i, 1);
    },
  };
  const pass = (claims = {}, header = {}) =>
    sign.sign(
      { alg: "ES256", typ: "openrig-studio+jwt", kid: "k1", ...header },
      {
        iss: ISS,
        aud: CLIENT,
        sub: OWNER_SUB,
        email: "Owner@Example.com",
        access: "owner",
        workspace: "full",
        epoch: A,
        iat: s(),
        exp: s() + 3600,
        jti: crypto.randomUUID(),
        ...claims,
      },
    );
  return {
    opts,
    calls,
    people,
    pass,
    nowS: s,
    advance: (ms) => {
      clock += ms;
    },
    keysDown: () => {
      keysUp = false;
    },
    keysBack: () => {
      keysUp = true;
    },
    stateDown: () => {
      stateUp = false;
    },
    async runTimers() {
      for (const h of [...timers])
        if (h.at <= clock) {
          timers.splice(timers.indexOf(h), 1);
          await h.fn();
        }
    },
  };
}
const doorEnv = (t, extra = {}) => ({
  SIGNIN_MODE: "cloud-only",
  SIGNIN_PASS_ISSUER: ISS,
  SIGNIN_PASS_AUD: CLIENT,
  SIGNIN_PASS_JWKS_URL: ISS + "/oidc/jwks",
  SIGNIN_STATE_KEY_FILE: keyFile(t),
  SIGNIN_STATE_ENV: ENV,
  SIGNIN_ORIGINS: "https://studio.example.test",
  ...extra,
});
const door = (t, w, extra = {}, opts = {}) => {
  const d = createDoorAdmission(doorEnv(t, extra), { ...w.opts, ...opts });
  t.after(() => d.close());
  return d;
};
// One request through the admission: { status, headers, body, v (what next got), req (as rewritten) }.
async function hit(d, headers, url = "/api/studio/place", method = "GET") {
  let status = 200,
    head = {},
    body = "",
    v = null;
  const req = { method, url, headers: { ...headers } }; // admission rewrites a request's own headers
  const res = {
    writeHead: (n, h = {}) => {
      status = n;
      head = h;
    },
    end: (b) => {
      body = b || "";
    },
  };
  await d.http(req, res, (x) => {
    v = x;
  });
  return { status, headers: head, body, v, req };
}
// One upgrade through the admission: { passed, line (what the socket was told), v, req }.
async function upgrade(d, headers, url = "/team/ws") {
  let line = "",
    v = null;
  const req = { method: "GET", url, headers: { ...headers } };
  await d.upgrade(req, { end: (s) => (line = s), destroy() {} }, Buffer.alloc(0), (x) => {
    v = x;
  });
  return { passed: v !== null, line, v, req };
}
const frontDoor = (line) => /x-openrig-front-door: (\w+)/.exec(line)?.[1];

test("the settings: the Studio refuses to start without the pass and the mandatory per-person session check", (t) => {
  const env = doorEnv(t);
  assert.equal(readDoorConfig(env).client, CLIENT);
  assert.equal(
    readDoorConfig({ ...env, SIGNIN_PASS_AUD: "a, b" }).client,
    "a",
    "a list: its first entry",
  );
  for (const [extra, re] of [
    [{ SIGNIN_MODE: undefined }, /set SIGNIN_MODE=cloud-only/],
    [{ SIGNIN_MODE: "both" }, /set SIGNIN_MODE=cloud-only \(it is "both"\)/],
    [{ SIGNIN_MODE: "access-only" }, /set SIGNIN_MODE=cloud-only/],
    [{ STUDIO_FILES_ONLY: "true" }, /STUDIO_FILES_ONLY must be 1, 0 or unset \(it is "true"\)/],
    [{ STUDIO_FILES_ONLY: " 1" }, /STUDIO_FILES_ONLY must be 1, 0 or unset/],
    [
      { SIGNIN_STATE_KEY_FILE: undefined, SIGNIN_STATE_ENV: undefined },
      /needs the per-person session check: set SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV/,
    ],
    [{ SIGNIN_STATE_ENV: undefined }, /Set both SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV/],
    [{ SIGNIN_STATE_KEY_FILE: "" }, /Set both SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV/],
    [{ SIGNIN_PASS_AUD: undefined }, /SIGNIN_PASS_AUD must name this Studio's client id/],
    [
      { SIGNIN_PASS_ISSUER: "https://issuer.example.test/path" },
      /SIGNIN_PASS_ISSUER must be an HTTPS origin/,
    ],
    [
      { SIGNIN_PASS_ISSUER: "http://issuer.example.test" },
      /SIGNIN_PASS_ISSUER must be an HTTPS origin/,
    ],
    [{ SIGNIN_PASS_JWKS_URL: undefined }, /SIGNIN_PASS_JWKS_URL/],
    [
      { SIGNIN_PASS_KEYS_FILE: "relative/keys.json" },
      /SIGNIN_PASS_KEYS_FILE must be an absolute path/,
    ],
    [
      { SIGNIN_STATE_PERSIST_FILE: "sessions.json" },
      /SIGNIN_STATE_PERSIST_FILE must be an absolute path/,
    ],
  ])
    assert.throws(() => install({ env: { ...env, ...extra } }), re, JSON.stringify(extra));
  // The key file itself: the Studio user's own private regular file.
  const loose = path.join(scratch(t, "door-loose-"), "state.key");
  fs.writeFileSync(loose, "invented-state-key-0123456789", { mode: 0o644 });
  assert.throws(() => install({ env: { ...env, SIGNIN_STATE_KEY_FILE: loose } }), /mode 0600/);
  const ok = install({ env });
  assert.equal(typeof ok.admission.http, "function");
  assert.equal(typeof ok.admission.upgrade, "function");
  assert.deepEqual(ok.place(), { label: null, account: null });
  assert.match(ok.describe, /the OpenRig Studio pass only \(cloud-only\), per-person sessions/);
  ok.close();
});

test("a valid pass admits a request and an upgrade, as that person; the principal's access is owner or evaluator, else null", async (t) => {
  const w = world(),
    d = door(t, w);
  const r = await hit(d, { [PASS_HEADER]: w.pass() });
  assert.equal(r.status, 200);
  assert.equal(r.v.sub, OWNER_SUB);
  assert.equal(r.v.email, "owner@example.com");
  assert.equal(r.v.workspace, "full");
  assert.equal(r.v.session, A);
  assert.equal(typeof r.v.exp, "number");
  assert.equal(typeof r.v.sessions.check, "function");
  assert.equal(typeof r.v.sessions.register, "function");
  const u = await upgrade(d, { [PASS_HEADER]: w.pass(), origin: "https://studio.example.test" });
  assert.equal(u.passed, true);
  assert.equal(u.v.sub, OWNER_SUB);
  assert.equal(principalOf(r.v).access, "owner");
  assert.equal(principalOf({ ...r.v, access: "evaluator" }).access, "evaluator");
  assert.equal(principalOf({ ...r.v, access: "collaborator" }).access, null);
  // Through install(): the seam's next() gets the principal.
  const hooks = install({ env: doorEnv(t) });
  t.after(() => hooks.close());
  let got = null;
  await hooks.admission.http(
    { method: "GET", url: "/", headers: {} },
    { writeHead() {}, end() {} },
    (p) => (got = p),
  );
  assert.equal(got, null, "no pass: next is never called");
});

test("a missing, expired, wrong-audience or forged pass is refused: 403, x-openrig-front-door: closed, the sign-in page, one value-free line", async (t) => {
  const w = world(),
    lines = [];
  const d = door(t, w, {}, { log: (l) => lines.push(l) });
  const other = signer();
  const forged = other.sign(
    { alg: "ES256", typ: "openrig-studio+jwt", kid: "k1" },
    {
      iss: ISS,
      aud: CLIENT,
      sub: OWNER_SUB,
      email: "o@example.com",
      access: "owner",
      workspace: "full",
      epoch: A,
      iat: w.nowS(),
      exp: w.nowS() + 60,
      jti: "j",
    },
  );
  const cases = [
    [{}, "no pass", /This Studio needs you to sign in/],
    [
      { [PASS_HEADER]: w.pass({ iat: w.nowS() - 900, exp: w.nowS() - 120 }) },
      "expired, 120 s past exp",
      /Your sign-in has expired/,
    ],
    [
      { [PASS_HEADER]: w.pass({ aud: "client_other" }) },
      "audience",
      /This Studio needs you to sign in/,
    ],
    [{ [PASS_HEADER]: forged }, "signature", /This Studio needs you to sign in/],
    [{ [PASS_HEADER]: "a.b.c" }, "unverifiable", /This Studio needs you to sign in/],
    [
      { cookie: `${PASS_COOKIE}=${w.pass()}` },
      "no pass",
      /sign in/,
      "the pass cookie is never read",
    ],
  ];
  for (const [headers, word, words, why] of cases) {
    const r = await hit(d, headers, "/api/x?token=SECRET");
    assert.equal(r.status, 403, why ?? word);
    assert.equal(r.headers["x-openrig-front-door"], "closed", word);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.match(r.body, words, word);
    assert.equal(r.v, null);
    const u = await upgrade(d, headers);
    assert.equal(u.passed, false, word);
    assert.match(u.line, /^HTTP\/1\.1 403 Forbidden\r\n/);
    assert.equal(frontDoor(u.line), "closed", word);
  }
  const refused = lines.filter((l) => l.startsWith("front door: refused GET /api/x at "));
  assert.equal(refused.length, cases.length);
  cases.forEach(([, word], i) => assert.ok(refused[i].endsWith(`(${word})`), refused[i]));
  for (const l of lines) assert.ok(!/SECRET|eyJ|owner@example/i.test(l), l);
  // A HEAD gets the status and headers, no page.
  assert.equal((await hit(d, {}, "/", "HEAD")).body, "");
});

test("SIGNIN_ORIGINS: a request or upgrade from another site's page is refused before the pass is read", async (t) => {
  const w = world(),
    d = door(t, w);
  const r = await hit(
    d,
    { [PASS_HEADER]: w.pass(), origin: "https://evil.example" },
    "/api/x",
    "POST",
  );
  assert.equal(r.status, 403);
  assert.equal(r.headers["x-openrig-front-door"], "closed");
  assert.deepEqual(JSON.parse(r.body), {
    ok: false,
    error: "Open your Studio to use its controls.",
  });
  assert.equal(
    (await upgrade(d, { [PASS_HEADER]: w.pass(), origin: "https://evil.example" })).passed,
    false,
  );
  assert.equal((await upgrade(d, { [PASS_HEADER]: w.pass(), origin: "null" })).passed, false);
  assert.equal(
    (
      await hit(
        d,
        { [PASS_HEADER]: w.pass(), origin: "https://studio.example.test" },
        "/api/x",
        "POST",
      )
    ).status,
    200,
  );
  assert.equal(
    (await hit(d, { [PASS_HEADER]: w.pass() }, "/api/x", "POST")).status,
    200,
    "no Origin: a tool, not a page",
  );
});

test("each person is bound to their own session: one sign-out ends only theirs, its streams close with 4003, the owner keeps working", async (t) => {
  const w = world(),
    d = door(t, w);
  const collab = () =>
    w.pass({ sub: COLLAB_SUB, access: "collaborator", email: "c@example.com", epoch: B });
  const r = await hit(d, { [PASS_HEADER]: collab() });
  assert.equal(r.status, 200);
  assert.equal(r.v.sub, COLLAB_SUB);
  assert.equal(JSON.parse(r.req.headers[IDENTITY_HEADER]).owner, false);
  let closed = null;
  r.v.sessions.register(B, (why) => (closed = why));
  assert.equal((await hit(d, { [PASS_HEADER]: w.pass() })).status, 200);
  w.people.set(COLLAB_SUB, { live: false });
  w.advance(5000);
  await w.runTimers();
  assert.deepEqual(closed, { code: 4003, reason: "Your account signed out." });
  const again = await hit(d, { [PASS_HEADER]: collab() });
  assert.equal(again.status, 403);
  assert.equal(again.headers["x-openrig-front-door"], "closed");
  assert.match(again.body, /You're signed out of this Studio/);
  assert.equal(frontDoor((await upgrade(d, { [PASS_HEADER]: collab() })).line), "closed");
  assert.equal((await hit(d, { [PASS_HEADER]: w.pass() })).status, 200, "the owner is untouched");
});

test("a moved epoch says renew; an issuer outage says unavailable, never signed out; a pass's own malformed session claim is closed", async (t) => {
  const w = world(),
    d = door(t, w);
  assert.equal((await hit(d, { [PASS_HEADER]: w.pass() })).status, 200);
  w.people.set(OWNER_SUB, { live: true, epoch: C });
  w.advance(5000);
  const old = await hit(d, { [PASS_HEADER]: w.pass({ epoch: A }) });
  assert.equal(old.status, 403);
  assert.equal(old.headers["x-openrig-front-door"], "renew");
  assert.match(old.body, /Signing you in again/);
  assert.equal(
    frontDoor((await upgrade(d, { [PASS_HEADER]: w.pass({ epoch: A }) })).line),
    "renew",
  );
  assert.equal(
    (await hit(d, { [PASS_HEADER]: w.pass({ epoch: C }) })).status,
    200,
    "the renewed pass",
  );
  for (const epoch of ["short", undefined]) {
    const bad = await hit(d, { [PASS_HEADER]: w.pass({ epoch }) });
    assert.equal(bad.headers["x-openrig-front-door"], "closed", `epoch ${epoch}`);
    assert.match(bad.body, /This Studio needs you to sign in/);
    assert.doesNotMatch(bad.body, /Try again/);
  }
  // The issuer's states don't answer for someone never seen live: unavailable.
  const w2 = world(),
    d2 = door(t, w2);
  w2.stateDown();
  const r = await hit(d2, { [PASS_HEADER]: w2.pass() });
  assert.equal(r.status, 403);
  assert.equal(r.headers["x-openrig-front-door"], "unavailable");
  assert.match(r.body, /Can't confirm your sign-in/);
  assert.doesNotMatch(r.body, /signed out/i);
  assert.equal(frontDoor((await upgrade(d2, { [PASS_HEADER]: w2.pass() })).line), "unavailable");
  // The issuer's keys don't answer on a cold Studio: unavailable too; once they answer, the same pass is admitted.
  const w3 = world(),
    d3 = door(t, w3);
  w3.keysDown();
  const p = w3.pass();
  assert.equal(
    (await hit(d3, { [PASS_HEADER]: p })).headers["x-openrig-front-door"],
    "unavailable",
  );
  w3.keysBack();
  w3.advance(30000);
  assert.equal((await hit(d3, { [PASS_HEADER]: p })).status, 200);
});

test("the Files rule: a files-only pass lands in Files, reads only what Files needs, and never opens a socket; STUDIO_FILES_ONLY caps everyone", async (t) => {
  const w = world(),
    d = door(t, w);
  const files = { [PASS_HEADER]: w.pass({ workspace: "files" }) };
  const home = await hit(d, files, "/?s=home");
  assert.equal(home.status, 303);
  assert.equal(home.headers.location, "/surfaces/files.html");
  for (const [method, route] of [
    ["GET", "/surfaces/files.html"],
    ["GET", "/api/files/read"],
    ["HEAD", "/api/files/raw"],
    ["GET", "/api/studio/place"],
    ["GET", "/vendor/theme16/tokens.css"],
  ])
    assert.equal((await hit(d, files, route, method)).status, 200, `${method} ${route}`);
  for (const [method, route] of [
    ["POST", "/api/annotations"],
    ["GET", "/api/contract"],
    ["GET", "/surfaces/terminal.html"],
    ["POST", "/api/files/read"],
    ["GET", "/api/files/read%2fextra"],
    ["GET", "/vendor/other.js"],
  ]) {
    const r = await hit(d, files, route, method);
    assert.equal(r.status, 403, `${method} ${route}`);
    assert.deepEqual(JSON.parse(r.body), {
      ok: false,
      error: "This sign-in is limited to read-only Files.",
    });
    assert.equal(r.headers["x-openrig-front-door"], "closed");
  }
  const u = await upgrade(d, files);
  assert.equal(u.passed, false);
  assert.equal(frontDoor(u.line), "closed");
  assert.equal(
    (await upgrade(d, { [PASS_HEADER]: w.pass() })).passed,
    true,
    "a full pass still opens one",
  );
  assert.equal(filesReadAllowed("GET", "/api/files/tree"), true);
  assert.equal(filesReadAllowed("DELETE", "/api/files/tree"), false);
  const capped = door(t, w, { STUDIO_FILES_ONLY: "1" });
  const p = await hit(capped, { [PASS_HEADER]: w.pass() });
  assert.equal(p.v.workspace, "files", "a full pass is files-only on a files-only box");
  assert.equal((await hit(capped, { [PASS_HEADER]: w.pass() }, "/api/contract")).status, 403);
});

// ---- the headers a provider receives ------------------------------------------------------------------------------------------
const clientHeaders = () => ({
  host: "studio.example",
  origin: "https://studio.example",
  accept: "text/html",
  "x-forwarded-for": "198.51.100.6",
  "cf-access-jwt-assertion": "acc.ess.jwt",
  "x-openrig-identity": '{"access":"owner","owner":true}',
  [PASS_HEADER]: "the.pass.jwt",
  "x-openrig-studio-key": "forged",
  authorization: "Bearer someone",
  cookie: `a=1; ${PASS_COOKIE}=p.a.s; __Host-orc_door=d.o.or; CF_Authorization=acc.ess.jwt; b=2`,
});
test("the sign-in headers: an allowlist, no pass, no client identity, no pass cookie; Origin stays; the verified identity is added", () => {
  const req = admitHeaders(
    { headers: clientHeaders() },
    { sub: COLLAB_SUB, email: "c@example.com", access: "collaborator", workspace: "full" },
  );
  assert.deepEqual(
    Object.keys(req.headers).sort(),
    ["accept", "cookie", "host", IDENTITY_HEADER, "origin"].sort(),
  );
  assert.equal(req.headers.cookie, "a=1; b=2");
  assert.deepEqual(JSON.parse(req.headers[IDENTITY_HEADER]), {
    sub: COLLAB_SUB,
    email: "c@example.com",
    access: "collaborator",
    owner: false,
    workspace: "full",
  });
  const owner = admitHeaders(
    { headers: { cookie: `${PASS_COOKIE}=x` } },
    { sub: OWNER_SUB, email: "o@example.com", access: "owner", workspace: "files" },
  );
  assert.equal(owner.headers.cookie, undefined, "nothing left: no cookie header at all");
  assert.equal(JSON.parse(owner.headers[IDENTITY_HEADER]).owner, true);
});
test("every header view is rewritten on a real request (rawHeaders, headers, headersDistinct)", async () => {
  const seen = await new Promise((resolve, reject) => {
    const server = http
      .createServer((req, res) => {
        admitHeaders(req, { sub: COLLAB_SUB, email: "c@example.com", access: "collaborator" });
        const raw = [];
        for (let i = 0; i < req.rawHeaders.length; i += 2)
          raw.push(req.rawHeaders[i].toLowerCase());
        resolve({
          raw,
          headers: Object.keys(req.headers),
          distinct: Object.keys(req.headersDistinct),
          cookie: req.headersDistinct.cookie,
        });
        res.end();
        server.close();
      })
      .listen(0, "127.0.0.1", () => {
        const r = http.request({
          host: "127.0.0.1",
          port: server.address().port,
          path: "/",
          headers: { ...clientHeaders(), "X-OpenRig-Identity": "forged-again" },
        });
        r.on("error", reject);
        r.end();
      });
  });
  for (const view of [seen.raw, seen.headers, seen.distinct]) {
    assert.ok(
      !view.some(
        (n) =>
          n.startsWith("cf-access") ||
          n === "x-forwarded-for" ||
          n === PASS_HEADER ||
          n === "authorization" ||
          n === "x-openrig-studio-key",
      ),
      view.join(","),
    );
    assert.equal(view.filter((n) => n === IDENTITY_HEADER).length, 1);
  }
  assert.deepEqual(seen.cookie, ["a=1; b=2"]);
});

test("the refusal line: a closed set of words, the path without its query; an inherited name or a verifier's message is never echoed", () => {
  const at = new Date("2030-01-01T10:00:00.000Z");
  assert.equal(
    refusalLine(
      { method: "GET", url: "/api/x?token=SECRET" },
      { reason: "expired", pastExp: 125 },
      at,
    ),
    "front door: refused GET /api/x at 2030-01-01T10:00:00.000Z (expired, 125 s past exp)",
  );
  assert.equal(
    refusalLine({ method: "get\nX", url: "/a\nb\u0007" }, { reason: "no pass" }, at),
    "front door: refused ? /ab at 2030-01-01T10:00:00.000Z (no pass)",
  );
  for (const [r, word] of [
    ["algorithm", "signature"],
    ["unknown key", "signature"],
    ["session ended", "account signed out"],
    ["keys unavailable", "keys unavailable"],
    ["read-only Files has no sockets", "read-only Files"],
  ])
    assert.equal(refusalWord(r), word, r);
  for (const r of [
    "constructor",
    "toString",
    "__proto__",
    "unverifiable: Unexpected token",
    undefined,
    7,
  ])
    assert.equal(refusalWord(r), "unverifiable", String(r));
});

test("a restart while the issuer is down keeps an admitted person working with the kept keys and saved sessions; never a new person or epoch", async (t) => {
  const w = world(),
    dir = scratch(t, "door-restart-");
  const files = {
    SIGNIN_PASS_KEYS_FILE: path.join(dir, "issuer-keys.json"),
    SIGNIN_STATE_PERSIST_FILE: path.join(dir, "sessions.json"),
  };
  const env = doorEnv(t, files),
    owner = w.pass();
  const first = createDoorAdmission(env, w.opts);
  assert.equal((await hit(first, { [PASS_HEADER]: owner })).status, 200);
  first.close();
  assert.equal(fs.statSync(files.SIGNIN_PASS_KEYS_FILE).mode & 0o777, 0o600);
  w.keysDown();
  w.stateDown();
  w.advance(30000);
  const after = createDoorAdmission(env, w.opts);
  t.after(() => after.close());
  assert.equal(
    (await hit(after, { [PASS_HEADER]: owner })).status,
    200,
    "the same pass after the restart",
  );
  assert.notEqual(
    (await hit(after, { [PASS_HEADER]: w.pass({ epoch: C }) })).status,
    200,
    "a renewed epoch waits for the issuer",
  );
  assert.notEqual(
    (await hit(after, { [PASS_HEADER]: w.pass({ sub: COLLAB_SUB, epoch: B }) })).status,
    200,
    "someone never seen",
  );
  const without = createDoorAdmission(
    doorEnv(t, { SIGNIN_STATE_PERSIST_FILE: files.SIGNIN_STATE_PERSIST_FILE }),
    w.opts,
  );
  t.after(() => without.close());
  assert.notEqual(
    (await hit(without, { [PASS_HEADER]: owner })).status,
    200,
    "no kept keys: keys unavailable",
  );
});

// ---- the public Studio, booted with the module named ---------------------------------------------------------------------------
const write = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
};
// A stand-in issuer on 127.0.0.1: its keys, the people's states, and passes signed with the same key.
async function issuer(t) {
  const sign = signer();
  const people = new Map([
    [OWNER_SUB, { live: true, epoch: A }],
    [COLLAB_SUB, { live: true, epoch: B }],
  ]);
  let answer = null;
  const server = http.createServer((req, res) => {
    const a = answer(new URL(req.url, "http://issuer"));
    res.writeHead(a.status, { "content-type": "application/json" });
    res.end(a.body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const iss = `http://127.0.0.1:${server.address().port}`;
  const nowS = () => Math.floor(Date.now() / 1000);
  answer = issuerAnswers({ issuer: iss, sign, people, nowS });
  t.after(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  const pass = (claims = {}) =>
    sign.sign(
      { alg: "ES256", typ: "openrig-studio+jwt", kid: "k1" },
      {
        iss,
        aud: CLIENT,
        sub: OWNER_SUB,
        email: "owner@example.com",
        access: "owner",
        workspace: "full",
        epoch: A,
        iat: nowS(),
        exp: nowS() + 3600,
        jti: crypto.randomUUID(),
        ...claims,
      },
    );
  return { iss, people, pass, nowS };
}
// A stand-in terminal on a 0600 Unix socket (the team terminal's shape): it answers 101 and records what reached it.
async function wsUpstream(t, dir) {
  const sock = path.join(dir, "team.sock"),
    seen = [],
    open = new Set();
  const srv = http.createServer((_q, r) => r.end("upstream page"));
  srv.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    socket.on("error", () => {});
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    const accept = crypto
      .createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise((r) => srv.listen(sock, r));
  fs.chmodSync(sock, 0o600);
  t.after(
    () =>
      new Promise((r) => {
        for (const x of open) x.destroy();
        srv.closeAllConnections?.();
        srv.close(r);
      }),
  );
  return { sock, seen };
}
// A Studio with one provider that echoes the headers it received, the door's hooks named in studio.json.
async function bootStudio(t, env) {
  const root = scratch(t, "door-studio-");
  const studio = path.join(root, "studio"),
    apps = path.join(root, "apps"),
    bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  write(path.join(studio, "surfaces.json"), { chatSeats: [] });
  write(path.join(apps, "apps/echo/app.json"), {
    id: "echo",
    name: "echo",
    surface: { path: "/surfaces/echo.html", entry: "index.html" },
    provider: { package: "@example/echo", required: true },
  });
  write(path.join(apps, "apps/echo/index.html"), "<h1>echo</h1>");
  write(path.join(apps, "providers/echo/provider.json"), {
    package: "@example/echo",
    run: { entry: "server.mjs", args: ["--port", "{{port}}"] },
    verbs: ["/api/echo"],
  });
  write(
    path.join(apps, "providers/echo/server.mjs"),
    "import http from'node:http';http.createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({headers:q.headers}))}).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1')",
  );
  write(path.join(studio, "studio.json"), {
    port: 0,
    appsRoot: apps,
    apps: ["echo"],
    serverHooks: HOOKS,
  });
  const c = spawn(process.execPath, [path.join(ROOT, "tools/studio.mjs")], {
    env: { PATH: bin, OPENRIG_STUDIO_DIR: studio, ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {}
    await delay(40);
  });
  let log = "",
    port = null;
  c.stdout.on("data", (b) => {
    log += b;
    port ??= Number(log.match(/studio: http:\/\/127\.0\.0\.1:(\d+)\//)?.[1]) || null;
  });
  c.stderr.on("data", (b) => (log += b));
  const exited = new Promise((r) => c.once("exit", (code) => r(code)));
  return {
    root,
    exited,
    log: () => log,
    get port() {
      return port;
    },
  };
}
async function ready(s) {
  for (let i = 0; i < 250; i++) {
    if (s.port) {
      const h = await get(s.port, "/healthz").catch(() => null);
      if (h && h.status === 200) return;
    }
    await delay(40);
  }
  throw Error(s.log());
}
function get(port, p, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end();
  });
}
// One raw upgrade. Resolves { line, socket } once the answer's head arrives; the socket stays open on a 101 (closed by the test).
const rawUpgrade = (port, p, headers = {}) =>
  new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0),
      done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const text = buf.toString("latin1");
      resolve({
        line: text.split("\r\n")[0],
        head: text.split("\r\n\r\n")[0],
        socket: s,
        rest: () => buf.subarray(buf.indexOf("\r\n\r\n") + 4),
      });
    };
    s.on("connect", () =>
      s.write(
        `GET ${p} HTTP/1.1\r\nhost: studio.example.test\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ${crypto.randomBytes(16).toString("base64")}\r\nsec-websocket-version: 13\r\n${Object.entries(
          headers,
        )
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join("")}\r\n`,
      ),
    );
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes("\r\n\r\n")) finish();
    });
    s.on("close", finish);
    s.on("error", finish);
    setTimeout(finish, 5000).unref();
  });

test("booted: the public Studio behind the door's hooks admits by pass, refuses without one, and hands providers only the verified identity", async (t) => {
  const iss = await issuer(t);
  const dir = scratch(t, "door-ws-");
  const up = await wsUpstream(t, dir);
  const ORIGIN = "https://studio.example.test";
  const env = {
    SIGNIN_MODE: "cloud-only",
    SIGNIN_PASS_ISSUER: iss.iss,
    SIGNIN_PASS_AUD: CLIENT,
    SIGNIN_PASS_JWKS_URL: `${iss.iss}/oidc/jwks`,
    SIGNIN_STATE_KEY_FILE: keyFile(t),
    SIGNIN_STATE_ENV: ENV,
    SIGNIN_ORIGINS: ORIGIN,
    STUDIO_TEAM_SOCKET: up.sock,
  };
  const s = await bootStudio(t, env);
  await ready(s);
  assert.match(
    s.log(),
    /door {4}: front door: this machine's own sign-in, the OpenRig Studio pass only \(cloud-only\), per-person sessions/,
  );
  const as = (claims) => ({ [PASS_HEADER]: iss.pass(claims) });
  // Admitted: the place says who, as the Studio itself reads it.
  const place = await get(s.port, "/api/studio/place", as());
  assert.equal(place.status, 200, place.body);
  const p = JSON.parse(place.body);
  assert.equal(p.profile, "hosted");
  assert.equal(p.workspace, "full");
  assert.equal(p.access, "owner");
  assert.equal(p.label, null);
  assert.equal(p.account, null);
  assert.equal(p.team, "/team/");
  assert.equal(
    JSON.parse(
      (
        await get(
          s.port,
          "/api/studio/place",
          as({ sub: COLLAB_SUB, access: "collaborator", email: "c@example.com", epoch: B }),
        )
      ).body,
    ).access,
    null,
  );
  // The provider gets the verified identity, never the pass, the pass cookie or a client's own identity header.
  const echo = await get(s.port, "/api/echo", {
    ...as(),
    "x-openrig-identity": "forged",
    cookie: `${PASS_COOKIE}=x; keep=1`,
    "x-forwarded-for": "198.51.100.6",
  });
  assert.equal(echo.status, 200, echo.body);
  const seen = JSON.parse(echo.body).headers;
  assert.deepEqual(JSON.parse(seen["x-openrig-identity"]), {
    sub: OWNER_SUB,
    email: "owner@example.com",
    access: "owner",
    owner: true,
    workspace: "full",
  });
  assert.equal(seen[PASS_HEADER], undefined);
  assert.equal(seen.cookie, "keep=1");
  assert.equal(seen["x-forwarded-for"], undefined);
  // Refused: no pass, an expired one, another Studio's.
  for (const [h, why] of [
    [{}, "no pass"],
    [as({ iat: iss.nowS() - 900, exp: iss.nowS() - 60 }), "expired"],
    [as({ aud: "client_other" }), "audience"],
  ]) {
    const r = await get(s.port, "/api/echo", h);
    assert.equal(r.status, 403, why);
    assert.equal(r.headers["x-openrig-front-door"], "closed", why);
    assert.match(r.body, /<title>Sign-in needed<\/title>/, why);
  }
  assert.match(s.log(), /front door: refused GET \/api\/echo at \S+ \(no pass\)/);
  assert.match(s.log(), /front door: refused GET \/api\/echo at \S+ \(expired, \d+ s past exp\)/);
  // The shell's renewal read gets the same refusal.
  assert.equal((await get(s.port, "/api/studio/place", {}, "HEAD")).status, 403);
  // Files: a files-only pass lands in Files and is held there.
  const files = as({ workspace: "files" });
  const home = await get(s.port, "/", files);
  assert.equal(home.status, 303);
  assert.equal(home.headers.location, "/surfaces/files.html");
  assert.equal((await get(s.port, "/api/echo", files)).status, 403);
  assert.equal(JSON.parse((await get(s.port, "/api/studio/place", files)).body).terminal, null);
  // Upgrades: the team terminal opens for a pass from this Studio's own origin, and only then.
  const ok = await rawUpgrade(s.port, "/team/ws", { origin: ORIGIN, ...as() });
  assert.match(ok.line, /^HTTP\/1\.1 101 /, ok.line + "\n" + s.log());
  ok.socket.destroy();
  assert.equal(up.seen.length, 1);
  assert.equal(up.seen[0].headers[PASS_HEADER], undefined, "the pass never reaches the terminal");
  const none = await rawUpgrade(s.port, "/team/ws", { origin: ORIGIN });
  assert.equal(none.line, "HTTP/1.1 403 Forbidden");
  assert.match(none.head, /x-openrig-front-door: closed/);
  assert.match(
    (await rawUpgrade(s.port, "/team/ws", { origin: "https://evil.example", ...as() })).line,
    /403/,
  );
  assert.match((await rawUpgrade(s.port, "/team/ws", { origin: ORIGIN, ...files })).line, /403/);
  assert.equal(up.seen.length, 1, "none of the refused upgrades reached the terminal");
  // One person signs out: their open terminal closes with 4003 and their pass is refused; the owner keeps working.
  const collab = () =>
    as({ sub: COLLAB_SUB, access: "collaborator", email: "c@example.com", epoch: B });
  const open = await rawUpgrade(s.port, "/team/ws", { origin: ORIGIN, ...collab() });
  assert.match(open.line, /^HTTP\/1\.1 101 /);
  t.after(() => open.socket.destroy());
  const frames = [];
  open.socket.on("data", (d) => frames.push(d));
  iss.people.set(COLLAB_SUB, { live: false });
  let closeCode = null;
  for (let i = 0; i < 300 && closeCode === null; i++) {
    const all = Buffer.concat([open.rest(), ...frames]);
    const at = all.indexOf(0x88);
    if (at >= 0 && all.length >= at + 4) closeCode = all.readUInt16BE(at + 2);
    else await delay(50);
  }
  assert.equal(closeCode, 4003, "the signed-out person's terminal closes with 4003");
  const refused = await get(s.port, "/api/echo", collab());
  assert.equal(refused.status, 403);
  assert.match(refused.body, /You're signed out of this Studio/);
  assert.equal((await get(s.port, "/api/echo", as())).status, 200, "the owner is untouched");
});

test("booted: a Studio naming the door's hooks without the per-person session settings refuses to start", async (t) => {
  const iss = await issuer(t);
  const s = await bootStudio(t, {
    SIGNIN_MODE: "cloud-only",
    SIGNIN_PASS_ISSUER: iss.iss,
    SIGNIN_PASS_AUD: CLIENT,
    SIGNIN_PASS_JWKS_URL: `${iss.iss}/oidc/jwks`,
  });
  assert.equal(await s.exited, 1);
  assert.match(
    s.log(),
    /needs the per-person session check: set SIGNIN_STATE_KEY_FILE and SIGNIN_STATE_ENV/,
  );
  assert.match(s.log(), /Refusing to start/);
});
