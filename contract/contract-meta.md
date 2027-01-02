# Contract meta — versioning, stability, and how to read this contract

contractVersion: 1.0

This directory IS the openrig studio SDK contract **for building a surface**. If
you are a coding agent building one: read the four core documents below plus
`surface-row.schema.json`, then build. Nothing outside this directory and the
running runtime is required to write a surface that loads in the shell.

**Installing and running an APP is a wider job than writing a surface**, and it
is described in `app-manifest.md` plus `app-manifest.schema.json`. An app that
brings its own backend needs a way to declare that backend, the directories it
reads, the processes it depends on and the verbs it calls; that shape is now
contract, field by field, with stability marks like everything else here.

**It is specified ahead of the tools in two places, and those are named rather
than left to be discovered** — see *Conformance* at the bottom of
`app-manifest.md` for exactly which parts `tools/` implements today and how the
transition converges. A contract that overstates its own implementation is the
defect this document was written to stop repeating: it previously claimed
nothing outside this directory was required, which was true when the SDK only
served surfaces and false the moment apps had backends.

## The documents

Building a **surface** needs the first four. The rest are read when you need what
they describe, and a surface that needs none of them is not missing anything:
shipping an **app** — a surface plus a backend — needs `app-manifest.md`,
adopting live refresh needs `change-signal.md`, and reporting what the user is
looking at needs `focus.md`.

| Document | What it defines |
|---|---|
| `contract-meta.md` (this file) | Version, stability classes, what counts as breaking |
| `manifest.md` | The surface manifest: how a surface registers |
| `shell-protocol.md` | The shell runtime: lifecycle, URL rules, the postMessage API |
| `runtime-api.md` | The HTTP verb set: routes, shapes, failure semantics |
| `release.md` | Component artifacts, installation, preservation and upgrade state |
| `app-manifest.md` | Installing an app: `app.json`, `provider.json`, `studio.json` |
| `server-hooks.md` | Who may use a Studio: the loopback default and the admission, shell, place and child hooks; project apps on their own listener |
| `change-signal.md` | Markers, DATA-vs-CODE refresh, and state that survives a reload |
| `focus.md` | What the user is looking at, and how an agent reads it |
| `drive.md` | How an agent operates a surface the user already has open |
| `annotations.md` | Marking up any surface from the shell, and the sub-context a surface may declare |
| `signed-pass.md` | Signed-pass sign-in: the pass, the session statements, the stream codes, and the verifier every door and Studio share |
| `pass-admission.md` | **provisional.** A server-hooks admission on the signed pass: the verdict, the refusal answers, the header rewrite and the people binder a Studio host loads in both processes |

Two schemas sit beside them: `surface-row.schema.json` for a manifest row, and
`app-manifest.schema.json` for `app.json`.

## Discovering the contract at runtime

`GET /api/contract` returns:

```json
{
  "contractVersion": "1.0",
  "runtime": { "name": "openrig-studio", "version": "<this runtime package's version, or null>", "flavor": "reference-fixture", "boot": "<opaque id, stable for this process>", "routes": ["/api/contract", "…"] },
  "capabilities": ["contract.meta", "observe.factory-state", "stream.events", "files.read",
                   "shell.protocol", "focus.read", "focus.write", "context.read", "drive.read", "drive.write",
                   "annotations.read", "annotations.write", "capture.target"],
  "drive": { "listening": false, "reads": 0, "ops": 0, "surfaces": 0 },
  "focus": { "attribution": "caller-declared", "identityHeader": null },
  "annotations": { "persistence": "memory", "scopes": 0, "writes": 0 },
  "capture": { "target": null, "roots": ["feedback"], "consumedBy": null },
  "manifest": {
    "ok": true, "errors": [], "warnings": [], "surfaces": 1,
    "seats": { "count": 1, "source": "package", "attachable": false },
    "state": "ok",
    "lastLoadedAt": "<ISO timestamp of the last successful load>",
    "reloads": 1,
    "recoveries": 0,
    "lastRecoveryAt": null,
    "integrityReloads": 0,
    "lastIntegrityReloadAt": null,
    "consumer": null
  }
}
```

- `contractVersion` — the version of this contract the runtime implements.
- `capabilities` — which contract namespaces this runtime serves. Check before use.
- `runtime.version` — the runtime **package's** own version, or `null` when it cannot
  be determined. **Informational only.**

  **DO NOT MAKE A COMPATIBILITY DECISION ON IT.** That is what `capabilities` and
  `contractVersion` are for, and they answer the question this field looks like it
  answers: *can this runtime serve me?* A package version cannot — a runtime that
  is not this package has a version too, and it means something else entirely.
  This is stated because a version number is the thing a consumer reaches for, and
  reaching for it here produces a check that passes on the reference runtime and
  refuses every other implementation of the same contract.

  What it is *for*: telling a human, or a log, or a bug report **which build is
  running** — a question nothing could answer over HTTP before, so consumers on
  the box read the package manifest and consumers off it guessed. It exists
  because this contract already tells you not to write a version in prose and to
  read it from the thing itself; a remote consumer had no way to do that.

  **It identifies the PACKAGE, not the bytes being served.** A consumer that
  patches its installed copy — a real and disciplined practice when the patch is a
  committed file re-applied on install — still reports the unpatched version, because
  that is what the manifest says. So `runtime.version` narrows *which release* you
  are looking at; it does not prove the files match it. When a bug report matters,
  ask whether the install is patched as well.

  **It is READ, never typed** — the reference runtime resolves it from the
  `package.json` it ships beside, at boot. `null` is a real answer and means *not
  known*; a runtime that states a version it was told rather than one it read will
  eventually state the wrong one, and a wrong version is worse than an absent one
  precisely because it is stated to be acted on.

