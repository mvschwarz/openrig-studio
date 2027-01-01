#!/usr/bin/env node
// openrig studio — reference runtime, contract v1.0.
//
// A zero-dependency HTTP server that is the SDK's contract boundary:
//   - serves the shell (shell.html) and the surfaces it hosts
//   - reads + validates the surface manifest (surfaces.json), WARN-FIRST
//   - GET /api/contract        — version, capabilities, manifest validation report
//   - GET /api/factory/state   — the observe envelope (fixture-backed)
//   - GET /api/events          — SSE change-signal stream (signal-only contract)
//   - GET /api/files/*         — read-only, root-pinned file verbs
//
// Fixture-backed by design: this runtime runs anywhere with no external
// process. Data comes from --fixtures <dir> (default ./fixtures beside the
// repo root). Live backings arrive behind the same contract in later
// versions; the API shapes here are the contract, the fixtures are the demo.
//
// Usage: node app/serve-studio.mjs [--port 8890] [--fixtures <dir>]

import http from "node:http";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openVocabMap, lookup, routeRequest } from "./verbs.mjs";
import { makeResFacade } from "./response-facade.mjs";
import { makeCtx } from "./handler-context.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const PORT = Number(arg("--port", 8890));
let FIXTURES = path.resolve(arg("--fixtures", path.join(ROOT, "fixtures")));
const MODE = arg("--mode", "demo");
// Set by the front server only when a provider generates this state (its {{state}} folder, under the studio's .runtime): then the
// runtime keeps <fixtures>/.watched fresh while anyone is looking, for that provider. Never in demo or a standalone run, whose fixtures
// can sit inside an installed release.
let MARK_WATCHED = process.argv.includes("--mark-watched");
let FILES_ROOT = path.join(FIXTURES, "files-root");
const MANIFEST_PATH = path.join(HERE, "surfaces.json");

// ---- the consumer-surface seam ---------------------------------------------
// A consumer of this SDK (a studio built ON it) needs to register ITS OWN
// surfaces. Before this seam the only registration path pointed INSIDE the
// package — which in a real install is node_modules/@openrig/studio/app/ —
// gitignored, wiped by npm ci, and, worse, CARRIED BY A COPY: duplicating a
// node_modules tree duplicated phantom surface state, so a contaminated
// instance served 200 with a healthy manifest and the WRONG surfaces.
//
// The overlay puts BOTH halves outside the package: the consumer's own
// surfaces.json AND its pages. A configurable manifest path alone would not
// have done it — the rows would move out while the .html stayed in, so the
// contamination class would survive in the half that actually carries state.
// Because consumer surfaces never live in node_modules, copying node_modules
// cannot inject one, and there is nothing to reconcile.
//
// Opt-in and additive. Unset, everything below behaves exactly as before and
// the SDK's own FLOOR needs zero configuration.
const OVERLAY_DIR = (() => {
  const raw = arg("--surfaces", process.env.OPENRIG_STUDIO_SURFACES);
  return raw ? path.resolve(raw) : null;
})();
const OVERLAY_MANIFEST = OVERLAY_DIR ? path.join(OVERLAY_DIR, "surfaces.json") : null;

// WHO THE CALLER IS, WHEN SOMETHING UPSTREAM ACTUALLY KNOWS.
//
// focus.md says `by` is caller-declared here and that "a runtime that has a real
// identity for the caller MUST override it". This is that override, and it is
// OPT-IN BY CONFIGURATION rather than sniffed.
//
// TRUSTING AN INBOUND HEADER BY DEFAULT WOULD BE WORSE THAN CALLER-DECLARED,
// because anyone can set one. Naming the header is the operator asserting that
// something upstream strips it from client requests and sets it themselves — a
// proxy doing access control. Unconfigured, this runtime behaves exactly as it
// documented before: it records what it was told.
const IDENTITY_HEADER =
  (arg("--identity-header", process.env.OPENRIG_STUDIO_IDENTITY_HEADER) || "")
    .toLowerCase()
    .trim() || null;

// WHERE ANNOTATIONS LIVE — in MEMORY, unless an operator names a file.
//
// NOT under FIXTURES, and that is the whole reason this is a separate flag. The
// change-signal watch is recursive over FIXTURES, so a marks file written there
// would fire the signal on EVERY annotation write — annotating a surface would
// reload the surface being annotated, which is a defect that looks like a bug in
// the surface rather than in this choice.
//
// NOT inside the package either. A boot step that writes into the installed
// package makes node_modules state rather than dependencies, and a copied tree
// then carries one instance's marks into another (failure-modes.md #8).
//
// So: memory by default, exactly like focus and drive, and the layer SAYS
// "session only" when nothing is persisting it. A file is opt-in and lives
// wherever the operator puts it.
const ANNOTATIONS_FILE = arg("--annotations", process.env.OPENRIG_STUDIO_ANNOTATIONS) || null;

// THE ROOTS THIS BOX BOUND, so a declared target can be REFUSED rather than
// trusted. The runtime had never been told about roots — the launcher resolved
// them and kept them — which was fine while nothing declared a path at runtime.
//
// Shape: {"<kind>": "<abs>" | ["<abs>", ...]}. An array binds several
// locations for one kind, which studio.json already permits.
const BOUND_ROOTS = (() => {
  const raw = arg("--roots", process.env.OPENRIG_STUDIO_ROOTS);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    // NULL-PROTOTYPE. Root kinds are an OPEN vocabulary, so `constructor` and
    // `toString` are valid spellings — and on a plain object they are INHERITED,
    // so an unbound kind named `constructor` returned Object's constructor rather
    // than undefined and turned an honest 400 into a 500 (`roots is not iterable`).
    // This class is already guarded in the SDK's other root-binding code; the new
    // map reintroduced it, which is the same shape as the verb above.
    const out = openVocabMap();
    for (const [kind, v] of Object.entries(parsed || {})) {
      const list = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x);
      if (list.length) out[kind] = list;
    }
    return out;
  } catch (e) {
    console.error(`roots: --roots is not valid JSON (${e.message}) — no kind will resolve`);
    return {};
  }
})();

const CONTRACT_VERSION = "1.0";
// PROCESS IDENTITY — the answer to "the agent edited the page, when may I reload?"
//
// Minted once per process and never derived from a file. A studio COPIES surfaces
// into its runtime directory at boot, so edited source does not reach a browser
// until a restart: watching the file announces a change the page cannot yet see,
// while watching the restart announces exactly the moment new code became
// servable. A consumer latches this on its FIRST observation — successful or not —
// and reloads when it CHANGES, so a surface opened after a restart does not
// immediately reload itself, and a restart that straddles a consumer's startup is
// still seen.
const BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
// FEATURE DETECTION IS THE POINT. contract-meta.md tells a consumer that every
// namespace it uses must appear here and to CHECK BEFORE USE — so a verb this
// runtime answers but does not advertise is worse than a missing verb: the
// consumer does exactly what the contract instructs and concludes the feature is
// absent. focus and drive shipped answering, undeclared, and an independent cold
// build found it by following the documented detection path.
//
// Read and write are separate entries because they are separately true. That is
// what "files.read" has always meant — the files namespace advertises read
// because there are no write verbs — and it lets a runtime offer read-only focus
// honestly rather than claiming a namespace it half-implements.
const CAPABILITIES = [
  "contract.meta",
  "observe.factory-state",
  "stream.events",
  "files.read",
  "shell.protocol",
  "focus.read",
  "focus.write",
  "context.read",
  "drive.read",
  "drive.write",
  "annotations.read",
  "annotations.write",
  "capture.target",
];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};
// A file served as bytes is whatever someone put in the folder, and it's served from this Studio's own origin, so a page or
// a drawing in it must never run as this Studio: HTML runs sandboxed (its own script, but no origin, so it can call nothing
// here and frame nothing of this Studio's), SVG and XML run nothing at all, and XML is a download.
const RAW_SANDBOX = {
  ".html": "sandbox allow-scripts",
  ".htm": "sandbox allow-scripts",
  ".xhtml": "sandbox allow-scripts",
  ".svg": "sandbox",
  ".xml": "sandbox",
  ".xsl": "sandbox",
  ".xslt": "sandbox",
};
const rawSandbox = (file) => {
  const ext = path.extname(file).toLowerCase();
  return {
    ...(RAW_SANDBOX[ext] ? { "content-security-policy": RAW_SANDBOX[ext] } : {}),
    ...([".xml", ".xsl", ".xslt"].includes(ext) ? { "content-disposition": "attachment" } : {}),
  };
};

// ROUTING LIVES IN ONE PLACE: the API ROUTING SURFACE in the HTTP section below.
// The dispatch table there is simultaneously the matcher, the enumeration behind
// `runtime.routes`, and the classification source — one structure, two readers.
// Its predecessor here was a registration wrapper (`serves()`) every arm had to
// remember to call; opt-in registration is a convention, not a mechanism, and a
// raw handler that skipped it served live while the classifier stayed blind.
const sendJson = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

// ---- manifest: read + WARN-FIRST validation --------------------------------
// Contract rule: a malformed manifest must LOOK wrong — named errors in the
// startup log and in GET /api/contract's manifest block — but the runtime
// keeps serving the valid rows. It never dies and never silently ignores.
// Kept in step with contract/surface-row.schema.json by a committed test, not by
// care: these are two places computing one property, and the failure when they
// drift is silent in the misleading direction — the schema accepts a field the
// runtime then reports as unknown.
const ROW_OPTIONAL = {
  glyph: "string",
  hint: "string",
  category: "string",
  samehost: "boolean",
  port: "number",
  sub: "string",
  url: "string",
  hosts: "array",
  revision: "string",
  popout: "boolean",
  hideAgents: "boolean",
  unmountOnBlur: "boolean",
  railMin: "boolean",
  project: "string",
  preserve: "array",
};

