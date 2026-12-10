import { expect, it } from "vitest";
import { crc32, zipFiles } from "./zip.js";

const bytes = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

it("checksums like every unzip tool", () => {
  expect(crc32(bytes("hello"))).toBe(0x3610a686);
  expect(crc32(bytes(""))).toBe(0);
});

it("stores each file under a unique UTF-8 name, with a directory that points back at it", async () => {
  const zip = new Uint8Array(await zipFiles([
    { name: "林夏-正面.png", bytes: bytes("front") },
    { name: "林夏-正面.png", bytes: bytes("again") },
  ]).arrayBuffer());
  const view = new DataView(zip.buffer);
  const end = zip.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  expect(view.getUint16(end + 10, true)).toBe(2);
  const names: string[] = [];
  let entry = view.getUint32(end + 16, true);
  for (let i = 0; i < 2; i++) {
    expect(view.getUint32(entry, true)).toBe(0x02014b50);
    const nameLength = view.getUint16(entry + 28, true);
    names.push(new TextDecoder().decode(zip.subarray(entry + 46, entry + 46 + nameLength)));
    const local = view.getUint32(entry + 42, true);
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const size = view.getUint32(local + 18, true);
    const data = zip.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
    expect(new TextDecoder().decode(data)).toBe(i === 0 ? "front" : "again");
    expect(view.getUint32(local + 14, true)).toBe(crc32(data));
    entry += 46 + nameLength;
  }
  expect(names).toEqual(["林夏-正面.png", "林夏-正面-2.png"]);
});
