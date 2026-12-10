import { describe, expect, it } from "vitest";
import { REDACTED_PRIVATE_KEY, SecretOutputRedactor, cleanRemoteOutput, redactSecrets } from "./output.js";

describe("remote output", () => {
  it.each(["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "])("redacts every split point of a %sprivate key", (type) => {
    const text = `前😀\n-----BEGIN ${type}PRIVATE KEY-----\nSYNTHETIC_KEY\n-----END ${type}PRIVATE KEY-----\n后`;
    const bytes = Buffer.from(text);
    for (let split = 0; split <= bytes.length; split += 1) {
      const redactor = new SecretOutputRedactor();
      const parts = [redactor.write(bytes.subarray(0, split)), redactor.write(bytes.subarray(split)), redactor.end()];
      expect(parts.join(""), `split ${split}`).toBe(`前😀\n${REDACTED_PRIVATE_KEY}\n后`);
      for (const part of parts) expect(part).not.toContain("SYNTHETIC_KEY");
    }
  });

  it("discards an unfinished key and flushes harmless partial delimiters", () => {
    const hidden = new SecretOutputRedactor();
    expect(hidden.write(Buffer.from("-----BEGIN PRIVATE KEY-----\nSYNTHETIC_"))).toBe(REDACTED_PRIVATE_KEY);
    expect(hidden.write(Buffer.from("KEY")) + hidden.end()).toBe("");
    const plain = new SecretOutputRedactor();
    expect(plain.write(Buffer.from("hello---")) + plain.end()).toBe("hello---");
    expect(plain.end()).toBe("");
  });

  it("drops colour, cursor and title escapes", () => {
    expect(cleanRemoteOutput("\u001b[31mERROR\u001b[0m failed\n")).toBe("ERROR failed\n");
    expect(cleanRemoteOutput("\u001b[2K\u001b[1Gprogress 10%\n")).toBe("progress 10%\n");
    expect(cleanRemoteOutput("\u001b]0;root@box: ~\u0007# ls\n")).toBe("# ls\n");
    expect(cleanRemoteOutput("plain text\n")).toBe("plain text\n");
  });

  it("turns carriage-return redraws into plain lines", () => {
    expect(cleanRemoteOutput("50%\r100%\n")).toBe("50%\n100%\n");
    expect(cleanRemoteOutput("done\r\n")).toBe("done\n");
  });

  it("drops NUL and control bytes but keeps tabs and newlines", () => {
    expect(cleanRemoteOutput("a\u0000b\u0007c\u0008d\te\nf")).toBe("abcd\te\nf");
    expect(cleanRemoteOutput("del\u007f")).toBe("del");
  });

  it("masks private key blocks in both formats and leaves the rest alone", () => {
    const rsa = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----";
    const openssh = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----";
    expect(redactSecrets(`before\n${rsa}\nafter`)).toBe(`before\n${REDACTED_PRIVATE_KEY}\nafter`);
    expect(redactSecrets(`${openssh}\nexit 0`)).toBe(`${REDACTED_PRIVATE_KEY}\nexit 0`);
    expect(redactSecrets("deploy key id 4242, no key here\n")).toBe("deploy key id 4242, no key here\n");
    // A key cut off by truncation is masked to the end of what arrived.
    expect(redactSecrets("x\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow")).toBe(`x\n${REDACTED_PRIVATE_KEY}`);
  });
});
