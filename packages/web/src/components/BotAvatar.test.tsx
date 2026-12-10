import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BotAvatar,
  DEFAULT_BOT_ACCENT,
  Mascot,
  MASCOT_IDS,
  botAvatarOf,
  defaultMascotId,
  isInkAccent,
  mascotAccent,
  mascotAvatar,
  mascotColor,
} from "./BotAvatar.js";
import {
  CADENCE,
  EXPRESSIONS,
  EXPRESSION_IDS,
  faceAttrs,
  faceVector,
  pickNext,
  poolFor,
  springStep,
} from "./mascotFace.js";
import { followPointer, gazeOffset, gazeTransform, leanTransform } from "./mascotGaze.js";

describe("BotAvatar", () => {
  it("renders default hex mascot when avatar is empty or default", () => {
    const htmlEmpty = renderToStaticMarkup(<BotAvatar />);
    expect(htmlEmpty).toContain("bot-mascot");
    expect(htmlEmpty).toContain("#ee7a32");

    const htmlNull = renderToStaticMarkup(<BotAvatar avatar={null} />);
    expect(htmlNull).toContain("bot-mascot");

    const htmlDefault = renderToStaticMarkup(<BotAvatar avatar="🤖" />);
    expect(htmlDefault).toContain("bot-mascot");
  });

  it("renders custom emoji when avatar is not a mascot", () => {
    const html = renderToStaticMarkup(<BotAvatar avatar="🦉" />);
    expect(html).toBe("🦉");
  });

  it("nests flip > lean > body > gaze > eyes so no two effects share a transform", () => {
    for (const id of MASCOT_IDS) {
      const html = renderToStaticMarkup(<BotAvatar avatar={mascotAvatar(id)} />);
      expect(html).toContain("bot-mascot");
      expect(html).toMatch(/<path class="mascot-shape" d="M[^"]+Z"/);
      const flip = html.indexOf('class="mascot-flip"');
      const lean = html.indexOf('class="mascot-lean"');
      const body = html.indexOf('class="mascot-body"');
      expect(flip).toBeGreaterThan(-1);
      expect(lean).toBeGreaterThan(flip);
      expect(body).toBeGreaterThan(lean);
      const gaze = html.indexOf('class="mascot-gaze"');
      const eyes = html.indexOf('class="mascot-eyes"');
      expect(body).toBeGreaterThan(-1);
      expect(gaze).toBeGreaterThan(body);
      expect(eyes).toBeGreaterThan(gaze);
    }
  });

  it("draws two small white eyes with no pupils, >< for the squint mascots", () => {
    for (const id of MASCOT_IDS) {
      const html = renderToStaticMarkup(<Mascot id={id} />);
      const eyes = html.match(/<path class="mascot-eye"[^>]*>/g) ?? [];
      expect(eyes).toHaveLength(2);
      const squint = ["giggle", "mochi", "dizzy", "pout"].includes(id);
      for (const eye of eyes) {
        // Ovals are filled, the > < chevrons are stroked.
        expect(eye).toContain(squint ? 'fill-opacity="0"' : 'fill-opacity="1"');
      }
      expect(html).not.toMatch(/<circle[^>]*fill="#18181c"/);
    }
  });

  it("gives each mascot its own clean outline", () => {
    const outlines = MASCOT_IDS.map((id) => {
      const html = renderToStaticMarkup(<Mascot id={id} />);
      return /class="mascot-shape" d="([^"]+)"/.exec(html)?.[1];
    });
    expect(new Set(outlines).size).toBe(MASCOT_IDS.length);
  });

  it("keeps the body group animatable when idle and marks busy turns for the jiggle", () => {
    const idleHtml = renderToStaticMarkup(<Mascot id="hex" />);
    expect(idleHtml).toContain("mascot-body");
    expect(idleHtml).not.toContain("is-busy");

    const staticHtml = renderToStaticMarkup(<Mascot id="hex" animated={false} />);
    expect(staticHtml).toContain("mascot-body");

    const runningHtml = renderToStaticMarkup(<Mascot id="hex" state="running" />);
    expect(runningHtml).toContain("is-busy");

    const replyingHtml = renderToStaticMarkup(
      <Mascot id="hex" activity={{ kind: "replying", label: "回复中...", since: Date.now() }} />
    );
    expect(replyingHtml).toContain("is-replying");
    expect(replyingHtml).toContain("is-busy");
    // The face layer lives in the gaze group, so every expression keeps looking at the pointer.
    expect(replyingHtml.indexOf('data-face="replying"')).toBeGreaterThan(replyingHtml.indexOf("mascot-gaze"));
  });

  it("renders state classes for thinking and replying", () => {
    const thinkingHtml = renderToStaticMarkup(
      <Mascot id="hex" activity={{ kind: "thinking", label: "思考中...", since: Date.now() }} />
    );
    expect(thinkingHtml).toContain("is-thinking");

    const replyingHtml = renderToStaticMarkup(
      <Mascot id="hex" activity={{ kind: "replying", label: "回复中...", since: Date.now() }} />
    );
    expect(replyingHtml).toContain("is-replying");

    const waitingHtml = renderToStaticMarkup(
      <Mascot id="hex" state="waiting_approval" />
    );
    expect(waitingHtml).toContain("is-waiting");
  });

  it("keeps the stored mascot ids and colours", () => {
    expect(MASCOT_IDS.slice(0, 13)).toEqual(["hex", "boost", "turbo", "nerd", "ink", "mint", "star", "grape", "peach", "giggle", "mochi", "dizzy", "pout"]);

    const boostHtml = renderToStaticMarkup(<BotAvatar avatar="mascot:boost" />);
    expect(boostHtml).toContain("#f59e0b");

    const turboHtml = renderToStaticMarkup(<BotAvatar avatar="mascot:turbo" />);
    expect(turboHtml).toContain("#1680f3");

    // The nerd keeps thin glasses that ride along with its eyes.
    const nerdHtml = renderToStaticMarkup(<BotAvatar avatar="mascot:nerd" />);
    expect(nerdHtml.indexOf("mascot-glasses")).toBeGreaterThan(nerdHtml.indexOf("mascot-gaze"));
  });
});