// `label` is "" for a single-manifest runtime, so a zero-config install emits
// byte-identical error strings to before the seam existed — labelling only
// appears once there are two sources to tell apart, and only for consumers who
// opted in. Changing an error contract is listed as BREAKING in contract-meta;
// this keeps the unconfigured path genuinely untouched rather than nearly so.
// `keep` filters rows BEFORE validation. Order matters: contamination must be
// removed before the duplicate-id check, or a stray row PREPENDED to the
// manifest gets the genuine row rejected as its duplicate and then gets dropped
// itself as undeclared — suppressing the authoritative surface entirely. The
// guarantee is that the served set IS the declared set, so a declared surface
// has to survive contamination, not merely fail to be replaced by it.
//
// "Stray" is meant literally and the ordinary cause is a copy: someone
// duplicated a node_modules tree to skip a slow install, or a boot step
// materialised rows into the package. It is an accident, not an act, and the
// rule is the same either way — the runtime serves what the SDK declares.
function validateManifest(raw, label = "", keep = null) {
  const tag = label ? `${label} ` : "";
  const errors = [],
    warnings = [],
    valid = [];
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return {
      errors: [`${tag}surfaces.json is not valid JSON: ${e.message}`],
      warnings,
      valid,
      doc: null,
    };
  }
  // VALID JSON IS NOT A VALID MANIFEST. `null`, a number, a string, or an array
  // all parse, and reading `.surfaces` off null throws, which would stop the
  // process before /api/contract came up: exactly the crash the warn-first
  // contract exists to prevent. A manifest that
  // is not a plain object is refused the same visible, still-serving way a
  // syntactically invalid one is — a named error, an empty rail, and the runtime
  // stays up. (An array reaches the surfaces[] check below harmlessly; null and
  // primitives are what throw, so the object gate must come first.)
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      errors: [
        `${tag}surfaces.json must be a JSON object with a top-level surfaces[] array (got ${doc === null ? "null" : Array.isArray(doc) ? "an array" : typeof doc})`,
      ],
      warnings,
      valid,
      doc: null,
    };
  }
  if (!Array.isArray(doc.surfaces)) {
    return {
      errors: [`${tag}surfaces.json must carry a top-level surfaces[] array`],
      warnings,
      valid,
      doc,
    };
  }
  // chatSeats is OPTIONAL, so its absence is silent — but a roster that is
  // DECLARED and unusable must not be. Falling back to the shipped fixture
  // without saying so is the same defect this file exists to prevent, one
  // layer in: a plausible declaration that does nothing. The likeliest real
  // mistake is copying the shape of surfaces.json and writing an object, or
  // rows without a seat field.
  // CONSUMER declarations only. The package ships a fixture roster on purpose
  // as part of its demo, and warning about the SDK's own example on every boot
  // would be noise — and would break the guarantee that an unconfigured
  // runtime produces no warnings at all.
  if (label === "consumer" && doc.chatSeats !== undefined) {
    if (!Array.isArray(doc.chatSeats)) {
      warnings.push(
        `${tag}chatSeats must be an array of {seat, name} rows — got ${doc.chatSeats === null ? "null" : typeof doc.chatSeats}. ` +
          `IGNORED, so the packaged roster is being served instead. A sidebar showing a fixture seat on a real box ` +
          `is the same lie as a fixture rig on the floor.`,
      );
    } else {
      const bad = doc.chatSeats.filter(
        (r) => !r || typeof r !== "object" || typeof r.seat !== "string" || !r.seat.trim(),
      );
      if (bad.length === doc.chatSeats.length && doc.chatSeats.length) {
        warnings.push(
          `${tag}chatSeats has ${bad.length} row(s) and NONE carries a usable "seat" — the roster will render empty.`,
        );
      } else if (bad.length) {
        warnings.push(
          `${tag}chatSeats: ${bad.length} of ${doc.chatSeats.length} row(s) lack a usable "seat" and are ignored.`,
        );
      }
      // Only a roster someone declared. One the launcher read from the rig (chatSeatsFrom "rig") is reported by the
      // launcher's own boot line, which says why there is no terminal.
      const declared = doc.chatSeatsFrom === undefined || doc.chatSeatsFrom === "declared";
      if (declared && doc.chatSeats.length && doc.chatLocalPort === undefined) {
        warnings.push(
          `${tag}chatSeats declared without chatLocalPort, so the seats are listed but not attachable.`,
        );
      }
    }
  }
  let rows = doc.surfaces;
  if (keep) {
    rows = [];
    doc.surfaces.forEach((row, i) => {
      if (row && typeof row === "object" && !keep(row)) {
        warnings.push(
          `${tag}surfaces[${i}]${row.id ? ` (id: ${row.id})` : ""}: NOT declared by this SDK — ` +
            `IGNORED. An undeclared row in the installed package is contamination (a copied tree, a ` +
            `stale materialisation, or a dependency writing into node_modules); surfaces you own ` +
            `belong in your own directory, registered via --surfaces`,
        );
        return;
      }
      rows.push(row);
    });
  }

  const seen = new Set();
  rows.forEach((row, i) => {
    const where = `${tag}surfaces[${i}]${row && row.id ? ` (id: ${row.id})` : ""}`;
    const rowErrors = [];
    if (!row || typeof row !== "object") {
      errors.push(`${where}: row must be an object`);
      return;
    }
    if (typeof row.id !== "string" || !row.id)
      rowErrors.push(`${where}: id is required (non-empty string)`);
    else if (seen.has(row.id)) rowErrors.push(`${where}: duplicate id — ids must be unique`);
    else seen.add(row.id);
    if (typeof row.name !== "string" || !row.name)
      rowErrors.push(`${where}: name is required (non-empty string)`);
    // exactly ONE of path | url, and url must be absolute
    const hasPath = "path" in row,
      hasUrl = "url" in row;
    if (hasPath && hasUrl)
      rowErrors.push(`${where}: carries BOTH path and url — a row targets exactly one`);
    else if (!hasPath && !hasUrl)
      rowErrors.push(`${where}: needs exactly one of path (starting with "/") or an absolute url`);
    if (hasPath && !(typeof row.path === "string" && row.path.startsWith("/")))
      rowErrors.push(`${where}: path must be a string starting with "/"`);
    if (hasUrl) {
      // Two checks, both required (the same authority rule the schema's pattern
      // declares, then a real parse):
      // 1. syntactic: https?:// followed immediately by a non-empty authority —
      //    the WHATWG parser NORMALIZES forms like "http:///path" (empty
      //    authority) into "http://path/", silently diverging from the written
      //    string the shell would actually load, so a parse alone cannot catch
      //    them;
      // 2. parse: protocol + non-empty hostname (catches "https://" etc.).
      let parsed = null;
      try {
        parsed = typeof row.url === "string" ? new URL(row.url) : null;
      } catch {}
      const syntacticAuthority =
        typeof row.url === "string" && /^https?:\/\/[^/?#\s]+/.test(row.url);
      if (
        !syntacticAuthority ||
        !parsed ||
        !["http:", "https:"].includes(parsed.protocol) ||
        !parsed.hostname
      )
        rowErrors.push(
          `${where}: url must be an absolute http(s) URL with a non-empty host (e.g. https://host/path)`,
        );
    }
    for (const [k, v] of Object.entries(row)) {
      if (["id", "name", "path", "url"].includes(k)) continue; // handled above
      const want = ROW_OPTIONAL[k];
      if (want === undefined) {
        warnings.push(`${where}: unknown field "${k}" (ignored; fine for forward-compat)`);
        continue;
      }
      const got = Array.isArray(v) ? "array" : typeof v;
      if (got !== want) rowErrors.push(`${where}: ${k} must be ${want}, got ${got}`);
    }
    if (rowErrors.length) errors.push(...rowErrors);
    else valid.push(row);
  });
  return { errors, warnings, valid, doc };
}

// ---- manifest sources: the package's own, plus the optional consumer overlay
// Both go through the SAME load/recovery/guard code. Two copies of this logic
// would drift, and the consumer manifest is the one a real deployment actually
// redeploys — so it needs the redeploy-survival guarantees at least as much as the
// package's does, not a simplified version of them.
const signatureOf = (file) => {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
};

function makeSource(manifestPath, label) {
  return {
    path: manifestPath,
    label,
    loadedSignature: "unloaded",
    result: {
      errors: [`${label ? label + " " : ""}surfaces.json not read yet`],
      warnings: [],
      valid: [],
      doc: null,
    },
    state: {
      // "init" until the first load resolves. A process that starts healthy
      // must report recoveries: 0 — booting is not recovering, and a counter
      // that counted it would make "never broke" indistinguishable from
      // "recovered", which is the confusion these fields exist to remove.
      state: "init", // "init" | "ok" | "invalid" | "unreadable"
      lastLoadedAt: null,
      reloads: 0,
      recoveries: 0,
      lastRecoveryAt: null,
      // Reloads the WATCH did not cause — the file at the served path changed
      // identity and no event fired. Non-zero means the fast path is not
      // holding for this deployment shape and correctness rests on the stat
      // floor. (A directory swap is the usual reason.)
      integrityReloads: 0,
      lastIntegrityReloadAt: null,
    },
  };
}

// ---- what the SDK declares as ITS OWN surfaces ------------------------------
// AUTHORITY ROOT: in runtime source, because
// app/surfaces.json is the artifact contamination mutates. Materialisation
// appended rows to it and copied pages beside it; it never edited this file,
// and a copied node_modules tree carries this source unmodified.
//
// The declaration is the WHOLE ROW, not the id. An id-only authority is
// bypassed by reusing a declared id with a different path or label: a stray
// { id: "floor", name: "STALE FLOOR", path: "/surfaces/stale.html" } would be
// accepted as the SDK's own and serve a page the SDK never shipped under a
// trusted name. Declaring the row means the SDK vouches for exactly what it
// ships — which is also what makes the failure legible, because the mismatch
// names the field that differs rather than merely refusing.
//
// A hardcoded declaration is discipline, so a committed test asserts this set
// deep-equals the rows the package actually ships — change FLOOR's path or name
// without updating here and the suite fails.
//
// NOT covered, deliberately: a dependency shipping a MODIFIED runtime source.
// That is supply-chain compromise, a higher-bar class already accepted by
// installing the SDK at all. See contract/manifest.md.
const SDK_DECLARED_SURFACES = [
  {
    id: "floor",
    name: "Floor",
    glyph: "●",
    path: "/surfaces/floor.html",
    hint: "Live rig-floor seats and queue activity",
  },
];

// Canonical form so field ORDER cannot smuggle a difference past equality.
const canonical = (row) =>
  JSON.stringify(
    Object.keys(row)
      .sort()
      .map((k) => [k, row[k]]),
  );
const DECLARED_CANONICAL = new Set(SDK_DECLARED_SURFACES.map(canonical));
const isSdkDeclared = (row) => DECLARED_CANONICAL.has(canonical(row));

const packageSource = makeSource(MANIFEST_PATH, OVERLAY_MANIFEST ? "package" : "");
const consumerSource = OVERLAY_MANIFEST ? makeSource(OVERLAY_MANIFEST, "consumer") : null;
const sources = () => (consumerSource ? [packageSource, consumerSource] : [packageSource]);

