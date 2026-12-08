# teml-host

Build an interactive terminal app in Python with a TeML or HTML view. The
`teml_host` package starts the TeML engine, paints its output, and delivers
widget events to your handlers. It uses the Python standard library and
supports protocol 1.6. Terminal helpers target POSIX. Windows console support
is experimental.

## Try the incident-handoff app

From a TeML checkout in a POSIX terminal, with Node 20+, pnpm 10+, and
Python 3.11+, run:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run demo:python-host
```

The example opens a form with an affected service, severity, and operator
summary. Tab moves between controls. Select Cancel to exit.

## Add the host to a Python project

In your application's virtual environment, install from a TeML checkout.
Replace the example path with the location of your checkout.

```sh
python -m pip install /path/to/teML/hosts/python
```

Install the `teml` executable on `PATH`, or set `TEML_CLI` to the absolute path
of the checkout's built `dist/cli/main.js`. See [engine discovery](#engine-discovery).
To develop the host itself, run `python -m pip install -e "./hosts/python[dev]"`
from the repository root in a virtual environment.

## Quick start

Save this as `view.html` in the directory where you run the Python example:

```html
<label for="name">Name</label>
<input id="name" />
<button id="submit">Save</button>
```

Read the result when the user activates Save:

```python
from teml_host import Context, run

def on_click(widget_id: str, values: dict[str, str], ctx: Context) -> None:
    if widget_id == "submit":
        ctx.exit()

values = run("view.html", on_click=on_click)
print(values.get("name", ""))
```

`run` spawns the engine, holds raw mode for the session, paints every frame, and
returns the final widget values once a handler calls `ctx.exit()`, the user
presses Ctrl+C, or the engine ends the session. Terminal state is restored even
if the loop raises. Terminal dimensions are read for you unless you pass
`width`/`height`.

Handlers can also mutate the document: `ctx.render()` swaps the whole view, while
`ctx.replace()`/`ctx.append()`/`ctx.remove()` target one addressable container.
Requests are queued and sent once the handler returns, so a handler never
interleaves commands with the event stream it is being dispatched from.
`run_headless` is the same loop with an injected event source and no painting,
for tests.

The `on_change`/`on_toggle`/`on_click`/`on_error` contract and these context
actions match the Node, Rust, and Go hosts, so one view behaves the same way
whichever language drives it — `examples/incident_handoff/view.html` is
byte-identical to the Rust and Go example views.

## Session API (headless contract)

For applications that need unusual control, the lower-level session is public and
you can own the loop yourself:

```python
from teml_host import Session, PreferredFrame, ScreenBuffer, CharCommand

screen = ScreenBuffer(PreferredFrame.PLAIN)
with Session.spawn("view.html", width=60, height=24, no_color=True) as session:
    frame = session.next_event()
    screen.apply(frame)
    session.send(CharCommand(char="payments"))
    change = session.next_event()
    frame = session.next_frame()
    screen.apply(frame)
print(screen.text())
```

## Protocol 1.2 — live `update`

Protocol **1.2** adds the `update` command for in-place widget mutation without
re-parsing markup (requires the engine `update` capability):

```python
from teml_host import Session, UpdateCommand, ConfigureCommand, ScreenBuffer, PreferredFrame

with Session.spawn("dashboard.teml", no_color=True) as session:
    screen = ScreenBuffer(PreferredFrame.PLAIN)
    screen.apply(session.next_event())
    session.send(ConfigureCommand(frames="plain", mode="patches"))
    screen.apply(session.next_frame())
    session.send(UpdateCommand(id="deploy", props={"value": "73", "max": "100"}))
    screen.apply(session.next_frame())
    print(screen.text())
```

Exported protocol constants: `PROTOCOL_VERSION`, `ENGINE_CAPABILITIES`,
`CAPABILITY_DOCS`, and wire limits (`MAX_NDJSON_LINE_BYTES`, etc.).

## Protocol 1.3 — document mutations

Gate `ReplaceCommand`, `AppendCommand`, and `RemoveCommand` on the engine's
`documentMutations` capability:

```python
from teml_host import AppendCommand

session.send(AppendCommand(target="logs", markup="Worker ready", format="teml"))
screen.apply(session.next_frame())
```

Append may produce bounded row patches; replace/remove resynchronize with full
frames. Keep log streams near 10 appends/s and retain about 500 entries. Fall
back to a host-held full render on older engines.

## Engine discovery

Resolution order (first match wins):

1. Explicit `engine=` argument to `Session.spawn`
2. `TEML_CLI` environment variable
3. Repository `dist/cli/main.js` (via **node**)
4. `teml` executable on `PATH` (native/SEA or npm shim)

**JS vs native:** paths ending in `.js`, `.mjs`, or `.cjs` are spawned with
`node <path>`. Any other executable (including SEA `teml` binaries) runs directly.

`Session.engine_info` records the resolved source, argv prefix, and `--version`
output for diagnostics.

### Examples

```sh
# Dev — built Node CLI
export TEML_CLI=/path/to/teml/dist/cli/main.js

# SEA spike artifact (no Node required at runtime)
export TEML_CLI=/path/to/teml/.sea/teml

# Or rely on repository/PATH discovery
pnpm run build     # repository dist/cli/main.js
pnpm run sea:build # optional SEA binary
export PATH="$PWD/.sea:$PATH"
```

## Incident handoff example

```sh
cd hosts/python/examples/incident_handoff
python main.py
```

Keyboard flow matches the Rust and Go reference hosts: tab focus, radio arrows,
multiline summary (Ctrl+Enter), scroll region, checkbox toggle, submit/cancel
validation.

## Tests

Integration tests require a built TeML engine. From the repository root:

```sh
pnpm run build
cd hosts/python
python -m compileall src tests examples
pytest -q
```

Missing engines **fail** the suite; they are never skipped.

## License

MIT — same as the TeML project.
