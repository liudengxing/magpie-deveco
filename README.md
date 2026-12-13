# magpie-deveco

将本机登录的 DevEco Code 模型（DeepSeek V4.1、GLM-5.3）接入 magpie：直连上游、无需本地代理，掉线自愈，状态页每次刷新读取运行状态、登录有效期与模型清单，支持文字与图片输入。

华为 **DevEco Code**（GLM）的 **magpie 供应商插件** —— 路线 B：剥掉 vendor 的本地代理，**直连上游**。

基于 `dsh-deveco-connect/vendor/opencode-deveco` 的已验证逻辑移植，保留全部 DevEco 私有怪癖修复，
但把"本地 17128 代理"这层去掉，让 **magpie 成为唯一网关**。

- 供应商 id：`deveco`
- 对外模型：`GLM-5.1-DevEco`、`GLM-5.3-DevEco`（+ 内部视觉回落模型，默认被 blacklist 隐藏）
- API：`@ai-sdk/openai-compatible` → Chat Completions，上游 `https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2`

## 功能

- **双登录方式（支持多账号）**：华为账号浏览器 OAuth；或直接粘贴 JWT Token（无头/远程环境）。
- **自动续期**：保存长效 JWT，access token 到期前自动刷新；401 时也会尝试刷新一次。
- **动态模型清单**：从 `/codeGenie/modelConfig` 拉取账号实际可用模型、上下文窗口与多模态能力。
- **协议兼容修正**：`developer→system`、对象 `tool_choice→required`、`max_completion_tokens→max_tokens`（按渠道上限钳制）、`enable_thinking`、非流式切 `/no-stream/chat/completions`、`exitSessionQueue` 释放队列槽。
- **视觉自动路由**：纯文本模型遇新图自动降级到视觉模型；历史旧图替换为 `[图片]` 占位。
- **上下文溢出修错**：DevEco 的 `OverLimitRequestBody` 重写标准的 `context_length_exceeded`，让 Agent 自动压缩而非报错（流式与非流式都覆盖）。
- **用量显示**：`auth.usage` 优先查积分余额，未开通积分的账号回退时/周/月额度窗口。
- **地区合规**：欧洲时区请求返回 451；仅支持中国大陆实名账号。

## 快速开始

```bash
magpie plugin add magpie-deveco     # 从 npm 安装（或 magpie plugin add <本地文件夹>）
magpie plugin login deveco          # 浏览器完成华为账号登录
magpie provider test deveco         # ✓ chat …ms
```

不需要单独安装或运行任何本地代理；magpie 本身就是网关。

---



## 目录结构

```
magpie-deveco-connect/
  package.json            # magpie 元数据（name/summary/icon/maxConcurrency），exports→index.mjs
  index.mjs               # 唯一插件导出 DevEcoProvider(input) → { config, auth, provider }
  icon.svg
  lib/
    fetch.mjs             # 直连版 authed fetch（Bearer + 怪癖修复 + 队列槽释放 + 会话亲和 + 溢出重写 + 时区拦截）
    conversation-key.mjs  # 从 proxy.js 移植的 conversationKey（仅此函数）
    usage.mjs             # auth.usage 用量查询（积分余额 / 时周月额度）
    overflow.mjs          # 上下文溢出报错重写（OverLimitRequestBody → context_length_exceeded）
    region.mjs            # 欧洲时区 451 / 地区与实名文案
    vendor/               # 从 opencode-deveco/dist 原样拷贝的模块
      config.js           #   （仅改 ../package.json → ../../package.json）
      models.js           #   动态模型清单拉取/缓存/回落
      auth-login.js       #   华为 OAuth 登录 + refreshToken
      token-store.js      #   长效 jwtToken 落盘
      openai-normalize.js #   tool_choice/role/max_tokens/thinking 等 7 项重写
      vision-routing.js   #   纯文本模型遇图自动降级到视觉模型
      env-fetch.js        #   （magpie 版：默认宿主 fetch，可选 undici 走企业代理）
      model-ids.mjs       #   从 plugin.js 移植 mergeModels/exposeModelCatalog
      network-error.js / country-region.js / access-gate.js / region-policy.js /
      anthropic-transform.js / upstream-limit.js
```

> 设计原则：**不修改** opencode-deveco 的行为；只替换「如何发请求」（去代理）与「如何被加载」（magpie 供应商插件）。

---

## 安装 / 试跑

magpie 用 Bun 跑插件会话；`magpie plugin add` 支持本地文件夹路径。

