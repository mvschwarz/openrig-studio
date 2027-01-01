# The runtime API — HTTP verbs, shapes, failure semantics

contractVersion: 1.0

Base: the runtime's own origin (default `http://127.0.0.1:8890`). All routes
are GET unless noted. Start every integration by reading `GET /api/contract`
(shape in `contract-meta.md`) and checking `capabilities`.

### Proving a verb: use a SINGLE-PROVIDER composition (stable method)

**A multi-provider studio masks the failure this rule exists for.** With several
providers installed, a verb the compositor routes away still finds *something* that
answers, and the surface looks healthy. With one provider, a reserved verb that was
not reserved goes to the only provider present, which never declared it — and the
result is a **public 404 over a capability `/api/contract` advertises, while the
runtime answers 200 internally.**

So a proof for any verb in this document includes a minimal single-provider studio
**and a public-versus-internal port check**. Measured on a rich dev box, that class
is invisible.

## Who may answer a verb (stable)

**The documented shape binds whoever serves it.** In a studio running apps, a
provider may implement a verb documented here — that is expected, not a
workaround: in a real install the files verbs are served by something that knows
about real directories rather than the reference runtime's fixtures. **What a
provider may not do is answer a documented name with an undocumented shape.**

So a surface may rely on the shape without knowing who produced it, which is the
only thing that makes these verbs worth documenting. A provider that wants to
answer a different question **gives it a different name** — new names in the same
namespace are the provider's own and need no permission. Shadowing a documented
name with a different answer is the one move that is out of bounds, because it
turns a contract into a coin flip decided by what happens to be installed.

**SUBSTITUTING AN IMPLEMENTATION INHERITS ITS WHOLE CONTRACT, INCLUDING THE PARTS
YOUR OWN CONSUMER NEVER EXERCISES.** This is the half that is easy to miss, because
nothing in your app fails while you build it.

Measured: a provider replaced `/api/files/read` and returned `raw` for `html` with
no `content`. The SDK's own runtime has always listed `html` among its kinds, and
the shared file viewer renders html into a sandboxed `srcdoc` — so the viewer
opened, reported `kind: "html"`, and rendered nothing. Every part looked healthy:
the verb answered, the kind was right, the component was correct.

A provider author has no way to discover which documented behaviours they silently
dropped, so the rule has to be stated rather than inferred: **implement the verb as
documented, not as your own surfaces happen to use it.** The kinds, the degraded
shapes and the error contracts are all part of the name you took.

Three verbs cannot be substituted at all, and it is worth knowing why they are
different in kind rather than more important: `GET /api/contract`,
`GET /api/events` and `GET /api/factory/state` are the runtime **describing
itself**. Nothing else can answer them, so nothing else may.

**Measured, not theoretical.** A provider once answered zero-argument
`/api/files/tree` with a list of bound roots instead of a directory's contents —
a reasonable answer to a different question, since it had several roots and the
reference runtime has one. Every consumer then had to handle both, which is the
cost this rule exists to prevent.

## Failure semantics (stable)

- **Degraded reads** return HTTP 200 with `{ "ok": false, "degraded": "<why>" }`
  — the runtime is healthy, the backing data is not. Render the degradation;
  do not retry-loop.
- **Client errors** return 4xx with `{ "ok": false, "error": "<what> — <what to do>" }`.
- **Unexpected errors** return 500 with `{ "ok": false, "error": "<message>" }`.
- Unknown `/api/*` paths return 404 with an error naming where the verb set
  is documented.
- No contract response ever contains a credential value, token, key path, or
  fingerprint.

## contract.meta

### `GET /api/contract` — stable
Version, capabilities, and the manifest validation report. Documented in
`contract-meta.md`. Read it first.

## observe

### `GET /api/factory/state` — stable
The rig-floor envelope: who is working and what is queued. The shape is owned
by this contract (declared here, field-by-field), not by any backing system.

