# Signed-pass sign-in

contractVersion: 1.0

How a Studio admits people who signed in with an issuer: a short-lived **signed pass** per person, and a **session statement** the
Studio asks the issuer for, so one person's sign-out or removal ends only their own access. The code is in `lib/signed-pass/`:
`verifier.mjs`, `subject-state.mjs` and `streams.mjs`. A Studio's admission hook and a sign-in door in front of a Studio both use it,
so there is one implementation.

This is a custom contract with its own token types and claims. It uses JWS and a JWKS for keys, but a pass is **not** an OpenID
Connect ID token, and an arbitrary OIDC provider doesn't issue passes. An issuer that wants to sign people in to a Studio issues
exactly what this document describes.

## Configuration

Everything comes from the operator, never from a request or a token. `createPassVerifier({ issuer, aud, jwksUrl })` and
`createSubjectState({ issuer, client, env, key, subject, statesUrl, keysUrl }, { persistFile, answerWhileFailing })` take these;
`persistFile` and `answerWhileFailing` are the two settings in the second argument, beside the test-only transport and timers.

| Input | Used by | What it is |
|---|---|---|
| `issuer` | both | The pinned issuer: an exact `https` origin (loopback `http` for local tests). A pass's `iss` and a statement's `iss` must equal it. |
| `aud` | verifier | This Studio's client ids: a comma list or an array, 1 to 16. A pass's `aud` must be one of them, as a string. |
| `jwksUrl` | verifier | The `https` URL of the issuer's keys (a JWKS of P-256 keys). |
| `client`, `env` | session check | This Studio's client id and environment name; a statement's `aud` and `env` must equal them. |
| `key` | session check | This Studio's state-read key: an opaque secret sent as a Bearer to the states URL. `readStateKey(file)` reads it from the Studio user's own 0600 regular file. |
| `subject` | session check | A `RegExp` (without the `g` or `y` flag) of the subject ids this issuer mints. Default: any well-formed sub. Only matching subs are ever asked about. |
| `statesUrl`, `keysUrl` | session check | Default `<issuer>/api/session/states` and `<issuer>/oidc/jwks`. |

## Wiring it safely

Verifying the pass alone is not enough: a pass lives up to 8 hours, and only the session check makes a sign-out or a removal take
effect before then. On every request:

1. Read the pass with `passFrom(headers)` and `verify` it. Refuse unless `ok`.
2. `check(v.sub, v.session)` on the session state for `v.aud`. Refuse unless `ok` (`stale: true` is still admitted).
3. For a WebSocket or stream, `register(v.sub, v.session, onClose)`, close with the code it gives, and end it yourself with
   `EXPIRED` (4001) at `v.exp`.

A Studio with several client ids (`aud` as a list) keeps **one session state per client**, keyed on the verified `v.aud`: a statement's
`aud` must equal the state's `client`.

## The pass

An ES256 JWS. Its JOSE header has `typ: "openrig-studio+jwt"`, `alg: "ES256"` and a `kid`, and no `crit`. The claims:

| Claim | Rule |
|---|---|
| `iss` | Exactly the configured issuer |
| `aud` | One of this Studio's client ids, a string |
| `sub` | `[A-Za-z0-9_-]{1,128}` |
| `email` | A verified e-mail; compared lower-cased |
| `access` | Optional string label for attribution; not a permission |
| `workspace` | Optional string label; every admitted identity gets the same facilities |
| `epoch` | `[A-Za-z0-9_-]{22}`: the person's current session; it moves when their access changes |
| `iat`, `exp` | `exp` in the future with no grace; `iat` at most 60 s ahead; `exp - iat` at most 8 hours |
| `jti` | Present |

Missing or non-string `access` and `workspace` labels are returned as `null`. Legacy `files` and `full` labels have the same access.

