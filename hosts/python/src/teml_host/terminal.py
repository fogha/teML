"""POSIX terminal lifecycle helpers (stdlib-only)."""

from __future__ import annotations

import os
import select
import signal
import sys
import termios
import time
import tty
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from types import FrameType
from typing import Any, Final, Protocol, TextIO

from .types import (
    CharCommand,
    Command,
    ExitCommand,
    KeyCommand,
    KeyModifiers,
    KeyName,
    PointerCommand,
    ScrollCommand,
    resize_command,
)

EXPERIMENTAL_WINDOWS: Final = sys.platform == "win32"
# Button presses and SGR coordinates only (no 1002 drag-motion reporting).
_ENABLE_MOUSE: Final = "\x1b[?1000h\x1b[?1006h"
_DISABLE_MOUSE: Final = "\x1b[?1006l\x1b[?1000l"

#: How long a lone ESC (or an unfinished ESC [ / ESC O sequence) waits for
#: more bytes before it is decoded as the Escape key, as in the Node driver.
ESCAPE_TIMEOUT: Final = 0.025
#: Longest escape sequence buffered before the partial bytes are discarded.
_MAX_ESCAPE_BYTES: Final = 64


class TerminalError(RuntimeError):
    pass


def require_posix_tty() -> None:
    if EXPERIMENTAL_WINDOWS:
        raise TerminalError(
            "Windows console support is experimental; use WSL or a POSIX terminal"
        )
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise TerminalError(
            "teml_host needs a real terminal — run it directly, not piped"
        )


@dataclass(slots=True)
class TermGuard:
    """Enable cbreak/raw mode and restore terminal settings on exit."""

    _stdin_fd: int
    _original: list[termios._AttrReturn | None]

    @classmethod
    def enter(cls) -> TermGuard:
        require_posix_tty()
        fd = sys.stdin.fileno()
        original = termios.tcgetattr(fd)
        tty.setraw(fd)
        return cls(_stdin_fd=fd, _original=[original])

    def __enter__(self) -> TermGuard:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.restore()

    def restore(self) -> None:
        original = self._original[0]
        if original is not None:
            self._original[0] = None
            termios.tcsetattr(self._stdin_fd, termios.TCSADRAIN, original)


@dataclass(slots=True)
class MouseGuard:
    """Enable SGR mouse reporting and reliably disable it on exit."""

    _output: TextIO
    _enabled: bool = True

    @classmethod
    def enter(cls, output: TextIO | None = None) -> MouseGuard:
        stream = output or sys.stdout
        stream.write(_ENABLE_MOUSE)
        stream.flush()
        return cls(stream)

    def __enter__(self) -> MouseGuard:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.restore()

    def restore(self) -> None:
        if self._enabled:
            self._enabled = False
            self._output.write(_DISABLE_MOUSE)
            self._output.flush()


#: Signals that would otherwise leave the terminal raw, with mouse reporting
#: and a hidden cursor. SIGINT/SIGQUIT only arrive via kill(1) in raw mode.
RESTORE_SIGNALS: Final = tuple(
    getattr(signal, name)
    for name in ("SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT")
    if hasattr(signal, name)
)

_Handler = Callable[[int, FrameType | None], Any] | int | signal.Handlers | None


