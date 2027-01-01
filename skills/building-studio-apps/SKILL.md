---
name: building-studio-apps
description: Use when building, packaging, or registering an app, surface, or tab for the OpenRig Studio SDK (@openrig/studio) — including deciding whether an app needs its own server, why a surface loads but its panes stay empty, why a tab 404s or shows another project's data, or why an app that works on the machine that built it fails on a fresh install.
---

# Building Studio Apps

## What the SDK actually is

`@openrig/studio` is an **app shell and a contract** — a rail of tabs, a stage, an agent
sidebar, and a protocol for how a surface talks to them. It is **not a framework you import.**
Nothing in your app needs to `require` it.

That single fact determines everything else: your app can be plain HTML, Next.js, Go, Rust, or
a container. If it answers on a URL and conforms to the contract, it can be a tab.

**The shell is a directory + a frame + an agent bridge. You do not install an app INTO it.
You register a ROW.**

## The one decision that shapes everything

**Ultralight vs heavy is not about size. It is about WHO SERVES THE BYTES.**

| | ultralight | heavy |
|---|---|---|
| what it is | HTML + a script, riding verbs the shell already serves | brings its own server |
| registered as | `path: /surfaces/foo.html` | `url: https://…` |
| needs the SDK to run? | **yes — the shell IS its runtime** | **no — only to appear as a tab** |

**This inverts the intuitive reading and you will get it backwards.** The *small* app is the one
that genuinely depends on the SDK. The *big* one runs fine without it and only needs a row.

Consequence worth internalising: a heavy app just runs your service, adds a row, and gets the agent panel beside it — zero integration code.

## The three steps

1. **Install it.** A heavy app installs however that kind of software normally installs
   (git clone, npm, docker). An app with an `app.json` installs with the SDK's installer,
   `tools/install-app.mjs`, which refuses a manifest that cannot describe a working install
   and says which fact is missing.
2. **Register a row** so it appears on the rail. → `app-manifest.md`
3. **Make it work**, which is a different claim from step 2 and is where the time goes.
   → `providers-and-roots.md`, `failure-modes.md`

## Adding an app to a studio someone is already using

Most requests for a small app land on a studio that `tools/studio-release.mjs` installed (a
`.studio-release/` folder sits beside `studio.json`). There, `appsRoot` is generated vendor
code: **never write your app into it.** It would read as vendor drift and the next upgrade
would drop it. Your own apps live in `extensions/`, which upgrades keep.

**Start from the scaffolder**, which emits an app this installer accepts as it is: `app/app.json`, its
page, and a small provider with one verb and sample data, needing no root binding:

```sh
node <sdk>/create-studio/index.mjs <name> --app        # then make provider/server.mjs and app/<name>.html yours
```

**On OpenRig's own Studio** (the one `rig` runs), add it with one command. It runs this same installer
against that Studio and answers with the Studio's report on it:

```sh
rig ui install-app ./<name>/app --provider ./<name>/provider      # "<NAME> is in Studio's Apps." or why it didn't start
rig ui install-app ./<name>/app --provider ./<name>/provider --replace   # after you change it
```

On an older OpenRig without that command, run the installer yourself against OpenRig's Studio folder, which is
`$OPENRIG_STUDIO_DIR` when set and otherwise `~/.openrig/studio` (or `$OPENRIG_HOME/studio`):

```sh
OPENRIG_STUDIO_DIR="${OPENRIG_STUDIO_DIR:-${OPENRIG_HOME:-$HOME/.openrig}/studio}" node <sdk>/tools/install-app.mjs ./<name>/app --provider ./<name>/provider
```

**Any other studio:**

```sh
OPENRIG_STUDIO_DIR=<studio> node <sdk>/tools/install-app.mjs <app-dir> [--provider <provider-dir>]
OPENRIG_STUDIO_DIR=<studio> node <sdk>/tools/install-app.mjs <app-dir> [--provider <provider-dir>] --force    # a later change to the same app
```