A door in front of the Studio hands the pass on in one request header, `x-openrig-signin`; the Studio reads only that header
(`passFrom`) and verifies the pass itself. `createPassVerifier(...)` answers
`{ ok: true, via: "pass", aud, sub, email, access, workspace, session, exp }`, or `{ ok: false, reason }`. The reason is one of:
`no token`, `not a pass`, `algorithm`, `keys unavailable`, `unknown key`, `signature`, `unverifiable`, `issuer`, `audience`,
`expired` (with `pastExp`), `not yet valid`, `lifetime`, and
`session unavailable` with `badClaim: true` for a malformed epoch. It never throws for a bad token, and never echoes the token.

Keys: fetched from `jwksUrl` only, refetched for an unknown `kid` at most every 30 s and in the background once 10 minutes old; a
failed fetch keeps the last good keys. With no keys yet and the issuer unreachable, a pass is `keys unavailable`, never a sign-out.

## Session statements

`GET <statesUrl>?client=<client>&subs=<sub>,<sub>…` with `Authorization: Bearer <key>`, at most 64 subs per request. The answer is
a JSON array of ES256 JWS, at most 4 KiB each, header `typ: "openrig-session-state+jwt"`, claims `iss`, `aud` (the client), `env`,
`sub`, `iat`, `exp = iat + 60`, and either `live: true` with an `epoch`, or `live: false` with no epoch. An answer with more than twice
as many statements as asked subs is unreadable (the issuer didn't answer).

`createSubjectState(...).check(sub, epoch)` answers:
- `{ ok: true }`: the issuer says this sub is live with this epoch;
- `{ ok: true, stale: true }`: the issuer didn't answer, and this sub was last seen live with this epoch (the pass's own `exp` still
  ends it);
- `{ ok: false, reason: "session ended" }`: signed out, removed, or two conflicting statements (different statements about one sub
  with the same `iat`, in one answer or across answers);
