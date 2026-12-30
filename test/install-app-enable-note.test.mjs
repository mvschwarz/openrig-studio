// install-app turns an installed app on by default (as Core's `rig ui install-app` always does),
// with an explicit opt-out to stage it (--no-enable, or --register-only). A staged app is registered (files in place, linked) but left out
// of studio.json's apps, so Studio never lists it; the output has to say so, or the app looks installed and the person hand-edits studio.json.
// An enable that fails says "registered but not turned on" with the command that finishes it, and never claims "enabled".
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("../tools/install-app.mjs", import.meta.url));
const SKILL = fileURLToPath(new URL("../skills/building-studio-apps/SKILL.md", import.meta.url));

function tree(t, apps = [], studioName = "studio") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-app-enable-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const studio = path.join(root, studioName),
    app = path.join(root, "src/apps/probe"),
    prov = path.join(root, "src/providers/probe-provider");
  fs.mkdirSync(studio, { recursive: true });
  fs.writeFileSync(
    path.join(studio, "studio.json"),
    JSON.stringify({ apps, appsRoot: path.join(studio, "apps") }),
  );
  fs.mkdirSync(path.join(app, "app"), { recursive: true });
  fs.writeFileSync(
    path.join(app, "app.json"),
    JSON.stringify({
      id: "probe",
      name: "Probe",
      surface: { path: "/probe", entry: "app/index.html" },
      vendor: [],
      provider: { package: "probe-provider" },
    }),
  );
  fs.writeFileSync(path.join(app, "app/index.html"), "<p>probe</p>");
  fs.mkdirSync(prov, { recursive: true });
  fs.writeFileSync(
    path.join(prov, "provider.json"),
    JSON.stringify({
      package: "probe-provider",
      run: { entry: "server.mjs" },
      verbs: ["/api/probe"],
    }),
  );
  fs.writeFileSync(path.join(prov, "server.mjs"), "export const own = 1;\n");
  return { studio, app, prov };
}
const run = (x, ...flags) =>
  spawnSync(process.execPath, [TOOL, x.app, "--provider", x.prov, ...flags], {
    env: { ...process.env, OPENRIG_STUDIO_DIR: x.studio },
    encoding: "utf8",
    timeout: 60000,
  });

test("installed with no flag: turned on (in studio.json's apps), with no not-enabled line", (t) => {
  const x = tree(t);
  const r = run(x);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /enabled\s+-> studio\.json/);
  assert.ok(!r.stdout.includes("Not enabled:"), r.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(x.studio, "studio.json"), "utf8")).apps, [
    "probe",
  ]);
});

test("--enable is still accepted and means the default", (t) => {
  const r = run(tree(t), "--enable");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /enabled\s+-> studio\.json/);
});

test("staged with --no-enable or --register-only: registered, not in studio.json's apps, and one plain line says how to turn it on", (t) => {
  for (const flag of ["--no-enable", "--register-only"]) {
    const x = tree(t);
    const r = run(x, flag);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!/enabled\s+-> studio\.json/.test(r.stdout), r.stdout);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(x.studio, "studio.json"), "utf8")).apps,
      [],
    );
    assert.ok(
      r.stdout.includes(
        `Not enabled: probe isn't in studio.json's apps, so Studio won't list it. To turn it on, run the same command again without ${flag}:`,
      ),
      r.stdout,
    );
    // The finishing command: the same install, without the opt-out, with --force (the app is already there).
    const line = r.stdout.split("\n").find((l) => l.startsWith("  OPENRIG_STUDIO_DIR="));
    assert.ok(
      line && !line.includes(flag) && line.endsWith(" --force") && line.includes(x.app),
      r.stdout,
    );
    // A staged app isn't loaded by a running studio: no activation lines.
    assert.doesNotMatch(r.stdout, /activates it/);
    // The printed command is the recovery: run as printed, it turns the app on (a re-run without --force would stop at the
    // already-installed guard).
    const again = spawnSync("/bin/sh", ["-c", line.trim()], { encoding: "utf8", timeout: 60000 });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /enabled\s+-> studio\.json/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(x.studio, "studio.json"), "utf8")).apps, [
      "probe",
    ]);
  }
});