- `runtime.routes` — the `/api` verbs this runtime **actually serves**: the
  dispatch table itself, enumerated. The same rows request dispatch consults are
  what this field reports, so a route cannot serve without appearing here — the
  claim holds by construction, not by registration. (An earlier design had arms
  *register* themselves on match; a handler that skipped registration served live
  while this field stayed silent, which made this exact sentence false.)
  Informational, and it exists so a consumer (or a test) can ask what is served
  instead of inferring it: a list maintained separately from the routing table
  drifts from it, and the drift is silent in the direction that matters — a verb
  that exists and is unclassified is routed away from the runtime that
  implements it.

- `runtime.boot` — an opaque id, **stable for the life of this process and different
  after a restart**. It is how a surface knows its own CODE changed: a studio copies
  surfaces into its runtime directory at boot, so edited source only reaches the
  browser after a restart. Watching a file announces a change the page cannot yet
  see; watching this announces the moment new code became servable. Latch it on your
  FIRST reading, successful or not, and reload when it CHANGES. See
  `change-signal.md`.
- `manifest` — the live validation report for `surfaces.json` (see `manifest.md`).
  `surfaces` is the count of valid rows currently served; it changes as the
  manifest changes.

`manifest.consumer` is `null` above because that example is a zero-config
runtime. With an overlay configured, `manifest.consumer` is populated:

```json
{
  "dir": "<the overlay directory this runtime resolved, absolute>",
  "surfaces": 1,
  "state": "ok",
  "lastLoadedAt": "<ISO timestamp of the last successful load>",
  "reloads": 1,
  "recoveries": 0,
  "lastRecoveryAt": null,
  "integrityReloads": 0,
  "lastIntegrityReloadAt": null
}
```

Field semantics are in `manifest.md`. The block is shown here as well as
described there because the shape is what a caller matches on, and a shape
documented only in prose is a shape nothing can check: this example is asserted
against a live overlay-configured runtime by the suite, so a field added to or
removed from that block fails a test rather than shipping unpromised. That is not
hypothetical — `dir` shipped, was asserted by two tests, and was documented
nowhere, because the drift guard compared only the TOP-LEVEL `manifest` keys
against an example whose `consumer` was `null`.

This endpoint is the first thing to read against a live runtime.

## Stability classes

Every route, field, and message type in this contract carries one of:

- **stable** — changes only additively within a major contract version. Removal or
  rename requires a major version bump with a deprecation note.
- **provisional** — may change with a minor bump. Usable, but re-check on
  version changes. Marked in-line wherever it appears.
- **runtime-internal** — exists in a runtime but is NOT contract. Do not build
  on it. Listed in `runtime-api.md` so you are warned at the point of
  temptation.

## What counts as a breaking change

- Removing or renaming a route, response field, manifest field, or postMessage type.
- Changing a response shape non-additively.
- Changing an error or conflict contract.
- Changing URL-resolution or surface-lifecycle semantics.

Additive fields and new routes are non-breaking. Breaking changes move
`contractVersion` and are named in a changelog entry.

### Changelog

- **1.0 — shared facilities after admission (BREAKING).** The stable signed-pass contract no longer requires
  enumerated `access` and `workspace` claims. They are optional string labels, returned as `null` when absent or
  non-string. The verifier retires `workspace access missing` and `workspace authorization missing`.
  The door's people-list response now includes every admitted role; `role` is optional rather than a required
  `owner`/`collaborator` enum. The local `not_for_reviewers` refusal is retired. See `signed-pass.md` for the full
  shape and migration note. These stable shape and error changes require the major contract bump from 0.1 to 1.0;
  the package version remains independent.

- **Drive per-surface delivery (BREAKING).** `POST /api/drive` now
  requires a `surface` field and refuses an unaddressed op with `400`; `GET
  /api/drive` requires `?surface=<id>`. Previously one global channel delivered
  every op to every polling surface, including `play`/`export`/`delete` side
  effects on backgrounded-but-alive surfaces. Additive in the same revision (not
  breaking): the `surface` and `appliedGen` response fields, and the settle-ack
  `?applied=` poll parameter. See `drive.md`.

## How a surface should decide compatibility

Check two things at boot, in this order:

1. **Capabilities**: every namespace you use appears in `capabilities`. A
   missing capability means this runtime cannot serve you — fail with a
   visible message.
2. **Version**: parse `contractVersion` as `major.minor`. Within the same
   major version, minor bumps are additive for **stable**-marked items — a
   surface built on stable items of 0.1 keeps working on 0.2. A **major**
   change may break you: fail visibly rather than guessing.

Exact-match checks (`contractVersion !== "0.1"`) are safe but over-strict:
they refuse runtimes that are contractually guaranteed to work. Prefer
same-major + capabilities-present. Surfaces using **provisional** items
should re-check them on any version change, including minor.

## Design stance (why this contract is shaped this way)

- **This contract is the boundary.** The runtime may internally consult other
  systems; surfaces talk only to this API. Anything a surface needs from the
  wider system arrives through a versioned verb here — never by reaching
  around the runtime. A surface that routes around the boundary is out of
  contract by definition.
- **Declared-independent.** The shapes here are designed and owned by this
  contract; they are not mirrors of any other system's API. Backing systems
  can change without this contract changing.
- **Honest failure.** When something is wrong it must look wrong: degraded
  states are named in responses, malformed manifests are reported at
  `/api/contract`, and nothing silently pretends health.
- **No credential ever appears in a contract response.** Auth state, tokens,
  key paths, fingerprints — none of it crosses this boundary.
