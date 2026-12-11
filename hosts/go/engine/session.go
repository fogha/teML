package engine

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fogha/teml/hosts/go/ndjson"
	"github.com/fogha/teml/hosts/go/protocol"
)

// ErrReadTimeout reports an engine that produced no complete event before the configured deadline.
var ErrReadTimeout = errors.New("timed out waiting for teml event")

// ErrWriteTimeout reports an engine that stopped draining its stdin, so one
// command could not be written before the configured deadline.
var ErrWriteTimeout = errors.New("timed out writing command to teml")

var errSessionClosed = errors.New("session closed")

// SpawnOptions configures a teml run child process.
type SpawnOptions struct {
	ResolveOptions
	ViewPath string
	Width    int
	Height   int
	// Frames and Mode are optional CLI flags. Leave empty when negotiating via
	// stdin configure — do not combine startup --frames/--mode with configure.
	Frames  protocol.FrameFormat
	Mode    protocol.FrameMode
	NoColor bool
	// ReadTimeout defaults to 30 seconds. A negative duration disables the deadline.
	ReadTimeout time.Duration
	// WriteTimeout bounds one command write when the engine stops draining its
	// stdin. Zero uses the effective ReadTimeout; a negative duration disables
	// it. Platforms whose pipes do not support deadlines write without one.
	WriteTimeout time.Duration
}

// Session drives teml run over piped NDJSON stdio with unbuffered pipe I/O.
//
// Send and Next may run on different goroutines, and Close may be called from
// any goroutine at any time: it kills the child first, which unblocks a Send
// stuck on a full stdin pipe, and never waits for the send lock.
type Session struct {
	child        *exec.Cmd
	stdin        *os.File
	stdout       *os.File
	splitter     ndjson.Splitter
	pending      []ndjson.Input
	sendMu       sync.Mutex
	closed       atomic.Bool
	closeOnce    sync.Once
	closeErr     error
	waitOnce     sync.Once
	waitErr      error
	readTimeout  time.Duration
	writeTimeout time.Duration
	Engine       ResolvedEngine
}

// Spawn starts teml run with the resolved engine and returns after pipes are ready.
func Spawn(opts SpawnOptions) (*Session, error) {
	engine, err := Resolve(opts.ResolveOptions)
	if err != nil {
		return nil, err
	}
	if opts.ViewPath == "" {
		return nil, errors.New("view path is required")
	}
	width := opts.Width
	if width < 1 {
		width = 80
	}
	height := opts.Height
	if height < 1 {
		height = 24
	}
	args := append(append([]string{}, engine.Args...),
		"run", opts.ViewPath,
		"--width", fmt.Sprintf("%d", width),
		"--height", fmt.Sprintf("%d", height),
	)
	if opts.Frames != "" {
		args = append(args, "--frames", string(opts.Frames))
	}
	if opts.Mode != "" {
		args = append(args, "--mode", string(opts.Mode))
	}
	if opts.NoColor {
		args = append(args, "--no-color")
	}

	cmd := exec.Command(engine.Program, args...)
	cmd.Stderr = os.Stderr
	// Own the stdin pipe (rather than exec's StdinPipe wrapper) so writes can
	// carry a deadline and Close can unblock them.
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, fmt.Errorf("teml stdin pipe: %w", err)
	}
	cmd.Stdin = stdinRead
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, fmt.Errorf("teml stdout pipe: %w", err)
	}
	stdoutFile, ok := stdoutPipe.(*os.File)
	if !ok {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		_ = stdoutPipe.Close()
		return nil, errors.New("teml stdout pipe does not support read deadlines")
	}
	if err := cmd.Start(); err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		_ = stdoutPipe.Close()
		return nil, fmt.Errorf("spawn teml engine (%s): %w", engine.Source, err)
	}
	// The child holds its own copy; keeping ours open would hide its EOF.
	_ = stdinRead.Close()

	readTimeout := opts.ReadTimeout
	if readTimeout == 0 {
		readTimeout = 30 * time.Second
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout == 0 {
		writeTimeout = readTimeout
	}
	return &Session{
		child:        cmd,
		stdin:        stdinWrite,
		stdout:       stdoutFile,
		readTimeout:  readTimeout,
		writeTimeout: writeTimeout,
		Engine:       engine,
	}, nil
}