function loadSource(src) {
  const previous = src.state.state;
  src.state.reloads += 1;

  let raw;
  try {
    raw = fs.readFileSync(src.path, "utf8");
  } catch (e) {
    src.result = {
      errors: [`cannot read ${src.label ? src.label + " " : ""}surfaces.json: ${e.message}`],
      warnings: [],
      valid: [],
      doc: null,
    };
    src.state.state = "unreadable";
    console.error(`manifest ERROR: ${src.result.errors[0]}`);
    // Gone. If it returns at the same path it will be a NEW inode, so re-arm
    // rather than trusting a watch that may be bound to the old one.
    src.loadedSignature = signatureOf(src.path);
    rearmWatches();
    return;
  }

  src.loadedSignature = signatureOf(src.path);
  // Authority is applied HERE, before validation, for the package source only
  // when a consumer overlay makes enforcement active.
  const keep = src === packageSource && consumerSource ? isSdkDeclared : null;
  src.result = validateManifest(raw, src.label, keep);
  src.state.state = src.result.errors.length === 0 ? "ok" : "invalid";
  if (src.state.state === "ok") src.state.lastLoadedAt = new Date().toISOString();

  for (const e of src.result.errors) console.error(`manifest ERROR: ${e}`);
  for (const w of src.result.warnings) console.error(`manifest warn:  ${w}`);
  if (src === consumerSource && src.state.state === "ok")
    applyObserveSource(src.result.doc?.observe);

  // A recovery is a TRANSITION into health, not merely being healthy.
  if (src.state.state === "ok" && previous !== "ok" && previous !== "init") {
    src.state.recoveries += 1;
    src.state.lastRecoveryAt = src.state.lastLoadedAt;
    console.log(
      `manifest RECOVERED: ${src.path} — ${src.result.valid.length} ${src.label || "package"} surface(s) ` +
        `after "${previous}" (recovery #${src.state.recoveries}, no restart)`,
    );
  }
}

function loadManifest() {
  for (const src of sources()) loadSource(src);
}

// ---- the merged rail --------------------------------------------------------
// Package rows first, then the consumer's. A consumer MAY deliberately replace
// a stock surface by reusing its id — but never silently: shadowing is named in
// warnings, because an operator who sees their own surface appear would
// otherwise have no way to learn that something was displaced.
function mergedSurfaces() {
  const warnings = [];
  const errors = [];
  const owner = new Map(); // row.path -> "package" | "consumer"

  // ONE RULE: serve exactly what is authoritatively DECLARED — the SDK's own
  // surfaces plus the consumer's overlay-declared ones — and nothing else.
  // Trust what is declared, not what is present.
  //
  // With an overlay active, a row in the package manifest that the SDK does not
  // declare as its own is contamination: appended by materialisation, carried
  // by a copied tree, or injected by a dependency. It is IGNORED for serving
  // and WARNED, so a dirty package is visible rather than silently masked —
  // dropping it quietly would hide the contamination instead of surfacing it.
  // Undeclared package rows were already removed at validation time, before the
  // duplicate-id check, so everything surviving here is authoritative.
  const enforcing = Boolean(consumerSource);
  const packageRows = packageSource.result.valid;

  const byId = new Map(packageRows.map((row) => [row.id, row]));
  for (const row of packageRows) {
    if (typeof row.path === "string") owner.set(row.path, "package");
  }
  if (consumerSource) {
    // A declared package row OWNS its path. A consumer row may take that path
    // ONLY by shadowing at the ID level — the documented, warned way to replace
    // a stock surface. Letting a different-id row claim it would take over the
    // package's page silently: both rail entries would load consumer bytes with
    // no shadow warning, and replacement would become a filename act rather
    // than an id act, which is exactly what the stable rule forbids.
    const packagePaths = new Map(
      packageRows.map((r) => [r.path, r.id]).filter(([p]) => typeof p === "string"),
    );
    for (const row of consumerSource.result.valid) {
      const collidesWith = typeof row.path === "string" ? packagePaths.get(row.path) : undefined;
      if (collidesWith !== undefined && collidesWith !== row.id) {
        errors.push(
          `consumer surfaces.json (id: ${row.id}): path "${row.path}" is already owned by the ` +
            `package surface "${collidesWith}" — EXCLUDED. Replace a package surface by reusing its ` +
            `id (which warns), not by reusing its path`,
        );
        continue;
      }
      if (byId.has(row.id)) {
        warnings.push(
          `consumer surfaces.json: id "${row.id}" SHADOWS the package surface of the same id — ` +
            `the consumer row is served`,
        );
      }
      byId.set(row.id, row); // Map keeps the original position on overwrite
      if (typeof row.path === "string") owner.set(row.path, "consumer");
    }
  }

  // A path only belongs to a source if a row that SURVIVED merge still claims it.
  const live = new Set([...byId.values()].map((r) => r.path).filter(Boolean));
  for (const key of [...owner.keys()]) if (!live.has(key)) owner.delete(key);

  // Undeclared FILES sitting in the package are warned too — a phantom page can
  // be copied in without a row, and silence would hide it.
  if (enforcing) {
    const served = new Set(
      [...owner.entries()].filter(([, src]) => src === "package").map(([p]) => path.basename(p)),
    );
    let present = [];
    try {
      present = fs.readdirSync(path.join(HERE, "surfaces")).filter((f) => !f.startsWith("."));
    } catch {
      /* none */
    }
    for (const file of present) {
      if (!served.has(file)) {
        warnings.push(
          `package app/surfaces/${file}: present but NOT declared by this SDK — not served. ` +
            `An undeclared file in the installed package is contamination`,
        );
      }
    }
  }

  return { rows: [...byId.values()], warnings, errors, owner };
}

// Which roster is actually SERVED, and from where.
//
// Surfaces MERGE (package rows plus consumer rows, id-shadow warned). The seat
// roster REPLACES: a declared consumer roster wins entire. That asymmetry is
// deliberate — merging would append the SDK's fixture seat to every real box's
// roster, reinstating exactly the fiction the seam exists to remove. It is
// documented in contract/manifest.md because the behaviours differ and the
// word "merge" invites the wrong assumption.
//
// One function so the served document and the contract report cannot disagree
// about whose roster is live. Two places computing it independently is how a
// report ends up describing something the runtime is not doing.
function servedSeats() {
  const overlay = consumerSource?.result?.doc;
  const pkg = packageSource.result.doc;
  const fromConsumer = overlay && typeof overlay === "object" && Array.isArray(overlay.chatSeats);
  const doc = fromConsumer ? overlay : pkg && typeof pkg === "object" ? pkg : {};
  const rows = Array.isArray(doc.chatSeats) ? doc.chatSeats : [];
  return {
    rows,
    source: fromConsumer ? "consumer" : "package",
    chatLocalPort: doc.chatLocalPort,
    from:
      fromConsumer && typeof overlay.chatSeatsFrom === "string" ? overlay.chatSeatsFrom : undefined,
  };
}

// The aggregate the rail actually is: every source's errors and warnings, and
// the merged row count. Per-source detail hangs off it so a reader can tell
// WHICH manifest is unhealthy rather than only that something is.
function manifestReport() {
  const merged = mergedSurfaces();
  // Merge-level problems (a consumer row colliding with a package-owned path)
  // are errors in their own right, not just per-source validation failures.
  const errors = [...sources().flatMap((s) => s.result.errors), ...merged.errors];
  const warnings = [...sources().flatMap((s) => s.result.warnings), ...merged.warnings];
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    surfaces: merged.rows.length,
    // A consumer that declares a roster must be able to ASK whether it was
    // read, rather than infer it from what the sidebar happens to render.
    // `source` is the whole point: "package" while an overlay is configured
    // means the consumer's declaration did not take, which is the failure this
    // field exists to make visible. `attachable` distinguishes listed-but-not-
    // reachable from an empty rig — different causes a viewer can act on
    // differently.
    seats: (() => {
      const s = servedSeats();
      return { count: s.rows.length, source: s.source, attachable: s.chatLocalPort !== undefined };
    })(),
    // Top-level state fields describe the PACKAGE source, unchanged in meaning
    // from before the seam existed. The consumer's are under `consumer`.
    ...packageSource.state,
    consumer: consumerSource
      ? { dir: OVERLAY_DIR, surfaces: consumerSource.result.valid.length, ...consumerSource.state }
      : null,
  };
}

// NOTE: the startup load is deliberately NOT called here. loadManifest's
// read-failure path reaches for the watcher machinery declared further down, so
// calling it at this point put a `let` binding in its temporal dead zone and
// the process died at boot whenever surfaces.json happened to be missing —
// precisely the moment a redeploy is mid-flight. Hoisting the one binding that
// tripped first only moved the tripwire. See the init block at the bottom of
// this file: nothing runs until every declaration exists.

