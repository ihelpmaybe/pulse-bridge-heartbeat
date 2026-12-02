/**
 * Pulse ↔ ETH OmniBridge heartbeat.
 * Separates "bridge contracts answering" from flaky RPCs / website flake.
 * Addresses: official Pulse OmniBridge proxies (same set as desk omnibridgeTx).
 */

const SEL = {
  requiredSignatures: "0x8d068043",
  validatorList: "0x5890ef79",
  isInitialized: "0x392e53cd",
};

export function loadConfig(raw) {
  return {
    network: raw.network ?? "PulseChain ↔ Ethereum OmniBridge",
    requestTimeoutMs: raw.requestTimeoutMs ?? 8000,
    eth: {
      chainId: raw.eth?.chainId ?? 1,
      endpoints: Array.isArray(raw.eth?.endpoints) ? raw.eth.endpoints : [],
      contracts: raw.eth?.contracts || {},
    },
    pls: {
      chainId: raw.pls?.chainId ?? 369,
      endpoints: Array.isArray(raw.pls?.endpoints) ? raw.pls.endpoints : [],
      contracts: raw.pls?.contracts || {},
    },
    sides: Array.isArray(raw.sides) ? raw.sides : [],
  };
}

async function rpcCall(url, method, params, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return { ok: false, latencyMs, error: `HTTP ${res.status}` };
    }
    const body = await res.json();
    if (body.error) {
      return { ok: false, latencyMs, error: body.error.message || "RPC error" };
    }
    return { ok: true, latencyMs, result: body.result };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
    };
  } finally {
    clearTimeout(t);
  }
}

async function probeRpc(ep, timeoutMs, expectedChainId) {
  const chain = await rpcCall(ep.url, "eth_chainId", [], timeoutMs);
  if (!chain.ok) {
    return {
      id: ep.id,
      name: ep.name,
      url: ep.url,
      kind: "rpc",
      chain: ep.chain,
      reachable: false,
      healthy: false,
      status: "unreachable",
      error: chain.error,
      latencyMs: chain.latencyMs,
    };
  }

  const chainId = Number.parseInt(chain.result, 16);
  if (chainId !== expectedChainId) {
    return {
      id: ep.id,
      name: ep.name,
      url: ep.url,
      kind: "rpc",
      chain: ep.chain,
      reachable: false,
      healthy: false,
      status: "wrong-chain",
      chainId,
      error: `chainId ${chainId} ≠ ${expectedChainId}`,
      latencyMs: chain.latencyMs,
    };
  }

  const block = await rpcCall(ep.url, "eth_blockNumber", [], timeoutMs);
  if (!block.ok) {
    return {
      id: ep.id,
      name: ep.name,
      url: ep.url,
      kind: "rpc",
      chain: ep.chain,
      reachable: false,
      healthy: false,
      status: "degraded",
      chainId,
      error: block.error,
      latencyMs: block.latencyMs,
    };
  }

  return {
    id: ep.id,
    name: ep.name,
    url: ep.url,
    kind: "rpc",
    chain: ep.chain,
    reachable: true,
    healthy: true,
    status: "healthy",
    chainId,
    blockNumber: Number.parseInt(block.result, 16),
    latencyMs: Math.round((chain.latencyMs + block.latencyMs) / 2),
  };
}

function decodeUint256(hex) {
  if (!hex || hex === "0x") return null;
  try {
    return Number(BigInt(hex));
  } catch {
    return null;
  }
}

function decodeAddressArray(hex) {
  if (!hex || hex.length < 2 + 64 * 2) return [];
  const data = hex.startsWith("0x") ? hex.slice(2) : hex;
  // ABI: offset (32) + length (32) + addresses…
  const len = Number(BigInt("0x" + data.slice(64, 128)));
  if (!Number.isFinite(len) || len < 0 || len > 64) return [];
  const out = [];
  for (let i = 0; i < len; i++) {
    const word = data.slice(128 + i * 64, 128 + (i + 1) * 64);
    if (word.length < 64) break;
    out.push("0x" + word.slice(24));
  }
  return out;
}

