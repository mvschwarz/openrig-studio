// The door keeps the issuer's keys across a restart during an outage, through the real verifier.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createPassVerifier, PASS_TYP } from "@openrig/studio/lib/signed-pass/verifier.mjs";
import { keptKeysFetch, readKept, KEYS_KEEP_MS } from "../src/persist.mjs";

const ISS = "https://issuer.example", AUD = "stcDOOR0000000000000000000000";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function pass(nowS) {
  const h = b64({ alg: "ES256", kid: "k1", typ: PASS_TYP }), p = b64({ iss: ISS, aud: AUD, sub: "a".repeat(24), email: "m@example.com", access: "owner", workspace: "full",
    epoch: "e".repeat(22), jti: "j1", iat: nowS, exp: nowS + 600 });
  return `${h}.${p}.${crypto.sign("sha256", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "door-persist-"));

test("a good key set is kept (0600); after a restart with the issuer down, the kept keys still verify a live pass", async (t) => {
  const d = dir(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, "issuer-keys.json");
  const up = async () => new Response(JSON.stringify(JWKS), { status: 200 });
  const v1 = createPassVerifier({ issuer: ISS, aud: AUD, jwksUrl: `${ISS}/oidc/jwks`, fetchImpl: keptKeysFetch(file, { fetchImpl: up }) });
  const tok = pass(Math.floor(Date.now() / 1000));
  assert.equal((await v1(tok)).ok, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // The door restarts while the issuer is unreachable.
  const down = async () => { throw new Error("ECONNREFUSED"); };
  const v2 = createPassVerifier({ issuer: ISS, aud: AUD, jwksUrl: `${ISS}/oidc/jwks`, fetchImpl: keptKeysFetch(file, { fetchImpl: down }) });
  assert.equal((await v2(tok)).ok, true, "kept keys verify");
  // Without the kept file, the same restart can't verify anyone: keys unavailable (a door says try again, never signs anyone out).
  const v3 = createPassVerifier({ issuer: ISS, aud: AUD, jwksUrl: `${ISS}/oidc/jwks`, fetchImpl: keptKeysFetch(path.join(d, "none.json"), { fetchImpl: down }) });
  assert.equal((await v3(tok)).reason, "keys unavailable");
});

test("a kept set older than a pass can live is never served; an error status falls back to it; a link is refused", async (t) => {
  const d = dir(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, "issuer-keys.json");
  let at = Date.now();
  const f = keptKeysFetch(file, { fetchImpl: async () => new Response(JSON.stringify(JWKS)), now: () => at });
  await f(`${ISS}/oidc/jwks`);
  const err = keptKeysFetch(file, { fetchImpl: async () => new Response("", { status: 503 }), now: () => at });
  assert.equal((await err(`${ISS}/oidc/jwks`)).status, 200, "a 503 is answered from the kept set");
  at += KEYS_KEEP_MS + 1;
  assert.equal((await err(`${ISS}/oidc/jwks`)).status, 503, "too old: not served");
  assert.equal(readKept(file, { now: at }), null);
  const link = path.join(d, "link.json"); fs.symlinkSync(file, link);
  assert.equal(readKept(link), null);
});

test("a kept set with group or other bits is ignored, and writing leaves no temporary file behind", async (t) => {
  const d = dir(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, "issuer-keys.json");
  await createPassVerifier({ issuer: ISS, aud: AUD, jwksUrl: `${ISS}/oidc/jwks`, fetchImpl: keptKeysFetch(file, { fetchImpl: async () => new Response(JSON.stringify(JWKS), { status: 200 }) }) })(pass(Math.floor(Date.now() / 1000)));
  assert.deepEqual(fs.readdirSync(d), ["issuer-keys.json"]);
  assert.ok(readKept(file));
  fs.chmodSync(file, 0o644);
  assert.equal(readKept(file), null, "readable by others: never trusted");
});
