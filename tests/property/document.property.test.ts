// Whole-pipeline properties over randomly assembled documents: layout bounds
// and styling under random terminals, serializer round trips, and random
// input against a live interactive session.

import { describe, expect, test } from "vitest";
import { fc, caps, displayText, numRuns } from "./arbitraries.js";
import { Diagnostics, normalize } from "../../src/core/index.js";
import { parseTeml } from "../../src/teml/parse.js";
import { serializeTeml } from "../../src/teml/serialize.js";
import { parseMarkdown } from "../../src/markdown/parse.js";
import { serializeMarkdown } from "../../src/markdown/serialize.js";
import { layoutDocument } from "../../src/layout/layout.js";
import { cellWidth } from "../../src/layout/measure.js";
import { loadTheme } from "../../src/terminal/theme.js";
import { MIN_TERMINAL_WIDTH, type Capabilities } from "../../src/terminal/capabilities.js";
import { InteractiveSession } from "../../src/interactive/session.js";
import type { Command, KeyName } from "../../src/interactive/protocol.js";
import { styleViolations, widthViolations } from "../helpers/terminal-oracles.js";

// ------------------------------------------------------------ generators

/** Inline text with markup that every frontend understands. */
const inline = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: displayText(10).filter((s) => s.trim() !== "") },
      { weight: 1, arbitrary: fc.constant("**bold** and *em*") },
      { weight: 1, arbitrary: fc.constant("`co de`") },
      { weight: 1, arbitrary: fc.constant("[link](https://example.test/x)") },
      { weight: 1, arbitrary: fc.constant("~~gone~~") },
      { weight: 1, arbitrary: fc.constant("x".repeat(70)) },
    ),
    { minLength: 1, maxLength: 5 },
  )
  .map((parts) => parts.join(" ").replace(/\s+/g, " ").trim() || "text");

const cells = (n: number) => fc.array(inline, { minLength: n, maxLength: n });

/** Blocks valid in both TeML and Markdown. */
const commonBlock = fc.oneof(
  inline,
  inline.map((t) => `# ${t}`),
  inline.map((t) => `### ${t}`),
  fc
    .array(inline, { minLength: 1, maxLength: 4 })
    .map((items) => items.map((i) => `- ${i}`).join("\n")),
  fc
    .array(inline, { minLength: 1, maxLength: 3 })
    .map((items) => items.map((i, n) => `${n + 1}. ${i}\n   - nested ${i}`).join("\n")),
  inline.map((t) => `> ${t}\n>\n> > ${t}`),
  displayText(60).map((t) => "```\n" + t + "\n```"),
  fc.constantFrom("---", "***"),
  fc
    .integer({ min: 1, max: 5 })
    .chain((n) => fc.tuple(cells(n), fc.array(cells(n), { maxLength: 3 })))
    .map(([head, rows]) =>
      [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n"),
    ),
);

/** TeML adds directives on top. */
const temlBlock = fc.oneof(
  { weight: 4, arbitrary: commonBlock },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom("card", "info", "warning", "note", "details"), inline, commonBlock)
      .map(([name, title, body]) => `:::${name}{title="${title.replace(/"/g, "")}"}\n${body}\n:::`),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.integer({ min: 1, max: 4 }), fc.array(commonBlock, { minLength: 1, maxLength: 4 }))
      .map(
        ([columns, items]) =>
          `::::grid{columns="${columns}" gap="1"}\n${items
            .map((b) => `:::card\n${b}\n:::`)
            .join("\n")}\n::::`,
      ),
  },
  { weight: 1, arbitrary: fc.constant('::metric{label="RPS" value="1.2k" change="+3%"}') },
  { weight: 1, arbitrary: fc.constant('::progress{label="CPU" value="40" max="100"}') },
  { weight: 1, arbitrary: fc.constant('::kv{Env="staging" Build="42"}') },
  { weight: 1, arbitrary: inline.map((t) => `A :success[${t}] and :kbd[Ctrl+C].`) },
);

/** A source that opens with "---" starts frontmatter (and trips an upstream
 * micromark bug, see tests/markdown/interop.test.ts), so open with "***". */
const doc = (block: fc.Arbitrary<string>) =>
  fc
    .array(block, { minLength: 1, maxLength: 6 })
    .map((blocks) => blocks.join("\n\n").replace(/^---(?=\n|$)/, "***"));

const theme = loadTheme("dark");

function layout(source: string, c: Capabilities) {
  const d = new Diagnostics();
  return layoutDocument(normalize(parseTeml(source, d)), {
    width: c.width,
    theme,
    caps: c,
    diags: d,
  });
}

// ------------------------------------------------------------ layout

describe("random documents", () => {
  test("never render wider than the terminal", () => {
    fc.assert(
      fc.property(doc(temlBlock), caps, (source, c) => {
        expect(widthViolations(layout(source, c), c)).toEqual([]);
      }),
      numRuns(60),
    );
  });

  test("render every span with exactly its style", () => {
    fc.assert(
      fc.property(doc(temlBlock), caps, (source, c) => {
        expect(styleViolations(layout(source, c), c)).toEqual([]);
      }),
      numRuns(60),
    );
  });
});

