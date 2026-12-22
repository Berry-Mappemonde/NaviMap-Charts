import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const base = (process.env.NAVIMAP_LIVE_MAP_URL || "http://127.0.0.1:5173").replace(/\/$/, "");
const delayIndex = process.argv.indexOf("--delay");
const delay = delayIndex >= 0 ? Number(process.argv[delayIndex + 1]) : 900;
const startDelayIndex = process.argv.indexOf("--start-delay");
const startDelay = startDelayIndex >= 0 ? Number(process.argv[startDelayIndex + 1]) : 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TOKEN_FILE = fileURLToPath(new URL("../.live-token", import.meta.url));

function resolveToken() {
  const fromEnv = process.env.NAVIMAP_LIVE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(TOKEN_FILE)) {
    const token = readFileSync(TOKEN_FILE, "utf8").trim();
    if (token) return token;
  }
  throw new Error(
    "Jeton live manquant. Démarrez `npm run live` (écrit client/.live-token) ou exportez NAVIMAP_LIVE_TOKEN.",
  );
}

const token = resolveToken();
const writeHeaders = {
  "content-type": "application/json",
  authorization: `Bearer ${token}`,
};

async function post(event) {
  const response = await fetch(`${base}/api/events`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new Error(`hub live : HTTP ${response.status} ${await response.text()}`);
  await sleep(delay);
}

const geojson = (features) => ({ type: "FeatureCollection", features });
const polygon = (coordinates, properties = {}) => ({
  type: "Feature",
  properties,
  geometry: { type: "Polygon", coordinates: [coordinates] },
});
const line = (coordinates, properties = {}) => ({
  type: "Feature",
  properties,
  geometry: { type: "LineString", coordinates },
});

const reset = await fetch(`${base}/api/reset`, { method: "POST", headers: writeHeaders });
if (!reset.ok) throw new Error(`hub live : HTTP ${reset.status} ${await reset.text()}`);
await sleep(startDelay);
await post({
  type: "status",
  pipeline: "charts",
  phase: "tiles",
  message: "Connexion au lot de tuiles nautiques…",
  progress: 0.12,
});
await post({
  type: "layer",
  pipeline: "charts",
  layer: {
    id: "charts-nautical-tiles",
    title: "Tuiles nautiques OpenSeaMap",
    group: "charts",
    kind: "raster",
    tiles: ["https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png"],
    tileSize: 256,
    attribution: "© OpenSeaMap contributors · ODbL",
    style: { opacity: 0.95 },
  },
});
await post({
  type: "status",
  pipeline: "charts",
  phase: "enc",
  message: "Emprise ENC pilote indexée",
  progress: 0.35,
});
await post({
  type: "layer",
  pipeline: "charts",
  layer: {
    id: "charts-enc-extent",
    title: "Emprise ENC pilote",
    group: "charts",
    kind: "geojson",
    data: geojson([
      polygon([
        [8.69, 42.51], [8.83, 42.51], [8.83, 42.61],
        [8.69, 42.61], [8.69, 42.51],
      ], { cell: "NAVIMAP-DEMO-01", status: "prototype" }),
    ]),
    style: { color: "#ffd75e", fillColor: "#d7b738", opacity: 0.15, lineWidth: 2.5 },
    bounds: [8.69, 42.51, 8.83, 42.61],
  },
});
await post({
  type: "status",
  pipeline: "charts",
  phase: "bathymetry",
  message: "Courbes bathymétriques reçues",
  progress: 0.72,
});
await post({
  type: "layer",
  pipeline: "charts",
  layer: {
    id: "charts-bathymetry",
    title: "Bathymétrie · isobathes",
    group: "charts",
    kind: "geojson",
    data: geojson([
      line([[8.705, 42.55], [8.72, 42.535], [8.76, 42.53], [8.80, 42.545], [8.815, 42.565]], { depth: 5 }),
      line([[8.698, 42.542], [8.72, 42.522], [8.77, 42.518], [8.812, 42.54], [8.822, 42.58]], { depth: 10 }),
      line([[8.7, 42.59], [8.73, 42.602], [8.78, 42.604], [8.815, 42.59]], { depth: 15 }),
    ]),
    style: { color: "#48a9dc", opacity: 0.82, lineWidth: 1.7 },
  },
});
await post({
  type: "status",
  pipeline: "charts",
  phase: "ready",
  message: "Charts synchronisé · attente de Ground et Satellites",
  progress: 1,
});

console.log("Couches Charts publiées dans NaviMaps Live.");
