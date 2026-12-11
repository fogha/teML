import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import type { DetailedLayout } from "../../src/layout/regions.js";
import {
  ReaderSession,
  confirmExternalLines,
  resolveReaderTarget,
  withinRoot,
  type ReaderEffect,
} from "../../src/reader/session.js";
import type { Capabilities } from "../../src/terminal/capabilities.js";

// The Reader resolves link targets through node:path, so these fixtures have to
// be native paths: on Windows a "/docs/x.teml" literal would never equal the
// "D:\docs\x.teml" the session actually produces.
const root = resolve("/docs");
const docPath = (...segments: string[]) => resolve(root, ...segments);

const caps: Capabilities = {
  colors: "none",
  unicode: true,
  hyperlinks: true,
  width: 30,
  ambiguousWide: false,
};

function detailed(): DetailedLayout {
  return {
    lines: [
      [{ text: "Title", style: {} }],
      [{ text: "alpha", style: {} }],
      [{ text: "local", style: { href: "next.teml" } }],
      [{ text: "external", style: { href: "https://example.test/" } }],
      [{ text: "omega alpha", style: {} }],
      [{ text: "end", style: {} }],
    ],
    links: [
      { id: "link-1", href: "next.teml", row: 2, colStart: 0, colEnd: 5, label: "local" },
      {
        id: "link-2",
        href: "https://example.test/",
        row: 3,
        colStart: 0,
        colEnd: 8,
        label: "external",
      },
    ],
    headings: [
      { id: "heading-1", level: 1, row: 0, text: "Title" },
      { id: "heading-2", level: 2, row: 5, text: "End" },
    ],
  };
}

function session(): ReaderSession {
  return new ReaderSession({
    rootPath: root,
    currentPath: docPath("index.teml"),
    title: "Index",
    detailed: detailed(),
    viewport: { cols: 30, rows: 4, statusRows: 1 },
    caps,
  });
}

function effectOf<T extends ReaderEffect["type"]>(
  effects: ReaderEffect[],
  type: T,
): Extract<ReaderEffect, { type: T }> | undefined {
  return effects.find(
    (effect): effect is Extract<ReaderEffect, { type: T }> => effect.type === type,
  );
}

