# Pass admission

**provisional.** Usable, but re-check on a minor version change. It becomes stable once two independent Studio hosts consume it
unchanged.

A server-hooks admission (`server-hooks.md`) built on the signed pass (`signed-pass.md`): the one module a Studio host loads in both of
its processes, the UI host (the public entry) and the Studio SDK behind it, deciding every request and WebSocket upgrade by the person's
pass. The code is in `lib/pass-admission/`: `admission.mjs`, `verdict.mjs`, `answers.mjs`, `headers.mjs` and `people.mjs`. A sign-in
front in front of the machine holds the person's sign-in and sends their pass on as `x-openrig-signin`; this admission verifies it again
on the machine, so a forged header, a request that went round the front, or a bug in the front gets nothing.

What it adds over `server-hooks.md` and `signed-pass.md`: the verdict and its deadline, the refusal answers and their kinds, the header
rewrite in the SDK process, and a binder that maps a pass to one of the host's registered people.

## Wiring it

```js
import { createPassVerifier } from "@openrig/studio/lib/signed-pass/verifier.mjs";
import { createSubjectState, readStateKey } from "@openrig/studio/lib/signed-pass/subject-state.mjs";
import { createAdmission, whereOf } from "@openrig/studio/lib/pass-admission/admission.mjs";
import { admitAnyVerified } from "@openrig/studio/lib/pass-admission/verdict.mjs";

export default async function install(ctx) {
  const where = whereOf(ctx);
  const verify = createPassVerifier({ issuer, aud: client, jwksUrl });
  const subjects = createSubjectState({ issuer, client, env, key: readStateKey(stateKeyFile) }, { persistFile, answerWhileFailing: true });
  return createAdmission({ where, verify, subjects, origins: ["https://studio.example.net"], admits: admitAnyVerified });
}
```

Each process keeps its own `persistFile` (and its own kept-keys file, if it keeps keys), so the two never write over each other.

