// The signed-pass contract (lib/signed-pass/, contract/signed-pass.md): the pass verifier, the per-person session check, and the
// stream codes, against an invented issuer on 127.0.0.1. Invented people and keys only.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createPassVerifier,
  passFrom,
  PASS_HEADER,
  PASS_TYP,
  LEAVE_TYP,
} from "../lib/signed-pass/verifier.mjs";
import { createSubjectState, readStateKey, STATE_TYP } from "../lib/signed-pass/subject-state.mjs";
import { EXPIRED, SIGNED_OUT, SESSION_UNKNOWN, RENEWED } from "../lib/signed-pass/streams.mjs";
import { EXPIRED_CODE, EXPIRED_REASON } from "../tools/desktop.mjs";

const EPOCH_A = "A".repeat(22),
  EPOCH_B = "B".repeat(22);
const OWNER = "p0000000000000000000000a",
  COLLEAGUE = "p0000000000000000000000b";
const CLIENT = "studio-client",
  ENV = "test",
  KEY = "invented-state-key-0123456789";
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);

// An invented issuer: its keys, the states endpoint (at a path of its choosing), and passes signed with the same key.
async function issuer(t, { statesPath = "/api/session/states", keysPath = "/oidc/jwks" } = {}) {
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sign = (header, claims, key = ec.privateKey) => {
    const body = enc(header) + "." + enc(claims);
    return (
      body +
      "." +
      crypto
        .sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" })
        .toString("base64url")
    );
  };
  const people = new Map([
    [OWNER, { live: true, epoch: EPOCH_A }],
    [COLLEAGUE, { live: true, epoch: EPOCH_B }],
  ]);
  const calls = { states: 0, subs: [], auth: null };
  let down = false,
    tamper = null;
  const server = http.createServer((req, res) => {
    if (down) {
      res.writeHead(503);
      return res.end();
    }
    const u = new URL(req.url, "http://issuer");
    if (u.pathname === keysPath)
      return res.end(
        JSON.stringify({
          keys: [{ ...ec.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }],
        }),
      );
    if (u.pathname === statesPath) {
      calls.states++;
      calls.auth = req.headers.authorization ?? null;
      const subs = (u.searchParams.get("subs") || "").split(",").filter(Boolean);
      calls.subs.push(...subs);
      const iat = nowS();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify(
          subs.map((sub) => {
            const p = people.get(sub);
            const header = { alg: "ES256", typ: STATE_TYP, kid: "k1" };
            const claims = {
              iss: url,
              aud: u.searchParams.get("client"),
              env: ENV,
              sub,
              iat,
              exp: iat + 60,
              ...(p?.live ? { live: true, epoch: p.epoch } : { live: false }),
            };
            // A test can change one statement (its header, claims or signing key) to prove a check refuses it.
            const t = tamper ? tamper({ header, claims }) : {};
            return sign(t.header ?? header, t.claims ?? claims, t.key);
          }),
        ),
      );
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  );
  const pass = (over = {}, header = {}) =>
    sign(
      { alg: "ES256", typ: PASS_TYP, kid: "k1", ...header },
      {
        iss: url,
        aud: CLIENT,
        sub: OWNER,
        email: "Owner@Example.invalid",
        access: "owner",
        workspace: "full",
        epoch: EPOCH_A,
        iat: nowS(),
        exp: nowS() + 3600,
        jti: crypto.randomUUID(),
        ...over,
      },
    );
  return {
    url,
    people,
    calls,
    pass,
    sign,
    setTamper: (fn) => {
      tamper = fn;
    },
    setDown: (v) => {
      down = v;
    },
  };
}
const verifierFor = (iss, over = {}) =>
  createPassVerifier({ issuer: iss.url, aud: CLIENT, jwksUrl: `${iss.url}/oidc/jwks`, ...over });
const stateFor = (iss, over = {}, opts = {}) =>
  createSubjectState(
    { issuer: iss.url, client: CLIENT, env: ENV, key: KEY, ...over },
    { log() {}, ...opts },
  );

test("a valid pass verifies to the documented shape; the header is the only place it's read", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss);
  const v = await verify(iss.pass());
  assert.equal(v.ok, true);
  assert.equal(v.via, "pass");
  assert.equal(v.sub, OWNER);
  assert.equal(v.email, "owner@example.invalid");
  assert.equal(v.access, "owner");
  assert.equal(v.workspace, "full");
  assert.equal(v.session, EPOCH_A);
  assert.equal(v.aud, CLIENT);
  assert.ok(Number.isSafeInteger(v.exp));
  assert.equal(passFrom({ [PASS_HEADER]: "x.y.z" }), "x.y.z");
  assert.equal(passFrom({ cookie: "p=x.y.z" }), null);
  assert.equal(
    (
      await createPassVerifier({
        issuer: iss.url,
        aud: ["other", CLIENT],
        jwksUrl: `${iss.url}/oidc/jwks`,
      })(iss.pass())
    ).ok,
    true,
    "aud as a list",
  );
});

test("admission ignores role and workspace labels, including absent or unknown claims", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss);
  for (const labels of [
    { access: undefined, workspace: undefined },
    { access: "collaborator", workspace: "files" },
    { access: "evaluator", workspace: "full" },
    { access: "admin", workspace: "some" },
    { access: null, workspace: null },
  ]) {
    const v = await verify(iss.pass(labels));
    assert.equal(v.ok, true, JSON.stringify(labels));
    assert.equal(v.access, typeof labels.access === "string" ? labels.access : null);
    assert.equal(v.workspace, typeof labels.workspace === "string" ? labels.workspace : null);
    assert.equal(v.email, "owner@example.invalid");
    assert.equal(v.session, EPOCH_A);
  }
});

test("every refusal is a word from the closed set, and a pass's own bad epoch is a bad claim", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss),
    other = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cases = [
    ["no token", "not-a-token"],
    ["not a pass", iss.pass({}, { typ: "JWT" })],
    ["algorithm", iss.pass({}, { alg: "HS256" })],
    ["algorithm", iss.pass({}, { crit: ["x"] })],
    ["unknown key", iss.pass({}, { kid: "nope" })],
    [
      "signature",
      iss.sign({ alg: "ES256", typ: PASS_TYP, kid: "k1" }, { iss: iss.url }, other.privateKey),
    ],
    ["issuer", iss.pass({ iss: "https://elsewhere.example.invalid" })],
    ["audience", iss.pass({ aud: "someone-else" })],
    ["audience", iss.pass({ aud: [CLIENT] })],
    ["expired", iss.pass({ iat: nowS() - 7200, exp: nowS() - 10 })],
    ["not yet valid", iss.pass({ iat: nowS() + 600, exp: nowS() + 3600 })],
    ["lifetime", iss.pass({ iat: nowS(), exp: nowS() + 9 * 3600 })],
    ["unverifiable", iss.pass({ email: "not-an-email" })],
  ];
  for (const [reason, token] of cases) {
    const v = await verify(token);
    assert.equal(v.ok, false, reason);
    assert.equal(v.reason, reason, `${reason}: ${JSON.stringify(v)}`);
  }
  assert.deepEqual(await verify(iss.pass({ epoch: "short" })), {
    ok: false,
    reason: "session unavailable",
    badClaim: true,
  });
});

