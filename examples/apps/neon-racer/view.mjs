export const CANVAS_WIDTH = 192;
export const CANVAS_HEIGHT = 108;

const HORIZON = 30;
const VIEW_DISTANCE = 520;
const NEAR_ROAD_HALF = 80;
const COLORS = {
  sky: "#04060f",
  haze: "#101426",
  horizon: "#293457",
  groundA: "#070c14",
  groundB: "#0a101b",
  roadA: "#293043",
  roadB: "#2e3549",
  shoulderPink: "#551a46",
  shoulderCyan: "#104653",
  cyan: "#19e6ff",
  pink: "#ff3d9a",
  lane: "#f5f7ff",
  dark: "#080b14",
  glass: "#111d31",
  glassLight: "#294a68",
  white: "#f2f5ff",
  red: "#ff454f",
  player: "#00cfe8",
};

const BUILDINGS = Array.from({ length: 32 }, (_, index) => ({
  x: index * 6 - 4,
  width: 5 + ((index * 7) % 8),
  height: 7 + ((index * 11) % 23),
  color: index % 2 === 0 ? "#1b243d" : "#222b48",
  neon: index % 3 === 0 ? COLORS.pink : COLORS.cyan,
}));

const curve = (distance) => Math.sin(distance / 130) * 20 + Math.sin(distance / 310) * 12;

function roadGeometry(state, depth, t) {
  return {
    t,
    halfWidth: 2 + (NEAR_ROAD_HALF - 2) * t * t,
    center:
      CANVAS_WIDTH / 2 + (curve(state.distance + depth) - curve(state.distance)) * (1 - t * 0.35),
    y: HORIZON + t * (CANVAS_HEIGHT - HORIZON),
  };
}

export function racerSize(columns, rows) {
  if (columns < 64 || rows < 20) return null;
  // Narrow terminals wrap the HUD and controls onto extra rows.
  const interfaceRows = columns >= 80 ? 8 : 11;
  return {
    width: Math.min(columns, CANVAS_WIDTH),
    height: Math.min(2 * (rows - interfaceRows), CANVAS_HEIGHT),
  };
}

export function racerDocument(template, size) {
  if (!size) return "<p>Resize to 64 columns × 20 rows to race. Q quits.</p>";
  return template
    .replace(`width="${CANVAS_WIDTH}"`, `width="${size.width}"`)
    .replace(`height="${CANVAS_HEIGHT}"`, `height="${size.height}"`);
}

