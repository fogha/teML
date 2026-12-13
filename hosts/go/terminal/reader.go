package terminal

import (
	"io"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/fogha/teml/hosts/go/protocol"
)

// DefaultEscapeTimeout is how long a lone Esc (or an unfinished escape
// sequence) waits for its continuation before it resolves to the Escape key.
// It matches the Node terminal driver (src/terminal/client/input.ts).
const DefaultEscapeTimeout = 25 * time.Millisecond

// maxEscapeSequenceBytes bounds an unfinished CSI sequence. Anything longer is
// garbage rather than a key, and is discarded instead of buffered forever.
const maxEscapeSequenceBytes = 64

const esc = 0x1b

// Reader decodes raw-mode stdin bytes into protocol commands.
//
// Bytes are read on a helper goroutine so a lone Esc can be resolved after
// EscapeTimeout instead of blocking until the next key (and then swallowing
// it). At most one read is outstanding at a time; it starts only when
// ReadCommand needs more input.
type Reader struct {
	src     io.Reader
	results chan readResult
	reading bool
	decoder Decoder
	queue   []protocol.Command
	err     error

	// EscapeTimeout overrides DefaultEscapeTimeout when positive.
	EscapeTimeout time.Duration
}

type readResult struct {
	data []byte
	err  error
}

// NewReader wraps a raw-mode stdin stream.
func NewReader(r io.Reader) *Reader {
	return &Reader{src: r, results: make(chan readResult, 1)}
}

// ReadCommand blocks until one mappable command is available, or returns the
// underlying read error (io.EOF at end of input) once every buffered byte has
// been decoded. It never returns a nil command with a nil error.
func (r *Reader) ReadCommand() (*protocol.Command, error) {
	for {
		if len(r.queue) > 0 {
			cmd := r.queue[0]
			r.queue = r.queue[1:]
			return &cmd, nil
		}
		if r.err != nil {
			if flushed := r.decoder.Flush(); len(flushed) > 0 {
				r.queue = append(r.queue, flushed...)
				continue
			}
			return nil, r.err
		}

		r.startRead()
		var result readResult
		if r.decoder.AwaitingEscape() {
			timeout := r.EscapeTimeout
			if timeout <= 0 {
				timeout = DefaultEscapeTimeout
			}
			timer := time.NewTimer(timeout)
			select {
			case result = <-r.results:
				timer.Stop()
			case <-timer.C:
				r.queue = append(r.queue, r.decoder.Flush()...)
				continue
			}
		} else {
			result = <-r.results
		}
		r.reading = false
		if len(result.data) > 0 {
			r.queue = append(r.queue, r.decoder.Push(result.data)...)
		}
		if result.err != nil {
			r.err = result.err
		}
	}
}

func (r *Reader) startRead() {
	if r.reading {
		return
	}
	r.reading = true
	go func() {
		buf := make([]byte, 1024)
		n, err := r.src.Read(buf)
		r.results <- readResult{data: buf[:n], err: err}
	}()
}

// Decoder turns raw terminal bytes into protocol commands. It buffers
// incomplete UTF-8 and escape sequences across Push calls; Flush resolves an
// incomplete sequence (a lone Esc becomes the Escape key).
//
// Byte mapping mirrors the Node decoder (src/terminal/client/input.ts):
// Ctrl+C → exit, CR → enter, LF → Ctrl+Enter, Tab → tab, BS/DEL → backspace,
// other C0 controls are dropped (the engine has no key name for them), and
// Esc followed by an unrelated character is Escape followed by that
// character. Mouse reports produce a pointer only for a left-button press;
// the wheel produces scroll commands of ±3 rows.
type Decoder struct {
	pending []byte
}

// AwaitingEscape reports whether buffered input starts an escape sequence
// that a timeout should resolve.
func (d *Decoder) AwaitingEscape() bool {
	return len(d.pending) > 0 && d.pending[0] == esc
}

// Push decodes complete input and buffers the rest.
func (d *Decoder) Push(data []byte) []protocol.Command {
	d.pending = append(d.pending, data...)
	return d.decode(false)
}

