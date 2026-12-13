//! Handler-driven application loop.
//!
//! [`Session`] and [`ScreenBuffer`] let an application own its event loop, which
//! is the right level of control when an app needs to do something unusual.
//! Most apps do not: they want to say what happens when a button is clicked.
//!
//! [`run`] owns the loop, the terminal, and frame painting, and calls [`App`]
//! methods for semantic events. The `on_change`/`on_toggle`/`on_click`/`on_error`
//! contract and the [`Context`] actions mirror what the Node host exposes
//! through `runInteractiveApp`, so the same view behaves the same way whichever
//! language drives it.

use std::collections::{HashMap, VecDeque};
use std::io::IsTerminal;

use crate::paint::Painter;
use crate::protocol::{Command, DocFormat, Event, CAPABILITY_SCROLL};
use crate::screen::{PreferredFrame, ScreenBuffer};
use crate::session::{Session, SessionError, SessionOptions};
use crate::terminal::{
    paint_terminal_frame, CrosstermEvents, TermGuard, TerminalEvents, TerminalInput,
};

/// Widget values keyed by id. Checkbox values are `"true"` or `"false"`.
pub type Values = HashMap<String, String>;

/// Lets a handler act on the running session without reaching into internals.
///
/// Requests are queued and sent once the handler returns, so a handler can never
/// interleave commands with the event stream it is being dispatched from.
pub struct Context<'a> {
    values: &'a Values,
    queued: &'a mut VecDeque<Command>,
    exit: &'a mut bool,
}

impl Context<'_> {
    /// Ends the loop; [`run`] returns the final widget values.
    pub fn exit(&mut self) {
        *self.exit = true;
    }

    /// Swaps in a new document — for example the next screen of a multi-step app.
    pub fn render(&mut self, markup: impl Into<String>, format: Option<DocFormat>) {
        self.queued.push_back(Command::Render {
            markup: markup.into(),
            format,
        });
    }

    /// Replaces one addressable container with normalized fragment blocks.
    pub fn replace(
        &mut self,
        target: impl Into<String>,
        markup: impl Into<String>,
        format: Option<DocFormat>,
    ) {
        self.queued.push_back(Command::Replace {
            target: target.into(),
            markup: markup.into(),
            format,
        });
    }

    /// Appends normalized fragment blocks to an addressable container.
    pub fn append(
        &mut self,
        target: impl Into<String>,
        markup: impl Into<String>,
        format: Option<DocFormat>,
    ) {
        self.queued.push_back(Command::Append {
            target: target.into(),
            markup: markup.into(),
            format,
        });
    }

    /// Removes one addressable container and its subtree.
    pub fn remove(&mut self, target: impl Into<String>) {
        self.queued.push_back(Command::Remove {
            target: target.into(),
        });
    }

    /// Values seen so far, keyed by widget id.
    ///
    /// This accumulates from `change` and `toggle` events rather than reading
    /// engine state, so a widget the user has not touched is absent. The map
    /// passed to [`App::on_click`] is the engine's authoritative snapshot.
    pub fn values(&self) -> &Values {
        self.values
    }
}