class SignalGuard:
    """Restore the terminal when a terminating signal arrives, then re-raise.

    The handler runs ``cleanup``, puts back the handlers that were installed
    before, and sends the same signal again. With the default disposition the
    process dies with the conventional status (128 + signal number to a
    shell); a handler the application installed earlier runs as usual.
    Signals that were ignored when the guard was installed stay ignored."""

    __slots__ = ("_cleanup", "_previous")

    def __init__(self, cleanup: Callable[[], None]) -> None:
        self._cleanup = cleanup
        self._previous: dict[int, _Handler] = {}

    @classmethod
    def install(
        cls,
        cleanup: Callable[[], None],
        signals: tuple[int, ...] = RESTORE_SIGNALS,
    ) -> SignalGuard:
        guard = cls(cleanup)
        for signum in signals:
            try:
                previous = signal.getsignal(signum)
                if previous == signal.SIG_IGN:
                    continue
                signal.signal(signum, guard._handle)
            except (OSError, ValueError):
                # Not the main thread, or an uncatchable signal: best effort.
                continue
            guard._previous[signum] = previous
        return guard

    def __enter__(self) -> SignalGuard:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.uninstall()

    def uninstall(self) -> None:
        previous, self._previous = self._previous, {}
        for signum, handler in previous.items():
            try:
                signal.signal(signum, handler if handler is not None else signal.SIG_DFL)
            except (OSError, ValueError, TypeError):
                pass

    def _handle(self, signum: int, _frame: FrameType | None) -> None:
        self.uninstall()
        try:
            self._cleanup()
        except Exception:  # noqa: BLE001 — the signal must still be re-raised
            pass
        os.kill(os.getpid(), signum)


def terminal_size() -> tuple[int, int]:
    try:
        columns, rows = os.get_terminal_size()
    except OSError as exc:
        raise TerminalError(f"unable to read terminal size: {exc}") from exc
    return max(columns, 1), max(rows, 1)


def _sgr_mouse_command(
    button: int, col: int, row: int, final: str
) -> PointerCommand | ScrollCommand | None:
    """Only a left-button press clicks; wheel notches scroll; the rest is ignored."""
    if final != "M" or row < 1 or col < 1:
        return None
    if button & 64:
        if button & (32 | 128):
            return None
        if button & 3 == 0:
            return ScrollCommand(rows=-3)
        if button & 3 == 1:
            return ScrollCommand(rows=3)
        return None  # horizontal wheel
    # Left button (0), modifier bits (shift 4, alt 8, ctrl 16) allowed; no
    # motion (32), no other buttons.
    if button & ~(4 | 8 | 16) != 0:
        return None
    return PointerCommand(row=row - 1, col=col - 1)


def decode_sgr_mouse(data: bytes) -> PointerCommand | ScrollCommand | None:
    """Decode one complete SGR mouse report, converting cells to zero-based."""
    if not data.startswith(b"\x1b[<") or data[-1:] not in (b"M", b"m"):
        return None
    try:
        button, col, row = (int(part) for part in data[3:-1].split(b";"))
    except (TypeError, ValueError):
        return None
    return _sgr_mouse_command(button, col, row, chr(data[-1]))


def map_scroll(rows: int, supports_scroll: bool) -> ScrollCommand | KeyCommand:
    """Gate scroll commands with the protocol's PageUp/PageDown fallback."""
    if supports_scroll:
        return ScrollCommand(rows=rows)
    return KeyCommand(key="pageUp" if rows < 0 else "pageDown")


CSI = "\x1b["
_RESIZE_DEBOUNCE = 0.05

_SS3_KEYS: Final[dict[int, KeyName]] = {
    ord("A"): "up",
    ord("B"): "down",
    ord("C"): "right",
    ord("D"): "left",
    ord("H"): "home",
    ord("F"): "end",
    ord("P"): "f1",
    ord("Q"): "f2",
    ord("R"): "f3",
    ord("S"): "f4",
}
_CSI_FINAL_KEYS: Final[dict[str, KeyName]] = {
    "A": "up",
    "B": "down",
    "C": "right",
    "D": "left",
    "H": "home",
    "F": "end",
    "Z": "shiftTab",
}
# Standard xterm/VT220 `ESC [ N ~` table. 2 (Insert) has no protocol key.
_TILDE_KEYS: Final[dict[int, KeyName]] = {
    1: "home",
    7: "home",
    4: "end",
    8: "end",
    3: "delete",
    5: "pageUp",
    6: "pageDown",
    11: "f1",
    12: "f2",
    13: "f3",
    14: "f4",
    15: "f5",
    17: "f6",
    18: "f7",
    19: "f8",
    20: "f9",
    21: "f10",
    23: "f11",
    24: "f12",
}
_CSI_U_KEYS: Final[dict[int, KeyName]] = {
    8: "backspace",
    9: "tab",
    13: "enter",
    27: "escape",
    127: "backspace",
}
_CSI_PARAM_BYTES: Final = frozenset(b"0123456789;<")


