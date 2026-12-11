// Package app drives a TeML session from semantic event handlers instead of
// a hand-written event loop. See Run and RunHeadless.
package app

import (
	"fmt"
	"io"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/fogha/teml/hosts/go/engine"
	"github.com/fogha/teml/hosts/go/protocol"
	"github.com/fogha/teml/hosts/go/screen"
	"github.com/fogha/teml/hosts/go/terminal"
)

// Values holds widget values keyed by id. Checkbox values are "true" or "false".
type Values map[string]string

// Context lets a handler act on the running session without reaching into internals.
//
// Requests are queued and sent once the handler returns, so a handler can never
// interleave commands with the event stream it is being dispatched from.
type Context struct {
	values *Values
	queued *[]protocol.Command
	exit   *bool
}

// Exit ends the loop; Run and RunHeadless return the final widget values.
func (c *Context) Exit() {
	*c.exit = true
}

// Render swaps in a new document — for example the next screen of a multi-step app.
func (c *Context) Render(markup string, format ...protocol.DocFormat) {
	*c.queued = append(*c.queued, protocol.Render(markup, docFormat(format)))
}

// Replace swaps one addressable container for normalized fragment blocks.
func (c *Context) Replace(target, markup string, format ...protocol.DocFormat) {
	*c.queued = append(*c.queued, protocol.Replace(target, markup, docFormat(format)))
}

// Append adds normalized fragment blocks to an addressable container.
func (c *Context) Append(target, markup string, format ...protocol.DocFormat) {
	*c.queued = append(*c.queued, protocol.Append(target, markup, docFormat(format)))
}

// Remove deletes one addressable container and its subtree.
func (c *Context) Remove(target string) {
	*c.queued = append(*c.queued, protocol.Remove(target))
}

// Values returns values seen so far, keyed by widget id.
//
// This accumulates from change and toggle events rather than reading engine
// state, so a widget the user has not touched is absent. The map passed to
// OnClick is the engine's authoritative snapshot.
func (c *Context) Values() Values {
	if c.values == nil {
		return nil
	}
	return cloneValues(*c.values)
}

// Handlers reacts to semantic session events. Every field is optional.
type Handlers struct {
	OnChange func(id, value string, ctx *Context)
	OnToggle func(id string, checked bool, ctx *Context)
	OnClick  func(id string, values Values, ctx *Context)
	// OnSubmit fires for a ::button{submit} in a :::form whose fields are all
	// valid. Inside a form it fires instead of OnClick, so a host that only
	// implements OnClick keeps working on form-free documents.
	OnSubmit func(form string, values Values, ctx *Context)
	OnError  func(message string, ctx *Context)
}

// RunOptions configures Run and RunHeadless.
type RunOptions struct {
	engine.ResolveOptions
	ViewPath string
	Width    int
	Height   int
	Frames   protocol.FrameFormat
	Mode     protocol.FrameMode
	NoColor  bool
}

// ForTerminal returns options with dimensions read from the current terminal,
// so an application does not need its own terminal dependency just to seed
// the first frame.
func ForTerminal(viewPath string) (RunOptions, error) {
	width, height, err := terminal.Size()
	if err != nil {
		return RunOptions{}, err
	}
	return RunOptions{
		ViewPath: viewPath,
		Width:    width,
		Height:   height,
		Frames:   protocol.FrameANSI,
		Mode:     protocol.FramePatches,
	}, nil
}

// CommandSource supplies the next host→engine command. A nil command means the
// source had no mappable input yet and should be polled again.
type CommandSource interface {
	NextCommand() (*protocol.Command, error)
}

