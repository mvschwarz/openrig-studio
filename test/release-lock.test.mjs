import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { withSettingsLock, settingsLockPath } from "../tools/release-artifact.mjs";

const helper = new URL("../tools/release-artifact.mjs", import.meta.url).href;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "studio.json");
  fs.writeFileSync(file, '{ "retained": 12345678901234567890 }\n');
  return { root, file, lock: settingsLockPath(file) };
}
function child(t, script, ...args) {
  const p = spawn(process.execPath, ["--input-type=module", "-e", script, ...args]);
  let log = "";
  p.stdout.on("data", (b) => (log += b));
  p.stderr.on("data", (b) => (log += b));
  const ended = once(p, "exit");
  t.after(async () => {
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    await ended;
  });
  return { p, ended, log: () => log };
}
async function until(file, process) {
  const end = Date.now() + 8000;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < end, "Timed out waiting for " + file + "\n" + process.log());
    assert.equal(process.p.exitCode, null, process.log());
    await delay(10);
  }
}

test("ownership is published complete, an empty orphan is replaced, and a killed writer is recovered", async (t) => {
  const f = fixture(t),
    ready = path.join(f.root, "ready");
  fs.mkdirSync(f.lock);
  await withSettingsLock(f.file, () => {
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.lock, "owner.json"))).pid, process.pid);
  });
  const holder = child(
    t,
    `import fs from 'node:fs';import {withSettingsLock} from ${JSON.stringify(helper)};
await withSettingsLock(process.argv[1],async()=>{fs.writeFileSync(process.argv[2],'');await new Promise(r=>setTimeout(r,60000))});`,
    f.file,
    ready,
  );
  await until(ready, holder);
  const owner = JSON.parse(fs.readFileSync(path.join(f.lock, "owner.json")));
  assert.equal(owner.pid, holder.p.pid);
  assert.equal(fs.statSync(f.lock).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(f.lock, "owner.json")).mode & 0o777, 0o600);
  holder.p.kill("SIGKILL");
  await holder.ended;
  let entered = false;
  await withSettingsLock(f.file, () => {
    entered = true;
  });
  assert.equal(entered, true);
  assert.equal(fs.existsSync(f.lock), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(f.lock + ".reaped-" + owner.token, "owner.json"))),
    owner,
  );
  assert.equal(
    fs.readdirSync(f.root).some((n) => n.includes(".pending-")),
    false,
  );
  assert.equal(fs.readFileSync(f.file, "utf8"), '{ "retained": 12345678901234567890 }\n');
});

test("a failed owner write removes its unpublished staging and leaves the settings usable", async (t) => {
  const f = fixture(t),
    write = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    if (path.basename(file) === "owner.json")
      throw Object.assign(Error("owner write failed"), { code: "EIO" });
    return write(file, ...args);
  };
  try {
    await assert.rejects(
      withSettingsLock(f.file, () => assert.fail("entered")),
      /owner write failed/,
    );
  } finally {
    fs.writeFileSync = write;
  }
  assert.deepEqual(fs.readdirSync(f.root), ["studio.json"]);
  await withSettingsLock(f.file, () => {});
  assert.deepEqual(fs.readdirSync(f.root), ["studio.json"]);
});

test("a paused dead-owner reclaimer cannot displace a replacement live writer", async (t) => {
  const f = fixture(t),
    dead = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  fs.mkdirSync(f.lock);
  fs.writeFileSync(
    path.join(f.lock, "owner.json"),
    JSON.stringify({ pid: dead.pid, token: randomUUID() }),
  );
  const ready = path.join(f.root, "reclaimer-ready"),
    go = path.join(f.root, "go"),
    entered = path.join(f.root, "entered");
  const late = child(
    t,
    `import fs from 'node:fs';import {withSettingsLock,settingsLockPath} from ${JSON.stringify(helper)};
const [file,ready,go,entered]=process.argv.slice(1),rename=fs.renameSync,lock=settingsLockPath(file);let paused=false;
fs.renameSync=(from,to)=>{if(!paused&&from===lock&&to.startsWith(lock+'.reaped-')){paused=true;fs.writeFileSync(ready,'');const end=Date.now()+7000;while(!fs.existsSync(go)){if(Date.now()>end)throw Error('resume timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}}return rename(from,to)};
await withSettingsLock(file,()=>fs.writeFileSync(entered,''),{timeoutMs:5000});`,
    f.file,
    ready,
    go,
    entered,
  );
  await until(ready, late);
  const held = path.join(f.root, "held"),
    release = path.join(f.root, "release");
  const current = child(
    t,
    `import fs from 'node:fs';import {setTimeout as delay} from 'node:timers/promises';import {withSettingsLock} from ${JSON.stringify(helper)};
await withSettingsLock(process.argv[1],async()=>{fs.writeFileSync(process.argv[2],'');while(!fs.existsSync(process.argv[3]))await delay(10)});`,
    f.file,
    held,
    release,
  );
  await until(held, current);
  fs.writeFileSync(go, "");
  await delay(150);
  assert.equal(fs.existsSync(entered), false, late.log());
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.lock, "owner.json"))).pid, current.p.pid);
  fs.writeFileSync(release, "");
  assert.equal((await current.ended)[0], 0, current.log());
  assert.equal((await late.ended)[0], 0, late.log());
  assert.equal(fs.existsSync(entered), true);
  assert.equal(fs.existsSync(f.lock), false);
});