describe("ReaderSession", () => {
  test("relayout rebuilds search coordinates and preserves the active result", () => {
    const reader = session();
    reader.handle({ type: "char", char: "/" });
    reader.handle({ type: "char", char: "alpha" });
    reader.handle({ type: "key", key: "enter" });
    reader.handle({ type: "char", char: "n" });
    const next = detailed();
    next.lines = [[], ...next.lines.slice(0, 3), [], ...next.lines.slice(3), [], []];
    reader.replaceLayout(next, { cols: 20, rows: 4, statusRows: 1 });
    expect(reader.state().search).toMatchObject({ rows: [2, 6], index: 1 });
    expect(reader.state().scrollRow).toBeGreaterThanOrEqual(4);
    reader.handle({ type: "char", char: "n" });
    expect(reader.state().scrollRow).toBe(2);
  });

  test("TOC selection stays visible when the terminal is short or resized", () => {
    const reader = session();
    const next = detailed();
    next.headings = Array.from({ length: 12 }, (_, index) => ({
      id: `h${index}`,
      level: 1,
      row: index,
      text: `Section ${index + 1}`,
    }));
    reader.replaceLayout(next);
    reader.handle({ type: "char", char: "t" });
    let effects: ReaderEffect[] = [];
    for (let index = 0; index < 8; index++) effects = reader.handle({ type: "key", key: "down" });
    const text = (events: ReaderEffect[]) => JSON.stringify(effectOf(events, "frame")?.frame.lines);
    expect(text(effects)).toContain("▸ Section 9");
    expect(text(reader.setViewport({ cols: 20, rows: 2, statusRows: 1 }))).toContain("▸ Section 9");
  });

  test("malformed enabled file links are rejected without throwing", () => {
    expect(
      resolveReaderTarget("file:///docs/bad%2Fname.md", docPath("index.teml"), root, true),
    ).toMatchObject({ kind: "rejected" });
  });

  test("scrolls, pages, and clamps at document boundaries", () => {
    const reader = session();
    reader.handle({ type: "key", key: "down" });
    expect(reader.state().scrollRow).toBe(1);
    reader.handle({ type: "key", key: "pageDown" });
    expect(reader.state().scrollRow).toBe(3);
    reader.handle({ type: "key", key: "end" });
    expect(reader.state().scrollRow).toBe(3);
    reader.handle({ type: "key", key: "home" });
    expect(reader.state().scrollRow).toBe(0);
  });

  test("cycles links, keeps focus visible, and requests local navigation", () => {
    const reader = session();
    reader.handle({ type: "key", key: "tab" });
    expect(reader.state().focusedLinkId).toBe("link-1");
    const effects = reader.handle({ type: "key", key: "enter" });
    expect(effectOf(effects, "navigate")).toEqual({
      type: "navigate",
      path: docPath("next.teml"),
      anchor: undefined,
      history: "push",
    });
  });

  test("requires explicit confirmation before external open", () => {
    const reader = session();
    reader.handle({ type: "key", key: "tab" });
    reader.handle({ type: "key", key: "tab" });
    expect(effectOf(reader.handle({ type: "key", key: "enter" }), "openExternal")).toBeUndefined();
    expect(reader.state().mode).toBe("confirmExternal");
    const confirmed = reader.handle({ type: "key", key: "enter" });
    expect(effectOf(confirmed, "openExternal")?.url).toBe("https://example.test/");
  });

  test("incremental search and next result update the viewport", () => {
    const reader = session();
    reader.handle({ type: "char", char: "/" });
    for (const char of "alpha") reader.handle({ type: "char", char });
    expect(reader.state().search?.rows).toEqual([1, 4]);
    reader.handle({ type: "key", key: "enter" });
    reader.handle({ type: "char", char: "n" });
    expect(reader.state().scrollRow).toBe(3);
  });

  test("TOC selection scrolls to a heading", () => {
    const reader = session();
    reader.handle({ type: "char", char: "t" });
    reader.handle({ type: "key", key: "down" });
    reader.handle({ type: "key", key: "enter" });
    expect(reader.state().mode).toBe("document");
    expect(reader.state().scrollRow).toBe(3);
  });

  test("history restores prior document position", () => {
    const reader = session();
    reader.handle({ type: "key", key: "down" });
    reader.setDocument(docPath("next.teml"), "Next", detailed(), "push");
    expect(reader.state().historyIndex).toBe(1);
    const back = reader.handle({ type: "char", char: "b" });
    expect(effectOf(back, "navigate")).toMatchObject({
      path: docPath("index.teml"),
      history: "restore",
    });
    reader.setDocument(docPath("index.teml"), "Index", detailed(), "restore");
    expect(reader.state().scrollRow).toBe(1);
  });

  test("failed history navigation commits nothing until a retry succeeds", () => {
    const reader = session();
    reader.handle({ type: "key", key: "down" });
    reader.setDocument(docPath("next.teml"), "Next", detailed(), "push");

    expect(effectOf(reader.handle({ type: "char", char: "b" }), "navigate")?.path).toBe(
      docPath("index.teml"),
    );
    expect(reader.state()).toMatchObject({
      historyIndex: 1,
      currentPath: docPath("next.teml"),
    });
    reader.report("cannot open target");
    expect(reader.state().message).toBe("cannot open target");

    reader.handle({ type: "char", char: "b" });
    reader.setDocument(docPath("index.teml"), "Index", detailed(), "restore");
    expect(reader.state()).toMatchObject({ historyIndex: 0, scrollRow: 1 });

    reader.handle({ type: "char", char: "f" });
    reader.report("forward target missing");
    expect(reader.state()).toMatchObject({
      historyIndex: 0,
      currentPath: docPath("index.teml"),
    });
  });

  test("resize clamps state and emits a full-sized frame", () => {
    const reader = session();
    const effects = reader.handle({ type: "resize", cols: 10, rows: 2 });
    const frame = effectOf(effects, "frame")?.frame;
    expect(frame).toMatchObject({ cols: 10, rows: 2 });
    expect(frame?.lines).toHaveLength(2);
  });

  test("pointer clicks while an overlay is open cannot activate a background link", () => {
    const reader = session();
    reader.handle({ type: "char", char: "t" }); // open TOC overlay
    expect(reader.state().mode).toBe("toc");
    // Row 2/col 0-5 is where "local" (link-1) sits in the document body.
    const effects = reader.handle({ type: "pointer", row: 2, col: 0, button: 0 });
    expect(effectOf(effects, "navigate")).toBeUndefined();
    expect(reader.state().mode).toBe("toc");
  });

  test("mouse wheel while an overlay is open does not move the hidden scroll position", () => {
    const reader = session();
    reader.handle({ type: "char", char: "?" }); // open help overlay
    expect(reader.state().mode).toBe("help");
    reader.handle({ type: "wheel", delta: 1 });
    reader.handle({ type: "key", key: "escape" });
    expect(reader.state().mode).toBe("document");
    expect(reader.state().scrollRow).toBe(0);
  });
});

