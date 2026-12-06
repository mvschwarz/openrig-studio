// How a signed-in person's long-lived connections end, and the session check's timing. One set of codes for every WebSocket and
// stream a Studio or its sign-in door carries, so a page can tell the person what happened. See contract/signed-pass.md.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.

// The pass reached its own exp. The same code and words as the Desktop tunnel's (tools/desktop.mjs EXPIRED_CODE / EXPIRED_REASON).
export const EXPIRED = Object.freeze({ code: 4001, reason: "sign-in expired" });
// The issuer says this person is no longer signed in to this Studio (signed out, or removed).
export const SIGNED_OUT = Object.freeze({ code: 4003, reason: "Your account signed out." });
// The Studio can't confirm this person's sign-in (the issuer left them out of its answer, or never answered for someone never seen).
export const SESSION_UNKNOWN = Object.freeze({ code: 4004, reason: "Can't confirm your sign-in" });
// The person's session moved to a new epoch (a removal elsewhere moves everyone's): sign in again, silently where the door can.
export const RENEWED = Object.freeze({ code: 4005, reason: "Signing you in again" });

// The session check asks the issuer about a person at most once per poll window, and gives up on one answer after the fetch window.
export const SESSION_POLL_MS = 5000;
export const SESSION_FETCH_MS = 10000;
