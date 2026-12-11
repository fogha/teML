//! Optional crossterm terminal lifecycle and input translation helpers.

use crate::paint::{Painter, HIDE_CURSOR, SHOW_CURSOR};
use crate::protocol::{resize_command, Command, Frame, KeyModifiers, KeyName};
use crate::screen::ScreenBuffer;
use crossterm::event::{
    self, EnableMouseCapture, Event, KeyCode, KeyEventKind, KeyModifiers as CrosstermModifiers,
    MouseButton, MouseEventKind,
};
use crossterm::terminal;
use crossterm::ExecutableCommand;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Once;
use std::time::Duration;

const RESIZE_DEBOUNCE: Duration = Duration::from_millis(50);
const WHEEL_DEBOUNCE: Duration = Duration::from_millis(16);

/// Everything crossterm's `EnableMouseCapture` turns on, turned off again.
const MOUSE_OFF: &str = "\x1b[?1006l\x1b[?1015l\x1b[?1003l\x1b[?1002l\x1b[?1000l";

/// Whether a [`TermGuard`] currently owns the terminal. Restoration swaps it
/// to `false`, so whichever path runs first (drop, panic hook, or signal
/// handler) restores exactly once.
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// Rows painted from the top of the screen, so restoration can leave the
/// cursor below the content. Read from the signal handler, hence an atomic.
static PAINTED_ROWS: AtomicUsize = AtomicUsize::new(0);
static PANIC_HOOK: Once = Once::new();

/// Owns the terminal for an interactive session and restores it on every exit
/// path.
///
/// While alive: raw mode, mouse capture, and a hidden cursor, on the main
/// screen (no alternate screen, matching the Node host). Restoration disables
/// mouse capture, moves the cursor to the line below the painted content,
/// shows the cursor, and leaves raw mode. It runs:
///
/// - on drop (normal return, `?` errors, and unwinding panics);
/// - from a panic hook installed on first use, which runs *before* unwinding
///   or aborting. With `panic = "abort"` no destructor runs, so `Drop` alone
///   would leave the shell in raw mode; the hook still restores it;
/// - on Unix, from a handler for SIGTERM, SIGHUP, SIGINT, and SIGQUIT, which
///   restores with async-signal-safe calls, reinstates the previous
///   disposition, and re-raises the signal so the process ends with the
///   conventional status (for example 143 for SIGTERM).
///
/// SIGKILL cannot be handled; nothing can restore a terminal after it.
pub struct TermGuard {
    _private: (),
}

impl TermGuard {
    /// Put stdin/stdout into the interactive host mode expected by TeML apps.
    pub fn new() -> io::Result<Self> {
        install_panic_hook();
        #[cfg(unix)]
        signals::install();
        PAINTED_ROWS.store(0, Ordering::Release);
        ACTIVE.store(true, Ordering::Release);
        let entered = terminal::enable_raw_mode().and_then(|()| {
            let mut out = io::stdout();
            out.execute(EnableMouseCapture)?;
            out.write_all(HIDE_CURSOR.as_bytes())?;
            out.flush()
        });
        match entered {
            Ok(()) => Ok(Self { _private: () }),
            Err(error) => {
                restore_terminal();
                Err(error)
            }
        }
    }
}

impl Drop for TermGuard {
    fn drop(&mut self) {
        restore_terminal();
    }
}

fn install_panic_hook() {
    PANIC_HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            // Restore first so the panic message lands on a sane terminal.
            restore_terminal();
            previous(info);
        }));
    });
}

/// Restore the terminal if a [`TermGuard`] owns it. Idempotent.
fn restore_terminal() {
    if ACTIVE.swap(false, Ordering::AcqRel) {
        write_restore_sequence();
        let _ = terminal::disable_raw_mode();
    }
    #[cfg(unix)]
    signals::uninstall();
}

