//go:build !windows

package app

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The handler must restore the terminal and then die from the same signal,
// so a shell sees the conventional status instead of a clean exit. Runs in a
// child process because the signal is fatal by design.
func TestTerminatingSignalRestoresThenReraises(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGHUP} {
		t.Run(sig.String(), func(t *testing.T) {
			if os.Getenv("TEML_SIGNAL_HELPER") != "" {
				t.Skip("helper process")
			}
			cmd := exec.Command(os.Args[0], "-test.run=^TestSignalHelperProcess$")
			cmd.Env = append(os.Environ(), fmt.Sprintf("TEML_SIGNAL_HELPER=%d", int(sig)))
			out, err := cmd.Output()
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				t.Fatalf("helper exited cleanly (err=%v), output %q", err, out)
			}
			status, ok := exitErr.Sys().(syscall.WaitStatus)
			if !ok || !status.Signaled() || status.Signal() != sig {
				t.Fatalf("helper status = %v, want death by %v", exitErr, sig)
			}
			if !strings.Contains(string(out), "restored") || strings.Contains(string(out), "survived") {
				t.Fatalf("output = %q, want restore before death", out)
			}
		})
	}
}

func TestSignalHelperProcess(t *testing.T) {
	raw := os.Getenv("TEML_SIGNAL_HELPER")
	if raw == "" {
		t.Skip("only runs as a helper process")
	}
	var number int
	if _, err := fmt.Sscan(raw, &number); err != nil {
		os.Exit(2)
	}
	restoreOnSignal(func() { fmt.Println("restored") })
	_ = syscall.Kill(os.Getpid(), syscall.Signal(number))
	time.Sleep(5 * time.Second)
	fmt.Println("survived")
	os.Exit(0)
}
