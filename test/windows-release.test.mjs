// Release and runtime file operations on Windows.
import { releaseArchive } from "./helpers/release-archive.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { sha256 } from "../lib/releases/manifest.mjs";
import {
  activateRelease,
  applyRelease,
  inspectWorkspace,
  planRelease,
  recordExtensions,
  rollbackWorkspace,
} from "../lib/releases/workspace.mjs";
import { replaceLink } from "../lib/replace-link.mjs";
import { composeRail, writeOverlayManifest } from "../tools/compose-rail.mjs";
import { liveComposition, refreshExtensions } from "../tools/runtime-extensions.mjs";
import { mergeAppsRoot } from "../tools/release-artifact.mjs";

function fixture(t) {
  // Resolved as the release code resolves a workspace, so path checks in a test match through a linked temp folder.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-windows-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, workspace: path.join(root, "workspace") };
}
// A release whose files sit in nested folders, with the modes a POSIX tar carries.
function release(root, n) {
  const dir = path.join(root, "r" + n);
  fs.mkdirSync(dir);
  const payloads = {
    studioSdk: {
      "package.json": ['{"name":"@openrig/studio"}', 0o644],
      "lib/releases/version.txt": ["sdk-" + n, 0o644],
      "tools/run.mjs": ["// tool " + n, 0o755],
    },
    studioApps: {
      "apps/sample/app.json": ['{"id":"sample"}', 0o644],
      "apps/sample/view.js": ["app-" + n, 0o600],
    },
  };
  const components = {};
  for (const [id, files] of Object.entries(payloads)) {
    const archive = path.join(dir, id + ".tgz");
    fs.writeFileSync(archive, releaseArchive(files));
    const bytes = fs.readFileSync(archive),
      manifest = Object.entries(files)
        .map(([p, [body]]) => sha256(Buffer.from(body)) + "  " + p + "\n")
        .join("");
    fs.writeFileSync(path.join(dir, id + ".sha256"), manifest);
    components[id] = {
      name: id === "studioSdk" ? "@openrig/studio" : "@openrig/studio-apps",
      version: "0.9." + n,
      artifact: { file: path.basename(archive), sha256: sha256(bytes), bytes: bytes.length },
      vendorBaseline: { file: id + ".sha256", sha256: sha256(Buffer.from(manifest)) },
      source: { repo: "fixture", rev: String(n + 1).repeat(40) },
    };
  }
  const file = path.join(dir, "release.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema: "openrig.release/v0",
      release: "1.0." + n,
      compatibility: { upgradeFrom: n ? ["1.0." + (n - 1)] : [], adoptUnversioned: false },
      components,
      customerOwned: ["studio.json", "extensions"],
      migrations: [],
    }),
  );
  return file;
}

test("a fresh workspace gets its first release where a folder can't be fsynced (Windows: EPERM)", (t) => {
  const f = fixture(t);
  const result = applyRelease({ workspace: f.workspace, release: release(f.root, 0) });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(inspectWorkspace(f.workspace).release, "1.0.0");
  assert.ok(fs.existsSync(path.join(f.workspace, ".studio-release", "extensions.json")));
});

test("studio.json's settings helper moves appsRoot and enables an app (Windows: EPERM fsyncing the folder after the change)", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.workspace);
  const file = path.join(f.workspace, "studio.json");
  fs.writeFileSync(file, JSON.stringify({ appsRoot: "old", apps: ["files"] }), { mode: 0o600 });
  await mergeAppsRoot(file, { expected: "old", value: "new" });
  await mergeAppsRoot(file, { expected: "new", app: "content" }, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    appsRoot: "new",
    apps: ["files", "content"],
  });
});

// What a release switch leaves in .studio-release besides its own state: nothing named after a pointer.
const strays = (dir) =>
  fs.readdirSync(dir).filter((name) => name !== "current" && /current/.test(name));

test("an upgrade moves current to the new code and a rollback moves it back (Windows: EPERM renaming over a link)", (t) => {
  const f = fixture(t),
    state = path.join(f.workspace, ".studio-release");
  // As the daemon runs it: --keep-local.
  applyRelease({ workspace: f.workspace, release: release(f.root, 0), keepLocal: true });
  const first = inspectWorkspace(f.workspace).generation;
  const up = applyRelease({ workspace: f.workspace, release: release(f.root, 1), keepLocal: true });
  assert.equal(up.outcome, "done", JSON.stringify(up));
  const second = inspectWorkspace(f.workspace);
  assert.equal(second.release, "1.0.1");
  assert.notEqual(second.generation, first);
  assert.deepEqual(strays(state), []);
  const back = rollbackWorkspace(f.workspace);
  assert.equal(back.outcome, "done", JSON.stringify(back));
  assert.equal(inspectWorkspace(f.workspace).generation, first);
  assert.deepEqual(strays(state), []);
  // Replacing the link never touched the folder it pointed to.
  assert.ok(fs.existsSync(path.join(second.generation, "installed.json")));
});

