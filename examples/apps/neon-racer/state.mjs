export const LANES = Object.freeze([-0.66, 0, 0.66]);
export const MAX_SPEED = 280;
export const BOOST_SPEED = 360;

const VEHICLE_COLORS = ["#ffb627", "#ff5c5c", "#b388ff", "#70e000", "#ff7b42"];
const INITIAL_TRAFFIC = [70, 125, 185, 250, 325];

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));

function createVehicle(id, distance, rng, laneIndex) {
  const lane = laneIndex ?? Math.floor(rng() * LANES.length);
  return {
    id,
    x: LANES[lane],
    distance,
    speed: 70 + Math.floor(rng() * 80),
    color: VEHICLE_COLORS[Math.floor(rng() * VEHICLE_COLORS.length)],
  };
}

export function createRng(seed = 0x4e454f4e) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

export function createGame({ rng = Math.random } = {}) {
  return {
    status: "running",
    playerX: 0,
    speed: 90,
    distance: 0,
    score: 0,
    boost: 100,
    boosting: false,
    combo: 1,
    elapsed: 0,
    message: "",
    messageTime: 0,
    traffic: INITIAL_TRAFFIC.map((distance, index) =>
      createVehicle(index + 1, distance, rng, index % LANES.length),
    ),
    nextVehicleId: INITIAL_TRAFFIC.length + 1,
  };
}

export function togglePause(state) {
  if (state.status === "running") return { ...state, status: "paused", boosting: false };
  if (state.status === "paused") return { ...state, status: "running" };
  return state;
}

function addTraffic(state, rng) {
  const traffic = [...state.traffic];
  let nextVehicleId = state.nextVehicleId;
  while (traffic.length < 8) {
    const farthest = Math.max(state.distance + 180, ...traffic.map((vehicle) => vehicle.distance));
    const distance = farthest + 55 + rng() * 55;
    traffic.push(createVehicle(nextVehicleId, distance, rng));
    nextVehicleId += 1;
  }
  return { traffic, nextVehicleId };
}

export function stepGame(state, input = {}, rng = Math.random, dt = 0.05) {
  if (state.status !== "running") return state;
  const deltaTime = clamp(dt, 0, 0.1);
  if (deltaTime === 0) return state;

  const steer = clamp(input.steer ?? 0, -1, 1);
  const wasOffRoad = Math.abs(state.playerX) > 0.94;
  const boosting = Boolean(input.boost) && state.boost > 0 && !input.brake && !wasOffRoad;
  const topSpeed = wasOffRoad ? 110 : boosting ? BOOST_SPEED : MAX_SPEED;
  let acceleration = input.brake ? -175 : boosting ? 115 : input.throttle ? 82 : -22;
  if (state.speed > topSpeed) acceleration = Math.min(acceleration, -105);

  const speed = clamp(state.speed + acceleration * deltaTime, 0, BOOST_SPEED);
  const playerX = clamp(state.playerX + steer * deltaTime * (0.8 + state.speed / 140), -1.25, 1.25);
  const offRoad = Math.abs(playerX) > 0.94;
  const travel = (speed / 3.6) * deltaTime;
  const distance = state.distance + travel;
  const boost = clamp(state.boost + (boosting ? -28 : 9) * deltaTime, 0, 100);

  let crashed = false;
  let nearMisses = 0;
  let combo = offRoad ? 1 : state.combo;
  let bonus = 0;
  const traffic = state.traffic.map((vehicle) => {
    const moved = {
      ...vehicle,
      distance: vehicle.distance + (vehicle.speed / 3.6) * deltaTime,
    };
    const lateralDistance = Math.abs(moved.x - playerX);
    const wasAhead = vehicle.distance >= state.distance;
    const gap = moved.distance - distance;
    if (wasAhead && gap < 4.5 && lateralDistance < 0.28) {
      crashed = true;
      // Keep the vehicle visible in the impact frame even if this tick crossed it.
      moved.distance = Math.max(distance, moved.distance);
    } else if (wasAhead && gap < 0 && lateralDistance < 0.62) {
      nearMisses += 1;
      bonus += 100 * combo;
      combo = Math.min(8, combo + 1);
    }
    return moved;
  });

  let message = state.message;
  let messageTime = Math.max(0, state.messageTime - deltaTime);
  if (messageTime === 0) message = "";
  if (nearMisses > 0) {
    message = `NEAR MISS +${bonus}`;
    messageTime = 1.2;
  } else if (offRoad) {
    message = "OFF ROAD";
    messageTime = 0.2;
  } else if (boosting && !state.boosting) {
    message = "OVERDRIVE";
    messageTime = 0.8;
  }

  const next = {
    ...state,
    playerX,
    speed: crashed ? 0 : speed,
    distance,
    score: state.score + travel * (boosting ? 2 : 1) + bonus,
    boost,
    boosting,
    combo,
    elapsed: state.elapsed + deltaTime,
    message,
    messageTime,
    traffic: traffic.filter(
      (vehicle) => vehicle.distance >= distance && vehicle.distance < distance + 600,
    ),
    status: crashed ? "crashed" : "running",
  };
  if (crashed) {
    return { ...next, boosting: false, message: "CRITICAL IMPACT", messageTime: 0 };
  }
  return { ...next, ...addTraffic(next, rng) };
}
