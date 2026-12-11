"""NDJSON session transport for `teml run`."""

from __future__ import annotations

import json
import os
import select
import subprocess
import time
from typing import Any, BinaryIO

from teml_host.engine import EngineInfo, resolve_engine
from teml_host.protocol import MAX_NDJSON_LINE_BYTES, PROTOCOL_MAJOR
from teml_host.types import (
    Command,
    ErrorEvent,
    ExitEvent,
    FrameEvent,
    FullFrame,
    PatchFrame,
    SessionEvent,
    command_to_json,
    parse_event,
)


class SessionError(RuntimeError):
    pass


class SessionTimeout(SessionError):
    pass


class SessionWriteTimeout(SessionTimeout):
    """The engine stopped reading stdin and the pipe stayed full past the
    write deadline."""


def _parse_line(line: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(line.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise SessionError(f"invalid event JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise SessionError("event JSON must be an object")
    return parsed


class _OversizedLine(dict):  # type: ignore[type-arg]
    """Marker the splitter returns for an inbound line over the cap.

    It compares equal to the shared-contract error event, so the transport
    contract in ``fixtures/protocol`` stays identical across hosts, while the
    session layer recognizes it and fails: like the Go and Rust hosts, an
    oversized engine event is fatal rather than an application-visible error."""


def _oversized_line_event() -> dict[str, Any]:
    return _OversizedLine(
        type="error",
        message=f"NDJSON line exceeds the {MAX_NDJSON_LINE_BYTES}-byte limit",
    )


def check_protocol_major(major: int) -> None:
    """A different protocol major changes command/event meaning: fatal."""
    if major != PROTOCOL_MAJOR:
        raise SessionError(
            f"engine speaks TeML protocol major {major}; "
            f"this host supports major {PROTOCOL_MAJOR}"
        )


def encode_command_line(command: Command | dict[str, Any]) -> bytes:
    """Encode one command exactly as it is written, newline excluded.

    Non-ASCII stays raw UTF-8 (``ensure_ascii=False``), so the byte count the
    8 MiB cap checks is the byte count on the wire, the same as the Go and
    Rust hosts."""
    payload = command_to_json(command)
    line = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    try:
        encoded = line.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise SessionError(f"command is not valid UTF-8: {exc}") from exc
    if len(encoded) > MAX_NDJSON_LINE_BYTES:
        raise SessionError(
            f"command exceeds the {MAX_NDJSON_LINE_BYTES}-byte NDJSON limit"
        )
    return encoded


def _write_all(stream: BinaryIO, data: bytes) -> None:
    """Write every byte or fail: a partial write would desync the protocol."""
    view = memoryview(data)
    while view:
        try:
            written = stream.write(view)
        except BlockingIOError as exc:
            raise SessionError("engine stdin is not writable") from exc
        except BrokenPipeError as exc:
            raise SessionError("engine closed its stdin") from exc
        # `None` and `0` both mean no progress; stop rather than spin.
        if not written:
            raise SessionError("short write to the engine")
        view = view[written:]


def _write_all_fd(fd: int, data: bytes, timeout: float) -> None:
    """Write every byte to a non-blocking fd within ``timeout`` seconds.

    The deadline covers the whole line, so an engine that stops reading cannot
    block the host forever once the OS pipe buffer is full."""
    deadline = time.monotonic() + timeout
    view = memoryview(data)
    while view:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SessionWriteTimeout(
                f"timed out writing to the teml engine after {timeout:g} seconds"
            )
        try:
            _, writable, _ = select.select([], [fd], [], remaining)
        except (OSError, ValueError) as exc:
            raise SessionError("cannot wait for engine stdin") from exc
        if not writable:
            continue
        try:
            written = os.write(fd, view)
        except BlockingIOError:
            continue
        except BrokenPipeError as exc:
            raise SessionError("engine closed its stdin") from exc
        except OSError as exc:
            raise SessionError(f"cannot write to the engine: {exc}") from exc
        view = view[written:]


class _NdjsonReader:
    __slots__ = ("_stream", "_buffer", "_skipping", "_read_timeout")

    def __init__(self, stream: BinaryIO, read_timeout: float | None = None) -> None:
        if read_timeout is not None and read_timeout <= 0:
            raise ValueError("read_timeout must be positive or None")
        self._stream = stream
        self._read_timeout = read_timeout
        self._buffer = b""
        # Set while dropping the tail of an oversized line. The line's
        # terminating newline ends the skip.
        self._skipping = False

    def _read_chunk(self, deadline: float | None) -> bytes:
        if self._read_timeout is None or deadline is None:
            return self._stream.read(4096)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise SessionTimeout(
                f"timed out waiting for teml event after {self._read_timeout:g} seconds"
            )
        try:
            ready, _, _ = select.select([self._stream], [], [], remaining)
            if not ready:
                raise SessionTimeout(
                    f"timed out waiting for teml event after {self._read_timeout:g} seconds"
                )
            return os.read(self._stream.fileno(), 4096)
        except (OSError, ValueError) as exc:
            raise SessionError("cannot wait for engine stdout") from exc

    def read_event(self) -> dict[str, Any]:
        """Return the next event object.

        An oversized line yields the shared-contract error object (an
        `_OversizedLine`); `Session` treats it as fatal."""
        deadline = (
            None
            if self._read_timeout is None
            else time.monotonic() + self._read_timeout
        )
        while True:
            if self._skipping:
                # Drop the oversized line's tail without accumulating it.
                newline = self._buffer.find(b"\n")
                if newline == -1:
                    self._buffer = b""
                    chunk = self._read_chunk(deadline)
                    if chunk == b"":
                        raise SessionError("teml closed stdout")
                    self._buffer = chunk
                    continue
                self._buffer = self._buffer[newline + 1 :]
                self._skipping = False
                continue

            newline = self._buffer.find(b"\n")
            if newline != -1:
                line_bytes = self._buffer[:newline]
                self._buffer = self._buffer[newline + 1 :]
                line = line_bytes.strip()
                if not line:
                    continue
                if len(line) > MAX_NDJSON_LINE_BYTES:
                    return _oversized_line_event()
                return _parse_line(line)

            # No complete line yet. Only this unterminated remainder is budgeted:
            # measuring the whole buffer would reject a chunk that carries
            # several individually valid lines.
            if len(self._buffer) > MAX_NDJSON_LINE_BYTES:
                self._buffer = b""
                self._skipping = True
                return _oversized_line_event()

            chunk = self._read_chunk(deadline)
            if chunk == b"":
                line = self._buffer.strip()
                self._buffer = b""
                if not line:
                    raise SessionError("teml closed stdout")
                if len(line) > MAX_NDJSON_LINE_BYTES:
                    return _oversized_line_event()
                return _parse_line(line)
            self._buffer += chunk


class Session:
    __slots__ = (
        "_process",
        "_stdin",
        "_reader",
        "_write_timeout",
        "_closed",
        "engine_info",
    )

    def __init__(
        self,
        process: subprocess.Popen[bytes],
        stdin: BinaryIO,
        reader: _NdjsonReader,
        engine_info: EngineInfo,
        write_timeout: float | None = None,
    ) -> None:
        if write_timeout is not None and write_timeout <= 0:
            raise ValueError("write_timeout must be positive or None")
        self._process = process
        self._stdin = stdin
        self._reader = reader
        self._write_timeout = write_timeout
        self._closed = False
        self.engine_info = engine_info

    @classmethod
    def spawn(
        cls,
        view: str,
        *,
        width: int = 80,
        height: int | None = None,
        frames: str | None = None,
        mode: str | None = None,
        no_color: bool = False,
        engine: str | None = None,
        read_timeout: float | None = 30.0,
        write_timeout: float | None = 30.0,
    ) -> Session:
        """Start `teml run`.

        ``read_timeout`` bounds the wait for each event and ``write_timeout``
        bounds writing each command line (``None`` disables either). Either
        expiring raises `SessionTimeout` and closes the session."""
        if write_timeout is not None and write_timeout <= 0:
            raise ValueError("write_timeout must be positive or None")
        engine_info = resolve_engine(engine)
        args = [
            *engine_info.prefix_args,
            "run",
            view,
            "--width",
            str(max(width, 1)),
        ]
        if height is not None:
            args.extend(["--height", str(max(height, 1))])
        if frames is not None:
            args.extend(["--frames", frames])
        if mode is not None:
            args.extend(["--mode", mode])
        if no_color:
            args.append("--no-color")
        try:
            process = subprocess.Popen(
                [engine_info.program, *args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,
                bufsize=0,
            )
        except OSError as exc:
            raise SessionError(f"failed to spawn TeML engine: {exc}") from exc
        if process.stdin is None or process.stdout is None:
            process.kill()
            raise SessionError("teml stdin/stdout pipes were not created")
        if write_timeout is not None:
            # Writes go through select() + os.write so a stalled engine cannot
            # block the host past the write deadline.
            os.set_blocking(process.stdin.fileno(), False)
        return cls(
            process=process,
            stdin=process.stdin,
            reader=_NdjsonReader(process.stdout, read_timeout=read_timeout),
            engine_info=engine_info,
            write_timeout=write_timeout,
        )

    def __enter__(self) -> Session:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def send(self, command: Command | dict[str, Any]) -> None:
        """Write one command line as UTF-8.

        With a write deadline (the default), a full stdin pipe raises
        `SessionWriteTimeout` and closes the session instead of blocking."""
        if self._closed:
            raise SessionError("session is closed")
        line = encode_command_line(command) + b"\n"
        if self._write_timeout is None:
            _write_all(self._stdin, line)
            try:
                self._stdin.flush()
            except BrokenPipeError as exc:
                raise SessionError("engine closed its stdin") from exc
            return
        try:
            fd = self._stdin.fileno()
        except ValueError as exc:  # the pipe was closed by close()
            raise SessionError("session is closed") from exc
        try:
            _write_all_fd(fd, line, self._write_timeout)
        except SessionTimeout:
            self.close()
            raise

    def next_event_raw(self) -> dict[str, Any]:
        try:
            raw = self._reader.read_event()
        except SessionTimeout:
            self.close()
            raise
        if isinstance(raw, _OversizedLine):
            self.close()
            raise SessionError(str(raw["message"]))
        return raw

    def next_event(self) -> SessionEvent:
        """Read and type the next event.

        Malformed known events and frames from an unsupported protocol major
        raise `SessionError`; unknown event types are returned as
        `UnknownEvent` for forward compatibility."""
        raw = self.next_event_raw()
        try:
            event = parse_event(raw)
        except ValueError as exc:
            raise SessionError(f"malformed engine event: {exc}") from exc
        if isinstance(event, FullFrame) and event.protocol is not None:
            try:
                check_protocol_major(event.protocol.major)
            except SessionError:
                self.close()
                raise
        return event

    def next_frame(self) -> FrameEvent:
        while True:
            event = self.next_event()
            if isinstance(event, (FullFrame, PatchFrame)):
                return event
            if isinstance(event, ErrorEvent):
                raise SessionError(f"protocol error: {event.message}")
            if isinstance(event, ExitEvent):
                raise SessionError("session exited before producing a frame")

    def close(self) -> None:
        """Terminate the engine and release both pipes. Idempotent.

        Killing first means a `send` blocked on a full pipe in another thread
        fails with a broken pipe instead of keeping `close` waiting."""
        self._closed = True
        if self._process.poll() is None:
            try:
                self._process.kill()
            except OSError:
                pass
            try:
                self._process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        for pipe in (self._process.stdin, self._process.stdout):
            if pipe is None:
                continue
            try:
                pipe.close()
            except OSError:
                pass

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def returncode(self) -> int | None:
        return self._process.poll()

    def wait(self, timeout: float | None = None) -> int:
        return self._process.wait(timeout=timeout)
