# Changes

## 0.9.0-pre.5

Admission is the only access boundary in Studio. Every admitted identity can use terminals, the Desktop and shared views.
The legacy `access` and `workspace` fields remain as optional labels for attribution; they no longer restrict facilities.
Signed passes may omit these labels. The door includes every admitted role in the people list.
Signature, audience, expiry, session, origin and private-socket checks remain in place to keep outside requests out.
