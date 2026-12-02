#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, runProbe } from "./lib/probe-core.mjs";
import { appendSample, readLatest, ensureDataDir } from "./lib/history.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = __dirname;
const dataDir = path.join(root, "data");
const config = loadConfig(
  JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"))
);

ensureDataDir(dataDir);
const previous = readLatest(dataDir);
const sample = await runProbe(config, previous);
const { summary } = appendSample(dataDir, sample, 50_000);

console.log(
  JSON.stringify(
    {
      verdict: sample.verdict,
      ethHead: sample.ethHeadBlock,
      plsHead: sample.plsHeadBlock,
      bridge: sample.bridge,
      reachable: `${sample.rpc.reachable}/${sample.rpc.total}`,
      shareLine: sample.shareLine,
      bridgeUptime24h: summary.chainUptime.h24,
    },
    null,
    2
  )
);