/// Restoration bytes, assembled without allocation so the signal handler can
/// use them too: cursor below the content, cursor visible, mouse off.
fn restore_sequence(painted_rows: usize, buffer: &mut [u8; 128]) -> usize {
    let mut len = 0;
    let mut push = |bytes: &[u8], len: &mut usize| {
        buffer[*len..*len + bytes.len()].copy_from_slice(bytes);
        *len += bytes.len();
    };
    if painted_rows > 0 {
        let mut digits = [0u8; 20];
        let mut start = digits.len();
        let mut value = painted_rows;
        while value > 0 {
            start -= 1;
            digits[start] = b'0' + (value % 10) as u8;
            value /= 10;
        }
        push(b"\x1b[", &mut len);
        push(&digits[start..], &mut len);
        push(b";1H\r\n", &mut len);
    }
    push(SHOW_CURSOR.as_bytes(), &mut len);
    push(MOUSE_OFF.as_bytes(), &mut len);
    len
}

fn write_restore_sequence() {
    let mut buffer = [0u8; 128];
    let len = restore_sequence(PAINTED_ROWS.load(Ordering::Acquire), &mut buffer);
    #[cfg(unix)]
    signals::write_all(&buffer[..len]);
    #[cfg(not(unix))]
    {
        let mut out = io::stdout();
        let _ = out.write_all(&buffer[..len]);
        let _ = out.flush();
    }
}

#[cfg(unix)]
mod signals {
    //! Async-signal-safe restoration. Only `write`, `tcsetattr`, `sigaction`,
    //! and `raise` run inside the handler, all on state captured beforehand.
    use super::{restore_sequence, ACTIVE, PAINTED_ROWS};
    use std::cell::UnsafeCell;
    use std::mem::MaybeUninit;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SIGNALS: [libc::c_int; 4] = [libc::SIGTERM, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT];

    struct Saved {
        termios: UnsafeCell<MaybeUninit<libc::termios>>,
        previous: UnsafeCell<[MaybeUninit<libc::sigaction>; 4]>,
    }

    // SAFETY: written only by `install` while `INSTALLED` is false (no handler
    // of ours is registered yet), and read by the handler and `uninstall`
    // only after `INSTALLED` was published with release ordering.
    unsafe impl Sync for Saved {}

    static SAVED: Saved = Saved {
        termios: UnsafeCell::new(MaybeUninit::uninit()),
        previous: UnsafeCell::new([MaybeUninit::uninit(); 4]),
    };
    static HAS_TERMIOS: AtomicBool = AtomicBool::new(false);
    static INSTALLED: AtomicBool = AtomicBool::new(false);

    /// Capture the cooked terminal attributes (before raw mode) and install
    /// the restoring handler, remembering each previous disposition.
    pub(super) fn install() {
        if INSTALLED.load(Ordering::Acquire) {
            return;
        }
        // SAFETY: plain libc calls on owned, properly sized out-parameters;
        // no handler of ours is registered while SAVED is being written.
        unsafe {
            let termios = (*SAVED.termios.get()).as_mut_ptr();
            HAS_TERMIOS.store(
                libc::tcgetattr(libc::STDIN_FILENO, termios) == 0,
                Ordering::Release,
            );
            let previous = &mut *SAVED.previous.get();
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = handler as extern "C" fn(libc::c_int) as libc::sighandler_t;
            libc::sigemptyset(&mut action.sa_mask);
            action.sa_flags = 0;
            for (index, signal) in SIGNALS.iter().enumerate() {
                libc::sigaction(*signal, &action, previous[index].as_mut_ptr());
            }
        }
        INSTALLED.store(true, Ordering::Release);
    }

    /// Reinstate the dispositions that were in place before [`install`].
    pub(super) fn uninstall() {
        if !INSTALLED.swap(false, Ordering::AcqRel) {
            return;
        }
        // SAFETY: `previous` was fully written by `install` before INSTALLED.
        unsafe {
            let previous = &*SAVED.previous.get();
            for (index, signal) in SIGNALS.iter().enumerate() {
                libc::sigaction(*signal, previous[index].as_ptr(), std::ptr::null_mut());
            }
        }
    }