def _key_command(
    key: KeyName,
    *,
    ctrl: bool = False,
    alt: bool = False,
    shift: bool = False,
) -> Command:
    modifiers = KeyModifiers(ctrl=ctrl, alt=alt, shift=shift)
    if ctrl or alt or shift:
        return KeyCommand(key=key, modifiers=modifiers)
    return KeyCommand(key=key)


def _xterm_key(key: KeyName, parameter: int | None) -> Command:
    if parameter is None or parameter < 2 or parameter > 8:
        return _key_command(key)
    mask = parameter - 1
    return _key_command(
        key, shift=bool(mask & 1), alt=bool(mask & 2), ctrl=bool(mask & 4)
    )


def _csi_command(params: bytes, final: str) -> Command | None:
    """Map one complete CSI sequence; unknown sequences return None."""
    if params.startswith(b"<"):
        if final not in ("M", "m"):
            return None
        try:
            button, col, row = (int(part) for part in params[1:].split(b";"))
        except ValueError:
            return None
        return _sgr_mouse_command(button, col, row, final)
    if b"<" in params:
        return None
    try:
        numbers = (
            [] if not params else [int(part or b"1") for part in params.split(b";")]
        )
    except ValueError:
        return None
    if final == "~":
        key = _TILDE_KEYS.get(numbers[0] if numbers else 0)
    elif final == "u":
        key = _CSI_U_KEYS.get(numbers[0] if numbers else 0)
    else:
        key = _CSI_FINAL_KEYS.get(final)
    if key is None:
        return None
    modifier = numbers[-1] if len(numbers) > 1 else None
    return _xterm_key(key, modifier)


def _utf8_length(lead: int) -> int:
    if lead < 0x80:
        return 1
    if 0xC2 <= lead <= 0xDF:
        return 2
    if 0xE0 <= lead <= 0xEF:
        return 3
    if 0xF0 <= lead <= 0xF4:
        return 4
    return 0  # continuation byte or invalid lead


class InputDecoder:
    """Incremental raw-mode byte decoder, matching the Node driver's decoder.

    `push` decodes everything complete and keeps a partial escape sequence or
    UTF-8 character for the next read. `flush` is called once the escape
    timeout passes with nothing new: a lone ESC becomes the Escape key, and an
    unfinished ``ESC [`` / ``ESC O`` becomes Escape with the partial discarded.
    """

    __slots__ = ("_buffer",)

    def __init__(self) -> None:
        self._buffer = bytearray()

    @property
    def pending(self) -> bool:
        """True while bytes await completion (resolve with `flush`)."""
        return bool(self._buffer)

    def push(self, data: bytes) -> list[Command]:
        self._buffer.extend(data)
        return self._decode(final=False)

    def flush(self) -> list[Command]:
        return self._decode(final=True)

    def reset(self) -> None:
        self._buffer.clear()

    def _decode(self, *, final: bool) -> list[Command]:
        out: list[Command] = []
        buf = self._buffer
        while buf:
            first = buf[0]
            if first == 0x1B:
                consumed, command = self._escape(final)
                if consumed == 0:
                    break
                del buf[:consumed]
                if command is not None:
                    out.append(command)
                continue
            if first < 0x20 or first == 0x7F:
                del buf[:1]
                command = _control_command(first)
                if command is not None:
                    out.append(command)
                continue
            length = _utf8_length(first)
            if length == 0:
                del buf[:1]
                out.append(CharCommand(char="�"))
                continue
            available = 1
            while (
                available < length
                and available < len(buf)
                and 0x80 <= buf[available] <= 0xBF
            ):
                available += 1
            if available < length and available == len(buf) and not final:
                break  # the rest of this character is still in flight
            text = bytes(buf[:available]).decode("utf-8", errors="replace")
            del buf[:available]
            out.append(CharCommand(char=text if available == length else "�"))
        return out

    def _escape(self, final: bool) -> tuple[int, Command | None]:
        """Return (bytes consumed, command); 0 consumed means wait for more."""
        buf = self._buffer
        if len(buf) == 1:
            return (1, _key_command("escape")) if final else (0, None)
        second = buf[1]
        if second == ord("["):
            index = 2
            while index < len(buf) and buf[index] in _CSI_PARAM_BYTES:
                index += 1
            if index == len(buf):
                if final:
                    return len(buf), _key_command("escape")
                if len(buf) > _MAX_ESCAPE_BYTES:
                    return len(buf), None
                return 0, None
            terminator = buf[index]
            if chr(terminator).isalpha() or terminator == ord("~"):
                params = bytes(buf[2:index])
                return index + 1, _csi_command(params, chr(terminator))
            # Not a sequence this decoder understands: drop the introducer and
            # parameters, then decode the unexpected byte normally.
            return index, None
        if second == ord("O"):
            if len(buf) == 2:
                return (2, _key_command("escape")) if final else (0, None)
            key = _SS3_KEYS.get(buf[2])
            return 3, (_key_command(key) if key is not None else None)
        # ESC followed by anything else: the Escape key, then that byte as usual.
        return 1, _key_command("escape")


