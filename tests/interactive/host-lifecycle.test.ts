import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import {
  bindings,
  runInteractiveApp,
  type InteractiveAppContext,
  type InteractiveAppOptions,
} from "../../src/interactive/host.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

function app(
  options: InteractiveAppOptions = {},
  source = '::metric{id="cpu" value="0%"}\n::button{id="go" label="Go"}',
  dimensions = { columns: 80, rows: 24 },
) {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough();
  Object.assign(output, dimensions);
  input.setRawMode = vi.fn();
  let bytes = "";
  output.on("data", (chunk) => {
    bytes += chunk.toString();
  });
  const state = bindings();
  const done = runInteractiveApp(source, {
    input,
    output,
    width: dimensions.columns,
    state,
    format: "teml",
    ...options,
  });
  // Observe rejection immediately, including failures occurring during startup.
  const outcome = done.then(
    (values) => ({ values, error: undefined }),
    (error: unknown) => ({ values: undefined, error }),
  );
  cleanups.push(() => {
    input.emit("end");
    return outcome;
  });
  return { input, output, state, outcome, bytes: () => bytes };
}

test("callback exceptions reject the app and restore the terminal", async () => {
  const failure = new Error("callback failed");
  const host = app({
    handlers: {
      onClick() {
        throw failure;
      },
    },
  });
  expect(() => host.input.emit("data", "\r")).not.toThrow();
  expect((await host.outcome).error).toBe(failure);
  expect(host.input.setRawMode).toHaveBeenLastCalledWith(false);
  expect(host.input.listenerCount("data")).toBe(0);
});

