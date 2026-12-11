import { describe, expect, test } from "vitest";
import { createInputDecoder } from "../../../src/terminal/client/input.js";

describe("terminal input decoder", () => {
  test("decodes fragmented and combined key sequences", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[")).toEqual([]);
    expect(decoder.push("Axy")).toEqual([
      { type: "key", key: "up" },
      { type: "char", char: "x" },
      { type: "char", char: "y" },
    ]);
  });

  test("decodes navigation keys and a standalone escape", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[3~")).toEqual([
      { type: "key", key: "pageUp" },
      { type: "key", key: "pageDown" },
      { type: "key", key: "home" },
      { type: "key", key: "end" },
      { type: "key", key: "delete" },
    ]);
    expect(decoder.push("\x1b")).toEqual([]);
    expect(decoder.flush()).toEqual([{ type: "key", key: "escape" }]);
  });

  test("decodes function keys and xterm modifiers across fragmented chunks", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[1")).toEqual([]);
    expect(decoder.push(";5A\x1b[3;3~\x1bOP\x1b[24~\x1b[13;5u")).toEqual([
      { type: "key", key: "up", modifiers: { ctrl: true } },
      { type: "key", key: "delete", modifiers: { alt: true } },
      { type: "key", key: "f1" },
      { type: "key", key: "f12" },
      { type: "key", key: "enter", modifiers: { ctrl: true } },
    ]);
  });

  test("decodes SS3 application-mode navigation and Alt+Arrow", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1bOA\x1bOB\x1bOC\x1bOD\x1bOH\x1bOF\x1b[1;3D")).toEqual([
      { type: "key", key: "up" },
      { type: "key", key: "down" },
      { type: "key", key: "right" },
      { type: "key", key: "left" },
      { type: "key", key: "home" },
      { type: "key", key: "end" },
      { type: "key", key: "left", modifiers: { alt: true } },
    ]);
  });

  test("drops complete unknown escape sequences instead of leaking literal input", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[99~x")).toEqual([{ type: "char", char: "x" }]);
  });

  test("decodes SGR pointer and wheel events across chunks", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[<0;4;")).toEqual([]);
    expect(decoder.push("3M\x1b[<64;1;1M\x1b[<65;1;1M")).toEqual([
      { type: "pointer", row: 2, col: 3, button: 0 },
      { type: "wheel", delta: -1 },
      { type: "wheel", delta: 1 },
    ]);
  });

  test("keeps Unicode graphemes as complete code points", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("🙂")).toEqual([{ type: "char", char: "🙂" }]);
  });

  test("consumes private-marker CSI replies instead of stalling the buffer", () => {
    // A DA reply (`ESC[?1;2c`) used to stop matching at `?` and wedge every
    // following byte behind it.
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[?1;2")).toEqual([]);
    expect(decoder.push("cabc")).toEqual([
      { type: "char", char: "a" },
      { type: "char", char: "b" },
      { type: "char", char: "c" },
    ]);
    expect(decoder.push("\x1b[>0;95;0c\x1b[Ix")).toEqual([{ type: "char", char: "x" }]);
  });

  test("a malformed CSI reports Escape and keeps decoding what follows", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[12\x01z")).toEqual([
      { type: "key", key: "escape" },
      { type: "char", char: "\x01" },
      { type: "char", char: "z" },
    ]);
  });

  test("Alt+letter delivers the letter without a stray Escape", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1bbword")).toEqual([
      { type: "char", char: "b" },
      { type: "char", char: "w" },
      { type: "char", char: "o" },
      { type: "char", char: "r" },
      { type: "char", char: "d" },
    ]);
    expect(decoder.push("\x1b\r\x1b\x7f")).toEqual([
      { type: "key", key: "enter", modifiers: { alt: true } },
      { type: "key", key: "backspace", modifiers: { alt: true } },
    ]);
  });

  test("bracketed paste is literal text even when split across chunks", () => {
    const decoder = createInputDecoder();
    expect(decoder.push("\x1b[200~hel")).toEqual([{ type: "char", char: "hel" }]);
    // Newlines, tabs and escapes inside a paste are content, never keys.
    expect(decoder.push("lo\r\n\t\x1b[A")).toEqual([{ type: "char", char: "lo\r\n\t\x1b[A" }]);
    // A partial end marker is held back, and a flush does not end the paste.
    expect(decoder.push("!\x1b[20")).toEqual([{ type: "char", char: "!" }]);
    expect(decoder.flush()).toEqual([]);
    expect(decoder.push("1~\r")).toEqual([{ type: "key", key: "enter" }]);
  });
});

test("Shift+Tab (CSI Z) is distinct from Tab", () => {
  const decoder = createInputDecoder();
  expect(decoder.push("\t\x1b[Z")).toEqual([
    { type: "key", key: "tab" },
    { type: "key", key: "shiftTab" },
  ]);
  // With modifiers (Ctrl+Shift+Tab under xterm) it arrives as CSI 1;5 Z.
  expect(decoder.push("\x1b[1;5Z")).toEqual([
    { type: "key", key: "shiftTab", modifiers: { ctrl: true } },
  ]);
});

test("a UTF-8 character split across reads decodes once, even after an escape-timer flush", () => {
  const decoder = createInputDecoder();
  const bytes = Buffer.from("é🙂", "utf8");
  const events = [
    ...decoder.push(bytes.subarray(0, 1)),
    ...decoder.flush(),
    ...decoder.push(bytes.subarray(1, 4)),
    ...decoder.flush(),
    ...decoder.push(bytes.subarray(4)),
    ...decoder.flush(),
  ];
  expect(events.map((e) => (e.type === "char" ? e.char : e.type)).join("")).toBe("é🙂");
});