test(
  "rollback keeps the checkpoint when publication and restore both fail",
  { skip: process.platform !== "win32" },
  (t) => {
    const { root, workspace } = fixture(t);
    const dir = path.join(workspace, ".studio-release");
    const current = path.join(dir, "current");
    const checkpoint = path.join(dir, "pending.json");
    applyRelease({ workspace, release: release(root, 0), keepLocal: true });
    const previous = fs.realpathSync(current);
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (to === current) throw Error(from.startsWith(current + ".old-") ? "restore" : "publish");
      return rename(from, to);
    });
    const upgrade = { workspace, release: release(root, 1), keepLocal: true };
    assert.throws(() => applyRelease(upgrade), /restore/);
    assert.equal(fs.existsSync(current), false);
    assert.throws(() => inspectWorkspace(workspace), /current/i);
    assert.throws(() => planRelease(upgrade), /current/i);
    const pending = fs.readFileSync(checkpoint);
    assert.equal(JSON.parse(pending).previous, previous);
    assert.throws(() => rollbackWorkspace(workspace), /current/i);
    assert.deepEqual(fs.readFileSync(checkpoint), pending);
    const aside = fs.readdirSync(dir).find((name) => name.startsWith("current.old-"));
    assert.deepEqual(strays(dir), [aside]);
    rename(path.join(dir, aside), current);
    assert.equal(rollbackWorkspace(workspace).canceledStagingOnly, true);
    assert.equal(fs.realpathSync(current), previous);
  },
);

test("a first install stopped before current was published completes on retry", (t) => {
  const { workspace, root } = fixture(t);
  const dir = path.join(workspace, ".studio-release");
  const rename = fs.renameSync;
  const publish = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(dir, "current")) throw Error("publish");
    return rename(from, to);
  });
  assert.throws(() => applyRelease({ workspace, release: release(root, 0) }), /publish/);
  assert.equal(fs.lstatSync(path.join(dir, "installed.json")).isSymbolicLink(), true);
  publish.mock.restore();
  assert.equal(inspectWorkspace(workspace).outcome, "unversioned");
  assert.equal(activateRelease({ workspace }).outcome, "done");
  assert.equal(inspectWorkspace(workspace).release, "1.0.0");
  // Windows also removed the failed publish's temporary link. A single rename elsewhere leaves it, as on main.
  if (process.platform === "win32") assert.deepEqual(strays(dir), []);
});

// The boot's own steps: compose the rail into .runtime, then publish it through .runtime/composition.
function boot(studio, n) {
  fs.mkdirSync(path.join(studio, "apps"), { recursive: true });
  const runtimeDir = path.join(studio, ".runtime");
  const rail = composeRail({
    appsRoot: path.join(studio, "apps"),
    enabled: [],
    runtimeDir,
    studioRoot: studio,
  });
  fs.writeFileSync(path.join(rail.surfacesOut, "boot.txt"), String(n));
  return liveComposition(studio, rail, null, path.join(studio, "apps"));
}

test("a second boot publishes its composition over the first one's (Windows: EPERM renaming over a link)", (t) => {
  const f = fixture(t),
    runtime = path.join(f.workspace, ".runtime");
  fs.mkdirSync(runtime, { recursive: true });
  boot(f.workspace, 1);
  const first = fs.realpathSync(path.join(runtime, "composition"));
  boot(f.workspace, 2);
  assert.notEqual(fs.realpathSync(path.join(runtime, "composition")), first);
  assert.equal(fs.readFileSync(path.join(runtime, "surfaces", "boot.txt"), "utf8"), "2");
  assert.deepEqual(
    fs.readdirSync(runtime).filter((name) => /^composition./.test(name)),
    [],
    "no link left beside composition",
  );
});