test("configuration is checked at start: an exact HTTPS origin, real client ids, an HTTPS keys URL", () => {
  assert.throws(
    () =>
      createPassVerifier({
        issuer: "https://issuer.example.invalid/path",
        aud: CLIENT,
        jwksUrl: "https://issuer.example.invalid/k",
      }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      createPassVerifier({
        issuer: "http://issuer.example.invalid",
        aud: CLIENT,
        jwksUrl: "https://issuer.example.invalid/k",
      }),
    /HTTPS origin/,
  );
  assert.throws(
    () =>
      createPassVerifier({
        issuer: "https://issuer.example.invalid",
        aud: "",
        jwksUrl: "https://issuer.example.invalid/k",
      }),
    /client id/,
  );
  assert.throws(
    () =>
      createPassVerifier({
        issuer: "https://issuer.example.invalid",
        aud: CLIENT,
        jwksUrl: "http://keys.example.invalid/k",
      }),
    /HTTPS URL/,
  );
});

test("the issuer down before any keys: 'keys unavailable', never a sign-out", async (t) => {
  const iss = await issuer(t);
  iss.setDown(true);
  assert.deepEqual(await verifierFor(iss)(iss.pass()), { ok: false, reason: "keys unavailable" });
});

test("the session check: live, signed out, renewed; an outage keeps someone seen live working; someone never seen gets nothing", async (t) => {
  const iss = await issuer(t),
    s = stateFor(iss);
  assert.deepEqual(await s.check(OWNER, EPOCH_A), { ok: true });
  assert.equal(iss.calls.auth, `Bearer ${KEY}`, "the state-read key goes as a Bearer");
  iss.setDown(true);
  await new Promise((r) => setTimeout(r, 5100));
  assert.deepEqual(
    await s.check(OWNER, EPOCH_A),
    { ok: true, stale: true },
    "an outage: the last good statement stands",
  );
  assert.deepEqual(
    await s.check(COLLEAGUE, EPOCH_B),
    { ok: false, reason: "session unavailable" },
    "never seen: nothing",
  );
  iss.setDown(false);
  iss.people.set(OWNER, { live: false });
  await new Promise((r) => setTimeout(r, 5100));
  assert.deepEqual(await s.check(OWNER, EPOCH_A), { ok: false, reason: "session ended" });
  iss.people.set(COLLEAGUE, { live: true, epoch: EPOCH_A });
  assert.deepEqual(await s.check(COLLEAGUE, EPOCH_B), { ok: false, reason: "session renewed" });
  s.close();
});

test("subject: only the ids this issuer mints are ever asked about; anything else is a bad claim, answered here", async (t) => {
  const iss = await issuer(t),
    s = stateFor(iss, { subject: /^p[0-9a-f]{23}$/ });
  assert.deepEqual(await s.check("someone_else", EPOCH_A), {
    ok: false,
    reason: "session unavailable",
    badClaim: true,
  });
  assert.equal(iss.calls.states, 0, "never sent to the issuer");
  assert.deepEqual(await s.check(OWNER, EPOCH_A), { ok: true });
  assert.deepEqual(iss.calls.subs, [OWNER]);
  assert.throws(() => stateFor(iss, { subject: "p.*" }), /RegExp/);
  s.close();
});

test("the states and keys URLs are configurable", async (t) => {
  const iss = await issuer(t, { statesPath: "/sessions/states", keysPath: "/keys" });
  const s = stateFor(iss, { statesUrl: `${iss.url}/sessions/states`, keysUrl: `${iss.url}/keys` });
  assert.deepEqual(await s.check(OWNER, EPOCH_A), { ok: true });
  s.close();
  assert.throws(
    () => stateFor(iss, { statesUrl: "http://elsewhere.example.invalid/s" }),
    /statesUrl must be an HTTPS URL/,
  );
});

test("persistFile carries who was seen live over a restart during an outage, opt-in", async (t) => {
  const iss = await issuer(t),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-")),
    file = path.join(dir, "sessions.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = stateFor(iss, {}, { persistFile: file });
  assert.deepEqual(await a.check(OWNER, EPOCH_A), { ok: true });
  a.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  iss.setDown(true);
  const b = stateFor(iss, {}, { persistFile: file });
  assert.deepEqual(await b.check(OWNER, EPOCH_A), { ok: true, stale: true });
  b.close();
  const c = stateFor(iss);
  assert.deepEqual(await c.check(OWNER, EPOCH_A), { ok: false, reason: "session unavailable" });
  c.close();
  assert.throws(() => stateFor(iss, {}, { persistFile: "relative.json" }), /absolute path/);
});

test("the stream codes: one set, the same expiry as the Desktop tunnel's", () => {
  assert.deepEqual(
    [EXPIRED.code, SIGNED_OUT.code, SESSION_UNKNOWN.code, RENEWED.code],
    [4001, 4003, 4004, 4005],
  );
  assert.equal(EXPIRED.code, EXPIRED_CODE);
  assert.equal(EXPIRED.reason, EXPIRED_REASON);
});

test("every statement check refuses a statement that fails it: the person is unconfirmed, never admitted", async (t) => {
  const iss = await issuer(t);
  const other = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cases = [
    ["another key's signature", () => ({ key: other.privateKey })],
    ["another typ", ({ header }) => ({ header: { ...header, typ: "JWT" } })],
    ["another alg", ({ header }) => ({ header: { ...header, alg: "ES384" } })],
    ["crit", ({ header }) => ({ header: { ...header, crit: ["x"] } })],
    [
      "another issuer",
      ({ claims }) => ({ claims: { ...claims, iss: "https://elsewhere.example.invalid" } }),
    ],
    ["another client", ({ claims }) => ({ claims: { ...claims, aud: "other-client" } })],
    ["another environment", ({ claims }) => ({ claims: { ...claims, env: "prod" } })],
    ["a sub nobody asked about", ({ claims }) => ({ claims: { ...claims, sub: COLLEAGUE } })],
    [
      "a lifetime other than 60 s",
      ({ claims }) => ({ claims: { ...claims, exp: claims.iat + 120 } }),
    ],
    [
      "expired",
      ({ claims }) => ({ claims: { ...claims, iat: claims.iat - 120, exp: claims.iat - 60 } }),
    ],
    [
      "issued in the future",
      ({ claims }) => ({ claims: { ...claims, iat: claims.iat + 600, exp: claims.iat + 660 } }),
    ],
    [
      "live without an epoch",
      ({ claims }) => ({ claims: { ...claims, live: true, epoch: undefined } }),
    ],
    [
      "not live but with an epoch",
      ({ claims }) => ({ claims: { ...claims, live: false, epoch: EPOCH_A } }),
    ],
  ];
  for (const [label, fn] of cases) {
    iss.setTamper(fn);
    const s = stateFor(iss);
    const r = await s.check(OWNER, EPOCH_A);
    assert.equal(r.ok, false, label);
    assert.equal(r.reason, "session unavailable", `${label}: ${JSON.stringify(r)}`);
    s.close();
  }
  iss.setTamper(null);
  const control = stateFor(iss);
  assert.deepEqual(
    await control.check(OWNER, EPOCH_A),
    { ok: true },
    "the control: the untouched statement admits",
  );
  control.close();
});

test("the persist file's guards: only the Studio user's own private file, for this issuer, client and environment, with fresh, well-formed records", async (t) => {
  const iss = await issuer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-guards-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  iss.setDown(true);
  const now = Date.now();
  const rec = (over = {}) => ({ sub: OWNER, epoch: EPOCH_A, at: now - 30000, ...over });
  const file = (name, body, mode = 0o600) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body), { mode });
    fs.chmodSync(f, mode);
    return f;
  };
  const doc = (over = {}, records = [rec()]) => ({
    issuer: iss.url,
    client: CLIENT,
    env: ENV,
    subjects: records,
    ...over,
  });
  const refused = [
    ["world-readable", file("open.json", doc(), 0o644)],
    ["group-readable", file("group.json", doc(), 0o640)],
    ["another issuer", file("iss.json", doc({ issuer: "https://elsewhere.example.invalid" }))],
    ["another client", file("client.json", doc({ client: "other-client" }))],
    ["another environment", file("env.json", doc({ env: "prod" }))],
    ["older than a pass can live", file("old.json", doc({}, [rec({ at: now - 9 * 3600 * 1000 })]))],
    ["from the future", file("future.json", doc({}, [rec({ at: now + 3600000 })]))],
    ["a sub the issuer doesn't mint", file("sub.json", doc({}, [rec({ sub: "x" })]))],
    ["a bad epoch", file("epoch.json", doc({}, [rec({ epoch: "short" })]))],
    ["not JSON", file("junk.json", "{")],
  ];
  const real = file("real.json", doc());
  const link = path.join(dir, "link.json");
  fs.symlinkSync(real, link);
  refused.push(["a link", link]);
  for (const [label, f] of refused) {
    const s = stateFor(iss, { subject: /^p[0-9a-f]{23}$/ }, { persistFile: f });
    assert.deepEqual(
      await s.check(OWNER, EPOCH_A),
      { ok: false, reason: "session unavailable" },
      label,
    );
    s.close();
  }
  const good = stateFor(iss, { subject: /^p[0-9a-f]{23}$/ }, { persistFile: real });
  assert.deepEqual(
    await good.check(OWNER, EPOCH_A),
    { ok: true, stale: true },
    "the control: the same record carries over",
  );
  good.close();
});

