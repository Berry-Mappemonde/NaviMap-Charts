import { createHash, timingSafeEqual } from "node:crypto";
import { LiveState } from "./live-state.mjs";

const JSON_LIMIT = 12 * 1024 * 1024;
export const LIVE_TOKEN_COOKIE = "navimap_live_token";

function sendJson(response, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(body);
}

function readCookie(request, name) {
  const header = request.headers.cookie;
  if (!header) return "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function readProvidedToken(request) {
  const auth = request.headers.authorization || "";
  if (auth.startsWith("Bearer ")) return auth.slice("Bearer ".length).trim();
  const header = request.headers["x-navimap-token"];
  if (typeof header === "string" && header.trim()) return header.trim();
  return readCookie(request, LIVE_TOKEN_COOKIE);
}

function tokensMatch(provided, expected) {
  if (typeof provided !== "string" || !provided || !expected) return false;
  const left = createHash("sha256").update(provided).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > JSON_LIMIT) {
      const error = new Error("corps JSON trop volumineux");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("JSON invalide");
    error.status = 400;
    throw error;
  }
}

function writeSse(response, event, payload, id = null) {
  if (id != null) response.write(`id: ${id}\n`);
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export class LiveHub {
  constructor({ state = new LiveState(), heartbeatMs = 15_000, token = process.env.NAVIMAP_LIVE_TOKEN } = {}) {
    const resolved = typeof token === "string" ? token.trim() : "";
    if (!resolved) {
      throw new Error("NAVIMAP_LIVE_TOKEN (ou LiveHub({ token })) est requis pour les POST");
    }
    this.token = resolved;
    this.state = state;
    this.clients = new Set();
    this.replayTimers = new Set();
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) client.write(": heartbeat\n\n");
    }, heartbeatMs);
    this.heartbeat.unref?.();
  }

  cookieHeader() {
    return `${LIVE_TOKEN_COOKIE}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`;
  }

  allowWrite(request, response) {
    if (tokensMatch(readProvidedToken(request), this.token)) return true;
    request.resume();
    sendJson(response, 401, { accepted: false, error: "jeton local requis" });
    return false;
  }

  async handle(request, response) {
    const url = new URL(request.url, "http://localhost");
    if (!url.pathname.startsWith("/api/")) return false;

    const sessionHeaders = { "set-cookie": this.cookieHeader() };

    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, {
        ok: true,
        clients: this.clients.size,
        seq: this.state.seq,
      }, sessionHeaders);
      return true;
    }

    if (request.method === "GET" && url.pathname === "/api/state") {
      sendJson(response, 200, this.state.snapshot(), sessionHeaders);
      return true;
    }

    if (request.method === "GET" && url.pathname === "/api/events") {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "set-cookie": this.cookieHeader(),
      });
      response.flushHeaders?.();
      writeSse(response, "snapshot", this.state.snapshot(), this.state.seq);
      this.clients.add(response);
      request.on("close", () => this.clients.delete(response));
      return true;
    }

    if (request.method === "POST" && url.pathname === "/api/events") {
      if (!this.allowWrite(request, response)) return true;
      try {
        const event = this.state.apply(await readJson(request));
        this.broadcast(event);
        sendJson(response, 202, { accepted: true, id: event.id });
      } catch (error) {
        sendJson(response, error.status || 422, { accepted: false, error: error.message });
      }
      return true;
    }

    if (request.method === "POST" && url.pathname === "/api/reset") {
      if (!this.allowWrite(request, response)) return true;
      const event = this.state.apply({ type: "reset", pipeline: "charts" });
      this.broadcast(event);
      sendJson(response, 202, { accepted: true, id: event.id });
      return true;
    }

    if (request.method === "POST" && url.pathname === "/api/replay") {
      if (!this.allowWrite(request, response)) return true;
      const requested = Number(url.searchParams.get("interval") || 650);
      const interval = Math.max(200, Math.min(3_000, Number.isFinite(requested) ? requested : 650));
      const count = this.replay(interval);
      sendJson(response, 202, { accepted: true, events: count, interval });
      return true;
    }

    sendJson(response, 404, { error: "route API inconnue" });
    return true;
  }

  broadcast(event) {
    for (const client of this.clients) writeSse(client, event.type, event, event.id);
  }

  replay(interval) {
    for (const timer of this.replayTimers) clearTimeout(timer);
    this.replayTimers.clear();
    const snapshot = this.state.snapshot();
    const queue = [];
    for (const pipeline of ["charts", "ground", "satellites"]) {
      const status = snapshot.statuses.find((item) => item.pipeline === pipeline);
      if (status) {
        queue.push({
          type: "status",
          pipeline,
          phase: status.phase,
          message: status.message,
          progress: status.progress,
        });
      }
      for (const layer of snapshot.layers.filter((item) => item.group === pipeline)) {
        queue.push({ type: "layer", action: "upsert", pipeline, layer });
      }
    }
    const reset = this.state.apply({ type: "reset", pipeline: "charts" });
    this.broadcast(reset);
    queue.forEach((raw, index) => {
      const timer = setTimeout(() => {
        this.replayTimers.delete(timer);
        const event = this.state.apply(raw);
        this.broadcast(event);
      }, 500 + index * interval);
      this.replayTimers.add(timer);
    });
    return queue.length;
  }

  close() {
    clearInterval(this.heartbeat);
    for (const timer of this.replayTimers) clearTimeout(timer);
    this.replayTimers.clear();
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}
