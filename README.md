<img src="docs/images/teml-logo.jpg" width="120" height="120" alt="teML logo">

# TeML — Terminal Markup Language

Build terminal UIs with markup. Write a form in HTML, handle its buttons in
JavaScript, Go, Python, or Rust, and let TeML manage layout, keyboard focus,
and redraws. You can also print a TeML, Markdown, or HTML report straight to
stdout. [See the terminal demos](#demo-gallery)

<a id="install"></a>

## Quick start

With Node.js 20+ and pnpm 10+ installed, run the published CLI:

```sh
pnpm add --global https://github.com/fogha/teML/releases/latest/download/teml.tgz
teml demo
```

Look for **DEPLOY REPORT**, a summary of 12 updated containers, and a warning
about a slow replica. The sample data ships with the CLI. Try
`teml demo --ascii --no-color` to see how the report looks in a log.
[Make your first report](docs/tutorial.md) · [GitHub releases](https://github.com/fogha/teML/releases)

This service dashboard uses TeML metrics, progress bars, and a table. The
capture shows the upper section with sample data. [View the markup](examples/markup/service-command-center.teml) · [Run the dashboard](#explore-the-examples)

[<img src="docs/images/dashboard.png" width="560" alt="Service dashboard with four metrics, resource bars, and a service-health table">](docs/images/dashboard.png)

## Build a CLI interface with HTML

In a Node project, install TeML as a local dependency:

```sh
pnpm add https://github.com/fogha/teML/releases/latest/download/teml.tgz
```

Save this as `service.mjs`:

```js
import { runInteractiveApp } from "teml/interactive";

const values = await runInteractiveApp(
  `<label for="service">Service name</label>
   <input id="service">
   <button id="done">Done</button>`,
  {
    handlers: {
      onClick(id, _values, app) {
        if (id === "done") app.exit();
      },
    },
  },
);

console.log("Service:", values.service);
```

Run `node service.mjs` in a terminal. Type `worker`, press Tab to focus **Done**,
then Enter. The app returns to the shell and prints `Service: worker`. Your code
receives the field values and decides what to do with them. The same view can
also be driven by a [Go](hosts/go/README.md), [Python](hosts/python/README.md),
or [Rust](crates/teml-host/README.md) host through the TeML engine.

## Explore the examples

The CLI demo and Node example above work with the published v0.2.1 package.
The gallery below shows apps from this checkout. To run them, build the
repository with Node.js 20+ and pnpm 10+:

```sh
git clone https://github.com/fogha/teML.git
cd teML
pnpm install --frozen-lockfile
pnpm run build
pnpm run demo:command-center
```

### Demo gallery

#### Neon Racer

Run `pnpm run demo:neon-racer` in a color terminal of at least 64×20. Steer
with A/D or the arrow keys, press Space to boost, and Q to quit. [View the app](examples/apps/neon-racer/)

[<img src="docs/images/neon-racer.png" width="560" alt="Cyan player car and traffic on a neon track rendered in terminal cells">](docs/images/neon-racer.png)

#### Streaming chat

Run `pnpm run demo:chat -- --mock` and send a message to see a local response
stream into the conversation. Mock mode works without credentials. [View the app](examples/apps/chat/)

[<img src="docs/images/chat.png" width="460" alt="Chat response with formatted code and an editable message composer">](docs/images/chat.png)

#### Snake

Run `pnpm run demo:snake-prototype` for a smaller canvas example. Use WASD or
the arrow keys to steer and P to pause. [View the app](examples/apps/snake/)

[<img src="docs/images/snake.png" width="460" alt="Paused Snake game showing the snake, food, and keyboard controls">](docs/images/snake.png)

For editable fields, validation, and Save/Cancel actions, run
`pnpm run demo:settings`. For a chat preview in a pipeline, run
`pnpm run demo:chat -- --mock --once "Hello"`.
[All examples and prerequisites](examples/README.md) · [Capture details](docs/images/README.md)

## Documentation

| I want to… | Start here |
| --- | --- |
| Turn HTML into a terminal report | [First document tutorial](docs/tutorial.md) |
| Print, convert, or inspect a file | [CLI commands and flags](docs/cli.md) |
| Browse a documentation directory | [Reader controls, search, and links](docs/reader.md) |
| Write TeML or customize terminal colors | [Markup and directives](docs/spec.md) · [Themes and roles](docs/theming.md) |
| Update a metric or handle a form in Node | [In-process API](docs/interactive-protocol.md#in-process-node-alternative-runinteractiveapp) · [Settings example](examples/apps/settings/app.mjs) |
| Drive the engine from another process | [Interactive protocol](docs/interactive-protocol.md) · [Host porting guide](docs/host-porting-playbook.md) |
| Understand how parsing, layout, and rendering fit together | [Architecture](docs/architecture.md) |

`teml view` prints once. `teml read` opens an interactive document reader.
`teml run` exchanges newline-delimited JSON with a host that owns the terminal.
Markup describes the view. Application actions run in the host, and HTML scripts
and browser CSS are ignored.

The reference guides describe the source tree. For features such as live
`bindings()` and canvas animation, use a built checkout. For the published CLI,
run `teml help <command>` or read the [v0.2.1 documentation](https://github.com/fogha/teML/tree/v0.2.1/docs).

### Library API

For scripts that process documents, import the parser and serializer from
`teml`. The same local dependency used for the form above supports this
round trip:

```js
import { Diagnostics, parseTeml, serializeTeml } from "teml";

const report = parseTeml("# Deploy report\n", new Diagnostics());
console.log(serializeTeml(report));
```

## Community and development

Ask questions on [Discord](https://discord.gg/xGxyM7Nah) or report a
[GitHub issue](https://github.com/fogha/teML/issues). For development setup,
tests, and benchmarks, see [Contributing](CONTRIBUTING.md).
[Changelog](CHANGELOG.md) · [Product direction](docs/product.md) · [Maintenance](docs/maintenance.md) · [MIT license](LICENSE)
