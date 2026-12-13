package app

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fogha/teml/hosts/go/engine"
	"github.com/fogha/teml/hosts/go/protocol"
)

func internalRepoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
}

func fakeEngine(t *testing.T, scenario string) RunOptions {
	t.Helper()
	return RunOptions{
		ResolveOptions: engine.ResolveOptions{
			ExplicitPath: filepath.Join(internalRepoRoot(t), "fixtures", "engine", "fake-engine.mjs"),
		},
		ViewPath: scenario,
		Width:    60,
		Height:   20,
		NoColor:  true,
	}
}

// An unrecognized event never completes a command. Treating it as completion
// leaves the command's frame unread, so every later command reads the
// previous command's frame. The fake engine numbers each command's frame.
func TestUnknownEventDoesNotShiftFramesByOneCommand(t *testing.T) {
	session, buf, _, err := start(fakeEngine(t, "unknown-event"))
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()

	var errors []string
	var frames []string
	source := NewScriptedCommands(protocol.Char("a"), protocol.Key(protocol.KeyTab, nil), protocol.Exit())
	_, err = drive(session, buf, source, Handlers{
		OnError: func(message string, _ *Context) { errors = append(errors, message) },
	}, func(protocol.SessionEvent) error {
		frames = append(frames, buf.Text())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"handled char #1", "handled key #2"}
	if strings.Join(frames, "|") != strings.Join(want, "|") {
		t.Fatalf("frames = %q, want %q", frames, want)
	}
	if len(errors) != 2 {
		t.Fatalf("errors = %v, want one per command", errors)
	}
}

func TestHeadlessHonorsDimensions(t *testing.T) {
	script := filepath.Join(t.TempDir(), "echo-args.mjs")
	source := `const args = process.argv.slice(2).join(" ");
process.stdout.write(JSON.stringify({type:"frame",seq:1,focusedId:null,plain:args+"\n",ansi:null})+"\n");
process.stdin.on("data", (d) => { if (String(d).includes('"exit"')) { process.stdout.write('{"type":"exit"}\n'); process.exit(0); } });
`
	if err := os.WriteFile(script, []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	base := RunOptions{ResolveOptions: engine.ResolveOptions{ExplicitPath: script}, ViewPath: "view"}

	cases := []struct {
		name         string
		optsW, optsH int
		argW, argH   int
		wantW, wantH string
	}{
		{"options", 33, 11, 0, 0, "--width 33", "--height 11"},
		{"explicit arguments win", 33, 11, 44, 12, "--width 44", "--height 12"},
		{"defaults", 0, 0, 0, 0, "--width 60", "--height 24"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts := base
			opts.Width, opts.Height = tc.optsW, tc.optsH
			session, buf, _, err := start(headlessOptions(opts, tc.argW, tc.argH))
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close()
			if text := buf.Text(); !strings.Contains(text, tc.wantW) || !strings.Contains(text, tc.wantH) {
				t.Fatalf("engine args = %q, want %s %s", text, tc.wantW, tc.wantH)
			}
		})
	}
}

func TestResizeStormIsDebouncedToOneCommandAndInputIsStashed(t *testing.T) {
	resizes := make(chan struct{}, 1)
	var heights []int
	source := newTerminalSource(nil, true, resizes, 80, 24, func(h int) { heights = append(heights, h) })
	defer source.stop()
	var mu sync.Mutex
	size := [2]int{80, 24}
	source.size = func() (int, int, error) {
		mu.Lock()
		defer mu.Unlock()
		return size[0], size[1], nil
	}

	go func() {
		for i := 0; i < 5; i++ {
			mu.Lock()
			size = [2]int{90 + i, 30 + i}
			mu.Unlock()
			resizes <- struct{}{}
			time.Sleep(10 * time.Millisecond)
		}
		source.inputs <- inputResult{cmd: ptrCommand(protocol.Char("x"))}
		source.inputs <- inputResult{cmd: ptrCommand(protocol.Scroll(3))}
	}()

	cmd, err := source.NextCommand()
	if err != nil {
		t.Fatal(err)
	}
	if cmd.Type != "resize" || cmd.Width != 94 || cmd.Height != 34 {
		t.Fatalf("got %+v, want one resize to the final 94x34", cmd)
	}
	if len(heights) != 1 || heights[0] != 34 {
		t.Fatalf("painter heights = %v", heights)
	}
	cmd, _ = source.NextCommand()
	if cmd.Type != "char" || cmd.Char != "x" {
		t.Fatalf("stashed input = %+v", cmd)
	}
	cmd, _ = source.NextCommand()
	if cmd.Type != "scroll" || cmd.ScrollRows != 3 {
		t.Fatalf("scroll = %+v", cmd)
	}

	// An unchanged size sends nothing.
	resizes <- struct{}{}
	go func() {
		time.Sleep(150 * time.Millisecond)
		source.inputs <- inputResult{cmd: ptrCommand(protocol.Char("y"))}
	}()
	cmd, _ = source.NextCommand()
	if cmd.Type != "char" || cmd.Char != "y" {
		t.Fatalf("unchanged size should be skipped, got %+v", cmd)
	}
}

func ptrCommand(cmd protocol.Command) *protocol.Command { return &cmd }
