// Minimal ZIP reader/writer on node:zlib (no dependency). Enough for the Kaggle hand-off:
// regular files, store or deflate, no encryption, no ZIP64 (every file and the archive < 4 GB).
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const UTF8 = 0x0800;
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01: fixed, so the same input gives the same zip

/**
 * `mode`: Unix permission bits (e.g. 0o755) recorded for unzip on Linux / macOS (the executable bit of an app or a
 * script); without it the entry is written as before.
 * @param {{ name: string, data: Buffer, store?: boolean, mode?: number }[]} entries
 */
export function writeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data, store, mode } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = store ? null : deflateRawSync(data, { level: 6 });
    const useDeflate = deflated !== null && deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    if (data.length >= 0xffffffff || offset >= 0xffffffff) throw new Error(`${name}: too large for a non-ZIP64 archive`);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CENTRAL, 0);
    cen.writeUInt16LE(mode === undefined ? 20 : (3 << 8) | 20, 4); // "made by": Unix (3) when it carries a mode
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(UTF8, 8);
    cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    if (mode !== undefined) cen.writeUInt32LE(((0o100000 | (mode & 0o7777)) << 16) >>> 0, 38); // a regular file, its bits
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);

    parts.push(local, nameBuf, body);
    offset += local.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** @returns {{ name: string, data: Buffer }[]} regular files only (directory entries skipped) */
export function readZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === END) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip file (no end-of-central-directory record)");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("ZIP64 archives are not supported");

  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CENTRAL) throw new Error("corrupt zip: bad central directory entry");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (flags & 1) throw new Error(`${name}: encrypted entries are not supported`);
    if (csize === 0xffffffff || usize === 0xffffffff || localOffset === 0xffffffff) throw new Error(`${name}: ZIP64 is not supported`);
    if (buf.readUInt32LE(localOffset) !== LOCAL) throw new Error(`${name}: bad local header`);
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name}: unsupported compression method ${method}`);
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`${name}: size or CRC mismatch (corrupt download?)`);
    out.push({ name, data });
  }
  return out;
}
