# teml-host

Build an interactive terminal app in Rust with a TeML or HTML view. The crate
starts the TeML engine, delivers widget events to your handlers, and paints
the resulting frames with crossterm.

## Try the incident-handoff app

From a TeML checkout, with Node 20+, pnpm 10+, and stable Rust, run:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run demo:rust-host
```

In a terminal, the example opens a form with an affected service, severity,
and operator summary. Tab moves between controls. Select Cancel to exit.

## Add the host to a Rust project

For an application next to a checkout named `teML`, add this path dependency
to the application's `Cargo.toml`. Adjust the path for your directory layout.

```toml
[dependencies]
teml-host = { path = "../teML/crates/teml-host" }
```

The default `terminal` feature supplies crossterm input and painting. For a
headless host, add `default-features = false` to the dependency. Set `TEML_CLI`
to the absolute path of the checkout's built `dist/cli/main.js`, or install the
`teml` executable on `PATH`. See [engine discovery](#engine-discovery).

## Quick start

Save this document as `form.teml` in the directory where you run the app:

```teml
::input{id="name" label="Name"}

::button{id="submit" label="Save"}
```

Implement `App` and let the crate own the loop, the terminal, and painting:

```rust
use teml_host::{App, Context, SessionOptions, Values};

#[derive(Default)]
struct Form {
    submitted: Option<Values>,
}

