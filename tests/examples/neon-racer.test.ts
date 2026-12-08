import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Diagnostics, normalize } from "../../src/core/index.js";
import { htmlToDoc } from "../../src/html/index.js";
import { InteractiveSession } from "../../src/interactive/session.js";
import { loadTheme } from "../../src/terminal/theme.js";
import {
  createGame,
  createRng,
  stepGame,
  togglePause,
} from "../../examples/apps/neon-racer/state.mjs";
import { racerDocument, racerSize, racerView } from "../../examples/apps/neon-racer/view.mjs";

test("racer acceleration, braking, and overdrive change speed and boost", () => {
  const rng = createRng(1);
  const initial = { ...createGame({ rng }), traffic: [] };
  const accelerated = stepGame(initial, { throttle: true }, rng, 0.1);
  expect(accelerated.speed).toBeGreaterThan(initial.speed);
  expect(accelerated.boost).toBe(100);
  expect(stepGame({ ...initial, boost: 50 }, {}, rng, 0.1).boost).toBeGreaterThan(50);

  const boosted = stepGame(initial, { throttle: true, boost: true }, rng, 0.1);
  expect(boosted.speed).toBeGreaterThan(accelerated.speed);
  expect(boosted.boost).toBeLessThan(initial.boost);
  expect(boosted.message).toBe("OVERDRIVE");

  const braking = stepGame({ ...initial, speed: 200 }, { brake: true }, rng, 0.1);
  expect(braking.speed).toBeLessThan(200);
});

test("Space accelerates from rest without throttle and braking overrides boost", () => {
  const initial = { ...createGame({ rng: createRng(1) }), speed: 0 };
  expect(stepGame(initial, { boost: true }).speed).toBeGreaterThan(0);
  const braking = stepGame(initial, { boost: true, brake: true });
  expect(braking.speed).toBe(0);
  expect(braking.boost).toBe(100);
});

test("traffic approaching from behind cannot wreck a stopped player", () => {
  const initial = createGame({ rng: createRng(6) });
  const state = {
    ...initial,
    speed: 0,
    distance: 10,
    traffic: [{ ...initial.traffic[0], distance: 5.39, speed: 115, x: 0 }],
  };
  expect(stepGame(state, {}).status).toBe("running");
});

test("steering is bounded and pausing freezes the simulation", () => {
  const rng = createRng(2);
  const initial = createGame({ rng });
  const steered = stepGame(initial, { steer: 1 }, rng, 0.1);
  expect(steered.playerX).toBeGreaterThan(0);

  let edge = { ...initial, playerX: 1.24 };
  for (let index = 0; index < 5; index += 1) {
    edge = stepGame(edge, { steer: 1 }, rng, 0.1);
  }
  expect(edge.playerX).toBe(1.25);
  expect(edge.message).toBe("OFF ROAD");

  const paused = togglePause(steered);
  expect(paused.status).toBe("paused");
  expect(stepGame(paused, { throttle: true }, rng, 0.1)).toBe(paused);
  expect(togglePause(paused).status).toBe("running");
});

test("traffic collisions end the run", () => {
  const initial = {
    ...createGame({ rng: createRng(3) }),
    speed: 120,
    traffic: [{ id: 1, x: 0, distance: 2, speed: 0, color: "#00e5ff" }],
  };
  const crashed = stepGame(initial, {}, createRng(3));
  expect(crashed.status).toBe("crashed");
  expect(crashed.speed).toBe(0);
  expect(crashed.message).toBe("CRITICAL IMPACT");
  expect(stepGame(crashed, { throttle: true })).toBe(crashed);
});

test("near misses award a combo bonus without crashing", () => {
  const initial = {
    ...createGame({ rng: createRng(4) }),
    speed: 200,
    traffic: [{ id: 1, x: 0.4, distance: 1, speed: 0, color: "#ff2ea6" }],
  };
  const result = stepGame(initial, {}, createRng(4), 0.1);
  expect(result.status).toBe("running");
  expect(result.score).toBeGreaterThanOrEqual(100);
  expect(result.combo).toBe(2);
  expect(result.message).toBe("NEAR MISS +100");
});