// Flush decodes everything buffered, resolving incomplete sequences.
func (d *Decoder) Flush() []protocol.Command {
	return d.decode(true)
}

func (d *Decoder) decode(final bool) []protocol.Command {
	var out []protocol.Command
	emit := func(cmd *protocol.Command) {
		if cmd != nil {
			out = append(out, *cmd)
		}
	}
	p := d.pending
loop:
	for len(p) > 0 {
		b := p[0]
		switch {
		case b == esc:
			if len(p) == 1 {
				if !final {
					break loop
				}
				emit(key(protocol.KeyEscape, nil))
				p = p[1:]
				continue
			}
			switch p[1] {
			case '[':
				i := 2
				for i < len(p) && isCSIParam(p[i]) {
					i++
				}
				if i == len(p) {
					if len(p) > maxEscapeSequenceBytes {
						p = nil
						continue
					}
					if !final {
						break loop
					}
					// An unfinished sequence at timeout is the Escape key
					// followed by noise; discard the noise (Node behavior).
					emit(key(protocol.KeyEscape, nil))
					p = nil
					continue
				}
				if isCSIFinal(p[i]) {
					emit(decodeCSI(string(p[2:i]), p[i]))
					p = p[i+1:]
					continue
				}
				// Malformed sequence: drop its introducer and parameters.
				p = p[i:]
			case 'O':
				if len(p) == 2 {
					if !final {
						break loop
					}
					emit(key(protocol.KeyEscape, nil))
					p = nil
					continue
				}
				if name, ok := ss3Keys[p[2]]; ok {
					emit(key(name, nil))
				}
				p = p[3:]
			default:
				emit(key(protocol.KeyEscape, nil))
				p = p[1:]
			}
		case b == 3:
			exit := protocol.Exit()
			emit(&exit)
			p = p[1:]
		case b == '\r':
			emit(key(protocol.KeyEnter, nil))
			p = p[1:]
		case b == '\n':
			emit(key(protocol.KeyEnter, &protocol.KeyModifiers{Ctrl: true}))
			p = p[1:]
		case b == '\t':
			emit(key(protocol.KeyTab, nil))
			p = p[1:]
		case b == 8 || b == 127:
			emit(key(protocol.KeyBackspace, nil))
			p = p[1:]
		case b < 0x20:
			p = p[1:]
		default:
			if !utf8.FullRune(p) {
				if !final {
					break loop
				}
				emit(char(utf8.RuneError))
				p = nil
				continue
			}
			r, size := utf8.DecodeRune(p)
			p = p[size:]
			if r != utf8.RuneError && unicode.IsControl(r) {
				continue
			}
			emit(char(r))
		}
	}
	d.pending = append(d.pending[:0], p...)
	return out
}

// isCSIParam accepts ECMA-48 parameter bytes (0x30–0x3F: digits, ':', ';',
// '<', '=', '>', '?'), so private-mode replies are consumed whole.
func isCSIParam(b byte) bool {
	return b >= 0x30 && b <= 0x3f
}

func isCSIFinal(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || b == '~'
}

var ss3Keys = map[byte]protocol.KeyName{
	'A': protocol.KeyUp,
	'B': protocol.KeyDown,
	'C': protocol.KeyRight,
	'D': protocol.KeyLeft,
	'H': protocol.KeyHome,
	'F': protocol.KeyEnd,
	'P': protocol.KeyF1,
	'Q': protocol.KeyF2,
	'R': protocol.KeyF3,
	'S': protocol.KeyF4,
}

var csiFinalKeys = map[byte]protocol.KeyName{
	'A': protocol.KeyUp,
	'B': protocol.KeyDown,
	'C': protocol.KeyRight,
	'D': protocol.KeyLeft,
	'H': protocol.KeyHome,
	'F': protocol.KeyEnd,
	'Z': protocol.KeyShiftTab,
}

