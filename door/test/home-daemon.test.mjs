// The door finds THIS OpenRig home's daemon before it fronts or supervises one, and says only the rig lines this device's rig can run.
// A door that guessed Core's 7433 while the home's daemon ran on another port (a TEST lane on OPENRIG_PORT) started a second, supervised
// daemon on the same home; and a device on OpenRig 0.7.30 was told rig lines that need a later OpenRig.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  homeDaemonRecord,
  homeDaemonUpstream,
  daemonRunsUnsupervised,
  rigDoorSupport,
} from "../src/setup.mjs";

const tmp = (t, prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test("this home's daemon: its published port when that process is alive; else OPENRIG_PORT; else 7433", (t) => {
  const home = tmp(t, "door-home-");
  assert.equal(homeDaemonRecord({ openrigHome: home }), null, "nothing published");
  fs.writeFileSync(
    path.join(home, "daemon.json"),
    JSON.stringify({ pid: process.pid, port: 41044, host: "127.0.0.1" }),
  );
  assert.deepEqual(homeDaemonRecord({ openrigHome: home }), { pid: process.pid, port: 41044 });
  assert.equal(
    homeDaemonRecord({ openrigHome: home, alive: () => false }),
    null,
    "a published daemon that has exited isn't this home's daemon",
  );
  fs.writeFileSync(
    path.join(home, "daemon.json"),
    JSON.stringify({ pid: process.pid, port: 99999 }),
  );
  assert.equal(homeDaemonRecord({ openrigHome: home }), null, "a malformed port");
  fs.writeFileSync(path.join(home, "daemon.json"), "{not json");
  assert.equal(homeDaemonRecord({ openrigHome: home }), null);
  assert.equal(
    homeDaemonUpstream({ record: { pid: 1, port: 41044 }, env: { OPENRIG_PORT: "41055" } }),
    "http://127.0.0.1:41044",
    "the running daemon first",
  );
  assert.equal(
    homeDaemonUpstream({ record: null, env: { OPENRIG_PORT: "41055" } }),
    "http://127.0.0.1:41055",
  );
  assert.equal(
    homeDaemonUpstream({ record: null, env: { OPENRIG_PORT: "nope" } }),
    "http://127.0.0.1:7433",
  );
  assert.equal(homeDaemonUpstream({ record: null, env: {} }), "http://127.0.0.1:7433");
});

test("a daemon already running for this home is seen even when nothing answers on the port the unit would use", () => {
  assert.equal(
    daemonRunsUnsupervised({
      unitExists: true,
      listeners: [{ addr: "127.0.0.1" }],
      record: { pid: 1, port: 7433 },
    }),
    false,
    "the door's own unit runs it",
  );
  assert.equal(
    daemonRunsUnsupervised({ unitExists: false, listeners: [{ addr: "127.0.0.1" }], record: null }),
    true,
    "something on the port",
  );
  assert.equal(
    daemonRunsUnsupervised({ unitExists: false, listeners: [], record: { pid: 1, port: 41044 } }),
    true,
    "the home's daemon on another port",
  );
  assert.equal(daemonRunsUnsupervised({ unitExists: false, listeners: null, record: null }), false);
});

// A fake installed @openrig/cli: bin/rig links into the package, whose dist holds (or doesn't hold) the features' own strings; `rig --version`
// prints rigVersion (the package's own unless a test says otherwise).
function fakeCli(t, { version, files, rigVersion = version }) {
  const root = tmp(t, "door-cli-"),
    pkg = path.join(root, "lib", "node_modules", "@openrig", "cli");
  fs.mkdirSync(path.join(pkg, "dist", "commands"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@openrig/cli", version }),
  );
  for (const [name, text] of Object.entries(files))
    fs.writeFileSync(path.join(pkg, "dist", name), text);
  fs.writeFileSync(path.join(pkg, "dist", "index.js"), "#!/usr/bin/env node\n");
  fs.mkdirSync(path.join(root, "bin"));
  fs.symlinkSync(path.join(pkg, "dist", "index.js"), path.join(root, "bin", "rig"));
  const global = path.join(root, "lib", "node_modules");
  return {
    root,
    pkg,
    global,
    run: answers({ rigPath: path.join(root, "bin", "rig"), global, rigVersion }),
  };
}
/** run() answering `command -v rig`, `npm root -g` and `rig --version`; anything left out fails. */
const answers =
  ({ rigPath = null, global = null, rigVersion = null }) =>
  async (file, argv) =>
    file === "sh" && argv.join(" ").includes("command -v rig") && rigPath
      ? { code: 0, out: `${rigPath}\n` }
      : file === "npm" && global
        ? { code: 0, out: `${global}\n` }
        : file === "rig" && argv[0] === "--version" && rigVersion
          ? { code: 0, out: `${rigVersion} (abc12345)\n` }
          : { code: 1, out: "" };
const NEWER = {
  "commands/host.js": 'opt("--headers-file <path>")',
  "client.js": "process.env.OPENRIG_HEADERS_FILE",
};
const OLDER = { "commands/host.js": 'opt("--url <url>")', "client.js": "process.env.OPENRIG_URL" };

test("what this device's rig can do through a door, from its installed package: a host's --headers-file and OPENRIG_HEADERS_FILE", async (t) => {
  const newer = fakeCli(t, { version: "0.8.0", files: NEWER }),
    old = fakeCli(t, { version: "0.7.30", files: OLDER });
  assert.deepEqual(await rigDoorSupport({ run: newer.run }), {
    version: "0.8.0",
    headers: true,
    url: true,
  });
  assert.deepEqual(await rigDoorSupport({ run: old.run }), {
    version: "0.7.30",
    headers: false,
    url: false,
  });
  // Found through npm's global root when rig's own path leads nowhere, as long as it's the version rig reports.
  assert.equal(
    (await rigDoorSupport({ run: answers({ global: newer.global, rigVersion: "0.8.0" }) })).url,
    true,
  );
  // A stale global package beside a newer rig: no answer, never a wrong "update".
  assert.equal(
    await rigDoorSupport({ run: answers({ global: old.global, rigVersion: "0.8.0" }) }),
    null,
  );
  // rig can't say its version: no answer either; nowhere to read: unknown. The door then shows its lines as before.
  assert.equal(await rigDoorSupport({ run: answers({ global: newer.global }) }), null);
  assert.equal(await rigDoorSupport({ run: answers({}) }), null);
});

test("a rig that's a wrapper script (exec node /…/dist/bin-wrapper.js) leads to the package it runs", async (t) => {
  const real = fakeCli(t, { version: "0.8.0", files: NEWER });
  const wrapper = path.join(tmp(t, "door-wrap-"), "rig");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nexec /usr/bin/node ${path.join(real.pkg, "dist", "index.js")} "$@"\n`,
  );
  assert.deepEqual(
    await rigDoorSupport({ run: answers({ rigPath: wrapper, rigVersion: "0.8.0" }) }),
    { version: "0.8.0", headers: true, url: true },
  );
});