async function ethCallOnFirst(endpoints, timeoutMs, expectedChainId, to, data) {
  const errors = [];
  for (const ep of endpoints) {
    const chain = await rpcCall(ep.url, "eth_chainId", [], timeoutMs);
    if (!chain.ok) {
      errors.push(`${ep.id}: ${chain.error}`);
      continue;
    }
    if (Number.parseInt(chain.result, 16) !== expectedChainId) {
      errors.push(`${ep.id}: wrong chain`);
      continue;
    }
    const call = await rpcCall(ep.url, "eth_call", [{ to, data }, "latest"], timeoutMs);
    if (!call.ok) {
      errors.push(`${ep.id}: ${call.error}`);
      continue;
    }
    return { ok: true, result: call.result, via: ep.id, latencyMs: call.latencyMs };
  }
  return { ok: false, error: errors.slice(0, 3).join(" · ") || "no RPC", via: null, latencyMs: null };
}

async function probeBridgeSide(sideKey, sideCfg, timeoutMs) {
  const endpoints = (sideCfg.endpoints || []).map((e) => ({ ...e, chain: sideKey }));
  const rpcResults = await Promise.all(
    endpoints.map((ep) => probeRpc(ep, timeoutMs, sideCfg.chainId))
  );
  const reachable = rpcResults.filter((r) => r.reachable);
  const headBlock = reachable.length
    ? Math.max(...reachable.map((r) => r.blockNumber))
    : null;

  const c = sideCfg.contracts || {};
  const validatorsAddr = c.validators;
  const ambAddr = c.amb;

  let requiredSignatures = null;
  let validatorCount = null;
  let validators = [];
  let ambInitialized = null;
  let contractsOk = false;
  let contractError = null;
  let via = null;
  let latencyMs = null;

  if (!validatorsAddr) {
    contractError = "validators address missing";
  } else if (!reachable.length) {
    contractError = "no reachable RPC for contract reads";
  } else {
    const req = await ethCallOnFirst(
      endpoints,
      timeoutMs,
      sideCfg.chainId,
      validatorsAddr,
      SEL.requiredSignatures
    );
    const list = await ethCallOnFirst(
      endpoints,
      timeoutMs,
      sideCfg.chainId,
      validatorsAddr,
      SEL.validatorList
    );
    via = req.via || list.via;
    latencyMs = req.latencyMs ?? list.latencyMs;

    if (req.ok) requiredSignatures = decodeUint256(req.result);
    if (list.ok) {
      validators = decodeAddressArray(list.result);
      validatorCount = validators.length;
    }

    if (ambAddr) {
      const init = await ethCallOnFirst(
        endpoints,
        timeoutMs,
        sideCfg.chainId,
        ambAddr,
        SEL.isInitialized
      );
      if (init.ok) ambInitialized = decodeUint256(init.result) === 1;
    }

    contractsOk =
      requiredSignatures != null &&
      requiredSignatures > 0 &&
      validatorCount != null &&
      validatorCount >= requiredSignatures;

    if (!contractsOk) {
      contractError =
        !req.ok || !list.ok
          ? `contract read failed (${req.error || list.error || "unknown"})`
          : `validators ${validatorCount ?? "?"} need ${requiredSignatures ?? "?"}`;
    }
  }

  return {
    id: sideKey,
    name: sideKey === "eth" ? "Ethereum" : "PulseChain",
    chainId: sideCfg.chainId,
    headBlock,
    rpc: {
      reachable: reachable.length,
      healthy: reachable.filter((r) => r.healthy).length,
      total: rpcResults.length,
      endpoints: rpcResults,
    },
    contracts: {
      ok: contractsOk,
      via,
      latencyMs,
      requiredSignatures,
      validatorCount,
      validators,
      ambInitialized,
      addresses: {
        validators: validatorsAddr || null,
        amb: ambAddr || null,
        tokenMediator: c.tokenMediator || null,
        plsMediator: c.plsMediator || null,
      },
      error: contractError,
    },
  };
}

async function probeSideHttp(side, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(side.url, {
      headers: { accept: "text/html,application/json" },
      signal: ctrl.signal,
      redirect: "follow",
    });
    const latencyMs = Date.now() - started;
    return {
      id: side.id,
      name: side.name,
      url: side.url,
      kind: "side",
      healthy: res.ok,
      status: res.ok ? "healthy" : "unreachable",
      error: res.ok ? null : `HTTP ${res.status}`,
      latencyMs,
    };
  } catch (err) {
    return {
      id: side.id,
      name: side.name,
      url: side.url,
      kind: "side",
      healthy: false,
      status: "unreachable",
      error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
      latencyMs: Date.now() - started,
    };
  } finally {
    clearTimeout(t);
  }
}