// Send writes one command as a single NDJSON line.
//
// The line is the exact bytes MarshalNDJSON produced (no HTML escaping, raw
// UTF-8), checked against the same inclusive 8 MiB limit the engine applies.
// A write that cannot complete within the write timeout closes the session
// and returns an error wrapping ErrWriteTimeout.
func (s *Session) Send(cmd protocol.Command) error {
	line, err := cmd.MarshalNDJSON()
	if err != nil {
		return err
	}
	if len(line) > protocol.MaxNDJSONLineBytes {
		return fmt.Errorf("command exceeds the %d-byte NDJSON limit", protocol.MaxNDJSONLineBytes)
	}
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if s.closed.Load() {
		return errSessionClosed
	}
	if s.writeTimeout > 0 {
		if err := s.stdin.SetWriteDeadline(time.Now().Add(s.writeTimeout)); err != nil &&
			!errors.Is(err, os.ErrNoDeadline) {
			return fmt.Errorf("set engine write deadline: %w", err)
		}
	}
	if _, err := s.stdin.Write(append(line, '\n')); err != nil {
		if errors.Is(err, os.ErrDeadlineExceeded) {
			_ = s.Close()
			return fmt.Errorf("%w after %s", ErrWriteTimeout, s.writeTimeout)
		}
		if s.closed.Load() {
			return fmt.Errorf("%w: %v", errSessionClosed, err)
		}
		return fmt.Errorf("write command: %w", err)
	}
	return nil
}

// Next reads the next non-blank session event.
func (s *Session) Next() (protocol.SessionEvent, error) {
	for {
		line, err := s.readLine()
		if err != nil {
			if s.readTimeout > 0 && errors.Is(err, os.ErrDeadlineExceeded) {
				_ = s.Close()
				return protocol.SessionEvent{}, fmt.Errorf("%w after %s", ErrReadTimeout, s.readTimeout)
			}
			return protocol.SessionEvent{}, err
		}
		return protocol.DecodeEvent(line)
	}
}

// NextFrame skips semantic events until a frame arrives.
func (s *Session) NextFrame() (protocol.SessionEvent, error) {
	for {
		event, err := s.Next()
		if err != nil {
			return protocol.SessionEvent{}, err
		}
		switch event.Type {
		case "frame":
			return event, nil
		case "error":
			return protocol.SessionEvent{}, fmt.Errorf("protocol error: %s", event.Message)
		case "exit":
			return protocol.SessionEvent{}, errors.New("session exited before producing a frame")
		}
	}
}

// InitialFrame reads the mandatory first frame event.
func (s *Session) InitialFrame() (protocol.SessionEvent, error) {
	event, err := s.Next()
	if err != nil {
		return protocol.SessionEvent{}, err
	}
	if event.Type != "frame" {
		return protocol.SessionEvent{}, fmt.Errorf("protocol violation: expected initial frame, got %q", event.Type)
	}
	return event, nil
}

// Close terminates the child process and closes pipes. It is idempotent and
// safe to call from any goroutine, including while Send is blocked: the child
// is killed first, which breaks the pipe a blocked write is waiting on, so
// Close never needs the send lock.
func (s *Session) Close() error {
	s.closeOnce.Do(func() {
		s.closed.Store(true)
		if s.child.Process != nil {
			_ = s.child.Process.Kill()
		}
		_ = s.stdin.Close()
		err := s.wait()
		var exitErr *exec.ExitError
		if err != nil && !errors.As(err, &exitErr) {
			s.closeErr = err
		}
	})
	return s.closeErr
}

// Wait waits for the child to exit after a clean exit command.
func (s *Session) Wait() error {
	if s.child.Process == nil {
		return errors.New("session not started")
	}
	if s.closed.CompareAndSwap(false, true) {
		_ = s.stdin.Close()
	}
	return s.wait()
}

// wait reaps the child exactly once and caches the result.
func (s *Session) wait() error {
	s.waitOnce.Do(func() {
		s.waitErr = s.child.Wait()
	})
	return s.waitErr
}

func (s *Session) readLine() (string, error) {
	if line, err, ok := s.popPending(); ok {
		return line, err
	}
	if s.readTimeout > 0 {
		if err := s.stdout.SetReadDeadline(time.Now().Add(s.readTimeout)); err != nil {
			return "", fmt.Errorf("set engine read deadline: %w", err)
		}
	}

	chunk := make([]byte, 4096)
	for {
		n, err := s.stdout.Read(chunk)
		if n > 0 {
			s.pending = append(s.pending, s.splitter.Push(string(chunk[:n]))...)
			if line, pendingErr, ok := s.popPending(); ok {
				return line, pendingErr
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				s.pending = append(s.pending, s.splitter.Flush()...)
				if line, pendingErr, ok := s.popPending(); ok {
					return line, pendingErr
				}
				return "", errors.New("teml closed stdout")
			}
			return "", err
		}
	}
}

func (s *Session) popPending() (string, error, bool) {
	if len(s.pending) == 0 {
		return "", nil, false
	}
	input := s.pending[0]
	s.pending = s.pending[1:]
	if input.Error != "" {
		return "", errors.New(input.Error), true
	}
	return input.Line, nil, true
}