test("a seed never outranks the issuer: a forged future statement time in the file can't hold off a sign-out", async (t) => {
  const iss = await issuer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-iat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "sessions.json");
  const forged = {
    sub: OWNER,
    epoch: EPOCH_A,
    iat: nowS() + 10 * 365 * 86400,
    at: Date.now() - 30000,
  };
  fs.writeFileSync(
    f,
    JSON.stringify({ issuer: iss.url, client: CLIENT, env: ENV, subjects: [forged] }),
    { mode: 0o600 },
  );
  iss.people.set(OWNER, { live: false });
  const s = stateFor(iss, {}, { persistFile: f });
  assert.deepEqual(
    await s.check(OWNER, EPOCH_A),
    { ok: false, reason: "session ended" },
    "the issuer's sign-out wins",
  );
  s.close();
  assert.deepEqual(
    JSON.parse(fs.readFileSync(f, "utf8")).subjects,
    [],
    "and the file forgets the person, with no iat written back",
  );
});

test("saving: a carried seed keeps its own confirmation time; a sub the issuer left out is dropped", async (t) => {
  const iss = await issuer(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-save-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "sessions.json");
  const a = stateFor(iss, {}, { persistFile: f });
  await a.check(OWNER, EPOCH_A);
  await a.check(COLLEAGUE, EPOCH_B);
  a.close();
  const first = JSON.parse(fs.readFileSync(f, "utf8")).subjects;
  const ownerAt = first.find((r) => r.sub === OWNER).at;
  assert.deepEqual(
    Object.keys(first[0]).sort(),
    ["at", "epoch", "sub"],
    "no statement time is saved",
  );
  iss.setDown(true);
  await new Promise((r) => setTimeout(r, 20));
  const b = stateFor(iss, {}, { persistFile: f });
  await b.check(OWNER, EPOCH_A);
  b.close();
  assert.equal(
    JSON.parse(fs.readFileSync(f, "utf8")).subjects.find((r) => r.sub === OWNER).at,
    ownerAt,
    "a restart during the outage keeps when the issuer last confirmed, not now",
  );
  iss.setDown(false);
  iss.setTamper(({ claims }) =>
    claims.sub === COLLEAGUE ? { claims: { ...claims, env: "prod" } } : {},
  );
  const c = stateFor(iss, {}, { persistFile: f });
  await c.check(OWNER, EPOCH_A);
  await c.check(COLLEAGUE, EPOCH_B);
  c.close();
  assert.deepEqual(
    JSON.parse(fs.readFileSync(f, "utf8")).subjects.map((r) => r.sub),
    [OWNER],
    "the issuer's answer had no valid statement for the colleague",
  );
});

test("the state-read key: an absolute path to the Studio user's own 0600 regular file, holding a usable key", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-key-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, "good.key");
  fs.writeFileSync(good, KEY + "\n", { mode: 0o600 });
  assert.equal(readStateKey(good), KEY);
  const open = path.join(dir, "open.key");
  fs.writeFileSync(open, KEY, { mode: 0o644 });
  fs.chmodSync(open, 0o644);
  assert.throws(() => readStateKey(open), /0600/);
  const link = path.join(dir, "link.key");
  fs.symlinkSync(good, link);
  assert.throws(() => readStateKey(link), /regular file/);
  const short = path.join(dir, "short.key");
  fs.writeFileSync(short, "abc", { mode: 0o600 });
  assert.throws(() => readStateKey(short), /no usable key/);
  assert.throws(() => readStateKey("relative.key"), /absolute path/);
  assert.throws(() => readStateKey(good, { uid: 1 + (process.getuid?.() ?? 0) }), /owned by/);
});

test("a subject pattern with the g or y flag is refused (it would keep state between tests)", () => {
  const iss = { url: "https://issuer.example.invalid" };
  for (const subject of [/^p.+$/g, /^p.+$/y])
    assert.throws(() => stateFor(iss, { subject }), /without the g or y flag/);
});

test("a statement about a sub nobody asked about grants that person nothing, even during a later outage", async (t) => {
  const iss = await issuer(t);
  // The answer for OWNER comes back naming COLLEAGUE, live with OWNER's epoch.
  iss.setTamper(({ claims }) => ({ claims: { ...claims, sub: COLLEAGUE } }));
  const s = stateFor(iss);
  assert.equal((await s.check(OWNER, EPOCH_A)).ok, false);
  iss.setTamper(null);
  iss.setDown(true);
  assert.deepEqual(
    await s.check(COLLEAGUE, EPOCH_A),
    { ok: false, reason: "session unavailable" },
    "never asked, so never seen live",
  );
  s.close();
});

// A session check driven by hand: an invented issuer answered in-process, and a clock and timers the test moves. `answer` and
// `keys` change how the issuer answers; a hanging fetch ends only when the check aborts it.
function driven(t, over = {}, opts = {}) {
  const issuerUrl = "https://issuer.example.invalid";
  const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const unpublished = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let clock = Date.now();
  const timers = new Set();
  const people = new Map([
    [OWNER, { live: true, epoch: EPOCH_A }],
    [COLLEAGUE, { live: true, epoch: EPOCH_B }],
  ]);
  const h = {
    states: "ok",
    keys: "ok",
    answer: null,
    keyCalls: 0,
    statesDelay: 0,
    asked: [],
    published: ["k1"],
  };
  const statementFor = (sub, { kid = "k1", claims = people.get(sub) ?? { live: false } } = {}) => {
    const iat = Math.floor(clock / 1000);
    const body =
      enc({ alg: "ES256", typ: STATE_TYP, kid }) +
      "." +
      enc({ iss: issuerUrl, aud: CLIENT, env: ENV, sub, iat, exp: iat + 60, ...claims });
    const key = kid === "k1" ? ec.privateKey : unpublished.privateKey;
    return (
      body +
      "." +
      crypto
        .sign("sha256", Buffer.from(body), { key, dsaEncoding: "ieee-p1363" })
        .toString("base64url")
    );
  };
  const hang = (signal) =>
    new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  const json = (v) =>
    new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/oidc/jwks") {
      h.keyCalls++;
      if (h.keys === "hang") return hang(init.signal);
      if (h.keys === "down") return new Response("", { status: 503 });
      return json({
        keys: [
          ...(h.published.includes("k1")
            ? [{ ...ec.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }]
            : []),
          ...(h.published.includes("k2")
            ? [{ ...unpublished.publicKey.export({ format: "jwk" }), kid: "k2", use: "sig" }]
            : []),
        ],
      });
    }
    const subs = u.searchParams.get("subs").split(",");
    h.asked.push({ at: clock, subs });
    // A slow issuer answers after statesDelay ms of the test's clock, unless the check gives up first.
    if (h.statesDelay)
      await new Promise((resolve, reject) => {
        setTimer(resolve, h.statesDelay);
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    if (h.states === "down") return new Response("", { status: 503 });
    return json(h.answer ? h.answer(subs) : subs.map((sub) => statementFor(sub)));
  };
  function setTimer(fn, ms) {
    const tm = { fn, at: clock + ms };
    timers.add(tm);
    return tm;
  }
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const state = createSubjectState(
    { issuer: issuerUrl, client: CLIENT, env: ENV, key: KEY, ...over },
    {
      fetchImpl,
      now: () => clock,
      setTimer,
      clearTimer: (tm) => timers.delete(tm),
      log() {},
      ...opts,
    },
  );
  t.after(() => state.close());
  return {
    state,
    people,
    h,
    statementFor,
    tick: (ms) => {
      clock += ms;
    },
    now: () => clock,
    timers,
    // Move the clock by ms, firing each timer that falls due on the way, in order.
    async advance(ms) {
      const until = clock + ms;
      await settle();
      for (;;) {
        const next = [...timers].filter((tm) => tm.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        clock = Math.max(clock, next.at);
        next.fn();
        await settle();
      }
      clock = until;
      await settle();
    },
  };
}

test("saving never follows a link: a link at the old fixed temporary name is left alone, its target untouched", async (t) => {
  const iss = await issuer(t),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-")),
    file = path.join(dir, "sessions.json"),
    victim = path.join(dir, "victim.txt");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(victim, "keep me");
  fs.symlinkSync(victim, `${file}.${process.pid}.tmp`);
  const s = stateFor(iss, {}, { persistFile: file });
  assert.deepEqual(await s.check(OWNER, EPOCH_A), { ok: true });
  s.close();
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).subjects[0].sub, OWNER);
  assert.equal(fs.lstatSync(file).mode & 0o777, 0o600);
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    ["sessions.json", `sessions.json.${process.pid}.tmp`, "victim.txt"].sort(),
    "no temporary file left behind",
  );
});

