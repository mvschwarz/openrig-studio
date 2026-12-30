# openrig-door

An optional sign-in door for one machine's OpenRig daemon and, if you want it, its Studio. When it runs, it is the only
way in from other machines: every request and every live connection (terminals and event streams) must carry a valid
signed pass before it reaches the daemon or Studio. On the machine itself, nothing changes: the daemon keeps listening on
`127.0.0.1` only.

It runs in one of two ways:

- **Studio and daemon** (`--studio <name>`): people open the machine's Studio in a browser and sign in there, and the
  daemon has its own address for `rig` and paired machines.
- **Daemon only** (`--daemon <name>`, no `--studio`): one address, the daemon's. There are no browser pages: `rig` and
  paired machines sign in with a code you confirm in a browser. It needs OpenRig itself and nothing else, and it leaves
  your Studio settings exactly as they are. See [Daemon only](#daemon-only).

**Status: pre-release.** It needs an issuer that speaks the OpenRig issuer protocol below, and a matching OpenRig build.
This package isn't yet a supported way to turn sign-in on for your machine. Read on if you're building or testing it, or
writing an issuer.

## What it does

- **One entrance per service.** Studio on one HTTPS name, the daemon on the same name at port 8443; with no Studio, the
  daemon alone on its name (port 443 unless you give one). Each goes to a local listener on loopback, which forwards only
  signed-in requests.
- **The pass is checked twice.** The door checks it, and so does Studio, through `@openrig/studio`'s signed-pass
  verifier ([contract/signed-pass.md](../contract/signed-pass.md)). A pass names who is signing in, which machine it's for,
  and what they may do there. On the Studio's side that check can be `@openrig/studio`'s `hooks/door.mjs` server hooks, when
  they're named in the Studio's `studio.json` (`openrig-door setup` doesn't name them yet) (see "The sign-in door's hooks" in [contract/server-hooks.md](../contract/server-hooks.md)).
- **Sessions end on time.** Live connections close when the pass expires, when the person signs out, or when the owner
  removes them. The close code says why: expired, ended (signed out or removed), access changed, or the sign-in can't be
  confirmed (see the signed-pass contract).
- **Off is closed.** `openrig-door off` stops the door and closes its HTTPS entrances. The daemon stays on loopback, so
  turning the door off never opens remote access.

For browser sign-out, an issuer can send the browser to `/.openrig/signin/leave?back=<issuer URL>&lt=<leave token>` on
the Studio's name. The leave token is a short-lived token the issuer signs for this Studio (typ `openrig-leave+jwt`,
ES256, checked with the same keys as a pass: the configured issuer, this Studio's client as `aud`, a subject, a nonce,
at most ten minutes). Without a valid one, nothing is cleared and the door's page says the link isn't valid and nothing
changed, with one link: "To sign out, use Sign out on <issuer host>", to the issuer's home (`<issuer>/`). So another page
can't sign someone out by sending them there. A sign-out the door couldn't finish points to the issuer's own Sign out
(`<issuer>/logout`). Neither points to the issuer's signed-out page, which would claim a sign-out that didn't happen.
The leave token's own key isn't looked up early: a token signed with a key the door hasn't fetched yet, within 30
seconds of its last fetch (just after a key rotation), reads as not valid. Signing out again works once the door can
fetch the new key, which can take longer than those 30 seconds while the issuer's key set is still cached. With a valid token, the door clears its pass and pending sign-in cookies in this
browser and redirects to `back`. A pass that belongs to someone else, or that was issued after the token (a fresh
sign-in, then an old leave link from history), is kept, and the return says so (`left=kept`), so the issuer never reports
it signed out. A pass the door can't judge at that moment is kept too, and the door answers 503 without a return, so the
issuer shows this Studio as not reached. A 503 means the sign-out is incomplete, never done. It happens when the issuer's keys couldn't be fetched (a fresh lookup included), and for a pass on a
key the issuer's key set doesn't list, a pass this machine's clock reads as issued in the future, or the verifier's own
failure. A key the door hasn't seen is
looked up at once, past the usual refetch pause, so a pass on a just-rotated key is judged like any other. A pass on a key
still unknown after that is kept too: a key set can be a cached copy from before the issuer changed its key, so it can't
prove the key isn't the issuer's. A pass the door can't verify opens nothing, so keeping it costs nothing. Only an absent pass or a definitively invalid or
expired one is cleared. Passes and leave tokens may carry `ims`, their issue time in milliseconds from the issuer's one
clock (it must agree with `iat`); the door orders a pass against a token by it when both carry it, else by whole seconds.
A later sign-in is told apart only when its issue time is later than the token's. The exception: a pass with no `ims`
issued in the token's second, or one with the token's exact millisecond, can't be told apart, and is cleared as the one
being signed out. The return must use HTTPS on the configured issuer's origin, with the exact `/signout/return` path and
one `t` continuation parameter. Leave makes no sign-out API request to the issuer (checking a token may still fetch the
issuer's keys), and does not end sessions on other browsers or devices.

Known limit: the door decides from the cookie the leave request carried. If a sign-in completes in another tab while a
sign-out is in flight, that newer pass can be signed out too (cookies are replaced by name). Sign in again. A leave token
is a short-lived bearer link (at most ten minutes), not single-use.

## What it needs

- Node 22 or later, and OpenRig. With `--studio`, OpenRig's managed Studio too: setup turns it on and points it at the
  door. With the daemon only, no Studio is needed or touched.
- An HTTPS front for the machine's names. Setup can configure Tailscale Serve (`--serve`, reachable on your tailnet), or
  Tailscale Funnel (`--funnel`, the public internet) when you ask for it by name.
- An issuer (the `--issuer` URL) that speaks the OpenRig issuer protocol below. It builds on OAuth and OpenID Connect pieces,
  but it's its own contract: a standard OpenID Connect provider isn't compatible just because it has a JWKS URL.

## The OpenRig issuer protocol

What the door asks of its issuer. The issuer decides who is admitted and with what access; the door only checks and carries
the answers. Every form body is `application/x-www-form-urlencoded`.

**The machine's key.** Each door has its own P-256 key, and each signed-in device has another. Where a call says the machine
proves its key, it sends `client_id`, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and
`client_assertion`: an ES256 JWT signed by that key, with `iss` and `sub` = the client id, `aud` = the exact URL being
called, a fresh `jti`, and a 60-second life. An issuer should accept each assertion once.

**The pass.** A signed JWT the issuer makes for one machine: its `aud` is that machine's client id. The door and Studio
verify it, and check the person's session state, as [contract/signed-pass.md](../contract/signed-pass.md) describes; the
issuer publishes its keys at `GET /oidc/jwks`.

**What the door reads from a pass.** The claims and their exact rules are in the signed-pass contract; this is what they mean
to the door:

- `aud` is this machine's client id: a pass made for another machine is refused.
- `sub` and `email` name the person. `epoch` is their current session: when the issuer moves it (their access changed), live
  connections close and the person signs in again.
- `access` and `workspace` are optional labels from the issuer, retained for attribution. They do not limit what an admitted
  person can see or do: every admitted identity can use the same Studio facilities, including terminals and the Desktop.
  The door verifies admission; it does not enforce roles or a files-only tier.
- `exp` ends the pass: a live connection closes when the pass it was opened with expires (a terminal with 4001), and the
  client opens it again with its renewed pass.

| Step | Call | Sends | Gets back |
|---|---|---|---|
| Register this machine | `POST /oidc/device` | `purpose=register`, `jwk` (the machine's public key), `name`, `host` (the machine's name, without a port: the Studio's, or with no Studio the daemon's), `state_key_hash` | RFC 8628's `device_code`, `user_code`, `verification_uri_complete`, `interval`, `expires_in`, and the new `client_id` |
| Finish registering | `POST /oidc/token`, `grant_type=urn:ietf:params:oauth:grant-type:device_code`, proving the key | `device_code` | `client_id`, `state_env` (the session-state environment), and optionally `workspace_id` |
| Say setup finished | `POST /oidc/self-hosted/ready`, proving the key | nothing more | 204 |
| End this machine's registration | `POST /oidc/self-hosted/retire`, proving the key (its own audience) | nothing more | 204; 410 `not_registered` when the issuer no longer has it (a 401 leaves the machine's key and registration as they are) |
| Browser sign-in | `GET /oidc/authorize` (code flow, PKCE S256, `scope=openid email`), then `POST /oidc/token` with `grant_type=authorization_code` and `code_verifier`, proving the key | the code | `studio_token`: the pass, kept in a host-only cookie |
| Who can open this machine | `POST /api/studio/people-list`, proving the key, with the viewer's `pass` | the pass | `{ people: [{ email, role?: string, state: "admitted" \| "pending" }] }`; 403 when the pass no longer reads |
| Sign out | `POST /api/studio/signout`, proving the key, with the viewer's `pass` | the pass | 204 when the person's sessions ended |
| Sign in a CLI or another machine | `POST /oidc/device` with `purpose=login`, the door's `client_id` and the device's `jwk`, then `POST /oidc/token` with the device code, proving the device's key | | `studio_token` and `refresh_token` |
| Renew | `POST /oidc/token`, `grant_type=refresh_token`, proving the device's key | `refresh_token` | a new `studio_token` and `refresh_token`; 400 `invalid_grant` means signed out |
| Sign a device out | `POST /oidc/revoke` (RFC 7009) | `token` (the refresh token), `token_type_hint=refresh_token`, `client_id` | 200 |

**The admission page.** When registering returns a `workspace_id`, setup prints `<issuer>/account/people?ws=<workspace_id>`
as the page where the owner chooses who can open the machine, and Studio links to it. A workspace id is `wsp` followed by
26 characters from `a-z` and `2-7`; any other value is ignored.

## Commands

| Command | What it does |
|---|---|
| `openrig-door setup --issuer <url> --studio <name> [--serve \| --funnel]` | registers the machine, keeps the daemon on loopback under the system's supervisor (launchd or systemd), composes the Studio for the door, starts the door, and checks the real entrance answers |
| `openrig-door setup --issuer <url> --daemon <name> [--serve \| --funnel]` | the same with the daemon only: one entrance, no Studio |
| `openrig-door status` | what listens where, whether each entrance reaches this door, and who can reach what |
| `openrig-door off` | stops the door and closes its entrances; the daemon stays on loopback |
| `openrig-door unregister` | ends this machine's registration at the sign-in service (and the devices signed in to it), then turns the door off and removes its files; when the service can't be reached, nothing changes |
| `openrig-door login --site <name>` | signs a CLI or another machine in to a door (at its Studio's address, or with the daemon only, the daemon's), with a code you confirm in a browser |
| `openrig-door renew --site <name> [--watch]` | renews that pass before it expires |
| `openrig-door logout --site <name>` | signs that device out at the sign-in service, then deletes its local pass |

`register`, `serve` and `ready` are setup's steps, run on their own when you need one again.

After `login`, the pass is a file the CLI sends on every request: set `OPENRIG_URL` to the door's daemon address and
`OPENRIG_HEADERS_FILE` to that file, or give another machine's host entry `--headers-file`. `login` prints both lines
with the right address when this device's rig can use them (both need an OpenRig newer than 0.7.30); otherwise it says
to update OpenRig here, and gives a `curl -H @<file>` line that reads the daemon through the door until then.

## Daemon only

For a machine that runs OpenRig without a Studio. The door is the daemon's one entrance, and everything that reaches the
daemon from elsewhere signs in first: `rig` commands, the queue, pairing, and a paired machine dialling home.

1. **Set it up**, on the machine, with its HTTPS name (a Tailscale name here):

   ```
   openrig-door setup --issuer https://<sign-in service> --daemon your-mac.your-tailnet.ts.net --serve
   ```

   It prints a code to confirm in your browser at the sign-in service, which registers the machine to your account.
   Then it keeps the daemon on `127.0.0.1` under the system's supervisor, starts the door, opens
   `https://your-mac.your-tailnet.ts.net/` on your tailnet with Tailscale Serve, checks that address reaches this door,
   and tells the sign-in service setup finished. It prints the page where you choose who can sign in. Without `--serve`
   (or `--funnel`, for the public internet), it prints the Tailscale command to run yourself, then
   `openrig-door ready`.

   It never turns OpenRig's Studio on, and never changes or clears your Studio settings.

2. **Sign a device in**, on any machine that should reach this one (this one too):

   ```
   openrig-door login --site your-mac.your-tailnet.ts.net
   openrig-door renew --site your-mac.your-tailnet.ts.net --watch
   ```

   You confirm a code in your browser. The pass lands in a private headers file, and `renew --watch` keeps it current.

3. **Use the daemon through the door:**

   ```
   OPENRIG_URL=https://your-mac.your-tailnet.ts.net OPENRIG_HEADERS_FILE=<the file login printed> rig ps
   ```

4. **Pair a machine with it.** Core's pairing controls still apply on the target: set `OPENRIG_AUTH_BEARER_TOKEN` in the
   supervised daemon's environment, and register the person who decides:

   ```
   rig gateway human add <person> --display-name <name> --delivery-class B --default
   ```

   Keep the token in a private environment file read by the supervisor. Core's setup guide (`rig context get reference/getting-started.md`,
   “Run the daemon under a supervisor”) explains how. Then request pairing:

   ```
   rig host pair https://your-mac.your-tailnet.ts.net --headers-file <the file login printed>
   ```

   For a machine that's already paired: `rig host edit <id> --headers-file <file>`. When the paired machine dials home,
   its connection reaches this daemon through the door too: setup starts the daemon with the door as its way back in,
   and keeps that setting when the door is off, so dialling home then fails closed rather than skipping sign-in.
   Dialling home also needs Core's reverse-channel support on the home daemon (`OPENRIG_REVERSE_CHANNEL=1`), and the
   operator token and registered person on the dialling machine. `rig host dial-home --help` gives the attempt and approval steps.

5. **Check and turn off:** `openrig-door status` says what listens where and who can reach the daemon's address.
   `openrig-door off` stops the door and closes that address; the daemon stays on `127.0.0.1`.

A device signs out with `openrig-door logout --site your-mac.your-tailnet.ts.net`. To stop for good, `openrig-door unregister` ends the
machine's registration at the sign-in service, turns the door off and removes its files.

## Files

Everything lives in the door's own folder, private to its user (0600): the machine's key, the door's settings, and the
sign-in service's last good signing keys. The keys are kept so that a short outage of the sign-in service doesn't end
sessions that are already open.

## Develop

```
cd door
npm install
npm test
```
