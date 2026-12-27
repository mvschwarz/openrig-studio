// install-app says when an app it installed isn't enabled, and --help explains --enable. An install without --enable registers the app
// (files in place, linked) but leaves it out of studio.json's apps, so Studio never lists it; the output has to say so, or the app looks
// installed and the person hand-edits studio.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const TOOL = new URL("../tools/install-app.mjs", import.meta.url).pathname;
const SKILL = new URL("../skills/building-studio-apps/SKILL.md", import.meta.url).pathname;
const NOTE =
  "Not enabled: probe isn't in studio.json's apps, so Studio won't list it. Run the same command again with --enable.";

function tree(t, apps = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-app-enable-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const studio = path.join(root, "studio"),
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

test("installed without --enable and not in studio.json's apps: one plain line says it isn't enabled and how to enable it", (t) => {
  const r = run(tree(t));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(NOTE), r.stdout);
});

test("installed with --enable: enabled, and no not-enabled line", (t) => {
  const r = run(tree(t), "--enable");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /enabled\s+-> studio\.json/);
  assert.ok(!r.stdout.includes("Not enabled:"), r.stdout);
});

test("an app already in studio.json's apps, updated with --force alone: no not-enabled line", (t) => {
  const x = tree(t, ["probe"]);
  assert.equal(run(x).status, 0);
  fs.writeFileSync(path.join(x.app, "app/index.html"), "<p>probe 2</p>");
  const r = run(x, "--force");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!r.stdout.includes("Not enabled:"), r.stdout);
});

test("--help and -h print the usage, with --enable explained, and exit 0", () => {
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
      /--enable\s+also add the app to studio\.json's apps, so Studio lists it/,
      flag,
    );
  }
});

test("the skill's re-run line keeps the app enabled: --force --enable", () => {
  assert.match(
    fs.readFileSync(SKILL, "utf8"),
    /install-app\.mjs <app-dir> --force --enable +# a later change to the same app/,
  );
});
