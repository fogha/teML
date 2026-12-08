# Examples

These examples run from the repository root. From a fresh checkout, install
dependencies and build the engine once:

```sh
pnpm install --frozen-lockfile
pnpm run build
```

Start with `pnpm run demo:command-center` for a static dashboard, or
`pnpm run demo:settings` for an editable form. Use a real terminal for the
interactive examples. Ctrl+C exits and restores the terminal.
[Install the released CLI](../README.md#quick-start) for its built-in `teml demo`.

| Example | Run from repository root | Purpose |
| --- | --- | --- |
| Service dashboard | `pnpm run demo:command-center` | Render the service metrics, resource bars, and health table shown in the README |
| Chat | `pnpm run demo:chat -- --mock` | Streaming, cancellation, retry, compact actions; no API key in mock mode |
| Chat without a terminal | `pnpm run demo:chat -- --mock --once "Hello"` | Render a mock response once |
| Settings | `pnpm run demo:settings` | Inline labels, radios, native field validation, save/cancel |
| Snake | `pnpm run demo:snake-prototype` | Canvas game; arrows/WASD, P pause, R restart, Q exit |
| Neon Racer | `pnpm run demo:neon-racer` | Pseudo-3D racing in a color terminal, 64×20 or larger. Arrows or WASD drive, Space boosts, P pauses, R restarts, Q quits. |
| Canvas animation | `pnpm run demo:canvas-js` | Host-driven pixel operations |
| Fireworks | `pnpm run demo:canvas-fireworks` | Animated canvas example |
| Bindings | `node examples/apps/bindings/demo.mjs` | Host-owned live value bindings |
| Elicitation | `pnpm run demo:elicitation` | Schema-driven forms |
| Interactive catalog | `pnpm run demo:interactive` | Subprocess reference host and widget catalog |
| Logs / progress | `pnpm run demo:log-viewer` / `pnpm run demo:live-progress` | Scrolling and incremental updates |
| Static markup | `pnpm run demo` | Inert document rendering; works through pipes |
| Rust / Go / Python hosts | `pnpm run demo:rust-host` / `demo:go-host` / `demo:python-host` | The same incident-handoff workflow through each host library |

`apps/` groups each application's view, controller, and optional pure state together.
`interactive/` contains the JavaScript protocol reference host; `markup/` contains
static documents. The [Rust](rust-host/), [Go](../hosts/go/examples/incident-handoff/),
and [Python](../hosts/python/examples/incident_handoff/) hosts use the same
incident-handoff view. Their demos additionally require stable Rust, Go 1.23+,
or Python 3.11+, respectively.

Chat's New chat action cancels the active response. Failed requests restore the
prompt unless a newer draft has been entered. Real chat needs `DEEPSEEK_API_KEY`;
mock mode runs locally.