// tildeKeys is the standard VT/xterm `ESC [ N ~` table. 2 (Insert) has no
// engine key and is ignored.
var tildeKeys = map[int]protocol.KeyName{
	1:  protocol.KeyHome,
	7:  protocol.KeyHome,
	4:  protocol.KeyEnd,
	8:  protocol.KeyEnd,
	3:  protocol.KeyDelete,
	5:  protocol.KeyPageUp,
	6:  protocol.KeyPageDown,
	11: protocol.KeyF1,
	12: protocol.KeyF2,
	13: protocol.KeyF3,
	14: protocol.KeyF4,
	15: protocol.KeyF5,
	17: protocol.KeyF6,
	18: protocol.KeyF7,
	19: protocol.KeyF8,
	20: protocol.KeyF9,
	21: protocol.KeyF10,
	23: protocol.KeyF11,
	24: protocol.KeyF12,
}

// csiUKeys covers the kitty/fixterms `ESC [ code ; mods u` encoding.
var csiUKeys = map[int]protocol.KeyName{
	8:   protocol.KeyBackspace,
	9:   protocol.KeyTab,
	13:  protocol.KeyEnter,
	27:  protocol.KeyEscape,
	127: protocol.KeyBackspace,
}

func decodeCSI(params string, final byte) *protocol.Command {
	if strings.HasPrefix(params, "<") {
		if final != 'M' && final != 'm' {
			return nil
		}
		return decodeSGRMouse(params[1:], final)
	}
	var nums []int
	if params != "" {
		for _, part := range strings.Split(params, ";") {
			if part == "" {
				nums = append(nums, 1)
				continue
			}
			n, err := strconv.Atoi(part)
			if err != nil {
				return nil
			}
			nums = append(nums, n)
		}
	}
	var name protocol.KeyName
	var ok bool
	switch final {
	case '~':
		if len(nums) > 0 {
			name, ok = tildeKeys[nums[0]]
		}
	case 'u':
		if len(nums) > 0 {
			name, ok = csiUKeys[nums[0]]
		}
	default:
		name, ok = csiFinalKeys[final]
	}
	if !ok {
		return nil
	}
	var mods *protocol.KeyModifiers
	if len(nums) > 1 {
		mods = xtermModifiers(nums[len(nums)-1])
	}
	return key(name, mods)
}

// xtermModifiers decodes the xterm modifier parameter (1 + bitmask).
func xtermModifiers(param int) *protocol.KeyModifiers {
	if param < 2 || param > 8 {
		return nil
	}
	mask := param - 1
	return &protocol.KeyModifiers{
		Shift: mask&1 != 0,
		Alt:   mask&2 != 0,
		Ctrl:  mask&4 != 0,
	}
}

// decodeSGRMouse maps `ESC [ < b ; col ; row M|m`. Only presses ('M') count.
// A pointer is a left-button press with no motion bit (Shift/Alt/Ctrl bits
// allowed), matching the Rust host's Down(Left); the vertical wheel scrolls
// three rows per notch. Releases, drags, other buttons, and horizontal wheel
// events are ignored.
func decodeSGRMouse(params string, final byte) *protocol.Command {
	if final != 'M' {
		return nil
	}
	parts := strings.Split(params, ";")
	if len(parts) != 3 {
		return nil
	}
	button, err0 := strconv.Atoi(parts[0])
	col, err1 := strconv.Atoi(parts[1])
	row, err2 := strconv.Atoi(parts[2])
	if err0 != nil || err1 != nil || err2 != nil {
		return nil
	}
	const modifierBits = 4 | 8 | 16
	const motionBit = 32
	const wheelBit = 64
	base := button &^ modifierBits
	switch {
	case base == wheelBit:
		cmd := protocol.Scroll(-3)
		return &cmd
	case base == wheelBit|1:
		cmd := protocol.Scroll(3)
		return &cmd
	case base == 0 && button&motionBit == 0:
		cmd := protocol.Pointer(max(row-1, 0), max(col-1, 0))
		return &cmd
	}
	return nil
}

func key(name protocol.KeyName, mods *protocol.KeyModifiers) *protocol.Command {
	cmd := protocol.Key(name, mods)
	return &cmd
}

func char(r rune) *protocol.Command {
	cmd := protocol.Char(string(r))
	return &cmd
}