// ---- observe: the factory/state envelope (fixture-backed) ------------------
// The envelope is runtime-designed and declared field-by-field in
// contract/runtime-api.md. generatedAt is stamped fresh on every read so a
// consumer can tell a live response from a cached one.
// Presence is an observation with a bounded lifetime, never an old touch
// interpreted as zero. The provider treats an expired record as unknown.
const WATCHED = ".watched";
const OBSERVED = ".factory-state-observed";
const RECONNECT_FOR = 30000;
let presenceUnknownUntil = Date.now() + RECONNECT_FOR;
let lastStateRead = null;
let presenceError = false;
function applyObserveSource(observe) {
  // Optional for standalone runtimes and older consumer manifests. Only the launcher's composed manifest supplies this config.
  if (
    !observe ||
    typeof observe.markWatched !== "boolean" ||
    !(
      observe.directory === null ||
      (typeof observe.directory === "string" && path.isAbsolute(observe.directory))
    )
  )
    return;
  const directory = observe.directory ?? path.join(ROOT, "fixtures");
  if (directory === FIXTURES && observe.markWatched === MARK_WATCHED) return;
  FIXTURES = directory;
  FILES_ROOT = path.join(FIXTURES, "files-root");
  MARK_WATCHED = observe.markWatched;
  lastStateRead = null;
  presenceUnknownUntil = Date.now() + RECONNECT_FOR;
  presenceError = false;
  watchForChanges();
  markWatched();
}
function markWatched(read = false) {
  if (!MARK_WATCHED) return;
  const now = Date.now();
  if (read) lastStateRead = now;
  try {
    fs.writeFileSync(
      path.join(FIXTURES, WATCHED),
      JSON.stringify({
        version: 1,
        checkedAt: now,
        // Losing a transport does not establish that the page left. Unknown
        // presence keeps collection running during startup and reconnection.
        readers: sseClients.size || (now < presenceUnknownUntil ? null : 0),
        lastReadAt: lastStateRead,
      }),
    );
    presenceError = false;
  } catch (e) {
    // No deletion is needed to fail open: even an unremovable record expires.
    if (!presenceError)
      console.error(
        `studio: reader presence is unknown: ${e.message}; its last observation expires within 60 s`,
      );
    presenceError = true;
  }
}
function stateObservation(bytes) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIXTURES, OBSERVED), "utf8"));
    const at = Date.parse(m.collectedAt);
    if (
      Number.isFinite(at) &&
      at <= Date.now() &&
      m.sha256 === createHash("sha256").update(bytes).digest("hex")
    )
      return { stateCollectedAt: m.collectedAt, stateAgeMs: Date.now() - at };
  } catch {
    /* an older generator does not report collection time */
  }
  return { stateCollectedAt: null, stateAgeMs: null };
}
function factoryState() {
  const f = path.join(FIXTURES, "factory-state.json");
  let d, bytes;
  try {
    bytes = fs.readFileSync(f, "utf8");
    d = JSON.parse(bytes);
  } catch (e) {
    return {
      ok: false,
      mode: MODE,
      degraded:
        MODE === "demo"
          ? `Demo data couldn't be read: ${e.message}`
          : "Workspace state is unavailable. Enable a provider that supplies rig state, or check that provider's connection.",
      rig: null,
      seats: [],
      queue: [],
    };
  }
  // A consumer generating this from a REAL source can say why it is empty, and
  // the reasons are not interchangeable: no rig on this box is a different
  // fact from a rig with nothing running, and a surface can offer to start one
  // only if it is told which. Carried through when present so an honest
  // absence does not arrive looking like an idle rig. Omitted for the shipped
  // fixture, which is neither — it is a demo, and should not claim to be
  // attached to anything.
  const attachment =
    typeof d.attached === "boolean"
      ? { attached: d.attached, reason: d.reason ?? null, detail: d.detail ?? null }
      : {};
  // Finished work and introductions, when the generator sends them (both optional; see the contract). Absent stays absent ("this
  // provider doesn't send finished work"). Finished work sent but not in the declared shape (rows not a list, a row that isn't an
  // item with a string id) is carried as unreadable, never as "none finished", and never at the cost of the open work beside it.
  const okRow = (r) =>
    !!r && typeof r === "object" && !Array.isArray(r) && typeof r.id === "string";
  const plainObject = (o) => !!o && typeof o === "object" && !Array.isArray(o);
  const done =
    d.done === undefined
      ? {}
      : plainObject(d.done) && Array.isArray(d.done.rows) && d.done.rows.every(okRow)
        ? {
            done: {
              rows: d.done.rows,
              coverage: plainObject(d.done.coverage) ? d.done.coverage : {},
            },
          }
        : {
            done: {
              rows: [],
              coverage: {
                unreadable: "the finished work this box sent wasn't in the declared shape",
              },
            },
          };
  const introductions =
    Array.isArray(d.introductions) && d.introductions.every(okRow)
      ? { introductions: d.introductions }
      : {};
  return {
    ok: true,
    mode: MODE,
    ...(MODE === "demo" ? { fixture: "Example data" } : {}),
    rig: d.rig || null,
    generatedAt: new Date().toISOString(),
    ...stateObservation(bytes),
    ...attachment,
    seats: Array.isArray(d.seats) ? d.seats : [],
    queue: Array.isArray(d.queue) ? d.queue : [],
    ...done,
    ...introductions,
  };
}

// ---- stream: SSE change-signal (signal-only contract) ----------------------
// Contract: a message means "state changed — re-fetch what you care about via
// the observe verbs." Payload contents are unspecified in v0 and must not be
// parsed. A `degraded` event means the signal source is unhealthy; fall back
// to polling. Heartbeat comments keep intermediaries from closing the stream.
const sseClients = new Set();
function sseBroadcast() {
  for (const res of sseClients) {
    try {
      res.write(`data: change\n\n`);
    } catch {}
  }
}
// ---- watching: must survive delete -> recreate -----------------------------
// Watching surfaces.json BY PATH binds the watch to that file's inode. Delete
// and recreate it — which is what npm ci, write-tmp+rename deploys, redeploys
// over an existing install, and save-by-rename editors all do — and the new
// file has a NEW inode. The old watch never fires again, so the runtime sits on
// ENOENT forever, serving an empty rail with a 200, until someone restarts it.
//
// Fix: watch the manifest's PARENT DIRECTORY and match by filename. A directory
// inode survives files being replaced inside it, which is what makes this the
// atomic-rename-safe pattern — and it covers in-place edit, delete+recreate and
// tmp+rename with one mechanism.
//
// Belt and braces: rearmWatches() is also called when a load hits ENOENT and
// when a watcher emits an error, so a watch lost some other way — including the
// watched DIRECTORY itself being replaced, which the parent-dir watch does not
// cover — re-establishes instead of dying silently.
const MANIFEST_DIR = path.dirname(MANIFEST_PATH);
const MANIFEST_FILE = path.basename(MANIFEST_PATH);

let watchers = [];
let rearmTimer = null;

function watchForChanges() {
  for (const w of watchers) {
    try {
      w.close();
    } catch {}
  }
  watchers = [];

  const targets = [
    // The manifest's PARENT directory — not the manifest file itself.
    {
      dir: MANIFEST_DIR,
      recursive: false,
      onEvent: (name) => {
        if (name === MANIFEST_FILE) loadSource(packageSource);
      },
    },
    { dir: FIXTURES, recursive: true, onEvent: () => {} },
    {
      dir: path.join(HERE, "surfaces"),
      recursive: true,
      onEvent: (name) => {
        if (name === MANIFEST_FILE) loadSource(packageSource);
      },
    },
  ];

  // The consumer overlay gets the SAME treatment. Without this, the redeploy-survival defect class returns and the
  // entire defect class returns for consumer surfaces — which are precisely the
  // ones a real deployment redeploys.
  if (consumerSource) {
    targets.push({
      dir: OVERLAY_DIR,
      recursive: true,
      onEvent: (name) => {
        if (name === MANIFEST_FILE) loadSource(consumerSource);
      },
    });
  }

  for (const target of targets) {
    try {
      const w = fs.watch(target.dir, { recursive: target.recursive }, (_ev, name) => {
        if (
          target.dir === FIXTURES &&
          (name === WATCHED || name === OBSERVED || name === OBSERVED + ".tmp")
        )
          return;
        target.onEvent(name);
        sseBroadcast();
      });
      // A dead watcher must not fail silently — that is the whole defect class.
      w.on("error", () => rearmWatches());
      watchers.push(w);
    } catch {
      /* a missing watch target is fine; rearm will retry */
    }
  }
}

// Debounced so a burst of filesystem events (npm ci, a deploy) re-arms once
// rather than once per event.
function rearmWatches() {
  if (rearmTimer) return;
  rearmTimer = setTimeout(() => {
    rearmTimer = null;
    watchForChanges();
  }, 150);
  rearmTimer.unref?.();
}

// ---- the integrity guard: watches are an optimisation, this is correctness --
//
// Every fs.watch in this file follows an INODE. That is fine until a redeploy
// replaces the thing being watched, and there are two shapes that do:
//
//   npm ci / delete+recreate  — the FILE is replaced. The parent-dir watch
//                               catches it, and the runtime goes ENOENT in
//                               between, so the failure is at least visible.
//   mv new current            — the DIRECTORY is replaced. The watch keeps
//                               following the OLD directory inode, which still
//                               exists under its new name. No event ever fires,
//                               no error is raised, and the runtime serves the
//                               PREVIOUS manifest indefinitely while reporting
//                               state "ok". That is worse than the original ENOENT bug,
//                               slice started on, because it looks healthy.
//
// No arrangement of watches fixes the second case: the watch is not wrong, it
// is watching a directory that is no longer the one at that path. So the
// backstop is not a better watch, it is to stop trusting watches for
// correctness — stat the path we actually serve and compare identity.
//
// One stat per second. The watch still provides the fast path; this bounds the
// worst case for every replacement shape, including ones not thought of here.
// unref'd so it never holds the process open.
function integrityCheck() {
  // Every source, not just the package's. The consumer manifest is the one a
  // real deployment actually redeploys, so it needs this floor at least as much.
  for (const src of sources()) {
    const current = signatureOf(src.path);
    if (current === src.loadedSignature) continue;

    // Say so BEFORE correcting it. A silent correction rebuilds this slice's
    // own pathology one level up: on a clean directory swap the source goes
    // ok -> ok, so no recovery is reported and nothing distinguishes "the watch
    // saw it" from "the watch missed it and the floor caught it".
    const wasHealthy = src.state.state === "ok";
    src.state.integrityReloads += 1;
    src.state.lastIntegrityReloadAt = new Date().toISOString();
    console.log(
      `manifest REPLACED: ${src.path} — the file at this path is not the one ` +
        `loaded (was ${wasHealthy ? "serving normally" : `"${src.state.state}"`}); ` +
        `no watch event fired, caught by the integrity guard ` +
        `(integrity reload #${src.state.integrityReloads})`,
    );

    watchForChanges(); // the directory may be a different inode now
    loadSource(src);
  }
}

// ---- focus: what the user is looking at ------------------------------------
// Held in memory, not on disk, and that is the point rather than a shortcut: the
// measured defect is a write verb with no matching read, which forces every
// consumer onto the record's FILE and so excludes anything not on this machine.
// With no file there is nothing to read but the verb.
//
// The marker carries the boot id because a counter alone cannot promise
// monotonicity across a restart. A restarted runtime therefore issues a marker a
// consumer has never seen, which change-signal.md already defines as changed —
// it fails toward re-reading rather than toward silence.
const FOCUS_FIELDS = ["surface", "selection", "view", "note"];
let focusRecord = {};
let focusSeq = 0;
const focusMarker = () => `${BOOT_ID}.${focusSeq}`;

// A write updates the fields it NAMES and leaves the rest. Whole-record
// replacement is the measured defect: a second verb blanked `view` while writing
// a selection, so pinning something destroyed the view context the focus
// reporter had just written. Both writers were behaving reasonably; the format
// made them collide.
function writeFocus(patch, verifiedBy = null) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "focus write must be a JSON object naming the fields to update" };
  }
  const named = FOCUS_FIELDS.filter((f) => Object.hasOwn(patch, f));
  if (!named.length) {
    return {
      ok: false,
      error: `focus write named no known field — one of: ${FOCUS_FIELDS.join(", ")}`,
    };
  }
  for (const f of named) focusRecord[f] = patch[f]; // explicit null clears; that is a statement
  // `at` is server-set: a caller-supplied timestamp cannot be trusted to say when
  // the record last genuinely changed. `by` is caller-declared and this runtime
  // has no identity to override it with — see contract/focus.md.
  focusRecord.at = new Date().toISOString();
  // A verified identity WINS over whatever the caller said about itself. That is
  // the whole point of the override: the caller does not get to disagree with the
  // proxy that authenticated it.
  //
  // AND WHEN THIS RUNTIME IS CONFIGURED TO DERIVE IDENTITY BUT NONE ARRIVES, `by`
  // IS null RATHER THAN THE CALLER SAYING SO. Falling back to the claim would make
  // /api/contract report "verified" over a record that was self-declared — a
  // consumer told attribution is verified would then trust a value nobody checked.
  // Configured means this runtime derives identity; no identity available is
  // UNKNOWN, which is a different answer from "whatever you say".
  focusRecord.by = IDENTITY_HEADER ? verifiedBy : typeof patch.by === "string" ? patch.by : null;
  // ANY field change moves the marker, including a view change with an unchanged
  // selection — the case the surveyed implementation misses entirely, because it
  // dedupes on selection alone and a user who changed page has plainly changed
  // what they are looking at.
  focusSeq += 1;
  return { ok: true, marker: focusMarker(), focus: focusRecord };
}

