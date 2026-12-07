// lib/signed-pass/kept-keys.mjs: the issuer's pass keys kept across a restart (opt-in), through the real verifier, held to subject-state's
// persistFile standard (exclusive-create temporary file, 0600; read back only as this user's private regular file).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createPassVerifier, PASS_TYP } from "../lib/signed-pass/verifier.mjs";
import { keptKeysFetch, readKept, writeKept, KEYS_KEEP_MS } from "../lib/signed-pass/kept-keys.mjs";

const ISS = "https://issuer.example",
  AUD = "stcKEPT0000000000000000000000";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function pass(nowS, exp = nowS + 600) {
  const h = b64({ alg: "ES256", kid: "k1", typ: PASS_TYP }),
    p = b64({
      iss: ISS,
      aud: AUD,
      sub: "a".repeat(24),
      email: "m@example.com",
      access: "owner",
      workspace: "full",
      epoch: "e".repeat(22),
      jti: "j1",
      iat: nowS,
      exp,
    });
  return `${h}.${p}.${crypto.sign("sha256", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const dir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kept-keys-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const up = async () => new Response(JSON.stringify(JWKS), { status: 200 });
const down = async () => {
  throw new Error("ECONNREFUSED");
};
const verifier = (file, fetchImpl) =>
  createPassVerifier({
    issuer: ISS,
    aud: AUD,
    jwksUrl: `${ISS}/oidc/jwks`,
    fetchImpl: keptKeysFetch(file, { fetchImpl }),
  });

test("kept keys: a good set is kept 0600; after a restart with the issuer down they still verify a live pass; without them, keys unavailable", async (t) => {
  const d = dir(t),
    file = path.join(d, "issuer-keys.json"),
    tok = pass(Math.floor(Date.now() / 1000));
  assert.equal((await verifier(file, up)(tok)).ok, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(d), ["issuer-keys.json"], "no temporary file left behind");
  assert.equal(
    (await verifier(file, down)(tok)).ok,
    true,
    "a restart during the outage: the kept keys verify",
  );
  assert.equal((await verifier(path.join(d, "none.json"), down)(tok)).reason, "keys unavailable");
});

test("kept keys never extend a pass: an expired pass is refused with them as without them", async (t) => {
  const d = dir(t),
    file = path.join(d, "issuer-keys.json"),
    nowS = Math.floor(Date.now() / 1000);
  await verifier(file, up)(pass(nowS));
  assert.equal((await verifier(file, down)(pass(nowS - 700, nowS - 100))).ok, false);
});

test("kept keys are refused when stale, a link, too open, someone else's or not a key set; the live set always wins", async (t) => {
  const d = dir(t),
    file = path.join(d, "issuer-keys.json"),
    now = Date.now();
  writeKept(file, JWKS, now);
  assert.ok(readKept(file, { now }));
  assert.equal(readKept(file, { now: now + KEYS_KEEP_MS + 1 }), null, "older than a pass can live");
  fs.chmodSync(file, 0o640);
  assert.equal(readKept(file, { now }), null, "group-readable: ignored");
  fs.chmodSync(file, 0o600);
  const link = path.join(d, "link.json");
  fs.symlinkSync(file, link);
  assert.equal(readKept(link, { now }), null, "a link");
  const empty = path.join(d, "empty.json");
  writeKept(empty, { keys: [] }, now);
  assert.equal(readKept(empty, { now }), null, "no keys");
  // A planted file the verifier already had a fresher answer for: the issuer answers, and its set replaces the file.
  const other = { keys: [{ kty: "EC", crv: "P-256", x: "AA", y: "AA", kid: "planted" }] };
  writeKept(file, other, now);
  await verifier(file, up)(pass(Math.floor(now / 1000)));
  assert.equal(readKept(file, { now: Date.now() }).keys[0].kid, "k1", "the live set replaced it");
});

test("kept keys: the temporary file is created exclusively with an unpredictable name", () => {
  const src = fs.readFileSync(new URL("../lib/signed-pass/kept-keys.mjs", import.meta.url), "utf8");
  assert.match(src, /crypto\.randomBytes\(8\)\.toString\("hex"\)/);
  assert.match(src, /flag: "wx"/);
});

test("a kept answer verifies with its keys but still counts as a failed fetch: a rotated key is 'keys unavailable', and the live set is asked for again", async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kept-keys-")),
    file = path.join(d, "issuer-keys.json");
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const k2 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const passWith = (key, kid) => {
    const n = Math.floor(Date.now() / 1000),
      h = b64({ alg: "ES256", kid, typ: PASS_TYP }),
      p = b64({
        iss: ISS,
        aud: AUD,
        sub: "a".repeat(24),
        email: "m@example.com",
        access: "owner",
        workspace: "full",
        epoch: "e".repeat(22),
        jti: "j1",
        iat: n,
        exp: n + 600,
      });
    return `${h}.${p}.${crypto.sign("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  };
  const live = async () =>
    new Response(JSON.stringify(JWKS), { headers: { "content-type": "application/json" } });
  assert.equal(
    (
      await createPassVerifier({
        issuer: ISS,
        aud: AUD,
        jwksUrl: `${ISS}/oidc/jwks`,
        fetchImpl: keptKeysFetch(file, { fetchImpl: live }),
      })(passWith(privateKey, "k1"))
    ).ok,
    true,
  );
  let calls = 0,
    clock = Date.now();
  const down = async () => {
    calls++;
    throw new Error("down");
  };
  const v = createPassVerifier({
    issuer: ISS,
    aud: AUD,
    jwksUrl: `${ISS}/oidc/jwks`,
    now: () => clock,
    fetchImpl: keptKeysFetch(file, { fetchImpl: down }),
  });
  assert.equal((await v(passWith(privateKey, "k1"))).ok, true, "the kept key verifies");
  assert.equal(
    (await v(passWith(k2.privateKey, "k2"))).reason,
    "keys unavailable",
    "a key the kept set lacks: unavailable, not a sign-out",
  );
  const before = calls;
  for (let i = 0; i < 3; i++) {
    clock += 31_000;
    await v(passWith(privateKey, "k1"));
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(
    calls - before >= 3,
    `the live set is asked for at the failed pace (${calls - before} asks in 93 s)`,
  );
});
