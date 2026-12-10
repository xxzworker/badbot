import { describe, expect, it } from "vitest";
import { parseMultipartFile } from "./multipart.js";

function body(data: Buffer, disposition = 'name="file"; filename="example.txt"'): Buffer {
  return Buffer.concat([
    Buffer.from(`--pibot\r\nContent-Disposition: form-data; ${disposition}\r\nContent-Type: text/plain\r\n\r\n`),
    data,
    Buffer.from("\r\n--pibot--\r\n"),
  ]);
}

describe("multipart file parsing", () => {
  it("preserves boundary-like bytes inside file contents", () => {
    const data = Buffer.from("before--pibot\r\ninside\r\n--pibot-extra\r\nend\0", "utf8");
    expect(parseMultipartFile(body(data), "multipart/form-data; boundary=pibot").data).toEqual(data);
  });

  it("does not mistake high-bit binary bytes for CRLF framing", () => {
    const data = Buffer.concat([Buffer.from("before"), Buffer.from([0x8d, 0x8a]), Buffer.from("--pibot"), Buffer.from([0x8d, 0x8a]), Buffer.from("after")]);
    expect(parseMultipartFile(body(data), "multipart/form-data; boundary=pibot").data).toEqual(data);
  });

  it("reads the field name independently of disposition parameter order", () => {
    const data = Buffer.from("hello");
    expect(parseMultipartFile(body(data, 'filename="example.txt"; name="file"'), 'multipart/form-data; boundary="pibot"')).toMatchObject({
      fieldName: "file", filename: "example.txt", data,
    });
  });

});