```bash
# 1) 就地加载本文件夹（不安装任何东西，改动即时生效）
magpie plugin add "F:\VibeCoding Project\magpie-deveco-connect"

# 2) 登录华为 DevEco 账号（会打开浏览器完成 OAuth）
magpie plugin login deveco

# 3) 检查供应商 + 模型 + 连通性
magpie plugin                          # 期望：deveco (DevEco Code, N models)  signed in
magpie provider test deveco            # 期望：✓ chat …ms · GLM-5.3-DevEco
```

然后任选一个 agent（Claude Code / Codex / OpenCode / TUI…）把模型设为 `deveco/GLM-5.3-DevEco` 即可。

> 建议先在独立 HOME 里试，避免污染真实 magpie 配置：
> ```bash
> HOME=/tmp/magpie-sandbox magpie plugin add ...
> HOME=/tmp/magpie-sandbox magpie plugin login deveco
> ```

---

## 凭据存放

- magpie 账号：`plugin-auth.json`（与 OpenCode `auth.json` 同格式，可互相迁移）
- 长效 jwtToken：`<config>/opencode-deveco/jwt.json`（0600，用于静默刷新 access token）

> 注意：`token-store.js` 与 `models.js` 用的目录仍按 `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME` 解析。
> 在 magpie 下若希望与 magpie 配置目录一致，可设 `OPENCODE_CONFIG_DIR` 指到 magpie 配置目录。

---

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `DEVECO_USE_ENV_FETCH` | `1` = 用 vendor undici `envFetch`（尊重 HTTP(S)_PROXY）；否则用宿主/Bun fetch | 宿主 fetch |
| `DEVECO_MAX_CONCURRENCY` | 上游并发（也见 package.json `magpie.maxConcurrency`） | 1 |
| `DEVECO_VISION_MODEL` | 图文降级目标视觉模型 | `Qwen3_5_397B_A17B_w8a8_single` |
| `DEVECO_TEXT_ONLY_MODELS` | 视为纯文本的模型（逗号分隔，覆盖云端判定） | GLM-5.1, GLM-5.3 |
| `DEVECO_LOG_LEVEL` | debug/info/warn/error | info |

---

## 相对 vendor 的关键改动（一图流）

| 项 | vendor opencode-deveco | 本插件（路线 B） |
|---|---|---|
| config.api | `http://127.0.0.1:17128/v2`（本地代理） | 上游 `DEVECO_API_BASE` |
| 插件加载时 | `startProxy()` 起本地代理 | **不起代理**，直连 |
| loader.fetch | `buildAuthedFetch` → 打本地代理 | `createAuthedFetch` → 直连上游 |
| 会话亲和 | body 推断 conversationKey | **优先 magpie `input.sessionID`**，其次 body 推断 |
| provider.models | 无 | 每账号动态拉取，失败回落默认 |
| magpie 元数据 | 无 | `magpie.icon` / `magpie.maxConcurrency:1` |
| fetch 实现 | undici envFetch 强制 | 默认宿主 fetch（受 magpie 代理管辖），可切 envFetch |

**保持不变（已验证）**：`normalizeOpenAIChatBody` 七项重写、`applyVisionRouting` 图文降级、
`exitSessionQueue` 队列槽释放、模型 id 暴露映射、华为 OAuth + jwt 刷新、`developer→system`/
`max_completion_tokens→max_tokens`/`tool_choice 对象→required` 等。

---

## 已验证（本机 node mock 测试）

- 模块加载、`config` 钩子注入供应商（api 指上游）、模型清单改名 `GLM-5.3-DevEco` ✅
- 用户已有配置不被覆盖、仅合并且补 api ✅
- `auth.loader` 返回 `{apiKey, baseURL, fetch}`；未登录`({})` ✅
- fetch 重写：URL→`/no-stream/chat/completions`、`Bearer` 注入、`Chat-Id/Session-Id/x-deveco-*`、
  `model→GLM-5.3`、`max_tokens 50000→32000`、`developer→system`、`tool_choice对象→required`、`enable_thinking` ✅
- 流式：body 消费完才 `exitSessionQueue` ✅
- 无 jwt → 401「DevEco login expired」；非 oauth（登出）→ 透传 ✅

## 未覆盖（需真机 magpie 环境验证）

- 真实华为 OAuth 登录（浏览器回调）
- `provider.models` 真实拉取云端清单（`/codeGenie/modelConfig`）
- 真实上游推理（GLM-5.3-DevEco 一次带工具的对话）
- 图→视觉降级在真实 403 场景的表现

---

## 落地路线提示

若你想要「先半天验证能加载登录」的最小闭环，可先用 vendor 原包（路线 A），
本插件是路线 B 的定型版本。二者不冲突，二选一装即可（都会注册 `deveco` 供应商）。
