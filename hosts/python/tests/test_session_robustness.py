"""Session transport robustness: write deadlines, close, wire byte counting,
and fatal/typed failures."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from teml_host import (
    MAX_NDJSON_LINE_BYTES,
    CharCommand,
    Session,
    SessionError,
    SessionWriteTimeout,
)
from teml_host.session import encode_command_line


def _fake_engine() -> str:
    path = Path(__file__).resolve().parents[3] / "fixtures" / "engine" / "fake-engine.mjs"
    assert path.is_file(), f"fake engine missing: {path}"
    return str(path)


def _script_engine(tmp_path: Path, body: str) -> str:
    script = tmp_path / "engine.py"
    script.write_text(
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "if '--version' in sys.argv:\n"
        "    print('script-engine')\n"
        "    sys.exit(0)\n" + body
    )
    script.chmod(0o755)
    return str(script)


# 25 bytes of JSON around the char payload: {"type":"char","char":""}
_CHAR_OVERHEAD = len(encode_command_line(CharCommand(char="")))


def test_outbound_cap_counts_raw_utf8_bytes_not_ascii_escapes() -> None:
    # 3 M "é" is 6 MB of UTF-8 but would be 18 MB as é escapes.
    line = encode_command_line(CharCommand(char="é" * 3_000_000))
    assert len(line) == 6_000_000 + _CHAR_OVERHEAD
    assert "é".encode() in line
    assert b"<&>" in encode_command_line(CharCommand(char="<&>"))


def test_outbound_cap_is_inclusive_at_8_mib() -> None:
    fits = CharCommand(char="x" * (MAX_NDJSON_LINE_BYTES - _CHAR_OVERHEAD))
    assert len(encode_command_line(fits)) == MAX_NDJSON_LINE_BYTES
    over = CharCommand(char="x" * (MAX_NDJSON_LINE_BYTES - _CHAR_OVERHEAD + 1))
    with pytest.raises(SessionError, match="exceeds the 8388608-byte"):
        encode_command_line(over)


def test_a_stalled_engine_hits_the_write_deadline_and_releases_pipes() -> None:
    # The `silent` fake engine never reads stdin, so the pipe fills.
    session = Session.spawn("silent", engine=_fake_engine(), write_timeout=0.3)
    process = session._process
    started = time.monotonic()
    with pytest.raises(SessionWriteTimeout, match="timed out writing"):
        session.send(CharCommand(char="x" * (4 * 1024 * 1024)))
    assert time.monotonic() - started < 3
    assert session.closed
    assert session.returncode is not None
    assert process.stdin is not None and process.stdin.closed
    assert process.stdout is not None and process.stdout.closed
    with pytest.raises(SessionError, match="closed"):
        session.send(CharCommand(char="y"))


def test_close_from_another_thread_unblocks_a_send_without_a_deadline() -> None:
    session = Session.spawn("silent", engine=_fake_engine(), write_timeout=None)
    failures: list[BaseException] = []

    def blocked_send() -> None:
        try:
            session.send(CharCommand(char="x" * (4 * 1024 * 1024)))
        except BaseException as exc:  # noqa: BLE001 — recorded for the assertion
            failures.append(exc)

    thread = threading.Thread(target=blocked_send, daemon=True)
    thread.start()
    time.sleep(0.2)
    assert thread.is_alive(), "send should be blocked on the full pipe"
    session.close()
    thread.join(timeout=3)
    assert not thread.is_alive(), "close() must unblock a pending send"
    assert failures and isinstance(failures[0], (SessionError, OSError, ValueError))


def test_close_is_idempotent_and_closes_pipes(engine_path: str, view_path: str) -> None:
    session = Session.spawn(view_path, engine=engine_path)
    session.next_event()
    process = session._process
    session.close()
    session.close()
    assert process.stdin is not None and process.stdin.closed
    assert process.stdout is not None and process.stdout.closed
    assert session.returncode is not None


def test_a_malformed_known_event_raises_session_error(tmp_path: Path) -> None:
    engine = _script_engine(
        tmp_path, 'print(\'{"type":"change","id":1}\', flush=True)\n'
    )
    with Session.spawn("doc", engine=engine, read_timeout=5) as session:
        with pytest.raises(SessionError, match="malformed engine event"):
            session.next_event()


def test_an_oversized_engine_line_is_fatal_at_the_session_layer() -> None:
    session = Session.spawn("oversized-event", engine=_fake_engine(), read_timeout=10)
    with pytest.raises(SessionError, match="exceeds the 8388608-byte limit"):
        session.next_event()
    assert session.closed


def test_a_future_protocol_major_is_rejected_by_the_session() -> None:
    session = Session.spawn("future-major", engine=_fake_engine(), read_timeout=5)
    with pytest.raises(SessionError, match="protocol major 2"):
        session.next_event()
    assert session.closed
