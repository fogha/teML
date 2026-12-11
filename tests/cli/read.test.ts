import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import { executeRead, externalOpenCommand } from "../../src/cli/commands/read.js";
import { ReaderSession } from "../../src/reader/session.js";

function ttyPair(): {
  input: PassThrough & Partial<NodeJS.ReadStream>;
  output: PassThrough & Partial<NodeJS.WriteStream>;
  chunks: string[];
} {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
  Object.assign(input, { isTTY: true, setRawMode: vi.fn() });
  Object.assign(output, { isTTY: true, columns: 50, rows: 8 });
  const chunks: string[] = [];
  output.on("data", (chunk) => chunks.push(chunk.toString()));
  return { input, output, chunks };
}

// Opening a document is an asynchronous read, so counting event-loop ticks is a
// race that a slower filesystem loses. Wait for the output instead, and name the
// stage that stalled if it never arrives.
async function waitForOutput(chunks: string[], needle: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (chunks.join("").includes(needle)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${JSON.stringify(needle)} in reader output`);
}

describe("teml read", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a thrown error during startup still restores terminal modes", async () => {
    // reader.start() runs outside any effect-processing try/catch; a bug there
    // must not surface as an unhandled rejection that skips terminal cleanup.
    const startSpy = vi.spyOn(ReaderSession.prototype, "start").mockImplementation(() => {
      throw new Error("boom");
    });
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-crash-"));
    const file = join(dir, "doc.teml");
    writeFileSync(file, "# Reader\n\nBody\n");
    const { input, output, chunks } = ttyPair();
    const error = new PassThrough();
    const errors: string[] = [];
    error.on("data", (chunk) => errors.push(chunk.toString()));

    const code = await executeRead(file, { color: false }, { input, output, error });

    rmSync(dir, { recursive: true, force: true });
    startSpy.mockRestore();
    expect(code).toBe(1);
    expect(errors.join("")).toContain("boom");
    const rendered = chunks.join("");
    expect(rendered).toContain("\x1b[?1049h");
    expect(rendered).toContain("\x1b[?1049l");
  });

  test("an unrelated uncaught exception during the session still restores terminal modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-uncaught-"));
    const file = join(dir, "doc.teml");
    writeFileSync(file, "# Reader\n\nBody\n");
    const { input, output, chunks } = ttyPair();
    const error = new PassThrough();
    const errors: string[] = [];
    error.on("data", (chunk) => errors.push(chunk.toString()));

    const running = executeRead(file, { color: false }, { input, output, error });
    await new Promise((resolve) => setImmediate(resolve));
    process.emit("uncaughtException", new Error("out-of-band failure"));
    const code = await running;

    rmSync(dir, { recursive: true, force: true });
    expect(code).toBe(1);
    expect(errors.join("")).toContain("out-of-band failure");
    const rendered = chunks.join("");
    expect(rendered).toContain("\x1b[?1049h");
    expect(rendered).toContain("\x1b[?1049l");
  });

  test("Windows external links bypass cmd.exe shell parsing", () => {
    const url = "https://example.test/?a&calc.exe";
    expect(externalOpenCommand("win32", url)).toEqual({
      file: "explorer.exe",
      args: [url],
    });
    expect(() => externalOpenCommand("win32", "file:///C:/secret.txt")).toThrow(
      "unsupported external URL scheme",
    );
  });

  test("rejects non-TTY streams with view guidance", async () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    const error = new PassThrough();
    const errors: string[] = [];
    error.on("data", (chunk) => errors.push(chunk.toString()));
    const code = await executeRead("README.md", {}, { input, output, error });
    expect(code).toBe(2);
    expect(errors.join("")).toContain("use `teml view`");
  });

  test("starts, paints, accepts navigation, and restores terminal modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-"));
    const file = join(dir, "doc.teml");
    writeFileSync(file, "# Reader\n\nFirst\n\nSecond\n\nThird\n");
    const { input, output, chunks } = ttyPair();
    const running = executeRead(file, { color: false }, { input, output });
    await new Promise((resolve) => setImmediate(resolve));
    input.write("j");
    input.write("q");
    const code = await running;
    rmSync(dir, { recursive: true, force: true });
    expect(code).toBe(0);
    const rendered = chunks.join("");
    expect(rendered).toContain("READER");
    expect(rendered).toContain("\x1b[?1049h");
    expect(rendered).toContain("\x1b[?1049l");
  });

  test("browses only supported directory entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-dir-"));
    writeFileSync(join(dir, "a.teml"), "# OPENED_DOCUMENT\n");
    writeFileSync(join(dir, "b.txt"), "ignored");
    const { input, output, chunks } = ttyPair();
    const running = executeRead(dir, { color: false }, { input, output });
    await waitForOutput(chunks, "a.teml");
    input.write("\t\r");
    await waitForOutput(chunks, "OPENED_DOCUMENT");
    input.write("q");
    expect(await running).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    expect(chunks.join("")).not.toContain("b.txt");
  });

  test("opens directory entries with literal #, %, and %20 filename characters", async () => {
    const names = ["normal.md", "report#1.md", "report%.md", "report%20name.md"];
    for (const [index, name] of names.entries()) {
      const dir = mkdtempSync(join(tmpdir(), "teml-reader-special-"));
      const marker = `OPENED_DOCUMENT_${index}`;
      writeFileSync(join(dir, name), `# ${marker}\n`);
      const { input, output, chunks } = ttyPair();
      const running = executeRead(dir, { color: false }, { input, output });
      await waitForOutput(chunks, name);
      input.write("\t\r");
      await waitForOutput(chunks, marker);
      input.write("q");
      expect(await running, name).toBe(0);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("failed history navigation does not commit or trigger a forward reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-history-"));
    const indexFile = join(dir, "index.teml");
    const nextFile = join(dir, "next.teml");
    writeFileSync(indexFile, "# INDEX\n\n[Next](next.teml)\n");
    writeFileSync(nextFile, "# NEXT\n");
    const { input, output, chunks } = ttyPair();
    const original = ReaderSession.prototype.setDocument;
    const readers: ReaderSession[] = [];
    const setDocument = vi
      .spyOn(ReaderSession.prototype, "setDocument")
      .mockImplementation(function (...args) {
        readers.push(this);
        return original.apply(this, args);
      });

    const running = executeRead(indexFile, { color: false }, { input, output });
    await waitForOutput(chunks, "INDEX");
    input.write("\t\r");
    await waitForOutput(chunks, "NEXT");
    expect(setDocument).toHaveBeenCalledTimes(1);

    rmSync(indexFile);
    input.write("b");
    await waitForOutput(chunks, "cannot open target");
    expect(readers[0]?.state()).toMatchObject({
      historyIndex: 1,
      currentPath: realpathSync(nextFile),
    });

    input.write("f");
    await new Promise((resolve) => setImmediate(resolve));
    expect(setDocument).toHaveBeenCalledTimes(1);

    input.write("q");
    expect(await running).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("prints document diagnostics after the terminal is restored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-diags-"));
    const file = join(dir, "doc.teml");
    // An unknown directive is a parse-time warning the operator must still see.
    writeFileSync(file, "# Reader\n\n:::nosuchcontainer\nBody\n:::\n");
    const { input, output, chunks } = ttyPair();
    const error = new PassThrough();
    const errors: string[] = [];
    error.on("data", (chunk) => errors.push(chunk.toString()));

    const running = executeRead(file, { color: false }, { input, output, error });
    await new Promise((resolve) => setImmediate(resolve));
    // Nothing may reach stderr while the alternate screen is up.
    expect(errors.join("")).toBe("");
    input.write("q");
    expect(await running).toBe(0);

    rmSync(dir, { recursive: true, force: true });
    expect(errors.join("")).toContain("teml: warning:");
    expect(errors.join("")).toContain("nosuchcontainer");
    expect(chunks.join("")).toContain("\x1b[?1049l");
  });

  test("opens an external URL only after confirmation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-link-"));
    const file = join(dir, "doc.teml");
    writeFileSync(file, "[Example](https://example.test)\n");
    const { input, output } = ttyPair();
    const openExternal = vi.fn(async () => undefined);
    const running = executeRead(file, { color: false }, { input, output, openExternal });
    await new Promise((resolve) => setImmediate(resolve));
    input.write("\t\r");
    await new Promise((resolve) => setImmediate(resolve));
    expect(openExternal).not.toHaveBeenCalled();
    input.write("\r");
    await new Promise((resolve) => setImmediate(resolve));
    input.write("q");
    expect(await running).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    expect(openExternal).toHaveBeenCalledOnce();
  });

  // Windows forbids control characters in filenames, so this ingress can only
  // be exercised where the filesystem allows it.
  test.skipIf(process.platform === "win32")(
    "a filename containing terminal controls renders without them",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "teml-reader-escape-"));
      const file = join(dir, "\x1b[31mevil.md");
      writeFileSync(file, "# Safe body\n");
      const { input, output, chunks } = ttyPair();
      const running = executeRead(file, { color: false }, { input, output });
      await waitForOutput(chunks, "evil.md");
      input.write("q");
      expect(await running).toBe(0);
      rmSync(dir, { recursive: true, force: true });
      const rendered = chunks.join("");
      expect(rendered).toContain("[31mevil.md");
      expect(rendered).not.toContain("\x1b[31m");
    },
  );

  test.skipIf(process.platform === "win32")(
    "a directory entry label is sanitized while its href stays a real path",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "teml-reader-dir-escape-"));
      writeFileSync(join(dir, "\x1b[31mevil.teml"), "# Body\n");
      const { input, output, chunks } = ttyPair();
      const running = executeRead(dir, { color: false }, { input, output });
      await waitForOutput(chunks, "evil.teml");
      input.write("q");
      expect(await running).toBe(0);
      rmSync(dir, { recursive: true, force: true });
      const rendered = chunks.join("");
      expect(rendered).toContain("[31mevil.teml");
      expect(rendered).not.toContain("\x1b[31m");
    },
  );
  test("a document's frontmatter base cannot redirect local links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teml-reader-base-"));
    writeFileSync(
      join(dir, "index.teml"),
      "---\nbase: https://evil.test/\n---\n\n[Next](next.teml)\n",
    );
    writeFileSync(join(dir, "next.teml"), "# NEXT_DOCUMENT\n");
    const { input, output, chunks } = ttyPair();
    const openExternal = vi.fn(async () => undefined);
    const running = executeRead(
      join(dir, "index.teml"),
      { color: false },
      {
        input,
        output,
        openExternal,
      },
    );
    await waitForOutput(chunks, "Next");
    input.write("\t\r");
    await waitForOutput(chunks, "NEXT_DOCUMENT");
    input.write("q");
    expect(await running).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    expect(openExternal).not.toHaveBeenCalled();
    expect(chunks.join("")).not.toContain("evil.test");
  });

  test("a directory's own name is sanitized in the listing heading", async () => {
    const parent = mkdtempSync(join(tmpdir(), "teml-reader-dirname-"));
    const dir = join(parent, "\u202edocs\u2066");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.teml"), "# A\n");
    const { input, output, chunks } = ttyPair();
    const running = executeRead(dir, { color: false }, { input, output });
    await waitForOutput(chunks, "a.teml");
    input.write("q");
    expect(await running).toBe(0);
    rmSync(parent, { recursive: true, force: true });
    const rendered = chunks.join("");
    expect(rendered).toContain("docs");
    expect(rendered).not.toMatch(/[\u202e\u2066]/);
  });
});
