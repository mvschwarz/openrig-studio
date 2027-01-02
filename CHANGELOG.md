# Changes

## Unreleased

**The viewer socket** (contract/server-hooks.md, "A host that verifies its own viewers"). A loopback-only Studio can take a viewer its
host verified, over an owner-only socket (`viewerSocket` / `STUDIO_VIEWER_SOCKET`), and hand it to apps as `x-openrig-identity`.
`lib/owner-socket.mjs` is the socket helper. Its `listenOwnerSocket(path, handler, { upgrade, createServer })` also serves a hook's
own owner-only listener: `upgrade` takes WebSocket upgrades (refused without it; CONNECT always), and `createServer` supplies the
server around the handler. The `x-openrig-viewer` header may carry an optional `exp`, which `viewerOf` returns for a listener that
checks it. A person header the viewer socket can't write (an ordinary header, `x-openrig-identity`, `x-openrig-conversation`, or a name
that isn't a plain token) turns the socket off at boot in one line.

**A change on the loopback port:** it now drops any `x-openrig-identity` or `x-openrig-viewer` a client sends, so apps behind a
loopback-only Studio no longer see one a local tool made up. With a viewer socket configured, the configured person header is dropped
there too, by the name the runtime reads (trimmed, lower case); without one, it's passed as before. Behind server hooks nothing changes.

## 0.9.0-pre.5

The default loopback gate closes when its supervisor reports Tailscale Funnel exposure without sign-in.
Marked Funnel requests are also refused. Health checks remain available without child details;
installed sign-in hooks and private child keys keep their existing behavior.

Admission is the only access boundary in Studio. Every admitted identity can use terminals, the Desktop and shared views.
The legacy `access` and `workspace` fields remain as optional labels for attribution; they no longer restrict facilities.
Signed passes may omit these labels. The door includes every admitted role in the people list.
Signature, audience, expiry, session, origin and private-socket checks remain in place to keep outside requests out.

Contract **1.0** replaces 0.1 for the stable signed-pass shape and error changes; the package remains `0.9.0-pre.5`.
The verifier retires `workspace access missing` and `workspace authorization missing`. Its `access` and `workspace`
response fields remain present as a string or `null`; update consumers that assumed a required enum. Deploy the
new verifier before an issuer omits these claims, since a 0.1 verifier still requires them.

The door's people-list entries are `{ email, role?: string, state: "admitted" | "pending" }`. `role` is optional,
may be any string of at most 80 characters, and never filters the list. Invalid emails or states are omitted.
The local `not_for_reviewers` refusal is retired; the other admission and issuer failure responses remain.

Task-view input is available only when the daemon explicitly reports boolean `readOnly: false`. Verified viewers
with an absent, null, non-boolean or true flag stay watch-only. The SDK always sends an explicit boolean to the page.

Floor and newly generated surfaces target contract 1.0. Studio ownership detection recognizes both existing 0.x installations
and current 1.x runtimes, retaining its runtime-name, capability and directory checks.