describe("mascot gaze", () => {
  const rect = { left: 100, top: 100, width: 40, height: 40 }; // centre (120, 120), half-size 20
  const limits = { maxX: 6, maxY: 4 };

  it("looks straight ahead when the pointer is on the centre", () => {
    expect(gazeOffset(rect, 120, 120, limits)).toEqual({ x: 0, y: 0, turn: 0, lift: 0 });
    expect(gazeTransform(gazeOffset(rect, 120, 120, limits))).toBe("");
    expect(leanTransform(gazeOffset(rect, 120, 120, limits))).toBe("");
  });

  it("reaches the limit at the avatar's own edge and never goes past it", () => {
    const right = gazeOffset(rect, 140, 120, limits);
    expect(right.x).toBeCloseTo(6);
    expect(right.y).toBeCloseTo(0);

    const corner = gazeOffset(rect, 100, 100, limits);
    expect(corner.x).toBeLessThan(0);
    expect(corner.y).toBeLessThan(0);
    expect((corner.x / 6) ** 2 + (corner.y / 4) ** 2).toBeLessThanOrEqual(1.0001);

    const near = gazeOffset(rect, 125, 120, limits);
    expect(near.x).toBeGreaterThan(0);
    expect(near.x).toBeLessThan(right.x);
  });

  it("leans the body the same way the eyes look, gently", () => {
    expect(gazeTransform({ x: 6, y: 0, turn: 1, lift: 0 })).toBe("translate(6.00px, 0.00px) scaleX(0.900)");
    expect(leanTransform({ x: 6, y: 0, turn: 1, lift: 0 })).toBe("translate(1.40px, 0.00px) rotate(5.00deg)");
    expect(leanTransform({ x: -6, y: 0, turn: -1, lift: 0 })).toContain("rotate(-5.00deg)");
  });
});