// Run drives handlers against this process's terminal.
//
// Spawns the engine, holds raw mode for the session, paints every frame, and
// returns the final widget values once a handler calls Context.Exit, the user
// presses Ctrl+C, or the engine ends the session. Terminal state is restored
// even when the loop fails.
//
// Painting uses the main screen: the cursor is hidden while the session runs,
// full frames clear and repaint, patch frames rewrite only changed rows, and
// on exit the cursor is left on the line below the content. Terminal resizes
// (SIGWINCH on Unix, size polling on Windows) are debounced and sent as
// `resize` commands. SIGTERM, SIGHUP, SIGINT, and SIGQUIT restore the
// terminal, stop the engine, and re-raise the signal with its default
// disposition, so the process exits with the conventional status.
//
// The goroutine reading stdin may remain blocked in a read after Run returns;
// a program that keeps using stdin afterwards should expect that read to
// consume its first input.
func Run(opts RunOptions, handlers Handlers) (Values, error) {
	if !terminal.IsTerminal() {
		return nil, fmt.Errorf("app.Run needs a real terminal on stdin and stdout; use RunHeadless otherwise")
	}
	if opts.Width < 1 || opts.Height < 1 {
		sized, err := ForTerminal(opts.ViewPath)
		if err != nil {
			return nil, err
		}
		if opts.Width < 1 {
			opts.Width = sized.Width
		}
		if opts.Height < 1 {
			opts.Height = sized.Height
		}
	}

	session, buf, supportsScroll, err := start(opts)
	if err != nil {
		return nil, err
	}
	defer session.Close()

	raw, err := terminal.EnterRaw()
	if err != nil {
		return nil, err
	}
	display := &terminalScreen{painter: terminal.NewPainter(os.Stdout, opts.Height), raw: raw}
	defer display.restore()
	stopSignals := restoreOnSignal(func() {
		display.restore()
		_ = session.Close()
	})
	defer stopSignals()

	if _, err := io.WriteString(os.Stdout, terminal.HideCursor); err != nil {
		return nil, err
	}
	if err := terminal.EnableMouseCapture(os.Stdout); err != nil {
		return nil, err
	}
	if err := display.paint(buf, protocol.SessionEvent{}); err != nil {
		return nil, err
	}

	resizes, stopResizes := watchResize()
	defer stopResizes()
	source := newTerminalSource(terminal.NewReader(os.Stdin), supportsScroll, resizes, opts.Width, opts.Height, display.setHeight)
	defer source.stop()
	return drive(session, buf, source, handlers, func(ev protocol.SessionEvent) error {
		return display.paint(buf, ev)
	})
}

// RunHeadless runs the same loop without raw mode or painting, driven by an
// injected command source. Intended for tests and for hosts that own rendering.
//
// The engine is laid out at width×height; a non-positive argument falls back
// to opts.Width/opts.Height, then to 60×24.
func RunHeadless(opts RunOptions, handlers Handlers, source CommandSource, width, height int) (Values, error) {
	session, buf, _, err := start(headlessOptions(opts, width, height))
	if err != nil {
		return nil, err
	}
	defer session.Close()

	return drive(session, buf, source, handlers, nil)
}

func headlessOptions(opts RunOptions, width, height int) RunOptions {
	if width < 1 {
		width = opts.Width
	}
	if width < 1 {
		width = 60
	}
	if height < 1 {
		height = opts.Height
	}
	if height < 1 {
		height = 24
	}
	opts.Width = width
	opts.Height = height
	return opts
}

// terminalScreen serializes painting with the restore that a signal handler
// may run from another goroutine; nothing is painted after restore.
type terminalScreen struct {
	mu       sync.Mutex
	painter  *terminal.Painter
	raw      *terminal.RawTerminal
	restored bool
}

// paint draws the buffer after ev was applied: a patch frame repaints only its
// rows; a full frame (or the zero event for the first paint) repaints all.
func (s *terminalScreen) paint(buf *screen.Buffer, ev protocol.SessionEvent) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.restored {
		return nil
	}
	if ev.Patches == nil {
		return s.painter.Full(buf.Rows())
	}
	changed := make([]int, len(ev.Patches))
	for i, patch := range ev.Patches {
		changed[i] = patch.Row
	}
	return s.painter.Patch(buf.Rows(), changed)
}

func (s *terminalScreen) setHeight(height int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.painter.SetHeight(height)
}

// restore leaves the cursor below the content, then shows it, disables mouse
// reporting, and restores the terminal mode. Idempotent.
func (s *terminalScreen) restore() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.restored {
		return
	}
	s.restored = true
	_ = s.painter.Finish()
	_ = s.raw.Close()
}

func start(opts RunOptions) (*engine.Session, *screen.Buffer, bool, error) {
	session, err := engine.Spawn(engine.SpawnOptions{
		ResolveOptions: opts.ResolveOptions,
		ViewPath:       opts.ViewPath,
		Width:          opts.Width,
		Height:         opts.Height,
		Frames:         opts.Frames,
		Mode:           opts.Mode,
		NoColor:        opts.NoColor,
	})
	if err != nil {
		return nil, nil, false, err
	}

	first, err := session.InitialFrame()
	if err != nil {
		session.Close()
		return nil, nil, false, err
	}
	supportsScroll := false
	for _, cap := range first.Capabilities {
		if cap == string(protocol.CapScroll) {
			supportsScroll = true
			break
		}
	}

	buf := screen.NewBuffer(screen.PreferredANSI)
	if err := buf.Apply(first); err != nil {
		session.Close()
		return nil, nil, false, err
	}
	return session, buf, supportsScroll, nil
}

