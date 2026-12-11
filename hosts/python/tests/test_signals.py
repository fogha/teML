"""Terminating signals restore the terminal before the process goes away."""

from __future__ import annotations

import fcntl
import os
import select
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

import pytest

from teml_host import SignalGuard

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX signals")


def test_signal_guard_cleans_up_restores_handlers_and_re_raises() -> None:
    calls: list[str] = []

    def previous(signum: int, _frame: object) -> None:
        calls.append(f"previous {signum}")

    original = signal.signal(signal.SIGTERM, previous)
    try:
        guard = SignalGuard.install(lambda: calls.append("cleanup"), (signal.SIGTERM,))
        assert signal.getsignal(signal.SIGTERM) != previous
        os.kill(os.getpid(), signal.SIGTERM)
        # Cleanup runs first, then the earlier handler gets the re-raised signal.
        assert calls == ["cleanup", f"previous {int(signal.SIGTERM)}"]
        assert signal.getsignal(signal.SIGTERM) == previous
        guard.uninstall()  # idempotent after the signal
        assert signal.getsignal(signal.SIGTERM) == previous
    finally:
        signal.signal(signal.SIGTERM, original)


def test_signal_guard_leaves_ignored_signals_ignored() -> None:
    original = signal.signal(signal.SIGHUP, signal.SIG_IGN)
    try:
        guard = SignalGuard.install(lambda: None, (signal.SIGHUP,))
        assert signal.getsignal(signal.SIGHUP) == signal.SIG_IGN
        guard.uninstall()
    finally:
        signal.signal(signal.SIGHUP, original)


def _read_until(fd: int, needle: bytes, deadline: float) -> bytes:
    data = b""
    while needle not in data:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AssertionError(f"timed out waiting for {needle!r}; got {data!r}")
        ready, _, _ = select.select([fd], [], [], remaining)
        if ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            data += chunk
    return data


def _drain(fd: int, deadline: float) -> bytes:
    data = b""
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:  # EIO once the child side is closed (Linux)
            break
        if not chunk:
            break
        data += chunk
    return data


@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGHUP, 0])
def test_run_restores_the_terminal_on_a_terminating_signal(signum: int) -> None:
    """``signum`` 0 is the ordinary path: Ctrl+C typed into the terminal."""
    root = Path(__file__).resolve().parents[1]
    fake_engine = root.parents[1] / "fixtures" / "engine" / "fake-engine.mjs"
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    before = termios.tcgetattr(slave)
    child = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys; from teml_host import run; run(sys.argv[1], engine=sys.argv[2])",
            "plain-doc",
            str(fake_engine),
        ],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env={**os.environ, "PYTHONPATH": str(root / "src")},
        start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 10
        startup = _read_until(master, b"fake engine ready", deadline)
        assert b"\x1b[?25l" in startup  # cursor hidden while running
        assert b"\x1b[?1000h" in startup
        if signum:
            child.send_signal(signum)
        else:
            os.write(master, b"\x03")
        # Keep reading while the child exits: restoring termios with TCSADRAIN
        # waits until the pty's pending output has been read.
        tail = b""
        stop = time.monotonic() + 10
        while child.poll() is None and time.monotonic() < stop:
            tail += _drain(master, time.monotonic() + 0.2)
        tail += _drain(master, time.monotonic() + 0.3)
        child.wait(timeout=1)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        after = termios.tcgetattr(slave)
        os.close(master)
        os.close(slave)

    # Re-raised with the default disposition: the conventional signal status
    # (0 after Ctrl+C, which ends the session normally).
    assert child.returncode == -signum
    # Cursor below the one content row, cursor shown, mouse reporting off.
    assert b"\x1b[1;1H\r\n" in tail
    assert b"\x1b[?25h" in tail
    assert b"\x1b[?1000l" in tail
    # Canonical mode and echo are back.
    assert after[3] & termios.ICANON == before[3] & termios.ICANON
    assert after[3] & termios.ECHO == before[3] & termios.ECHO
