// Keeping the issuer's signing keys across a door restart: the SDK's own kept-keys module. Every good key set is written to a private file
// beside the door's config, and a keys fetch that fails is answered from that file while it is younger than a pass can live, marked so the
// verifier keeps treating the fetch as failed. Someone already signed in keeps working through a door restart during an issuer outage.
export {
  keptKeysFetch,
  readKept,
  writeKept,
  KEYS_KEEP_MS,
} from "@openrig/studio/lib/signed-pass/kept-keys.mjs";
