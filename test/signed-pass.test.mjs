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
} from "../lib/signed-pass/verifier.mjs";
import { createSubjectState, STATE_TYP } from "../lib/signed-pass/subject-state.mjs";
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
  let down = false;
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
            return sign(
              { alg: "ES256", typ: STATE_TYP, kid: "k1" },
              {
                iss: url,
                aud: u.searchParams.get("client"),
                env: ENV,
                sub,
                iat,
                exp: iat + 60,
                ...(p?.live ? { live: true, epoch: p.epoch } : { live: false }),
              },
            );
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
    ["workspace access missing", iss.pass({ access: "admin" })],
    ["workspace authorization missing", iss.pass({ workspace: "some" })],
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
