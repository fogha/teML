//go:build windows

package app

import (
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/fogha/teml/hosts/go/terminal"
)

// restoreOnSignal runs restore on console interrupt/termination, then exits
// with status 128+N (Windows has no re-raise with default disposition).
func restoreOnSignal(restore func()) (stop func()) {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	done := make(chan struct{})
	go func() {
		select {
		case sig := <-signals:
			restore()
			code := 1
			if number, ok := sig.(syscall.Signal); ok {
				code = 128 + int(number)
			}
			os.Exit(code)
		case <-done:
		}
	}()
	return func() {
		signal.Stop(signals)
		close(done)
	}
}

// resizePollInterval is how often Windows hosts poll the console size, which
// has no SIGWINCH equivalent.
const resizePollInterval = 250 * time.Millisecond

// watchResize polls the console size and notifies on change.
func watchResize() (<-chan struct{}, func()) {
	out := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		lastWidth, lastHeight, _ := terminal.Size()
		ticker := time.NewTicker(resizePollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				width, height, err := terminal.Size()
				if err != nil || (width == lastWidth && height == lastHeight) {
					continue
				}
				lastWidth, lastHeight = width, height
				select {
				case out <- struct{}{}:
				default:
				}
			case <-done:
				return
			}
		}
	}()
	return out, func() { close(done) }
}
