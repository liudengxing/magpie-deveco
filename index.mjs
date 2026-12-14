// magpie DevEco provider plugin — 路线 B（剥掉本地代理，直连上游）。
//
// 形态：一个标准的 OpenCode v1 供应商插件。magpie 加载本模块导出的**唯一**
// 函数 DevEcoProvider，得到 { config, auth, provider } 三个钩子：
//
//   config(cfg)        声明 `deveco` 供应商，api 指向上游 DEVECO_API_BASE
//                      （不是本地代理）；模型清单来自磁盘快照/默认，冷启动可用。
//   auth               provider id = "deveco"；methods 为华为 OAuth + JWT 导入；
//                      loader 返回指向 createAuthedFetch 的 fetch；usage 展示额度。
//   provider.models    每账号调用一次，用 access token 动态拉取模型清单；
//                      失败时原样返回 provider.models（magpie 约定：回落默认）。
//
// 关键差异（相对 vendor opencode-deveco）：
//   - 不再 startProxy()、不再指向 127.0.0.1:17128，直连上游。
//   - fetch 默认用宿主 fetch；DEVECO_USE_ENV_FETCH=1 时切回 vendor 的 envFetch。
//   - 会话亲和优先用 magpie chat.headers 注入的 input.sessionID。
//   - 新增：auth.usage 额度面板、OverLimitRequestBody 溢出重写、JWT 手动导入、
//     欧洲时区 451 拦截。视觉降级清历史旧图沿用 vendor vision-routing。
//
// 只导出一个函数：magpie 会把入口模块导出的**每一个函数**都当插件调用。
import {
  ACCESS_TOKEN_EXPIRES_MS,
  DEVECO_API_BASE,
  DEVECO_DEFAULTS,
  PROVIDER_ID,
  log,
} from "./lib/vendor/config.js";
import { createLoginService, parseJwt } from "./lib/vendor/auth-login.js";
import { JsonTokenStore } from "./lib/vendor/token-store.js";
import { getDevecoProviderConfig, resetModelCache } from "./lib/vendor/models.js";
import { envFetch } from "./lib/vendor/env-fetch.js";
import { exposedModelId, mergeModels } from "./lib/vendor/model-ids.mjs";
import { createAuthedFetch } from "./lib/fetch.mjs";
import { queryUsage } from "./lib/usage.mjs";
import {
  isEuropeanTimezone,
  localTimezone,
  mainlandOnlyResponse,
  REAL_NAME_REQUIRED,
} from "./lib/region.mjs";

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
      const userModels =
        existing.models && typeof existing.models === "object"
          ? Object.fromEntries(
              Object.entries(existing.models).map(([id, m]) => [exposedModelId(id), m]),
            )
          : existing.models;
      existing.models = mergeModels({ ...catalog }, userModels);
      if (!existing.api && !existing.options?.baseURL) existing.api = DEVECO_API_BASE;
    }
  } catch (err) {
    log.error("config hook failed", { error: String(err) });
  }
}

/** 从登录结果构造 magpie 的 oauth success 对象。 */
function toSuccess(userInfo) {
  return {
    type: "success",
    provider: PROVIDER_ID,
    access: userInfo?.accessToken || "",
    refresh: userInfo?.refreshToken || userInfo?.jwtToken || "",
    expires: Date.now() + ACCESS_TOKEN_EXPIRES_MS,
    ...(userInfo?.userName ? { accountId: userInfo.userName } : {}),
    ...(userInfo?.userId ? { uid: String(userInfo.userId) } : {}),
    ...(userInfo?.userName
      ? { metadata: { email: userInfo.userName, userName: userInfo.userName } }
      : {}),
  };
}

/**
 * 从用户粘贴的文本里提取 JWT（支持纯 token 或 {jwtToken:...} 的 JSON）。
 *
 * 以 `{` 开头的输入一定按 JSON 解析：解析失败或里面没有 string 类型的
 * jwtToken / jwt / refresh 时返回 ""，绝不把原文 JSON 回退成 token
 * （JWT 不会以 `{` 开头），避免 `{"jwtToken":["a.b.c"]}` 这类输入靠
 * `split(".").length === 3` 蒙混过关。
 */