- `{ ok: false, reason: "session renewed" }`: live with another epoch; a door can sign the person in again silently;
- `{ ok: false, reason: "session unavailable" }`: not confirmed (never seen during an outage, left out of the issuer's answer, or
  another epoch while the issuer doesn't answer the re-ask), with `badClaim: true` when the sub or epoch itself is malformed or isn't
  one the issuer mints.

Statements are ordered by `iat` per sub; an older one never replaces a newer one. A sub with open streams is polled 5 s after the
last time the Studio asked about that sub; asking about other people never puts it off. A sub the issuer's last answer left out gets
no stream until a later statement answers for it.

Statement keys come from `keysUrl`, kept the way the pass verifier keeps its keys: one fetch at a time with its own 5 s limit, a known
key used at once while a set over 5 minutes old is refreshed in the background, and the last good keys kept when a fetch fails. A
statement signed with a key the Studio held when the answer arrived is checked with that key, even if a refetch during the same answer
no longer lists it (the same statement never gets a different verdict from timing). A statement that passes every check needing no key
but whose key couldn't be fetched within the states request's own limit counts as the issuer not answering about the one asked sub it
names (the outage rule applies to that sub, never a sign-out). The statements that did verify are still applied, and every other asked
sub with no verified statement was left out, as above.

## Streams

`register(sub, epoch, onClose)` ties a WebSocket or stream to a person. It ends with one of these (`streams.mjs`):

| Code | Reason | When |
|---|---|---|
| 4001 | `sign-in expired` | The pass reached its `exp` (the caller times this from the verified `exp`) |
| 4003 | `Your account signed out.` | The issuer says the person isn't signed in |
| 4004 | `Can't confirm your sign-in` | The Studio can't confirm the person |
| 4005 | `Signing you in again` | The person's epoch moved |

## Restarts during an outage

With `persistFile`, after each exchange with the issuer the Studio saves, in its own 0600 file, each live sub's epoch and when it was
last confirmed. It never saves a statement or a pass. At start it seeds those subs as seen live but never as fresh: the first request
still asks the issuer, and only if the issuer doesn't answer does a seed stand, and only for a valid pass with the same epoch, to that
pass's `exp`. The issuer's first answer replaces the seed. A record older than 8 hours, one for another issuer, client or environment,
or a file that isn't the Studio user's own private regular file is ignored. Without `persistFile`, a restart forgets who was seen.

Everyone held live is asked about again on the Studio's own asks, after the people with open streams, at most once per poll window.
So someone idle who signs out elsewhere is learned at the next ask, and isn't carried into an outage, or saved, as live. A sign-out
made while nobody at all uses the Studio is learned at its next ask.

The pass keys need the same care, since a restarted Studio has none in memory. `lib/signed-pass/kept-keys.mjs` `keptKeysFetch(file)` wraps
the verifier's `fetchImpl`. Every good key set is saved, held to `persistFile`'s standard: an exclusive-create temporary name, 0600, then
renamed into place. A keys fetch that fails is answered from the saved set while it's younger than 8 hours. That answer is marked
(`x-openrig-kept-keys: 1`): the verifier uses its keys but still counts the fetch as failed, so a key the set lacks is "keys
unavailable", never a sign-out, and the live set is asked for again at the failed-fetch pace. The live set always replaces
the file when the issuer answers, and a kept set never extends a pass past its `exp`. Use both together: kept keys verify the pass, and
the seed says who was seen live.

## Answering while the issuer is failing

With `answerWhileFailing` (opt-in, off by default), while the issuer is failing now (the Studio's last ask went unanswered, within one
poll window plus the ask's deadline, and no ask has been answered since), a request whose own last ask got no answer is answered by the
outage rule at once, and the next ask runs behind it. That covers someone seen live, last said live, with the same epoch, not left out of an answer, and in no
conflict. Without it, such a request waits for the next ask, up to its 10 s deadline, every time the issuer is asked again during a hang.
The decision is the outage rule's own, so a healthy issuer is asked exactly as before, however long ago an ask once failed. A known sign-out, ending, conflict or renewed epoch
is refused at once, and the pass's `exp` still holds.

## The door's people list

The standalone door's `GET /.openrig/signin/people` is part of this stable contract. After verifying the viewer's pass,
its signed back-channel request reads the issuer's `POST /api/studio/people-list`. Admission, not the viewer's
role label, decides whether to read it. A successful local response is:

```json
{ "ok": true, "people": [{ "email": "person@example.com", "role": "evaluator", "state": "admitted" }] }
```

Each entry has an `email` string of at most 320 characters containing one non-whitespace `@` separator, a `state`
of `admitted` or `pending`, and an optional `role` string of at most 80 characters. An absent, non-string or longer
role is omitted; an arbitrary shorter role label is retained. Entries with an invalid email or state are omitted.
No entry is filtered by role. Consumers must handle an absent role and must not use a label as a permission.

The local role-specific `403 { "ok": false, "why": "not_for_reviewers" }` is retired. A missing or invalid pass
still returns 401, a cross-site request still returns 403, a non-GET returns 405, and an unavailable or malformed
issuer response returns 502. An issuer's 403 still returns local `403 { "ok": false, "why": "ended" }`.

## Moving from contract 0.1 to 1.0

The verifier no longer returns `workspace access missing` or `workspace authorization missing`. Its successful
result still includes `access` and `workspace`, now as a string or `null`. The claims and error set are stable,
so these changes require contract 1.0. Update consumers that switch on those retired reasons or assume an enum
before adopting this contract; the people-list role is optional and may be a label they have not seen before.
Existing valid passes still verify. Install the new verifiers before an issuer starts omitting the old labels:
contract 0.1 verifiers require them. This SDK change does not change an issuer's existing grants or session epochs.

## Stability

`lib/signed-pass/` and this document are **stable** in the sense of `contract-meta.md`: changing a claim, a reason word, a code or
an option is breaking.