```json
{
  "ok": true,
  "rig": "<rig name>",
  "generatedAt": "<ISO timestamp, stamped fresh per read>",
  "seats": [
    { "seat": "<session name>", "pod": "<pod id>", "member": "<member id>",
      "state": "working | idle | blocked | stalled | down",
      "ageMinutes": 0, "hasWork": false, "pendingWork": 0,
      "lifecycle": "<runtime lifecycle string>" }
  ],
  "queue": [
    { "id": "<item id>", "state": "<item state string>",
      "destination": "<session>", "source": "<session>",
      "tags": ["<tag>"], "updated": "<ISO timestamp>", "title": "<one line>" }
  ]
}
```

- `seats[].state` is a closed set (stable). `queue[].state` is an open string
  set (provisional) — render it, do not switch on it exhaustively.
- `ageMinutes` is **whole minutes elapsed since the seat's most recent
  observed activity** (any runtime-visible action by that seat), rounded to
  the nearest minute, or `null` when no activity timestamp is known. It
  measures quietness, not uptime: a `working` seat can have a nonzero age.
- Degraded shape: `{ "ok": false, "degraded": "<why>", "rig": null, "seats": [], "queue": [] }`.

**Optional fields** a state generator may send. The runtime passes each through
in its declared shape; when a generator doesn't send one, it is absent, never
an empty stand-in.

