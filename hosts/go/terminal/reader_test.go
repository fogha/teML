package terminal

import (
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/fogha/teml/hosts/go/protocol"
)

// readAll drains a reader until EOF and returns every decoded command.
func readAll(t *testing.T, r *Reader) []protocol.Command {
	t.Helper()
	var out []protocol.Command
	for {
		cmd, err := r.ReadCommand()
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		if cmd == nil {
			t.Fatal("ReadCommand returned a nil command without an error")
		}
		out = append(out, *cmd)
	}
}

func decodeString(t *testing.T, input string) []protocol.Command {
	t.Helper()
	return readAll(t, NewReader(strings.NewReader(input)))
}

func k(name protocol.KeyName) protocol.Command { return protocol.Key(name, nil) }

func km(name protocol.KeyName, ctrl, alt, shift bool) protocol.Command {
	return protocol.Key(name, &protocol.KeyModifiers{Ctrl: ctrl, Alt: alt, Shift: shift})
}

func TestReaderMapsSGRPointerCoordinatesToZeroBasedCells(t *testing.T) {
	reader := NewReader(strings.NewReader("\x1b[<0;9;4M"))

	command, err := reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if command == nil || command.Type != "pointer" || command.Row != 3 || command.Col != 8 {
		t.Fatalf("pointer command = %+v", command)
	}
}

func TestReaderMapsCSIArrowKey(t *testing.T) {
	reader := NewReader(strings.NewReader("\x1b[A"))

	command, err := reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if command == nil || command.Type != "key" || command.Key != protocol.KeyUp {
		t.Fatalf("key command = %+v", command)
	}
}

func TestReaderMapsVerticalSGRWheelEventsToScrollRows(t *testing.T) {
	tests := []struct {
		name string
		seq  string
		rows int
	}{
		{name: "up", seq: "\x1b[<64;9;4M", rows: -3},
		{name: "down", seq: "\x1b[<65;9;4M", rows: 3},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			reader := NewReader(strings.NewReader(test.seq))
			command, err := reader.ReadCommand()
			if err != nil {
				t.Fatal(err)
			}
			if command == nil || command.Type != "scroll" || command.ScrollRows != test.rows {
				t.Fatalf("scroll command = %+v", command)
			}
		})
	}
}

func TestReaderKeyTable(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  []protocol.Command
	}{
		{"ctrl+c exits", "\x03", []protocol.Command{protocol.Exit()}},
		{"cr is enter", "\r", []protocol.Command{k(protocol.KeyEnter)}},
		{"lf is ctrl+enter", "\n", []protocol.Command{km(protocol.KeyEnter, true, false, false)}},
		{"tab", "\t", []protocol.Command{k(protocol.KeyTab)}},
		{"ctrl+h is backspace", "\x08", []protocol.Command{k(protocol.KeyBackspace)}},
		{"del is backspace", "\x7f", []protocol.Command{k(protocol.KeyBackspace)}},
		{"other C0 dropped", "\x01\x02\x1a\x00x", []protocol.Command{protocol.Char("x")}},
		{"shift+tab", "\x1b[Z", []protocol.Command{k(protocol.KeyShiftTab)}},
		{"arrows", "\x1b[A\x1b[B\x1b[C\x1b[D", []protocol.Command{
			k(protocol.KeyUp), k(protocol.KeyDown), k(protocol.KeyRight), k(protocol.KeyLeft)}},
		{"csi home/end", "\x1b[H\x1b[F", []protocol.Command{k(protocol.KeyHome), k(protocol.KeyEnd)}},
		{"tilde home/end variants", "\x1b[1~\x1b[7~\x1b[4~\x1b[8~", []protocol.Command{
			k(protocol.KeyHome), k(protocol.KeyHome), k(protocol.KeyEnd), k(protocol.KeyEnd)}},
		{"insert ignored", "\x1b[2~x", []protocol.Command{protocol.Char("x")}},
		{"delete and paging", "\x1b[3~\x1b[5~\x1b[6~", []protocol.Command{
			k(protocol.KeyDelete), k(protocol.KeyPageUp), k(protocol.KeyPageDown)}},
		{"tilde function keys", "\x1b[11~\x1b[12~\x1b[13~\x1b[14~\x1b[15~\x1b[17~\x1b[18~\x1b[19~\x1b[20~\x1b[21~\x1b[23~\x1b[24~",
			[]protocol.Command{
				k(protocol.KeyF1), k(protocol.KeyF2), k(protocol.KeyF3), k(protocol.KeyF4),
				k(protocol.KeyF5), k(protocol.KeyF6), k(protocol.KeyF7), k(protocol.KeyF8),
				k(protocol.KeyF9), k(protocol.KeyF10), k(protocol.KeyF11), k(protocol.KeyF12)}},
		{"gaps in tilde table ignored", "\x1b[16~\x1b[22~\x1b[9~", nil},
		{"ss3 function keys", "\x1bOP\x1bOQ\x1bOR\x1bOS", []protocol.Command{
			k(protocol.KeyF1), k(protocol.KeyF2), k(protocol.KeyF3), k(protocol.KeyF4)}},
		{"ss3 cursor keys", "\x1bOA\x1bOB\x1bOC\x1bOD\x1bOH\x1bOF", []protocol.Command{
			k(protocol.KeyUp), k(protocol.KeyDown), k(protocol.KeyRight), k(protocol.KeyLeft),
			k(protocol.KeyHome), k(protocol.KeyEnd)}},
		{"unknown ss3 swallowed", "\x1bOzq", []protocol.Command{protocol.Char("q")}},
		{"xterm modifiers", "\x1b[1;5A\x1b[1;3D\x1b[1;2H\x1b[3;5~\x1b[1;8B", []protocol.Command{
			km(protocol.KeyUp, true, false, false),
			km(protocol.KeyLeft, false, true, false),
			km(protocol.KeyHome, false, false, true),
			km(protocol.KeyDelete, true, false, false),
			km(protocol.KeyDown, true, true, true)}},
		{"csi-u keys", "\x1b[13;5u\x1b[9u\x1b[127u\x1b[27u", []protocol.Command{
			km(protocol.KeyEnter, true, false, false), k(protocol.KeyTab),
			k(protocol.KeyBackspace), k(protocol.KeyEscape)}},
		{"unknown csi swallowed", "\x1b[200~\x1b[?1;2cz", []protocol.Command{protocol.Char("z")}},
		{"esc then char is escape then char", "\x1ba", []protocol.Command{
			k(protocol.KeyEscape), protocol.Char("a")}},
		{"double esc", "\x1b\x1b", []protocol.Command{k(protocol.KeyEscape), k(protocol.KeyEscape)}},
		{"lone esc at eof", "\x1b", []protocol.Command{k(protocol.KeyEscape)}},
		{"unfinished csi at eof", "\x1b[1;", []protocol.Command{k(protocol.KeyEscape)}},
		{"utf8 text", "é漢🙂", []protocol.Command{
			protocol.Char("é"), protocol.Char("漢"), protocol.Char("🙂")}},
		{"invalid utf8 is replacement", "\xffa", []protocol.Command{
			protocol.Char("�"), protocol.Char("a")}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := decodeString(t, test.input)
			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("decode %q\n got %+v\nwant %+v", test.input, got, test.want)
			}
		})
	}
}

