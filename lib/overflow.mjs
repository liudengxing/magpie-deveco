// 上下文溢出报错重写：把 DevEco 的 "OverLimitRequestBody" 等溢出错误
// 转成标准的 OpenAI context_length_exceeded，让上层 Agent 自动压缩上下文
// 而不是直接报错。覆盖两种形态：
//   - 流式（SSE 行内的 error 事件）
//   - 非流式 400/413 JSON 响应体
//
// 判定基于响应体文本里是否出现 DevEco 的溢出标记，不依赖具体 message 文案。
import { looksLikeRateLimit } from "./rate-limit.mjs";

const OVERFLOW_MARKERS = [
  "OverLimitRequestBody",
  "over limit body",
  "exceed",
  "too long",
  "context length",
  "maximum context",
  "上下文",
  "超出",
];

// 限流/额度类错误也会带 "exceed"/"limit"，但它们不是上下文超长：
//   - UserSessionLimitExceeded（新建会话太频繁，见 rate-limit.mjs）
//   - 配额类文案 "quota limited"
// 不先排除就会被 OVERFLOW_MARKERS 的 "exceed" 命中，诱导 agent 去压缩上下文。
const NON_OVERFLOW_MARKERS = [/quota limited/i];

function looksLikeOverflow(text) {
  if (typeof text !== "string" || !text) return false;
  if (looksLikeRateLimit(text)) return false;
  if (NON_OVERFLOW_MARKERS.some((re) => re.test(text))) return false;
  const lower = text.toLowerCase();
  return OVERFLOW_MARKERS.some((m) => lower.includes(m.toLowerCase()));
}

const CANONICAL = {
  error: {
    message:
      "This model's maximum context length was exceeded. The conversation will be compacted and retried.",
    type: "invalid_request_error",
    code: "context_length_exceeded",
  },
};

/** 是否是一段上下文溢出负载（对象或 JSON 文本）。 */
export function isContextOverflowPayload(payload) {
  if (payload == null) return false;
  if (typeof payload === "string") return looksLikeOverflow(payload);
  try {
    return looksLikeOverflow(JSON.stringify(payload));
  } catch {
    return false;
  }
}

/**
 * 把一行 SSE 里的溢出 error 事件重写为标准 context_length_exceeded。
 * 非溢出行原样返回。只处理 `data: {...}` 行。
 */
export function rewriteContextOverflowSseLine(line) {
  if (typeof line !== "string") return line;
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("data:")) return line;
  const jsonPart = trimmed.slice(5).trim();
  if (!jsonPart || jsonPart === "[DONE]") return line;
  let obj;
  try {
    obj = JSON.parse(jsonPart);
  } catch {
    return line;
  }
  if (!obj || (!obj.error && !looksLikeOverflow(jsonPart))) return line;
  if (!looksLikeOverflow(jsonPart)) return line;
  const replaced = { ...obj, error: { ...CANONICAL.error } };
  return `data: ${JSON.stringify(replaced)}`;
}

/**
 * 若非流式响应体是上下文溢出，把它重写成标准 context_length_exceeded。
 * 返回新文本；不是溢出则返回 null（调用方保留原响应）。
 */
export function rewriteContextOverflowBody(text) {
  if (!looksLikeOverflow(text)) return null;
  return JSON.stringify(CANONICAL);
}

/**
 * 处理非 2xx 响应：若是溢出，返回改写后的 Response；否则原样返回。
 */
export function normalizeOverflowResponse(res) {
  if (res.status !== 400 && res.status !== 413) return res;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("json")) return res;
  // 同步改写的代价是需要先读文本；这里返回一个 Promise 版包装。
  return { __async: true, res };
}

/** 异步版本（推荐）：真正做 clone().text() 检查并返回 Response。 */
export async function rewriteOverflowResponseAsync(res) {
  if (res.status !== 400 && res.status !== 413) return res;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("json")) return res;
  let text;
  try {
    text = await res.clone().text();
  } catch {
    return res;
  }
  const rewritten = rewriteContextOverflowBody(text);
  if (!rewritten) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return new Response(rewritten, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * 把流式 Response 包一层，逐行重写溢出 SSE 事件。
 */
export function wrapOverflowStreaming(res) {
  if (!res.body) return res;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (pending) controller.enqueue(encoder.encode(rewriteContextOverflowSseLine(pending)));
          controller.close();
          return;
        }
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (lines.length) {
          const out = lines.map((l) => rewriteContextOverflowSseLine(l)).join("\n") + "\n";
          controller.enqueue(encoder.encode(out));
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