// ---- drive: the agent operating the surface ---------------------------------
// The third primitive. Focus lets an agent see what the user is looking at; this
// lets it change what the user is looking AT, in the page the user already has
// open, rather than by handing back a description of what they should do.
//
// A GENERATION COUNTER, NOT A QUEUE, and this is the load-bearing choice. The
// surface asks "is there anything newer than what I have?" and applies the LATEST
// intent, skipping everything superseded. A queue lets a slow page fall behind and
// then replay instructions that were true minutes ago — animating through states
// nobody asked to see and acting on stale intent while looking perfectly healthy.
// That is the stale-state-with-a-current-label failure, one layer up.
//
// THE OP IS OPAQUE TO THE RUNTIME. It carries INTENT — "show me take 3", "set the
// grade warmer" — and the surface decides how to realise it. The runtime never
// interprets it, so this cannot become a second renderer, and an op is never a
// list of DOM operations: a driver that reached into a page's structure would
// break on any re-layout, and every surface would have to freeze its markup to
// stay drivable. Same decision, for the same reason, as `selection` being typed by
// its surface rather than universally.
// scope key -> records[]. The key is opaque to the runtime: the shell composes it
// from the surface and, when a surface declares one, its sub-context. A runtime
// that parsed it would have to know what a surface's documents are.
// The package's own version, resolved once at boot from the manifest beside this
// file rather than from a constant kept in step by hand.
const SDK_VERSION = (() => {
  try {
    return (
      JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ||
      null
    );
  } catch {
    return null;
  }
})();

const annotations = new Map();
let annotationWrites = 0;

function loadAnnotations() {
  if (!ANNOTATIONS_FILE) return;
  try {
    const raw = JSON.parse(fs.readFileSync(ANNOTATIONS_FILE, "utf8"));
    for (const [scope, records] of Object.entries(raw?.scopes || {})) {
      if (Array.isArray(records)) annotations.set(scope, records);
    }
  } catch (e) {
    // A missing file is the ordinary first-run case, not a fault. A CORRUPT one
    // is reported rather than silently starting empty, because an empty board and
    // a failed load must not share an appearance.
    if (e.code !== "ENOENT")
      console.error("annotations: could not read " + ANNOTATIONS_FILE + " — " + e.message);
  }
}

function persistAnnotations() {
  if (!ANNOTATIONS_FILE) return;
  const scopes = Object.fromEntries(annotations);
  fs.mkdirSync(path.dirname(ANNOTATIONS_FILE), { recursive: true });
  fs.writeFileSync(ANNOTATIONS_FILE, JSON.stringify({ scopes }, null, 2));
}

// PER-SURFACE DELIVERY: a single global op slot would fan every op out to every
// kept-alive surface, including play/export/delete side effects. So each surface
// has its OWN slot, keyed by the surface id, and a surface only ever reads its own
// slot: a mis-addressed op lands in a slot the wrong surface never polls, so it is
// STRUCTURALLY undeliverable there — not delivered-then-filtered (which would make
// every adopter responsible for filtering correctly).
//
// `gen` stays global and strictly increasing across all surfaces; each slot holds
// the latest op addressed to IT plus that surface's applied progress.
const driveSlots = new Map(); // surfaceId -> { op, appliedGen, reads }
let driveSeq = 0;
let driveReads = 0; // total polls across all surfaces (contract report)
const driveSlot = (surface) => {
  let slot = driveSlots.get(surface);
  // `recorded` is the set of generations actually recorded FOR THIS surface,
  // above its applied watermark — an ack must be a MEMBER of it, not merely
  // monotonic and below the latest gen. `gen` is global, so A=1, B=2, A=3 leaves
  // A's recorded set {1,3}: acking 2 (B's gen) is a foreign gen and refused.
  if (!slot) {
    slot = { op: null, appliedGen: 0, reads: 0, recorded: new Set() };
    driveSlots.set(surface, slot);
  }
  return slot;
};
// Per-surface marker: a surface watches its OWN slot's latest generation.
const driveMarker = (slot) => `${BOOT_ID}.${slot.op ? slot.op.gen : 0}`;

// POST RETURNS ON RECORD, NOT APPLY — record and apply are a near-synonym pair
// the contract keeps explicitly apart. writeDrive records the op in the target
// surface's slot and returns `recorded: true`. Whether the surface has APPLIED it
// is a separate question answered by `appliedGen` on GET, which advances only when
// the surface acks an apply that RESOLVED (the harder half — applied, not seen).
function writeDrive(surface, op) {
  // ADDRESSING IS MANDATORY: an unaddressed op is refused rather than fanned out.
  // A default target (even one that warns) would still fan out, so there is none.
  if (typeof surface !== "string" || !surface.trim()) {
    return {
      ok: false,
      error:
        "a drive op must name its target surface — send { surface, ...intent }; " +
        "an unaddressed op would reach every kept-alive surface, which is the fan-out this refuses",
    };
  }
  if (!op || typeof op !== "object" || Array.isArray(op)) {
    return { ok: false, error: "a drive op must be a JSON object carrying intent for the surface" };
  }
  driveSeq += 1;
  const slot = driveSlot(surface);
  slot.op = { ...op, gen: driveSeq, at: new Date().toISOString() };
  slot.recorded.add(driveSeq); // this generation IS recorded for this surface
  // ACCEPTED IS NOT DELIVERED, AND THE CALLER FINDS OUT HERE. `listening` is
  // false when THIS surface has never polled: the op is recorded and that surface
  // will not act on it. Reported in the response the caller is already reading.
  return {
    ok: true,
    recorded: true,
    surface,
    marker: driveMarker(slot),
    op: slot.op,
    gen: slot.op.gen,
    appliedGen: slot.appliedGen,
    listening: slot.reads > 0,
  };
}

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 256 * 1024) req.destroy();
    });
    req.on("end", () => resolve(raw));
    req.on("error", () => resolve(""));
  });

// ---- files: read-only, root-pinned ----------------------------------------
// Containment is enforced on the REAL path (symlinks fully resolved), not the
// lexical one: a symlink under the root that resolves outside it is refused.
// (A lexical startsWith check follows a symlink straight out of the root.)
const insideRoot = (p) => {
  let real, rootReal;
  try {
    real = fs.realpathSync(p);
    rootReal = fs.realpathSync(FILES_ROOT);
  } catch {
    return null;
  }
  return real === rootReal || real.startsWith(rootReal + path.sep) ? real : null;
};
// Containment for an ARBITRARY bound root. Same rule as insideRoot above and
// for the same reason: resolve BOTH sides, because a lexical startsWith follows
// a symlink straight out of the root.
//
// The root itself must exist. An unbound or missing kind is a REFUSAL, never a
// silent fallback to somewhere else — landing captures in an unexpected
// directory is worse than not capturing.
function resolveInRoot(kind, rel) {
  // OWN-PROPERTY ONLY, belt and braces with the null prototype above: either
  // alone fixes it, and the pair says the intent rather than relying on one.
  const roots = lookup(BOUND_ROOTS, kind) ?? null;
  if (!Array.isArray(roots) || !roots.length)
    return {
      ok: false,
      error: `no root bound for kind '${kind}' — bind it in studio.json roots{}`,
    };
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel)) {
    return { ok: false, error: `path must be a non-empty RELATIVE path inside the '${kind}' root` };
  }
  // WHICH BINDING, when a kind binds several.
  //
  // This used to take the FIRST binding whose containment held — and containment
  // holds for a path that does not exist yet, which is a case that must stay
  // allowed. So the first location swallowed every relative path and every later
  // binding was unreachable EVEN WHEN THE TARGET EXISTED THERE: bound
  // [first, second] with the directory present only in second, it returned 200
  // resolved to an absent path under first. Accepted-but-misdirected, and this
  // contract's own line is that landing somewhere unexpected is worse than
  // refusing.
  //
  // So: candidates are gathered from EVERY binding first, and existence decides.
  const candidates = [];
  for (const base of roots) {
    let baseReal;
    try {
      baseReal = fs.realpathSync(base);
    } catch {
      continue;
    }
    const target = path.resolve(baseReal, rel);
    // Deepest EXISTING ancestor: the target legitimately may not exist yet (a
    // slice's feedback/ before anything was captured) and realpath throws on a
    // missing path. Walking up validates a not-yet-created directory without
    // accepting one that escapes.
    //
    // ABSENT AND BROKEN ARE DIFFERENT, and realpath alone cannot tell them
    // apart: it throws the same way for nothing-there and for a DANGLING
    // SYMLINK. The walk once stepped over a dangling link, settled on the root,
    // and called the path performable — then the link's outside target came
    // into existence and the stored path wrote OUTSIDE the bound root, because
    // containment had been decided while there was nothing to check. So the
    // walk may step over what does not exist, NEVER over what exists and
    // cannot be resolved: an lstat-present, realpath-failing component
    // (dangling link, link loop) is unverifiable at declaration, and the
    // contract assigns containment to declaration — refuse what cannot be
    // verified there.
    let probe = target,
      real = null,
      unverifiable = null;
    for (;;) {
      try {
        real = fs.realpathSync(probe);
        break;
      } catch {}
      let present = false;
      try {
        fs.lstatSync(probe);
        present = true;
      } catch {}
      if (present) {
        unverifiable = probe;
        break;
      }
      const up = path.dirname(probe);
      if (up === probe) break;
      probe = up;
    }
    if (unverifiable) {
      candidates.push({
        base: baseReal,
        path: target,
        exists: false,
        isDir: false,
        performable: false,
        blockedBy: unverifiable,
      });
      continue;
    }
    if (!real) continue;
    const rest = path.relative(probe, target);
    const resolved = rest ? path.join(real, rest) : real;
    if (resolved !== baseReal && !resolved.startsWith(baseReal + path.sep)) continue;
    // THE PROPERTY IS PERFORMABILITY, NOT THE FINAL COMPONENT. A capture target
    // is a place a consumer will `mkdir recursive` into, so EVERY existing
    // component of the resolved path must be a directory:
    //   - the target itself, if it exists (a regular file there was accepted and
    //     the consumer failed EEXIST), and
    //   - the deepest existing ANCESTOR when the target does not exist yet (a
    //     regular file there was ALSO accepted — same class, one level up — and
    //     the consumer failed ENOTDIR; the path can never become a directory).
    // Both are refusals AT DECLARATION so a consumer cannot inherit either.
    let stat = null;
    try {
      stat = fs.statSync(resolved);
    } catch {}
    const exists = !!stat,
      isDir = exists && stat.isDirectory();
    let ancIsDir = false;
    try {
      ancIsDir = fs.statSync(real).isDirectory();
    } catch {}
    const performable = exists ? isDir : ancIsDir;
    candidates.push({
      base: baseReal,
      path: resolved,
      exists,
      isDir,
      performable,
      blockedBy: performable ? null : exists ? resolved : real,
    });
  }
  if (!candidates.length) {
    return { ok: false, error: `'${rel}' resolves outside every location bound to '${kind}'` };
  }
  // An UNPERFORMABLE path is a refusal, not a candidate to skip — unless another
  // binding is genuinely performable, in which case existence/performability
  // decides exactly as it does between bindings generally. Skipping silently with
  // nothing better would land captures somewhere the caller did not name;
  // accepting the unperformable one hands the consumer a guaranteed failure.
  const blocked = candidates.filter((c) => !c.performable);
  if (blocked.length && !candidates.some((c) => c.performable)) {
    return {
      ok: false,
      error:
        `'${rel}' cannot be a capture target under '${kind}': ` +
        `'${blocked[0].blockedBy}' is not a directory or cannot be resolved — a capture target ` +
        `is a directory a consumer can verifiably write into, decided at declaration`,
    };
  }
  // DEDUPE BY RESOLVED PATH before counting ambiguity. Two bindings that resolve to
  // the SAME real location are one location: `[first, first]`, or two paths through
  // a symlink, are not a genuine choice. Two DISTINCT roots holding the same
  // relative target remain an honest refusal.
  const seen = new Set();
  const existing = candidates.filter((c) => {
    if (!c.isDir) return false;
    if (seen.has(c.path)) return false;
    seen.add(c.path);
    return true;
  });
  // AMBIGUOUS IS A REFUSAL, not a coin flip. If the same relative path exists
  // under two bindings there is no honest way to choose, and choosing silently is
  // the defect this whole function was rewritten for.
  if (existing.length > 1) {
    return {
      ok: false,
      error:
        `'${rel}' exists under ${existing.length} locations bound to '${kind}' ` +
        `(${existing.map((c) => c.base).join(", ")}) — declare a kind that binds one, or remove the ambiguity`,
    };
  }
  // Exactly one existing wins. None existing is the create-it-later case, and the
  // first PERFORMABLE binding is the deliberate choice there — stated rather than
  // incidental, and never a binding that cannot honour the declaration.
  const chosen = existing[0] ?? candidates.find((c) => c.performable);
  return { ok: true, root: kind, base: chosen.base, path: chosen.path, existed: chosen.exists };
}

