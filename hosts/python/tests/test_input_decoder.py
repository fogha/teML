"""Incremental raw-mode input decoder (same table as the Go and Node decoders)."""

from __future__ import annotations

import pytest

from teml_host import (
    CharCommand,
    ExitCommand,
    InputDecoder,
    KeyCommand,
    KeyModifiers,
    PointerCommand,
)
from teml_host.terminal import ScriptedStdinEvents, TerminalInput


def key(name: str, **mods: bool) -> KeyCommand:
    if mods:
        return KeyCommand(key=name, modifiers=KeyModifiers(**mods))  # type: ignore[arg-type]
    return KeyCommand(key=name)  # type: ignore[arg-type]


def decode(*chunks: bytes) -> list[object]:
    events = ScriptedStdinEvents.chunks(list(chunks))
    source = TerminalInput(events, (60, 20), True)
    commands: list[object] = []
    idle = 0
    # Keep pulling until the script is exhausted and nothing is pending.
    while idle < 3:
        command = source.next_command()
        if command is None:
            idle = idle + 1 if not events.queued else 0
            continue
        idle = 0
        commands.append(command)
    return commands


@pytest.mark.parametrize(
    ("byte", "expected"),
    [
        (b"\x03", ExitCommand()),
        (b"\r", key("enter")),
        (b"\n", key("enter", ctrl=True)),
        (b"\t", key("tab")),
        (b"\x08", key("backspace")),
        (b"\x7f", key("backspace")),
    ],
)
def test_control_bytes_map_to_protocol_keys(byte: bytes, expected: object) -> None:
    assert decode(byte) == [expected]


def test_other_control_bytes_are_dropped_not_sent_as_unknown_keys() -> None:
    # Ctrl+A, Ctrl+B, Ctrl+K have no protocol key name; the engine would
    # reject {"key":"a","modifiers":{"ctrl":true}}.
    assert decode(b"\x01\x02\x0bz") == [CharCommand(char="z")]


@pytest.mark.parametrize(
    ("number", "name"),
    [
        (1, "home"),
        (7, "home"),
        (4, "end"),
        (8, "end"),
        (3, "delete"),
        (5, "pageUp"),
        (6, "pageDown"),
        (11, "f1"),
        (12, "f2"),
        (13, "f3"),
        (14, "f4"),
        (15, "f5"),
        (17, "f6"),
        (18, "f7"),
        (19, "f8"),
        (20, "f9"),
        (21, "f10"),
        (23, "f11"),
        (24, "f12"),
    ],
)
def test_tilde_sequences_use_the_standard_vt_table(number: int, name: str) -> None:
    assert decode(f"\x1b[{number}~".encode()) == [key(name)]


def test_insert_and_unknown_tilde_sequences_are_swallowed() -> None:
    assert decode(b"\x1b[2~x\x1b[99~") == [CharCommand(char="x")]


@pytest.mark.parametrize(
    ("final", "name"),
    [
        (b"P", "f1"),
        (b"Q", "f2"),
        (b"R", "f3"),
        (b"S", "f4"),
        (b"A", "up"),
        (b"B", "down"),
        (b"C", "right"),
        (b"D", "left"),
        (b"H", "home"),
        (b"F", "end"),
    ],
)
def test_ss3_sequences(final: bytes, name: str) -> None:
    assert decode(b"\x1bO" + final) == [key(name)]


def test_unknown_ss3_and_csi_sequences_are_swallowed() -> None:
    assert decode(b"\x1bOxq") == [CharCommand(char="q")]
    assert decode(b"\x1b[200zq") == [CharCommand(char="q")]


def test_xterm_modifier_parameters_and_csi_u() -> None:
    assert decode(b"\x1b[1;5A") == [key("up", ctrl=True)]
    assert decode(b"\x1b[1;2D") == [key("left", shift=True)]
    assert decode(b"\x1b[3;3~") == [key("delete", alt=True)]
    assert decode(b"\x1b[13;5u") == [key("enter", ctrl=True)]
    assert decode(b"\x1b[Z") == [key("shiftTab")]


def test_lone_escape_resolves_after_the_timeout_without_eating_the_next_key() -> None:
    events = ScriptedStdinEvents.chunks([b"\x1b"])
    source = TerminalInput(events, (60, 20), True)
    assert source.next_command() is None  # read ESC; wait for a follow-up byte
    assert source.next_command() == key("escape")  # timeout passed
    events.queued.append(b"a")
    assert source.next_command() == CharCommand(char="a")