    /// Best-effort `write(2)` of every byte to stdout.
    pub(super) fn write_all(mut bytes: &[u8]) {
        while !bytes.is_empty() {
            // SAFETY: the pointer/length pair comes from a live slice.
            let written =
                unsafe { libc::write(libc::STDOUT_FILENO, bytes.as_ptr().cast(), bytes.len()) };
            if written <= 0 {
                return;
            }
            bytes = &bytes[written as usize..];
        }
    }

    extern "C" fn handler(signal: libc::c_int) {
        if ACTIVE.swap(false, Ordering::AcqRel) {
            let mut buffer = [0u8; 128];
            let len = restore_sequence(PAINTED_ROWS.load(Ordering::Acquire), &mut buffer);
            write_all(&buffer[..len]);
            if HAS_TERMIOS.load(Ordering::Acquire) {
                // SAFETY: tcsetattr is async-signal-safe; termios was captured
                // by `install` before HAS_TERMIOS was set.
                unsafe {
                    libc::tcsetattr(
                        libc::STDIN_FILENO,
                        libc::TCSANOW,
                        (*SAVED.termios.get()).as_ptr(),
                    );
                }
            }
        }
        let Some(index) = SIGNALS.iter().position(|candidate| *candidate == signal) else {
            return;
        };
        // SAFETY: sigaction and raise are async-signal-safe. Reinstating the
        // previous disposition and re-raising delivers the signal as if we
        // had never intercepted it (default: terminate with 128+N).
        unsafe {
            if INSTALLED.load(Ordering::Acquire) {
                let previous = &*SAVED.previous.get();
                libc::sigaction(signal, previous[index].as_ptr(), std::ptr::null_mut());
            } else {
                let mut default: libc::sigaction = std::mem::zeroed();
                default.sa_sigaction = libc::SIG_DFL;
                libc::sigaction(signal, &default, std::ptr::null_mut());
            }
            libc::raise(signal);
        }
    }
}

/// Full repaint of a reconstructed screen buffer to stdout.
///
/// Clears the screen and positions each row with cursor addressing; no
/// newline is written, so the bottom row never scrolls. Applications that
/// paint every frame should prefer [`paint_terminal_frame`] with a
/// [`Painter`], which repaints only changed rows for patch frames.
pub fn paint_terminal(screen: &ScreenBuffer) -> io::Result<()> {
    let mut painter = Painter::new(terminal::size().ok().map(|(_, rows)| usize::from(rows)));
    let mut out = io::stdout().lock();
    painter.paint_full(screen, &mut out)?;
    PAINTED_ROWS.store(painter.painted_rows(), Ordering::Release);
    Ok(())
}

/// Paint `screen` to stdout after `frame` was applied, incrementally for patch
/// frames. `None` forces a full repaint (for example the initial frame).
/// Records the painted row count so [`TermGuard`] restoration leaves the
/// cursor below the content.
pub fn paint_terminal_frame(
    painter: &mut Painter,
    screen: &ScreenBuffer,
    frame: Option<&Frame>,
) -> io::Result<()> {
    let mut out = io::stdout().lock();
    match frame {
        Some(frame) => painter.paint_frame(screen, frame, &mut out)?,
        None => painter.paint_full(screen, &mut out)?,
    }
    PAINTED_ROWS.store(painter.painted_rows(), Ordering::Release);
    Ok(())
}

/// Abstraction over a blocking terminal event source (crossterm by default).
pub trait TerminalEvents {
    /// Read one terminal event.
    fn read(&mut self) -> io::Result<Event>;
    /// Poll with timeout.
    fn poll(&mut self, timeout: Duration) -> io::Result<bool>;
    /// Current terminal size in columns and rows.
    fn size(&mut self) -> io::Result<(u16, u16)>;
}

