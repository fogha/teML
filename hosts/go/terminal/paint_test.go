package terminal

import (
	"strings"
	"testing"
)

func TestPainterFullFrameClearsAndPlacesRowsWithoutNewlines(t *testing.T) {
	var out strings.Builder
	p := NewPainter(&out, 0)
	if err := p.Full([]string{"one", "two", "three"}); err != nil {
		t.Fatal(err)
	}
	want := "\x1b[H\x1b[2J\x1b[1;1Hone\x1b[2;1Htwo\x1b[3;1Hthree"
	if out.String() != want {
		t.Fatalf("got %q\nwant %q", out.String(), want)
	}
	if strings.Contains(out.String(), "\n") {
		t.Fatal("a full paint must never write a newline")
	}
}

func TestPainterPatchRepaintsOnlyChangedRows(t *testing.T) {
	var out strings.Builder
	p := NewPainter(&out, 0)
	_ = p.Full([]string{"a", "b", "c"})
	out.Reset()
	if err := p.Patch([]string{"a", "B", "c"}, []int{1}); err != nil {
		t.Fatal(err)
	}
	if want := "\x1b[2;1H\x1b[2KB"; out.String() != want {
		t.Fatalf("got %q\nwant %q", out.String(), want)
	}

	out.Reset()
	if err := p.Patch([]string{"a", "B", "c"}, nil); err != nil {
		t.Fatal(err)
	}
	if out.String() != "" {
		t.Fatalf("an empty patch frame wrote %q", out.String())
	}
}

func TestPainterPatchShrinkErasesStaleRowsAndGrowthPaintsNewRows(t *testing.T) {
	var out strings.Builder
	p := NewPainter(&out, 0)
	_ = p.Full([]string{"a", "b", "c"})
	out.Reset()
	if err := p.Patch([]string{"A"}, []int{0}); err != nil {
		t.Fatal(err)
	}
	if want := "\x1b[1;1H\x1b[2KA\x1b[2;1H\x1b[J"; out.String() != want {
		t.Fatalf("shrink got %q\nwant %q", out.String(), want)
	}

	out.Reset()
	if err := p.Patch([]string{"A", "x", "y"}, []int{1}); err != nil {
		t.Fatal(err)
	}
	if want := "\x1b[2;1H\x1b[2Kx\x1b[3;1H\x1b[2Ky"; out.String() != want {
		t.Fatalf("growth got %q\nwant %q", out.String(), want)
	}
}

func TestPainterClipsToTerminalHeightAndResizeForcesFull(t *testing.T) {
	var out strings.Builder
	p := NewPainter(&out, 2)
	_ = p.Full([]string{"a", "b", "c"})
	if want := "\x1b[H\x1b[2J\x1b[1;1Ha\x1b[2;1Hb"; out.String() != want {
		t.Fatalf("got %q\nwant %q", out.String(), want)
	}
	out.Reset()
	_ = p.Patch([]string{"a", "b", "C"}, []int{2})
	if out.String() != "" {
		t.Fatalf("an off-screen patch wrote %q", out.String())
	}

	out.Reset()
	p.SetHeight(3)
	_ = p.Patch([]string{"a", "b", "C"}, []int{2})
	if !strings.HasPrefix(out.String(), "\x1b[H\x1b[2J") {
		t.Fatalf("first paint after resize must be full, got %q", out.String())
	}
}

func TestPainterFinishLeavesCursorBelowContent(t *testing.T) {
	var out strings.Builder
	p := NewPainter(&out, 0)
	_ = p.Full([]string{"a", "b", "c"})
	out.Reset()
	if err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if want := "\x1b[3;1H\r\n"; out.String() != want {
		t.Fatalf("got %q\nwant %q", out.String(), want)
	}
	out.Reset()
	_ = p.Finish()
	if out.String() != "" {
		t.Fatalf("second Finish wrote %q", out.String())
	}

	empty := NewPainter(&out, 0)
	_ = empty.Finish()
	if out.String() != "" {
		t.Fatalf("Finish with nothing painted wrote %q", out.String())
	}
}
