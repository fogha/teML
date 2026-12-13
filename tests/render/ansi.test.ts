import { test, expect } from "vitest";
import { downgradeColor, renderAnsi, stylesNeedSgr } from "../../src/render/ansi.js";
import type { Capabilities } from "../../src/terminal/capabilities.js";

const caps = (colors: Capabilities["colors"]): Capabilities => ({
  colors,
  unicode: true,
  hyperlinks: true,
  width: 80,
  ambiguousWide: false,
});

test("hex downgrades to 256 then 16", () => {
  const hex = "#ff8800";
  expect(downgradeColor(hex, "truecolor", true)).toEqual([38, 2, 255, 136, 0]);
  expect(downgradeColor(hex, "ansi256", true)[0]).toBe(38);
  expect(downgradeColor(hex, "ansi16", true)[0]).toBeGreaterThanOrEqual(30);
});

test("bright hex colors downgrade to bright SGR codes without leaking bold", () => {
  expect(downgradeColor("#ff0000", "ansi16", true)).toEqual([91]);
  expect(downgradeColor("#ffff00", "ansi16", false)).toEqual([103]);
  expect(downgradeColor("#800000", "ansi16", true)).toEqual([31]);
  const out = renderAnsi(
    [
      [
        { text: "ERR", style: { fg: "#ff0000" } },
        { text: " hi", style: { bg: "#ffff00" } },
        { text: " plain", style: {} },
      ],
    ],
    caps("ansi16"),
  );
  expect(out).not.toMatch(/\x1b\[[0-9;]*\b1\b[0-9;]*m/);
  expect(out).toBe("\x1b[91mERR\x1b[39;103m hi\x1b[49m plain\x1b[0m\n");
});

test("named colors map to basic fg", () => {
  expect(downgradeColor("red", "ansi16", true)).toEqual([31]);
});

test("malformed runtime colors cannot produce NaN SGR parameters", () => {
  expect(downgradeColor("#zzz" as never, "truecolor", true)).toEqual([]);
  const out = renderAnsi([[{ text: "safe", style: { fg: "#zzz" as never } }]], caps("truecolor"));
  expect(out).not.toContain("NaN");
  expect(out).toBe("safe\n");
});

test("minimal style transitions skip identical spans", () => {
  const a = { fg: "green" as const, bold: true };
  expect(stylesNeedSgr(a, a, "truecolor")).toBe(false);
  expect(stylesNeedSgr(a, { fg: "green", bold: false }, "truecolor")).toBe(true);
});

test("style transitions explicitly disable previous attributes", () => {
  const out = renderAnsi(
    [
      [
        { text: "bold", style: { bold: true } },
        { text: "plain", style: {} },
      ],
    ],
    caps("ansi16"),
  );
  expect(out).toContain("\x1b[1mbold\x1b[22mplain");
});

test("strike SGR 9 opens and 29 closes", () => {
  const out = renderAnsi(
    [
      [
        { text: "before", style: {} },
        { text: "cut", style: { strike: true } },
        { text: "after", style: {} },
      ],
    ],
    caps("truecolor"),
  );
  expect(out).toContain("\x1b[9mcut\x1b[29mafter");
});

test("line-end reset emitted", () => {
  const out = renderAnsi([[{ text: "hi", style: { bold: true, fg: "red" } }]], caps("truecolor"));
  expect(out.endsWith("\n")).toBe(true);
  expect(out.includes("\x1b[0m\n")).toBe(true);
});

test("OSC8 hyperlinks wrap link text", () => {
  const out = renderAnsi(
    [[{ text: "click", style: { fg: "blue", href: "https://example.com" } }]],
    caps("truecolor"),
  );
  expect(out.includes("\x1b]8;;https://example.com\x1b\\")).toBe(true);
});

// The renderer is the last gate before the terminal. A control byte that
// reached a span by a path nobody enumerated must not be emitted as text —
// while the renderer's own SGR (S-2 single emitter) is untouched.
test("control bytes in span text are stripped, renderer SGR survives", () => {
  const out = renderAnsi(
    [[{ text: "safe\x1b[31mred\x1b]0;pwned\x07", style: { bold: true } }]],
    caps("truecolor"),
  );
  expect(out).not.toContain("\x1b[31mred");
  expect(out).not.toContain("\x1b]0;");
  expect(out).toContain("[31mred]0;pwned");
  expect(out).toContain("\x1b[1m");
});

test("no SGR when colors none", () => {
  const out = renderAnsi([[{ text: "plain", style: { fg: "red", bold: true } }]], caps("none"));
  expect(out.includes("\x1b[")).toBe(false);
});

test("256-colour backgrounds use SGR 48 and reset with 49", () => {
  const out = renderAnsi(
    [
      [
        { text: "a", style: { fg: "#ff8800", bg: "#003366" } },
        { text: "b", style: {} },
      ],
    ],
    caps("ansi256"),
  );
  const fg = downgradeColor("#ff8800", "ansi256", true);
  const bg = downgradeColor("#003366", "ansi256", false);
  expect(fg.slice(0, 2)).toEqual([38, 5]);
  expect(bg.slice(0, 2)).toEqual([48, 5]);
  expect(out).toBe(`\x1b[${[...fg, ...bg].join(";")}ma\x1b[39;49mb\x1b[0m\n`);
});

test("OSC 8 is not emitted for hrefs carrying C0 or C1 control characters", () => {
  for (const href of [
    "https://e.test/\u009b31m",
    "https://e.test/\u009dx",
    "https://e.test/\x07",
  ]) {
    const out = renderAnsi([[{ text: "click", style: { href } }]], caps("truecolor"));
    expect(out).not.toContain("\x1b]8");
    expect(out).toContain("click");
  }
});

test("OSC 8 is not emitted when URLs are shown inline", () => {
  const style = { href: "https://example.com" };
  const shown = renderAnsi([[{ text: "x", style }]], { ...caps("truecolor"), showUrls: true });
  expect(shown).not.toContain("\x1b]8");
  const linked = renderAnsi([[{ text: "x", style }]], caps("truecolor"));
  expect(linked).toContain("\x1b]8;;https://example.com\x1b\\");
});

test("OSC 8 is withheld exactly for hrefs with C0, DEL, or C1 code units", () => {
  const caps: Capabilities = {
    colors: "none",
    unicode: true,
    hyperlinks: true,
    width: 80,
    ambiguousWide: false,
  };
  const linked = (cp: number) =>
    renderAnsi(
      [[{ text: "x", style: { href: `https://e.test/${String.fromCharCode(cp)}` } }]],
      caps,
    ).includes("\x1b]8;");
  for (const cp of [0x00, 0x1f, 0x7f, 0x80, 0x9b, 0x9f])
    expect(linked(cp), cp.toString(16)).toBe(false);
  for (const cp of [0x20, 0x7e, 0xa0, 0xe9]) expect(linked(cp), cp.toString(16)).toBe(true);
});