// The declared capture target, or null. MODULE STATE — this runtime's own answer
// about itself, which is why the verb is reserved rather than substitutable.
let captureTarget = null;

const FILE_KINDS = {
  image: /\.(png|jpe?g|gif|webp|svg)$/i,
  video: /\.(mp4|mov|webm)$/i,
  audio: /\.(mp3|wav|m4a|flac)$/i,
  markdown: /\.(md|markdown)$/i,
  html: /\.html?$/i,
  text: /\.(txt|json|jsonl|yaml|yml|mjs|js|ts|css|py|sh|toml|csv)$/i,
};
const fileKind = (name) =>
  Object.entries(FILE_KINDS).find(([, re]) => re.test(name))?.[0] || "other";

function filesTree(dir) {
  const r = dir ? insideRoot(dir) : insideRoot(FILES_ROOT);
  if (!r || !fs.existsSync(r)) return null;
  const dirs = [],
    files = [];
  for (const name of fs.readdirSync(r).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(r, name);
    const real = insideRoot(full); // symlink resolving outside the root: omit
    if (!real) continue;
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) dirs.push({ name, path: full });
    else files.push({ name, path: full, size: st.size, mtime: st.mtimeMs, kind: fileKind(name) });
  }
  return { path: r, dirs, files };
}
function filesSearch(q) {
  const needle = q.toLowerCase(),
    hits = [];
  const seen = new Set(); // real paths already walked — symlink-cycle safety
  const walk = (dir, depth) => {
    if (hits.length >= 60 || depth > 6) return;
    const realDir = insideRoot(dir);
    if (!realDir || seen.has(realDir)) return;
    seen.add(realDir);
    let names;
    try {
      names = fs.readdirSync(realDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(realDir, name);
      if (!insideRoot(full)) continue; // escaping symlink: omit
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full, depth + 1);
      else if (name.toLowerCase().includes(needle))
        hits.push({ name, path: full, kind: fileKind(name) });
    }
  };
  walk(FILES_ROOT, 0);
  return hits.slice(0, 60);
}