test("refreshExtensions publishes a new app over the boot composition", async (t) => {
  const { workspace: studio } = fixture(t);
  const rail = boot(studio, 1);
  const refresh = refreshExtensions({
    studio,
    rail,
    ports: new Map(),
    serves: new Map(),
    verbs: new Map(),
    writeManifest: writeOverlayManifest,
  });
  t.after(() => refresh.close());
  const app = path.join(studio, "apps/apps/notes");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(studio, "studio.json"), '{"apps":["notes"]}');
  fs.writeFileSync(
    path.join(app, "app.json"),
    JSON.stringify({
      manifest_version: 1,
      id: "notes",
      name: "NOTES",
      surface: { path: "/surfaces/notes.html", entry: "index.html", glyph: "N" },
    }),
  );
  fs.writeFileSync(path.join(app, "index.html"), "new notes");
  const { marker } = recordExtensions(studio, { kind: "registered" });
  await refresh.tick();
  const status = JSON.parse(fs.readFileSync(path.join(studio, ".runtime/extensions-status.json")));
  assert.equal(status.marker, marker);
  assert.equal(status.state, "active", status.error);
  assert.equal(fs.readFileSync(path.join(rail.surfacesOut, "notes.html"), "utf8"), "new notes");
  assert.equal(rail.rows[0].id, "notes");
  assert.equal(rail.rows[0].name, "NOTES");
  assert.equal(rail.rows[0].path, "/surfaces/notes.html");
});

test("a link replacement that fails keeps the old link, and a missing old link is simply created", (t) => {
  const f = fixture(t),
    a = path.join(f.root, "a"),
    b = path.join(f.root, "b"),
    link = path.join(f.root, "current");
  for (const [dir, name] of [
    [a, "a.txt"],
    [b, "b.txt"],
  ]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, name), name);
  }
  replaceLink(linkTo(b, link + ".first"), link);
  assert.equal(fs.realpathSync(link), fs.realpathSync(b));
  assert.throws(() => replaceLink(link + ".missing", link), { code: "ENOENT" });
  assert.equal(fs.realpathSync(link), fs.realpathSync(b), "the old link is back");
  replaceLink(linkTo(a, link + ".next"), link);
  assert.equal(fs.readFileSync(path.join(link, "a.txt"), "utf8"), "a.txt");
  assert.equal(fs.readFileSync(path.join(b, "b.txt"), "utf8"), "b.txt", "the old link's folder");
  assert.deepEqual(fs.readdirSync(f.root).sort(), ["a", "b", "current"]);
});

test("a failed cleanup keeps the new link live", { skip: process.platform !== "win32" }, (t) => {
  const f = fixture(t),
    a = path.join(f.root, "a"),
    b = path.join(f.root, "b"),
    link = path.join(f.root, "current");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(b, "b.txt"), "b.txt");
  replaceLink(linkTo(a, link + ".first"), link);
  t.mock.method(fs, "unlinkSync", () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked, unlink"), { code: "EBUSY" });
  });
  replaceLink(linkTo(b, link + ".next"), link);
  assert.equal(fs.readFileSync(path.join(link, "b.txt"), "utf8"), "b.txt");
});
function linkTo(target, at) {
  fs.symlinkSync(target, at, "dir");
  return at;
}

test("a release just installed has no local vendor changes (Windows: each nested file read as changed)", (t) => {
  const f = fixture(t);
  applyRelease({ workspace: f.workspace, release: release(f.root, 0) });
  const state = inspectWorkspace(f.workspace);
  assert.equal(state.release, "1.0.0");
  assert.deepEqual(state.drift, []);
});

test("an upgrade with --keep-local installs the new release's files (Windows: the old ones were copied back over them)", (t) => {
  const f = fixture(t);
  applyRelease({ workspace: f.workspace, release: release(f.root, 0), keepLocal: true });
  const up = applyRelease({ workspace: f.workspace, release: release(f.root, 1), keepLocal: true });
  assert.equal(up.outcome, "done", JSON.stringify(up));
  const generation = inspectWorkspace(f.workspace).generation;
  const read = (p) => fs.readFileSync(path.join(generation, p), "utf8");
  assert.equal(read("studioSdk/lib/releases/version.txt"), "sdk-1");
  assert.equal(read("studioApps/apps/sample/view.js"), "app-1");
  assert.deepEqual(inspectWorkspace(f.workspace).drift, []);
});

test("a local edit and a file made read-only are reported under the release's own paths", (t) => {
  const f = fixture(t);
  applyRelease({ workspace: f.workspace, release: release(f.root, 0) });
  const generation = inspectWorkspace(f.workspace).generation,
    edited = path.join(generation, "studioSdk/lib/releases/version.txt"),
    locked = path.join(generation, "studioApps/apps/sample/view.js");
  fs.writeFileSync(edited, "edited");
  fs.chmodSync(locked, 0o444);
  assert.deepEqual(
    inspectWorkspace(f.workspace).drift.map((d) => [d.component, d.path, d.kind]),
    [
      ["studioSdk", "lib/releases/version.txt", "modified"],
      ["studioApps", "apps/sample/view.js", "mode-only"],
    ],
  );
});
