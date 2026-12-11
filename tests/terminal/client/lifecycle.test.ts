import { PassThrough } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import { enterTerminal } from "../../../src/terminal/client/lifecycle.js";

describe("terminal lifecycle", () => {
  test("enters and restores terminal modes exactly once", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    const writes: string[] = [];
    output.on("data", (chunk) => writes.push(chunk.toString()));
    input.setRawMode = vi.fn();

    const lifecycle = enterTerminal({ input, output, signals: false });
    expect(input.setRawMode).toHaveBeenCalledWith(true);
    expect(lifecycle.active).toBe(true);

    lifecycle.cleanup();
    lifecycle.cleanup();
    expect(input.setRawMode).toHaveBeenCalledWith(false);
    expect(input.setRawMode).toHaveBeenCalledTimes(2);
    expect(writes.join("")).toContain("\x1b[?1049h");
    expect(writes.join("")).toContain("\x1b[?1049l");
    expect(lifecycle.active).toBe(false);
  });

  test("cleanup tolerates output failures", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    output.write = vi.fn(() => {
      throw new Error("closed");
    }) as typeof output.write;
    const lifecycle = enterTerminal({ input, output, signals: false });
    expect(() => lifecycle.cleanup()).not.toThrow();
  });

  test("a setRawMode failure rolls back the modes already enabled", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    output.isTTY = true;
    const writes: string[] = [];
    output.on("data", (chunk) => writes.push(chunk.toString()));
    input.setRawMode = vi.fn(() => {
      throw new Error("cannot set raw mode");
    }) as unknown as NodeJS.ReadStream["setRawMode"];
    const before = new Set(process.listeners("SIGINT"));

    expect(() => enterTerminal({ input, output })).toThrow("cannot set raw mode");

    // The alternate screen, cursor, and mouse mode were all enabled before the
    // failure, so all three have to be undone or the caller's terminal is left
    // unusable.
    const rendered = writes.join("");
    expect(rendered).toContain("\x1b[?1049h");
    expect(rendered).toContain("\x1b[?1049l");
    expect(rendered).toContain("\x1b[?25l");
    expect(rendered).toContain("\x1b[?25h");
    expect(rendered).toContain("\x1b[?1000l");
    // Signal handlers are only installed after setup succeeds.
    expect(process.listeners("SIGINT").filter((l) => !before.has(l))).toEqual([]);
  });

  test("catchable signal handler requests exit and restores modes", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    input.setRawMode = vi.fn();
    const before = new Set(process.listeners("SIGHUP"));
    const onSignal = vi.fn();
    const lifecycle = enterTerminal({ input, output, onSignal });
    const handler = process.listeners("SIGHUP").find((listener) => !before.has(listener));
    expect(handler).toBeDefined();
    handler?.("SIGHUP");
    expect(onSignal).toHaveBeenCalledWith("SIGHUP");
    expect(lifecycle.active).toBe(false);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  });

  test("bracketed paste is enabled and restored on a TTY output only", () => {
    for (const isTTY of [false, true]) {
      const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
      const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
      output.isTTY = isTTY;
      input.setRawMode = vi.fn();
      const writes: string[] = [];
      output.on("data", (chunk) => writes.push(chunk.toString()));
      enterTerminal({ input, output, signals: false }).cleanup();
      const rendered = writes.join("");
      expect(rendered.includes("\x1b[?2004h")).toBe(isTTY);
      expect(rendered.includes("\x1b[?2004l")).toBe(isTTY);
    }
  });

  test("mouse tracking is only enabled on a TTY output", () => {
    for (const isTTY of [false, true]) {
      const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
      const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
      output.isTTY = isTTY;
      input.setRawMode = vi.fn();
      const writes: string[] = [];
      output.on("data", (chunk) => writes.push(chunk.toString()));
      enterTerminal({ input, output, signals: false }).cleanup();
      const rendered = writes.join("");
      expect(rendered.includes("\x1b[?1000h")).toBe(isTTY);
      expect(rendered.includes("\x1b[?1000l")).toBe(isTTY);
    }
  });

  test("a fatal error restores the terminal, and cleanup removes the backstop", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    input.setRawMode = vi.fn();
    const writes: string[] = [];
    output.on("data", (chunk) => writes.push(chunk.toString()));
    const monitorsBefore = new Set(process.listeners("uncaughtExceptionMonitor"));
    const exitBefore = new Set(process.listeners("exit"));
    const lifecycle = enterTerminal({ input, output, signals: false });
    const monitor = process
      .listeners("uncaughtExceptionMonitor")
      .find((listener) => !monitorsBefore.has(listener));
    expect(monitor).toBeDefined();
    expect(process.listeners("exit").some((listener) => !exitBefore.has(listener))).toBe(true);

    monitor?.(new Error("boom"), "uncaughtException");
    expect(lifecycle.active).toBe(false);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
    expect(writes.join("")).toContain("\x1b[?1049l");
    expect(
      process.listeners("uncaughtExceptionMonitor").filter((l) => !monitorsBefore.has(l)),
    ).toEqual([]);
    expect(process.listeners("exit").filter((l) => !exitBefore.has(l))).toEqual([]);
  });

  test("the crash backstop can be disabled", () => {
    const input = new PassThrough() as PassThrough & Partial<NodeJS.ReadStream>;
    const output = new PassThrough() as PassThrough & Partial<NodeJS.WriteStream>;
    const before = process.listenerCount("uncaughtExceptionMonitor");
    const lifecycle = enterTerminal({ input, output, signals: false, crashBackstop: false });
    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(before);
    lifecycle.cleanup();
  });
});