test("a check decides from the record its answer was applied to, even with more people than the table keeps", async (t) => {
  const d = driven(t, { subject: /^p[0-9a-f]{23}$/ });
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  d.tick(6000);
  // More people than the table keeps (ids this issuer never mints, so they're answered here, without a request).
  await d.state.refresh(Array.from({ length: 4100 }, (_, i) => `x${i}`));
  // The owner, held live, rode along on that ask; past its window, the check asks again.
  d.tick(6000);
  d.people.set(OWNER, { live: false });
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: false, reason: "session ended" });
});

test("the poll for an open stream is due from that person's own last ask: asks about other people never put it off", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  await d.advance(4000);
  assert.deepEqual(await d.state.check(COLLEAGUE, EPOCH_B), { ok: true });
  d.people.set(OWNER, { live: false });
  await d.advance(1500);
  assert.deepEqual(
    closed,
    [SIGNED_OUT.code],
    "polled at 5 s and ended, not put off by the colleague's ask",
  );
});

test("a sign-out signed by a known key is applied at once while an old key set's refresh hangs", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  d.tick(6 * 60 * 1000);
  d.h.keys = "hang";
  d.people.set(OWNER, { live: false });
  const verdict = d.state.check(OWNER, EPOCH_A);
  // At once: answered before any timer fires (no deadline, no key-fetch limit).
  const first = await Promise.race([verdict, d.advance(0).then(() => "still waiting")]);
  assert.deepEqual(first, { ok: false, reason: "session ended" });
  assert.equal(d.h.keyCalls, 2, "the old set was refreshed, in the background");
});

test("a statement whose key can't be fetched holds back nobody else's: the rest of the answer is applied", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  assert.deepEqual(await d.state.check(COLLEAGUE, EPOCH_B), { ok: true });
  d.tick(6000);
  d.h.keys = "hang";
  // The owner's sign-out is signed with the known key; the colleague's statement with a key not published yet.
  d.h.answer = (subs) =>
    subs.map((sub) =>
      sub === OWNER
        ? d.statementFor(OWNER, { claims: { live: false } })
        : d.statementFor(sub, { kid: "k2" }),
    );
  const done = d.state.refresh([OWNER, COLLEAGUE]);
  await d.advance(11000);
  await done;
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: false, reason: "session ended" });
  assert.deepEqual(
    await d.state.check(COLLEAGUE, EPOCH_B),
    { ok: true, stale: true },
    "no answer in time for the colleague: an outage, not a sign-out",
  );
});

test("two statements in one answer about one person at one time that disagree: a conflict, never the first one alone", async (t) => {
  for (const order of [
    [{ live: true, epoch: EPOCH_A }, { live: false }],
    [{ live: false }, { live: true, epoch: EPOCH_A }],
  ]) {
    const d = driven(t);
    d.h.answer = () => order.map((claims) => d.statementFor(OWNER, { claims }));
    await d.state.refresh([OWNER, COLLEAGUE]);
    assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: false, reason: "session ended" });
    const closed = [];
    d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
    assert.deepEqual(closed, [SIGNED_OUT.code]);
  }
});

test("a different epoch while the re-pull gets no answer is 'session unavailable', as in any outage; answered, it's 'session renewed'", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  d.h.states = "down";
  assert.deepEqual(await d.state.check(OWNER, EPOCH_B), {
    ok: false,
    reason: "session unavailable",
  });
  d.h.states = "ok";
  d.tick(1000);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_B), { ok: false, reason: "session renewed" });
});

test("a statement whose key can't be fetched leaves only the sub it names unanswered: a person the same answer left out is still ended", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  assert.deepEqual(await d.state.check(COLLEAGUE, EPOCH_B), { ok: true });
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  d.tick(6000);
  d.h.keys = "down";
  // The owner is left out of the answer (removed); the colleague's statement is signed with a key not published yet.
  d.h.answer = () => [d.statementFor(COLLEAGUE, { kid: "k2" })];
  await d.state.refresh([OWNER, COLLEAGUE]);
  assert.deepEqual(closed, [SESSION_UNKNOWN.code], "the owner, left out, is ended");
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), {
    ok: false,
    reason: "session unavailable",
  });
  assert.deepEqual(
    await d.state.check(COLLEAGUE, EPOCH_B),
    { ok: true, stale: true },
    "only the colleague, whose statement couldn't be checked, wasn't answered",
  );
});

const person = (i) => "q" + String(i).padStart(23, "0");

test("checks that arrive while an ask is under way share ONE next ask, so a hanging issuer costs each of them at most two timeouts", async (t) => {
  const d = driven(t);
  d.h.statesDelay = 60000; // never answers within the check's own 10 s limit
  const start = d.now();
  const done = [0, 1, 2, 3, 4].map((i) =>
    d.state.check(person(i), EPOCH_A).then((v) => ({ s: (d.now() - start) / 1000, v })),
  );
  await d.advance(60000);
  const out = await Promise.all(done);
  assert.deepEqual(
    out.map((o) => o.v.reason),
    Array(5).fill("session unavailable"),
  );
  assert.deepEqual(
    out.map((o) => o.s),
    [10, 20, 20, 20, 20],
    "the first ask times out at 10 s; the four that waited share the next",
  );
  assert.deepEqual(
    d.h.asked.map((a) => a.subs.length),
    [1, 4],
  );
});

test("a stream owner due a poll rides other people's asks, so a signed-out owner's stream ends while they keep a slow issuer busy", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push({ s: d.now(), code: why.code }));
  const start = d.now();
  d.people.set(OWNER, { live: false });
  d.h.statesDelay = 3000;
  // A new person's first request every 500 ms, for up to 60 s: the issuer is never idle long enough for the poll timer alone.
  for (let step = 0; step < 120 && !closed.length; step++) {
    d.state.check(person(step), EPOCH_A);
    await d.advance(500);
  }
  assert.equal(closed.length, 1, "the owner's stream ended");
  assert.equal(closed[0].code, SIGNED_OUT.code);
  assert.ok(
    closed[0].s - start <= 15000,
    `ended ${(closed[0].s - start) / 1000} s after the sign-out (measured 9 s)`,
  );
  const ownerAsked = d.h.asked.filter((a) => a.subs.includes(OWNER)).map((a) => a.at - start);
  assert.ok(ownerAsked.length >= 2 && ownerAsked[1] >= 5000, "asked again once due, not before");
});

test("many checks waiting on one ask: the shared next ask keeps the 64-sub request limit", async (t) => {
  const d = driven(t);
  d.h.statesDelay = 2000;
  const first = d.state.check(person(0), EPOCH_A);
  const waiting = Array.from({ length: 70 }, (_, i) => d.state.check(person(i + 1), EPOCH_A));
  await d.advance(10000);
  // Within 10 s: one ask, then ONE shared next ask, split at the 64-sub limit (not one ask per waiting person).
  assert.deepEqual(
    d.h.asked.map((a) => a.subs.length),
    [1, 64, 6],
  );
  await first;
  const out = await Promise.all(waiting);
  assert.ok(out.every((v) => v.ok === false && v.reason === "session ended"));
});

