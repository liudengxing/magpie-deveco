// 离线回归测试：不需要真账号 / 真 magpie / 真上游。
//   node test/verify.mjs            # 在插件根目录跑
// 校验：入口判定、导出形状、hooks、config 注入、loader.fetch 的请求重写、
//       流式队列释放、401/登出分支。任一失败退出码非 0。
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs/promises";

process.env.DEVECO_LOG_LEVEL = "error";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0,
  fail = 0;
const ok = (n, c) => (c ? (pass++, console.log("  PASS", n)) : (fail++, console.log("  FAIL", n)));

// ---- 1. 包元数据 / 入口判定 ----
const pkg = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
ok("type=module", pkg.type === "module");
ok("main→index.mjs", pkg.main === "./index.mjs");
ok("exports[./server]→index.mjs", pkg.exports?.["./server"] === "./index.mjs");
ok("magpie.maxConcurrency=1", pkg.magpie?.maxConcurrency === 1);
ok("magpie.icon", !!pkg.magpie?.icon);

// ---- 2. 入口导出 ----
const mod = await import(pathToFileURL(path.join(ROOT, "index.mjs")).href);
const fn = mod.default?.server ?? mod.DevEcoProvider;
ok("default.server 为函数", typeof fn === "function");
ok("default.id 为字符串", typeof mod.default?.id === "string");

// ---- 3. hooks ----
const inst = await fn({ client: { auth: { set: async () => {} } } });
ok("hooks.config", typeof inst.config === "function");
ok("auth.provider=deveco", inst.auth.provider === "deveco-code");
ok("auth.methods.oauth", inst.auth.methods.some((m) => m.type === "oauth"));
ok("provider.models 为函数", typeof inst.provider?.models === "function");

// ---- 4. config 注入 ----
const cfg = {};
await inst.config(cfg);
const p = cfg.provider?.["deveco-code"];
ok("注入 deveco-code", !!p);
ok("api 指上游", p?.api?.startsWith("https://cn.devecostudio.huawei.com"));
ok("npm=openai-compatible", p?.npm === "@ai-sdk/openai-compatible");
ok("含 GLM-5.3-DevEco", !!p?.models?.["GLM-5.3-DevEco"]);
// 用户已有条目：不覆盖，只合并且补 api
const cfg2 = { provider: { "deveco-code": { models: { "GLM-5.3": { name: "mine" } } } } };
await inst.config(cfg2);
ok("用户条目保留且补 api", cfg2.provider["deveco-code"].api?.includes("devecostudio"));
ok("用户模型名胜出", cfg2.provider["deveco-code"].models["GLM-5.3-DevEco"]?.name === "mine");

// ---- 5. loader.fetch 请求重写 ----
const { createAuthedFetch } = await import(pathToFileURL(path.join(ROOT, "lib/fetch.mjs")).href);
const calls = [];
const mockFetch = async (input, init) => {
  calls.push({ input: String(input), init });
  return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
};
const f = createAuthedFetch({
  getAuth: async () => ({ type: "oauth", access: "TOKEN", expires: Date.now() + 9e6 }),
  persistAuth: async () => {},
  refresh: async () => null,
  loadJwt: async () => null,
  fetchImpl: mockFetch,
  baseUrl: "x",
});
const body = JSON.stringify({
  model: "GLM-5.3-DevEco",
  stream: false,
  max_completion_tokens: 50000,
  messages: [{ role: "developer", content: "s" }, { role: "user", content: "hi" }],
  tools: [{ type: "function", function: { name: "foo", parameters: {} } }],
  tool_choice: { type: "function", function: { name: "foo" } },
});
const req = new Request("https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions", { method: "POST", body });
await f(req, { method: "POST", body, headers: { "content-type": "application/json", authorization: "stripped" } });
await new Promise((r) => setTimeout(r, 300));
const main = calls.find((c) => c.input.includes("chat/completions") && !c.input.includes("exitSessionQueue"));
const h = main.init.headers;
const get = (k) => (h instanceof Headers ? h.get(k) : h[k]);
const sent = JSON.parse(main.init.body);
ok("非流式→/no-stream/", new URL(main.input).pathname.endsWith("/no-stream/chat/completions"));
ok("Bearer 注入", get("authorization") === "Bearer TOKEN");
ok("Chat-Id/Session-Id 注入", !!get("Chat-Id") && (get("Session-Id") || "").length === 32);
ok("model→上游 GLM-5.3", sent.model === "GLM-5.3");
ok("max_tokens 夹到 32000", sent.max_tokens === 32000);
ok("developer→system", sent.messages[0].role === "system");
ok("tool_choice→required", sent.tool_choice === "required");
ok("enable_thinking", sent.chat_template_kwargs?.enable_thinking === true);
ok("exitSessionQueue 已触发", calls.some((c) => c.input.includes("exitSessionQueue")));

