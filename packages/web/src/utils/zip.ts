/** CRC-32 (IEEE), the checksum every ZIP entry carries. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** "a.png" twice becomes "a.png" and "a-2.png": an archive holds one file per name. */
function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  for (let n = 2; taken.has(candidate); n++) candidate = name.replace(/(\.[^.]*)?$/, (ext) => `-${String(n)}${ext}`);
  taken.add(candidate);
  return candidate;
}

/**
 * One ZIP holding the files as they are: pictures are compressed already, so nothing is deflated.
 * Names are UTF-8 (flag bit 11), which every current unzip tool reads.
 */
export function zipFiles(files: ReadonlyArray<{ name: string; bytes: Uint8Array<ArrayBuffer> }>, now = new Date()): Blob {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const encoder = new TextEncoder();
  const taken = new Set<string>();
  const parts: BlobPart[] = [];
  const directory: BlobPart[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const file of files) {
    const name = encoder.encode(uniqueName(file.name, taken));
    const crc = crc32(file.bytes);
    // the fields a local header and a directory entry share, in the same order
    const shared = (view: DataView, at: number) => {
      view.setUint16(at - 4, 0x0800, true);
      view.setUint16(at, time, true);
      view.setUint16(at + 2, date, true);
      view.setUint32(at + 4, crc, true);
      view.setUint32(at + 8, file.bytes.length, true);
      view.setUint32(at + 12, file.bytes.length, true);
      view.setUint16(at + 16, name.length, true);
    };
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    shared(local, 10);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    shared(entry, 12);
    entry.setUint32(42, offset, true);
    parts.push(local, name, file.bytes);
    directory.push(entry, name);
    offset += 30 + name.length + file.bytes.length;
    directorySize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], { type: "application/zip" });
}