func drive(
	session *engine.Session,
	buf *screen.Buffer,
	source CommandSource,
	handlers Handlers,
	onFrame func(protocol.SessionEvent) error,
) (Values, error) {
	initial := make(Values)
	values := &initial
	var queued []protocol.Command
	exit := false

commands:
	for {
		var cmd protocol.Command
		switch {
		case len(queued) > 0:
			cmd = queued[0]
			queued = queued[1:]
		case exit:
			cmd = protocol.Exit()
		default:
			next, err := source.NextCommand()
			if err != nil {
				return cloneValues(*values), err
			}
			if next == nil {
				continue
			}
			cmd = *next
		}

		closing := cmd.Type == "exit"
		if err := session.Send(cmd); err != nil {
			return cloneValues(*values), err
		}
		if closing {
			drainAfterExit(session)
			return cloneValues(*values), nil
		}

		for {
			ev, err := session.Next()
			if err != nil {
				return cloneValues(*values), err
			}
			switch ev.Type {
			case "frame":
				if err := buf.Apply(ev); err != nil {
					return cloneValues(*values), err
				}
				if onFrame != nil {
					if err := onFrame(ev); err != nil {
						return cloneValues(*values), err
					}
				}
				continue commands
			case "change":
				(*values)[ev.ID] = ev.Value
				dispatchChange(handlers, ev.ID, ev.Value, values, &queued, &exit)
			case "toggle":
				(*values)[ev.ID] = strconv.FormatBool(ev.Checked)
				dispatchToggle(handlers, ev.ID, ev.Checked, values, &queued, &exit)
			case "click":
				*values = cloneValues(ev.Values)
				dispatchClick(handlers, ev.ID, cloneValues(ev.Values), values, &queued, &exit)
			case "submit":
				*values = cloneValues(ev.Values)
				dispatchSubmit(handlers, ev.Form, cloneValues(ev.Values), values, &queued, &exit)
			case "error":
				dispatchError(handlers, ev.Message, values, &queued, &exit)
				// Malformed input completes with an error alone. A semantic
				// rejection carries frame=true and its unchanged frame is the
				// command's completion; consume it before sending another command.
				if !ev.Frame {
					continue commands
				}
			case "exit":
				return cloneValues(*values), nil
			default:
				// Forward compatibility: a newer engine may emit an event type
				// this host does not know. Surface it through the same channel
				// as engine errors (stderr without a handler), then keep
				// reading: an unrecognized event never completes a command.
				// Only the command's frame (or an error with frame=false) does,
				// and stopping early would read every later frame one command
				// late. The per-event read deadline bounds the wait. This
				// mirrors the Node host's message.
				message := fmt.Sprintf("unrecognized session event '%s'", ev.Type)
				if handlers.OnError != nil {
					dispatchError(handlers, message, values, &queued, &exit)
				} else {
					fmt.Fprintln(os.Stderr, message)
				}
			}
		}
	}
}

func drainAfterExit(session *engine.Session) {
	for {
		ev, err := session.Next()
		if err != nil || ev.Type == "exit" {
			return
		}
	}
}

func docFormat(format []protocol.DocFormat) protocol.DocFormat {
	if len(format) == 0 {
		return ""
	}
	return format[0]
}

func cloneValues(src map[string]string) Values {
	if src == nil {
		return make(Values)
	}
	out := make(Values, len(src))
	for key, value := range src {
		out[key] = value
	}
	return out
}

func newContext(values *Values, queued *[]protocol.Command, exit *bool) *Context {
	return &Context{values: values, queued: queued, exit: exit}
}

func dispatchChange(h Handlers, id, value string, values *Values, queued *[]protocol.Command, exit *bool) {
	if h.OnChange != nil {
		h.OnChange(id, value, newContext(values, queued, exit))
	}
}

func dispatchToggle(h Handlers, id string, checked bool, values *Values, queued *[]protocol.Command, exit *bool) {
	if h.OnToggle != nil {
		h.OnToggle(id, checked, newContext(values, queued, exit))
	}
}

func dispatchClick(h Handlers, id string, snapshot Values, values *Values, queued *[]protocol.Command, exit *bool) {
	if h.OnClick != nil {
		h.OnClick(id, snapshot, newContext(values, queued, exit))
	}
}

func dispatchSubmit(h Handlers, form string, snapshot Values, values *Values, queued *[]protocol.Command, exit *bool) {
	if h.OnSubmit != nil {
		h.OnSubmit(form, snapshot, newContext(values, queued, exit))
	}
}