// ------------------------------------------------------------ round trips

describe("serializers", () => {
  test("TeML: serialize ∘ parse reaches a fixed point after one pass", () => {
    fc.assert(
      fc.property(doc(temlBlock), (source) => {
        const once = serializeTeml(normalize(parseTeml(source, new Diagnostics())));
        const twice = serializeTeml(normalize(parseTeml(once, new Diagnostics())));
        expect(twice).toBe(once);
      }),
      numRuns(80),
    );
  });

  test("Markdown: serialize ∘ parse reaches a fixed point after one pass", () => {
    fc.assert(
      fc.property(doc(commonBlock), (source) => {
        const once = serializeMarkdown(
          normalize(parseMarkdown(source, new Diagnostics())),
          new Diagnostics(),
        );
        const twice = serializeMarkdown(
          normalize(parseMarkdown(once, new Diagnostics())),
          new Diagnostics(),
        );
        expect(twice).toBe(once);
      }),
      numRuns(80),
    );
  });
});

// ------------------------------------------------------------ interactive

const APP = [
  "# Settings",
  '::::form{id="f" label="Profile"}',
  '::input{id="name" label="Name" required maxLength="12"}',
  '::input{id="pin" label="PIN" mask pattern="[0-9]+"}',
  '::textarea{id="bio" label="Bio" rows="2"}',
  '::checkbox{id="agree" label="Agree"}',
  ':::radio{id="plan" value="free"}',
  '::option{value="free" label="Free"}',
  '::option{value="pro" label="Pro 漢字"}',
  ":::",
  '::button{id="save" label="Save" submit="true"}',
  "::::",
  ':::scroll{id="log" rows="3"}',
  "- one\n- two\n- three\n- four\n- five",
  ":::",
  '::button{id="quit" label="Quit"}',
].join("\n");

const KEYS: KeyName[] = [
  "tab",
  "shiftTab",
  "enter",
  "backspace",
  "escape",
  "left",
  "right",
  "up",
  "down",
  "home",
  "end",
  "delete",
  "pageUp",
  "pageDown",
];

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.constantFrom(...KEYS).map((key) => ({ type: "key", key }) as Command),
  },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom("a", "7", " ", "é", "漢", "🙂", "e\u0301", "xyzzy")
      .map((char) => ({ type: "char", char }) as Command),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 60 }))
      .map(([row, col]) => ({ type: "pointer", row, col }) as Command),
  },
  {
    weight: 1,
    arbitrary: fc.integer({ min: -5, max: 5 }).map((rows) => ({ type: "scroll", rows }) as Command),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.integer({ min: 12, max: 90 }), fc.integer({ min: 3, max: 30 }))
      .map(([width, height]) => ({ type: "resize", width, height }) as Command),
  },
);

describe("interactive session under random input", () => {
  test("every command completes with one frame that fits the terminal", () => {
    fc.assert(
      fc.property(fc.array(command, { maxLength: 40 }), fc.boolean(), (commands, ambiguousWide) => {
        const c: Capabilities = {
          colors: "truecolor",
          unicode: true,
          hyperlinks: false,
          width: 40,
          ambiguousWide,
        };
        const session = new InteractiveSession(normalize(parseTeml(APP)), {
          diags: new Diagnostics(),
          layout: { width: 40, height: 12, theme, caps: c },
          frames: "plain",
        });
        let width = 40;
        let height = 12;
        expect(session.start().filter((e) => e.type === "frame")).toHaveLength(1);
        for (const cmd of commands) {
          if (cmd.type === "resize") {
            width = Math.max(MIN_TERMINAL_WIDTH, cmd.width); // documented clamp
            height = cmd.height ?? height;
          }
          const events = session.handle(cmd);
          const frames = events.filter((e) => e.type === "frame");
          const fatal = events.filter((e) => e.type === "error" && e.frame === false);
          expect(frames.length + fatal.length, JSON.stringify(cmd)).toBe(1);
          expect(events.at(-1)?.type === "frame" || fatal.length === 1).toBe(true);
          const frame = frames[0];
          if (frame && "plain" in frame && frame.plain !== null) {
            const rows = frame.plain.replace(/\n$/, "").split("\n");
            expect(rows.length).toBeLessThanOrEqual(height);
            for (const row of rows)
              expect(cellWidth(row, { ambiguousWide })).toBeLessThanOrEqual(width);
          }
          // Validation is the gate: a submit never carries values that
          // break the form's declared rules, whatever was typed.
          for (const e of events) {
            if (e.type !== "submit") continue;
            expect(e.values.name).not.toBe("");
            expect([...e.values.name!].length).toBeLessThanOrEqual(12);
            expect(e.values.pin).toMatch(/^([0-9]+)?$/);
          }
          if (events.some((e) => e.type === "exit")) break;
        }
        expect(["free", "pro"]).toContain(session.values().plan);
      }),
      numRuns(60),
    );
  });
});
