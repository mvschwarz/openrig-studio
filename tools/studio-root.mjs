// WHICH STUDIO A TOOL WRITES INTO.
//
// A tool that installs into a Studio must write into the Studio's own folder, never into a release or the SDK. A release
// (.studio-release/releases/<generation>, or its current link) is the installer's exact copy of the SDK and apps; a
// file added there fails the next update's release check, and its rollback's too, so the machine takes no update
// after it. That happened when an app was installed from inside the SDK's own tools folder with no Studio given:
// the tool took the current folder as the Studio and wrote .studio-release/extensions.json into the release.
//
// So the Studio is OPENRIG_STUDIO_DIR when it's given, else the nearest folder above the current one that is a Studio's
// own (it holds studio.json or .studio-release). Either way it's refused, with nothing written, when its real path is
// inside a release tree, or inside this SDK without a studio.json of its own (examples/studio-quickstart is a Studio;
// the SDK's tools/ isn't). With no such folder, the tool says so: it never guesses.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** This SDK's own folder (the one holding tools/). */
export const SDK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const real = (/** @type {string} */ p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
/** True for a path inside a release tree: any segment named .studio-release. @param {string} dir */
export function insideRelease(dir) {
  return real(dir).split(path.sep).includes(".studio-release");
}
/** True for this SDK's own folder or anything inside it. @param {string} dir @param {string} [sdk] */
export function insideSdk(dir, sdk = SDK_DIR) {
  const d = real(dir),
    s = real(sdk);
  return d === s || d.startsWith(s + path.sep);
}
const NOT_HERE = (/** @type {string} */ dir, /** @type {string} */ what) =>
  `${dir} is ${what}, not a Studio's own folder. An install there would write .studio-release/extensions.json into it and stop the machine's later updates. Set OPENRIG_STUDIO_DIR to the Studio's folder (the one with studio.json); nothing was written.`;

/**
 * The Studio to write into: { dir } or { why } (a plain sentence, nothing written).
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, exists?: (p: string) => boolean, sdk?: string }} [o]
 */
export function studioRoot({
  env = process.env,
  cwd = process.cwd(),
  exists = fs.existsSync,
  sdk = SDK_DIR,
} = {}) {
  // Inside the SDK, only a Studio of its own (with studio.json, like examples/studio-quickstart) is taken; the SDK's own folders aren't.
  const sdkNotStudio = (/** @type {string} */ dir) =>
    insideSdk(dir, sdk) && !exists(path.join(dir, "studio.json"));
  const check = (/** @type {string} */ dir) =>
    insideRelease(dir)
      ? { why: NOT_HERE(dir, "inside a release") }
      : sdkNotStudio(dir)
        ? { why: NOT_HERE(dir, "inside the SDK") }
        : { dir };
  const given = env.OPENRIG_STUDIO_DIR;
  if (given) return check(path.resolve(given));
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (
      !insideRelease(dir) &&
      !sdkNotStudio(dir) &&
      (exists(path.join(dir, "studio.json")) || exists(path.join(dir, ".studio-release")))
    )
      return { dir };
    if (path.dirname(dir) === dir) break;
  }
  return {
    why: "Can't tell which Studio to install into from this folder. Set OPENRIG_STUDIO_DIR to the Studio's folder (the one with studio.json); nothing was written.",
  };
}
