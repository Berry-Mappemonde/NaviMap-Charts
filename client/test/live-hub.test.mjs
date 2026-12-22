import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { LiveHub } from "../server/live-hub.mjs";

const TOKEN = "test-live-token";

async function withHub(run) {
  const hub = new LiveHub({ heartbeatMs: 60_000, token: TOKEN });
  const server = createServer(async (request, response) => {
    if (!(await hub.handle(request, response))) {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`, hub);
  } finally {
    hub.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

function writeHeaders(token = TOKEN) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
}

test("accepte un événement authentifié et l'expose dans l'état", async () => {
  await withHub(async (base) => {
    const accepted = await fetch(`${base}/api/events`, {
      method: "POST",
      headers: writeHeaders(),
      body: JSON.stringify({
        type: "status",
        pipeline: "charts",
        phase: "tiles",
        message: "Tuiles prêtes",
        progress: 0.8,
      }),
    });
    assert.equal(accepted.status, 202);
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.seq, 1);
    assert.equal(state.statuses[0].message, "Tuiles prêtes");
  });
});

test("refuse les POST d'écriture sans jeton ou avec un jeton invalide", async () => {
  await withHub(async (base) => {
    const missing = await fetch(`${base}/api/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "status",
        pipeline: "charts",
        phase: "tiles",
        message: "sans jeton",
      }),
    });
    assert.equal(missing.status, 401);

    const wrong = await fetch(`${base}/api/reset`, {
      method: "POST",
      headers: writeHeaders("not-the-token"),
    });
    assert.equal(wrong.status, 401);

    const replay = await fetch(`${base}/api/replay`, { method: "POST" });
    assert.equal(replay.status, 401);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.seq, 0);
  });
});

test("n'émet pas de CORS wildcard", async () => {
  await withHub(async (base) => {
    const preflight = await fetch(`${base}/api/events`, { method: "OPTIONS" });
    assert.equal(preflight.status, 404);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);

    const get = await fetch(`${base}/api/health`);
    assert.equal(get.headers.get("access-control-allow-origin"), null);

    const posted = await fetch(`${base}/api/events`, {
      method: "POST",
      headers: writeHeaders(),
      body: JSON.stringify({
        type: "status",
        pipeline: "charts",
        phase: "tiles",
        message: "ok",
      }),
    });
    assert.equal(posted.headers.get("access-control-allow-origin"), null);
  });
});

test("ouvre un flux SSE avec un instantané", async () => {
  await withHub(async (base) => {
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events`, { signal: controller.signal });
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const { value } = await response.body.getReader().read();
    const frame = new TextDecoder().decode(value);
    assert.match(frame, /event: snapshot/);
    assert.match(frame, /"layers":\[\]/);
    controller.abort();
  });
});

test("rejoue l'état courant comme une suite d'événements", async () => {
  const hub = new LiveHub({ heartbeatMs: 60_000, token: TOKEN });
  hub.state.apply({
    type: "status",
    pipeline: "ground",
    phase: "complete",
    message: "Ground prêt",
    progress: 1,
  });
  hub.state.apply({
    type: "layer",
    pipeline: "ground",
    layer: {
      id: "ground-demo",
      title: "Ground",
      kind: "geojson",
      data: { type: "FeatureCollection", features: [] },
    },
  });
  assert.equal(hub.replay(5), 2);
  assert.equal(hub.state.snapshot().layers.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 530));
  assert.equal(hub.state.snapshot().statuses[0].message, "Ground prêt");
  assert.equal(hub.state.snapshot().layers[0].id, "ground-demo");
  hub.close();
});
