#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, runProbe } from "./lib/probe-core.mjs";
import {
  appendSample,
  computeSummary,
  ensureDataDir,
  readLatest,
  readSamples,
} from "./lib/history.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = __dirname;
const publicDir = path.join(root, "public");
const dataDir = path.join(root, "data");
const PORT = Number(process.env.PORT || 8788);

const rawConfig = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
const config = loadConfig(rawConfig);
const intervalMs = rawConfig.probeIntervalMs ?? 60_000;
const projectsCfgPath = path.join(root, "projects.json");
const projectsExamplePath = path.join(root, "projects.example.json");

function readProjectsCfg() {
  for (const p of [projectsCfgPath, projectsExamplePath]) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      /* try next */
    }
  }
  return {};
}

function loadProjectsMenu() {
  const cfg = {
    deskBase: "http://127.0.0.1:8765",
    deskProjectsPath: "../tts/out/projects.json",
    currentId: "pulse-bridge-heartbeat",
    extras: [],
    ...readProjectsCfg(),
  };

  const items = [];
  const seen = new Set();

  for (const ex of cfg.extras || []) {
    if (!ex?.name || !ex?.href) continue;
    const id = ex.id || ex.href;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      name: ex.name,
      href: ex.href,
      note: ex.note || null,
      source: "local",
      current: id === cfg.currentId,
    });
  }

  const deskPath = path.resolve(root, cfg.deskProjectsPath || "../tts/out/projects.json");
  try {
    if (fs.existsSync(deskPath)) {
      const desk = JSON.parse(fs.readFileSync(deskPath, "utf8"));
      const deskBase = (cfg.deskBase || "http://127.0.0.1:8765").replace(/\/$/, "");
      for (const p of desk.projects || []) {
        if (!p?.name || p.status === "parked") continue;
        if (!p.url) continue;
        const href = String(p.url).startsWith("http")
          ? p.url
          : `${deskBase}${p.url.startsWith("/") ? p.url : `/${p.url}`}`;
        const id = `desk:${p.name}`;
        if (seen.has(id) || seen.has(href)) continue;
        seen.add(id);
        seen.add(href);
        items.push({
          id,
          name: p.name,
          href,
          note: "desk",
          source: "desk",
          current: false,
        });
      }
    }
  } catch (err) {
    console.error("[projects]", err?.message || err);
  }

  return { ok: true, items, deskBase: cfg.deskBase };
}

ensureDataDir(dataDir);

let probing = false;
let lastError = null;
/** @type {Promise<object|null> | null} */
let inFlight = null;

async function tick(_force = false) {
  if (inFlight) return inFlight;
  probing = true;
  inFlight = (async () => {
    try {
      const previous = readLatest(dataDir);
      const sample = await runProbe(config, previous);
      appendSample(dataDir, sample, rawConfig.historyMaxSamples ?? 50_000);
      lastError = null;
      return sample;
    } catch (err) {
      lastError = String(err?.message || err);
      console.error("[probe]", lastError);
      return null;
    } finally {
      probing = false;
      inFlight = null;
    }
  })();
  return inFlight;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  res.end(body);
}

function sendFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": type, "cache-control": "no-cache" });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  if (p === "/api/live") {
    const force = url.searchParams.get("force") === "1";
    let latest = readLatest(dataDir);
    const age = latest?.checkedAt ? Date.now() - Date.parse(latest.checkedAt) : Infinity;
    if (force || !latest || age > intervalMs) {
      await tick(true);
      latest = readLatest(dataDir);
    }
    return sendJson(res, 200, {
      ok: true,
      probing,
      lastError,
      intervalMs,
      sample: latest,
      summary: computeSummary(dataDir),
    });
  }

  if (p === "/api/history") {
    const hours = Number(url.searchParams.get("hours") || 24);
    const sinceMs = Date.now() - hours * 3_600_000;
    return sendJson(res, 200, {
      ok: true,
      samples: readSamples(dataDir, { sinceMs, limit: 5000 }),
      summary: computeSummary(dataDir),
    });
  }

  if (p === "/api/probe" && req.method === "POST") {
    const sample = await tick(true);
    return sendJson(res, 200, { ok: !!sample, sample, summary: computeSummary(dataDir) });
  }

  if (p === "/api/projects") {
    return sendJson(res, 200, loadProjectsMenu());
  }

  let filePath = path.join(publicDir, p === "/" ? "index.html" : p);
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(publicDir, "index.html");
  }
  sendFile(res, filePath);
});

await tick(true);
setInterval(() => {
  tick(false).catch(() => {});
}, intervalMs);

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Pulse Bridge Heartbeat → http://127.0.0.1:${PORT}/`);
  console.log(`Probing every ${Math.round(intervalMs / 1000)}s · data → ${dataDir}`);
});
