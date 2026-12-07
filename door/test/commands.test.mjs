// The door's commands, with a fake issuer: names, the about answer, the CLI's headers file, and renewal that signs out ONLY on a refused
// credential. (The whole journey against the real issuer code is a separate join check.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  publicName,
  register,
  renew,
  logout,
  login,
  writeHeaders,
  PASS_HEADER_NAME,
} from "../src/commands.mjs";
import { writePrivate } from "../src/config.mjs";

test("public names: lower case, 443 is the bare name, other ports kept; no paths, no IPs pretending to be names", () => {
  assert.equal(publicName("HTTPS://Maya-Mac.tail0.TS.net/"), "maya-mac.tail0.ts.net");
  assert.equal(publicName("maya-mac.tail0.ts.net:443"), "maya-mac.tail0.ts.net");
  assert.equal(publicName("maya-mac.tail0.ts.net:8443"), "maya-mac.tail0.ts.net:8443");
  for (const bad of ["localhost", "maya/path", "1.2.3.4", "x.y:99999", ""])
    assert.throws(() => publicName(bad), bad);
});

test("register keeps the returned workspace and gives its owner the admission page, even without a network", async (t) => {
  const workspace = `wsp${"a".repeat(26)}`;
  for (const workspaceId of [workspace, undefined, "wsp../../elsewhere?other=1"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "door-register-t-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const said = [];
    const fetchImpl = async (url) =>
      new Response(
        JSON.stringify(
          String(url).endsWith("/oidc/device")
            ? {
                client_id: "stcCLIENT",
                device_code: "test-device",
                user_code: "TEST-CODE",
                verification_uri_complete: "https://issuer.example/device?code=TEST-CODE",
              }
            : {
                client_id: "stcCLIENT",
                state_env: "self-stcCLIENT",
                ...(workspaceId ? { workspace_id: workspaceId } : {}),
              },
        ),
        { status: 200 },
      );
    const c = await register({
      home,
      issuer: "https://issuer.example",
      studio: "me.example",
      fetchImpl,
      wait: async () => {},
      print: (s) => said.push(s),
    });
    const saved = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    if (workspaceId === workspace) {
      assert.equal(c.workspaceId, workspace);
      assert.equal(saved.workspaceId, workspace);
      assert.ok(
        said.includes(`Who can open it: https://issuer.example/account/people?ws=${workspace}`),
      );
    } else {
      assert.equal(
        saved.workspaceId,
        undefined,
        "older issuers and invalid IDs never invent a management link",
      );
      assert.equal(
        said.some((s) => s.startsWith("Who can open it:")),
        false,
      );
    }
  }
});

function signedIn(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "door-cli-t-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "stcCLIENT");
  fs.mkdirSync(dir, { mode: 0o700 });
  writePrivate(
    path.join(dir, "device-key.pem"),
    crypto
      .generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ format: "pem", type: "pkcs8" }),
  );
  writePrivate(path.join(dir, "refresh"), "ordr1_old\n");
  writePrivate(
    path.join(dir, "site.json"),
    JSON.stringify({ issuer: "https://issuer.example", client: "stcCLIENT", studio: "me.example" }),
  );
  const exp = Math.floor(Date.now() / 1000) + 60; // a minute left: due for renewal
  writeHeaders(
    path.join(dir, "headers"),
    `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`,
  );
  return { base, dir };
}
const answer = (status, body) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("renew: a new pass and refresh are written (0600); the header line is Core's headers_file format", async (t) => {
  const { base, dir } = signedIn(t);
  const exp = Math.floor(Date.now() / 1000) + 900,
    pass = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
  const r = await renew({
    site: "me.example",
    base,
    fetchImpl: answer(200, { studio_token: pass, refresh_token: "ordr1_new" }),
    print: () => {},
  });
  assert.equal(r.renewed, true);
  assert.equal(r.exp, exp);
  assert.equal(
    fs.readFileSync(path.join(dir, "headers"), "utf8"),
    `${PASS_HEADER_NAME}: ${pass}\n`,
  );
  assert.equal(fs.readFileSync(path.join(dir, "refresh"), "utf8"), "ordr1_new\n");
  assert.equal(fs.statSync(path.join(dir, "headers")).mode & 0o777, 0o600);
});

test("renew: only a refused credential signs out; an outage or a refused assertion (a clock jump) keeps the pass and retries", async (t) => {
  const { base, dir } = signedIn(t);
  for (const [status, body] of [
    [503, { error: "temporarily_unavailable" }],
    [401, { error: "invalid_client" }],
  ]) {
    const r = await renew({
      site: "me.example",
      base,
      fetchImpl: answer(status, body),
      print: () => {},
    });
    assert.equal(r.ok, false);
    assert.equal(r.signedOut, undefined);
    assert.ok(fs.existsSync(path.join(dir, "headers")), `kept after ${status}`);
  }
  const out = await renew({
    site: "me.example",
    base,
    fetchImpl: answer(400, { error: "invalid_grant" }),
    print: () => {},
  });
  assert.equal(out.signedOut, true);
  assert.equal(
    fs.existsSync(path.join(dir, "headers")),
    false,
    "the pass is gone with the credential",
  );
});

test("logout: the sign-in service ends the credential first (RFC 7009, the refresh and the client), then this device's files go", async (t) => {
  const { base, dir } = signedIn(t),
    asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url, body: Object.fromEntries(new URLSearchParams(String(init.body))) });
    return new Response(null, { status: 200 });
  };
  const r = await logout({ site: "me.example", base, fetchImpl, print: () => {} });
  assert.deepEqual(r, { ok: true, signedOut: true });
  assert.deepEqual(asked, [
    {
      url: "https://issuer.example/oidc/revoke",
      body: { token: "ordr1_old", token_type_hint: "refresh_token", client_id: "stcCLIENT" },
    },
  ]);
  assert.equal(fs.existsSync(dir), false, "pass, refresh, key and headers file are gone");
  assert.deepEqual(
    await logout({ site: "me.example", base, fetchImpl, print: () => {} }),
    { ok: true, signedOut: true },
    "again: already signed out",
  );
  assert.equal(asked.length, 1);
});

test("logout: the sign-in service unreachable or refusing: nothing is deleted, and it says to try again", async (t) => {
  for (const fetchImpl of [
    async () => {
      throw new Error("offline");
    },
    answer(503, { error: "temporarily_unavailable" }),
  ]) {
    const { base, dir } = signedIn(t),
      said = [];
    const r = await logout({ site: "me.example", base, fetchImpl, print: (l) => said.push(l) });
    assert.deepEqual(r, { ok: false, why: "issuer" });
    for (const f of ["headers", "refresh", "device-key.pem", "site.json"])
      assert.ok(fs.existsSync(path.join(dir, f)), f);
    assert.match(said[0], /Nothing was removed; try again in a minute\./);
  }
});

// A door's client id names the CLI's folder for it; a site answering with a path is refused before anything is written (review: "../X").
test("login refuses a client id that isn't one plain name, and writes nothing", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "door-login-"));
  const fetchImpl = async () =>
    new Response(JSON.stringify({ client: "../X-ESCAPED", issuer: "https://app.example" }), {
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(
    login({ site: "me.example", base, fetchImpl, print: () => {} }),
    /client id this can.t use/,
  );
  assert.equal(fs.existsSync(path.join(path.dirname(base), "X-ESCAPED")), false);
  assert.deepEqual(
    fs.readdirSync(base).filter((n) => n !== ".openrig-door"),
    [],
    "nothing written for that site",
  );
});
