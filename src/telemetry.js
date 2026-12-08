/**
 * Telemetry, KV persistence, and Tehran (Asia/Tehran) Jalali date/time formatting.
 */

const STATS_KEY = "telemetry:stats_v1";
const LOGS_KEY = "telemetry:logs_v1";
const ERRORS_KEY = "telemetry:errors_v1";
const CONFIG_KEY = "telegram:config_v1";

const MAX_LOGS = 40;
const MAX_ERRORS = 30;

export function formatTehranTime(ts = Date.now()) {
  const date = new Date(ts);
  try {
    const dFmt = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
      timeZone: "Asia/Tehran",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const tFmt = new Intl.DateTimeFormat("fa-IR", {
      timeZone: "Asia/Tehran",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return `${dFmt.format(date)} - ${tFmt.format(date)}`;
  } catch {
    // Fallback ISO +03:30
    const ir = new Date(ts + 3.5 * 3600 * 1000);
    return ir.toISOString().replace("T", " ").slice(0, 19) + " IRST";
  }
}

export function formatTehranShort(ts = Date.now()) {
  const date = new Date(ts);
  try {
    const dFmt = new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
      timeZone: "Asia/Tehran",
      month: "2-digit",
      day: "2-digit",
    });
    const tFmt = new Intl.DateTimeFormat("fa-IR", {
      timeZone: "Asia/Tehran",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return `${dFmt.format(date)} ${tFmt.format(date)}`;
  } catch {
    return formatTehranTime(ts);
  }
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function emptyStats() {
  return {
    startedAt: Date.now(),
    totalRequests: 0,
    successRequests: 0,
    errorRequests: 0,
    totalLatencyMs: 0,
    minLatencyMs: null,
    maxLatencyMs: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    byEndpoint: {},
    byModel: {},
  };
}

export async function getTelegramConfig(kv) {
  if (!kv) return { ownerChatId: null, notifyMode: "errors" };
  const raw = await kv.get(CONFIG_KEY, "json");
  return raw || { ownerChatId: null, notifyMode: "errors" };
}

export async function saveTelegramConfig(kv, cfg) {
  if (!kv) return;
  await kv.put(CONFIG_KEY, JSON.stringify(cfg));
}

export async function getTelemetrySnapshot(kv) {
  if (!kv) {
    return { stats: emptyStats(), logs: [], errors: [] };
  }
  const [stats, logs, errors] = await Promise.all([
    kv.get(STATS_KEY, "json"),
    kv.get(LOGS_KEY, "json"),
    kv.get(ERRORS_KEY, "json"),
  ]);
  return {
    stats: stats || emptyStats(),
    logs: Array.isArray(logs) ? logs : [],
    errors: Array.isArray(errors) ? errors : [],
  };
}

export async function resetTelemetry(kv) {
  if (!kv) return;
  await Promise.all([
    kv.put(STATS_KEY, JSON.stringify(emptyStats())),
    kv.put(LOGS_KEY, JSON.stringify([])),
    kv.put(ERRORS_KEY, JSON.stringify([])),
  ]);
}

export async function recordRequest(env, entry) {
  const kv = env.STATS_KV;
  if (!kv) return;

  const {
    timestamp = Date.now(),
    endpoint = "unknown",
    model = "unknown",
    status = 200,
    latencyMs = 0,
    promptTokens = 0,
    completionTokens = 0,
    stream = false,
    error = null,
  } = entry;

  const isSuccess = status >= 200 && status < 400 && !error;

  const snapshot = await getTelemetrySnapshot(kv);
  const stats = snapshot.stats;

  stats.totalRequests += 1;
  if (isSuccess) {
    stats.successRequests += 1;
  } else {
    stats.errorRequests += 1;
  }

  stats.totalLatencyMs += latencyMs;
  if (stats.minLatencyMs === null || latencyMs < stats.minLatencyMs) {
    stats.minLatencyMs = latencyMs;
  }
  if (latencyMs > stats.maxLatencyMs) {
    stats.maxLatencyMs = latencyMs;
  }

  stats.totalPromptTokens += promptTokens || 0;
  stats.totalCompletionTokens += completionTokens || 0;

  if (!stats.byEndpoint[endpoint]) {
    stats.byEndpoint[endpoint] = { calls: 0, errors: 0, totalLatencyMs: 0 };
  }
  stats.byEndpoint[endpoint].calls += 1;
  stats.byEndpoint[endpoint].totalLatencyMs += latencyMs;
  if (!isSuccess) stats.byEndpoint[endpoint].errors += 1;

  if (!stats.byModel[model]) {
    stats.byModel[model] = {
      calls: 0,
      errors: 0,
      totalLatencyMs: 0,
      tokens: 0,
      lastUsedAt: timestamp,
    };
  }
  stats.byModel[model].calls += 1;
  stats.byModel[model].totalLatencyMs += latencyMs;
  stats.byModel[model].tokens += (promptTokens || 0) + (completionTokens || 0);
  stats.byModel[model].lastUsedAt = timestamp;
  if (!isSuccess) stats.byModel[model].errors += 1;

  const logItem = {
    ts: timestamp,
    tehran: formatTehranShort(timestamp),
    ep: endpoint,
    model,
    status,
    ms: latencyMs,
    pt: promptTokens || 0,
    ct: completionTokens || 0,
    stream,
    err: error ? String(error).slice(0, 220) : null,
  };

  const logs = [logItem, ...snapshot.logs].slice(0, MAX_LOGS);
  const writes = [
    kv.put(STATS_KEY, JSON.stringify(stats)),
    kv.put(LOGS_KEY, JSON.stringify(logs)),
  ];

  if (!isSuccess) {
    const errors = [logItem, ...snapshot.errors].slice(0, MAX_ERRORS);
    writes.push(kv.put(ERRORS_KEY, JSON.stringify(errors)));
  }

  await Promise.all(writes);
}