/// Default crossterm-backed event source.
pub struct CrosstermEvents;

impl TerminalEvents for CrosstermEvents {
    fn read(&mut self) -> io::Result<Event> {
        event::read()
    }

    fn poll(&mut self, timeout: Duration) -> io::Result<bool> {
        event::poll(timeout)
    }

    fn size(&mut self) -> io::Result<(u16, u16)> {
        terminal::size()
    }
}

/// Coalesced resize/scroll translation from terminal events to protocol commands.
pub struct TerminalInput<E> {
    events: E,
    pending: Option<Event>,
    last_size: (u16, u16),
    supports_scroll: bool,
}

impl<E: TerminalEvents> TerminalInput<E> {
    /// Create an input translator seeded with the current terminal size.
    pub fn new(initial_size: (u16, u16), events: E, supports_scroll: bool) -> Self {
        Self {
            events,
            pending: None,
            last_size: initial_size,
            supports_scroll,
        }
    }

    /// Read the next protocol command, coalescing resize storms and wheel deltas.
    pub fn next_command(&mut self) -> io::Result<Option<Command>> {
        let event = match self.pending.take() {
            Some(event) => event,
            None => self.events.read()?,
        };
        if matches!(event, Event::Resize(_, _)) {
            return self.coalesced_resize();
        }
        if matches!(
            event,
            Event::Mouse(ref mouse)
                if matches!(mouse.kind, MouseEventKind::ScrollUp | MouseEventKind::ScrollDown)
        ) {
            return self.coalesced_scroll(event);
        }
        Ok(map_terminal_event(event))
    }

    fn coalesced_resize(&mut self) -> io::Result<Option<Command>> {
        while self.events.poll(RESIZE_DEBOUNCE)? {
            match self.events.read()? {
                Event::Resize(_, _) => continue,
                event => {
                    self.pending = Some(event);
                    break;
                }
            }
        }

        let size = self.events.size()?;
        if size == self.last_size {
            return Ok(None);
        }
        self.last_size = size;
        Ok(Some(resize_command(size.0, size.1)))
    }

    fn coalesced_scroll(&mut self, first: Event) -> io::Result<Option<Command>> {
        let mut rows = wheel_rows(&first);
        while self.events.poll(WHEEL_DEBOUNCE)? {
            let event = self.events.read()?;
            let delta = wheel_rows(&event);
            if delta == 0 {
                self.pending = Some(event);
                break;
            }
            rows = (rows + delta).clamp(-10_000, 10_000);
        }
        if rows == 0 {
            return Ok(None);
        }
        if self.supports_scroll {
            Ok(Some(Command::Scroll { rows }))
        } else if rows < 0 {
            Ok(Some(Command::Key {
                key: KeyName::PageUp,
                modifiers: None,
            }))
        } else {
            Ok(Some(Command::Key {
                key: KeyName::PageDown,
                modifiers: None,
            }))
        }
    }
}

fn wheel_rows(event: &Event) -> i64 {
    match event {
        Event::Mouse(mouse) if mouse.kind == MouseEventKind::ScrollUp => -3,
        Event::Mouse(mouse) if mouse.kind == MouseEventKind::ScrollDown => 3,
        _ => 0,
    }
}

