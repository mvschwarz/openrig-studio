import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import {
  artifact,
  mergeAppsRoot,
  withSettingsLock,
  settingsLockPath,
} from "../tools/release-artifact.mjs";
import { releaseArchive, tarBytes, paxRecord } from "./helpers/release-archive.mjs";

const hash = (body) => createHash("sha256").update(body).digest("hex");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-artifact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    archive: path.join(root, "release.tgz"),
    destination: path.join(root, "unpacked"),
  };
}

test("verify-only CLI accepts a symlinked SDK path and writes no destination", (t) => {
  const f = fixture(t),
    link = path.join(f.root, "verify.mjs");
  fs.writeFileSync(f.archive, releaseArchive({ "entry.txt": "text" }));
  fs.symlinkSync(new URL("../tools/release-artifact.mjs", import.meta.url), link);
  const r = spawnSync(process.execPath, [link, f.archive], {
    input: JSON.stringify({ baseline: { "entry.txt": hash("text") } }),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).files["entry.txt"], hash("text"));
  assert.equal(fs.existsSync(f.destination), false);
});

test("regular files are verified before extraction and retain their modes", async (t) => {
  const f = fixture(t),
    files = { "app/index.html": ["view", 0o644], "bin/start": ["script", 0o751] };
  fs.writeFileSync(f.archive, releaseArchive(files));
  const baseline = Object.fromEntries(Object.entries(files).map(([p, [b]]) => [p, hash(b)]));
  const before = await artifact(f.archive, baseline);
  assert.equal(fs.existsSync(f.destination), false);
  const result = await artifact(f.archive, baseline, f.destination);
  assert.deepEqual(result, before);
  for (const [file, [body, mode]] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(f.destination, file), "utf8"), body);
    assert.equal(fs.statSync(path.join(f.destination, file)).mode & 0o777, mode);
  }
  await assert.rejects(artifact(f.archive, baseline, f.destination), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(f.destination, "app/index.html"), "utf8"), "view");
});

test("PAX UTF-8 and GNU long names use their effective paths", async (t) => {
  const f = fixture(t),
    name = "folder/" + "long-name-".repeat(15) + "é.txt";
  for (const type of ["x", "L"]) {
    fs.writeFileSync(
      f.archive,
      gzipSync(
        tarBytes([
          {
            name: "metadata",
            type,
            body: type === "x" ? paxRecord("path", name) : Buffer.from(name + "\0"),
          },
          { name: "short", body: "text" },
        ]),
      ),
    );
    const result = await artifact(f.archive, { [name]: hash("text") });
    assert.equal(result.files[name], hash("text"));
  }
});

test("a standard tar producer agrees with the fixture and Node reader", async (t) => {
  const f = fixture(t),
    source = path.join(f.root, "source"),
    name = "entry.txt";
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, name), "independent producer");
  const made = spawnSync("tar", ["-czf", f.archive, "-C", source, name], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  assert.equal(
    (await artifact(f.archive, { [name]: hash("independent producer") })).files[name],
    hash("independent producer"),
  );
});

test("invalid entries, incomplete inventories and damaged bytes cause no destination write", async (t) => {
  const f = fixture(t),
    baseline = { "entry.txt": hash("expected") };
  const cases = [
    [{ name: "entry.txt", body: "changed" }],
    [{ name: "extra.txt", body: "expected" }],
    [],
    [{ name: "../entry.txt", body: "expected" }],
    [{ name: "/entry.txt", body: "expected" }],
    [{ name: "entry.txt", type: "2", link: "another" }],
    [{ name: "entry.txt", type: "1", link: "another" }],
    [
      { name: "entry.txt", body: "expected" },
      { name: "entry.txt", body: "expected" },
    ],
  ];
  for (const entries of cases) {
    fs.writeFileSync(f.archive, gzipSync(tarBytes(entries)));
    await assert.rejects(artifact(f.archive, baseline, f.destination));
    assert.equal(fs.existsSync(f.destination), false);
  }
  const damaged = tarBytes([{ name: "entry.txt", body: "expected" }]);
  damaged[0] ^= 1;
  fs.writeFileSync(f.archive, gzipSync(damaged));
  await assert.rejects(artifact(f.archive, baseline, f.destination), /checksum/);
  const truncated = gzipSync(tarBytes([{ name: "entry.txt", body: "expected" }]));
  fs.writeFileSync(f.archive, truncated.subarray(0, truncated.length - 5));
  await assert.rejects(artifact(f.archive, baseline, f.destination));
  assert.equal(fs.existsSync(f.destination), false);
});

test("file and parent conflicts are refused before extraction", async (t) => {
  const f = fixture(t),
    files = { parent: "one", "parent/child": "two" };
  fs.writeFileSync(f.archive, releaseArchive(files));
  await assert.rejects(
    artifact(f.archive, { parent: hash("one"), "parent/child": hash("two") }, f.destination),
    /parent directory/,
  );
  assert.equal(fs.existsSync(f.destination), false);
});

test("an empty gzip stream and metadata without a following entry are not release archives", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.archive, gzipSync(Buffer.alloc(0)));
  await assert.rejects(artifact(f.archive, {}, f.destination), /Empty release archive/);
  fs.writeFileSync(
    f.archive,
    gzipSync(tarBytes([{ name: "metadata", type: "x", body: paxRecord("path", "entry") }])),
  );
  await assert.rejects(artifact(f.archive, {}, f.destination), /no following entry/);
  assert.equal(fs.existsSync(f.destination), false);
});