test("the shared next ask keeps each person's own window: someone the last ask just covered isn't asked again", async (t) => {
  const d = driven(t);
  d.h.statesDelay = 2000;
  const a = d.state.check(OWNER, EPOCH_A);
  await d.advance(500);
  const again = d.state.check(OWNER, EPOCH_A); // arrives during the ask that covers it
  const other = d.state.check(COLLEAGUE, EPOCH_B);
  await d.advance(5000);
  assert.deepEqual(await a, { ok: true });
  assert.deepEqual(await again, { ok: true });
  assert.deepEqual(await other, { ok: true });
  assert.deepEqual(
    d.h.asked.map((x) => x.subs),
    [[OWNER], [COLLEAGUE]],
  );
});

test("owners ride only in the room left in a person's own request, so many open streams never make that person's answer stale", async (t) => {
  const d = driven(t);
  const owner = (i) => "o" + String(i).padStart(23, "0");
  const renewed = person(7);
  for (let i = 0; i < 200; i++) d.people.set(owner(i), { live: true, epoch: EPOCH_A });
  d.people.set(renewed, { live: true, epoch: EPOCH_A });
  assert.deepEqual(await d.state.check(renewed, EPOCH_A), { ok: true });
  await Promise.all(Array.from({ length: 200 }, (_, i) => d.state.check(owner(i), EPOCH_A)));
  for (let i = 0; i < 200; i++) d.state.register(owner(i), EPOCH_A, () => {});
  d.timers.clear(); // no poll timer: the 200 owners are simply due when the next person arrives
  d.people.set(renewed, { live: true, epoch: EPOCH_B }); // renewed elsewhere; this pass still carries EPOCH_A
  d.tick(6000);
  d.h.statesDelay = 2000;
  d.h.asked.length = 0;
  const v = d.state.check(renewed, EPOCH_A);
  await d.advance(12000);
  assert.deepEqual(await v, { ok: false, reason: "session renewed" });
  assert.deepEqual(
    d.h.asked[0].subs.length,
    64,
    "the person's own request, filled with due owners, and nothing more before its answer",
  );
});

test("with more than 64 people asking against a slow issuer, signed-out owners' streams still end", async (t) => {
  const d = driven(t);
  const owner = (i) => "o" + String(i).padStart(23, "0");
  const closed = new Set();
  for (let i = 0; i < 10; i++) {
    d.people.set(owner(i), { live: true, epoch: EPOCH_A });
    assert.deepEqual(await d.state.check(owner(i), EPOCH_A), { ok: true });
    d.state.register(owner(i), EPOCH_A, () => closed.add(i));
  }
  for (let i = 0; i < 70; i++) d.people.set(person(i), { live: true, epoch: EPOCH_A });
  for (let i = 0; i < 10; i++) d.people.set(owner(i), { live: false });
  d.h.statesDelay = 6000;
  for (let step = 0; step < 720 && closed.size < 10; step++) {
    for (let i = 0; i < 70; i++) d.state.check(person(i), EPOCH_A);
    await d.advance(250);
  }
  assert.equal(closed.size, 10, "every signed-out owner's stream ended within 180 s");
});

test("however many new people ask at once, owners due a poll lead each ask: signed-out owners' streams end, more than 32 of them in turn", async (t) => {
  for (const owners of [10, 50]) {
    const d = driven(t);
    const owner = (i) => "o" + String(i).padStart(23, "0");
    const closed = new Map();
    for (let i = 0; i < owners; i++) {
      d.people.set(owner(i), { live: true, epoch: EPOCH_A });
      assert.deepEqual(await d.state.check(owner(i), EPOCH_A), { ok: true });
      d.state.register(owner(i), EPOCH_A, () => closed.set(i, d.now()));
    }
    const start = d.now();
    for (let i = 0; i < owners; i++) d.people.set(owner(i), { live: false });
    d.h.statesDelay = 3000;
    // 70 people never seen before arrive every 500 ms, so every ask has more than a full request of people to ask about.
    let n = 0;
    for (let step = 0; step < 120 && closed.size < owners; step++) {
      for (let i = 0; i < 70; i++) d.state.check(person(n++), EPOCH_A);
      await d.advance(500);
    }
    assert.equal(closed.size, owners, `all ${owners} signed-out owners' streams ended`);
    const last = Math.max(...closed.values()) - start;
    assert.ok(
      last <= 30000,
      `${owners} owners: the last ended ${last / 1000} s after the sign-out`,
    );
  }
});

test("an answer counts as fresh from the end of the ask that brought it: 130 people renewed at once all hear 'session renewed', not an outage", async (t) => {
  for (const count of [70, 130]) {
    const d = driven(t);
    const ids = Array.from({ length: count }, (_, i) => person(i));
    for (const sub of ids) {
      d.people.set(sub, { live: true, epoch: EPOCH_A });
      assert.deepEqual(await d.state.check(sub, EPOCH_A), { ok: true });
    }
    for (const sub of ids) d.people.set(sub, { live: true, epoch: EPOCH_B }); // renewed elsewhere; the passes still carry EPOCH_A
    d.tick(6000);
    d.h.statesDelay = 3000;
    const out = ids.map((sub) => d.state.check(sub, EPOCH_A));
    await d.advance(60000);
    const verdicts = await Promise.all(out);
    const tally = {};
    for (const v of verdicts) tally[v.reason ?? "ok"] = (tally[v.reason ?? "ok"] || 0) + 1;
    assert.deepEqual(tally, { "session renewed": count }, `${count} people`);
  }
});

test("someone left out of an early request is still refused a stream when the whole ask ends", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  const others = Array.from({ length: 140 }, (_, i) => person(i));
  for (const sub of others) d.people.set(sub, { live: true, epoch: EPOCH_A });
  d.tick(6000);
  d.h.statesDelay = 3000;
  d.h.asked.length = 0;
  // The owner was removed: the issuer leaves them out. They're in the first of three requests.
  d.h.answer = (subs) => subs.filter((sub) => sub !== OWNER).map((sub) => d.statementFor(sub));
  const ask = d.state.refresh([OWNER, ...others]);
  await d.advance(9000);
  await ask;
  assert.equal(d.h.asked.length, 3);
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  assert.deepEqual(
    closed,
    [SESSION_UNKNOWN.code],
    "refused, though their request answered 6 s before the ask ended",
  );
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), {
    ok: false,
    reason: "session unavailable",
  });
});

test("a statement whose key can't be fetched keeps its sub unanswered only if every check that needs no key passes", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  d.tick(6000);
  d.h.keys = "down";
  // For another environment, with a key not fetched yet: invalid on its claims, so the owner was left out.
  d.h.answer = () => [
    d.statementFor(OWNER, { kid: "k2", claims: { live: true, epoch: EPOCH_A, env: "elsewhere" } }),
  ];
  await d.state.refresh([OWNER]);
  assert.deepEqual(closed, [SESSION_UNKNOWN.code]);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), {
    ok: false,
    reason: "session unavailable",
  });
});

test("a statement signed with a key held when the answer arrived is checked with it, whatever a refetch during that answer brings", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  assert.deepEqual(await d.state.check(COLLEAGUE, EPOCH_B), { ok: true });
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  d.tick(6000);
  d.h.published = ["k2"]; // the issuer rotated: k1 is no longer published
  // The owner's sign-out is signed with the held k1; the colleague's statement needs the new k2, so the keys are refetched.
  d.h.answer = (subs) =>
    subs.map((sub) =>
      sub === OWNER
        ? d.statementFor(OWNER, { claims: { live: false } })
        : d.statementFor(sub, { kid: "k2" }),
    );
  await d.state.refresh([OWNER, COLLEAGUE]);
  assert.deepEqual(closed, [SIGNED_OUT.code], "a sign-out, not 'left out'");
  assert.deepEqual(
    await d.state.check(COLLEAGUE, EPOCH_B),
    { ok: true },
    "the new key verified the other",
  );
});

test("two statements that disagree about the only sub asked are a conflict, not an unreadable answer", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  d.tick(6000);
  d.h.answer = () => [
    d.statementFor(OWNER, { claims: { live: true, epoch: EPOCH_A } }),
    d.statementFor(OWNER, { claims: { live: false } }),
  ];
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: false, reason: "session ended" });
});

