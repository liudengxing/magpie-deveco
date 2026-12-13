// magpie DevEco provider plugin — 路线 B（剥掉本地代理，直连上游）。
//
// 形态：一个标准的 OpenCode v1 供应商插件。magpie 加载本模块导出的**唯一**
// 函数 DevEcoProvider，得到 { config, auth, provider } 三个钩子：
//
//   config(cfg)        声明 `deveco` 供应商，api 指向上游 DEVECO_API_BASE
//                      （不是本地代理）；模型清单来自磁盘快照/默认，冷启动可用。
//   auth               provider id = "deveco"；methods 为华为 OAuth；loader 返回
//                      指向 createAuthedFetch 的 fetch，由它注入 Bearer + DevEco 私有头。
//   provider.models    每账号调用一次，用 access token 动态拉取模型清单；
//                      失败时原样返回 provider.models（magpie 约定：回落默认）。
//
// 关键差异（相对 vendor opencode-deveco）：
//   - 不再 startProxy()、不再指向 127.0.0.1:17128，直连上游。
//   - fetch 默认用宿主 fetch（Bun 原生 fetch，受 magpie per-provider 代理管辖）；
//     需要企业 HTTP(S)_PROXY 时可设 DEVECO_USE_ENV_FETCH=1 切回 vendor 的 envFetch。
//   - 会话亲和优先用 magpie chat.headers 注入的 input.sessionID。
//
// 只导出一个函数：magpie 会把入口模块导出的**每一个函数**都当插件调用。
import {
  ACCESS_TOKEN_EXPIRES_MS,
  DEVECO_API_BASE,
  DEVECO_DEFAULTS,
  PROVIDER_ID,
  log,
} from "./lib/vendor/config.js";
import { createLoginService } from "./lib/vendor/auth-login.js";
import { JsonTokenStore } from "./lib/vendor/token-store.js";
import { getDevecoProviderConfig, resetModelCache } from "./lib/vendor/models.js";
import { envFetch } from "./lib/vendor/env-fetch.js";
import { createAuthedFetch } from "./lib/fetch.mjs";

// 共享单例：token 文件 + 登录服务。
const tokenStore = new JsonTokenStore();
const loginService = createLoginService(tokenStore);

// fetch 选择：默认宿主 fetch（Bun 原生，让 magpie 代理生效）；
// DEVECO_USE_ENV_FETCH=1 时用 vendor 的 undici envFetch（尊重 HTTP(S)_PROXY）。
function pickFetch() {
  if (process.env.DEVECO_USE_ENV_FETCH === "1") return envFetch;
  return typeof globalThis.fetch === "function"
    ? globalThis.fetch.bind(globalThis)
    : envFetch;
}

// 把默认模型清单改名到对外 id（GLM-5.3 → GLM-5.3-DevEco）。
import { exposedModelId, mergeModels } from "./lib/vendor/model-ids.mjs";

/**
 * config 钩子：声明 `deveco` 供应商。api 直指上游（路线 B 的核心区别）。
 * 用 ??= 不覆盖用户在 magpie 里已保存的同一供应商配置；模型清单合并进用户条目。
 */
function applyConfig(cfg) {
  try {
    if (!cfg || typeof cfg !== "object") return;
    cfg.provider ??= {};

    const defaults = DEVECO_DEFAULTS.provider.models;
    const catalog = {};
    for (const [id, info] of Object.entries(defaults)) catalog[exposedModelId(id)] = info;

    const existing = cfg.provider[PROVIDER_ID];
    if (!existing) {
      cfg.provider[PROVIDER_ID] = {
        name: "DevEco Code",
        npm: "@ai-sdk/openai-compatible",
        api: DEVECO_API_BASE,
        env: [],
        models: { ...catalog },
      };
    } else if (typeof existing === "object") {
      // 保留用户自己的字段（baseURL/api/options…），只合并/补齐模型清单。
      const userModels =
        existing.models && typeof existing.models === "object"
          ? Object.fromEntries(
              Object.entries(existing.models).map(([id, m]) => [exposedModelId(id), m]),
            )
          : existing.models;
      existing.models = mergeModels({ ...catalog }, userModels);
      // 若用户没有显式指定 api，补上上游地址（不要让它停在旧的本地代理地址）。
      if (!existing.api && !existing.options?.baseURL) existing.api = DEVECO_API_BASE;
    }
  } catch (err) {
    log.error("config hook failed", { error: String(err) });
  }
}

/**
 * 插件唯一导出。magpie 调用签名：async (input, options) => hooks。
 */
export async function DevEcoProvider(input) {
  log.info("magpie-deveco plugin loaded (direct-to-upstream, no local proxy)");

  const fetchImpl = pickFetch();

  // 刷新后写回 magpie 账号存储（作用域到当前账号）。
  const persistAuth = async (access, refresh, expires) => {
    try {
      await input?.client?.auth?.set?.({
        path: { id: PROVIDER_ID },
        body: { type: "oauth", access, refresh, expires },
      });
    } catch (err) {
      log.error("failed to persist refreshed auth via client.auth.set", { error: String(err) });
    }
  };

  return {
    config: async (cfg) => applyConfig(cfg),

    auth: {
      provider: PROVIDER_ID,
      async loader(getAuth) {
        const info = await getAuth();
        if (!info) return {};
        return {
          // apiKey 只是占位，真正 Bearer 由 createAuthedFetch 注入并覆盖掉它。
          apiKey: "magpie-deveco-dummy-key",
          baseURL: DEVECO_API_BASE,
          fetch: createAuthedFetch({
            getAuth,
            persistAuth,
            refresh: (jwt) => loginService.refreshToken(jwt),
            loadJwt: () => tokenStore.load(),
            fetchImpl,
            baseUrl: DEVECO_API_BASE,
          }),
        };
      },
      methods: [
        {
          type: "oauth",
          label: "Login with Huawei DevEco Account",
          async authorize() {
            return {
              url: "",
              instructions: "Opening browser for login...",
              method: "auto",
              async callback() {
                resetModelCache();
                const result = await loginService.login();
                if (!result.success) {
                  return {
                    type: "failed",
                    error: result.unsupportedRegion
                      ? "Sorry, only China site accounts are currently supported"
                      : result.error || "Login failed",
                  };
                }
                return {
                  type: "success",
                  provider: PROVIDER_ID,
                  access: result.userInfo?.accessToken || "",
                  refresh: result.userInfo?.refreshToken || "",
                  expires: Date.now() + ACCESS_TOKEN_EXPIRES_MS,
                };
              },
            };
          },
        },
      ],
    },

    provider: {
      id: PROVIDER_ID,
      // 每账号一次；成功则用动态清单，失败原样返回（magpie 回落默认）。
      async models(provider, { auth } = {}) {
        const token = auth?.access ?? auth?.accessToken ?? "";
        if (!token) return provider.models;
        try {
          const dynamic = await getDevecoProviderConfig(token);
          if (dynamic?.models && Object.keys(dynamic.models).length > 0) {
            const renamed = {};
            for (const [id, info] of Object.entries(dynamic.models)) renamed[exposedModelId(id)] = info;
            return renamed;
          }
          return provider.models;
        } catch (err) {
          log.warn("provider.models dynamic fetch failed, keeping default list", { error: String(err) });
          return provider.models;
        }
      },
    },
  };
}

export default { id: "magpie-deveco", server: DevEcoProvider };
