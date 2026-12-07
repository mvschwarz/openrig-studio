// The door's own files, in one private folder (OPENRIG_DOOR_HOME, default ~/.openrig/door, mode 0700): its configuration, the machine's
// own signing key (made once, never leaves the machine; registration binds its public half to the account), the key the door reads people's
// session states with, the key its sign-in flow cookies are MACed with, and what it keeps across a restart (the issuer's keys, the
// statements). Every secret file is 0600 and written atomically; nothing here is ever printed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const homeDir = (env = process.env) =>
  path.resolve(env.OPENRIG_DOOR_HOME || path.join(os.homedir(), ".openrig", "door"));
export const files = (home) => ({
  config: path.join(home, "config.json"),
  machineKey: path.join(home, "machine-key.pem"),
  stateKey: path.join(home, "state-key"),
  flowKey: path.join(home, "flow-key"),
  issuerKeys: path.join(home, "issuer-keys.json"),
  statements: path.join(home, "statements.json"),
});

export function ensureHome(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(home);
  if (!st.isDirectory()) throw new Error(`${home} isn't a folder`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new Error(`${home} belongs to another user`);
  if (st.mode & 0o077) fs.chmodSync(home, 0o700);
  return home;
}
/** Write a private file atomically (0600). */
export function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
/** Read a private file: a regular file of ours, 0600; else an error naming the file only. */
export function readPrivate(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error(`${file} must be a regular file`);
  if (st.mode & 0o077) throw new Error(`${file} must be mode 0600`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new Error(`${file} belongs to another user`);
  return fs.readFileSync(file, "utf8");
}

const b64u = (b) => Buffer.from(b).toString("base64url");
/** The machine key: made once (P-256), kept 0600. -> { key (private KeyObject), jwk (public: kty, crv, x, y), kid (RFC 7638 thumbprint) }. */
export function machineKey(file, { create = false } = {}) {
  if (!fs.existsSync(file)) {
    if (!create) throw new Error("this machine has no door key yet: run openrig-door register");
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    writePrivate(file, privateKey.export({ format: "pem", type: "pkcs8" }));
  }
  return keyFromPem(readPrivate(file));
}
export function keyFromPem(pem) {
  const key = crypto.createPrivateKey(pem),
    j = crypto.createPublicKey(key).export({ format: "jwk" });
  const jwk = { kty: "EC", crv: "P-256", x: j.x, y: j.y };
  return { key, jwk, kid: thumbprint(jwk) };
}
export const thumbprint = (jwk) =>
  b64u(
    crypto
      .createHash("sha256")
      .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
      .digest(),
  );
/** A random secret kept in a file (made once). */
export function secretFile(file, { create = false, bytes = 32 } = {}) {
  if (!fs.existsSync(file)) {
    if (!create) throw new Error(`${path.basename(file)} is missing: run openrig-door register`);
    writePrivate(file, b64u(crypto.randomBytes(bytes)) + "\n");
  }
  return readPrivate(file).trim();
}
/** What the issuer stores of the state key: its SHA-256, hex (the issuer hashes the Bearer the same way). */
export const stateKeyHash = (k) => crypto.createHash("sha256").update(k).digest("hex");

export function readConfig(file) {
  const c = JSON.parse(readPrivate(file));
  for (const k of ["issuer", "client", "stateEnv", "hosts", "upstreams", "listen"])
    if (!c[k])
      throw new Error(`the door's configuration has no ${k}: run openrig-door register again`);
  return c;
}
export const writeConfig = (file, c) => writePrivate(file, JSON.stringify(c, null, 2) + "\n");
/** The services this door serves, in order: the Studio when it has one, and always the daemon. A door with no Studio (daemon only)
 *  has no studio key in its hosts, upstreams or listen. */
export const servicesOf = (c) => ["studio", "daemon"].filter((to) => c?.hosts?.[to]);