export function racerView(state, size = { width: CANVAS_WIDTH, height: CANVAS_HEIGHT }) {
  const operations = [{ op: "clear" }];
  const scaleX = size.width / CANVAS_WIDTH;
  const scaleY = size.height / CANVAS_HEIGHT;
  const rect = (x, y, width, height) => {
    if (scaleX !== 1 || scaleY !== 1) {
      const left = Math.floor(x * scaleX);
      const top = Math.floor(y * scaleY);
      width = Math.max(1, Math.floor((x + width) * scaleX) - left);
      height = Math.max(1, Math.floor((y + height) * scaleY) - top);
      x = left;
      y = top;
    }
    operations.push({ op: "fillRect", x, y, width, height });
  };
  const color = (value) => operations.push({ op: "fillStyle", color: value });
  const shade = (value, factor) => {
    const channels = [1, 3, 5].map((offset) =>
      Math.round(Number.parseInt(value.slice(offset, offset + 2), 16) * factor),
    );
    return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  };
  const trapezoid = (x, y, topWidth, bottomWidth, height, fill, highlight) => {
    for (let row = 0; row < height; row += 1) {
      const width = topWidth + ((bottomWidth - topWidth) * (row + 1)) / height;
      color(row === 0 && highlight ? highlight : fill);
      rect(x - width / 2, y + row, width, 1);
    }
  };

  function drawVehicle(
    x,
    baseY,
    vehicleWidth,
    vehicleHeight,
    bodyColor,
    player = false,
    variant = "coupe",
  ) {
    const width = Math.max(2, Math.round(vehicleWidth));
    const height = Math.max(2, Math.round(vehicleHeight));
    if (width < 8) {
      color("#070910");
      rect(x - width / 2 - 1, baseY - height, width + 2, height + 1);
      color(bodyColor);
      rect(x - width / 2, baseY - height, width, height);
      color(COLORS.red);
      rect(x - width / 2, baseY - 1, 1, 1);
      rect(x + width / 2 - 1, baseY - 1, 1, 1);
      return;
    }

    const van = variant === "van";
    const muscle = variant === "muscle";
    const bodyY = Math.round(baseY - height * (van ? 0.62 : 0.7));
    const bodyHeight = Math.max(3, Math.round(height * (van ? 0.58 : 0.64)));
    const cabinHeight = Math.max(3, Math.round(height * (van ? 0.58 : 0.4)));
    const cabinTop = Math.round(baseY - height - (van ? 1 : 0));
    const sideShade = shade(bodyColor, 0.58);
    const midShade = shade(bodyColor, 0.78);
    color("#02040a");
    rect(x - width * 0.62, baseY - height * 0.16, width * 1.24, Math.max(2, height * 0.24));

    const podWidth = Math.max(2, Math.round(width * 0.14));
    const podHeight = Math.max(3, Math.round(height * 0.52));
    color(COLORS.dark);
    rect(x - width * 0.58, bodyY + 1, podWidth, podHeight);
    rect(x + width * 0.58 - podWidth, bodyY + 1, podWidth, podHeight);
    if (width >= 14) {
      color(player ? COLORS.cyan : "#59647a");
      rect(x - width * 0.58, bodyY + podHeight * 0.45, podWidth, Math.max(1, height * 0.12));
      rect(
        x + width * 0.58 - podWidth,
        bodyY + podHeight * 0.45,
        podWidth,
        Math.max(1, height * 0.12),
      );
    }

    trapezoid(x, bodyY, width * (muscle ? 0.8 : 0.62), width, bodyHeight, midShade, bodyColor);
    trapezoid(
      x,
      cabinTop,
      width * (van ? 0.66 : 0.32),
      width * (van ? 0.82 : 0.62),
      cabinHeight,
      COLORS.glass,
      COLORS.glassLight,
    );
    color(bodyColor);
    rect(x - width * (van ? 0.35 : 0.18), cabinTop - 1, width * (van ? 0.7 : 0.36), 1);
    if (width >= 18) {
      color("#080e1b");
      rect(x, cabinTop + 2, 1, Math.max(1, cabinHeight - 3));
      color(COLORS.glassLight);
      rect(x - width * 0.22, cabinTop + 2, width * 0.16, 1);
    }

    color(sideShade);
    rect(x - width * 0.5, baseY - height * 0.3, width, Math.max(2, height * 0.18));
    color(bodyColor);
    rect(x - width * 0.46, baseY - height * 0.34, width * 0.92, Math.max(1, height * 0.1));
    color("#070a12");
    rect(x - width * 0.48, baseY - height * 0.12, width * 0.96, Math.max(1, height * 0.1));

    const lightWidth = Math.max(2, Math.round(width * (muscle ? 0.3 : 0.23)));
    const lightHeight = Math.max(1, Math.round(height * 0.09));
    const lightY = Math.round(baseY - height * 0.37);
    color(COLORS.red);
    rect(x - width * 0.43, lightY, lightWidth, lightHeight);
    rect(x + width * 0.43 - lightWidth, lightY, lightWidth, lightHeight);
    if (width >= 16) {
      color("#ffb0b8");
      rect(x - width * 0.43, lightY, lightWidth, 1);
      rect(x + width * 0.43 - lightWidth, lightY, lightWidth, 1);
    }
    if (width >= 12) {
      color(COLORS.white);
      rect(x - 2, baseY - height * 0.25, 4, Math.max(1, height * 0.08));
    }

    if (player || muscle) {
      const wingWidth = width * (player ? 1.18 : 1.04);
      color(COLORS.dark);
      rect(x - width * 0.34, cabinTop - 2, 2, 5);
      rect(x + width * 0.34 - 2, cabinTop - 2, 2, 5);
      color(player ? COLORS.cyan : bodyColor);
      rect(x - wingWidth / 2, cabinTop - 3, wingWidth, 2);
      color(sideShade);
      rect(x - wingWidth / 2, cabinTop - 1, wingWidth, 1);
    }

    if (player) {
      color(COLORS.white);
      rect(x - width * 0.045, bodyY, width * 0.09, bodyHeight);
      rect(x - width * 0.045, cabinTop - 1, width * 0.09, 2);
      color(COLORS.cyan);
      rect(x - width * 0.48, baseY + 1, width * 0.96, 2);
      rect(x - width * 0.6, bodyY + podHeight, podWidth, 2);
      rect(x + width * 0.6 - podWidth, bodyY + podHeight, podWidth, 2);
      if (state.boosting) {
        color(COLORS.cyan);
        rect(x - width * 0.3, baseY - 1, width * 0.16, 6);
        rect(x + width * 0.14, baseY - 1, width * 0.16, 6);
        color(COLORS.white);
        rect(x - width * 0.3, baseY - 1, width * 0.16, 2);
        rect(x + width * 0.14, baseY - 1, width * 0.16, 2);
      }
    }
  }

  color(COLORS.sky);
  rect(0, 0, CANVAS_WIDTH, HORIZON);
  color(COLORS.haze);
  rect(0, 12, CANVAS_WIDTH, HORIZON - 12);
  for (let index = 0; index < 32; index += 1) {
    color(index % 4 === 0 ? "#858da9" : "#505a7a");
    rect((index * 47 + 11) % CANVAS_WIDTH, (index * 13) % 24, 1, 1);
  }

  for (let buildingIndex = 0; buildingIndex < BUILDINGS.length; buildingIndex += 1) {
    const building = BUILDINGS[buildingIndex];
    const y = HORIZON - building.height;
    color(building.color);
    rect(building.x, y, building.width, building.height);
    color(building.neon);
    rect(building.x, y, building.width, 1);
    if (building.height > 20) rect(building.x + building.width / 2, y - 3, 1, 3);
    for (let row = 3; row < building.height - 1; row += 3) {
      for (let column = 2; column < building.width - 1; column += 3) {
        if ((buildingIndex + row + column) % 4 !== 0) rect(building.x + column, y + row, 2, 1);
      }
    }
  }
  color(COLORS.horizon);
  rect(0, HORIZON - 1, CANVAS_WIDTH, 1);

  for (let y = HORIZON; y < CANVAS_HEIGHT; y += 1) {
    const t = (y - HORIZON) / (CANVAS_HEIGHT - HORIZON);
    const depth = VIEW_DISTANCE * (1 - t) ** 2;
    const { center, halfWidth } = roadGeometry(state, depth, t);
    const alternating = Math.floor((state.distance + depth) / 12) % 2 === 0;
    const shoulderWidth = 1 + 5 * t;
    const edgeWidth = Math.max(1, Math.round(t * 3));
    color(alternating ? COLORS.groundA : COLORS.groundB);
    rect(0, y, CANVAS_WIDTH, 1);
    color(alternating ? COLORS.pink : COLORS.shoulderPink);
    rect(center - halfWidth - shoulderWidth, y, shoulderWidth, 1);
    color(alternating ? COLORS.cyan : COLORS.shoulderCyan);
    rect(center + halfWidth, y, shoulderWidth, 1);
    color(alternating ? COLORS.roadA : COLORS.roadB);
    rect(center - halfWidth, y, halfWidth * 2, 1);
    color(COLORS.pink);
    rect(center - halfWidth - edgeWidth, y, edgeWidth, 1);
    color(COLORS.cyan);
    rect(center + halfWidth, y, edgeWidth, 1);

    if (Math.floor((state.distance + depth) / 10) % 2 === 0) {
      color(COLORS.lane);
      const markerWidth = Math.max(1, Math.round(t * 3));
      rect(center - halfWidth / 3 - markerWidth / 2, y, markerWidth, 1);
      rect(center + halfWidth / 3 - markerWidth / 2, y, markerWidth, 1);
    }
  }

  const firstMarker = Math.ceil(state.distance / 36) * 36;
  for (let world = firstMarker + VIEW_DISTANCE; world > firstMarker; world -= 36) {
    const depth = world - state.distance;
    if (depth <= 2 || depth >= VIEW_DISTANCE) continue;
    const t = 1 - Math.sqrt(depth / VIEW_DISTANCE);
    const { center, halfWidth, y } = roadGeometry(state, depth, t);
    const poleHeight = Math.max(1, Math.round(2 + t * 14));
    const poleWidth = Math.max(1, Math.round(t * 2));
    const left = Math.round(center - halfWidth - 5 - t * 6);
    const right = Math.round(center + halfWidth + 5 + t * 6);
    color("#38415a");
    rect(left, y - poleHeight, poleWidth, poleHeight);
    rect(right, y - poleHeight, poleWidth, poleHeight);
    color(COLORS.pink);
    rect(left, y - poleHeight, 2 + t * 4, Math.max(1, t * 2));
    color(COLORS.cyan);
    rect(right - 2 - t * 4, y - poleHeight, 2 + t * 4, Math.max(1, t * 2));
  }

  const visibleTraffic = state.traffic
    .filter((vehicle) => vehicle.distance >= state.distance)
    .filter((vehicle) => vehicle.distance - state.distance < VIEW_DISTANCE)
    .sort((a, b) => b.distance - a.distance);
  for (const vehicle of visibleTraffic) {
    const depth = vehicle.distance - state.distance;
    const t = 1 - Math.sqrt(depth / VIEW_DISTANCE);
    const { center, halfWidth, y } = roadGeometry(state, depth, t);
    const x = center + vehicle.x * halfWidth * 0.75;
    const variant = vehicle.id % 5 === 0 ? "van" : vehicle.id % 2 === 0 ? "muscle" : "coupe";
    const widthScale = variant === "muscle" ? 1.14 : variant === "van" ? 1.04 : 0.94;
    const heightScale = variant === "van" ? 1.3 : variant === "coupe" ? 0.88 : 1;
    drawVehicle(
      x,
      Math.round(y),
      (2 + 26 * t) * widthScale,
      (2 + 15 * t) * heightScale,
      vehicle.color,
      false,
      variant,
    );
  }

  if (state.boosting) {
    for (let index = 0; index < 16; index += 1) {
      const y = HORIZON + 10 + ((index * 23 + Math.floor(state.distance * 2)) % 60);
      const left = index % 2 === 0;
      const x = left ? (index * 5) % 15 : CANVAS_WIDTH - 1 - ((index * 7) % 15);
      color(index % 4 === 0 ? COLORS.white : COLORS.cyan);
      rect(x, y, 1, 3 + (index % 3));
    }
  }

  const carX = CANVAS_WIDTH / 2 + state.playerX * NEAR_ROAD_HALF * 0.75;
  drawVehicle(carX, CANVAS_HEIGHT - 9, 34, 20, COLORS.player, true);

  const status =
    state.status === "paused"
      ? "Paused"
      : state.status === "crashed"
        ? "Wrecked"
        : state.message || `Combo x${state.combo}`;
  return {
    speed: String(Math.round(state.speed)).padStart(3, "0"),
    score: String(Math.floor(state.score)).padStart(6, "0"),
    boost: `${Math.round(state.boost)}%`,
    status,
    operations,
  };
}