// ---- 6. 401 / 登出分支 ----
const f2 = createAuthedFetch({
  getAuth: async () => ({ type: "oauth", access: "", expires: 0 }),
  persistAuth: async () => {},
  refresh: async () => null,
  loadJwt: async () => null,
  fetchImpl: async () => new Response("x"),
  baseUrl: "x",
});
const r2 = await f2("https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions", { method: "POST", body: "{}" });
ok("无 jwt→401", r2.status === 401);
const f3 = createAuthedFetch({
  getAuth: async () => null,
  persistAuth: async () => {},
  refresh: async () => null,
  loadJwt: async () => null,
  fetchImpl: async () => new Response("ok"),
  baseUrl: "x",
});
const r3 = await f3("https://x/y", { method: "POST", body: "{}" });
ok("登出→透传 200", r3.status === 200);

// ---- 7. 新增：上下文溢出报错重写 ----
const { rewriteContextOverflowBody, rewriteContextOverflowSseLine, isContextOverflowPayload } =
  await import(pathToFileURL(path.join(ROOT, "lib/overflow.mjs")).href);
ok("溢出 payload 识别", isContextOverflowPayload('{"code":"OverLimitRequestBody"}'));
ok("非溢出不误判", !isContextOverflowPayload('{"ok":true,"text":"hi"}'));
const ovBody = rewriteContextOverflowBody(
  '{"error":{"message":"OverLimitRequestBody: too long"}}',
);
ok("body 重写为 context_length_exceeded", !!ovBody && ovBody.includes("context_length_exceeded"));
const ovLine = rewriteContextOverflowSseLine(
  'data: {"error":{"message":"OverLimitRequestBody exceeds"}}',
);
ok("sse 行重写", ovLine.includes("context_length_exceeded"));
ok("正常 sse 行不动", rewriteContextOverflowSseLine('data: {"choices":[]}') === 'data: {"choices":[]}');

// ---- 7b. 限流不能被当成上下文溢出 ----
// 上游的“新建会话太频繁”是 403 + UserSessionLimitExceeded，文案里有
// "Exceeded"；它必须走限流，而不是 context_length_exceeded。
const limitPayload = JSON.stringify({
  error: { type: "UserSessionLimitExceeded", message: "新增会话请求过于频繁，请稍后重试。" },
});
ok("限流 payload 不判溢出", !isContextOverflowPayload(limitPayload));
ok("英文 too many requests 不判溢出", !isContextOverflowPayload('{"error":{"message":"Too many requests"}}'));
ok("quota limited 不判溢出", !isContextOverflowPayload('{"error":{"message":"quota limited"}}'));
ok("限流 payload 不会被重写为溢出", rewriteContextOverflowBody(limitPayload) === null);
ok("真溢出仍判定为溢出", isContextOverflowPayload('{"error":{"message":"OverLimitRequestBody: prompt too long"}}'));

// ---- 7c. 限流归一：403/429 → 429 rate_limit_error ----
const { normalizeRateLimitResponse } = await import(
  pathToFileURL(path.join(ROOT, "lib/rate-limit.mjs")).href
);
const norm = await normalizeRateLimitResponse(
  new Response(limitPayload, { status: 403, headers: { "content-type": "application/json" } }),
);
ok("限流 403 → 429", norm.status === 429);
const normBody = await norm.json();
ok("限流 → rate_limit_error", normBody.error?.type === "rate_limit_error");
ok("限流 → rate_limit_exceeded", normBody.error?.code === "rate_limit_exceeded");
ok("限流保留上游原文", normBody.error?.message === "新增会话请求过于频繁，请稍后重试。");
const normEn = await normalizeRateLimitResponse(
  new Response('{"error":{"message":"Too many new sessions"}}', { status: 429 }),
);
ok("英文限流 429 同样归一", (await normEn.json()).error?.code === "rate_limit_exceeded");
const normal = await normalizeRateLimitResponse(
  new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
);
ok("正常 200 不受影响", normal.status === 200 && (await normal.text()) === '{"ok":true}');
const realOverflow = await normalizeRateLimitResponse(
  new Response('{"error":{"message":"OverLimitRequestBody: too long"}}', { status: 400 }),
);
ok("真溢出 400 不被限流归一", realOverflow.status === 400 && !!(await realOverflow.json()).error);
const other403 = await normalizeRateLimitResponse(
  new Response('{"error":{"message":"Full inference timed out"}}', { status: 403 }),
);
ok("非限流 403 原样透传", other403.status === 403 && !!(await other403.json()).error);