test("config edits preserve unrelated fields and modes, and refuse a changed root or invalid app list", async (t) => {
  const f = fixture(t),
    file = path.join(f.root, "studio.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ appsRoot: "old", apps: ["one"], custom: { kept: true } }),
    { mode: 0o640 },
  );
  await mergeAppsRoot(file, { expected: "old", value: "new" });
  await mergeAppsRoot(file, { expected: "new", app: "two" }, true);
  await mergeAppsRoot(file, { expected: "new", app: "two" }, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    appsRoot: "new",
    apps: ["one", "two"],
    custom: { kept: true },
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  const before = fs.readFileSync(file);
  for (const enable of [false, true]) {
    await assert.rejects(mergeAppsRoot(file, { expected: "new" }, enable), /needs expected/);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  await assert.rejects(
    mergeAppsRoot(file, { expected: "old", value: "different" }),
    /changed after planning/,
  );
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, JSON.stringify({ apps: null }));
  await assert.rejects(mergeAppsRoot(file, { expected: null, app: "two" }, true), /not a list/);
  assert.equal(JSON.parse(fs.readFileSync(file)).apps, null);
  assert.equal(fs.existsSync(settingsLockPath(file)), false);
});

test("the shared settings lock retains a busy owner's lock and cleans up the successful writer", async (t) => {
  const f = fixture(t),
    file = path.join(f.root, "studio.json");
  await withSettingsLock(file, async () => {
    const owner = fs.readFileSync(path.join(settingsLockPath(file), "owner.json"));
    await assert.rejects(
      withSettingsLock(file, () => assert.fail("busy callback ran"), { timeoutMs: 25 }),
      /busy; no field was changed/,
    );
    assert.deepEqual(fs.readFileSync(path.join(settingsLockPath(file), "owner.json")), owner);
  });
  assert.equal(fs.existsSync(settingsLockPath(file)), false);
  await withSettingsLock(file, () => {});
  assert.equal(fs.existsSync(settingsLockPath(file)), false);
});

test("settings edits retain unrelated numeric literals and nested or escaped keys exactly", async (t) => {
  const f = fixture(t),
    file = path.join(f.root, "studio.json");
  const raw =
    '{\n  "appsRoot": "ignored", "apps\\u0052oot": "old",\n  "apps": ["one"],\n  "custom": 9007199254740993, "large": 1e400,\n  "nested": {"appsRoot": "nested", "quoted": "value \\"appsRoot\\""}\n}\n';
  fs.writeFileSync(file, raw);
  await mergeAppsRoot(file, { expected: "old", value: "new" });
  const changed = fs.readFileSync(file, "utf8");
  assert.equal(changed, raw.replace('"old"', '"new"'));
  await mergeAppsRoot(file, { expected: "new", app: "two" }, true);
  assert.equal(fs.readFileSync(file, "utf8"), changed.replace('["one"]', '["one","two"]'));
  for (const empty of ["{ }\n", '{"custom":[{"text":"a,b} \\""}],"n":9007199254740993}\n']) {
    fs.writeFileSync(file, empty);
    await mergeAppsRoot(file, { expected: null, value: "root" });
    await mergeAppsRoot(file, { expected: "root", app: "first" }, true);
    const result = fs.readFileSync(file, "utf8");
    assert.equal(JSON.parse(result).appsRoot, "root");
    assert.deepEqual(JSON.parse(result).apps, ["first"]);
    if (empty.includes("9007199254740993")) assert.ok(result.includes('"n":9007199254740993'));
  }
});

test("appsRoot waits for the shared writer and merges its latest unrelated fields", async (t) => {
  const f = fixture(t),
    file = path.join(f.root, "studio.json");
  for (const changedRoot of [false, true]) {
    fs.writeFileSync(file, JSON.stringify({ appsRoot: "old", apps: [], custom: "before" }));
    let writing;
    await withSettingsLock(file, async () => {
      writing = mergeAppsRoot(file, { expected: "old", value: "new" });
      assert.equal(JSON.parse(fs.readFileSync(file)).appsRoot, "old");
      fs.writeFileSync(
        file,
        JSON.stringify({
          appsRoot: changedRoot ? "different" : "old",
          apps: ["another"],
          custom: "concurrent edit",
        }),
      );
    });
    if (changedRoot) await assert.rejects(writing, /changed after planning/);
    else await writing;
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
      appsRoot: changedRoot ? "different" : "new",
      apps: ["another"],
      custom: "concurrent edit",
    });
  }
});

test("the legacy Python entry delegates to the same Node implementation and lock", async (t) => {
  const python = spawnSync("python3", ["--version"]);
  if (python.error?.code === "ENOENT") return t.skip("legacy Python entry only");
  const f = fixture(t),
    file = path.join(f.root, "studio.json");
  fs.writeFileSync(file, JSON.stringify({ appsRoot: "old" }));
  const legacy = new URL("../tools/release-artifact.py", import.meta.url);
  await withSettingsLock(file, () => {
    const busy = spawnSync("python3", [legacy.pathname, "--apps-root", file], {
      input: JSON.stringify({ expected: "old", value: "new" }),
      encoding: "utf8",
      env: { ...process.env, STUDIO_RELEASE_NODE: process.execPath },
    });
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /busy; no field was changed/);
    assert.equal(JSON.parse(fs.readFileSync(file)).appsRoot, "old");
  });
  const result = spawnSync("python3", [legacy.pathname, "--apps-root", file], {
    input: JSON.stringify({ expected: "old", value: "new" }),
    encoding: "utf8",
    env: { ...process.env, STUDIO_RELEASE_NODE: process.execPath },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).field, "appsRoot");
  assert.equal(JSON.parse(fs.readFileSync(file)).appsRoot, "new");
});
