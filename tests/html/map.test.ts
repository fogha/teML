import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Diagnostics, inlineText, normalize } from "../../src/core/index.js";
import { htmlToDoc } from "../../src/html/index.js";
import { estimatedHtmlDepth, parseHtml } from "../../src/html/parse.js";
import { extractContent } from "../../src/html/extract.js";
import { htmlToDocFromRoot } from "../../src/html/map.js";
import { loadProfile } from "../../src/html/profiles/loader.js";

const FIXTURES = join(process.cwd(), "fixtures/html");

test("map: dl/dt/dd becomes definitionList", async () => {
  const source = await readFile(join(FIXTURES, "10-dl-kv.html"), "utf8");
  const doc = parseHtml(source);
  const root = extractContent(doc, new Diagnostics(), { preserveClasses: true });
  const mapped = normalize(htmlToDocFromRoot(root, {}, new Diagnostics(), doc));
  const dl = mapped.blocks.find((b) => b.type === "definitionList");
  expect(dl?.type).toBe("definitionList");
  if (dl?.type === "definitionList") {
    expect(inlineText(dl.items[0]!.term)).toBe("Cluster");
    expect(dl.items.some((it) => inlineText(it.term) === "Pods")).toBe(true);
  }
});

test("map: heading clamp emits diagnostic", async () => {
  const source = await readFile(join(FIXTURES, "13-headings-clamp.html"), "utf8");
  const diags = new Diagnostics();
  const doc = parseHtml(source);
  const root = extractContent(doc, diags, { preserveClasses: true });
  const mapped = htmlToDocFromRoot(root, {}, diags, doc);
  expect(
    mapped.blocks.every((b) => b.type !== "heading" || (b.type === "heading" && b.level <= 4)),
  ).toBe(true);
  expect(diags.has("heading-clamped")).toBe(true);
});

test("map: bootstrap profile maps card and alert containers", async () => {
  const source = await readFile(join(FIXTURES, "03-bootstrap.html"), "utf8");
  const diags = new Diagnostics();
  const doc = parseHtml(source);
  const root = extractContent(doc, diags, { preserveClasses: true });
  const profile = loadProfile("bootstrap");
  const mapped = normalize(htmlToDocFromRoot(root, { profile }, diags, doc));
  const names = mapped.blocks
    .filter((b) => b.type === "container")
    .map((b) => (b.type === "container" ? b.name : ""));
  expect(names).toContain("card");
  expect(names).toContain("warning");
  expect(names).toContain("error");
  const card = mapped.blocks.find((b) => b.type === "container" && b.name === "card");
  expect(card?.type).toBe("container");
  if (card?.type === "container") {
    expect(card.children[0]?.type).not.toBe("heading");
  }
});

test("map: table spans warn once", async () => {
  const source = await readFile(join(FIXTURES, "05-table-spans.html"), "utf8");
  const diags = new Diagnostics();
  const doc = parseHtml(source);
  const root = extractContent(doc, diags, { preserveClasses: true });
  htmlToDocFromRoot(root, {}, diags, doc);
  expect(diags.has("table-span-flattened")).toBe(true);
});

test("map: native radios and textarea become equivalent interactive widgets", () => {
  const source = `
    <html><body><form>
      <label for="free">Free</label>
      <input id="free" type="radio" name="plan" value="free">
      <label for="pro">Pro</label>
      <input id="pro" type="radio" name="plan" value="pro" checked>
      <label for="bio">Bio</label>
      <textarea id="bio" rows="3">line one
line two</textarea>
    </form></body></html>`;
  const diags = new Diagnostics();
  const document = parseHtml(source);
  const mapped = normalize(htmlToDocFromRoot(document.body, {}, diags, document), diags);
  // <form> is now a real container, so the mapped widgets live one level deeper.
  const form = mapped.blocks.find((block) => block.type === "container" && block.name === "form");
  expect(form).toBeDefined();
  const formChildren = form?.type === "container" ? form.children : [];
  const radio = formChildren.find((block) => block.type === "container" && block.name === "radio");
  expect(radio).toMatchObject({
    type: "container",
    attrs: { id: "plan", value: "pro" },
    children: [
      { type: "leaf", name: "option", attrs: { value: "free", label: "Free" } },
      { type: "leaf", name: "option", attrs: { value: "pro", label: "Pro" } },
    ],
  });
  expect(formChildren).toContainEqual({
    type: "leaf",
    name: "textarea",
    attrs: { id: "bio", label: "Bio", rows: "3", value: "line one\nline two" },
  });
});