| Input | What it is |
|---|---|
| `where` | `"ui"` or `"sdk"`. `whereOf(ctx)` tells them apart: `ctx.host` when the host says, else an empty `ctx.surfaces()` is the UI host and the SDK's `"floor"` first is the SDK. Anything else throws, so the host keeps Studio off. |
| `verify`, `subjects` | `createPassVerifier(...)` and `createSubjectState(...)` from `signed-pass.md`. |
| `origins` | The `https` origins this Studio is opened at. A request whose `Origin` isn't one of them is refused (`403`, `closed`). |
| `admits(v)` | **Required.** The operator's rule for a verified pass: `true`, or `"access"` / `"workspace"` to refuse. `access` and `workspace` are labels, never permission inputs (`signed-pass.md`), so the operator says which passes it admits: `admitAnyVerified`, `admitOnly({ access, workspace })`, or its own. `admitOnly` fails closed: a malformed or empty rule throws when it's built. A rule that throws is a door error (`unavailable`). |
| `people` | `createPeople(...)` (below), or none: then no principal names a person. |
| `personHeader` | The SDK's configured person header (`--identity-header`), when it has one. It must be a header name of its own: not one the rewrite keeps (`x-openrig-conversation` included), not the pass, not `x-openrig-identity` and not the SDK's child key header `x-openrig-studio-key` (checked when the admission is built). |
| `dropCookie(name)` | The operator's own sign-in cookies: never passed to apps. |
| `words`, `unavailableWords`, `name` | The refusal words (each key replaces a neutral default that names no service, with the default's type, checked when built) and this Studio's name in them. |
| `onAct(req, socket?)` | Called in the UI host on a person's own act that was admitted: a write, a page navigation, a socket. A callback that throws, or returns a promise that rejects, is logged and never fails the request. |
| `deadlineMs` | Default `1800`, and never more than `1900`: under the host's own 2-second admission bound. |

## The verdict

In order: the pass (`x-openrig-signin`, verified as `signed-pass.md` says), then the operator's rule, then the person's session at the
issuer. The rule decides before the issuer is asked, so a refused pass costs no session ask. A pass that expires while the session is
checked is refused as `expired`. The verdict races a deadline
(`DEADLINE_MS`, 1800 ms): a verdict not settled by then is `unavailable` (reason `deadline`), and the ask carries on so the next request
finds it. If the admission's own check throws, or its header rewrite does, the answer is `unavailable` (reason `door error`), never a sign-out.

**No exemption.** No loopback address, `Host` or local origin admits a request without a verified pass. Requests the UI host forwards
to the SDK arrive on loopback with the browser's credentials, and are decided by those.

## The answers

A refused request is answered by the admission itself, with `x-openrig-front-door: renew | unavailable | closed`, which a sign-in
front reads:

| Kind | A page load | An API call |
|---|---|---|
| `closed` | `403`, the signed-out page, whose Sign in again links to `/?signin=again`. A refusal a fresh pass gives again (`access`, `workspace`, `audience`, `issuer`) shows a page saying the account can't open this Studio instead. | `403` JSON `{ ok: false, why }` |
| `renew` | `403`, "Reload the page to continue." | `403` JSON |
| `unavailable` | `503`, a page that tries again by itself (5, 10, 20, 40 s, then every minute) with a help line after about 5 minutes. | `503` JSON `{ ok: false, why, retry: true }` |

`/?signin=again` that is still `closed` is answered `renew`, unless a fresh pass would give the same refusal. A refused upgrade gets the
status line and the kind, then the socket ends. Each refusal logs one value-free line: the method, the path without its query, and a
reason word. Never the token, its claims or the e-mail.

## The headers

- **UI host:** any `x-openrig-identity` or person header a client sent is dropped. The pass stays, for the hop to the SDK.
- **SDK:** the admitted request's headers are rewritten in place (`rawHeaders`, `headers`, `headersDistinct`) to an allowlist of
  ordinary HTTP and WebSocket headers. Every other header goes, the pass and every client `x-openrig-*` header included except
  `x-openrig-conversation` (the conversation an app's chat reads or writes, kept only with exactly one value), and so do the operator's
  own cookies. Then, from the same verified pass in the same step:
  - `x-openrig-identity`: the JSON `{ sub, email, access, owner, workspace }`, with every character outside printable ASCII written as
    `\uXXXX` (Node refuses header characters above 0xFF; `JSON.parse` reads it unchanged). `owner` is `access === "owner"`. These are
    labels for attribution. A provider trusts the header only together with the SDK's per-boot child key; its presence alone is never
    evidence.
  - the configured person header, when a person is known: their id, percent-encoded.

## The principal

`{ person?, email, access, workspace, exp, session, sessions }`, as `server-hooks.md` reads it. `person` is set only when a saved link
names who the pass belongs to. `exp` closes the person's live connections when it passes; `sessions` lets the session check end them
when the issuer says the session ended.

## People

`createPeople({ personOf, links, boundFile, run, canAdd, addsPerDay, actor, log, pendingMs })`:

- `personOf(v) -> { key, id, displayName, principal? } | null` is the operator's rule: the key that names a person (an e-mail, a hash of
  the subject) and the id and name a new person gets. `id` follows the host's person-id rule.
- `links` are preset key-to-id links, which always win. The binder saves its own links in `boundFile` (0600). `normalizeKey(key)`
  normalises every key, the rule's, the links' and the file's (an e-mail rule lower-cases).
- `personOf` is a read-only lookup, so either process can use it. `ensure(v)` registers someone nothing links yet (`rig gateway human
  add`), and runs in the UI host only, one at a time, behind the request. A failed bind is tried again after a minute.
- **The safety rule:** the binder never links a key to a person the host already lists unless a saved link names that key, or the binder
  added that person itself for that same key. Two keys whose rule gives one id never share a person. People are shown to everyone admitted, so an id match alone would let one person claim another's.
- `canAdd(v)` says who may be registered (default: `access === "collaborator"`). `addsPerDay` caps new people per access label, and
  only an add that succeeded counts.
- **An add whose link wasn't saved:** before it adds someone, the binder saves its intent (`pending` in the bound file, key to id), and
  only after the host's list showed that id absent. If the add lands but the link's save fails, a later `ensure`, after a restart too,
  finds its own pending record and links them. A pending record is proof of this binder's own add only while it's recent: it carries
  when it was written (`pendingAt`), and past `pendingMs` (default 10 minutes; a landed add is seen by a retry or two) it is ignored and
  cleared, so one left by a failed add, a crash or a failed clear never links a person someone else adds later under that id. If even
  the intent can't be saved (the bound file can't be written), nobody is added yet: the add is made on a later try, once the intent is
  saved. A pending record is never taken as proof about a person the host listed before it was written, nor for a person another key
  holds (a preset or saved link).
- Before adding an id the host doesn't list, the binder checks that no other key's link (preset or saved) names it, so a person removed
  from the host, or a preset link to an id the host doesn't list yet, is never added again for a second key.
- **Repairing one left unlinked** (an add whose link failed before pending records existed, or one whose link's save failed and whose
  intent was older than `pendingMs` by the next try, after the host was down that long: they act as no one, failing closed): add the link to the bound
  file by hand, `"people": { "<key>": "<person id>" }`, 0600, as the user the host runs as, then reload the page.