- `seats[].customer: true` marks the box's own person: their entry, not an
  agent. The Floor doesn't list it among the seats or count it, and keeps it
  for telling which work is this rig's. Seats whose member is `caller-<id>`
  (a connected assistant's callers) are treated the same way.
- `done`: this rig's newest finished work.

  ```json
  { "rows": [ { "id": "<item id>", "title": "<one line>", "source": "<session>",
                "destination": "<session>", "closedAt": "<ISO timestamp>",
                "decision": { "reason": "<closure reason>", "target": "<session or id>" },
                "resolution": "<the stored outcome>", "result": "<the closing note>",
                "resultRead": true, "artifact": "<path or URL>" } ],
    "coverage": { "looked": 50 } }
  ```

  Every row needs a string `id`; the other fields may be missing, and the
  Floor says "not recorded" for them. `resultRead: false` says the closing note
  couldn't be read. `coverage.looked` is how many finished items the generator
  looked through. A `done` that isn't in this shape is passed on as
  `{ "rows": [], "coverage": { "unreadable": "<why>" } }`, so it reads as
  unreadable, never as "nothing finished". With `done`, the Floor shows work
  ids, finished work and a find-by-id box.
- `introductions`: rows in the queue item shape (each with a string `id`) that
  a deployment's own pages may read. The Floor doesn't draw them. Sent in any
  other shape, they are left out.

### Collection time and reader presence

`generatedAt` is the time this HTTP response was assembled. It does not say
when the retained rig state was collected. `stateCollectedAt` (ISO timestamp)
and `stateAgeMs` (nonnegative milliseconds at response time) identify that
collection when the provider reports it for these exact state bytes. Both are
`null` when unavailable, including older providers and unmatched metadata.

A provider-backed runtime can opt into `--mark-watched`. It writes `.watched`
in its state folder as `{version:1, checkedAt:<epoch ms>, readers:<open SSE
count or null>, lastReadAt:<epoch ms or null>}` on startup, stream connect/disconnect,
state GET, and the existing 25-second SSE heartbeat. `readers:null` means unknown:
for 30 seconds after startup or losing the last stream, the runtime cannot
establish that a page left. Collection continues during this reconnect grace;
`lastReadAt` still changes only on an actual state GET. With no return, the
existing heartbeat confirms zero after 30–55 seconds of quiet. A reconnect
restores the positive stream count immediately. A background page delayed
beyond that bounded grace may pause collection until its next GET or stream.
Only a valid observation less than 60 seconds old, with confirmed zero streams
and no state read in the last 30 seconds, permits collection to pause. The
provider always collects once at startup, checks presence on its existing timer,
and resumes within one second
of a return while idle (plus collection time). Non-SSE consumers continue to
count through state GETs; consumers needing continuous updates hold the stream
or read at least every 30 seconds.

Missing, unreadable, malformed, legacy or expired markers mean unknown and
preserve ordinary collection. If a runtime cannot update or even remove a
marker, its last evidence expires within 60 seconds; it logs the unknown state.
Runtime exit has the same bounded fallback. Older runtimes and standalone or
demo runs do not need to support presence. Internal presence and collection
metadata do not themselves emit change events. Collection metadata is
`.factory-state-observed`, containing `collectedAt` and the SHA-256 of the
exact `factory-state.json` bytes; identical collections update only metadata.

## stream

### `GET /api/events` — stable (as a signal)
Server-sent events. **Signal-only contract**: any received message means
"state changed — re-fetch via the observe/files verbs." Event payload
contents are unspecified in v1.0 and must not be parsed or switched on.

- **Event naming (closed set):** every change signal is a **default, unnamed
  `message` event** — an `EventSource.onmessage` handler receives all of
  them. The **only** named event in v1.0 is `degraded`. Stable runtimes will
  not introduce additional named events within 1.x; a new named event is a
  contract addition and arrives with a version change.
- Comment frames (lines starting `:`) are keepalives; EventSource ignores
  them natively.
- A `degraded` named event means the signal source is unhealthy: close and
  fall back to polling (cadence guidance in `shell-protocol.md`).
- Reconnection is EventSource-native. Delivery is at-least-once-ish with no
  replay guarantee: after any reconnect, re-fetch once rather than assuming
  you missed nothing.
- **AUTOMATING A STUDIO: `networkidle` NEVER SETTLES.** This stream stays open
  for the life of the page, so any browser-automation wait that requires an idle
  network — Playwright's `waitForLoadState("networkidle")` and its equivalents —
  times out on every single page load. It is the most common wait there is, and
  the symptom reads as a slow or broken studio rather than as a wait that cannot
  succeed here. **Wait for an element, or for `domcontentloaded`, instead.** The
  same applies to headless captures that settle on network quiet.

## files (read-only)

All paths are pinned inside the runtime's files root; anything outside it is
refused with a 4xx naming the pin. There are no write verbs in this contract.

### `GET /api/files/tree?dir=<abs path>` — stable
Without `dir`: the root listing. With `dir` (inside the root):
`{ "ok": true, "path": "...", "dirs": [{name, path}], "files": [{name, path, size, mtime, kind}] }`.
`kind` ∈ `image | video | audio | markdown | html | text | other`.

### `GET /api/files/read?path=<abs path>` — stable
Text-like files: `{ "ok": true, "kind": "...", "content": "<utf8>", "mtime": <ms> }`.
Binary/media files: `{ "ok": true, "kind": "...", "raw": "/api/files/raw?path=...", "mtime": <ms> }` —
fetch the `raw` URL for bytes.

### `GET /api/files/raw?path=<abs path>` — stable
The file's bytes with a best-effort content-type.

### The file viewer, and what it depends on (stable)

The runtime serves `/file-viewer.js` — a component an app imports to render a file
when someone clicks its name (image, video, audio, text, markdown, html). It runs
in the APP's frame and reads through the verbs above.

**IT IS ONLY AS REACHABLE AS THE ROOTS BOUND TO THESE VERBS, and that binding is
the CONSUMER's composition, not this contract's.** The files verbs are root-pinned;
a file outside every bound root is refused, so the viewer opens nothing and the
failure looks like a broken viewer rather than an unbound root.

**Measured on a real install:** an app rendered a chain of proof and feedback files
living in a mission workspace that no bound root covered. The component was
correct and had nothing reachable to open — every entry would have failed. The fix
was binding the root, in the studio's own composition.

**So an app adopting the viewer declares the root KIND its files live under**
(`app.json` → `roots`, see `app-manifest.md`) and the box binds it. If the viewer
fails on every entry, check the roots before checking the viewer.

### `GET /api/files/search?q=<term>` — stable
Case-insensitive filename search under the root:
`{ "ok": true, "hits": [{name, path, kind}] }`. Bounded result count; queries
under 2 characters return empty hits.

## annotations

Marks drawn over a surface by a human or an agent. Full semantics — the record,
the sub-context, and what the shell composes — are in `annotations.md`; this is
the verb shape.

### `GET /api/annotations?scope=<key>` — stable
`{ "ok": true, "scope": "<key>", "records": [ … ] }`.

**Without `scope` this answers an empty set, not every scope on the box.** A
caller that forgot the parameter would otherwise be handed another surface's marks
and render them over this one.

### `POST /api/annotations` — stable
Body `{ scope, records }`; answers `{ ok, scope, records }`. Replaces the whole
set for that scope. A write naming no scope, or carrying no `records` array, is
refused with 400 naming which.

**Substitutable, like the files verbs.** These answer stored marks — data on the
box — not the runtime describing itself, so a provider that knows where a real
studio keeps annotations should serve them under this shape.

## context

Who an app is being shown to. A framed app asks this runtime, not the shell.

### `GET /api/context` — new
`{ "ok": true, "person": { "id": "<id>" } | null, "source": "host" | "none" }`, with `cache-control: no-store`.

- **Where the person comes from:** only the identity header the deployment configures (`--identity-header` /
  `OPENRIG_STUDIO_IDENTITY_HEADER`), read on THIS request: the same seam `focus.by` uses (`focus.md`). The deployment sets it
  from its own idea of who is looking and strips any copy a client sends. The caller's own words (a query, a body, another
  header) never name a person. Focus attribution reads the header the same way, so `focus.by` and this read name the same
  person.
