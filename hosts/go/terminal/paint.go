package terminal

import (
	"io"
	"strconv"
	"strings"
)

// Screen-control sequences used by the painter and terminal lifecycle.
const (
	HideCursor  = "\x1b[?25l"
	ShowCursor  = "\x1b[?25h"
	clearScreen = "\x1b[H\x1b[2J"
	eraseLine   = "\x1b[2K"
	eraseBelow  = "\x1b[J"
)

// cursorTo moves to a zero-indexed row, column 0.
func cursorTo(row int) string {
	return "\x1b[" + strconv.Itoa(row+1) + ";1H"
}

// Painter draws reconstructed frames on the main screen (no alternate
// screen, like the Node runInteractiveApp host).
//
// Every row is placed with an absolute cursor move and no newline is ever
// written, so painting the bottom row cannot scroll the terminal. Full frames
// clear the screen; patch frames rewrite only the rows they changed and erase
// rows a shrinking frame left behind. Finish leaves the cursor on the line
// below the painted content so the shell prompt does not overwrite it.
type Painter struct {
	w io.Writer
	// height is the terminal height in rows; rows at or beyond it are not
	// painted. Zero means unknown (paint every row).
	height  int
	painted int
	full    bool
}

// NewPainter returns a painter whose first paint is a full repaint.
func NewPainter(w io.Writer, height int) *Painter {
	return &Painter{w: w, height: height, full: true}
}

// SetHeight records new terminal dimensions; the next paint is a full repaint.
func (p *Painter) SetHeight(height int) {
	p.height = height
	p.full = true
}

func (p *Painter) visible(rows int) int {
	if p.height > 0 && rows > p.height {
		return p.height
	}
	return rows
}

// Full clears the screen and paints every visible row.
func (p *Painter) Full(rows []string) error {
	var sb strings.Builder
	sb.WriteString(clearScreen)
	limit := p.visible(len(rows))
	for i := 0; i < limit; i++ {
		sb.WriteString(cursorTo(i))
		sb.WriteString(rows[i])
	}
	p.painted = limit
	p.full = false
	_, err := io.WriteString(p.w, sb.String())
	return err
}

// Patch repaints only the changed row indices of the reconstructed rows. It
// falls back to Full when the painter has no base (first paint or resize).
func (p *Painter) Patch(rows []string, changed []int) error {
	if p.full {
		return p.Full(rows)
	}
	limit := p.visible(len(rows))
	var sb strings.Builder
	seen := make(map[int]bool, len(changed))
	for _, row := range changed {
		if row < 0 || row >= limit || seen[row] {
			continue
		}
		seen[row] = true
		sb.WriteString(cursorTo(row))
		sb.WriteString(eraseLine)
		sb.WriteString(rows[row])
	}
	// Rows that became visible without a patch (growth) still need painting.
	for row := p.painted; row < limit; row++ {
		if seen[row] {
			continue
		}
		sb.WriteString(cursorTo(row))
		sb.WriteString(eraseLine)
		sb.WriteString(rows[row])
	}
	if limit < p.painted {
		sb.WriteString(cursorTo(limit))
		sb.WriteString(eraseBelow)
	}
	p.painted = limit
	if sb.Len() == 0 {
		return nil
	}
	_, err := io.WriteString(p.w, sb.String())
	return err
}

// Finish moves the cursor to the start of the line below the painted content
// (scrolling once if the content reaches the bottom row). It is idempotent.
func (p *Painter) Finish() error {
	if p.painted == 0 {
		return nil
	}
	seq := cursorTo(p.painted-1) + "\r\n"
	p.painted = 0
	p.full = true
	_, err := io.WriteString(p.w, seq)
	return err
}