fn map_terminal_event(event: Event) -> Option<Command> {
    match event {
        Event::Key(k) if k.kind == KeyEventKind::Press => match (k.code, k.modifiers) {
            (KeyCode::Char('c'), m) if m.contains(CrosstermModifiers::CONTROL) => {
                Some(Command::Exit)
            }
            (KeyCode::Tab, m) if m.contains(CrosstermModifiers::SHIFT) => Some(Command::Key {
                key: KeyName::ShiftTab,
                modifiers: None,
            }),
            (KeyCode::Tab, m) => Some(key_command(KeyName::Tab, m)),
            (KeyCode::BackTab, _) => Some(Command::Key {
                key: KeyName::ShiftTab,
                modifiers: None,
            }),
            (KeyCode::Enter, m) => Some(key_command(KeyName::Enter, m)),
            (KeyCode::Backspace, m) => Some(key_command(KeyName::Backspace, m)),
            (KeyCode::Up, m) => Some(key_command(KeyName::Up, m)),
            (KeyCode::Down, m) => Some(key_command(KeyName::Down, m)),
            (KeyCode::Left, m) => Some(key_command(KeyName::Left, m)),
            (KeyCode::Right, m) => Some(key_command(KeyName::Right, m)),
            (KeyCode::Home, m) => Some(key_command(KeyName::Home, m)),
            (KeyCode::End, m) => Some(key_command(KeyName::End, m)),
            (KeyCode::Delete, m) => Some(key_command(KeyName::Delete, m)),
            (KeyCode::PageUp, m) => Some(key_command(KeyName::PageUp, m)),
            (KeyCode::PageDown, m) => Some(key_command(KeyName::PageDown, m)),
            (KeyCode::F(number @ 1..=12), m) => Some(key_command(f_key(number), m)),
            (KeyCode::Esc, _) => Some(Command::Key {
                key: KeyName::Escape,
                modifiers: None,
            }),
            (KeyCode::Char(c), m)
                if !m.intersects(CrosstermModifiers::CONTROL | CrosstermModifiers::ALT) =>
            {
                Some(Command::Char { ch: c.to_string() })
            }
            _ => None,
        },
        Event::Mouse(m) => match m.kind {
            MouseEventKind::Down(MouseButton::Left) => Some(Command::Pointer {
                row: u64::from(m.row),
                col: u64::from(m.column),
            }),
            _ => None,
        },
        _ => None,
    }
}

fn key_command(key: KeyName, modifiers: CrosstermModifiers) -> Command {
    let encoded = encode_modifiers(modifiers);
    Command::Key {
        key,
        modifiers: encoded,
    }
}

fn encode_modifiers(modifiers: CrosstermModifiers) -> Option<KeyModifiers> {
    let mut out = KeyModifiers::default();
    if modifiers.contains(CrosstermModifiers::CONTROL) {
        out.ctrl = Some(true);
    }
    if modifiers.contains(CrosstermModifiers::ALT) {
        out.alt = Some(true);
    }
    if modifiers.contains(CrosstermModifiers::SHIFT) {
        out.shift = Some(true);
    }
    if out.ctrl.is_none() && out.alt.is_none() && out.shift.is_none() {
        None
    } else {
        Some(out)
    }
}