describe("Reader navigation confinement", () => {
  test("allows local descendants and rejects root escape", () => {
    expect(resolveReaderTarget("chapter/a.teml", docPath("index.teml"), root)).toMatchObject({
      kind: "local",
      path: docPath("chapter", "a.teml"),
    });
    expect(resolveReaderTarget("../secret.teml", docPath("index.teml"), root)).toEqual({
      kind: "rejected",
      reason: "link is outside the document root",
    });
  });

  test("treats a drive-qualified target as a path, not a 'c:' scheme", () => {
    // Directory listings build absolute hrefs, so on Windows every entry arrives
    // here as "D:\docs\a.teml". new URL() reads the drive letter as a scheme,
    // which used to reject the whole listing as unsupported and made directory
    // browsing impossible there.
    const target = docPath("a.teml");
    expect(resolveReaderTarget(target, docPath("index.teml"), root)).toMatchObject({
      kind: "local",
      path: target,
    });
    // A target on another drive really is outside the root, so it stays refused
    // — but for that reason, never as an unrecognized URL scheme.
    const foreign = resolveReaderTarget("Z:\\elsewhere\\a.teml", docPath("index.teml"), root);
    expect(foreign.kind === "rejected" ? foreign.reason : "").not.toContain("scheme");
  });

  test("separates anchors and external URLs", () => {
    expect(resolveReaderTarget("#install", docPath("index.teml"), root)).toEqual({
      kind: "anchor",
      anchor: "install",
    });
    expect(resolveReaderTarget("https://example.test", docPath("index.teml"), root)).toMatchObject({
      kind: "external",
    });
  });

  test("rejects a malformed URI escape instead of throwing", () => {
    // A stray '%' makes decodeURIComponent throw; one bad link must degrade
    // to a rejection, not crash the whole Reader session.
    expect(resolveReaderTarget("notes%.md", docPath("index.teml"), root)).toEqual({
      kind: "rejected",
      reason: "link target has a malformed URI escape",
    });
  });
});

describe("external link confirmation", () => {
  const rows = (href: string, cols = 30, body = 12) =>
    confirmExternalLines(href, cols, body).map((line) => line.map((s) => s.text).join(""));

  test("shows the host on its own line and the full URL wrapped", () => {
    const href = "https://example.test/a/very/long/path/that/does/not/fit";
    const out = rows(href);
    expect(out[1]).toBe("Host: example.test");
    const urlStart = out.indexOf("URL:") + 1;
    expect(out.slice(0, -2).every((r) => Array.from(r).length <= 30)).toBe(true);
    expect(out.slice(urlStart, out.length - 2).join("")).toBe(href);
  });

  test("calls out userinfo that impersonates a host", () => {
    const out = rows("https://trusted.example@evil.test/login", 40);
    expect(out[1]).toBe("Host: evil.test");
    expect(out.join("")).toContain("is a login name, not the site");
  });

  test("a URL too long for the overlay ends in a visible ellipsis", () => {
    const out = rows("https://example.test/" + "x".repeat(500), 20, 8);
    expect(out.length).toBeLessThanOrEqual(8);
    expect(out.some((r) => r.endsWith("…"))).toBe(true);
    expect(out[out.length - 1]).toContain("Escape");
  });

  test("the session renders the confirmation through the overlay", () => {
    const reader = session();
    reader.handle({ type: "key", key: "tab" });
    reader.handle({ type: "key", key: "tab" });
    const effects = reader.handle({ type: "key", key: "enter" });
    expect(JSON.stringify(effectOf(effects, "frame")?.frame.lines)).toContain("Host: example.test");
  });
});

describe("withinRoot", () => {
  test("checks path segments, not string prefixes", () => {
    expect(withinRoot(root, root)).toBe(true);
    expect(withinRoot(root, docPath("..notes.md"))).toBe(true);
    expect(withinRoot(root, docPath("sub", "x.md"))).toBe(true);
    expect(withinRoot(root, resolve(root, ".."))).toBe(false);
    expect(withinRoot(root, resolve(root, "..", "other", "x.md"))).toBe(false);
  });
});