/** A stand-in avatar element: just enough DOM for followPointer, no browser needed. */
class FakeHost extends EventTarget {
  classList = {
    add(_token: string) {},
    remove(_token: string) {},
  };
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 40, height: 40 };
  }
  pointer(type: string, clientX = 0, clientY = 0) {
    this.dispatchEvent(Object.assign(new Event(type), { clientX, clientY }));
  }
}
const styled = () => ({ style: { transform: "" } });

describe("hover-only follow", () => {
  it("stays centred until the pointer is over that avatar", () => {
    const host = new FakeHost();
    const gaze = styled();
    const lean = styled();
    followPointer(host, gaze, lean, { maxX: 6, maxY: 4 });
    expect(gaze.style.transform).toBe("");
    expect(lean.style.transform).toBe("");
  });

  it("follows while hovered and glides back to centre on leave", () => {
    const host = new FakeHost();
    const gaze = styled();
    const lean = styled();
    followPointer(host, gaze, lean, { maxX: 6, maxY: 4 });

    host.pointer("pointerenter", 40, 20); // right edge
    expect(gaze.style.transform).toMatch(/^translate\(6\.00px, 0\.00px\)/);
    expect(lean.style.transform).toContain("rotate(5.00deg)");

    host.pointer("pointermove", 0, 20); // left edge
    expect(gaze.style.transform).toMatch(/^translate\(-6\.00px/);
    expect(lean.style.transform).toContain("rotate(-5.00deg)");

    host.pointer("pointerleave");
    expect(gaze.style.transform).toBe("");
    expect(lean.style.transform).toBe("");
  });

  it("only the hovered avatar moves; its neighbours stay at rest", () => {
    const a = new FakeHost();
    const b = new FakeHost();
    const gazeA = styled();
    const gazeB = styled();
    followPointer(a, gazeA, null, { maxX: 6, maxY: 4 });
    followPointer(b, gazeB, null, { maxX: 6, maxY: 4 });

    a.pointer("pointermove", 40, 20);
    expect(gazeA.style.transform).not.toBe("");
    expect(gazeB.style.transform).toBe("");
  });

  it("stops listening after unsubscribe and resets the eyes", () => {
    const host = new FakeHost();
    const gaze = styled();
    const stop = followPointer(host, gaze, null, { maxX: 6, maxY: 4 });
    host.pointer("pointermove", 40, 20);
    stop();
    expect(gaze.style.transform).toBe("");
    host.pointer("pointermove", 40, 20);
    expect(gaze.style.transform).toBe("");
  });
});

describe("default mascot per bot", () => {
  it("gives the same bot the same mascot every time", () => {
    expect(defaultMascotId("bot-guanjia")).toBe(defaultMascotId("bot-guanjia"));
    expect(botAvatarOf({ id: "bot-guanjia" })).toBe(botAvatarOf({ id: "bot-guanjia", avatar: null }));
    expect(botAvatarOf({ id: "bot-guanjia", avatar: "" })).toBe("mascot:" + defaultMascotId("bot-guanjia"));
    // The stored "no avatar" emoji means the same thing as an empty avatar.
    expect(botAvatarOf({ id: "bot-guanjia", avatar: "🤖" })).toBe(botAvatarOf({ id: "bot-guanjia" }));
  });

  it("spreads distinct bots over the mascot pool", () => {
    const ids = ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5", "bot-6"];
    const picked = ids.map((id) => defaultMascotId(id));
    expect(new Set(picked).size).toBeGreaterThanOrEqual(5);
    for (const id of picked) expect(MASCOT_IDS).toContain(id);
  });

  it("keeps a picked avatar, including an explicitly chosen hex", () => {
    expect(botAvatarOf({ id: "bot-1", avatar: "mascot:hex" })).toBe("mascot:hex");
    expect(botAvatarOf({ id: "bot-1", avatar: "🦉" })).toBe("🦉");
    expect(botAvatarOf({ id: "bot-1", avatar: "https://x.test/a.png" })).toBe("https://x.test/a.png");
    // No id and no name: nothing to hash, keep the old single default.
    expect(botAvatarOf({})).toBe("mascot:hex");
    expect(botAvatarOf(null)).toBeNull();
  });
});

describe("mascotAccent", () => {
  const contrast = (hex: string) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const ch = (v: number) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const l = 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
    return 1.05 / (l + 0.05);
  };

  it("keeps a mascot colour that already reads under white text", () => {
    expect(mascotAccent("mascot:turbo")).toBe("#1680f3");
    expect(mascotAccent("mascot:grape")).toBe("#8a63e8");
  });

  it("deepens bright mascot colours until white text reads", () => {
    for (const id of MASCOT_IDS) {
      expect(contrast(mascotAccent(mascotAvatar(id)))).toBeGreaterThanOrEqual(3.5);
    }
    // the default hex mascot's orange becomes an amber, same hue family
    const hex = mascotAccent(undefined);
    expect(hex).not.toBe("#ee7a32");
    expect(hex).toBe(mascotAccent("mascot:hex"));
    expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("falls back to the default accent for an emoji avatar", () => {
    expect(mascotAccent("🐱")).toBe(DEFAULT_BOT_ACCENT);
    expect(mascotColor("🐱")).toBeNull();
    expect(mascotColor("mascot:mint")).toBe("#22c55e");
  });

  it("flags near-black accents for the dark-mode lift", () => {
    expect(isInkAccent(mascotAccent("mascot:nerd"))).toBe(true);
    expect(isInkAccent(mascotAccent("mascot:ink"))).toBe(true);
    expect(isInkAccent(mascotAccent("mascot:turbo"))).toBe(false);
  });
});

describe("mascot faces", () => {
  it("maps each activity to its own face mood", () => {
    const face = (el: React.ReactElement) => /data-face="(\w+)"/.exec(renderToStaticMarkup(el))?.[1];
    expect(face(<Mascot id="hex" />)).toBe("idle");
    expect(face(<Mascot id="hex" state="running" />)).toBe("busy");
    expect(face(<Mascot id="hex" activity={{ kind: "thinking", label: "思考中...", since: 1 }} />)).toBe("thinking");
    expect(face(<Mascot id="hex" activity={{ kind: "replying", label: "回复中...", since: 1 }} />)).toBe("replying");
    expect(face(<Mascot id="hex" state="waiting_approval" />)).toBe("waiting");
  });

  it("keeps small pools that start on a fitting face and include the mascot's own rest face", () => {
    expect(poolFor("replying", "open")[0]).toBe("happy");
    expect(poolFor("thinking", "open")[0]).toBe("focused");
    expect(poolFor("idle", "squint")).toContain("squint");
    expect(poolFor("replying", "squint")).toContain("squint");
    for (const mood of ["idle", "thinking", "busy", "replying", "waiting"] as const) {
      for (const id of poolFor(mood, "open")) expect(EXPRESSION_IDS).toContain(id);
      const [lo, hi] = CADENCE[mood];
      expect(lo).toBeLessThan(hi);
    }
  });

  it("never picks the same face twice in a row when the pool has others", () => {
    const pool = poolFor("thinking", "open");
    for (const r of [0, 0.3, 0.6, 0.99]) expect(pickNext(pool, "focused", () => r)).not.toBe("focused");
  });

  it("gives every expression the same vector shape so any face can morph into any other", () => {
    const len = faceVector(EXPRESSIONS.open).length;
    for (const id of EXPRESSION_IDS) expect(faceVector(EXPRESSIONS[id])).toHaveLength(len);
  });

  it("springs smoothly from one face to another without overshooting wildly", () => {
    const from = faceVector(EXPRESSIONS.open);
    const to = faceVector(EXPRESSIONS.happy);
    const s = { x: [...from], v: from.map(() => 0) };
    springStep(s, to);
    // One 1/120 s step moves only a little: no snap.
    expect(Math.abs(s.x[3]! - from[3]!)).toBeLessThan(0.05);
    let steps = 1;
    while (!springStep(s, to) && steps < 1000) steps++;
    expect(steps).toBeLessThan(240); // settles within ~2 s
    expect(s.x).toEqual(to);
    const [left] = faceAttrs(s.x, { cx: 32, cy: 32, gap: 6, rx: 3, ry: 4 });
    expect(left.fillOpacity).toBe(0);
    expect(left.strokeWidth).toBeCloseTo(2.4);
  });
});
