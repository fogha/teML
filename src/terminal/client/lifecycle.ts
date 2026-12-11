import { TERMINAL_CONTROL } from "../../render/ansi.js";

export type TerminalReadable = NodeJS.ReadableStream & Partial<NodeJS.ReadStream>;
export type TerminalWritable = NodeJS.WritableStream & Partial<NodeJS.WriteStream>;

export type TerminalLifecycleOptions = {
  input: TerminalReadable;
  output: TerminalWritable;
  alternateScreen?: boolean;
  mouse?: boolean;
  hideCursor?: boolean;
  /** Ask the terminal to bracket pasted text (TTY output only). Default: true. */
  bracketedPaste?: boolean;
  signals?: boolean;
  onSignal?: (signal: NodeJS.Signals) => void;
  /** Restore the terminal when the process exits or dies of an uncaught
   * exception/unhandled rejection while the terminal is held. Default: true. */
  crashBackstop?: boolean;
};

export type TerminalLifecycle = {
  cleanup(): void;
  readonly active: boolean;
};

function safeWrite(output: TerminalWritable, value: string): void {
  if (output.destroyed || output.writableEnded) return;
  try {
    output.write(value);
  } catch {
    // Cleanup must remain best-effort and idempotent after output failure.
  }
}

export function enterTerminal(options: TerminalLifecycleOptions): TerminalLifecycle {
  const alternateScreen = options.alternateScreen ?? true;
  const hideCursor = options.hideCursor ?? true;
  const useSignals = options.signals ?? true;
  const useCrashBackstop = options.crashBackstop ?? true;
  const canRawMode = typeof options.input.setRawMode === "function";
  // Mouse tracking only makes sense against a real terminal: a piped output
  // would receive the enable sequence as content, and a non-TTY input never
  // carries the terminal's reports back.
  const mouse = (options.mouse ?? true) && canRawMode && options.output.isTTY === true;
  // Same gating as mouse: only a real terminal understands or answers the mode.
  const paste = (options.bracketedPaste ?? true) && canRawMode && options.output.isTTY === true;
  let active = true;

  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  let backstopInstalled = false;

  const cleanup = (): void => {
    if (!active) return;
    active = false;
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    if (backstopInstalled) {
      process.removeListener("uncaughtExceptionMonitor", cleanup);
      process.removeListener("exit", cleanup);
    }
    if (mouse) safeWrite(options.output, TERMINAL_CONTROL.mouseOff);
    if (paste) safeWrite(options.output, TERMINAL_CONTROL.pasteOff);
    if (hideCursor) safeWrite(options.output, TERMINAL_CONTROL.showCursor);
    if (alternateScreen) safeWrite(options.output, TERMINAL_CONTROL.altScreenLeave);
    if (canRawMode) {
      try {
        options.input.setRawMode!(false);
      } catch {
        // A closed input stream may reject mode changes.
      }
    }
    try {
      options.input.pause();
    } catch {
      // Other cleanup steps must survive a failing injected/closed stream.
    }
  };

  try {
    if (alternateScreen) safeWrite(options.output, TERMINAL_CONTROL.altScreenEnter);
    if (hideCursor) safeWrite(options.output, TERMINAL_CONTROL.hideCursor);
    if (mouse) safeWrite(options.output, TERMINAL_CONTROL.mouseOn);
    if (paste) safeWrite(options.output, TERMINAL_CONTROL.pasteOn);
    if (canRawMode) options.input.setRawMode!(true);
    options.input.resume();
    options.input.setEncoding?.("utf8");
  } catch (error) {
    // setRawMode can reject a stream the alternate-screen and mouse writes
    // already succeeded on. Without this the caller's terminal is left on the
    // alternate buffer with a hidden cursor and mouse reporting still enabled.
    cleanup();
    throw error;
  }

  if (useSignals) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const handler = (): void => {
        try {
          options.onSignal?.(signal);
        } finally {
          cleanup();
        }
      };
      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
  }

  if (useCrashBackstop) {
    // `uncaughtExceptionMonitor` observes a fatal error (including an
    // unhandled rejection under Node's default `throw` mode) *before* Node
    // reports it, without changing that handling: the error is still printed
    // and the process still exits non-zero. `exit` covers `process.exit()`
    // from application code. Both only restore modes; cleanup is idempotent.
    process.on("uncaughtExceptionMonitor", cleanup);
    process.on("exit", cleanup);
    backstopInstalled = true;
  }

  return {
    cleanup,
    get active() {
      return active;
    },
  };
}