fn f_key(number: u8) -> KeyName {
    match number {
        1 => KeyName::F1,
        2 => KeyName::F2,
        3 => KeyName::F3,
        4 => KeyName::F4,
        5 => KeyName::F5,
        6 => KeyName::F6,
        7 => KeyName::F7,
        8 => KeyName::F8,
        9 => KeyName::F9,
        10 => KeyName::F10,
        11 => KeyName::F11,
        _ => KeyName::F12,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyEvent, MouseEvent};
    use std::collections::VecDeque;

    fn key(code: KeyCode, modifiers: CrosstermModifiers) -> Event {
        Event::Key(KeyEvent::new(code, modifiers))
    }

    fn wheel(kind: MouseEventKind) -> Event {
        Event::Mouse(MouseEvent {
            kind,
            column: 0,
            row: 0,
            modifiers: CrosstermModifiers::NONE,
        })
    }

    struct FakeEvents {
        queued: VecDeque<Event>,
        size: (u16, u16),
    }

    impl TerminalEvents for FakeEvents {
        fn read(&mut self) -> io::Result<Event> {
            self.queued.pop_front().ok_or_else(|| {
                io::Error::new(io::ErrorKind::UnexpectedEof, "fake event queue is empty")
            })
        }

        fn poll(&mut self, _timeout: Duration) -> io::Result<bool> {
            Ok(!self.queued.is_empty())
        }

        fn size(&mut self) -> io::Result<(u16, u16)> {
            Ok(self.size)
        }
    }

    #[test]
    fn restore_sequence_leaves_the_cursor_below_content_and_shows_it() {
        let mut buffer = [0u8; 128];
        let len = restore_sequence(0, &mut buffer);
        assert_eq!(
            std::str::from_utf8(&buffer[..len]).expect("utf8"),
            format!("{SHOW_CURSOR}{MOUSE_OFF}")
        );
        let len = restore_sequence(1234, &mut buffer);
        assert_eq!(
            std::str::from_utf8(&buffer[..len]).expect("utf8"),
            format!("\x1b[1234;1H\r\n{SHOW_CURSOR}{MOUSE_OFF}")
        );
        let len = restore_sequence(usize::MAX, &mut buffer);
        assert!(len <= buffer.len());
    }

    /// Child half of `sigterm_restores_the_terminal_and_reraises`: pretend a
    /// guard owns the terminal with 7 painted rows, then receive SIGTERM.
    #[cfg(unix)]
    #[test]
    fn signal_child_helper() {
        if std::env::var_os("TEML_HOST_SIGNAL_CHILD").is_none() {
            return;
        }
        signals::install();
        PAINTED_ROWS.store(7, Ordering::Release);
        ACTIVE.store(true, Ordering::Release);
        // SAFETY: raising a signal at ourselves; the handler re-raises it.
        unsafe {
            libc::raise(libc::SIGTERM);
        }
        std::thread::sleep(Duration::from_secs(5));
        panic!("SIGTERM was swallowed instead of terminating the process");
    }

    #[cfg(unix)]
    #[test]
    fn sigterm_restores_the_terminal_and_reraises() {
        use std::os::unix::process::ExitStatusExt;
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "terminal::tests::signal_child_helper",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("TEML_HOST_SIGNAL_CHILD", "1")
            .output()
            .expect("spawn child test");
        assert_eq!(
            output.status.signal(),
            Some(libc::SIGTERM),
            "child must die by the re-raised SIGTERM: {output:?}"
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains(&format!("\x1b[7;1H\r\n{SHOW_CURSOR}{MOUSE_OFF}")),
            "restoration bytes missing: {stdout:?}"
        );
    }

    /// Child half of `panic_hook_restores_before_the_previous_hook`.
    #[test]
    fn panic_child_helper() {
        if std::env::var_os("TEML_HOST_PANIC_CHILD").is_none() {
            return;
        }
        install_panic_hook();
        PAINTED_ROWS.store(3, Ordering::Release);
        ACTIVE.store(true, Ordering::Release);
        panic!("boom");
    }

    #[test]
    fn panic_hook_restores_before_the_previous_hook() {
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "terminal::tests::panic_child_helper",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("TEML_HOST_PANIC_CHILD", "1")
            .output()
            .expect("spawn child test");
        assert!(!output.status.success());
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains(&format!("\x1b[3;1H\r\n{SHOW_CURSOR}{MOUSE_OFF}")),
            "restoration bytes missing: {stdout:?}"
        );
        // The previous hook still reports the panic.
        assert!(String::from_utf8_lossy(&output.stderr).contains("boom"));
        assert!(!ACTIVE.load(Ordering::Acquire));
    }

    #[test]
    fn only_a_left_press_becomes_a_pointer() {
        use crossterm::event::MouseEvent;
        let mouse = |kind| {
            Event::Mouse(MouseEvent {
                kind,
                column: 4,
                row: 2,
                modifiers: CrosstermModifiers::NONE,
            })
        };
        assert_eq!(
            map_terminal_event(mouse(MouseEventKind::Down(MouseButton::Left))),
            Some(Command::Pointer { row: 2, col: 4 })
        );
        for kind in [
            MouseEventKind::Down(MouseButton::Right),
            MouseEventKind::Down(MouseButton::Middle),
            MouseEventKind::Up(MouseButton::Left),
            MouseEventKind::Drag(MouseButton::Left),
            MouseEventKind::Moved,
        ] {
            assert_eq!(map_terminal_event(mouse(kind)), None, "{kind:?}");
        }
    }

    #[test]
    fn resize_storm_coalesces_and_preserves_the_following_key() {
        let events = FakeEvents {
            queued: VecDeque::from([
                Event::Resize(90, 30),
                Event::Resize(100, 40),
                Event::Key(KeyEvent::new(KeyCode::Char('x'), CrosstermModifiers::NONE)),
            ]),
            size: (100, 40),
        };
        let mut input = TerminalInput::new((80, 24), events, true);

        assert_eq!(
            input.next_command().expect("resize"),
            Some(resize_command(100, 40))
        );
        assert_eq!(
            input.next_command().expect("char"),
            Some(Command::Char { ch: "x".into() })
        );
    }

    #[test]
    fn maps_supported_key_modifiers_and_keeps_ctrl_c_as_exit() {
        assert_eq!(
            map_terminal_event(key(
                KeyCode::Enter,
                CrosstermModifiers::CONTROL | CrosstermModifiers::SHIFT,
            )),
            Some(Command::Key {
                key: KeyName::Enter,
                modifiers: Some(KeyModifiers {
                    ctrl: Some(true),
                    alt: None,
                    shift: Some(true),
                }),
            })
        );
        assert_eq!(
            map_terminal_event(key(KeyCode::Char('c'), CrosstermModifiers::CONTROL)),
            Some(Command::Exit)
        );
    }

    #[test]
    fn wheel_input_gates_scroll_on_the_advertised_capability() {
        let advertised: crate::protocol::Frame = serde_json::from_value(serde_json::json!({
            "type": "frame",
            "seq": 1,
            "focusedId": null,
            "plain": "ready\n",
            "ansi": null,
            "protocol": {"major": 1, "minor": 2},
            "capabilities": [crate::protocol::CAPABILITY_SCROLL]
        }))
        .expect("metadata frame");
        let mut advertised_screen =
            crate::screen::ScreenBuffer::new(crate::screen::PreferredFrame::Plain);
        advertised_screen
            .apply(&advertised)
            .expect("apply metadata frame");
        let scrolling = FakeEvents {
            queued: VecDeque::from([wheel(MouseEventKind::ScrollDown)]),
            size: (80, 24),
        };
        let mut supported = TerminalInput::new(
            (80, 24),
            scrolling,
            advertised_screen.has_capability(crate::protocol::CAPABILITY_SCROLL),
        );
        assert_eq!(
            supported.next_command().expect("supported wheel"),
            Some(Command::Scroll { rows: 3 })
        );

        let transcript_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/system/snapshots/interactive-v1.ndjson"
        );
        let transcript = std::fs::read_to_string(transcript_path).expect("shared transcript");
        let legacy_frame = match crate::protocol::Event::from_line(
            transcript.lines().next().expect("initial v1 frame"),
        )
        .expect("decode initial v1 frame")
        {
            crate::protocol::Event::Frame(frame) => frame,
            event => panic!("expected initial frame, got {event:?}"),
        };
        let mut legacy_screen =
            crate::screen::ScreenBuffer::new(crate::screen::PreferredFrame::Plain);
        legacy_screen
            .apply(&legacy_frame)
            .expect("apply initial v1 frame");
        let fallback = FakeEvents {
            queued: VecDeque::from([wheel(MouseEventKind::ScrollUp)]),
            size: (80, 24),
        };
        let mut unsupported = TerminalInput::new(
            (80, 24),
            fallback,
            legacy_screen.has_capability(crate::protocol::CAPABILITY_SCROLL),
        );
        assert_eq!(
            unsupported.next_command().expect("fallback wheel"),
            Some(Command::Key {
                key: KeyName::PageUp,
                modifiers: None,
            })
        );
    }
}