test("a waiting call whose sub the ask under way covered resolves when that ask ends, not after the next one", async (t) => {
  const d = driven(t);
  d.h.statesDelay = 3000;
  const start = d.now();
  const at = {};
  const first = d.state.refresh([OWNER]);
  await d.advance(1000);
  const repull = d.state.refresh([OWNER], true).then(() => (at.repull = d.now() - start));
  const other = d.state.refresh([COLLEAGUE]).then(() => (at.other = d.now() - start));
  await d.advance(10000);
  await Promise.all([first, repull, other]);
  assert.equal(at.repull, 3000, "covered by the first ask: done at its end");
  assert.equal(at.other, 6000, "not covered: the next ask");
  assert.deepEqual(
    d.h.asked.map((a) => a.subs),
    [[OWNER], [COLLEAGUE]],
  );
});

test("owners riding a person's ask fit in one request by the query's byte limit too, so long ids never push the person behind them", async (t) => {
  const d = driven(t);
  const owner = (i) => "o" + String(i).padStart(127, "0"); // 128 characters, the longest sub
  for (let i = 0; i < 63; i++) d.people.set(owner(i), { live: true, epoch: EPOCH_A });
  await Promise.all(Array.from({ length: 63 }, (_, i) => d.state.check(owner(i), EPOCH_A)));
  for (let i = 0; i < 63; i++) d.state.register(owner(i), EPOCH_A, () => {});
  d.timers.clear(); // no poll timer: the owners are simply due when the person arrives
  d.tick(6000);
  d.h.statesDelay = 4000;
  d.h.asked.length = 0;
  const v = d.state.check(OWNER, EPOCH_A);
  await d.advance(12000);
  assert.deepEqual(await v, { ok: true });
  assert.ok(d.h.asked[0].subs.includes(OWNER), "the person is in the first request");
});

test("when a slow issuer's deadline cuts the end of a poll, the owner it missed goes first next time, so a signed-out owner's stream ends", async (t) => {
  const d = driven(t);
  const owner = (i) => "o" + String(i).padStart(127, "0");
  const closed = [];
  for (let i = 0; i < 30; i++) {
    d.people.set(owner(i), { live: true, epoch: EPOCH_A });
    assert.deepEqual(await d.state.check(owner(i), EPOCH_A), { ok: true });
    d.state.register(owner(i), EPOCH_A, (why) => closed.push({ i, code: why.code }));
  }
  // The other 29 stay signed in with streams open; the one that sorts last signs out.
  d.people.set(owner(29), { live: false });
  d.h.statesDelay = 6000; // the first request (29 long ids) takes 6 s, so the second is cut by the 10 s deadline
  for (let step = 0; step < 240 && !closed.length; step++) await d.advance(500);
  assert.deepEqual(
    closed,
    [{ i: 29, code: SIGNED_OUT.code }],
    "the signed-out owner's stream ended within 120 s",
  );
});

test("a stream for someone the issuer's last answer left out is refused until a later statement answers for them", async (t) => {
  const d = driven(t);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), { ok: true });
  d.tick(6000);
  d.h.answer = () => [];
  await d.state.refresh([OWNER]);
  d.tick(6000); // past the 5 s window in which "just left out" is fresh
  d.h.states = "down";
  const closed = [];
  d.state.register(OWNER, EPOCH_A, (why) => closed.push(why.code));
  assert.deepEqual(closed, [SESSION_UNKNOWN.code]);
  assert.deepEqual(await d.state.check(OWNER, EPOCH_A), {
    ok: false,
    reason: "session unavailable",
  });
  d.h.states = "ok";
  d.h.answer = null;
  d.tick(6000);
  assert.deepEqual(
    await d.state.check(OWNER, EPOCH_A),
    { ok: true },
    "a later live statement answers for them",
  );
  const again = [];
  d.state.register(OWNER, EPOCH_A, (why) => again.push(why.code));
  assert.deepEqual(again, [], "and a stream registers again");
});

// answerWhileFailing (opt-in): once the issuer has failed a sub's last ask, a request for someone the outage rule admits is answered at
// once instead of waiting up to the ask's 10 s deadline again; the next ask runs behind. Without the option, as before.
async function failingWith(t, opts) {
  const d = driven(t, {}, opts);
  const first = d.state.check(OWNER, EPOCH_A);
  await d.advance(0);
  assert.deepEqual(await first, { ok: true }, "seen live while the issuer answers");
  d.h.statesDelay = 1e9; // the issuer now accepts and never answers
  await d.advance(6_000);
  const during = d.state.check(OWNER, EPOCH_A);
  await d.advance(10_000); // the ask's own deadline
  assert.deepEqual(
    await during,
    { ok: true, stale: true },
    "the outage rule after the deadline, as before",
  );
  await d.advance(6_000);
  let settled = null;
  const next = d.state.check(OWNER, EPOCH_A).then((v) => (settled = v));
  await d.advance(0);
  return { d, next, settledNow: () => settled };
}
test("answerWhileFailing: once the issuer has failed this person's last ask, the next request is answered at once by the outage rule", async (t) => {
  const on = await failingWith(t, { answerWhileFailing: true });
  assert.deepEqual(on.settledNow(), { ok: true, stale: true }, "no second 10 s wait");
  assert.ok(on.d.h.asked.length >= 3, "and the issuer is asked again behind");
});
test("answerWhileFailing off (the default): the next request still waits for its ask, as before", async (t) => {
  const off = await failingWith(t, {});
  assert.equal(off.settledNow(), null, "still waiting on the hanging ask");
  await off.d.advance(10_000);
  assert.deepEqual(await off.next, { ok: true, stale: true });
});
test("answerWhileFailing never admits a known sign-out, a renewed epoch, or anyone while the issuer answers", async (t) => {
  // A healthy issuer: its last ask answered, so a request waits for the fresh answer as always.
  const ok = driven(t, {}, { answerWhileFailing: true });
  const a = ok.state.check(OWNER, EPOCH_A);
  await ok.advance(0);
  await a;
  await ok.advance(6_000);
  let settled = null;
  ok.state.check(OWNER, EPOCH_A).then((v) => (settled = v));
  await ok.advance(0);
  assert.deepEqual(settled, { ok: true }, "a fresh answer, not the outage rule");
  // A sign-out the issuer said, then the issuer hangs: refused, never admitted while failing.
  const d = driven(t, {}, { answerWhileFailing: true });
  const b = d.state.check(OWNER, EPOCH_A);
  await d.advance(0);
  await b;
  d.people.set(OWNER, { live: false, epoch: EPOCH_A });
  await d.advance(6_000);
  const c = d.state.check(OWNER, EPOCH_A);
  await d.advance(0);
  assert.equal((await c).ok, false, "signed out");
  d.h.statesDelay = 1e9;
  await d.advance(6_000);
  const e = d.state.check(OWNER, EPOCH_A);
  await d.advance(10_000);
  assert.equal((await e).ok, false, "still signed out through the hang");
  await d.advance(6_000);
  const f = d.state.check(OWNER, EPOCH_A);
  await d.advance(10_000);
  assert.equal((await f).ok, false, "and never admitted while failing");
  // A renewed epoch while failing: not the outage rule's admit.
  const r = await failingWith(t, { answerWhileFailing: true });
  let renewed = null;
  r.d.state.check(OWNER, EPOCH_B).then((v) => (renewed = v));
  await r.d.advance(0);
  assert.notDeepEqual(renewed, { ok: true, stale: true });
  await r.d.advance(10_000);
});

test("someone idle who signs out elsewhere is learned on another person's ask: never carried into an outage, or saved for a restart, as live", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-")),
    file = path.join(dir, "sessions.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = driven(t, {}, { persistFile: file, answerWhileFailing: true });
  for (const [sub, epoch] of [
    [COLLEAGUE, EPOCH_B],
    [OWNER, EPOCH_A],
  ]) {
    const c = d.state.check(sub, epoch);
    await d.advance(0);
    assert.deepEqual(await c, { ok: true });
  }
  // The colleague signs out elsewhere and leaves: no page open here, no request of their own.
  d.people.set(COLLEAGUE, { live: false });
  await d.advance(6_000);
  const o = d.state.check(OWNER, EPOCH_A);
  await d.advance(0);
  assert.deepEqual(await o, { ok: true });
  assert.ok(
    d.h.asked.some((q) => q.subs.includes(COLLEAGUE)),
    "the idle colleague rode along on the owner's ask",
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(file, "utf8")).subjects.map((s) => s.sub),
    [OWNER],
    "only the owner is saved as live",
  );
  // Then the issuer hangs: the colleague's old pass is refused, not admitted by the outage rule.
  d.h.statesDelay = 1e9;
  await d.advance(6_000);
  const c = d.state.check(COLLEAGUE, EPOCH_B);
  await d.advance(10_000);
  assert.equal((await c).ok, false);
});

