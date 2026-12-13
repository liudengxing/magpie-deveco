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
ok("auth.provider=deveco", inst.auth.provider === "deveco");
ok("auth.methods.oauth", inst.auth.methods.some((m) => m.type === "oauth"));
ok("provider.models 为函数", typeof inst.provider?.models === "function");

// ---- 4. config 注入 ----
const cfg = {};
await inst.config(cfg);
const p = cfg.provider?.deveco;
ok("注入 deveco", !!p);
ok("api 指上游", p?.api?.startsWith("https://cn.devecostudio.huawei.com"));
ok("npm=openai-compatible", p?.npm === "@ai-sdk/openai-compatible");
ok("含 GLM-5.3-DevEco", !!p?.models?.["GLM-5.3-DevEco"]);
// 用户已有条目：不覆盖，只合并且补 api
const cfg2 = { provider: { deveco: { models: { "GLM-5.3": { name: "mine" } } } } };
await inst.config(cfg2);
ok("用户条目保留且补 api", cfg2.provider.deveco.api?.includes("devecostudio"));
ok("用户模型名胜出", cfg2.provider.deveco.models["GLM-5.3-DevEco"]?.name === "mine");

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

console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