func TestReaderMouseOnlyLeftPressIsPointer(t *testing.T) {
	tests := []struct {
		name  string
		input string
		want  []protocol.Command
	}{
		{"left press", "\x1b[<0;2;3M", []protocol.Command{protocol.Pointer(2, 1)}},
		{"ctrl+left press", "\x1b[<16;2;3M", []protocol.Command{protocol.Pointer(2, 1)}},
		{"left release", "\x1b[<0;2;3m", nil},
		{"middle press", "\x1b[<1;2;3M", nil},
		{"right press", "\x1b[<2;2;3M", nil},
		{"left drag", "\x1b[<32;2;3M", nil},
		{"motion no button", "\x1b[<35;2;3M", nil},
		{"horizontal wheel", "\x1b[<66;2;3M\x1b[<67;2;3M", nil},
		{"wheel with shift", "\x1b[<68;2;3M", []protocol.Command{protocol.Scroll(-3)}},
		{"malformed", "\x1b[<0;2M", nil},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := decodeString(t, test.input+"x")
			want := append(append([]protocol.Command(nil), test.want...), protocol.Char("x"))
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("decode %q\n got %+v\nwant %+v", test.input, got, want)
			}
		})
	}
}

func TestReaderDecodesAcrossOneByteReads(t *testing.T) {
	input := "é\x1b[1;5A\x1b[<0;9;4M漢\x1bOP"
	got := readAll(t, NewReader(iotest.OneByteReader(strings.NewReader(input))))
	want := []protocol.Command{
		protocol.Char("é"),
		km(protocol.KeyUp, true, false, false),
		protocol.Pointer(3, 8),
		protocol.Char("漢"),
		k(protocol.KeyF1),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}

func TestReaderSplitUTF8DoesNotTimeOut(t *testing.T) {
	pr, pw := io.Pipe()
	reader := NewReader(pr)
	go func() {
		_, _ = pw.Write([]byte{0xc3})
		time.Sleep(60 * time.Millisecond) // longer than the escape timeout
		_, _ = pw.Write([]byte{0xa9})
	}()
	cmd, err := reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Type != "char" || cmd.Char != "é" {
		t.Fatalf("got %+v, want char é", cmd)
	}
	_ = pw.Close()
}

func TestReaderLoneEscapeResolvesWithoutSwallowingNextKey(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	reader := NewReader(pr)
	go func() { _, _ = pw.Write([]byte{esc}) }()

	start := time.Now()
	cmd, err := reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Type != "key" || cmd.Key != protocol.KeyEscape {
		t.Fatalf("got %+v, want escape", cmd)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("lone escape took %s to resolve", elapsed)
	}

	go func() { _, _ = pw.Write([]byte("a")) }()
	cmd, err = reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Type != "char" || cmd.Char != "a" {
		t.Fatalf("key after escape = %+v, want char a", cmd)
	}
}

func TestReaderEscapeSequenceSplitWithinTimeoutStaysOneKey(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	reader := NewReader(pr)
	reader.EscapeTimeout = time.Second
	go func() {
		_, _ = pw.Write([]byte("\x1b["))
		time.Sleep(10 * time.Millisecond)
		_, _ = pw.Write([]byte("24~"))
	}()
	cmd, err := reader.ReadCommand()
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Type != "key" || cmd.Key != protocol.KeyF12 {
		t.Fatalf("got %+v, want f12", cmd)
	}
}

func TestReaderDiscardsOverlongEscapeSequence(t *testing.T) {
	got := decodeString(t, "\x1b["+strings.Repeat("1", 200))
	if len(got) != 0 {
		t.Fatalf("overlong sequence produced %+v", got)
	}
}

func TestMapScrollFallsBackWhenCapabilityIsMissing(t *testing.T) {
	supported := MapScroll(-3, true)
	if supported.Type != "scroll" || supported.ScrollRows != -3 {
		t.Fatalf("supported scroll = %+v", supported)
	}

	fallback := MapScroll(-3, false)
	if fallback.Type != "key" || fallback.Key != protocol.KeyPageUp {
		t.Fatalf("fallback scroll = %+v", fallback)
	}
}
