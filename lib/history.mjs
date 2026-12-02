import fs from "node:fs";
import path from "node:path";

export function historyPaths(dataDir) {
  return {
    jsonl: path.join(dataDir, "history.jsonl"),
    latest: path.join(dataDir, "latest.json"),
    summary: path.join(dataDir, "summary.json"),
  };
}

export function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
}

export function readLatest(dataDir) {
  const { latest } = historyPaths(dataDir);
  if (!fs.existsSync(latest)) return null;
  try {
    return JSON.parse(fs.readFileSync(latest, "utf8"));
  } catch {
    return null;
  }
}

export function appendSample(dataDir, sample, maxSamples = 50_000) {
  ensureDataDir(dataDir);
  const { jsonl, latest } = historyPaths(dataDir);
  const compact = {
    at: sample.checkedAt,
    verdict: sample.verdict,
    headBlock: sample.headBlock,
    reachable: sample.rpc.reachable ?? sample.rpc.healthy,
    healthy: sample.rpc.healthy,
    total: sample.rpc.total,
    medianLatencyMs: medianLatency(sample.rpc.endpoints),
  };
  fs.appendFileSync(jsonl, JSON.stringify(compact) + "\n", "utf8");
  fs.writeFileSync(latest, JSON.stringify(sample, null, 2), "utf8");
  pruneJsonl(jsonl, maxSamples);
  const summary = computeSummary(dataDir);
  fs.writeFileSync(historyPaths(dataDir).summary, JSON.stringify(summary, null, 2), "utf8");
  return { compact, summary };
}

function medianLatency(endpoints) {
  const xs = (endpoints || [])
    .filter((e) => (e.reachable || e.healthy) && typeof e.latencyMs === "number")
    .map((e) => e.latencyMs)
    .sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : Math.round((xs[mid - 1] + xs[mid]) / 2);
}

function pruneJsonl(file, maxSamples) {
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (lines.length <= maxSamples) return;
  const keep = lines.slice(lines.length - maxSamples);
  fs.writeFileSync(file, keep.join("\n") + "\n", "utf8");
}

export function readSamples(dataDir, { sinceMs = null, limit = 2000 } = {}) {
  const { jsonl } = historyPaths(dataDir);
  if (!fs.existsSync(jsonl)) return [];
  const lines = fs.readFileSync(jsonl, "utf8").split("\n").filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (sinceMs != null) {
        const t = Date.parse(row.at);
        if (!Number.isFinite(t) || t < sinceMs) continue;
      }
      out.push(row);
    } catch {
      /* skip bad line */
    }
  }
  return out.reverse();
}

function uptimePct(samples, windowMs) {
  const cutoff = Date.now() - windowMs;
  const inWin = samples.filter((s) => {
    const t = Date.parse(s.at);
    return Number.isFinite(t) && t >= cutoff;
  });
  if (!inWin.length) return null;
  // Chain "up" = UP or DEGRADED (gateway flake ≠ chain down)
  const ok = inWin.filter((s) => s.verdict === "UP" || s.verdict === "DEGRADED").length;
  return Math.round((ok / inWin.length) * 10000) / 100;
}

function gatewayPct(samples, windowMs) {
  const cutoff = Date.now() - windowMs;
  const inWin = samples.filter((s) => {
    const t = Date.parse(s.at);
    return Number.isFinite(t) && t >= cutoff && s.total > 0;
  });
  if (!inWin.length) return null;
  const ratios = inWin.map((s) => (s.reachable ?? s.healthy) / s.total);
  const avg = ratios.reduce((a, b) => a + b, 0) / ratios.length;
  return Math.round(avg * 10000) / 100;
}

export function computeSummary(dataDir) {
  const samples = readSamples(dataDir, { limit: 50_000 });
  const day = 86_400_000;
  return {
    sampleCount: samples.length,
    firstAt: samples[0]?.at ?? null,
    lastAt: samples[samples.length - 1]?.at ?? null,
    chainUptime: {
      h24: uptimePct(samples, day),
      d7: uptimePct(samples, 7 * day),
      d30: uptimePct(samples, 30 * day),
    },
    avgGatewayHealth: {
      h24: gatewayPct(samples, day),
      d7: gatewayPct(samples, 7 * day),
      d30: gatewayPct(samples, 30 * day),
    },
    recent: samples.slice(-96),
  };
}