func dispatchError(h Handlers, message string, values *Values, queued *[]protocol.Command, exit *bool) {
	if h.OnError != nil {
		h.OnError(message, newContext(values, queued, exit))
	}
}

// resizeDebounce is how long the terminal size must stay unchanged before a
// resize is sent, so a drag-resize storm becomes one command for the final size.
const resizeDebounce = 50 * time.Millisecond

type inputResult struct {
	cmd *protocol.Command
	err error
}

// terminalSource merges decoded keyboard/mouse input with terminal resize
// notifications. Resizes are debounced; input that arrives meanwhile is
// stashed and delivered after the resize, and unchanged sizes are skipped.
type terminalSource struct {
	inputs         chan inputResult
	resizes        <-chan struct{}
	done           chan struct{}
	stopOnce       sync.Once
	queue          []protocol.Command
	err            error
	supportsScroll bool
	width, height  int
	size           func() (int, int, error)
	onResize       func(height int)
}

func newTerminalSource(
	reader *terminal.Reader,
	supportsScroll bool,
	resizes <-chan struct{},
	width, height int,
	onResize func(height int),
) *terminalSource {
	s := &terminalSource{
		inputs:         make(chan inputResult),
		resizes:        resizes,
		done:           make(chan struct{}),
		supportsScroll: supportsScroll,
		width:          width,
		height:         height,
		size:           terminal.Size,
		onResize:       onResize,
	}
	if reader != nil {
		go s.pump(reader)
	}
	return s
}

func (s *terminalSource) pump(reader *terminal.Reader) {
	for {
		cmd, err := reader.ReadCommand()
		select {
		case s.inputs <- inputResult{cmd: cmd, err: err}:
		case <-s.done:
			return
		}
		if err != nil {
			return
		}
	}
}

func (s *terminalSource) stop() {
	s.stopOnce.Do(func() { close(s.done) })
}

// accept maps or records one decoded input. Errors end the input stream.
func (s *terminalSource) accept(result inputResult) {
	if result.err != nil {
		s.err = result.err
		s.inputs = nil // the pump has returned; never select on it again
		return
	}
	if result.cmd == nil {
		return
	}
	cmd := *result.cmd
	if cmd.Type == "scroll" {
		cmd = terminal.MapScroll(cmd.ScrollRows, s.supportsScroll)
	}
	s.queue = append(s.queue, cmd)
}

// NextCommand implements CommandSource.
func (s *terminalSource) NextCommand() (*protocol.Command, error) {
	for {
		if len(s.queue) > 0 {
			cmd := s.queue[0]
			s.queue = s.queue[1:]
			return &cmd, nil
		}
		if s.err != nil {
			return nil, s.err
		}
		select {
		case result := <-s.inputs:
			s.accept(result)
		case <-s.resizes:
			if cmd := s.settleResize(); cmd != nil {
				return cmd, nil
			}
		}
	}
}

// settleResize waits until no resize notification has arrived for
// resizeDebounce, then returns a resize for the final size, or nil when the
// size is unchanged or unreadable.
func (s *terminalSource) settleResize() *protocol.Command {
	quiet := time.NewTimer(resizeDebounce)
	defer quiet.Stop()
wait:
	for {
		select {
		case <-s.resizes:
			if !quiet.Stop() {
				<-quiet.C
			}
			quiet.Reset(resizeDebounce)
		case result := <-s.inputs:
			s.accept(result)
		case <-quiet.C:
			break wait
		}
	}
	width, height, err := s.size()
	if err != nil || (width == s.width && height == s.height) {
		return nil
	}
	s.width, s.height = width, height
	if s.onResize != nil {
		s.onResize(height)
	}
	cmd := protocol.Resize(width, height)
	return &cmd
}

// ScriptedCommands feeds a fixed command sequence for tests.
type ScriptedCommands struct {
	queue []protocol.Command
}

// NewScriptedCommands returns a source that emits cmds in order.
func NewScriptedCommands(cmds ...protocol.Command) *ScriptedCommands {
	return &ScriptedCommands{queue: append([]protocol.Command(nil), cmds...)}
}

// TypingCommands returns char commands for each rune in s.
func TypingCommands(s string) *ScriptedCommands {
	queue := make([]protocol.Command, 0, len(s))
	for _, ch := range s {
		queue = append(queue, protocol.Char(string(ch)))
	}
	return &ScriptedCommands{queue: queue}
}

// NextCommand implements CommandSource.
func (s *ScriptedCommands) NextCommand() (*protocol.Command, error) {
	if len(s.queue) == 0 {
		return nil, io.EOF
	}
	cmd := s.queue[0]
	s.queue = s.queue[1:]
	return &cmd, nil
}
