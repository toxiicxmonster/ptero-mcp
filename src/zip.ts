// Minimal zip reader: enough to pull small metadata files (plugin.yml, fabric.mod.json, ...) out of a jar.
// Supports stored and deflated entries; no zip64, no encryption (jars don't use either).

import { inflateRawSync } from 'node:zlib';

export class ZipError extends Error {}

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

export class Zip {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  readonly entries = new Map<string, Entry>();

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new ZipError('Not a zip/jar file.');
    // End of central directory: scan back over a possible comment (max 64 KiB).
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
      if (this.view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new ZipError('Zip end-of-central-directory not found.');
    const count = this.view.getUint16(eocd + 10, true);
    let p = this.view.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let i = 0; i < count; i++) {
      if (p + 46 > bytes.length || this.view.getUint32(p, true) !== 0x02014b50) throw new ZipError('Corrupt zip central directory.');
      const nameLen = this.view.getUint16(p + 28, true);
      const extraLen = this.view.getUint16(p + 30, true);
      const commentLen = this.view.getUint16(p + 32, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      this.entries.set(name, {
        name,
        method: this.view.getUint16(p + 10, true),
        compressedSize: this.view.getUint32(p + 20, true),
        uncompressedSize: this.view.getUint32(p + 24, true),
        localOffset: this.view.getUint32(p + 42, true),
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Read one entry as text, or undefined if absent. */
  text(name: string): string | undefined {
    const e = this.entries.get(name);
    if (!e) return undefined;
    if (e.uncompressedSize > MAX_ENTRY_BYTES) throw new ZipError(`${name} is too large to read.`);
    const lh = e.localOffset;
    if (this.view.getUint32(lh, true) !== 0x04034b50) throw new ZipError('Corrupt zip local header.');
    const start = lh + 30 + this.view.getUint16(lh + 26, true) + this.view.getUint16(lh + 28, true);
    const data = this.bytes.subarray(start, start + e.compressedSize);
    let raw: Uint8Array;
    if (e.method === 0) raw = data;
    else if (e.method === 8) raw = inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
    else throw new ZipError(`Unsupported zip compression method ${e.method}.`);
    return new TextDecoder().decode(raw);
  }
}
