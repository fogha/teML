//go:build !windows

package app

import (
	"os"
	"os/signal"
	"syscall"
	"time"
)

// terminatingSignals leave raw mode, mouse reporting, and a hidden cursor
// behind unless the host restores the terminal before dying. In raw mode
// Ctrl+C is a byte, not SIGINT, so SIGINT/SIGQUIT here come from kill(1).
var terminatingSignals = []os.Signal{syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT}

// restoreOnSignal runs restore when a terminating signal arrives, then
// re-raises that signal with its default disposition so the process exits
// with the conventional status (128+N in a shell). The returned stop function
// uninstalls the handler.
func restoreOnSignal(restore func()) (stop func()) {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, terminatingSignals...)
	done := make(chan struct{})
	go func() {
		select {
		case sig := <-signals:
			restore()
			reraise(sig)
		case <-done:
		}
	}()
	return func() {
		signal.Stop(signals)
		close(done)
	}
}

func reraise(sig os.Signal) {
	signal.Reset(sig)
	number, ok := sig.(syscall.Signal)
	if !ok {
		os.Exit(1)
	}
	_ = syscall.Kill(syscall.Getpid(), number)
	// Delivery is asynchronous; if the default action somehow does not end
	// the process, exit with the shell's conventional status instead.
	time.Sleep(time.Second)
	os.Exit(128 + int(number))
}

// watchResize reports SIGWINCH. Notifications coalesce: at most one is
// pending, and the receiver reads the current size itself.
func watchResize() (<-chan struct{}, func()) {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGWINCH)
	out := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-signals:
				select {
				case out <- struct{}{}:
				default:
				}
			case <-done:
				return
			}
		}
	}()
	return out, func() {
		signal.Stop(signals)
		close(done)
	}
}
