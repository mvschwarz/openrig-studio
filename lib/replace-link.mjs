import fs from "node:fs";
import { randomUUID } from "node:crypto";

// Windows refuses to rename over a directory link. Readers can see a gap
// between renames, and a failed restore leaves the old link under its temporary name.
export function replaceLink(next, link) {
  if (process.platform !== "win32") return fs.renameSync(next, link);
  let aside;
  try {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const old = `${link}.old-${randomUUID()}`;
      fs.renameSync(link, old);
      aside = old;
    }
    fs.renameSync(next, link);
  } catch (error) {
    try {
      fs.unlinkSync(next);
    } catch {}
    if (aside) fs.renameSync(aside, link);
    throw error;
  }
  if (!aside) return;
  try {
    fs.unlinkSync(aside);
  } catch {
    // Reporting a failed swap here could make the caller delete the new link's target.
  }
}