/**
 * @param {object} config
 * @param {object | null} previous
 */
export async function runProbe(config, previous = null) {
  const checkedAt = new Date().toISOString();
  const [eth, pls, ...sideResults] = await Promise.all([
    probeBridgeSide("eth", config.eth, config.requestTimeoutMs),
    probeBridgeSide("pls", config.pls, config.requestTimeoutMs),
    ...config.sides.map((s) => probeSideHttp(s, config.requestTimeoutMs)),
  ]);

  const ethOk = eth.contracts.ok;
  const plsOk = pls.contracts.ok;
  const bothContracts = ethOk && plsOk;
  const anyContracts = ethOk || plsOk;
  const ethRpc = eth.rpc.reachable > 0;
  const plsRpc = pls.rpc.reachable > 0;
  const siteOk = sideResults.some((s) => s.healthy);

  let verdict;
  let verdictDetail;
  if (bothContracts) {
    verdict = "UP";
    verdictDetail = `OmniBridge answering · ETH ${eth.contracts.validatorCount}/${eth.contracts.requiredSignatures} · PLS ${pls.contracts.validatorCount}/${pls.contracts.requiredSignatures} · heads ETH ${eth.headBlock?.toLocaleString() ?? "—"} / PLS ${pls.headBlock?.toLocaleString() ?? "—"}.`;
    if (!siteOk && sideResults.length) {
      verdictDetail += " Bridge website side-check soft-failed (contracts still up).";
    }
  } else if (anyContracts && (ethRpc || plsRpc)) {
    verdict = "DEGRADED";
    const bad = !ethOk ? "Ethereum" : "PulseChain";
    verdictDetail = `${bad} bridge contracts unread or incomplete · other side OK. RPC/gateway flake possible.`;
  } else if (!ethRpc && !plsRpc) {
    verdict = "DOWN";
    verdictDetail =
      "No reachable ETH or Pulse RPC for bridge reads. Contracts may be fine; probed gateways are dark.";
  } else {
    verdict = "DOWN";
    verdictDetail = `Bridge contract reads failed on both sides. ETH: ${eth.contracts.error || "—"} · PLS: ${pls.contracts.error || "—"}.`;
  }

  const shareLine =
    verdict === "UP"
      ? `Pulse bridge is UP · ETH ${eth.contracts.validatorCount} vals (need ${eth.contracts.requiredSignatures}) · PLS ${pls.contracts.validatorCount} vals (need ${pls.contracts.requiredSignatures}) · ${checkedAt}`
      : verdict === "DEGRADED"
        ? `Pulse bridge is DEGRADED · ETH contracts ${ethOk ? "ok" : "fail"} · PLS contracts ${plsOk ? "ok" : "fail"} · ${checkedAt}`
        : `Pulse bridge probe: DOWN/unreachable · ${checkedAt}`;

  // Compatibility fields for shared history.mjs / UI sparkline
  const allEndpoints = [...eth.rpc.endpoints, ...pls.rpc.endpoints];
  const reachableCount = allEndpoints.filter((e) => e.reachable).length;

  return {
    checkedAt,
    chainId: 369,
    network: config.network,
    verdict,
    verdictDetail,
    shareLine,
    headBlock: pls.headBlock,
    ethHeadBlock: eth.headBlock,
    plsHeadBlock: pls.headBlock,
    previousHeadBlock: previous?.headBlock ?? null,
    eth,
    pls,
    sides: sideResults,
    rpc: {
      reachable: reachableCount,
      healthy: allEndpoints.filter((e) => e.healthy).length,
      total: allEndpoints.length,
      endpoints: allEndpoints,
    },
    explorers: sideResults,
    bridge: {
      ethOk,
      plsOk,
      ethRequired: eth.contracts.requiredSignatures,
      plsRequired: pls.contracts.requiredSignatures,
      ethValidators: eth.contracts.validatorCount,
      plsValidators: pls.contracts.validatorCount,
    },
  };
}