def _control_command(byte: int) -> Command | None:
    if byte == 0x03:
        return ExitCommand()
    if byte == 0x0D:
        return _key_command("enter")
    if byte == 0x0A:
        # Ctrl+Enter (Ctrl+J) in raw mode; plain Enter sends CR.
        return _key_command("enter", ctrl=True)
    if byte == 0x09:
        return _key_command("tab")
    if byte in (0x08, 0x7F):
        return _key_command("backspace")
    # Other Ctrl+letter bytes have no protocol key name; the engine would
    # reject them, so they are dropped.
    return None


class TerminalEvents(Protocol):
    def poll(self, timeout: float) -> bool: ...

    def read_bytes(self) -> bytes: ...

    def read_until_idle(self, first: bytes, idle_seconds: float = 0.02) -> bytes: ...

    def size(self) -> tuple[int, int]: ...

    def take_resize(self) -> bool: ...


@dataclass(slots=True)
class PosixStdinEvents:
    """Blocking stdin reader with SIGWINCH resize notifications."""

    _pending_resize: bool = field(default=False, init=False)
    _previous_winch: Any = field(default=None, init=False)

    def __post_init__(self) -> None:
        self._previous_winch = signal.signal(signal.SIGWINCH, self._on_winch)

    def _on_winch(self, _signum: int, _frame: object) -> None:
        self._pending_resize = True

    def close(self) -> None:
        """Put back the SIGWINCH handler that was installed before."""
        previous, self._previous_winch = self._previous_winch, None
        if previous is not None:
            try:
                signal.signal(signal.SIGWINCH, previous)
            except (OSError, ValueError, TypeError):
                pass

    def poll(self, timeout: float) -> bool:
        if self._pending_resize:
            return True
        try:
            ready, _, _ = select.select([sys.stdin], [], [], timeout)
        except InterruptedError:
            return self._pending_resize
        return bool(ready) or self._pending_resize

    def read_bytes(self) -> bytes:
        data = os.read(sys.stdin.fileno(), 4096)
        if not data:
            raise EOFError("terminal closed")
        return data

    def read_until_idle(self, first: bytes, idle_seconds: float = 0.02) -> bytes:
        sequence = first
        while True:
            ready, _, _ = select.select([sys.stdin], [], [], idle_seconds)
            if not ready:
                return sequence
            chunk = os.read(sys.stdin.fileno(), 4096)
            if not chunk:
                raise EOFError("terminal closed")
            sequence += chunk

    def size(self) -> tuple[int, int]:
        return terminal_size()

    def take_resize(self) -> bool:
        if self._pending_resize:
            self._pending_resize = False
            return True
        return False