def test_escape_followed_by_a_character_is_escape_then_that_character() -> None:
    # Node decoder parity: ESC a is Escape and then "a", never swallowed.
    assert decode(b"\x1ba") == [key("escape"), CharCommand(char="a")]
    assert decode(b"\x1b", b"a") == [key("escape"), CharCommand(char="a")]
    assert decode(b"\x1b\x1b[A") == [key("escape"), key("up")]


def test_split_csi_and_ss3_sequences_wait_for_completion() -> None:
    assert decode(b"\x1b", b"[", b"1", b"5", b"~") == [key("f5")]
    assert decode(b"\x1bO", b"P") == [key("f1")]
    assert decode(b"\x1b[<0;9", b";4M") == [PointerCommand(row=3, col=8)]


def test_incomplete_sequences_become_escape_at_the_timeout_and_discard_the_partial() -> None:
    assert decode(b"\x1b[") == [key("escape")]
    assert decode(b"\x1bO") == [key("escape")]
    assert decode(b"\x1b[1;") == [key("escape")]


def test_runaway_escape_parameters_are_discarded() -> None:
    assert decode(b"\x1b[" + b"1" * 100, b"x") == [CharCommand(char="x")]


def test_utf8_split_across_reads_decodes_to_whole_characters() -> None:
    wire = "é漢😀".encode()
    assert decode(wire[:1], wire[1:3], wire[3:6], wire[6:]) == [
        CharCommand(char="é"),
        CharCommand(char="漢"),
        CharCommand(char="😀"),
    ]


def test_invalid_utf8_becomes_a_replacement_character() -> None:
    assert decode(b"\xff", b"\xc3a") == [
        CharCommand(char="�"),
        CharCommand(char="�"),
        CharCommand(char="a"),
    ]


@pytest.mark.parametrize(
    "report",
    [
        b"\x1b[<0;9;4m",  # release
        b"\x1b[<32;9;4M",  # left drag motion (1002/1003)
        b"\x1b[<2;9;4M",  # right press
        b"\x1b[<1;9;4M",  # middle press
        b"\x1b[<35;9;4M",  # motion without a button
        b"\x1b[<66;9;4M",  # horizontal wheel
    ],
)
def test_only_left_press_and_vertical_wheel_produce_commands(report: bytes) -> None:
    assert decode(report) == []


def test_left_press_with_modifiers_still_clicks() -> None:
    assert decode(b"\x1b[<16;9;4M") == [PointerCommand(row=3, col=8)]


def test_wheel_falls_back_to_page_keys_without_the_scroll_capability() -> None:
    events = ScriptedStdinEvents.chunks([b"\x1b[<64;1;1M", b"\x1b[<65;1;1M"])
    source = TerminalInput(events, (60, 20), False)
    assert source.next_command() == key("pageUp")
    assert source.next_command() == key("pageDown")


def test_decoder_flush_and_pending_state() -> None:
    decoder = InputDecoder()
    assert decoder.push(b"\x1b[") == []
    assert decoder.pending
    assert decoder.flush() == [key("escape")]
    assert not decoder.pending


class _RecordingEvents:
    def __init__(self, chunks: list[bytes]) -> None:
        self.timeouts: list[float] = []
        self.queued = list(chunks)
        self.resize = False

    def poll(self, timeout: float) -> bool:
        self.timeouts.append(timeout)
        return self.resize or bool(self.queued)

    def read_bytes(self) -> bytes:
        return self.queued.pop(0)

    def read_until_idle(self, first: bytes, idle_seconds: float = 0.02) -> bytes:
        return first

    def size(self) -> tuple[int, int]:
        return (90, 30)

    def take_resize(self) -> bool:
        if self.resize:
            self.resize = False
            return True
        return False


def test_pending_escape_polls_only_for_the_remaining_timeout() -> None:
    """No busy loop: with a partial sequence buffered the source blocks in
    poll() for at most the escape timeout instead of returning immediately."""
    events = _RecordingEvents([b"\x1b["])
    source = TerminalInput(events, (60, 20), True)  # type: ignore[arg-type]
    assert source.next_command() is None
    assert source.next_command() == key("escape")
    assert events.timeouts[0] == 0.05
    assert 0 < events.timeouts[1] <= 0.025


def test_resize_is_honored_while_an_escape_is_pending() -> None:
    from teml_host import ResizeCommand

    events = _RecordingEvents([b"\x1b["])
    source = TerminalInput(events, (60, 20), True)  # type: ignore[arg-type]
    assert source.next_command() is None
    events.resize = True
    assert source.next_command() == ResizeCommand(width=90, height=30)
    events.queued.append(b"A")
    assert source.next_command() == key("up")
