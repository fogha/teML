//! Raw-mode-safe terminal repaint helpers.
//!
//! Every host paints the same way (see `docs/host-porting-playbook.md`): rows
//! are positioned with cursor addressing instead of newlines, so painting the
//! bottom row never scrolls the screen and raw mode's missing ONLCR cannot
//! staircase the output. Full frames clear first; patch frames rewrite only
//! the rows they changed.

use crate::protocol::Frame;
use crate::screen::ScreenBuffer;
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::io::{self, Write};

/// Clear the screen and move the cursor home.
pub const CLEAR_SCREEN: &str = "\x1b[H\x1b[2J";
/// Erase the whole current line.
pub const ERASE_LINE: &str = "\x1b[2K";
/// Erase from the cursor to the end of the screen.
pub const ERASE_BELOW: &str = "\x1b[J";
/// Hide the text cursor while a session owns the terminal.
pub const HIDE_CURSOR: &str = "\x1b[?25l";
/// Show the text cursor again.
pub const SHOW_CURSOR: &str = "\x1b[?25h";

/// Expand `\n` to `\r\n` so raw-mode hosts do not staircase across the terminal.
pub fn onlcr(text: &str) -> String {
    text.replace('\n', "\r\n")
}

/// Cursor-position sequence for a zero-indexed row, column 0.
fn move_to_row(out: &mut String, row: usize) {
    let _ = write!(out, "\x1b[{};1H", row + 1);
}

/// Clear the screen and write every row of `screen` at its own position.
///
/// No newline is written, so a frame as tall as the terminal does not scroll.
pub fn paint<W: Write>(screen: &ScreenBuffer, mut out: W) -> io::Result<()> {
    Painter::new(None).paint_full(screen, &mut out)
}

/// Incremental painter that tracks how many rows are on screen.
///
/// Full frames (and the first paint after [`Painter::invalidate`]) clear the
/// screen and repaint every row. Patch frames rewrite only their patched rows,
/// erase rows a shrinking frame no longer covers, and never clear the screen,
/// so a keystroke costs one or two rows of output instead of the whole screen.
#[derive(Debug, Clone)]
pub struct Painter {
    painted_rows: usize,
    max_rows: Option<usize>,
    full_next: bool,
}

impl Default for Painter {
    fn default() -> Self {
        Self::new(None)
    }
}

impl Painter {
    /// Create a painter. `max_rows` is the terminal height when known; rows at
    /// or beyond it are never painted, because cursor addressing clamps to the
    /// last row and would overwrite it.
    pub fn new(max_rows: Option<usize>) -> Self {
        Self {
            painted_rows: 0,
            max_rows,
            full_next: true,
        }
    }

    /// Number of rows currently painted, starting at the top of the screen.
    pub fn painted_rows(&self) -> usize {
        self.painted_rows
    }

    /// Record a new terminal height and force the next paint to be full.
    pub fn resize(&mut self, max_rows: Option<usize>) {
        self.max_rows = max_rows;
        self.invalidate();
    }

    /// Force the next paint to clear the screen and repaint every row.
    pub fn invalidate(&mut self) {
        self.full_next = true;
    }

    fn visible(&self, rows: usize) -> usize {
        self.max_rows.map_or(rows, |max| rows.min(max))
    }

    /// Clear the screen and paint every row of `screen`.
    pub fn paint_full<W: Write>(&mut self, screen: &ScreenBuffer, out: &mut W) -> io::Result<()> {
        let rows = screen.rows();
        let visible = self.visible(rows.len());
        let mut text = String::from(CLEAR_SCREEN);
        for (index, row) in rows.iter().take(visible).enumerate() {
            move_to_row(&mut text, index);
            text.push_str(row);
        }
        self.painted_rows = visible;
        self.full_next = false;
        out.write_all(text.as_bytes())?;
        out.flush()
    }

    /// Paint `screen` after `frame` was applied to it.
    ///
    /// A patch frame repaints only the rows it names (plus rows that newly
    /// appeared); any other frame, or a pending invalidation, repaints fully.
    pub fn paint_frame<W: Write>(
        &mut self,
        screen: &ScreenBuffer,
        frame: &Frame,
        out: &mut W,
    ) -> io::Result<()> {
        let Some(patches) = frame.patches.as_ref().filter(|_| !self.full_next) else {
            return self.paint_full(screen, out);
        };
        let rows = screen.rows();
        let visible = self.visible(rows.len());
        let mut changed: BTreeSet<usize> = patches
            .iter()
            .filter_map(|patch| usize::try_from(patch.row).ok())
            .filter(|row| *row < visible)
            .collect();
        changed.extend(self.painted_rows.min(visible)..visible);

        let mut text = String::new();
        for row in changed {
            move_to_row(&mut text, row);
            text.push_str(ERASE_LINE);
            text.push_str(&rows[row]);
        }
        if visible < self.painted_rows {
            move_to_row(&mut text, visible);
            text.push_str(ERASE_BELOW);
        }
        self.painted_rows = visible;
        if text.is_empty() {
            return Ok(());
        }
        out.write_all(text.as_bytes())?;
        out.flush()
    }

