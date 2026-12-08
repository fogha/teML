#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { runInteractiveApp } from "../../../dist/interactive/host.js";
import { createGame, createRng, stepGame, togglePause } from "./state.mjs";
import { racerDocument, racerSize, racerView } from "./view.mjs";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  process.stderr.write("neon-racer: run directly in a real terminal.\n");
  process.exit(1);
}

if (process.env.NO_COLOR || process.env.TERM === "dumb") {
  process.stderr.write(
    "Neon Racer requires a color terminal. Enable terminal colors and unset NO_COLOR to play.\n",
  );
  process.exit(1);
}

const template = readFileSync(new URL("./game.html", import.meta.url), "utf8");
const terminalSize = () => racerSize(process.stdout.columns, process.stdout.rows);

let size = terminalSize();
let resize;
let lastHud = {};
const rng = createRng();
let state = createGame({ rng });
let timer;
const held = { steer: 0, throttle: 0, brake: 0, boost: 0 };

let steeringDirection = 0;

function pulse(control, duration = 6) {
  held[control] = duration;
}

function currentControls() {
  return {
    steer: held.steer > 0 ? steeringDirection : 0,
    throttle: held.throttle > 0,
    brake: held.brake > 0,
    boost: held.boost > 0,
  };
}

function steer(direction) {
  steeringDirection = direction;
  pulse("steer", 5);
}

function draw(ctx) {
  const view = racerView(state, size);
  for (const id of ["speed", "score", "boost", "status"]) {
    if (view[id] === lastHud[id]) continue;
    ctx.update(id, { value: view[id] });
    lastHud[id] = view[id];
  }
  const canvas = ctx.canvas("game");
  for (const operation of view.operations) {
    if (operation.op === "clear") canvas.clear();
    else if (operation.op === "fillStyle") canvas.fillStyle(operation.color);
    else canvas.fillRect(operation.x, operation.y, operation.width, operation.height);
  }
  canvas.present();
}

function releaseControls() {
  for (const control of Object.keys(held)) held[control] = Math.max(0, held[control] - 1);
}

function resetControls() {
  for (const control of Object.keys(held)) held[control] = 0;
}

function syncTimer(ctx) {
  clearInterval(timer);
  if (!size || state.status !== "running") return;
  timer = setInterval(() => {
    state = stepGame(state, currentControls(), rng);
    releaseControls();
    draw(ctx);
    if (state.status === "crashed") clearInterval(timer);
  }, 50);
}

try {
  await runInteractiveApp(racerDocument(template, size), {
    format: "html",
    mouse: false,
    mode: "patches",
    handlers: {
      onReady(ctx) {
        resize = () => {
          const next = terminalSize();
          if (size?.width === next?.width && size?.height === next?.height) return;
          size = next;
          resetControls();
          lastHud = {};
          ctx.render(racerDocument(template, size));
          if (size) draw(ctx);
          syncTimer(ctx);
        };
        process.stdout.on("resize", resize);
        if (size) draw(ctx);
        syncTimer(ctx);
      },
      onKey(key) {
        if (!size || state.status !== "running") return;
        if (key === "left") steer(-1);
        else if (key === "right") steer(1);
        else if (key === "up") pulse("throttle", 8);
        else if (key === "down") pulse("brake", 8);
      },
      onChar(char, ctx) {
        const key = char.toLowerCase();
        if (key === "q") {
          ctx.exit();
        } else if (!size) {
          return;
        } else if (key === "r" || (key === "p" && state.status !== "crashed")) {
          state = key === "r" ? createGame({ rng }) : togglePause(state);
          resetControls();
          draw(ctx);
          syncTimer(ctx);
        } else if (state.status === "running") {
          if (key === "a") steer(-1);
          else if (key === "d") steer(1);
          else if (key === "w") pulse("throttle", 8);
          else if (key === "s") pulse("brake", 8);
          else if (key === " ") pulse("boost", 10);
        }
      },
    },
  });
} finally {
  clearInterval(timer);
  if (resize) process.stdout.off("resize", resize);
}
