# Render your first terminal document

Turn a small HTML deploy report into a terminal view, then open the same report in TeML’s keyboard-driven Reader. This walkthrough uses the CLI from the [GitHub release](https://github.com/fogha/teML/releases/latest).

## Install and try the demo

Install the CLI with Node.js 20+ and pnpm 10+. Then run the built-in demo.

```bash
pnpm add --global https://github.com/fogha/teML/releases/latest/download/teml.tgz
teml --version
teml demo
```

The demo prints a deploy report with a summary card and a service table. To see how it looks in a plain-text log, run `teml demo --ascii --no-color`.

## Render a status page

In an empty directory, save the following as `status.html`. The heading and alert use HTML. The `data-teml` attributes give the metric its label and value.

```html
<h1>Deploy status</h1>
<div class="alert alert-success">Production is healthy.</div>
<div data-teml="metric" data-label="Availability" data-value="99.99%"></div>
```

Run this command from the directory containing the file.

```bash
teml view status.html --width 40 --ascii --no-color
```

```text
DEPLOY STATUS
========================================

| [OK]
| Production is healthy.

Availability
99.99%
```

## Convert the report and browse it

```bash
teml convert status.html --to teml > status.teml
teml read status.teml
```

The first command saves editable markup. Open `status.teml` in your editor and you’ll find the metric written as `::metric{label="Availability" value="99.99%"}`. The second command opens the report in a terminal. Press `/` and type `healthy` to search, then press Escape to leave search and `q` to quit.

Use the speech format for linear text suitable for a screen reader or script.

```bash
teml convert status.html --to speech
```

The output ends with `Metric: Availability: 99.99%.`

## Where to go next

- Use more document elements, including tables and cards. [TeML syntax](spec.md)
- Browse a directory and follow links. [Reader keys and navigation](reader.md)
- Choose an output format, inspect tokens, or set a theme. [CLI reference](cli.md)
- Add input fields and handle button presses from your program. [Interactive host guide](interactive-protocol.md)
