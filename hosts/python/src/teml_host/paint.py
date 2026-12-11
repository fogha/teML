"""Terminal painting.

Rows are placed with absolute cursor positioning and never followed by a
newline, so raw mode's missing ONLCR cannot staircase the output and the
bottom row never scrolls the screen. Full frames clear and repaint; patch
frames repaint only the rows they changed. The policy matches the Go, Rust,
and Node hosts: the main screen (no alternate screen), the cursor hidden while
the session runs, and the cursor left on the line below the content at exit.
"""

from __future__ import annotations

import sys
from typing import Final, TextIO

from teml_host.screen import ScreenBuffer
from teml_host.types import FrameEvent, PatchFrame

HIDE_CURSOR: Final = "\x1b[?25l"
SHOW_CURSOR: Final = "\x1b[?25h"
_CLEAR_ALL: Final = "\x1b[H\x1b[2J"
_ERASE_LINE: Final = "\x1b[2K"
_ERASE_BELOW: Final = "\x1b[J"


def _cursor_to(row: int) -> str:
    """Column 1 of zero-indexed ``row``."""
    return f"\x1b[{row + 1};1H"


def _full_paint(rows: list[str], limit: int) -> str:
    return _CLEAR_ALL + "".join(
        _cursor_to(index) + row for index, row in enumerate(rows[:limit])
    )


def paint(screen: ScreenBuffer, stream: TextIO | None = None) -> None:
    """Clear the screen and paint every row of ``screen``."""
    out = stream or sys.stdout
    out.write(_full_paint(screen.rows, len(screen.rows)))
    out.flush()


class Painter:
    """Incremental painter used by `run`.

    `height` is the terminal height; rows at or below it are not painted (the
    engine sends a viewport that fits once it knows the height)."""

    __slots__ = ("_out", "_height", "_painted", "_needs_full", "_started")

    def __init__(self, stream: TextIO | None = None, height: int | None = None) -> None:
        self._out = stream or sys.stdout
        self._height = height
        self._painted = 0
        self._needs_full = True
        self._started = False

    @property
    def painted_rows(self) -> int:
        return self._painted

    def start(self) -> None:
        """Hide the cursor for the session."""
        self._started = True
        self._out.write(HIDE_CURSOR)
        self._out.flush()

    def resize(self, height: int) -> None:
        """Record a new terminal height; the next paint clears and repaints."""
        self._height = max(1, height)
        self._needs_full = True

    def paint(self, screen: ScreenBuffer, frame: FrameEvent | None = None) -> None:
        """Paint ``screen`` after ``frame`` was applied to it.

        A patch frame repaints only its rows; anything else (a full frame, the
        first paint, or the first paint after a resize) clears and repaints."""
        rows = screen.rows
        limit = len(rows) if self._height is None else min(len(rows), self._height)
        if self._needs_full or not isinstance(frame, PatchFrame):
            text = _full_paint(rows, limit)
            self._needs_full = False
        else:
            parts: list[str] = []
            for row in sorted({patch.row for patch in frame.patches}):
                if row < limit:
                    parts.append(_cursor_to(row) + _ERASE_LINE + rows[row])
            if limit < self._painted:
                parts.append(_cursor_to(limit) + _ERASE_BELOW)
            text = "".join(parts)
        self._painted = limit
        if text:
            self._out.write(text)
            self._out.flush()

    def finish(self) -> None:
        """Leave the cursor on the line below the content and show it. Idempotent."""
        if not self._started and self._painted == 0:
            return
        text = ""
        if self._painted > 0:
            # The one newline of the session: it may scroll, which is fine now.
            text += f"\x1b[{self._painted};1H\r\n"
            self._painted = 0
        if self._started:
            text += SHOW_CURSOR
            self._started = False
        try:
            self._out.write(text)
            self._out.flush()
        except (OSError, ValueError):
            pass