// ---- HTTP ------------------------------------------------------------------
// >>> API ROUTING SURFACE — every /api mention in this file lives between these
// two markers, enforced by routingSurfaceViolations() in app/verbs.mjs and the
// reserved-verbs tests. A mention outside the fence fails the suite.
//
// THE FENCE CONTAINS DATA, NOT DISPATCH — THIS FILE DOES NOT ROUTE AT ALL. Any
// trusted region (a spelling list, a fenced file region, a dispatcher body) is
// one special case away from wrong, because the next raw arm can move inside
// it. So the fence holds two constants and the table — nothing
// executable with unbounded reach. Code inside a handler runs only AFTER its
// row matched, bounded by the row that registered it, and handlers receive
// { searchParams, verb, rest } — never a pathname.
//
// ROUTING lives in matchApi (app/verbs.mjs), the one place a pathname meets
// this table. handleRequest hands over the raw URL and receives a table
// index; the pathname is OUT OF SCOPE downstream by construction, so "a
// route cannot serve without a row" is a fact about the data flow. The
// guards in test/reserved-verbs.test.mjs fail if a change puts a pathname back downstream.
//
// ONE STRUCTURE, TWO READERS: this table is what routing consults at request
// time AND what `runtime.routes` and classification enumerate, so enumeration
// cannot be opt-in. A registration call beside the handler would be only a
// convention: a raw handler that skipped it would serve live while the
// classifier stayed blind.
//
// ADD A ROUTE BY ADDING A ROW, then classify the verb in app/verbs.mjs.
// A verb ending in `/` is a PREFIX, per the shared grammar (verbMatches).
const CONTRACT_VERB = "/api/contract";
// WHO A REQUEST NAMES: the identity header's value on THIS request, as an id. The one reading of that header: GET /api/context
// and focus attribution both use it, so they name the same person. A deployment sets it from its own verified actor and
// strips any copy a client sends (the same seam focus.by uses). Header values are bytes, so an id that isn't plain ASCII arrives
// percent-encoded and is decoded here. Anything that can't be an id (bad encoding, control characters, over 160 characters, blank)
// names no one: null, never a guess.
// 160: the longest person id Core names (its host sends no longer one), so a valid Core person is never dropped here.
const PERSON_ID_MAX = 160;
function namedPerson(headers) {
  if (!IDENTITY_HEADER) return null;
  const raw = headers[IDENTITY_HEADER];
  if (typeof raw !== "string") return null;
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // A control character anywhere (U+0000-U+001F, U+007F) names no one, checked BEFORE trimming: "%0Amaya" is never "maya".
  for (const ch of id) {
    const code = ch.codePointAt(0);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  id = id.trim();
  return id && id.length <= PERSON_ID_MAX ? id : null;
}
const API_ROUTES = [
  // Who is this app being shown to? Only what the deployment's identity header says, read per request and never cached:
  // person null with source "host" is "configured, but this request named no one"; source "none" is "this runtime has no
  // identity source". It names; it grants nothing (contract/runtime-api.md, context).
  {
    verb: "/api/context",
    handler: async (ctx, res) => {
      if (ctx.method !== "GET") {
        res.writeHead(405, {
          "content-type": "application/json",
          allow: "GET",
          "cache-control": "no-store",
        });
        return res.end(JSON.stringify({ ok: false, error: "context is a read: GET it" }));
      }
      const id = namedPerson(ctx.headers);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(
        JSON.stringify({
          ok: true,
          person: id ? { id } : null,
          source: IDENTITY_HEADER ? "host" : "none",
        }),
      );
    },
  },
  {
    verb: "/api/focus",
    handler: async (ctx, res) => {
      if (ctx.method === "POST") {
        const raw = await ctx.readBody();
        let patch;
        try {
          patch = JSON.parse(raw || "null");
        } catch (e) {
          return sendJson(res, 400, {
            ok: false,
            error: `focus write is not valid JSON: ${e.message}`,
          });
        }
        // Read at call time from THIS request. A header on one request says nothing
        // about the next one. Read through namedPerson, as GET /api/context reads it, so focus.by
        // and an app's context name the same person for every id (percent-decoded; not an id: null).
        const result = writeFocus(patch, namedPerson(ctx.headers));
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      // The read the record never had. `?since=` is the change-signal contract,
      // not a second polling mechanism — see contract/change-signal.md.
      const since = ctx.searchParams.get("since");
      const marker = focusMarker();
      return sendJson(res, 200, {
        ok: true,
        changed: since === null || since !== marker,
        marker,
        focus: focusRecord,
      });
    },
  },
  {
    verb: "/api/drive",
    handler: async (ctx, res) => {
      if (ctx.method === "POST") {
        const raw = await ctx.readBody();
        let body;
        try {
          body = JSON.parse(raw || "null");
        } catch (e) {
          return sendJson(res, 400, {
            ok: false,
            error: `drive op is not valid JSON: ${e.message}`,
          });
        }
        // `surface` is the ADDRESS envelope, reserved like `gen`/`at`; the rest is
        // opaque intent for that surface.
        const { surface, ...op } =
          body && typeof body === "object" && !Array.isArray(body) ? body : { surface: null };
        const result = writeDrive(surface, op);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      // The surface polls its OWN slot, addressed by ?surface=<id>. Same `?since=`
      // shape as the change signal and focus. `?applied=<gen>` is the settle-ack:
      // the surface reports the highest generation it has APPLIED, and the runtime
      // exposes it as `appliedGen` so a poster can await appliedGen >= its own gen
      // before the next op. POST returns on RECORD; this is how apply is observed.
      const surface = ctx.searchParams.get("surface");
      if (typeof surface !== "string" || !surface.trim()) {
        return sendJson(res, 400, {
          ok: false,
          error: "GET /api/drive must name ?surface=<id> — ops are per-surface",
        });
      }
      const slot = driveSlot(surface);
      slot.reads += 1;
      driveReads += 1;
      // AN ACK MUST BE A GENERATION ACTUALLY RECORDED FOR THIS SURFACE — MEMBERSHIP,
      // not merely monotonic and below the latest gen. `gen` is global, so
      // bounding by the surface's own latest gen would still admit a FOREIGN gen:
      // A=1, B=2, A=3 leaves A's recorded set {1,3}, and 2 <= 3. So the ack must be
      // IN A's recorded set and forward of the watermark; a future gen (never recorded) and a foreign gen
      // (recorded for another surface) are both refused. Once acked, generations
      // at or below the watermark are pruned — monotonicity keeps them un-ackable.
      const applied = Number(ctx.searchParams.get("applied"));
      if (Number.isInteger(applied) && applied > slot.appliedGen && slot.recorded.has(applied)) {
        slot.appliedGen = applied;
        for (const g of slot.recorded) if (g <= slot.appliedGen) slot.recorded.delete(g);
      }
      const since = ctx.searchParams.get("since");
      const marker = driveMarker(slot);
      return sendJson(res, 200, {
        ok: true,
        surface,
        changed: since === null || since !== marker,
        marker,
        op: slot.op,
        appliedGen: slot.appliedGen,
      });
    },
  },
  {
    verb: "/api/capture-target",
    handler: async (ctx, res) => {
      if (ctx.method === "POST") {
        const raw = await ctx.readBody();
        let body;
        try {
          body = JSON.parse(raw || "null");
        } catch (e) {
          return sendJson(res, 400, {
            ok: false,
            error: `capture-target is not valid JSON: ${e.message}`,
          });
        }
        // null withdraws it. A surface that navigates away from a capturable
        // screen should be able to say so.
        if (body === null || body?.root === null) {
          captureTarget = null;
          return sendJson(res, 200, { ok: true, target: null });
        }
        if (typeof body?.root !== "string" || !body.root) {
          return sendJson(res, 400, {
            ok: false,
            error: "capture-target names no root KIND — send { root, path }",
          });
        }
        // REFUSED AT DECLARATION, not at write time. A target that cannot be
        // expressed unsafely cannot be inherited unsafely by whatever captures.
        const r2 = resolveInRoot(body.root, body.path);
        if (!r2.ok) return sendJson(res, 400, { ok: false, error: r2.error });
        captureTarget = {
          root: r2.root,
          path: r2.path,
          declaredPath: body.path,
          at: new Date().toISOString(),
        };
        return sendJson(res, 200, { ok: true, target: captureTarget });
      }
      return sendJson(res, 200, { ok: true, target: captureTarget });
    },
  },
  {
    verb: "/api/annotations",
    handler: async (ctx, res) => {
      if (ctx.method === "POST") {
        const raw = await ctx.readBody();
        let body;
        try {
          body = JSON.parse(raw || "null");
        } catch (e) {
          return sendJson(res, 400, {
            ok: false,
            error: `annotations write is not valid JSON: ${e.message}`,
          });
        }
        const scope = typeof body?.scope === "string" && body.scope ? body.scope : null;
        if (!scope)
          return sendJson(res, 400, {
            ok: false,
            error: "annotations write names no scope — send { scope, records }",
          });
        if (!Array.isArray(body?.records))
          return sendJson(res, 400, {
            ok: false,
            error: "annotations write has no records array — send { scope, records }",
          });
        annotations.set(scope, body.records);
        annotationWrites += 1;
        try {
          persistAnnotations();
        } catch (e) {
          return sendJson(res, 500, {
            ok: false,
            error: `annotations could not be persisted: ${e.message}`,
          });
        }
        return sendJson(res, 200, { ok: true, scope, records: body.records });
      }
      // Read is scoped. Without a scope this answers an EMPTY set rather than
      // every scope on the box: a caller that forgot the parameter would otherwise
      // receive another surface's marks and render them over this one.
      const scope = ctx.searchParams.get("scope");
      return sendJson(res, 200, {
        ok: true,
        scope: scope || null,
        records: scope ? annotations.get(scope) || [] : [],
      });
    },
  },
  {
    verb: CONTRACT_VERB,
    handler: (ctx, res) => {
      return sendJson(res, 200, {
        contractVersion: CONTRACT_VERSION,
        // VERSION IS READ, NEVER TYPED. A runtime that states its own version from a
        // literal is a runtime that will state the wrong one the first time it ships
        // without someone remembering to edit it — and it is stated here precisely so
        // consumers can act on it, which makes a stale value worse than none. Read
        // from the package this file is part of; null if that cannot be read, because
        // "I do not know" is an answer and a guess is not.
        runtime: {
          name: "openrig-studio",
          version: SDK_VERSION,
          flavor: MODE === "demo" ? "reference-fixture" : "workspace",
          boot: BOOT_ID,
          // THE SERVING TABLE ITSELF, enumerated. Not observed, not registered,
          // not approximated: the same rows dispatch walks on every request. A
          // test compares this against the classification, so a route that
          // exists but is unclassified is caught by the runtime's own account —
          // and a route cannot exist without a row, because dispatch only
          // consults rows.
          routes: API_ROUTES.map((r) => r.verb).sort(),
        },
        capabilities: CAPABILITIES,
        // Inspectable without posting: an agent can ask whether anything is
        // listening before it drives, rather than learning from a no-op.
        drive: {
          listening: driveReads > 0,
          reads: driveReads,
          ops: driveSeq,
          surfaces: driveSlots.size,
        },
        // WHICH KIND OF `by` THIS RUNTIME PRODUCES. focus.md tells a consumer not
        // to build a trust decision on `by` without knowing which kind of runtime
        // made it — and until now there was no way to ask. The header NAME is
        // reported, not any value: a consumer needs to know attribution is
        // verified, not who by.
        focus: {
          attribution: IDENTITY_HEADER ? "verified" : "caller-declared",
          identityHeader: IDENTITY_HEADER,
        },
        // MEASURED, not declared. "session only" and "persisted" are two different
        // promises to whoever just drew a mark, and a consumer should be able to
        // tell which one it got without drawing one and restarting to find out.
        // WHAT IS DECLARED AND WHAT COULD BE. `roots` lists the kinds this box
        // bound, so an app can see whether the kind it needs exists before
        // declaring — and an operator can see why a declaration was refused.
        // NOTHING CONSUMES `target` YET: the capture action is not in this
        // runtime. Reported so the seam is observable rather than inert.
        capture: {
          target: captureTarget,
          roots: Object.keys(BOUND_ROOTS).sort(),
          consumedBy: null,
        },
        annotations: {
          persistence: ANNOTATIONS_FILE ? "file" : "memory",
          scopes: annotations.size,
          writes: annotationWrites,
        },
        manifest: manifestReport(),
      });
    },
  },
  {
    verb: "/api/factory/state",
    handler: (ctx, res) => {
      markWatched(true);
      sendJson(res, 200, factoryState());
    },
  },
  {
    verb: "/api/events",
    handler: (ctx, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`: connected\n\n`);
      sseClients.add(res);
      markWatched();
      ctx.onClose(() => {
        sseClients.delete(res);
        if (sseClients.size === 0) presenceUnknownUntil = Date.now() + RECONNECT_FOR;
        markWatched();
      });
      return;
    },
  },
  {
    verb: "/api/files/tree",
    handler: (ctx, res) => {
      const t = filesTree(ctx.searchParams.get("dir"));
      return t
        ? sendJson(res, 200, { ok: true, ...t })
        : sendJson(res, 400, {
            ok: false,
            error:
              "path outside the files root — files verbs are pinned to the runtime's files-root",
          });
    },
  },
  {
    verb: "/api/files/read",
    handler: (ctx, res) => {
      const r = insideRoot(ctx.searchParams.get("path") || "");
      if (!r || !fs.existsSync(r) || fs.statSync(r).isDirectory())
        return sendJson(res, 404, { ok: false, error: "not found or outside the files root" });
      const kind = fileKind(r);
      if (
        ["markdown", "text", "html"].includes(kind) ||
        (kind === "other" && fs.statSync(r).size < 512 * 1024)
      )
        return sendJson(res, 200, {
          ok: true,
          kind: kind === "other" ? "text" : kind,
          content: fs.readFileSync(r, "utf8"),
          mtime: fs.statSync(r).mtimeMs,
        });
      return sendJson(res, 200, {
        ok: true,
        kind,
        raw: "/api/files/raw?path=" + encodeURIComponent(r),
        mtime: fs.statSync(r).mtimeMs,
      });
    },
  },
  {
    verb: "/api/files/raw",
    handler: (ctx, res) => {
      // Errors are 4xx JSON { ok:false, error } per runtime-api; only a REGULAR
      // FILE is served as bytes. A directory passes existsSync, so checking only
      // existence would write 200 headers and then fail mid-stream. The decision
      // is made BEFORE any status is written.
      const r = insideRoot(ctx.searchParams.get("path") || "");
      let st = null;
      if (r) {
        try {
          st = fs.statSync(r);
        } catch {}
      }
      if (!r || !st || !st.isFile()) {
        return sendJson(res, 404, {
          ok: false,
          error: "raw file not found, not a regular file, or outside the files root",
        });
      }
      res.writeHead(200, {
        "content-type": TYPES[path.extname(r).toLowerCase()] || "application/octet-stream",
        "content-length": st.size,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...rawSandbox(r),
      });
      return res.pipeFrom(fs.createReadStream(r));
    },
  },
  {
    verb: "/api/files/search",
    handler: (ctx, res) => {
      const q = (ctx.searchParams.get("q") || "").trim();
      return sendJson(res, 200, { ok: true, hits: q.length < 2 ? [] : filesSearch(q) });
    },
  },
];
// <<< API ROUTING SURFACE

const handleRequest = async (req, res) => {
  // A live activation may have just swapped the composition this runtime reads its manifest through (the Studio's
  // tools/runtime-extensions.mjs). The same integrity check the timer runs, made first, so no request is answered from
  // the composition that was replaced.
  integrityCheck();
  // THE RAW REQUEST IS CONFINED TO THIS ADAPTER. `req` — and therefore its
  // `url` in ANY spelling (`req.url`, `req["url"]`, destructuring, aliasing) — is
  // referenced only to route and to build the handler context, and is NEVER
  // handed to a handler. Response-capable handler code receives `ctx`, which
  // carries method / headers / searchParams / verb / rest and body-and-close
  // accessors but NO url and NO req, so a path special-case downstream has
  // nothing to branch on — a data-flow boundary, not a spelling. The
  // req-confinement guard in reserved-verbs.test.mjs asserts `req` appears
  // nowhere but here (counting the literal `req.url` would miss a property-access
  // spelling). The api branch holds no pathname, and the resolver returns data,
  // not authority. Read the guards in test/reserved-verbs.test.mjs before simplifying it.
  const decision = routeRequest(req.url, `http://127.0.0.1:${PORT}`, API_ROUTES);
  if (decision.api) {
    const m = decision.api;
    const row = API_ROUTES[m.index];
    try {
      // TABLE MEMBERSHIP IS THE ONLY DOOR TO A HANDLER, and 404 is the only
      // status the miss branch can have: the resolver returns an index and a
      // body object — data — never a closure and never a status.
      if (row) {
        // `ctx` is the request-side surface (app/handler-context.mjs): only data
        // and callbacks the runtime owns, never the native request or an emitter.
        const ctx = makeCtx(
          req,
          { searchParams: m.searchParams, verb: row.verb, rest: m.rest },
          readBody,
          res,
        );
        // A RESPONSE FACADE, not the raw `res`. Node's ServerResponse
        // back-references the request (`res.req`, the socket), so handing
        // handlers `res` would let an ordinary handler read the url. The facade gives
        // ONLY the response methods handlers use and hands no native object —
        // response or request — into handler-controlled code in ANY direction
        // (see app/response-facade.mjs). sendJson(facade, …) works (writeHead +
        // end); files/raw streams via facade.pipeFrom, which PULLS from its
        // source rather than handing the source `res`.
        await row.handler(ctx, makeResFacade(res));
      } else sendJson(res, 404, m.notFound);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e.message || e) });
    }
    return;
  }
  const u = decision.static.url;
  // Every page this runtime serves (the shell, each app's surface, a consumer's pages) acts as the owner when it's used,
  // so only this Studio's own pages may frame one: another site can't put it in a frame of its own and trick clicks into
  // it. Set once here, for every static answer.
  res.setHeader("content-security-policy", "frame-ancestors 'self'");
  res.setHeader("x-frame-options", "SAMEORIGIN");

  // the manifest is served as its VALIDATED projection, not the raw file —
  // this is where "invalid rows are excluded from the served rail" is true.
  // The raw file stays on disk for editing; consumers see valid rows only,
  // and the validation report lives at /api/contract.
  if (u.pathname === "/surfaces.json") {
    const doc =
      packageSource.result.doc && typeof packageSource.result.doc === "object"
        ? packageSource.result.doc
        : {};
    // A consumer may contribute the SEAT ROSTER the same way it contributes
    // surfaces. Previously only `surfaces` was overridden, so the package
    // document's own roster reached every install and a consumer's declared
    // seats were read by nothing — no warning, no error, nothing at
    // /api/contract. A plausible declaration that did exactly nothing, which
    // is worse than an unsupported one. The sidebar is the product thesis, so
    // a fixture seat sitting in that panel on a real box is the same lie as a
    // fixture rig on the floor.
    // Resolved by servedSeats() rather than inline, so the document the shell
    // reads and the report at /api/contract can never disagree about whose
    // roster is live. They were computed in two places; a report that describes
    // something the runtime is not doing is the failure mode this codebase
    // keeps paying for, and two copies of one rule is how you get there.
    const live = servedSeats();
    const seats =
      live.source === "consumer"
        ? { chatSeats: live.rows, ...(live.from ? { chatSeatsFrom: live.from } : {}) }
        : {};
    const chatPort =
      live.source === "consumer" && live.chatLocalPort !== undefined
        ? { chatLocalPort: live.chatLocalPort }
        : {};
    // A box may introduce itself to whoever opens it. Consumer-declared, never
    // shipped: this runtime goes to every box and knows none of their seat
    // names, so a welcome written into a surface would be the bespoke lineage
    // that keeps having to be removed from apps. Carried, not interpreted.
    const consumerDoc = consumerSource?.result?.doc;
    const welcome =
      consumerDoc && typeof consumerDoc.welcome === "object" && consumerDoc.welcome
        ? { welcome: consumerDoc.welcome }
        : {};
    return sendJson(res, 200, {
      ...doc,
      ...seats,
      ...chatPort,
      ...welcome,
      surfaces: mergedSurfaces().rows,
    });
  }

  // static: shell.html at /, surfaces + assets from the app dir — and, when a
  // consumer overlay is configured, from the consumer's dir FIRST so that a row
  // and its page cannot disagree about which file wins.
  //
  // Containment is enforced on the REAL path for both roots. The overlay is a
  // new file-serving root, and a new root that skips the containment the files
  // verbs already have would be the one place traversal works.
  const rel = (u.pathname === "/" ? "shell.html" : u.pathname).replace(/^\/+/, "");
  // Resolve `sub` under `root`, refusing anything that escapes it. Containment
  // is checked on the REAL path, so a symlink inside the root that points out
  // of it is refused rather than followed.
  const within = (root, sub) => {
    const candidate = path.join(root, path.normalize(sub));
    let real, realRoot;
    try {
      real = fs.realpathSync(candidate);
      realRoot = fs.realpathSync(root);
    } catch {
      return null;
    }
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    if (fs.statSync(real).isDirectory()) return null;
    return real;
  };

  // Which source owns this URL is decided by the VALIDATED, MERGED rows — not
  // by which directory happens to contain a matching file.
  //
  // Serving the overlay path-first made it a public static root: any file under
  // it answered /surfaces/<name> whether or not a row registered it, so an
  // unregistered consumer file silently outranked a registered package page and
  // an unrelated file in that directory was published. It also let row
  // ownership and page ownership disagree, which is exactly what the id-based,
  // warned shadow semantics exist to prevent.
  const ownedBy = OVERLAY_DIR ? mergedSurfaces().owner.get(u.pathname) : undefined;

  if (ownedBy === "consumer") {
    const file = within(OVERLAY_DIR, rel.slice("surfaces/".length));
    if (!file) {
      // NO fallback to the package's page. A registered consumer row whose page is
      // missing must fail as itself — quietly serving the package's bytes
      // under the consumer's row would be a lie about what is being served.
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end(
        `not found: ${u.pathname}\n` +
          `a consumer surface is registered for this path but its page is missing from ${OVERLAY_DIR}\n` +
          `(the package's page is NOT substituted — registration and file must agree)`,
      );
    }
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    return res.end(fs.readFileSync(file));
  }

  // With the seam active, an UNDECLARED file under /surfaces/ is unreachable.
  // Rejecting a contaminated ROW while still serving its PAGE would leave the
  // artifact half-published: off the rail but fetchable by anyone who knows the
  // name, which is how a "removed" surface keeps working. It is warned in the
  // manifest report, so it is visible rather than merely absent.
  //
  // Restricted to /surfaces/ deliberately: the shell and package assets resolve
  // as they always have, and with no overlay configured nothing here changes.
  if (OVERLAY_DIR && rel.startsWith("surfaces/") && ownedBy === undefined) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end(
      `not found: ${u.pathname}\n` +
        `no declared surface claims this path — the runtime serves only the SDK's own declared ` +
        `surfaces plus your overlay-declared ones\n` +
        `(if this file is in the installed package, it is undeclared content; see manifest.warnings ` +
        `at ${CONTRACT_VERB})`,
    );
  }

  // Everything else — the shell, package surfaces, package assets — resolves
  // inside the package exactly as it did before the seam existed.
  const file = within(HERE, rel);
  if (!file) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end(
      `not found: ${u.pathname}\n(surfaces live under /surfaces/, contract meta at ${CONTRACT_VERB})`,
    );
  }
  res.writeHead(200, {
    "content-type": TYPES[path.extname(file)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  res.end(fs.readFileSync(file));
};

// ---- init: everything above is declarations -------------------------------
// Ordering here is a correctness property, not a style preference. This block
// sits after EVERY module binding, so startup cannot land in a temporal dead
// zone no matter what these statements grow to touch later. Being last is NOT
// the same as being after everything you touch: a boot-time statement once sat
// in an init block that was "at the bottom" of the declarations it happened to
// know about while `handleRequest` was declared beneath it, and died in that
// binding's dead zone.
//
// THE PROPERTY IS JUDGED BY THE EVALUATOR, not by a scan of this text: the
// init-eval guard in test/runtime-redeploy.test.mjs spawns this module and
// asserts it evaluates, and its controls prove every historical TDZ spelling
// refuses to. Four static analyzers each missed the next spelling; the
// position discipline in this comment is convention, the guarantee lives with
// the judge.
//
// The weaker arrangement — init partway down, "safe" because the current call
// graph happens not to reach the later bindings — is a temporal dead zone
// waiting for the next edit. Hoisting the one binding that trips only moves the
// tripwire; the position is what makes it safe. Add new startup work HERE, not
// next to the function it calls.
watchForChanges();
loadManifest();
markWatched(); // startup leaves time for existing pages to reconnect
setInterval(integrityCheck, 1000).unref?.();
setInterval(() => {
  markWatched();
  for (const res of sseClients) {
    try {
      res.write(`: heartbeat\n\n`);
    } catch {}
  }
}, 25000).unref();
// Marks written by a previous run of this file-backed runtime. Omitting this call
// is not a visible failure: writing works, the board looks healthy, and the loss
// only appears on the next restart. A test restarts the runtime rather than
// reading back within one process, because a write and a read in the same process
// are both served by the in-memory map and agree with each other whether or not
// this line exists.
loadAnnotations();

// No boot-time walk registers routes any more: `runtime.routes` enumerates the
// dispatch table directly, so the set is complete the moment the module loads.

// --port 0 lets the OS choose; the line below reports the port actually bound.
const server = http.createServer(handleRequest).listen(PORT, "127.0.0.1", () => {
  console.log(
    `openrig studio runtime: http://127.0.0.1:${server.address().port}/  (contract v${CONTRACT_VERSION})`,
  );
  console.log(`fixtures: ${FIXTURES}`);
  const report = manifestReport();
  if (OVERLAY_DIR)
    console.log(
      `consumer surfaces: ${OVERLAY_DIR} (repo-owned; nothing is written into the package)`,
    );
  if (report.errors.length)
    console.error(
      `manifest has ${report.errors.length} error(s) — serving ${report.surfaces} valid surface(s); see ${CONTRACT_VERB}`,
    );
});