@dataclass(slots=True)
class ScriptedStdinEvents:
    """Deterministic byte source for headless driver tests.

    An empty queue reads as "no input before the timeout", so a pending
    escape sequence resolves immediately."""

    queued: deque[bytes]
    terminal_size: tuple[int, int] = (60, 20)

    @classmethod
    def typing(cls, text: str, *, size: tuple[int, int] = (60, 20)) -> ScriptedStdinEvents:
        return cls(queued=deque(char.encode("utf-8") for char in text), terminal_size=size)

    @classmethod
    def chunks(cls, chunks: list[bytes], *, size: tuple[int, int] = (60, 20)) -> ScriptedStdinEvents:
        return cls(queued=deque(chunks), terminal_size=size)

    def poll(self, timeout: float) -> bool:
        del timeout
        return bool(self.queued)

    def read_bytes(self) -> bytes:
        if not self.queued:
            raise EOFError("script exhausted")
        return self.queued.popleft()

    def read_until_idle(self, first: bytes, idle_seconds: float = 0.02) -> bytes:
        del idle_seconds
        sequence = first
        while self.queued:
            sequence += self.queued.popleft()
        return sequence

    def size(self) -> tuple[int, int]:
        return self.terminal_size

    def take_resize(self) -> bool:
        return False


def map_terminal_bytes(
    data: bytes,
    read_until_idle: Callable[[bytes], bytes],
) -> Command | None:
    """Map one burst of terminal bytes to its first command (compatibility helper)."""
    if not data:
        return None
    if data == b"\x1b":
        data = read_until_idle(data)
    decoder = InputDecoder()
    commands = decoder.push(data) + decoder.flush()
    return commands[0] if commands else None


@dataclass(slots=True)
class TerminalInput:
    """Coalesced resize translation from terminal bytes to protocol commands."""

    events: TerminalEvents
    last_size: tuple[int, int]
    supports_scroll: bool
    escape_timeout: float = ESCAPE_TIMEOUT
    _pending: bytes | None = field(default=None, init=False)
    _decoder: InputDecoder = field(default_factory=InputDecoder, init=False)
    _ready: deque[Command] = field(default_factory=deque, init=False)
    _escape_deadline: float = field(default=0.0, init=False)

    def next_command(self) -> Command | None:
        """Return the next command, or None when nothing arrived yet.

        Blocks for at most ~50 ms (or the remaining escape timeout while a
        partial escape sequence is buffered), so callers may loop freely."""
        if not self._ready:
            self._fill()
        if not self._ready:
            return None
        command = self._ready.popleft()
        if isinstance(command, ScrollCommand) and not self.supports_scroll:
            return map_scroll(command.rows, supports_scroll=False)
        return command

    def _feed(self, data: bytes) -> None:
        self._ready.extend(self._decoder.push(data))
        if self._decoder.pending:
            self._escape_deadline = time.monotonic() + self.escape_timeout

    def _fill(self) -> None:
        if self._pending is not None:
            data, self._pending = self._pending, None
            self._feed(data)
            return
        if self._decoder.pending:
            timeout = max(0.0, self._escape_deadline - time.monotonic())
        else:
            timeout = 0.05
        if not self.events.poll(timeout):
            if self._decoder.pending:
                # The escape timeout passed with no follow-up byte.
                self._ready.extend(self._decoder.flush())
            return
        if self.events.take_resize():
            resize = self._coalesced_resize()
            if resize is not None:
                self._ready.append(resize)
            return
        self._feed(self.events.read_bytes())

    def _coalesced_resize(self) -> Command | None:
        deadline = _RESIZE_DEBOUNCE
        while self.events.poll(deadline):
            if self.events.take_resize():
                deadline = _RESIZE_DEBOUNCE
                continue
            self._pending = self.events.read_bytes()
            break
        size = self.events.size()
        if size == self.last_size:
            return None
        self.last_size = size
        return resize_command(size[0], size[1])
