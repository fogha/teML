package engine

import (
	"bytes"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/fogha/teml/hosts/go/protocol"
)

func TestSendRejectsOversizedCommands(t *testing.T) {
	s := &Session{}
	cmd := protocol.Char(strings.Repeat("x", protocol.MaxNDJSONLineBytes))
	err := s.Send(cmd)
	if err == nil || !strings.Contains(err.Error(), "NDJSON limit") {
		t.Fatalf("err = %v", err)
	}
}

// The outbound limit counts the bytes actually written. HTML-significant
// characters are not escaped (json.Marshal would turn each into a six-byte
// < escape), and non-ASCII text stays raw UTF-8.
func TestSendCountsUnescapedWireBytesAgainstTheInclusiveLimit(t *testing.T) {
	envelope := len(`{"type":"char","char":""}`)
	fill := strings.Repeat("<>&", (protocol.MaxNDJSONLineBytes-envelope)/6)
	fill += strings.Repeat("é", (protocol.MaxNDJSONLineBytes-envelope-len(fill))/2)
	fill += strings.Repeat("x", protocol.MaxNDJSONLineBytes-envelope-len(fill))

	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	s := &Session{stdin: w}
	received := make(chan []byte, 1)
	go func() {
		data, _ := io.ReadAll(r)
		received <- data
	}()

	if err := s.Send(protocol.Char(fill)); err != nil {
		t.Fatalf("a line of exactly the limit must be accepted: %v", err)
	}
	if err := s.Send(protocol.Char(fill + "x")); err == nil || !strings.Contains(err.Error(), "NDJSON limit") {
		t.Fatalf("one byte over the limit must be rejected, got %v", err)
	}
	_ = w.Close()
	data := <-received
	if len(data) != protocol.MaxNDJSONLineBytes+1 {
		t.Fatalf("wrote %d bytes, want limit + newline (%d)", len(data), protocol.MaxNDJSONLineBytes+1)
	}
	if !bytes.HasPrefix(data, []byte(`{"type":"char","char":"<>&<>&`)) {
		t.Fatalf("wire bytes should carry literal <>&, got prefix %q", data[:40])
	}
	if bytes.Contains(data, []byte(`\u00`)) {
		t.Fatal("wire bytes contain \\u escapes")
	}
	if !bytes.Contains(data, []byte("é")) {
		t.Fatal("non-ASCII text should be written as raw UTF-8")
	}
}
