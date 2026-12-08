# TeML CLI reference

Use the CLI to render a document, convert it, or browse it in a terminal. Install the [prebuilt GitHub release](https://github.com/fogha/teML/releases/latest) with Node.js 20+ and pnpm 10+.

```bash
pnpm add --global https://github.com/fogha/teML/releases/latest/download/teml.tgz
teml --version
```

Run `teml --help` to list commands and `teml help <command>` for flags and examples in the installed version. For a runnable first example, follow the [deploy report tutorial](tutorial.md).

## Commands

| Command | Description |
| --- | --- |
| `teml demo` | Print the bundled deploy report |
| `teml [file]` | Render a document with the default command, `view` |
| `teml view [file]` | Render once to stdout, with colors on a capable terminal |
| `teml read <file\|directory>` | Open the full-screen Reader for search, navigation, and local file browsing (TTY required) |
| `teml convert [file]` | Convert to another format (`--to`) |
| `teml inspect [file]` | Dump AST, tokens, or render tokens |
| `teml render [file]` | Deterministic plain snapshot (`--width`) |
| `teml run [file]` | Exchange newline-delimited JSON commands and events with a host program. [Protocol reference](interactive-protocol.md) |

`view`, `convert`, `inspect`, and `render` accept document input on stdin. Omit the file or pass `-`. With `run`, pass the document as a file to keep stdin available for host commands. The Reader uses stdin for keyboard input and takes a file or directory path.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Read/parse failure |
| 2 | Invalid flags or usage |

**stdout** carries rendered or converted output only. **stderr** carries `teml: warning:` diagnostics and `teml: debug:` timings.

## Input / output

| Flag | Values | Default |
| --- | --- | --- |
| `--from` | `teml`, `markdown`, `html` | By extension, else sniff |
| `--to` | `teml`, `markdown`, `text`, `speech`, `json` | `teml` (convert only) |

## Layout & terminal

| Flag | Description |
| --- | --- |
| `--width N` | Layout width in columns |
| `--theme NAME\|PATH` | `dark`, `light`, `mono`, `auto`, or JSON path |
| `--no-color` | Disable ANSI colors |
| `--color` | Force colors even when piped |
| `--ascii` | ASCII borders and decoration glyphs |
| `--ambiguous-wide` | Treat ambiguous-width Unicode as 2 cells |
| `--wrap-code` | Wrap code block lines instead of truncating |
| `--show-urls` | Always show link URLs in visible text |
| `--profile NAME\|PATH` | HTML profile (`bootstrap` built-in) |
| `--base URL\|PATH` | Base for relative link resolution |
| `--allow-file-links` | Allow `file:` scheme links |
| `--debug` | Print stage timings to stderr |

## Inspect modes

| Flag | Output |
| --- | --- |
| `--ast` | Normalized AST JSON (default) |
| `--tokens` | AST token stream (`heading_start level=1`) |
| `--render-tokens` | Layout token stream after layout |

## App runtime

`teml run` is headless: a host process owns the TTY and exchanges NDJSON
commands/events over standard input/output.

`--frames ansi|plain|both` selects the frame payload, `--mode full|patches`
selects delivery, and `--height N` seeds the terminal-content viewport at
process startup. Without them, the backward-compatible defaults are `both`,
`full`, and no viewport. Production hosts should pass all three (plus
`--width`) so frame 1 is already bounded and needs no negotiation round trip.
Hosts can instead send
`{"type":"configure","frames":"ansi","mode":"patches"}` as their first
command to negotiate one payload plus row-level patches. See
[interactive-protocol.md](interactive-protocol.md) for the wire shapes,
sequence checks, capability discovery, and patch application algorithm.

Hosts should also forward debounced terminal size changes as
`{"type":"resize","width":100,"height":30}`. TeML reflows at the new width,
preserves widget state, and returns a complete resynchronization frame before
patch delivery resumes.

The [v0.2.1 release](https://github.com/fogha/teML/releases/tag/v0.2.1) speaks protocol 1.3 and supports buttons, inputs, checkboxes, radio groups, fixed-height textareas, and bounded `:::scroll` regions. The current checkout also supports auto-growing textareas, forms, and canvas drawing. Check the capabilities advertised by your engine before using these features.

Hosts forward wheel/trackpad movement as coalesced
`{"type":"scroll","rows":3}` commands (positive down); reference hosts fall
back to PageUp/PageDown when an older engine does not advertise `scroll`.
Protocol 1.3 hosts may also send `replace`, `append`, and `remove` commands when the engine advertises them. These commands change the document and trigger a new frame.

## Reader

`teml read` owns the alternate screen and restores terminal modes on normal
exit, SIGINT, SIGTERM, SIGHUP, and catchable failures. SIGKILL cannot be
handled in-process; use `reset`, a new terminal, or an outer tmux/screen
session if recovery is needed.

Reader navigation is confined to the initially selected file's directory,
directory argument, or explicit `--base`. External `http`, `https`, and
`mailto` links require an in-viewer confirmation before the operating-system
opener is invoked. Reader never emits host application events, and interactive
widgets remain inert.

See [reader.md](reader.md) for the complete keymap and security behavior.

## Examples

### Use your own files

These commands use `status.html` and `status.teml` from the [tutorial](tutorial.md). Run the Reader in a terminal. The other commands also work with redirected output.

```bash
teml view status.html --theme dark
teml read status.teml
teml convert status.html --to speech
teml inspect status.teml --tokens
teml render status.teml --width 40 > report.txt
teml view status.html --debug
```

For an HTML fragment from stdin, specify the input format explicitly. This example uses a POSIX shell.

```bash
printf '%s\n' '<h1>Deploy status</h1>' | teml view --from html --width 40
```

### Inspect an interactive session

In a POSIX shell, create a one-field document and send it a keystroke followed by an exit command.

```bash
printf '%s\n' '::input{id="name" label="Name"}' > form.teml
printf '%s\n' '{"type":"char","char":"A"}' '{"type":"exit"}' | teml run form.teml --width 60 --height 20 --frames plain --mode patches
```

Read stdout one JSON object per line. Look for a `change` event with `id` set to `name` and `value` set to `A`.

### Run repository demos

From the root of a built checkout, `pnpm run demo:command-center` renders the service dashboard and `pnpm run demo:settings` opens a keyboard-driven form. For prerequisites and the full list, see the [example catalog on GitHub](https://github.com/fogha/teML/blob/main/examples/README.md).

When the document exceeds the reported height, frames carry viewport metadata
and contain only visible rows. Pointer coordinates are frame-relative and
column-precise. Negotiated full frames include protocol/capability metadata;
visible nested regions include `scrollRegions` offsets. See
[interactive-protocol.md](interactive-protocol.md) for the full routing table,
viewport/patch invariants, and host guidance.

## Environment

| Variable | Effect |
| --- | --- |
| `NO_COLOR` | A nonempty value disables color |
| `COLORTERM=truecolor` | Prefer 24-bit color |
| `COLUMNS` | Fallback width when not a TTY |

Piped stdout automatically disables color unless `--color` is set — **except**
for `teml run`, whose stdout is always a protocol pipe rather than a
terminal; it assumes the *host's* real terminal supports color/Unicode by
default, so `--no-color`/`NO_COLOR` are the way to opt out there.
