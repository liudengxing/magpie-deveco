// Outgoing HTTP that honours HTTP(S)_PROXY / NO_PROXY when configured.
//
// magpie 版：默认宿主是 Bun，Bun 的原生 fetch 已原生尊重 HTTP(S)_PROXY，
// 所以这里**默认直接用全局 fetch**，不引入 undici（避免为可选的企业代理场景
// 背一个运行期依赖）。仅当用户在 Node 里显式设了代理且安装了 undici 时，才
// 动态 import undici 走 EnvHttpProxyAgent。取不到 undici 就回落全局 fetch。
//
// 这样本文件在无 undici 的环境（默认）也能被 import，不阻塞插件加载。
import { log } from "./config.js";

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Whether the process was started with a proxy configured. */
export function envProxyConfigured() {
  return PROXY_ENV_KEYS.some((key) => {
    const value = process.env[key];
    return typeof value === "string" && value.trim() !== "";
  });
}

let dispatcherPromise = null;
let undiciFetch = null;
let EnvHttpProxyAgent = null;

async function loadUndici() {
  if (undiciFetch && EnvHttpProxyAgent) return true;
  try {
    const mod = await import("undici");
    undiciFetch = mod.fetch;
    EnvHttpProxyAgent = mod.EnvHttpProxyAgent;
    return !!(undiciFetch && EnvHttpProxyAgent);
  } catch {
    return false;
  }
}

function isRequest(input) {
  return typeof Request !== "undefined" && input instanceof Request;
}
function normalizeInput(input, init) {
  if (!isRequest(input)) return { input, init };
  const headers = new Headers(input.headers);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  const merged = {
    ...init,
    method: init?.method ?? input.method,
    headers,
    body: init?.body ?? input.body,
  };
  if (merged.body !== null && typeof merged.body === "object" && "getReader" in merged.body) {
    merged.duplex ??= "half";
  }
  return { input: input.url, init: merged };
}

/**
 * Drop-in replacement for the global fetch. 默认（无代理或 Bun 环境）直接用
 * 全局 fetch；只有 Node + 配置了代理 + 装了 undici 时才走 EnvHttpProxyAgent。
 */
export async function envFetch(input, init) {
  if (!envProxyConfigured()) return fetch(input, init);

  // 有代理：优先交给全局 fetch（Bun 原生支持代理）；Node 下若装了 undici 则用之。
  const isBun = typeof process !== "undefined" && !!process.versions?.bun;
  if (isBun) return fetch(input, init);

  dispatcherPromise ??= loadUndici();
  const ok = await dispatcherPromise;
  if (!ok) {
    log.warn("proxy env set but undici unavailable; falling back to global fetch");
    return fetch(input, init);
  }
  try {
    const dispatcher = new EnvHttpProxyAgent();
    const normalized = normalizeInput(input, init);
    return undiciFetch(normalized.input, { ...(normalized.init ?? {}), dispatcher });
  } catch (err) {
    log.warn("invalid proxy environment, falling back to a direct connection", {
      error: String(err),
    });
    return fetch(input, init);
  }
}