- **`source: "none"`:** this runtime has no identity source, so `person` is always `null`.
- **`source: "host"` with `person: null`:** a source is configured, but this request named no one. That's unknown, never a guess.
- **The id:** the header's value, percent-decoded (header values are bytes, so an id that isn't plain ASCII arrives encoded).
  A value that can't be an id (bad encoding, control characters, more than 160 characters, blank) names no one.
- **What it means:** it names; it grants nothing. Read it as "the person this deployment says is looking", as true as the
  deployment's own check, never as a proof of who is at the keyboard. A process that can reach this runtime's port directly can
  send the header too.
- **Runtime-owned:** reserved in `app/verbs.mjs`, so no provider answers it. Anything else (POST, PUT…) is refused with 405.
- **Detect it** by `context.read` in `GET /api/contract` → `capabilities`.
- **Not for an app on another origin:** a project app on its own origin can't read this runtime and gets no person.

## capture

### `POST /api/capture-target` — stable
Body `{ root, path }` — a root **KIND** and a path **relative to it**. Answers
`{ ok: true, target: { root, path, declaredPath, at } }` with `path` resolved
absolute, or 400 with `{ ok: false, error }`. `GET` returns the current target or
`null`; posting `null` withdraws it.

**Roots are KINDS, never paths** (`app-manifest.md`) — a literal directory works
on exactly one machine, and a verb that accepted one would be an unbounded write
surface besides. The pair is resolved against what this box bound and **refused at
DECLARATION**, so a target that cannot be expressed unsafely cannot be inherited
unsafely by whatever captures.

Containment resolves **both sides** with `realpath`: a symlink inside the root that
points outside it is refused. The target directory need not exist yet — resolution
walks to the deepest existing ancestor, so a slice's `feedback/` can be declared
before anything has been written there.

**An unbound kind is a refusal, never a fallback.** Landing captures in an
unexpected directory is worse than not capturing.

**THIS VERB WRITES NOTHING.** It records where a capture *would* go. The contract
still has no write verbs; whatever performs a capture is a separate concern and
does not exist in the reference runtime — `GET /api/contract` reports
`capture.consumedBy: null` to say so rather than leaving the seam looking wired.

## runtime-internal — exists in some runtimes; DO NOT build on

Listed so you are warned at the point of temptation. None of these are
contract, none are present in the reference runtime's public surface, and
each becomes contract only through its own future contract version:

- files mutation (write / goto / roots overlays)
- shell sidebar-arrangement persistence
- typing text into an agent seat or terminal
- OAuth / credential-connect flows
- any verb that reaches a backing system's API directly

If your surface needs one of these, it needs a contract version that includes
it — not a workaround.

**Credential flows are the exception to that sentence: they are not waiting on a
gate, they are OUT OF SCOPE FOR THIS SDK.** The test is
audience: using this SDK already implies you can sign in to your own tools, so a
subscription-login flow serves a different audience than the one holding this
contract, and it belongs to the product that has that audience rather than here.

This is a **deliberate property, not a gap**: the reference runtime handles no
credentials, stores none, and has nowhere to put one. Anything that would give it
somewhere — a token store, a callback route, a secret in a manifest — is a change
of character rather than an addition, and does not arrive through a version bump.