test("map: native textarea preserves opt-in auto-grow bounds", () => {
  const document = parseHtml(
    '<textarea id="bio" rows="2" data-auto-grow data-max-rows="6">notes</textarea>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document, {}, diags, document), diags);
  expect(mapped.blocks[0]).toMatchObject({
    type: "leaf",
    name: "textarea",
    attrs: { id: "bio", rows: "2", autoGrow: "true", maxRows: "6", value: "notes" },
  });
});

test("map: native canvas keeps its declarative surface metadata", () => {
  const document = parseHtml(
    '<canvas id="game" width="48" height="24" aria-label="Game board" onload="alert(1)" onmouseover="alert(2)">Fallback</canvas>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document, {}, diags, document), diags);
  expect(mapped.blocks[0]).toEqual({
    type: "leaf",
    name: "canvas",
    attrs: { id: "game", width: "48", height: "24", label: "Game board" },
  });
  expect(diags.has("placeholder")).toBe(false);
});

test("map: data-teml row preserves separate labels and field widths", () => {
  const document = parseHtml(
    '<div data-teml="row" data-gap="1"><label for="name">Display name</label><input id="name" value="Ada" width="32"></div>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document, {}, diags, document), diags);
  expect(mapped.blocks[0]).toMatchObject({ type: "container", name: "row", attrs: { gap: "1" } });
  const row = mapped.blocks[0];
  if (row?.type !== "container") throw new Error("expected row container");
  expect(row.children[0]).toMatchObject({
    type: "paragraph",
    children: [{ type: "text", value: "Display name" }],
  });
  expect(row.children[1]).toMatchObject({
    type: "leaf",
    name: "input",
    attrs: { id: "name", value: "Ada", width: "32" },
  });
  expect(row.children[1]?.type === "leaf" && row.children[1].attrs.label).toBeUndefined();
});

test("map: data-teml row keeps a label wrapped around its control separate", () => {
  const document = parseHtml(
    '<div data-teml="row"><label>Display name <input id="name" value="Ada" width="32"></label></div>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document, {}, diags, document), diags);
  const row = mapped.blocks[0];
  if (row?.type !== "container") throw new Error("expected row container");
  expect(row.children[0]).toMatchObject({
    type: "paragraph",
    children: [{ type: "text", value: "Display name" }],
  });
  expect(row.children[1]).toMatchObject({
    type: "leaf",
    name: "input",
    attrs: { id: "name", value: "Ada", width: "32" },
  });
});

test("map: data-teml scroll keeps id and fixed rows", () => {
  const document = parseHtml(
    '<html><body><div data-teml="scroll" data-id="logs" data-rows="4"><p>Log</p></div></body></html>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document.body, {}, diags, document), diags);
  expect(mapped.blocks[0]).toMatchObject({
    type: "container",
    name: "scroll",
    attrs: { id: "logs", rows: "4" },
  });
});

test("map: a password input is masked rather than rendered in cleartext", () => {
  const document = parseHtml(
    '<html><body><input id="pw" type="password" value="hunter2" aria-label="Password"></body></html>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document.body, {}, diags, document), diags);
  expect(mapped.blocks[0]).toMatchObject({
    type: "leaf",
    name: "input",
    attrs: { id: "pw", mask: "password", value: "hunter2" },
  });
});

test("map: HTML constraint attributes become TeML validation attributes", () => {
  const document = parseHtml(
    '<html><body><input id="email" required minlength="3" maxlength="40" pattern="[^@]+@[^@]+" aria-label="Email"></body></html>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document.body, {}, diags, document), diags);
  expect(mapped.blocks[0]).toMatchObject({
    type: "leaf",
    name: "input",
    attrs: {
      id: "email",
      required: "true",
      minLength: "3",
      maxLength: "40",
      pattern: "[^@]+@[^@]+",
    },
  });
});

test("map: a submit control inside a form becomes a TeML form submit", () => {
  const document = parseHtml(
    '<html><body><form id="f"><input id="name" aria-label="Name"><button type="submit">Send</button></form></body></html>',
  );
  const diags = new Diagnostics();
  const mapped = normalize(htmlToDocFromRoot(document.body, {}, diags, document), diags);
  const form = mapped.blocks[0];
  expect(form).toMatchObject({ type: "container", name: "form", attrs: { id: "f" } });
  const children = form?.type === "container" ? form.children : [];
  expect(children).toContainEqual({
    type: "leaf",
    name: "button",
    attrs: { label: "Send", submit: "true" },
  });
});

test("textarea content decodes entities once without interpreting escaped markup", () => {
  const diags = new Diagnostics();
  const result = htmlToDoc(
    '<textarea id="draft">&lt;b&gt;A &amp; B&lt;/b&gt; &amp;lt;tag&amp;gt; &#x1b;</textarea>',
    diags,
  );
  expect(JSON.stringify(result)).toContain('"value":"<b>A & B</b> &lt;tag&gt; "');
});

function tableOf(doc: ReturnType<typeof htmlToDoc>) {
  const table = doc.blocks.find((b) => b.type === "table");
  if (table?.type !== "table") throw new Error("no table");
  return table;
}

test("table spans are clamped and the materialized grid is bounded", () => {
  const diags = new Diagnostics();
  const t0 = Date.now();
  const doc = htmlToDoc(
    '<table><tr><td rowspan="999999999" colspan="999999999">x</td><td>y</td></tr>' +
      "<tr><td>a</td></tr></table>",
    diags,
  );
  expect(Date.now() - t0).toBeLessThan(5000);
  const table = tableOf(doc);
  expect(table.rows).toHaveLength(2);
  for (const row of table.rows) expect(row.cells.length).toBeLessThanOrEqual(1000);
  expect(diags.has("table-truncated")).toBe(true);
});

test("colspan and rowspan above the HTML limits are clamped like a browser, without truncation", () => {
  // HTML clamps colspan to 1000 and rowspan to 65534. A span at or above the
  // limit is a legal (clamped) span, so it fills the row without a warning.
  const diags = new Diagnostics();
  const doc = htmlToDoc(
    '<table><tr><td colspan="5000">x</td></tr><tr><td>a</td></tr></table>',
    diags,
  );
  const table = tableOf(doc);
  expect(table.rows[0]!.cells).toHaveLength(1000);
  expect(diags.has("table-truncated")).toBe(false);
});

test("a huge table is truncated to the cell budget with a diagnostic", () => {
  const diags = new Diagnostics();
  const row = "<tr>" + '<td colspan="1000">x</td>'.repeat(2) + "</tr>";
  const doc = htmlToDoc(`<table>${row.repeat(150)}</table>`, diags);
  const cells = tableOf(doc).rows.reduce((n, r) => n + r.cells.length, 0);
  expect(cells).toBeLessThanOrEqual(100_000);
  expect(diags.has("table-truncated")).toBe(true);
});

test("deep element nesting is flattened instead of overflowing the stack", () => {
  const diags = new Diagnostics();
  const depth = 1500; // 3000 elements: past the mapper cap, under MAX_SOURCE_DEPTH
  const doc = htmlToDoc(
    "<main>" +
      "<div><blockquote>".repeat(depth) +
      "deep text" +
      "</blockquote></div>".repeat(depth) +
      "</main>",
    diags,
  );
  expect(diags.has("nesting-too-deep")).toBe(true);
  expect(JSON.stringify(doc)).toContain("deep text");
});

test("pathologically deep HTML is refused before parse5's quadratic tree builder", () => {
  const diags = new Diagnostics();
  const src = "<div>".repeat(50_000) + "x";
  const t0 = Date.now();
  const doc = htmlToDoc(src, diags);
  expect(Date.now() - t0).toBeLessThan(5000);
  expect(diags.has("pathological-nesting-rejected")).toBe(true);
  expect(doc.blocks).toEqual([{ type: "codeBlock", value: src }]);
  // Long flat lists of unclosed optional-end elements are not "deep".
  expect(estimatedHtmlDepth("<ul>" + "<li>x".repeat(10_000) + "</ul>")).toBe(1);
});

test("labels and ids resolve through a per-document index", () => {
  const diags = new Diagnostics();
  const fields = Array.from(
    { length: 3000 },
    (_, i) => `<label for="f${i}">Field ${i}</label><input id="f${i}" name="f${i}">`,
  ).join("");
  const t0 = Date.now();
  const doc = htmlToDoc(`<form>${fields}</form>`, diags);
  expect(Date.now() - t0).toBeLessThan(10_000);
  const dump = JSON.stringify(doc);
  expect(dump).toContain('"label":"Field 0"');
  expect(dump).toContain('"label":"Field 2999"');
});

test("pre keeps text outside its inner code element", () => {
  const doc = htmlToDoc("<pre>$ run\n<code>out</code></pre>", new Diagnostics());
  expect(doc.blocks[0]).toMatchObject({ type: "codeBlock", value: "$ run\nout" });
});

test("ordered list start accepts zero and negative values", () => {
  for (const [start, expected] of [
    ["0", 0],
    ["-2", -2],
    ["abc", 1],
  ] as const) {
    const doc = htmlToDoc(`<ol start="${start}"><li>a</li></ol>`, new Diagnostics());
    expect(doc.blocks[0]).toMatchObject({ type: "list", ordered: true, start: expected });
  }
});

test("data-teml is honoured before tag-specific mapping", () => {
  const doc = htmlToDoc('<p data-teml="metric" data-label="Users">42</p>', new Diagnostics());
  expect(doc.blocks[0]).toMatchObject({
    type: "leaf",
    name: "metric",
    attrs: { label: "Users", value: "42" },
  });
});

test("<br> is a hard line break in prose and a space in table cells and headings", () => {
  const doc = normalize(
    htmlToDoc(
      "<p>one<br>two</p><h2>a<br>b</h2><table><tr><th>h</th></tr><tr><td>c<br>d</td></tr></table>",
      new Diagnostics(),
    ),
  );
  expect(inlineText((doc.blocks[0] as { children: never[] }).children)).toBe("one\ntwo");
  expect(inlineText((doc.blocks[1] as { children: never[] }).children)).toBe("a b");
  expect(inlineText(tableOf(doc).rows[1]!.cells[0]!)).toBe("c d");
});