test("exit stops the current batch, timers, retained contexts, and bindings", async () => {
  vi.useFakeTimers();
  let afterExit = "";
  let context: InteractiveAppContext | undefined;
  const onClick = vi.fn((_id, _values, ctx) => {
    context = ctx;
    ctx.exit();
    afterExit = host.bytes();
  });
  const host = app({ handlers: { onClick } });
  host.input.emit("data", "\r\r");
  await host.outcome;
  host.state.cpu = "99%";
  context!.render("Too late");
  await vi.runAllTimersAsync();
  expect(host.bytes()).toBe(afterExit);
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["input", "output"] as const)(
  "%s errors reject and detach stream listeners",
  async (stream) => {
    const failure = new Error(`${stream} failed`);
    const host = app();
    expect(() => host[stream].emit("error", failure)).not.toThrow();
    expect((await host.outcome).error).toBe(failure);
    expect(host.input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(host.input.listenerCount("data")).toBe(0);
    expect(host.output.listenerCount("resize")).toBe(0);
  },
);

test("rejected async callbacks are supervised by the application", async () => {
  const failure = new Error("async callback failed");
  const host = app({
    handlers: {
      async onClick() {
        throw failure;
      },
    },
  });
  host.input.emit("data", "\r");
  expect((await host.outcome).error).toBe(failure);
  expect(host.input.setRawMode).toHaveBeenLastCalledWith(false);
});

test("a closed output rejects instead of leaving the application pending", async () => {
  const host = app();
  host.output.emit("close");
  expect((await host.outcome).error).toEqual(new Error("terminal output closed"));
  expect(host.input.setRawMode).toHaveBeenLastCalledWith(false);
});

test("startup failure removes listeners and restores the terminal", async () => {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough();
  input.setRawMode = vi.fn(() => {
    throw new Error("raw mode failed");
  });
  const before = process.listenerCount("SIGINT");
  await expect(runInteractiveApp("hello", { input, output })).rejects.toThrow("raw mode failed");
  expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  expect(input.listenerCount("data")).toBe(0);
  expect(output.listenerCount("error")).toBe(0);
  expect(process.listenerCount("SIGINT")).toBe(before);
});

test("pointer activation waits for the resized frame", async () => {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
  Object.assign(input, { isTTY: true, setRawMode: vi.fn() });
  Object.assign(output, { isTTY: true, columns: 60, rows: 24 });
  const clicks: string[] = [];
  const done = runInteractiveApp('::button{id="go" label="Go"}', {
    input,
    output,
    format: "teml",
    handlers: {
      onClick(id, _values, ctx) {
        clicks.push(id);
        ctx.exit();
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  Object.assign(output, { columns: 50, rows: 22 });
  output.emit("resize");
  Object.assign(output, { columns: 40, rows: 20 });
  output.emit("resize");
  input.write("\x1b[<0;3;2M");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(clicks).toEqual([]);

  input.write("\x1b[<0;3;2M");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await done;
  expect(clicks).toEqual(["go"]);
});

test("write failures during initial rendering reject after cleanup", async () => {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough();
  input.setRawMode = vi.fn();
  output.write = vi.fn(() => {
    throw new Error("write failed");
  });
  await expect(runInteractiveApp("hello", { input, output })).rejects.toThrow("write failed");
  expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  expect(input.listenerCount("data")).toBe(0);
});

test("patch mode paints only changed rows after startup", () => {
  let context: InteractiveAppContext | undefined;
  const host = app({
    mode: "patches",
    handlers: {
      onReady(ctx) {
        context = ctx;
      },
    },
  });
  expect(host.bytes()).toContain("\x1b[2J\x1b[H");

  const before = host.bytes();
  context!.update("cpu", { value: "50%" });
  const patch = host.bytes().slice(before.length);
  expect(patch).toContain("50%");
  expect(patch).toContain("\x1b[2K");
  expect(patch).not.toContain("\x1b[2J\x1b[H");
  expect(patch).not.toContain("Go");

  const beforeBinding = host.bytes();
  host.state.cpu = "75%";
  const bindingPatch = host.bytes().slice(beforeBinding.length);
  expect(bindingPatch).toContain("75%");
  expect(bindingPatch).not.toContain("\x1b[2J\x1b[H");
  expect(bindingPatch).not.toContain("Go");
});

test("patch mode fully resynchronizes on resize", async () => {
  const host = app({ mode: "patches" });
  const before = host.bytes();
  host.output.emit("resize");
  await vi.waitFor(() => expect(host.bytes().length).toBeGreaterThan(before.length));
  expect(host.bytes().slice(before.length)).toContain("\x1b[2J\x1b[H");
});

// Replay the host's screen controls on a small ASCII terminal, including bottom-row
// scrolling and delayed wrap. This catches coordinate errors that byte matching misses.
function terminalRows(bytes: string, columns: number, height: number): string[] {
  const rows = Array<string>(height).fill("");
  let row = 0;
  let col = 0;
  function newline() {
    if (row === height - 1) {
      rows.shift();
      rows.push("");
    } else row++;
    col = 0;
  }
  for (const token of bytes.match(/\x1b\[[?;\d]*[A-Za-z]|[\s\S]/g) ?? []) {
    if (token === "\x1b[2J") rows.fill("");
    else if (token === "\x1b[J") rows.fill("", row);
    else if (token === "\x1b[2K") rows[row] = "";
    else if (token === "\x1b[H") {
      row = 0;
      col = 0;
    } else if (token.startsWith("\x1b[")) {
      if (token.endsWith("H")) {
        const [r, c] = token.slice(2, -1).split(";").map(Number);
        row = Math.min(height, r!) - 1;
        col = c! - 1;
      }
    } else if (token === "\r") col = 0;
    else if (token === "\n") newline();
    else {
      if (col === columns) newline();
      rows[row] = rows[row]!.padEnd(col).slice(0, col) + token + rows[row]!.slice(col + 1);
      col++;
    }
  }
  return rows.map((line) => line.trimEnd());
}

test("a bottom-row patch stays aligned after startup and resize", async () => {
  const host = app({ mode: "patches" }, 'Heading\n\n::metric{id="cpu" value="before"}\n\nTail', {
    columns: 30,
    rows: 4,
  });
  host.state.cpu = "after";
  expect(terminalRows(host.bytes(), 30, 4)).toEqual(["Heading", "", "Metric", "after"]);
  const before = host.bytes().length;
  Object.assign(host.output, { columns: 24 });
  host.output.emit("resize");
  await vi.waitFor(() => expect(host.bytes().length).toBeGreaterThan(before));
  host.state.cpu = "new";
  expect(terminalRows(host.bytes().slice(before), 24, 4)).toEqual(["Heading", "", "Metric", "new"]);
});

test("growing and shrinking content moves a wrapped multiline footer without losing rows", () => {
  let ctx!: InteractiveAppContext;
  const source = ':::card{id="body"}\nSeed\n:::';
  const host = app(
    {
      mode: "patches",
      footer: "12345678901234567890wrapped\nHelp",
      handlers: {
        onReady(context) {
          ctx = context;
        },
      },
    },
    source,
    { columns: 20, rows: 14 },
  );
  const screen = () => terminalRows(host.bytes(), 20, 14);
  const initial = screen();
  expect(initial).toContain("wrapped");
  ctx.append("body", "```\nOne\nTwo\nThree\n```");
  const expanded = screen();
  for (const word of ["One", "Two", "Three"])
    expect(expanded.some((line) => line.includes(word))).toBe(true);
  expect(expanded.filter((line) => line === "Help")).toHaveLength(1);
  expect(expanded.indexOf("Help")).toBeGreaterThan(initial.indexOf("Help"));
  ctx.replace("body", source);
  expect(screen()).toEqual(initial);
});

test("full mode paints a full-height frame and footer without scrolling", () => {
  // A trailing newline after a frame that fills the viewport scrolled the
  // terminal one row per frame, so the top row crept off screen.
  const source = ["One", "Two", "Three", "Four", "Five"].join("\n\n");
  const host = app({ mode: "full", footer: "Help" }, source, { columns: 20, rows: 10 });
  const bytes = host.bytes();
  expect(bytes).not.toContain("\n");
  const screen = terminalRows(bytes, 20, 10);
  expect(screen[0]).toBe("One");
  expect(screen.filter((line) => line === "Help")).toHaveLength(1);
  expect(screen.indexOf("Help")).toBeGreaterThan(screen.indexOf("Five"));
});

test("onKey runs after the key's own command, so its render cannot steal the key", async () => {
  const log: string[] = [];
  const host = app({
    mouse: false,
    handlers: {
      onKey(key, _modifiers, ctx) {
        log.push(`key ${key}`);
        if (key === "enter") ctx.render('::button{id="delete-all" label="Delete"}', "teml");
      },
      onClick(id) {
        log.push(`click ${id}`);
      },
    },
  });
  host.input.emit("data", "\r");
  await new Promise((resolve) => setImmediate(resolve));
  expect(log).toEqual(["click go", "key enter"]);
  expect(host.bytes()).toContain("Delete");
});

test("a resize that bounces back to the in-flight size keeps pointer input alive", async () => {
  const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
  const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
  Object.assign(input, { isTTY: true, setRawMode: vi.fn() });
  Object.assign(output, { isTTY: true, columns: 40, rows: 20 });
  let painted = "";
  output.on("data", (chunk: Buffer) => {
    painted += chunk.toString();
  });
  const clicks: string[] = [];
  const done = runInteractiveApp('::button{id="go" label="Go"}', {
    input,
    output,
    format: "teml",
    handlers: {
      onClick(id, _values, ctx) {
        clicks.push(id);
        ctx.exit();
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  for (const columns of [50, 60, 50]) {
    Object.assign(output, { columns });
    output.emit("resize");
  }
  const before = painted.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  // The bounce is still repainted, since the terminal may have reflowed.
  expect(painted.length).toBeGreaterThan(before);
  input.write("\x1b[<0;3;2M");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await done;
  expect(clicks).toEqual(["go"]);
});
