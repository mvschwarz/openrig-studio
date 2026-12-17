import { gzipSync } from "node:zlib";

// Independent fixture writer: POSIX headers, with PAX only for a long UTF-8 path.
const field = (header, value, at, length) => header.write(String(value), at, length, "utf8");
const octal = (header, value, at, length) =>
  field(header, value.toString(8).padStart(length - 1, "0") + "\0", at, length);
export function paxRecord(key, value) {
  const content = Buffer.from(`${key}=${value}\n`);
  let size = content.length + 2;
  while (size !== content.length + String(size).length + 1)
    size = content.length + String(size).length + 1;
  return Buffer.concat([Buffer.from(`${size} `), content]);
}
export function tarBytes(entries) {
  const blocks = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? ""),
      h = Buffer.alloc(512);
    field(h, entry.name, 0, 100);
    octal(h, entry.mode ?? 0o644, 100, 8);
    octal(h, 0, 108, 8);
    octal(h, 0, 116, 8);
    octal(h, body.length, 124, 12);
    octal(h, 0, 136, 12);
    h.fill(32, 148, 156);
    h[156] = (entry.type ?? "0").charCodeAt(0);
    field(h, entry.link ?? "", 157, 100);
    field(h, "ustar\0", 257, 6);
    field(h, "00", 263, 2);
    const sum = h.reduce((a, b) => a + b, 0);
    field(h, sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
export function releaseArchive(files) {
  const entries = [];
  for (const [name, value] of Object.entries(files)) {
    const pair = Array.isArray(value) ? value : [value, 0o644];
    if (Buffer.byteLength(name) > 100) {
      entries.push({ name: "PaxHeader", type: "x", body: paxRecord("path", name) });
      entries.push({ name: "long-file", body: pair[0], mode: pair[1] });
    } else entries.push({ name, body: pair[0], mode: pair[1] });
  }
  return gzipSync(tarBytes(entries));
}