// 端到端：上游 403 限流经 loader.fetch 返回 429。
const fLimit = createAuthedFetch({
  getAuth: async () => ({ type: "oauth", access: "TOKEN", expires: Date.now() + 9e6 }),
  persistAuth: async () => {},
  refresh: async () => null,
  loadJwt: async () => null,
  fetchImpl: async () =>
    new Response(limitPayload, { status: 403, headers: { "content-type": "application/json" } }),
  baseUrl: "x",
});
const rLimit = await fLimit("https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "GLM-5.3-DevEco", messages: [{ role: "user", content: "hi" }] }),
});
ok("loader.fetch 把上游会话限流变成 429", rLimit.status === 429);
ok("loader.fetch 不把限流当 context_length_exceeded", (await rLimit.json()).error?.code === "rate_limit_exceeded");

// ---- 8. 新增：欧洲时区 451 拦截 ----
const regMod = await import(pathToFileURL(path.join(ROOT, "lib/region.mjs")).href);
ok("Europe/Berlin 判为欧时区", regMod.isEuropeanTimezone("Europe/Berlin"));
ok("Asia/Shanghai 非欧时区", !regMod.isEuropeanTimezone("Asia/Shanghai"));
ok("CET 判为欧时区", regMod.isEuropeanTimezone("CET"));
ok("EET 判为欧时区", regMod.isEuropeanTimezone("EET"));
ok("WET 判为欧时区", regMod.isEuropeanTimezone("WET"));
ok("MSK 判为欧时区", regMod.isEuropeanTimezone("MSK"));
ok("UTC 非欧时区", !regMod.isEuropeanTimezone("UTC"));
ok("空时区非欧时区", !regMod.isEuropeanTimezone(""));
ok("null 时区非欧时区", !regMod.isEuropeanTimezone(null));
// 模拟欧洲时区：临时设 TZ 后 fetch 返回 451
const fEu = createAuthedFetch({
  getAuth: async () => null,
  persistAuth: async () => {},
  refresh: async () => null,
  loadJwt: async () => null,
  fetchImpl: async () => new Response("should not reach"),
  baseUrl: "x",
});
const origTZ = process.env.TZ;
process.env.TZ = "Europe/Berlin";
const rEu = await fEu("https://x/y", { method: "POST", body: "{}" });
if (origTZ === undefined) delete process.env.TZ; else process.env.TZ = origTZ;
ok("欧洲时区→451", rEu.status === 451);

// ---- 9. 新增：usage 钩子（mock 积分查询）----
const inst2 = await fn({ client: { auth: { set: async () => {} } } });
ok("auth.usage 是函数", typeof inst2.auth.usage === "function");
ok("auth.refresh 是函数", typeof inst2.auth.refresh === "function");
ok("登录方式≥2（oauth+api JWT）", inst2.auth.methods.length >= 2);
ok("存在 api(JWT 导入) 方式", inst2.auth.methods.some((m) => m.type === "api"));

// ---- 10. 新增：JWT 提取边界（与 DSH 侧 extractJwtToken 判据对齐）----
const apiMethod = inst2.auth.methods.find((m) => m.type === "api");
const validateJwt = apiMethod?.prompts?.[0]?.validate ?? (() => "missing prompt");
ok("JWT 纯 token 通过", validateJwt("aaa.bbb.ccc") === undefined);
ok("JWT JSON jwtToken 解包", validateJwt(JSON.stringify({ jwtToken: "aaa.bbb.ccc" })) === undefined);
ok("JWT JSON jwt 解包", validateJwt(JSON.stringify({ jwt: "aaa.bbb.ccc" })) === undefined);
ok("JWT JSON refresh 解包", validateJwt(JSON.stringify({ refresh: "aaa.bbb.ccc" })) === undefined);
ok("JWT 前后空白被修整", validateJwt("  aaa.bbb.ccc \n") === undefined);
ok("JWT 一段被拒", validateJwt("only-one-part") !== undefined);
ok("JWT 两段被拒", validateJwt("aaa.bbb") !== undefined);
ok("JWT 四段被拒", validateJwt("a.b.c.d") !== undefined);
ok("JWT 空串被拒", validateJwt("") !== undefined);
ok("JWT null 被拒", validateJwt(null) !== undefined);
ok("JWT 坏 JSON 被拒（不回退原文）", validateJwt("{bad") !== undefined);
ok("JWT 非 string jwtToken 被拒", validateJwt(JSON.stringify({ jwtToken: 123 })) !== undefined);
ok("JWT 带点数组 jwtToken 被拒", validateJwt(JSON.stringify({ jwtToken: ["a.b.c"] })) !== undefined);
ok("JWT 无 jwt 字段 JSON 被拒", validateJwt('{"token":"aaa.bbb.ccc"}') !== undefined);
const invalidJwt = await apiMethod.authorize({ jwtToken: '{"jwtToken":["a.b.c"]}' });
ok(
  "非法 JWT（带点数组）authorize 直接失败",
  invalidJwt.type === "failed" && invalidJwt.error === "无效的 JWT Token 格式",
);

console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