    /// Bytes that leave the cursor on the line below the painted content, so a
    /// shell prompt printed after the session does not overwrite the last row.
    pub fn finish_sequence(painted_rows: usize) -> String {
        if painted_rows == 0 {
            String::new()
        } else {
            format!("\x1b[{painted_rows};1H\r\n")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::screen::PreferredFrame;
    use serde_json::json;

    fn frame(value: serde_json::Value) -> Frame {
        serde_json::from_value(value).expect("frame")
    }

    fn painted(painter: &mut Painter, screen: &ScreenBuffer, frame: &Frame) -> String {
        let mut out = Vec::new();
        painter.paint_frame(screen, frame, &mut out).expect("paint");
        String::from_utf8(out).expect("utf8")
    }

    #[test]
    fn full_frames_clear_and_position_rows_without_newlines() {
        let mut screen = ScreenBuffer::new(PreferredFrame::Plain);
        let full = frame(json!({
            "type": "frame", "seq": 1, "focusedId": null,
            "plain": "alpha\nbeta\ngamma\n", "ansi": null
        }));
        screen.apply(&full).expect("apply");
        let mut painter = Painter::new(Some(24));
        assert_eq!(
            painted(&mut painter, &screen, &full),
            "\x1b[H\x1b[2J\x1b[1;1Halpha\x1b[2;1Hbeta\x1b[3;1Hgamma"
        );
        assert_eq!(painter.painted_rows(), 3);
    }

    #[test]
    fn patch_frames_rewrite_only_changed_rows_and_erase_a_shrunk_tail() {
        let mut screen = ScreenBuffer::new(PreferredFrame::Plain);
        let full = frame(json!({
            "type": "frame", "seq": 1, "focusedId": null,
            "plain": "a\nb\nc\nd\n", "ansi": null
        }));
        screen.apply(&full).expect("apply full");
        let mut painter = Painter::new(Some(24));
        painted(&mut painter, &screen, &full);

        let patch = frame(json!({
            "type": "frame", "seq": 2, "focusedId": null, "rows": 2,
            "patches": [{"row": 1, "plain": "B", "ansi": null}]
        }));
        screen.apply(&patch).expect("apply patch");
        assert_eq!(
            painted(&mut painter, &screen, &patch),
            "\x1b[2;1H\x1b[2KB\x1b[3;1H\x1b[J"
        );
        assert_eq!(painter.painted_rows(), 2);

        // Growth paints the new rows even when the patch list omits them.
        let grow = frame(json!({
            "type": "frame", "seq": 3, "focusedId": null, "rows": 3,
            "patches": []
        }));
        screen.apply(&grow).expect("apply growth");
        assert_eq!(painted(&mut painter, &screen, &grow), "\x1b[3;1H\x1b[2K");
    }

    #[test]
    fn rows_beyond_the_terminal_are_not_painted_and_invalidate_forces_a_clear() {
        let mut screen = ScreenBuffer::new(PreferredFrame::Plain);
        let full = frame(json!({
            "type": "frame", "seq": 1, "focusedId": null,
            "plain": "1\n2\n3\n", "ansi": null
        }));
        screen.apply(&full).expect("apply");
        let mut painter = Painter::new(Some(2));
        assert_eq!(
            painted(&mut painter, &screen, &full),
            "\x1b[H\x1b[2J\x1b[1;1H1\x1b[2;1H2"
        );

        let patch = frame(json!({
            "type": "frame", "seq": 2, "focusedId": null, "rows": 3,
            "patches": [{"row": 2, "plain": "three", "ansi": null}]
        }));
        screen.apply(&patch).expect("apply patch");
        assert_eq!(painted(&mut painter, &screen, &patch), "");

        painter.resize(Some(3));
        let patch = frame(json!({
            "type": "frame", "seq": 3, "focusedId": null, "rows": 3,
            "patches": []
        }));
        screen.apply(&patch).expect("apply patch");
        assert_eq!(
            painted(&mut painter, &screen, &patch),
            "\x1b[H\x1b[2J\x1b[1;1H1\x1b[2;1H2\x1b[3;1Hthree"
        );
    }

    #[test]
    fn finish_leaves_the_cursor_below_the_content() {
        assert_eq!(Painter::finish_sequence(0), "");
        assert_eq!(Painter::finish_sequence(5), "\x1b[5;1H\r\n");
    }
}
