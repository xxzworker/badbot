import { describe, it, expect } from "vitest";
import { getPeerGradient, getPeerInitial, TELEGRAM_PEER_GRADIENTS } from "./peerAvatar.js";

describe("peerAvatar", () => {
  it("extracts peer initial correctly for English and Chinese", () => {
    expect(getPeerInitial("hermes")).toBe("H");
    expect(getPeerInitial("管家群")).toBe("管");
    expect(getPeerInitial("   工作组")).toBe("工");
    expect(getPeerInitial("")).toBe("群");
  });

  it("deterministically assigns Telegram gradients", () => {
    const g1 = getPeerGradient("hermes");
    const g2 = getPeerGradient("hermes");
    expect(g1).toEqual(g2);
    expect(TELEGRAM_PEER_GRADIENTS).toContainEqual(g1);
  });
});
