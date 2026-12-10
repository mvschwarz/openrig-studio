// An app installed from inside a release's SDK tools folder, with no Studio given, wrote .studio-release/extensions.json into the release;
// every later update and rollback of that machine failed its release check. A tool now writes only into a Studio's own folder: the one
// given, or the nearest one above, and never a release or this SDK. With none, it says so and writes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { studioRoot, insideRelease, SDK_DIR } from "../tools/studio-root.mjs";

function layout(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-root-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const studio = path.join(root, "studio"),
    tools = path.join(studio, ".studio-release", "releases", "g1", "studioSdk", "tools");
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(
    path.join(studio, "studio.json"),
    JSON.stringify({ apps: [], appsRoot: path.join(studio, "apps") }),
  );
  fs.writeFileSync(path.join(studio, ".studio-release", "installed.json"), "{}");
  return { root, studio, tools };
}

test("from inside a release's tools folder with nothing given: the Studio above it, never the release", (t) => {
  const { studio, tools } = layout(t);
  assert.equal(insideRelease(tools), true);
  assert.deepEqual(studioRoot({ env: {}, cwd: tools }), { dir: studio });
});

test("OPENRIG_STUDIO_DIR inside a release, or inside this SDK, is refused, naming what it would have written", (t) => {
  const { tools } = layout(t);
  const inRelease = studioRoot({ env: { OPENRIG_STUDIO_DIR: tools }, cwd: "/" });
  assert.match(
    String(inRelease.why),
    /inside a release, not a Studio's own folder\. An install there would write \.studio-release\/extensions\.json/,
  );
  const inSdk = studioRoot({ env: { OPENRIG_STUDIO_DIR: path.join(SDK_DIR, "tools") }, cwd: "/" });
  assert.match(String(inSdk.why), /inside the SDK, not a Studio's own folder/);
});

test("no Studio anywhere above, nothing given: refused, never the current folder", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-root-none-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.match(
    String(studioRoot({ env: {}, cwd: root }).why),
    /Can't tell which Studio to install into from this folder\. Set OPENRIG_STUDIO_DIR/,
  );
  assert.deepEqual(
    studioRoot({ env: { OPENRIG_STUDIO_DIR: root }, cwd: "/" }),
    { dir: root },
    "a folder given on purpose is taken, as before",
  );
});

test("the installer itself, run from inside a release's tools folder with nothing given, writes nothing into the release", (t) => {
  const { studio, tools } = layout(t);
  // A minimal app (a surface and nothing else), installed the way the lead did: from the release's tools folder, no Studio given.
  const app = path.join(path.dirname(studio), "src", "probe");
  fs.mkdirSync(path.join(app, "app"), { recursive: true });
  fs.writeFileSync(
    path.join(app, "app.json"),
    JSON.stringify({
      id: "probe",
      name: "Probe",
      surface: { path: "/probe", entry: "app/index.html" },
      vendor: [],
    }),
  );
  fs.writeFileSync(path.join(app, "app/index.html"), "<p>probe</p>");
  const r = spawnSync(process.execPath, [path.join(SDK_DIR, "tools", "install-app.mjs"), app], {
    cwd: tools,
    env: { ...process.env, OPENRIG_STUDIO_DIR: "" },
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(
    fs.existsSync(path.join(tools, ".studio-release")),
    false,
    "no record in the release",
  );
  assert.equal(fs.existsSync(path.join(tools, "apps")), false);
  assert.equal(fs.existsSync(path.join(tools, "studio.json")), false);
  assert.ok(fs.existsSync(path.join(studio, "studio.json")));
  assert.notEqual(r.status, null, r.stdout + r.stderr);
});

test("the SDK's own example Studio (examples/studio-quickstart, as the README runs it) is taken; the SDK's tools/ is not", () => {
  const quick = path.join(SDK_DIR, "examples", "studio-quickstart");
  assert.ok(
    fs.existsSync(path.join(quick, "studio.json")),
    "the documented example is in the checkout",
  );
  assert.deepEqual(studioRoot({ env: { OPENRIG_STUDIO_DIR: quick }, cwd: "/" }), { dir: quick });
  assert.match(
    String(studioRoot({ env: { OPENRIG_STUDIO_DIR: path.join(SDK_DIR, "tools") }, cwd: "/" }).why),
    /inside the SDK/,
  );
});
