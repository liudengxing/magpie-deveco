# dsh-deveco-connect → magpie 插件改造评估

> 评估对象：`F:\VibeCoding Project\dsh-deveco-connect`（DSH 的 DevEco 连接插件）
> 目标形态：[yetone/magpie](https://github.com/yetone/magpie) 可加载的供应商插件
> 产出目录：`F:\VibeCoding Project\magpie-deveco-connect`
> 结论日期：2026-12-14

---

## 0. 一句话结论

**可行，而且核心几乎不用改。** `dsh-deveco-connect` 是"管理壳"，它真正的上游能力在
`vendor/opencode-deveco`，而这个包**本身就是一个合规的 OpenCode v1 供应商插件**
（`dist/index.js` 导出 `{ id, server }`，`server` 返回 `config` + `auth` 钩子）。
magpie 的插件模型就是"跑 OpenCode 供应商插件"，官方文档原话：
"**为 OpenCode 写的插件不用改就能在这里用**"。

所以改造的本质不是"重写"，而是 **两件事**：
1. 给 `vendor/opencode-deveco` 补 magpie 认的元数据 / 一点胶水；
2. 决定是**保留内建本地代理**（路线 A，零改）还是**剥掉代理直连上游**（路线 B，更干净）。

管理壳（watchdog、`deveco_proxy` 工具、`/plugins/dsh-deveco-connect/*` 状态路由、登录页）
按你的决定**留在 DSH 插件里不动**，不参与 magpie 迁移。

---

## 1. magpie 的插件规则（对照结论）

来源：官方 [插件开发文档](https://usemagpie.ai/docs/zh/plugins)、
[provider-plugins.md](https://github.com/yetone/magpie/blob/main/docs/subsystems/provider-plugins.md)、
[plugin-runtime.md](https://github.com/yetone/magpie/blob/main/docs/subsystems/plugin-runtime.md)、
[gateway-middleware.md](https://github.com/yetone/magpie/blob/main/docs/subsystems/gateway-middleware.md)。

### 1.1 插件函数签名
```js
async (input, options) => ({ config?, auth?, provider?, "chat.headers"? })
```
- `config(cfg)`：往 `cfg.provider[id]` 写供应商 + 默认模型（用 `??=` 别覆盖用户配置）。
- `auth`：`{ provider, methods, loader, usage?, refresh?, checkin?, action? }`。
  `auth.provider` 的 id **就是供应商 id**。`loader(getAuth)` 返回 `{ baseURL, apiKey, headers, fetch }`，
  其中 `fetch(input, init)` 是真正发请求的地方。
- 导出多个函数 = 多个供应商；入口模块**导出的每个函数都会被当插件调用**（辅助函数别裸导出）。

### 1.2 入口判定顺序（magpie 找服务端入口）
```
package.json: exports["./server"] → main → exports["."]
否则: index.ts → index.tsx → index.js → index.mjs → index.cjs
```
`opencode-deveco/package.json` 的 `exports` 是 `"./server": "./dist/index.js"` → **第一条命中**，无需改名。

### 1.3 magpie 额外认、OpenCode 会忽略的字段（加分为主，不写也能跑）
| 字段 / 钩子 | 作用 | deveco 现状 |
|---|---|---|
| `magpie.icon` | 发现/已安装卡片图标（`https:` 或 `data:`，≤1MB） | 有 `icon.svg` 可复用 |
| `magpie.maxConcurrency` | 每账号并发上限（1..1000） | DevEco 上游并发**本来就是 1**（`DEVECO_MAX_CONCURRENCY=1`），正好写 1 |
| `auth.refresh` | magpie 代管 token 续期（同一时间只续一次） | 现在在 `buildAuthedFetch` 里手写刷新，可迁过去 |
| `auth.usage` | 套餐用量窗口 | DevEco 没有公开用量接口，跳过 |
| `auth.checkin` / `auth.action` | 签到 / 卡片按钮 | 无，跳过 |
| `X-Magpie-Sign-In` 响应头 | 精确标注"登录失效/保持/已续期" | 可用来把 401 语义表达清楚 |

### 1.4 请求经过 `fetch` 时的 body 形状
模型/供应商的 `npm` 决定 API 与路径。deveco 用 `@ai-sdk/openai-compatible` → **Chat Completions**
（`/chat/completions`）。magpie 无论 agent 用哪种 API，都会先翻译成 Chat 再交给 `fetch`——
这正与 deveco 的 `normalizeOpenAIChatBody` / `applyVisionRouting`（都按 OpenAI wire shape 处理）**天然契合**。

### 1.5 三种"路由"概念——不要混淆
| 概念 | 位置 | 能力 / 限制 | 与 deveco 的关系 |
|---|---|---|---|
| **Routing group**（路由组 `group/xxx`） | 用户配置 | 把多模型当一个用，按 key/账号分摊 | 用户侧配置，与插件无关 |
| **Gateway middleware / strategies**（`*.middleware.js` / `*.gateway.js`） | 网关进程内 **moejs** | 改请求体、`onAccount` 跳过账号、`strategies` 排座位顺序；**无 fetch / 无 Node API / 无定时器** | ❌ 不适用：deveco 必须真发网络请求 |
| **Provider plugin**（OpenCode 供应商插件） | 插件宿主 **Bun** | 登录 + 替服务发请求，有完整 fetch/fs/crypto/`$` | ✅ **deveco 属于这一类** |

> 你问的"路由插件规则"若指 middleware/strategies，那条路对 deveco **不通**（moejs 没有 fetch）。
> 正确路径是 provider plugin。

---

## 2. 现状盘点（关键文件）

| 文件 | 作用 | magpie 迁移关注点 |
|---|---|---|
| `lib/index.js` | DSH 宿主半边：注册 `deveco_proxy` 工具、`/plugins/.../*` 路由、watchdog | **留在 DSH，不迁** |
| `lib/proxy-manager.js` | 起停/守护本地 17128 代理、OAuth 跳转、jwt 过期判定 | **留在 DSH，不迁** |
| `lib/client.js` | DSH 前端 | **留在 DSH，不迁** |
| `vendor/opencode-deveco/dist/index.js` | `export default { id:'opencode-deveco', server: DevEcoPlugin }` | ✅ 合规 v1 入口，magpie 可直接读 |
| `vendor/opencode-deveco/dist/plugin.js` | `DevEcoPlugin`：`config` 钩子注入 `deveco` provider（`api` 指向本地代理）+ `auth`（oauth 登录 + `buildAuthedFetch`） | ✅ 主战场 |
| `dist/config.js` | `PROVIDER_ID='deveco'`、上游 `DEVECO_API_BASE`、模型暴露 id、并发/队列常量 | ✅ 常量复用 |
| `dist/openai-normalize.js` | 修 DevEco 私有怪癖：`tool_choice` 枚举、`role` 枚举、`max_tokens`、inline thinking | ✅ 应原样保留在 `fetch` 里 |
| `dist/vision-routing.js` | 纯文本模型遇图片时透明降级到视觉模型 | ✅ 应原样保留 |
| `dist/models.js` | 动态拉模型清单（`/codeGenie/modelConfig`）+ 缓存 + 黑名单 | ✅ 可接到 magpie 的 `provider.models` 钩子 |
| `dist/env-fetch.js` | 尊重 `HTTP(S)_PROXY` 的 fetch 包装（undici） | ⚠️ magpie 自己就管代理；Bun 的 fetch 默认也读代理，审慎取舍 |
| `dist/auth-login.js` / `token-store.js` | 华为 OAuth + jwt 落盘 | ⚠️ 见 §4 登录存储差异 |

---

## 3. 两条改造路线

### 路线 A：把 `vendor/opencode-deveco` 直接喂给 magpie（零代码改动）

**做法**：把这个 package 原样 `magpie plugin add <路径>`。它的 `config` 钩子会把 `deveco` provider
的 `api` 指向 `PROXY_BASE_URL`（本地 17128），并在 load 时 `startProxy()` 自起代理（`plugin.js:350`）。

- ✅ 改动量 ~0，最快验证"能不能加载 + 登录 + 出模型"。
- ⚠️ **链路变成**：agent → magpie 网关 → 插件 `fetch`（`envFetch`，`isProxyUrl` 判定）→ **本地 17128 代理（又一层）** → DevEco。
  即 **magpie 网关 + 自建代理 两层 UI/守护并存**，watchdog、登录页、状态路由都还在（若壳留在 DSH，等于同一台机器跑两份守护）。
- ⚠️ 该 `config` 钩子用 `npm:@ai-sdk/openai-compatible` 且 `api` 指本地 → magpie 会把请求当 Chat 翻译好再发给"本地代理"，
  逻辑虽通但多一跳、且需要在 magpie 环境里能起 17128（端口/进程权限）。
- 适合：**只想先证明可行性**，不想碰 vendor 代码。

### 路线 B：剥掉自建代理，直连 DevEco 上游（推荐，最贴 magpie 哲学）

**做法**：新写一个薄插件（新目录，不动 DSH 插件），复用 vendor 的纯函数模块：
- `config` 钩子：`cfg.provider['deveco'] ??= { name:'DevEco Code', npm:'@ai-sdk/openai-compatible', api: DEVECO_API_BASE, models: <catalog> }`
  —— **`api` 指上游 `DEVECO_API_BASE`**，不指本地代理。
- `auth.provider = 'deveco'`，`methods` 沿用 oauth（`auth-login.js` 的华为登录）。
- `auth.loader = (getAuth) => ({ baseURL: DEVECO_API_BASE, fetch: buildAuthedFetch(...) })`，
  把现在 `plugin.js:184 buildAuthedFetch` 里那段"注 Bearer + `normalizeOpenAIChatBody` + `applyVisionRouting` +
  补 `Chat-Id/Session-Id/x-deveco-*` + `exitSessionQueue` 释放"**原样搬进来**，只是不再经过本地代理。
- `provider.models` 钩子：接 `models.js` 的 `getDevecoProviderConfig(token)`，让 magpie 拿到动态清单（失败自动回落默认）。
- 加 `magpie.maxConcurrency: 1`、`magpie.icon`。

- ✅ 单链路：agent → magpie 网关 → 插件直连 DevEco。magpie 负责多账号、故障切换、用量、路由组。
- ✅ 复用 vendor 里所有已验证的怪癖修复（tool_choice/role/max_tokens/thinking/vision 降级）**一行为不变**。
- ✅ 改动集中在一个新 `index.mjs` + 少量 import，**不碰 DSH 插件、不改 vendor dist**。
- ⚠️ 需决定 `envFetch`（代理）与 `exitSessionQueue`（DevEco 服务端队列槽）在 magpie 下是否保留（见 §4）。

> **建议走 B。** A 作为"半天内跑通"的验证手段，B 作为最终交付；两者可先后做（先 A 探路，再 B 定型）。
> 你已选"评估+方案、先不动手"，因此下文只给 B 的落点与风险，不写成品代码。

---

## 4. 迁移中必须拍的坑（逐条给判断）

1. **登录存储模型不同（最大风险）**
   - OpenCode：`client.auth.set({ path:{id:'deveco'}, body:{type:'oauth',...} })` 存 token。
   - magpie：token 存 **`plugin-auth.json`**（与 OpenCode `auth.json` 同格式，可互相迁移），
     scope 是**每个账号**（`getAuth()` 返回该账号）。
   - ✅ `client.auth.set` magpie 也提供且作用域到账号，`plugin.js` 的 `persistAuth` **可原样用**。
   - ⚠️ `token-store.js`（`JsonTokenStore` 落盘 jwt.json）在 magpie 下是**冗余的第二份 token**——
     magpie 自己有账号存储；路线 B 建议：**首版保留**（改动最小、刷新逻辑不用重写），后续再裁。

2. **`auth.refresh` vs 手写刷新**
   - magpie 提供 `auth.refresh(auth)` 代管续期（同一时间只续一次，防"refresh token 一次性被用两次登出"）。
   - `buildAuthedFetch` 现在手写"过期→`loginService.refreshToken`→`persistAuth`"。
   - ✅ 首版两条都留着没冲突（magpie 续期后 `getAuth()` 拿到新 token，手写分支会发现没过期而空转）。
   - 建议）成熟后把刷新搬进 `auth.refresh`，删掉手写分支。

3. **`envFetch`（HTTP(S)_PROXY）与 magpie 既有代理的关系**
   - `envFetch` 用 undici 尊重 `HTTP(S)_PROXY`；magpie 的插件宿主是 **Bun**，Bun 的 fetch 默认也读代理；
     magpie 还给每个供应商/账号单独配代理（loader `fetch` 的请求都走用户设的代理，回环地址除外）。
   - ⚠️ 路线 B 里若继续用 `envFetch`（undici）会**绕过 magpie 的 per-provider 代理**，且 undici 在 Bun 下行为需实测。
   - 建议）**改用宿主注入的 `fetch` / 或 Bun 原生 fetch**，让 magpie 的代理设置生效；`envFetch` 仅在企业内网代理场景保留为开关。

4. **`exitSessionQueue`（DevEco 服务端队列槽释放）**
   - DevEco 按 `(Session-Id, Chat-Id)` 记服务端队列，客户端不 exit 就每轮泄漏一个槽；
     `buildAuthedFetch` 用 `TransformStream` 在流结束时 release（`plugin.js:331-344`）。
   - ✅ 这是 DevEco 上游私有约束，**magpie 不管**，必须保留在 `fetch` 里（路线 B 原样搬）。
   - ⚠️ magpie 的 `onEvent`/`onResponse` 改不了上游流式体；释放逻辑只能靠 `fetch` 自己 wrap —— 与现在的做法一致，没冲突。

5. **`config` 钩子里的 `cfg.small_model`**
   - `plugin.js:167-170` 把 `cfg.small_model` 设成 `deveco/<id>` 供 OpenCode 生成标题等小任务用。
   - magpie 有自己的一套（会话标题用它的决策/小模型），`cfg.small_model` 多半被忽略——无害，可留。

6. **`provider.models` 钩子拿账号作用域**
   - magpie 对**每个账号**调一次 `models(provider,{auth})`，低档账号不会收到它没有的模型。
   - ✅ 正好把 `models.js` 的 `getDevecoProviderConfig(token)` 接进来；失败原样返回 `provider.models` 即"回落默认"，符合 magpie 约定。

7. **`Chat-Id / Session-Id 亲和`在 magpie 下的语义**
   - `buildAuthedFetch` 用 `x-deveco-session`/`x-session-affinity`/`x-session-id` 或对 body 求 `conversationKey` 得会话 id，
     并在 `sessionChatIdMap` 里保 Chat-Id。
   - magpie `chat.headers` 钩子会传 `input.sessionID`（同一对话各轮稳定），可用它替代"从 body 猜会话"，
     **更稳**（避免历史变化导致 key 抖动）。建议路线 B 优先用 `input.sessionID`。

8. **插件导出纪律**
   - magpie **把入口模块导出的每个函数都当插件调用**。`opencode-deveco` 的 `dist/plugin.js` 除了 `DevEcoPlugin` 还导出了
     `mergeModels`、`applyConfigHook` 等辅助函数——若直接把这个文件当入口会被误调用。
   - ✅ 但它的**入口是 `index.js`**（只 `export default {id,server}`），所以安全。路线 B 新写入口时**只导出一个插件函数**。

9. **`magpie plugin add` 装的是"包"**
   - 路线 B 需要新 `package.json`（含 `name/version/main/magpie{}`），把 vendor 的 `dist/*.js` 作为内部依赖 import。
   - 可直接用 `git+https://…` 或本地文件夹路径。**安装脚本不执行**（`postinstall` 无效），deveco 无此依赖，没问题。

---

## 5. 改造落点清单（路线 B 蓝图，不含成品码）

新增（新目录 `magpie-deveco/`，与 DSH 插件隔离）：
```
magpie-deveco/
  package.json        # name, type:module, main:./index.mjs,
                      # magpie:{ icon, maxConcurrency:1, /* middleware 不写 */ }
  index.mjs           # 唯一导出 DevEcoProvider(input,options) → { config, auth, provider }
                      #   config:  cfg.provider['deveco'] ??= {... api: DEVECO_API_BASE ...}
                      #   auth:    provider:'deveco', methods:[oauth…], loader→{baseURL,fetch}
                      #   provider:{ id:'deveco', models(…){ getDevecoProviderConfig(token) } }
  # 复用（import 自现有 vendor dist，不复制）：
  #   config.js  openai-normalize.js  vision-routing.js  models.js  auth-login.js  token-store.js
README.md
```
改动要点（相对现状）：
| 现状 | 路线 B |
|---|---|
| `config` 钩子 `api` 指本地 `PROXY_BASE_URL` | 指上游 `DEVECO_API_BASE` |
| load 时 `startProxy()` 起 17128 | **删掉**（不依赖本地代理） |
| `buildAuthedFetch` 走 `envFetch` 打到本地代理 | 直连上游；`fetch` 用宿主/Bun fetch 让 magpie 代理生效 |
| 会话 id 从 body 猜 | 优先用 magpie `input.sessionID` |
| 无 `provider.models` 动态钩子 | 接 `getDevecoProviderConfig` |
| 无 magpie 元数据 | 补 `magpie.icon`、`magpie.maxConcurrency:1` |

**must-keep（一行为都不能变）**：
`normalizeOpenAIChatBody`（tool_choice/role/max_tokens/inline thinking）、`applyVisionRouting`（图文降级）、
`exitSessionQueue`（队列槽释放）、上游模型 id 暴露映射（`GLM-5.3→GLM-5.3-DevEco`）、华为 OAuth 登录 + jwt 刷新。

---

## 6. 验证步骤（跑通判据）

先在**独立 HOME** 里试，不碰真实 magpie（官方建议）：
```bash
# 1) 加插件（文件夹就地加载）
magpie plugin add ./magpie-deveco
# 2) 登录华为账号
magpie plugin login deveco
# 3) 看模型与连通性（期望：列出 GLM-5.3-DevEco / GLM-5.1-DevEco）
magpie plugin
magpie provider test deveco          # ✓ chat …ms · GLM-5.3-DevEco
# 4) 真请求（经 magpie 网关）
#    agent 侧选 deveco/GLM-5.3-DevEco 发一句带工具调用的对话
```
判据：① 能加载无加载错误；② 能登录并持久化到 `plugin-auth.json`；③ 动态模型清单出现；④ 一次带 `tool_choice` 对象形式的请求不被上游 400；
⑤ 一条带图片的消息对 text-only 模型自动降级到视觉模型而非 403。

---

## 7. 风险与不建议做的事

- ❌ **不要**把 deveco 做成 gateway middleware（moejs 无 fetch/Node API，发不出华为登录和上游请求）。
- ❌ **不要**把 DSH 管理壳（watchdog/工具/状态路由/登录页）一起搬——magpie 有自己的 UI/守护，重复且冲突；按你的决定留在 DSH。
- ⚠️ 登录存储双份 token（magpie `plugin-auth.json` + 本地 `jwt.json`）首版并存可接受，后续收敛。
- ⚠️ `envFetch` 与 magpie per-provider 代理可能冲突，需实测 Bun 下的代理行为再定去留。
- ⚠️ DevEco 是华为内部通道（`cn.devecostudio.huawei.com`），仅中国站账号可用；magpie 里请把失败信息透传清楚（`loginFlow` 已有"only China site"提示，保留）。

---

## 8. 待你确认的开放问题

1. 路线优先级：先 A 探路再 B 定型，还是直接做 B？（默认建议：**先 A 半天验证，再 B 定型**）
2. `envFetch`/企业代理：你的使用场景是否需要 `HTTP(S)_PROXY`？（决定 fetch 用宿主还是 undici）
3. 登录存储是否首版就收敛到只剩 magpie 账号（去掉 `jwt.json`）？（默认：首版保留双份，最小改动）
4. 最终交付形态：单文件夹插件（`magpie plugin add ./dir`）还是打包 npm/git 供 `magpie plugin add <npm名>`？