function extractJwt(raw) {
  const t = String(raw ?? "").trim();
  if (!t) return "";
  if (t.startsWith("{")) {
    try {
      const p = JSON.parse(t);
      const c = [p?.jwtToken, p?.jwt, p?.refresh].find((v) => typeof v === "string");
      return (c ?? "").trim();
    } catch {
      return "";
    }
  }
  return t;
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

  // 用登录服务拿 JWT 的账号信息（含 region / 实名检查）。
  const userInfoFromJwt = async (jwt) => {
    if (typeof loginService.getUserInfoFromJwt === "function") {
      return loginService.getUserInfoFromJwt(jwt);
    }
    // 兜底：仅解析 payload，不含 accessToken（需 refresh 才能拿到）。
    parseJwt(jwt);
    throw new Error("当前登录服务不支持 JWT 导入");
  };

  return {
    config: async (cfg) => applyConfig(cfg),

    auth: {
      provider: PROVIDER_ID,
      refreshLead: 5 * 60 * 1000,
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
      // ____ 用量：积分余额 / 时周月额度（magpie auth.usage 钩子）____
      async usage(getAuth) {
        const auth = await getAuth();
        const token = auth?.access ?? auth?.accessToken ?? "";
        if (!token) return { windows: [], error: "请先登录华为 DevEco 账号" };
        try {
          const value = await queryUsage(fetchImpl, token);
          return { ...value, ...(auth?.metadata?.userName ? { user: auth.metadata.userName } : {}) };
        } catch (err) {
          return {
            error: err?.message ?? String(err),
            windows: [],
            signIn: err?.signIn === "expired" ? "expired" : "kept",
          };
        }
      },
      // ____ 登录后续期（magpie auth.refresh 钩子）____
      async refresh(stored) {
        if (!stored?.refresh) return undefined;
        const next = await loginService.refreshToken(stored.refresh);
        if (!next?.accessToken) return undefined;
        return {
          access: next.accessToken,
          refresh: next.refreshToken || stored.refresh,
          expires: Date.now() + ACCESS_TOKEN_EXPIRES_MS,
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
                // 未完成实名认证的账号登录后会在首次推理时被上游拒绝；与其
                // 让人摸不着头脑，不如在登录回调里就明确失败（与 JWT 导入
                // 及官方包 signedIn 的判据一致）。
                if (!result.userInfo?.isRealName) {
                  // login() 在返回前已经把 JWT 写进 tokenStore；这里登录
                  // 判定失败，必须清掉，否则后续 fetch 会回退到磁盘上的
                  // JWT 继续使用这个未实名账号。
                  await loginService.logout();
                  return { type: "failed", error: REAL_NAME_REQUIRED };
                }
                return toSuccess(result.userInfo);
              },
            };
          },
        },
        {
          // 无头/远程环境：直接粘贴 JWT Token（或 JWT.json 内容）。
          type: "api",
          label: "导入 JWT Token（无头/手动）",
          prompts: [
            {
              type: "password",
              key: "jwtToken",
              message: "DevEco JWT Token（或 JWT.json 内容）",
              placeholder: "eyJ…",
              validate: (v) => {
                const jwt = extractJwt(v);
                return jwt.split(".").length === 3
                  ? undefined
                  : "请填写有效的 JWT Token（三段以 . 分隔，或包含 jwtToken 的 JSON）";
              },
            },
          ],
          async authorize(inputs) {
            try {
              resetModelCache();
              const jwt = extractJwt(inputs?.jwtToken);
              if (jwt.split(".").length !== 3) {
                return { type: "failed", error: "无效的 JWT Token 格式" };
              }
              const userInfo = await userInfoFromJwt(jwt);
              if (!userInfo?.isRealName) {
                return { type: "failed", error: REAL_NAME_REQUIRED };
              }
              await tokenStore.save(jwt);
              return toSuccess(userInfo);
            } catch (err) {
              return { type: "failed", error: err?.message ?? String(err) };
            }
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