The installer validates, copies the app (and its own provider) into `extensions/apps|providers`,
links it into the current code, and turns it on (adds it to `studio.json`'s apps). Add `--no-enable` only to stage an app
without turning it on. **It REGISTERS the app; it does not make it
active.** A running release-managed studio activates it within about a second, with no restart:
its runtime watches `.studio-release/extensions.json` and reports the outcome for the new marker in
`<studio>/.runtime/extensions-status.json` (`"active"`, or `"failed"` with the reason). With no studio
running, it loads at the next start. Until the report says active, tell the person it is registered,
not ready.

**Done means by effect, on the app AND its provider:** the tab opens and draws, each declared
`/api/` verb answers through the studio's own origin (not the provider's port), and byte routes
stream. A sidebar row alone proves registration, nothing more. Report progress and the result on
the request the person made; this needs no separate task type or mode.

## The three agent primitives

**This is what makes a studio app different from a web page, and it is opt-in —
a surface that adopts none of it still works.** Each is one import from
`/signal.js`, which the runtime serves.

| you want | read | you use |
|---|---|---|
| the surface to stay fresh without losing what the user was doing | `contract/change-signal.md` | `watchSignal`, `preserveDeclared` |
| an agent to see what the user is looking at | `contract/focus.md` | `GET`/`POST /api/focus`, `readAddress`/`writeAddress` |
| an agent to **operate** the surface the user has open | `contract/drive.md` | `driveSurface`, `POST /api/drive` |

```js
import { watchSignal, driveSurface } from "/signal.js";
```

**The scaffolder already wires the first and the third**, so a surface generated
by `create-studio` is drivable and stays fresh before you write anything. Reporting
focus is the one you add yourself — it is a few lines, and it is what lets an agent
answer "what am I looking at?" instead of guessing.

**Do not build your own version of any of these.** All three existed in
applications before they existed in the SDK, which is precisely why they are in the
SDK now: two apps solving this privately solve it two incompatible ways.

## Read next

| file | read it when |
|---|---|
| `app-manifest.md` | writing `app.json`; declaring a provider, roots, or vendored assets |
| `shell-contract.md` | your surface needs to talk to the shell — navigation, the agent sidebar, the postMessage API |
| `providers-and-roots.md` | your app needs a backend, files on disk, or a binary like ffmpeg |
| `failure-modes.md` | **read this before you ship, not after.** Every entry is a real failure with the symptom you will actually see |

The three contract documents in the table above are the other half of this list —
they are in `contract/`, not here, because they are contract rather than advice.

## The rule that saves the most time

**Verbs answering is not apps working, and only a browser catches the difference.**

Every API check can return 200 with real data while the pane renders empty — a field renamed, a
vocabulary the icon map does not know, a bundle that never loaded. This was the single most
common failure in building the first five apps.

**Open the app. Look at it. Click the thing.** A passing test suite is a shape that a working
app also produces.

## Versions: the package and the contract move separately

The package version and the **contract version** are different numbers on purpose and you will
trip on it once. The contract is **1.0**; the package moves independently.
Additive changes — new fields, new routes, the consumer-surface seam, the agent primitives — bump
the package and leave `contractVersion` alone. A surface built on stable items of contract 1.0
keeps working across package minors within the same contract major.

**The package number is deliberately not written here.** It moves every release, a number in prose
goes stale the moment it ships, and a doc that is confidently wrong about a version teaches the
reader to distrust the rest of it. Read it from the thing itself:

```sh
node -p "require('@openrig/studio/package.json').version"   # or: cat <sdk>/package.json
```

**Check compatibility the documented way:** capabilities present + same contract *major*. An
exact-match check on `contractVersion` is safe but over-strict and will refuse runtimes that are
guaranteed to work. Ask the running box:

```sh
curl -s localhost:<port>/api/contract | jq '{contractVersion, capabilities}'
```

## Status of this skill

Grounded in building and migrating the first five applications built on this SDK. Every failure mode listed is one that actually happened and was
measured, not anticipated.

**One skill, two authorship perspectives** — consumer-side and producer-side, deliberately not
two documents. The consumer half is the original and remains the spine: it is the half that knows
what actually goes wrong when you build on this thing. Producer additions are marked `[producer]`
and are limited to what the SDK side can state authoritatively — mechanism, version facts, and
which behaviours are contract rather than accident. Where the two would disagree, the measured
consumer experience wins and the producer note explains why the runtime does that.

If you are extending this: extend it here. A second copy in another repo is the drift this
placement exists to prevent.