test("seeded traffic replenishes reproducibly", () => {
  const initial = { ...createGame({ rng: createRng(5) }), traffic: [] };
  const first = stepGame(initial, {}, createRng(7));
  const second = stepGame(initial, {}, createRng(7));
  expect(first.traffic).toHaveLength(8);
  expect(first.traffic).toEqual(second.traffic);
});

test("racer view emits a bounded valid high-resolution canvas scene", () => {
  const state = createGame({ rng: createRng(6) });
  const view = racerView({ ...state, boosting: true });
  expect(view.speed).toBe("090");
  expect(view.score).toBe("000000");
  expect(view.operations.length).toBeLessThan(4_000);
  for (const operation of view.operations) {
    if (operation.op === "fillStyle") expect(operation.color).toMatch(/^#[0-9a-f]{6}$/);
    if (operation.op === "fillRect") {
      for (const value of [operation.x, operation.y, operation.width, operation.height]) {
        expect(Number.isFinite(value)).toBe(true);
      }
      expect(operation.width).toBeGreaterThanOrEqual(0);
      expect(operation.height).toBeGreaterThanOrEqual(0);
    }
  }
});

test("clarity palette separates the road, player, traffic, and skyline", () => {
  const state = createGame({ rng: createRng(6) });
  const view = racerView(state);
  const colors = new Set(
    view.operations
      .filter((operation) => operation.op === "fillStyle")
      .map((operation) => operation.color),
  );
  expect(colors.has("#293043")).toBe(true);
  expect(colors.has("#00cfe8")).toBe(true);
  expect(
    view.operations.some((operation) => operation.op === "fillRect" && operation.height === 29),
  ).toBe(true);
  for (const vehicle of state.traffic) expect(vehicle.color).not.toBe("#00cfe8");
});

test.each([
  [64, 20],
  [80, 24],
  [192, 65],
])("the race, HUD and controls fit at %i×%i", (width, height) => {
  const diags = new Diagnostics();
  const size = racerSize(width, height)!;
  const template = readFileSync("examples/apps/neon-racer/game.html", "utf8");
  const source = racerDocument(template, size);
  expect(source).toContain(`width="${size.width}"`);
  expect(source).toContain(`height="${size.height}"`);
  const document = normalize(htmlToDoc(source, diags), diags);
  expect(diags.all().filter((warning) => warning.code === "unknown-directive")).toEqual([]);
  const session = new InteractiveSession(document, {
    diags,
    frames: "both",
    layout: {
      width,
      height,
      theme: loadTheme("dark"),
      caps: {
        colors: "truecolor",
        unicode: true,
        hyperlinks: false,
        width,
        ambiguousWide: false,
      },
    },
  });
  session.start();
  const view = racerView(createGame({ rng: createRng(8) }), size);
  for (const id of ["speed", "score", "boost", "status"]) {
    session.handle({ type: "update", id, props: { value: view[id] } });
  }
  const frame = session.handle({ type: "canvas", id: "game", ops: view.operations }).at(-1);
  expect(frame?.type).toBe("frame");
  if (frame?.type !== "frame") return;
  expect(frame.plain).toContain("NEON // RACER 2088");
  expect(frame.plain).toContain("090");
  expect(frame.plain).toContain("000000");
  expect(frame.plain).toContain("Combo x1");
  expect(frame.plain).toContain("Q quit");
  expect(frame.viewport).toBeUndefined();
  // The player's cyan paint must appear in the terminal output.
  expect(frame.ansi).toMatch(/(?:38|48);2;0;207;232/);
});

test("traffic variants have distinct coupe and van geometry", () => {
  const state = { ...createGame({ rng: createRng(9) }), distance: 0 };
  const vehicle = { id: 1, x: 0, distance: 40, speed: 0, color: "#ffb627" };
  const coupe = racerView({ ...state, traffic: [vehicle] });
  const van = racerView({ ...state, traffic: [{ ...vehicle, id: 5 }] });
  expect(van.operations).not.toEqual(coupe.operations);
});
