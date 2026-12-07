// openrig-door unregister: the sign-in service ends this machine's registration first (proving the machine's key, for its own endpoint),
// then the door turns off and its files go. When the service can't be reached, nothing changes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unregister } from "../src/commands.mjs";
import { files, ensureHome, writeConfig, machineKey, secretFile } from "../src/config.mjs";

const NAME = "your-mac.your-tailnet.ts.net";
const CONFIG = {
  issuer: "https://issuer.example",
  client: "stcMACHINE01",
  stateEnv: "self-stcMACHINE01",
  id: "door-id",
  hosts: { daemon: NAME },
  upstreams: { daemon: "http://127.0.0.1:7433" },
  listen: { daemon: "127.0.0.1:9441" },
};
function home(t) {
  const h = ensureHome(fs.mkdtempSync(path.join(os.tmpdir(), "door-unreg-")));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const f = files(h);
  writeConfig(f.config, CONFIG);
  machineKey(f.machineKey, { create: true });
  secretFile(f.stateKey, { create: true });
  secretFile(f.flowKey, { create: true });
  fs.writeFileSync(f.issuerKeys, "{}", { mode: 0o600 });
  return h;
}
const left = (h) => fs.readdirSync(h).sort();
function machine() {
  const calls = [];
  const run = async (file, argv) => {
    calls.push([file, ...argv].join(" "));
    if (file === "tailscale" && argv[1] === "status")
      return { code: 0, out: JSON.stringify({ Web: {} }) };
    return { code: 0, out: "" };
  };
  return { calls, run };
}
const answer = (status, body) => async (url, init) => {
  answer.last = {
    url: String(url),
    body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
  };
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
};

test("the service ends it (204): the door turns off and its files go; the request proves the key for this endpoint only", async (t) => {
  const h = home(t),
    m = machine(),
    said = [];
  const r = await unregister({
    home: h,
    print: (l) => said.push(l),
    run: m.run,
    platform: "linux",
    fetchImpl: answer(204),
  });
  assert.deepEqual(r, { ok: true, unregistered: true });
  assert.equal(answer.last.url, "https://issuer.example/oidc/self-hosted/retire");
  assert.equal(answer.last.body.client_id, "stcMACHINE01");
  const claims = JSON.parse(
    Buffer.from(answer.last.body.client_assertion.split(".")[1], "base64url").toString(),
  );
  assert.deepEqual(
    [claims.iss, claims.sub, claims.aud],
    ["stcMACHINE01", "stcMACHINE01", "https://issuer.example/oidc/self-hosted/retire"],
  );
  assert.ok(
    m.calls.includes("systemctl --user disable --now openrig-door.service"),
    "the door is turned off",
  );
  assert.deepEqual(left(h), [], "the machine key, its settings and kept keys are gone");
  assert.match(
    said.at(-1),
    /^This machine is no longer registered at https:\/\/issuer\.example: .* To set it up again: openrig-door setup$/,
  );
});

test("the service no longer has it (410 not_registered): already ended, so the door turns off and its files go", async (t) => {
  const h = home(t),
    m = machine(),
    said = [];
  const r = await unregister({
    home: h,
    print: (l) => said.push(l),
    run: m.run,
    platform: "linux",
    fetchImpl: answer(410, { error: "not_registered" }),
  });
  assert.deepEqual(r, { ok: true, unregistered: true, already: true });
  assert.deepEqual(left(h), []);
  assert.match(said.at(-1), /registration had already ended/);
});

test("the service can't be reached or refuses otherwise: nothing changes, and it says to try again", async (t) => {
  for (const fetchImpl of [
    answer(503, { error: "temporarily_unavailable" }),
    answer(410, { error: "other" }),
    async () => {
      throw new Error("offline");
    },
  ]) {
    const h = home(t),
      m = machine(),
      said = [],
      before = left(h);
    const r = await unregister({
      home: h,
      print: (l) => said.push(l),
      run: m.run,
      platform: "linux",
      fetchImpl,
    });
    assert.deepEqual(r, { ok: false });
    assert.deepEqual(left(h), before, "every file kept");
    assert.deepEqual(m.calls, [], "the door keeps running");
    assert.match(said[0], /Nothing was changed; try again in a minute\./);
  }
});

// The service refuses the machine's proof (a wrong clock, an expired assertion): its registration may still be live, and this machine's
// key is the only thing that can end it, so nothing is deleted (review-r1 H1).
test("the service refuses the machine's proof (401, e.g. a skewed clock): the key and every file stay, and it says to check the clock", async (t) => {
  for (const fetchImpl of [answer(401, { error: "invalid_client" }), answer(401, {})]) {
    const h = home(t),
      m = machine(),
      said = [],
      before = left(h);
    const r = await unregister({
      home: h,
      print: (l) => said.push(l),
      run: m.run,
      platform: "linux",
      fetchImpl,
    });
    assert.deepEqual(r, { ok: false });
    assert.deepEqual(left(h), before, "the machine key stays");
    assert.deepEqual(m.calls, [], "the door keeps running");
    assert.match(said[0], /clock is wrong, set it right first\. Nothing was changed/);
  }
});

test("a machine that isn't registered here: nothing to do", async (t) => {
  const h = ensureHome(fs.mkdtempSync(path.join(os.tmpdir(), "door-unreg-none-")));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const said = [];
  const r = await unregister({
    home: h,
    print: (l) => said.push(l),
    run: async () => ({ code: 0, out: "" }),
    fetchImpl: () => {
      throw new Error("never");
    },
  });
  assert.deepEqual(r, { ok: true, unregistered: true, already: true });
  assert.match(said[0], /isn't registered here/);
});
