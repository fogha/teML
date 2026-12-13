package terminal

import (
	"fmt"
	"io"
	"os"

	"golang.org/x/term"

	"github.com/fogha/teml/hosts/go/screen"
)

// RawTerminal enables raw mode on stdin and guarantees restoration on Close.
//
// Mouse clicks are delivered when the host enables xterm SGR mouse reporting
// before entering raw mode. Write EnableMouse to stdout after MakeRaw and call
// DisableMouse during Close. golang.org/x/term does not decode mouse events;
// Reader parses the SGR sequences. On Windows, console mouse support varies by
// terminal emulator — test on your target platform matrix.
type RawTerminal struct {
	fd       int
	oldState *term.State
}

// IsTerminal reports whether both stdin and stdout are TTYs.
func IsTerminal() bool {
	return term.IsTerminal(int(os.Stdin.Fd())) && term.IsTerminal(int(os.Stdout.Fd()))
}

// EnterRaw puts stdin into raw mode. The previous state is restored by Close.
func EnterRaw() (*RawTerminal, error) {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return nil, fmt.Errorf("stdin is not a terminal")
	}
	oldState, err := term.MakeRaw(fd)
	if err != nil {
		return nil, err
	}
	return &RawTerminal{fd: fd, oldState: oldState}, nil
}

// Close disables mouse capture, shows the cursor, and restores the terminal
// mode. It is idempotent.
func (t *RawTerminal) Close() error {
	if t.oldState == nil {
		return nil
	}
	_, _ = io.WriteString(os.Stdout, DisableMouse+ShowCursor)
	err := term.Restore(t.fd, t.oldState)
	t.oldState = nil
	return err
}

// EnableMouse enables xterm click reporting (1000) in SGR encoding (1006).
// Button-motion tracking (1002) is deliberately not enabled: drags are not
// commands, so there is no reason to receive them.
const EnableMouse = "\x1b[?1000h\x1b[?1006h"

// DisableMouse turns off mouse reporting.
const DisableMouse = "\x1b[?1006l\x1b[?1000l"

// EnableMouseCapture writes the mouse-enable sequence to stdout.
func EnableMouseCapture(w io.Writer) error {
	_, err := io.WriteString(w, EnableMouse)
	return err
}

// Paint clears the screen and paints every buffer row with absolute cursor
// moves (no newlines, so the bottom row never scrolls). It is a one-shot full
// repaint; use Painter to repaint only the rows a patch frame changed.
func Paint(w io.Writer, buffer *screen.Buffer) error {
	return NewPainter(w, 0).Full(buffer.Rows())
}

// Size returns the terminal dimensions in columns and rows.
func Size() (width, height int, err error) {
	w, h, err := term.GetSize(int(os.Stdout.Fd()))
	if err != nil {
		return 0, 0, err
	}
	if w < 1 {
		w = 1
	}
	if h < 1 {
		h = 1
	}
	return w, h, nil
}
