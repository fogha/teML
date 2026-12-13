"""Paint helper tests: exact bytes, since the terminal sees nothing else."""

from __future__ import annotations

import io

from teml_host import FullFrame, Painter, PatchFrame, PreferredFrame, ScreenBuffer, paint
from teml_host.types import FramePatch


def _full(seq: int, text: str) -> FullFrame:
    return FullFrame(seq=seq, focused_id=None, plain=text, ansi=None)


def _patch(seq: int, rows: int, patches: dict[int, str]) -> PatchFrame:
    return PatchFrame(
        seq=seq,
        focused_id=None,
        rows=rows,
        patches=tuple(FramePatch(row=row, plain=text, ansi=None) for row, text in patches.items()),
    )


def test_paint_positions_rows_without_newlines() -> None:
    screen = ScreenBuffer(PreferredFrame.PLAIN)
    screen.apply(_full(1, "one\ntwo\n"))
    buffer = io.StringIO()
    paint(screen, buffer)
    # No newline at all: raw mode lacks ONLCR, and a newline on the bottom row
    # would scroll the screen.
    assert buffer.getvalue() == "\x1b[H\x1b[2J\x1b[1;1Hone\x1b[2;1Htwo"


def test_painter_repaints_only_patched_rows_and_restores_on_finish() -> None:
    out = io.StringIO()
    screen = ScreenBuffer(PreferredFrame.PLAIN)
    painter = Painter(out, height=10)
    painter.start()
    first = _full(1, "a\nb\nc\n")
    screen.apply(first)
    painter.paint(screen, first)
    assert out.getvalue() == "\x1b[?25l\x1b[H\x1b[2J\x1b[1;1Ha\x1b[2;1Hb\x1b[3;1Hc"

    out.seek(0)
    out.truncate()
    patch = _patch(2, 3, {1: "B"})
    screen.apply(patch)
    painter.paint(screen, patch)
    assert out.getvalue() == "\x1b[2;1H\x1b[2KB"

    out.seek(0)
    out.truncate()
    shrink = _patch(3, 1, {})
    screen.apply(shrink)
    painter.paint(screen, shrink)
    # Stale rows below the new end are erased.
    assert out.getvalue() == "\x1b[2;1H\x1b[J"

    out.seek(0)
    out.truncate()
    painter.finish()
    painter.finish()
    # Cursor to the last content row, one CRLF below it, cursor shown — once.
    assert out.getvalue() == "\x1b[1;1H\r\n\x1b[?25h"


def test_painter_clips_rows_to_the_terminal_height_and_repaints_after_resize() -> None:
    out = io.StringIO()
    screen = ScreenBuffer(PreferredFrame.PLAIN)
    painter = Painter(out, height=2)
    first = _full(1, "1\n2\n3\n")
    screen.apply(first)
    painter.paint(screen, first)
    assert out.getvalue() == "\x1b[H\x1b[2J\x1b[1;1H1\x1b[2;1H2"
    assert painter.painted_rows == 2

    out.seek(0)
    out.truncate()
    painter.resize(3)
    patch = _patch(2, 3, {0: "one"})
    screen.apply(patch)
    painter.paint(screen, patch)
    # A resize forces a full repaint even when the next frame is a patch.
    assert out.getvalue() == "\x1b[H\x1b[2J\x1b[1;1Hone\x1b[2;1H2\x1b[3;1H3"


def test_painter_finish_without_content_only_shows_the_cursor() -> None:
    out = io.StringIO()
    painter = Painter(out)
    painter.start()
    painter.finish()
    assert out.getvalue() == "\x1b[?25l\x1b[?25h"