/// Reacts to semantic session events. Every method is optional.
pub trait App {
    /// An input or textarea value changed.
    fn on_change(&mut self, _id: &str, _value: &str, _ctx: &mut Context<'_>) {}

    /// A checkbox toggled.
    fn on_toggle(&mut self, _id: &str, _checked: bool, _ctx: &mut Context<'_>) {}

    /// A button was activated. `values` is the engine's authoritative snapshot.
    fn on_click(&mut self, _id: &str, _values: &Values, _ctx: &mut Context<'_>) {}

    /// A `::button{submit}` inside a `:::form` activated with every field valid.
    /// Inside a form this fires *instead of* [`App::on_click`]; `values` has the
    /// same scope as a click snapshot.
    fn on_submit(&mut self, _form: &str, _values: &Values, _ctx: &mut Context<'_>) {}

    /// The engine reported a recoverable protocol error.
    fn on_error(&mut self, _message: &str, _ctx: &mut Context<'_>) {}
}

/// Run `app` against this process's terminal.
///
/// Spawns the engine, holds raw mode for the session, paints every frame, and
/// returns the final widget values once a handler calls [`Context::exit`], the
/// user presses Ctrl+C, or the engine ends the session. Terminal state is
/// restored even when the loop fails.
pub fn run<A: App>(options: SessionOptions, app: &mut A) -> Result<Values, SessionError> {
    // Painting escape sequences into a pipe is never what the caller wanted, and
    // failing here beats a confusing raw-mode error further in.
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Err(SessionError::Io(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "teml_host::run needs a real terminal on stdin and stdout; use run_headless otherwise",
        )));
    }
    let size = crossterm::terminal::size()?;
    let (mut session, mut screen, supports_scroll) = start(options)?;
    let guard = TermGuard::new()?;
    let mut painter = Painter::new(Some(usize::from(size.1)));
    paint_terminal_frame(&mut painter, &screen, None)?;
    let mut input = TerminalInput::new(size, CrosstermEvents, supports_scroll);
    let outcome = drive(
        &mut session,
        &mut screen,
        &mut input,
        app,
        Some(&mut painter),
    );
    drop(guard);
    outcome
}

/// The same loop without raw mode or painting, driven by an injected event
/// source. Intended for tests and for hosts that own their own rendering.
pub fn run_headless<A: App, E: TerminalEvents>(
    options: SessionOptions,
    app: &mut A,
    events: E,
    size: (u16, u16),
) -> Result<Values, SessionError> {
    let (mut session, mut screen, supports_scroll) = start(options)?;
    let mut input = TerminalInput::new(size, events, supports_scroll);
    drive(&mut session, &mut screen, &mut input, app, None)
}

fn start(options: SessionOptions) -> Result<(Session, ScreenBuffer, bool), SessionError> {
    let mut session = Session::spawn(options)?;
    let mut screen = ScreenBuffer::new(PreferredFrame::Ansi);
    screen.apply(&session.initial_frame()?)?;
    let supports_scroll = screen.has_capability(CAPABILITY_SCROLL);
    Ok((session, screen, supports_scroll))
}

fn drive<A: App, E: TerminalEvents>(
    session: &mut Session,
    screen: &mut ScreenBuffer,
    input: &mut TerminalInput<E>,
    app: &mut A,
    mut painter: Option<&mut Painter>,
) -> Result<Values, SessionError> {
    let mut values = Values::new();
    let mut queued: VecDeque<Command> = VecDeque::new();
    let mut exit = false;

    loop {
        // Handler requests go first, so a rerender lands before the next
        // keystroke is read.
        let command = match queued.pop_front() {
            Some(command) => command,
            None if exit => Command::Exit,
            None => match input.next_command()? {
                Some(command) => command,
                // Not every terminal event maps to a protocol command.
                None => continue,
            },
        };

        let closing = matches!(command, Command::Exit);
        if let (Command::Resize { height, .. }, Some(painter)) = (&command, painter.as_deref_mut())
        {
            // The engine answers with a full frame; repaint from a cleared
            // screen and clip to the new height.
            painter.resize(height.and_then(|rows| usize::try_from(rows).ok()));
        }
        session.send(&command)?;
        if closing {
            drain_after_exit(session);
            return Ok(values);
        }

        // Every other command ends in exactly one frame. Only that frame, or
        // an `error` with frame=false, completes it.
        loop {
            match session.next_event()? {
                Event::Frame(frame) => {
                    screen.apply(&frame)?;
                    if let Some(painter) = painter.as_deref_mut() {
                        paint_terminal_frame(painter, screen, Some(&frame))?;
                    }
                    break;
                }
                Event::Change { id, value } => {
                    values.insert(id.clone(), value.clone());
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_change(&id, &value, &mut ctx);
                }
                Event::Toggle { id, checked } => {
                    values.insert(id.clone(), checked.to_string());
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_toggle(&id, checked, &mut ctx);
                }
                Event::Click {
                    id,
                    values: snapshot,
                } => {
                    values = snapshot;
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_click(&id, &values, &mut ctx);
                }
                Event::Submit(submit) => {
                    values = submit.values;
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_submit(&submit.form, &values, &mut ctx);
                }
                Event::Error { message, frame } => {
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_error(&message, &mut ctx);
                    // Malformed input completes with an error alone. A semantic
                    // rejection carries frame=true and its unchanged frame is
                    // the command's completion; consume it before another command.
                    if !frame {
                        break;
                    }
                }
                // The engine can end the session on its own.
                Event::Exit => return Ok(values),
                Event::Unknown { event_type } => {
                    // Forward compatibility: a newer engine may emit an event
                    // type this host does not know. Surface it through the
                    // same channel as engine errors (the Node host's message)
                    // and keep reading: semantic events never complete a
                    // command, so the command's frame still follows. Stopping
                    // here would read every later frame one command late. The
                    // per-event read deadline bounds the wait.
                    let message = format!("unrecognized session event '{event_type}'");
                    let mut ctx = context(&values, &mut queued, &mut exit);
                    app.on_error(&message, &mut ctx);
                }
            }
        }
    }
}

fn context<'a>(
    values: &'a Values,
    queued: &'a mut VecDeque<Command>,
    exit: &'a mut bool,
) -> Context<'a> {
    Context {
        values,
        queued,
        exit,
    }
}

/// `exit` is answered with no frame, so consume whatever trailing events the
/// engine emits and treat a closed pipe as an ordinary end of session.
fn drain_after_exit(session: &mut Session) {
    loop {
        match session.next_event() {
            Ok(Event::Exit) | Err(_) => return,
            Ok(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{default_package_scripts, ExplicitEngine};
    use crate::protocol::FrameMode;
    use crate::EngineResolveOptions;
    use crossterm::event::{Event as TerminalEvent, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
    use std::io;
    use std::path::PathBuf;
    use std::time::Duration;

    struct ScriptedEvents {
        queued: VecDeque<TerminalEvent>,
    }

    impl ScriptedEvents {
        fn typing(chars: &str) -> Self {
            Self {
                queued: chars
                    .chars()
                    .map(|ch| {
                        TerminalEvent::Key(KeyEvent {
                            code: KeyCode::Char(ch),
                            modifiers: KeyModifiers::NONE,
                            kind: KeyEventKind::Press,
                            state: crossterm::event::KeyEventState::NONE,
                        })
                    })
                    .collect(),
            }
        }
    }

    impl TerminalEvents for ScriptedEvents {
        fn read(&mut self) -> io::Result<TerminalEvent> {
            self.queued
                .pop_front()
                .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "script exhausted"))
        }

        fn poll(&mut self, _timeout: Duration) -> io::Result<bool> {
            Ok(!self.queued.is_empty())
        }

        fn size(&mut self) -> io::Result<(u16, u16)> {
            Ok((60, 20))
        }
    }

    fn manifest_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }

    fn options() -> SessionOptions {
        SessionOptions {
            document: manifest_dir().join("../../examples/rust-host/view.html"),
            width: 60,
            height: None,
            frames: None,
            mode: None,
            no_color: true,
            engine: EngineResolveOptions {
                package_scripts: default_package_scripts(&manifest_dir()),
                ..Default::default()
            },
        }
    }

    /// Point the session at the scripted fake engine. The document name is the
    /// scenario selector; the fake ignores the path's existence.
    fn fake_engine_options(scenario: &str) -> SessionOptions {
        SessionOptions {
            document: scenario.into(),
            width: 60,
            height: None,
            frames: None,
            mode: None,
            no_color: true,
            engine: EngineResolveOptions {
                explicit: Some(ExplicitEngine {
                    program: "node".into(),
                    args: vec![manifest_dir()
                        .join("../../fixtures/engine/fake-engine.mjs")
                        .display()
                        .to_string()],
                }),
                ..Default::default()
            },
        }
    }

    #[derive(Default)]
    struct Recorder {
        changes: Vec<(String, String)>,
        errors: Vec<String>,
    }

    impl App for Recorder {
        fn on_change(&mut self, id: &str, value: &str, ctx: &mut Context<'_>) {
            self.changes.push((id.to_string(), value.to_string()));
            if self.changes.len() == 1 {
                // Swapping the document proves queued requests are delivered:
                // the next keystroke has to land in the replacement's input.
                ctx.render(
                    "<h2>Second screen</h2>\n<label for=\"other\">Other</label>\n<input id=\"other\">",
                    Some(DocFormat::Html),
                );
            } else {
                ctx.exit();
            }
        }

        fn on_error(&mut self, message: &str, _ctx: &mut Context<'_>) {
            self.errors.push(message.to_string());
        }
    }

    #[test]
    fn dispatches_changes_delivers_queued_requests_and_exits_with_values() {
        let mut recorder = Recorder::default();
        let values = run_headless(
            options(),
            &mut recorder,
            ScriptedEvents::typing("XY"),
            (60, 20),
        )
        .expect("driver runs against a built engine or TEML_CLI");

        assert!(recorder.errors.is_empty(), "errors: {:?}", recorder.errors);
        assert_eq!(recorder.changes.len(), 2);
        // The first keystroke edits the original view's focused input.
        assert_eq!(recorder.changes[0].0, "service");
        // The second lands in the document the handler rendered.
        assert_eq!(recorder.changes[1], ("other".to_string(), "Y".to_string()));
        assert_eq!(values.get("other").map(String::as_str), Some("Y"));
    }

    #[test]
    fn rejected_mutation_preserves_subsequent_callbacks_and_values() {
        #[derive(Default)]
        struct RejectionRecorder {
            changes: Vec<String>,
            errors: Vec<String>,
        }

        impl App for RejectionRecorder {
            fn on_change(&mut self, _id: &str, value: &str, ctx: &mut Context<'_>) {
                self.changes.push(value.to_string());
                if self.changes.len() == 1 {
                    ctx.remove("missing");
                } else {
                    ctx.exit();
                }
            }

            fn on_error(&mut self, message: &str, _ctx: &mut Context<'_>) {
                self.errors.push(message.to_string());
            }
        }

        for mode in [FrameMode::Full, FrameMode::Patches] {
            let mut recorder = RejectionRecorder::default();
            let values = run_headless(
                SessionOptions {
                    mode: Some(mode),
                    ..options()
                },
                &mut recorder,
                ScriptedEvents::typing("AB"),
                (60, 20),
            )
            .expect("driver runs against a built engine or TEML_CLI");

            assert_eq!(recorder.changes, ["A", "AB"]);
            assert_eq!(recorder.errors, ["unknown mutation target 'missing'"]);
            assert_eq!(values.get("service").map(String::as_str), Some("AB"));
        }
    }

    #[test]
    fn ctrl_c_ends_the_session_without_a_handler() {
        struct Passive;
        impl App for Passive {}

        let ctrl_c = TerminalEvent::Key(KeyEvent {
            code: KeyCode::Char('c'),
            modifiers: KeyModifiers::CONTROL,
            kind: KeyEventKind::Press,
            state: crossterm::event::KeyEventState::NONE,
        });
        let events = ScriptedEvents {
            queued: VecDeque::from(vec![ctrl_c]),
        };

        let values = run_headless(options(), &mut Passive, events, (60, 20))
            .expect("Ctrl+C is a clean end of session");
        assert!(values.is_empty());
    }

    // A rejected command answers with `error` and no frame, so the driver must
    // treat the error as that command's completion; waiting for a frame blocks.
    #[test]
    fn an_engine_error_completes_the_command_instead_of_blocking() {
        #[derive(Default)]
        struct ErrorRecorder {
            errors: Vec<String>,
        }

        impl App for ErrorRecorder {
            fn on_change(&mut self, _id: &str, _value: &str, ctx: &mut Context<'_>) {
                // Beyond the engine's render budget: rejected while decoding,
                // which answers with `error` and no frame.
                ctx.render("x".repeat(4 * 1024 * 1024 + 1), None);
            }

            fn on_error(&mut self, message: &str, ctx: &mut Context<'_>) {
                self.errors.push(message.to_string());
                ctx.exit();
            }
        }

        let mut recorder = ErrorRecorder::default();
        let values = run_headless(
            options(),
            &mut recorder,
            ScriptedEvents::typing("X"),
            (60, 20),
        )
        .expect("driver runs against a built engine or TEML_CLI");

        assert!(
            !recorder.errors.is_empty(),
            "expected the engine to reject the oversized render"
        );
        // The session survived the rejection and kept the value typed before it.
        assert_eq!(values.get("service").map(String::as_str), Some("X"));
    }

    // An engine newer than this host may answer a command with an event type
    // the host does not know, followed by the command's frame. The loop must
    // surface the event and keep reading through that frame; treating the
    // unknown event as completion reads every later frame one command late.
    #[test]
    fn an_unknown_event_is_surfaced_and_the_command_still_waits_for_its_frame() {
        let mut recorder = Recorder::default();
        let (session, screen, _) = start(fake_engine_options("unknown-event")).expect("start");
        let mut session = session;
        let mut screen = screen;
        let mut input = TerminalInput::new((60, 20), ScriptedEvents::typing("xy"), false);
        let error = drive(&mut session, &mut screen, &mut input, &mut recorder, None)
            .expect_err("the scripted input runs out after two keystrokes");
        assert!(
            matches!(&error, SessionError::Io(io) if io.kind() == io::ErrorKind::UnexpectedEof),
            "{error}"
        );

        assert_eq!(
            recorder.errors,
            vec!["unrecognized session event 'future-thing'".to_owned(); 2],
            "each unknown event must be surfaced once, not discarded"
        );
        // Both commands consumed their own frame: no frame is left behind for
        // the next command to misread.
        assert_eq!(screen.text(), "handled char #2");
        assert_eq!(screen.last_seq(), 3);
    }

    #[test]
    fn a_different_protocol_major_is_fatal() {
        struct Passive;
        impl App for Passive {}
        let error = run_headless(
            fake_engine_options("future-major"),
            &mut Passive,
            ScriptedEvents::typing("x"),
            (60, 20),
        )
        .expect_err("protocol major 2 must be rejected");
        assert!(
            matches!(error, SessionError::UnsupportedProtocol(version) if version.major == 2),
            "{error}"
        );
        assert!(error.to_string().contains("unsupported TeML protocol 2."));
    }

    #[test]
    fn a_submit_event_dispatches_on_submit_with_form_and_values() {
        #[derive(Default)]
        struct SubmitRecorder {
            submits: Vec<(String, Values)>,
        }

        impl App for SubmitRecorder {
            fn on_submit(&mut self, form: &str, values: &Values, ctx: &mut Context<'_>) {
                self.submits.push((form.to_owned(), values.clone()));
                ctx.exit();
            }
        }

        let mut recorder = SubmitRecorder::default();
        let values = run_headless(
            fake_engine_options("submit"),
            &mut recorder,
            ScriptedEvents::typing("x"),
            (60, 20),
        )
        .expect("fake engine session");

        assert_eq!(recorder.submits.len(), 1, "on_submit must fire once");
        let (form, submitted) = &recorder.submits[0];
        assert_eq!(form, "deploy");
        assert_eq!(submitted.get("env").map(String::as_str), Some("prod"));
        // The final values are the submit snapshot.
        assert_eq!(values.get("env").map(String::as_str), Some("prod"));
    }
}