test("the printed command is needed as printed: a re-run without --force stops at the already-installed guard", (t) => {
  const x = tree(t);
  assert.equal(run(x, "--no-enable").status, 0);
  const r = run(x);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
});

test("--no-enable with --enable: the opt-out wins, so the app is staged, not refused", (t) => {
  const x = tree(t);
  const r = run(x, "--enable", "--no-enable");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(x.studio, "studio.json"), "utf8")).apps,
    [],
  );
  assert.match(r.stdout, /Not enabled: probe isn't in studio\.json's apps/);
});

test("the printed command works as printed for a Studio folder with a space in its path", (t) => {
  const x = tree(t, [], "my studio");
  assert.equal(run(x, "--no-enable").status, 0);
  const r = run(x, "--no-enable", "--force");
  const line = r.stdout.split("\n").find((l) => l.startsWith("  OPENRIG_STUDIO_DIR="));
  assert.ok(line, r.stdout);
  // The assignment's value is quoted on its own, so the shell still reads it as an assignment, not a command name.
  const again = spawnSync("/bin/sh", ["-c", line.trim()], { encoding: "utf8", timeout: 60000 });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /enabled\s+-> studio\.json/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(x.studio, "studio.json"), "utf8")).apps, [
    "probe",
  ]);
});

test("an enable that fails: registered but not turned on, with the command that finishes it; never 'enabled'", (t) => {
  // studio.json's apps isn't a list, so the settings helper refuses to change it ("apps is not a list; no field was changed").
  const x = tree(t, "probe-was-here");
  const r = run(x);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(!/enabled\s+-> studio\.json/.test(r.stdout), r.stdout);
  assert.match(r.stderr, /apps is not a list; no field was changed\./);
  assert.match(
    r.stderr,
    /The app was installed but could not be enabled: probe's files are in place, and studio\.json's apps couldn't be saved\./,
  );
  // Core's `rig ui install-app` reads these words as a partial add (files in place), never a refusal: keep them.
  assert.match(r.stderr, /was installed but could not be enabled/);
  assert.match(
    r.stderr,
    // A quoted word is one word too (a temporary folder with a space).
    /Resolve the settings error above, then finish with:\n  OPENRIG_STUDIO_DIR=(?:'[^']*'|\S+) node (?:'[^']*'|\S+)install-app\.mjs (?:'[^']*'|\S+) --provider (?:'[^']*'|\S+) --force$/m,
  );
  assert.ok(
    fs.existsSync(path.join(x.studio, "apps", "apps", "probe", "app.json")),
    "the files are in place (appsRoot/apps/probe)",
  );
});

test("an app already in studio.json's apps, updated with --force alone: no not-enabled line", (t) => {
  const x = tree(t, ["probe"]);
  assert.equal(run(x).status, 0);
  fs.writeFileSync(path.join(x.app, "app/index.html"), "<p>probe 2</p>");
  const r = run(x, "--force");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!r.stdout.includes("Not enabled:"), r.stdout);
});

test("--help and -h print the usage, with the default and --no-enable explained, and exit 0", () => {
  for (const flag of ["--help", "-h"]) {
    const r = spawnSync(process.execPath, [TOOL, flag], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, `${flag}: ${r.stderr}`);
    assert.match(
      r.stdout,
      /^usage: OPENRIG_STUDIO_DIR=<studio> node install-app\.mjs <source-dir>/,
      flag,
    );
    assert.match(
      r.stdout,
      /The app is turned on: added to studio\.json's apps, so Studio lists it\./,
      flag,
    );
    assert.match(r.stdout, /--no-enable\s+register it without turning it on/, flag);
    assert.match(r.stdout, /--register-only says the same/, flag);
  }
});

test("the skill's install and re-run lines need no --enable", () => {
  const skill = fs.readFileSync(SKILL, "utf8");
  assert.match(
    skill,
    /install-app\.mjs <app-dir> \[--provider <provider-dir>\] --force +# a later change to the same app/,
  );
  assert.doesNotMatch(skill, /install-app\.mjs[^\n]*--enable/);
});