impl App for Form {
    fn on_click(&mut self, id: &str, values: &Values, ctx: &mut Context<'_>) {
        if id == "submit" {
            self.submitted = Some(values.clone());
            ctx.exit();
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut form = Form::default();
    teml_host::run(SessionOptions::for_terminal("form.teml")?, &mut form)?;
    println!("{:?}", form.submitted);
    Ok(())
}
```

`run` spawns the engine, holds raw mode for the session, paints every frame, and
returns the final widget values once a handler calls `ctx.exit()`, the user
presses Ctrl+C, or the engine ends the session. Terminal state is restored even
if the loop fails.

### Terminal policy

`run` paints on the main screen (no alternate screen, like the Node host) and
hides the cursor while the session runs. Full frames clear the screen and place
each row with cursor addressing; patch frames rewrite only the rows they
changed and erase rows a shrinking frame no longer covers. No newline is ever
written, so painting the bottom row cannot scroll, and rows beyond the
terminal height are not painted. On exit the cursor is shown again and left on
the line below the content, so the shell prompt does not overwrite the last row.

`TermGuard` restores raw mode, mouse capture, and the cursor on every exit path
it can observe: drop (normal return, errors, unwinding panics); a panic hook
that runs before unwinding *or aborting* — with `panic = "abort"` destructors,
including `TermGuard::drop`, never run, so the hook is what restores the
terminal; and on Unix, SIGTERM, SIGHUP, SIGINT, and SIGQUIT, which restore with
async-signal-safe calls and then re-raise the signal with its previous
disposition, so the process still exits with the conventional status (143 for
SIGTERM). SIGKILL cannot be intercepted.

### Event completion

Every command except `exit` completes with exactly one `frame`, or with an
`error` whose `frame` field is `false`. An event type this crate does not know
(`Event::Unknown`, from a newer engine) is reported through `on_error` as
`unrecognized session event '<type>'` and the loop keeps reading until the
command's frame; it never completes a command. A frame advertising a protocol
major other than `PROTOCOL_MAJOR` fails the session with
`SessionError::UnsupportedProtocol`.

Handlers can also mutate the document: `ctx.render()` swaps the whole view,
`ctx.replace()`/`ctx.append()`/`ctx.remove()` target one addressable container.
Requests are queued and sent once the handler returns, so a handler never
interleaves commands with the event stream it is being dispatched from.
`run_headless` is the same loop with an injected event source and no painting,
for tests.

The `on_change`/`on_toggle`/`on_click`/`on_error` contract and these context
actions match the Node, Go, and Python hosts, so one view behaves the same way
whichever language drives it.

The repository example at `examples/rust-host/` ports the incident-handoff HTML
view this way, and shares `view.html` byte-for-byte with the Go and Python
examples.

## Manual event loop

`Session` and `ScreenBuffer` are public, so an application that needs unusual
control can own the loop instead:

```rust
use teml_host::{
    Command, Event, PreferredFrame, ScreenBuffer, Session, SessionOptions, CAPABILITY_SCROLL,
    paint_terminal_frame, Painter, terminal::{CrosstermEvents, TermGuard, TerminalInput},
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let options = SessionOptions::new("form.teml", 80, 24);
    let mut session = Session::spawn(options)?;
    eprintln!("{}", session.engine().diagnostics());

    let mut screen = ScreenBuffer::new(PreferredFrame::Ansi);
    screen.apply(&session.initial_frame()?)?;

    let size = crossterm::terminal::size()?;
    let _guard = TermGuard::new()?;
    let mut painter = Painter::new(Some(usize::from(size.1)));
    paint_terminal_frame(&mut painter, &screen, None)?;

    let supports_scroll = screen.has_capability(CAPABILITY_SCROLL);
    let mut input = TerminalInput::new(size, CrosstermEvents, supports_scroll);

    loop {
        let Some(command) = input.next_command()? else { continue };
        session.send(&command)?;
        loop {
            match session.next_event()? {
                Event::Frame(frame) => {
                    screen.apply(&frame)?;
                    paint_terminal_frame(&mut painter, &screen, Some(&frame))?;
                    break;
                }
                Event::Click { id, values } if id == "submit" => {
                    println!("{values:?}");
                    session.send(&Command::Exit)?;
                }
                Event::Exit => return Ok(()),
                _ => {}
            }
        }
    }
}
```

## Live progress (`update`, protocol 1.2)

Protocol **1.2** adds [`Command::Update`] for in-place mutation of addressable
display widgets (`::progress`, `::metric`) without re-parsing markup. Gate on
the `update` capability before sending updates:

```rust
use std::collections::HashMap;
use teml_host::{Command, CAPABILITY_UPDATE};

if screen.has_capability(CAPABILITY_UPDATE) {
    let mut props = HashMap::new();
    props.insert("value".into(), "73".into());
    session.send(&Command::Update {
        id: "deploy".into(),
        props,
    })?;
}
```

Unlike `render`, `update` preserves focus, cursors, scroll offsets, and the
patch base. Prefer it for high-frequency dashboards; coalesce bursts to stay
near **≤ 20 updates/s**.

## Document mutations (protocol 1.3)

Gate structural commands on `CAPABILITY_DOCUMENT_MUTATIONS`. `Append` can
produce bounded patches; `Replace` and `Remove` end in full resynchronization
frames:

```rust
use teml_host::{Command, DocFormat, CAPABILITY_DOCUMENT_MUTATIONS};

if screen.has_capability(CAPABILITY_DOCUMENT_MUTATIONS) {
    session.send(&Command::Append {
        target: "logs".into(),
        markup: "Worker ready".into(),
        format: Some(DocFormat::Teml),
    })?;
}
```

Keep log streams near ≤10 appends/s and retain about 500 entries; the engine
rejects append targets above 2,000 direct children.

## Engine discovery

Resolution order (mirroring the shared host contract):

1. **Explicit API option** — `EngineResolveOptions::explicit`
2. **`$TEML_CLI`** — path to the engine entry (Node script **or** native binary)
3. **Package script paths** — monorepo defaults via
   `SessionOptions::with_default_package_scripts(manifest_dir)`
4. **`teml` on `PATH`**

**Node vs native:** paths ending in `.js`, `.mjs`, or `.cjs` spawn via
`node <script>`. All other paths — including Node SEA single-executable
artifacts — execute directly:

```rust
use teml_host::{invocation_for_path, is_js_entry};

assert!(is_js_entry("dist/cli/main.js"));
let (program, args) = invocation_for_path("dist/cli/main.js"); // ("node", ["dist/cli/main.js"])
let (program, args) = invocation_for_path("/usr/local/bin/teml"); // ("/usr/local/bin/teml", [])
```

A non-blank `$TEML_CLI` that does not name an existing file is an error
(`EngineError::InvalidTemlCli`), never a silent fall-through to another engine.
The `PATH` lookup only accepts regular files, and on Unix only files with an
execute bit.

[`ResolvedEngine::diagnostics`] records the resolved executable and probed
`--version` output. Contract tests require a built engine and **fail** when none
is available; they never silently skip.

Build the Node engine locally before running integration tests:

```sh
pnpm run build
cd crates/teml-host
cargo test
```

Point at a built CLI or SEA binary explicitly:

```sh
export TEML_CLI=/path/to/teml/dist/cli/main.js   # Node entry
export TEML_CLI=/path/to/teml-sea                # native SEA binary
cargo test -p teml-host
```

## Protocol version policy

The wire protocol is versioned independently from crate semver. This crate
tracks **protocol 1.6** (`PROTOCOL_MAJOR` / `PROTOCOL_MINOR`). **Major** bumps
are breaking; **minor** bumps are additive and capability-gated. Discovery
metadata on full/resync frames includes:

- `protocol: { major: 1, minor: 6 }`
- `capabilities: ["patches", "scroll", "update", "documentMutations", …]`

Typed models preserve unknown frame fields (`Frame::extra`) and map unknown event
`type` values to `Event::Unknown` so hosts stay forward compatible. A different
protocol **major** is fatal: `Session::next_event` returns
`SessionError::UnsupportedProtocol` and `ScreenBuffer::apply` an
`io::ErrorKind::Unsupported` error.

## Transport limits and deadlines

Command lines are checked against the 8 MiB NDJSON limit after encoding, as the
exact UTF-8 bytes written (serde_json escapes neither HTML nor non-ASCII), with
the same inclusive boundary as inbound lines; an oversized command fails with
`SessionError::CommandTooLarge` before anything is written. An oversized
inbound line is a session error.

The read deadline set by `Session::with_read_timeout` (30 seconds by default)
also bounds each `send`: writes happen on a dedicated thread, so an engine that
stops reading stdin yields `SessionError::WriteTimeout` and the child is killed
instead of blocking the host forever. `close` is likewise bounded.

Contract tests cover negotiation, row patches, resize/viewport resync,
column-accurate pointer hit testing, richer keys/modifiers, scroll regions,
live `update` progress ticks, and typed document mutations.

## API overview

| Module | Responsibility |
| --- | --- |
| [`app`] *(feature)* | `run`/`run_headless` loop driver, `App` handlers, `Context` actions |
| [`protocol`] | `Command`, `Event`, `Frame`, update/mutation variants, capability constants |
| [`session`] | `Session::spawn`, `send`, `next_event`, `next_frame`, `close` |
| [`screen`] | Patch-applying `ScreenBuffer` + viewport/scroll metadata |
| [`engine`] | Executable resolution (Node script vs native SEA) + diagnostics |
| [`paint`] | `Painter`: full repaints and row-level patch painting without newlines |
| [`terminal`] *(feature)* | `TermGuard` (raw mode, signals, panic hook), `TerminalInput`, crossterm mapping |

## Features

- `terminal` *(default)* — crossterm raw mode, mouse capture, input translation,
  and the `app` loop driver

## License

MIT