const many = (p, i) => `${p}${String(i).padStart(23, "0")}`;
for (const failMode of ["hang", "503"]) {
  test(`answerWhileFailing needs the issuer failing NOW: one old ${failMode}, then a healthy issuer, and a sign-out is refused`, async (t) => {
    const d = driven(t, {}, { answerWhileFailing: true });
    const c1 = d.state.check(OWNER, EPOCH_A);
    await d.advance(0);
    assert.deepEqual(await c1, { ok: true });
    if (failMode === "hang") d.h.statesDelay = 1e9;
    else d.h.states = "down";
    await d.advance(6_000);
    const c2 = d.state.check(OWNER, EPOCH_A);
    await d.advance(10_000);
    assert.deepEqual(await c2, { ok: true, stale: true });
    // The issuer recovers, the person signs out elsewhere, and the Studio sits idle for an hour.
    d.h.statesDelay = 0;
    d.h.states = "ok";
    d.people.set(OWNER, { live: false });
    await d.advance(3_600_000);
    const c3 = d.state.check(OWNER, EPOCH_A);
    await d.advance(0);
    assert.deepEqual(await c3, { ok: false, reason: "session ended" });
  });
}

test("held people ride only in the room left in the first request: they never push someone asking into a later request", async (t) => {
  const d = driven(t, {}, { answerWhileFailing: true });
  d.h.answer = (subs) =>
    subs.map((sub) => d.statementFor(sub, { claims: { live: true, epoch: EPOCH_A } }));
  for (const s of Array.from({ length: 40 }, (_, i) => many("h", i))) {
    const c = d.state.check(s, EPOCH_A);
    await d.advance(0);
    assert.equal((await c).ok, true);
  }
  await d.advance(4_000);
  d.h.statesDelay = 6_000; // slow but answering
  const first = d.state.check(many("v", 999), EPOCH_A);
  await d.advance(0);
  const visitors = Array.from({ length: 40 }, (_, i) => d.state.check(many("v", i), EPOCH_A));
  await d.advance(30_000);
  assert.deepEqual(
    (await Promise.all(visitors)).filter((r) => !r.ok),
    [],
    "no first visitor cut by the deadline",
  );
  await first;
  const ask = d.h.asked.find((a) => a.subs.filter((s) => s.startsWith("v")).length === 40);
  assert.ok(ask, "all 40 visitors in one request");
  assert.equal(ask.subs.length, 64, "held people only filled the room left");
});

test("a bare poll asks held people a request's worth at a time, in turn: nobody held goes unasked", async (t) => {
  const d = driven(t, {}, { answerWhileFailing: true });
  d.h.answer = (subs) =>
    subs.map((sub) => d.statementFor(sub, { claims: { live: true, epoch: EPOCH_A } }));
  const held = Array.from({ length: 300 }, (_, i) => many("h", i));
  for (let i = 0; i < held.length; i += 50)
    await Promise.all(
      held.slice(i, i + 50).map(async (s) => {
        const c = d.state.check(s, EPOCH_A);
        await d.advance(0);
        return c;
      }),
    );
  const c = d.state.check(OWNER, EPOCH_A);
  await d.advance(0);
  await c;
  d.state.register(OWNER, EPOCH_A, () => {});
  const start = d.h.asked.length;
  d.h.statesDelay = 3_000;
  await d.advance(60_000);
  const polls = d.h.asked.slice(start);
  assert.ok(
    polls.every((a) => a.subs.length <= 64),
    "one request per poll",
  );
  const seen = new Set(polls.flatMap((a) => a.subs));
  assert.deepEqual(
    held.filter((s) => !seen.has(s)),
    [],
    "every held person was asked within a minute",
  );
});

test("a sign-out learned in an ask's first request is saved at once, and close() saves: a restart in an outage never brings it back", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pass-")),
    file = path.join(dir, "sessions.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d = driven(t, {}, { persistFile: file, answerWhileFailing: true });
  d.h.answer = (subs) =>
    subs.map((sub) =>
      d.statementFor(sub, { claims: { live: true, epoch: sub === COLLEAGUE ? EPOCH_B : EPOCH_A } }),
    );
  {
    const c = d.state.check(COLLEAGUE, EPOCH_B);
    await d.advance(0);
    assert.equal((await c).ok, true);
  }
  await d.advance(1);
  await Promise.all(Array.from({ length: 70 }, (_, i) => d.state.check(many("h", i), EPOCH_A)));
  await d.advance(0);
  {
    const c = d.state.check(OWNER, EPOCH_A);
    await d.advance(0);
    await c;
  }
  await d.advance(6_000);
  // The colleague signs out elsewhere. The next ask's first request brings it; the next one hangs.
  d.h.answer = (subs) => {
    d.h.statesDelay = 1e9;
    return subs.map((sub) =>
      d.statementFor(sub, {
        claims: sub === COLLEAGUE ? { live: false } : { live: true, epoch: EPOCH_A },
      }),
    );
  };
  d.state.register(OWNER, EPOCH_A, () => {});
  await d.advance(3_000);
  assert.ok(
    !JSON.parse(fs.readFileSync(file, "utf8")).subjects.some((s) => s.sub === COLLEAGUE),
    "saved as soon as that request's answers landed",
  );
  d.state.close();
  const d2 = driven(t, {}, { persistFile: file, answerWhileFailing: true });
  d2.h.statesDelay = 1e9;
  const c = d2.state.check(COLLEAGUE, EPOCH_B);
  await d2.advance(10_000);
  assert.equal((await c).ok, false);
});

test("a leave token is checked with the same keys but is never a pass, and a pass is never a leave token; a pass reports its iat", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss);
  const leave = (over = {}) =>
    iss.sign(
      { alg: "ES256", typ: LEAVE_TYP, kid: "k1" },
      {
        iss: iss.url,
        aud: CLIENT,
        sub: OWNER,
        iat: nowS() - 5,
        exp: nowS() + 595,
        jti: "n1",
        ...over,
      },
    );
  const ok = await verify.leave(leave());
  assert.deepEqual(
    { ...ok, iat: typeof ok.iat, exp: typeof ok.exp },
    {
      ok: true,
      via: "leave",
      aud: CLIENT,
      sub: OWNER,
      subs: [OWNER],
      iat: "number",
      ims: null,
      exp: "number",
    },
  );
  assert.equal((await verify(leave())).reason, "not a pass");
  assert.equal((await verify.leave(iss.pass())).reason, "not a leave token");
  assert.equal(
    (await verify.leave(leave({ exp: nowS() + 3600 }))).reason,
    "lifetime",
    "at most ten minutes",
  );
  assert.equal((await verify.leave(leave({ aud: "another-client" }))).reason, "audience");
  assert.equal((await verify.leave(leave({ jti: "" }))).reason, "unverifiable");
  const p = await verify(iss.pass({ iat: nowS() - 100 }));
  assert.equal(p.iat, nowS() - 100);
});

test("leave tokens and passes carry their issue milliseconds when given, and a leave token's subjects must include its sub", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss);
  const at = nowS() - 5; // one reading: ims must fall in iat's second, so the fixture never straddles a second boundary
  const leave = (over = {}) =>
    iss.sign(
      { alg: "ES256", typ: LEAVE_TYP, kid: "k1" },
      {
        iss: iss.url,
        aud: CLIENT,
        sub: OWNER,
        iat: at,
        exp: at + 600,
        jti: "n1",
        ...over,
      },
    );
  const ms = at * 1000 + 321;
  assert.equal((await verify.leave(leave({ ims: ms }))).ims, ms);
  assert.deepEqual((await verify.leave(leave({ subs: [OWNER, COLLEAGUE] }))).subs, [
    OWNER,
    COLLEAGUE,
  ]);
  assert.equal((await verify.leave(leave({ subs: [COLLEAGUE] }))).ok, false, "subs without sub");
  assert.equal((await verify.leave(leave({ ims: 1.5 }))).ok, false, "ims must be a whole number");
  assert.equal((await verify(iss.pass({ iat: at, ims: ms }))).ims, ms);
});

