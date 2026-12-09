/**
 * A small, defensive ZIP reader for Office files (DOCX, XLSX, PPTX). No dependency: Node's zlib inflates.
 *
 * Limits protect against ZIP bombs: a cap on entries, on the bytes one entry may inflate to, and on the bytes all
 * entries read so far may inflate to. Encrypted entries, ZIP64 and methods other than "stored" and "deflate" are refused.
 */
import { inflateRawSync } from "node:zlib";

export class ZipError extends Error {
  constructor(
    message: string,
    readonly reason: "corrupt" | "too_large" | "encrypted" | "unsupported",
  ) {
    super(message);
    this.name = "ZipError";
  }
}

export interface ZipLimits {
  /** Most entries in the archive (default 5000). */
  maxEntries?: number;
  /** Most bytes one entry may inflate to (default 32 MiB). */
  maxEntryBytes?: number;
  /** Most bytes all reads together may inflate to (default 96 MiB). */
  maxTotalBytes?: number;
}

interface Entry {
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

export interface Zip {
  names(): string[];
  has(name: string): boolean;
  /** The entry's bytes, or undefined when there is no such entry. Throws ZipError past the limits. */
  read(name: string): Buffer | undefined;
  /** The entry decoded as UTF-8 text. */
  text(name: string): string | undefined;
}

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

export function openZip(bytes: Buffer, limits: ZipLimits = {}): Zip {
  const maxEntries = limits.maxEntries ?? 5000;
  const maxEntryBytes = limits.maxEntryBytes ?? 32 * 1024 * 1024;
  let budget = limits.maxTotalBytes ?? 96 * 1024 * 1024;

  // End of central directory: 22 bytes plus a comment of up to 65,535 bytes, searched from the end.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("not a ZIP archive (no central directory)", "corrupt");
  const count = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError("ZIP64 archives are not supported", "unsupported");
  if (count > maxEntries) throw new ZipError(`the archive has ${count} entries (limit ${maxEntries})`, "too_large");
  if (cdOffset + cdSize > eocd) throw new ZipError("the central directory is outside the file", "corrupt");

  const entries = new Map<string, Entry>();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || bytes.readUInt32LE(p) !== 0x02014b50) throw new ZipError("damaged central directory", "corrupt");
    const flags = bytes.readUInt16LE(p + 8);
    const method = bytes.readUInt16LE(p + 10);
    const compressedSize = bytes.readUInt32LE(p + 20);
    const size = bytes.readUInt32LE(p + 24);
    const nameLen = bytes.readUInt16LE(p + 28);
    const extraLen = bytes.readUInt16LE(p + 30);
    const commentLen = bytes.readUInt16LE(p + 32);
    const localOffset = bytes.readUInt32LE(p + 42);
    const name = bytes.toString("utf8", p + 46, p + 46 + nameLen);
    entries.set(name, { method, flags, compressedSize, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const read = (name: string): Buffer | undefined => {
    const e = entries.get(name);
    if (!e) return undefined;
    if (e.flags & 1) throw new ZipError("the archive is encrypted", "encrypted");
    const lo = e.localOffset;
    if (lo + 30 > bytes.length || bytes.readUInt32LE(lo) !== 0x04034b50) throw new ZipError("damaged local header", "corrupt");
    const start = lo + 30 + bytes.readUInt16LE(lo + 26) + bytes.readUInt16LE(lo + 28);
    const end = start + e.compressedSize;
    if (end > bytes.length) throw new ZipError("an entry is outside the file", "corrupt");
    const raw = bytes.subarray(start, end);
    const cap = Math.min(maxEntryBytes, budget);
    let out: Buffer;
    if (e.method === 0) {
      out = Buffer.from(raw);
    } else if (e.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: Math.max(1, cap) });
      } catch (err) {
        if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError) {
          throw new ZipError(`an entry inflates past the limit (${cap} bytes)`, "too_large");
        }
        throw new ZipError(`an entry could not be inflated: ${(err as Error).message}`, "corrupt");
      }
    } else {
      throw new ZipError(`compression method ${e.method} is not supported`, "unsupported");
    }
    if (out.length > cap) throw new ZipError(`an entry inflates past the limit (${cap} bytes)`, "too_large");
    budget -= out.length;
    return out;
  };

  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    read,
    text: (name) => read(name)?.toString("utf8"),
  };
}
