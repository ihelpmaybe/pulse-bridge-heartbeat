# Pulse Bridge Heartbeat

Uptime board for the official **PulseChain ↔ Ethereum OmniBridge**.

When someone says “the bridge is down,” this checks whether the **contracts** are answering vs a flaky public RPC or a dead website.

Zero dependencies. Node 18+. Sibling of [pulse-heartbeat](https://github.com/ihelpmaybe/pulse-heartbeat) (chain RPC board).

## Verdicts

| Signal | Meaning |
|---|---|
| **UP** | ETH + Pulse validator contracts return a valid set (`requiredSignatures` + `validatorList`) |
| **DEGRADED** | One side’s contracts OK; the other unread (often RPC flake) |
| **DOWN** | Neither side’s bridge contracts readable from probed RPCs |

Bridge uptime % counts **UP + DEGRADED** as alive. The official website check is a **side signal** only — it never marks the bridge down by itself.

## What it reads

- Dual-chain public RPCs (Ethereum + PulseChain)
- OmniBridge `validatorList()` + `requiredSignatures()` on both validator proxies
- AMB `isInitialized()` when reachable
- Optional HEAD of `bridge.pulsechain.com`

Not a transfer tracker (see 369 Scanner). Not the private corridor viz (`pls-eth-viz`).

## Live

- GitHub Pages: https://ihelpmaybe.github.io/pulse-bridge-heartbeat/
- Repo: https://github.com/ihelpmaybe/pulse-bridge-heartbeat
- Hub tile: https://ihelpmaybe.github.io/ (wired in `_hubTiles-gh.ts` — redeploy hub to show)

Pages currently serve from `docs/` (OAuth lacked `workflow` scope for Actions). After editing `public/` or `lib/probe-core.mjs`, refresh `docs/` the same way (`public/*` + `probe-core.js` + `config.json`) before push — or grant `workflow` and switch back to the Actions deploy.

## Run locally

```bash
npm start
# → http://127.0.0.1:8788/
```

One-shot probe:

```bash
npm run probe
```

Windows: `serve.ps1`

## Configure

- `config.json` — ETH/PLS RPCs, OmniBridge addresses, side HTTP checks
- `projects.json` — optional Projects menu (copy from `projects.example.json`)

## Keep history

Leave `npm start` running, or schedule `npm run probe` every minute. Samples land in `data/history.jsonl` (gitignored).

## Not this

- Not Uptime Kuma / SMS packs
- Not a full OmniBridge indexer (tokenbridge-monitor is study-only)
- Does not replace claiming a stuck transfer