test("fresh: an unknown kid is looked up past the throttle; checked only when that lookup answered; clock and verifier failures are transient", async () => {
  const k1 = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }),
    k2 = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = (k, kid) => ({ ...k.publicKey.export({ format: "jwk" }), kid, use: "sig" });
  let clock = Date.now(),
    keys = [jwk(k1, "a")],
    up = true,
    fetches = 0;
  const verify = createPassVerifier({
    issuer: "https://issuer.example",
    aud: CLIENT,
    jwksUrl: "https://issuer.example/oidc/jwks",
    now: () => clock,
    fetchImpl: async () => {
      fetches++;
      if (!up) throw new Error("down");
      const body = { keys };
      return { ok: true, headers: { get: () => null }, json: async () => body };
    },
  });
  const at = Math.floor(clock / 1000);
  const pass = (k, kid, over = {}) => {
    const body =
      enc({ alg: "ES256", typ: "openrig-studio+jwt", kid }) +
      "." +
      enc({
        iss: "https://issuer.example",
        aud: CLIENT,
        sub: OWNER,
        email: "o@example.invalid",
        epoch: EPOCH_A,
        jti: "j",
        iat: at,
        exp: at + 3600,
        ...over,
      });
    return (
      body +
      "." +
      crypto
        .sign("sha256", Buffer.from(body), { key: k.privateKey, dsaEncoding: "ieee-p1363" })
        .toString("base64url")
    );
  };
  assert.equal((await verify(pass(k1, "a"))).ok, true);
  clock += 5_000; // inside the 30 s throttle
  keys = [jwk(k1, "a"), jwk(k2, "b")];
  assert.deepEqual(
    await verify(pass(k2, "b")),
    { ok: false, reason: "unknown key", checked: false },
    "throttled: not authoritative",
  );
  const n = fetches;
  assert.equal(
    (await verify(pass(k2, "b"), { fresh: true })).ok,
    true,
    "fresh lookup finds the new key",
  );
  assert.equal(fetches, n + 1);
  assert.deepEqual(await verify(pass(k2, "c"), { fresh: true }), {
    ok: false,
    reason: "unknown key",
    checked: true,
  });
  up = false;
  assert.deepEqual(await verify(pass(k2, "d"), { fresh: true }), {
    ok: false,
    reason: "keys unavailable",
  });
  // The verifier's clock stepped back past the pass's issue time: transient, not the pass's defect.
  assert.deepEqual(await verify(pass(k1, "a", { iat: at + 600, exp: at + 1200 })), {
    ok: false,
    reason: "not yet valid",
    transient: true,
  });
  // Malformed parts stay the token's own defect, never "verifier error".
  for (const bad of [
    "e30.e30.e30",
    "bm90anNvbg.bm90anNvbg.AAAA",
    pass(k1, "a").replace(/\.[^.]+$/, ".AAAA"),
  ])
    assert.notEqual((await verify(bad)).reason, "verifier error");
});
test("a crypto failure inside verify is the verifier's own (transient), never a definite bad signature; a wrong-length signature is the token's", async (t) => {
  const k1 = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = { ...k1.publicKey.export({ format: "jwk" }), kid: "a", use: "sig" };
  const verify = createPassVerifier({
    issuer: "https://issuer.example",
    aud: CLIENT,
    jwksUrl: "https://issuer.example/oidc/jwks",
    fetchImpl: async () => ({
      ok: true,
      headers: { get: () => null },
      json: async () => ({ keys: [jwk] }),
    }),
  });
  const at = Math.floor(Date.now() / 1000);
  const body =
    enc({ alg: "ES256", typ: "openrig-studio+jwt", kid: "a" }) +
    "." +
    enc({
      iss: "https://issuer.example",
      aud: CLIENT,
      sub: OWNER,
      email: "o@example.invalid",
      epoch: EPOCH_A,
      jti: "j",
      iat: at,
      exp: at + 3600,
    });
  const sig = crypto.sign("sha256", Buffer.from(body), {
    key: k1.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const good = body + "." + sig.toString("base64url");
  assert.equal((await verify(good)).ok, true);
  for (const n of [1, 63, 65, 512])
    assert.deepEqual(
      await verify(body + "." + Buffer.alloc(n, 7).toString("base64url")),
      { ok: false, reason: "signature" },
      `length ${n}`,
    );
  assert.deepEqual(
    await verify(body + "." + Buffer.alloc(64, 7).toString("base64url")),
    { ok: false, reason: "signature" },
    "64 wrong bytes",
  );
  // Fault injection at the boundary: the platform's verify throws. That's the verifier failing, not the token.
  t.mock.method(crypto, "verify", () => {
    throw new Error("injected crypto failure");
  });
  assert.deepEqual(await verify(good), { ok: false, reason: "verifier error", transient: true });
});

test("fresh after a deferred flight: an older in-flight answer without the kid is followed by a new fetch that has it", async () => {
  const k1 = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }),
    k2 = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = (k, kid) => ({ ...k.publicKey.export({ format: "jwk" }), kid, use: "sig" });
  let clock = Date.now(),
    calls = 0,
    release;
  const gate = new Promise((r) => (release = r));
  const verify = createPassVerifier({
    issuer: "https://issuer.example",
    aud: CLIENT,
    jwksUrl: "https://issuer.example/oidc/jwks",
    now: () => clock,
    fetchImpl: async () => {
      calls++;
      // The first fetch started before the issuer published "b", and answers late without it; the next one has it.
      const keys = calls === 1 ? [jwk(k1, "a")] : [jwk(k1, "a"), jwk(k2, "b")];
      if (calls === 1) await gate;
      return { ok: true, headers: { get: () => null }, json: async () => ({ keys }) };
    },
  });
  const at = Math.floor(clock / 1000);
  const pass = (k, kid) => {
    const b =
      enc({ alg: "ES256", typ: "openrig-studio+jwt", kid }) +
      "." +
      enc({
        iss: "https://issuer.example",
        aud: CLIENT,
        sub: OWNER,
        email: "o@example.invalid",
        epoch: EPOCH_A,
        jti: "j",
        iat: at,
        exp: at + 3600,
      });
    return (
      b +
      "." +
      crypto
        .sign("sha256", Buffer.from(b), { key: k.privateKey, dsaEncoding: "ieee-p1363" })
        .toString("base64url")
    );
  };
  const cold = verify(pass(k1, "a")); // starts the (deferred) first fetch
  await Promise.resolve();
  const fresh = verify(pass(k2, "b"), { fresh: true }); // joins it, then asks again
  release();
  assert.equal((await cold).ok, true);
  assert.equal((await fresh).ok, true, "the second fetch, made for this check, had the key");
  assert.equal(calls, 2);
});

test("ims must agree with iat to the second, on passes and leave tokens", async (t) => {
  const iss = await issuer(t),
    verify = verifierFor(iss);
  const at = nowS() - 5;
  const leave = (over = {}) =>
    iss.sign(
      { alg: "ES256", typ: LEAVE_TYP, kid: "k1" },
      { iss: iss.url, aud: CLIENT, sub: OWNER, iat: at, exp: at + 600, jti: "n1", ...over },
    );
  assert.equal((await verify.leave(leave({ ims: at * 1000 + 999 }))).ok, true);
  assert.equal((await verify.leave(leave({ ims: (at + 1) * 1000 }))).ok, false);
  assert.equal((await verify.leave(leave({ ims: at }))).ok, false, "seconds in the ms field");
  assert.equal((await verify(iss.pass({ iat: at, ims: at * 1000 + 1 }))).ims, at * 1000 + 1);
  assert.equal((await verify(iss.pass({ iat: at, ims: (at - 1) * 1000 }))).ok, false);
});
