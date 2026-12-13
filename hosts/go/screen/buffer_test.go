package screen

import (
	"errors"
	"strings"
	"testing"

	"github.com/fogha/teml/hosts/go/protocol"
)

func strPtr(s string) *string { return &s }

func TestReconstructsGrowthChangeAndTruncation(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: strPtr("name"),
		Plain: strPtr("one\ntwo\n"), ANSI: nil,
	}); err != nil {
		t.Fatal(err)
	}
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: strPtr("name"), Rows: 3,
		Patches: []protocol.FramePatch{
			{Row: 1, Plain: strPtr("TWO"), ANSI: nil},
			{Row: 2, Plain: strPtr("three"), ANSI: nil},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if got := screen.Text(); got != "one\nTWO\nthree" {
		t.Fatalf("got %q", got)
	}

	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 3, FocusedID: strPtr("name"), Rows: 1,
		Patches: []protocol.FramePatch{},
	}); err != nil {
		t.Fatal(err)
	}
	if got := screen.Text(); got != "one" {
		t.Fatalf("got %q", got)
	}
}

func TestRejectsDifferentProtocolMajorAsFatal(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, Plain: strPtr("future"),
		Protocol: &protocol.ProtocolVersion{Major: 2, Minor: 0},
	})
	if !errors.Is(err, ErrUnsupportedProtocol) {
		t.Fatalf("err = %v, want ErrUnsupportedProtocol", err)
	}
	if !strings.Contains(err.Error(), "protocol 2.0") || !strings.Contains(err.Error(), "supports protocol 1.x") {
		t.Fatalf("message should name both majors: %v", err)
	}
	if screen.LastSeq() != 0 || screen.Text() != "" {
		t.Fatal("rejected frame changed the buffer")
	}

	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, Plain: strPtr("ok"),
		Protocol: &protocol.ProtocolVersion{Major: 1, Minor: 9},
	}); err != nil {
		t.Fatalf("a newer minor of the same major must be accepted: %v", err)
	}
}

func TestRejectsPatchFrameAtomically(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("old"), ANSI: nil,
	}); err != nil {
		t.Fatal(err)
	}

	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: nil, Rows: 2,
		Patches: []protocol.FramePatch{
			{Row: 0, Plain: strPtr("new"), ANSI: nil},
			{Row: 5, Plain: strPtr("outside"), ANSI: nil},
		},
	})
	if err == nil {
		t.Fatal("expected an error for a row outside the frame")
	}
	if got := screen.Text(); got != "old" {
		t.Fatalf("rejected patch frame changed rows: got %q, want %q", got, "old")
	}
	if got := screen.LastSeq(); got != 1 {
		t.Fatalf("rejected patch frame changed sequence: got %d, want 1", got)
	}
}

func TestPatchRowBudgetIsAtomic(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("old"), ANSI: nil,
	}); err != nil {
		t.Fatal(err)
	}

	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: nil, Rows: 10001,
		Patches: []protocol.FramePatch{},
	})
	if err == nil || !strings.Contains(err.Error(), "10000-row limit") {
		t.Fatalf("expected row-budget error, got %v", err)
	}
	if got := screen.Text(); got != "old" {
		t.Fatalf("rejected frame changed rows: got %q", got)
	}
	if got := screen.LastSeq(); got != 1 {
		t.Fatalf("rejected frame changed sequence: got %d", got)
	}

	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: nil, Rows: 10000,
		Patches: []protocol.FramePatch{},
	}); err != nil {
		t.Fatal(err)
	}
	if got := len(screen.rows); got != 10000 {
		t.Fatalf("accepted boundary has %d rows", got)
	}
}

func TestRejectsInvalidViewportAtomically(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("old"), ANSI: nil,
	}); err != nil {
		t.Fatal(err)
	}

	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: nil,
		Plain:    strPtr("new\nlonger"),
		Viewport: &protocol.ViewportMeta{Offset: 0, Height: 1, Total: 5},
	})
	if err == nil {
		t.Fatal("expected an error for invalid viewport bounds")
	}
	if got := screen.Text(); got != "old" {
		t.Fatalf("rejected viewport changed rows: got %q, want %q", got, "old")
	}
	if got := screen.LastSeq(); got != 1 {
		t.Fatalf("rejected viewport changed sequence: got %d, want 1", got)
	}
}

func TestRejectsInvalidScrollRegionAtomically(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("old"), ANSI: nil,
	}); err != nil {
		t.Fatal(err)
	}

	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 2, FocusedID: nil,
		Plain: strPtr("new"),
		ScrollRegions: []protocol.ScrollRegionMeta{
			{ID: "", Offset: 0, Height: 1, Total: 5},
		},
	})
	if err == nil {
		t.Fatal("expected an error for a scroll region without an id")
	}
	if got := screen.Text(); got != "old" {
		t.Fatalf("rejected scroll region changed rows: got %q, want %q", got, "old")
	}
	if got := screen.LastSeq(); got != 1 {
		t.Fatalf("rejected scroll region changed sequence: got %d, want 1", got)
	}
}

func TestRejectsPatchSequenceGaps(t *testing.T) {
	screen := NewBuffer(PreferredANSI)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("plain\n"), ANSI: strPtr("ansi\n"),
	}); err != nil {
		t.Fatal(err)
	}
	err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 3, FocusedID: nil, Rows: 1,
		Patches: []protocol.FramePatch{},
	})
	if err == nil || !strings.Contains(err.Error(), "sequence gap") {
		t.Fatalf("expected sequence gap error, got %v", err)
	}
}

func TestPreservesValidatedViewportMetadata(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: nil,
		Plain: strPtr("row 8\nrow 9\n"), ANSI: nil,
		Viewport: &protocol.ViewportMeta{Offset: 8, Height: 2, Total: 10},
	}); err != nil {
		t.Fatal(err)
	}
	vp := screen.Viewport()
	if vp == nil || vp.Offset != 8 || vp.Height != 2 || vp.Total != 10 {
		t.Fatalf("viewport = %+v", vp)
	}
}

func TestPreservesScrollRegionsAndCapabilities(t *testing.T) {
	screen := NewBuffer(PreferredPlain)
	if err := screen.Apply(protocol.SessionEvent{
		Type: "frame", Seq: 1, FocusedID: strPtr("logs"),
		Plain: strPtr("one\ntwo\n"), ANSI: nil,
		Protocol:     &protocol.ProtocolVersion{Major: 1, Minor: 1},
		Capabilities: []string{"scroll", "future"},
		ScrollRegions: []protocol.ScrollRegionMeta{
			{ID: "logs", Offset: 2, Height: 2, Total: 8},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if !screen.HasCapability("scroll") {
		t.Fatal("expected scroll capability")
	}
	if len(screen.ScrollRegions()) != 1 || screen.ScrollRegions()[0].ID != "logs" {
		t.Fatalf("scroll regions = %+v", screen.ScrollRegions())
	}
}
