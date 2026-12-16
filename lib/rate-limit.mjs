// DevEco 的「新建会话太频繁」不是标准限流响应：HTTP 403 +
// type=UserSessionLimitExceeded，文案「新增会话请求过于频繁…」。
//
// 如果原样透传，agent 只看到一个 403；更糟的是 "Exceeded" 会被
// overflow.mjs 的溢出标记命中，响应被重写成 400 context_length_exceeded，
// 于是 agent 去压缩上下文重试——方向和真实原因完全相反。
//
// 这里把这类响应归一成标准的 429 rate_limit_error，让客户端按限流退避；
// 上游文案原样保留在 error.message，不伪装成上下文超长。
//
// 判定只依赖响应体里的字段名/文案，不绑定具体 HTTP 状态码以外的细节。

const RATE_LIMIT_MARKERS = [
  /UserSessionLimitExceeded/i,
  /请求过于频繁/,
  /too many (?:new )?(?:sessions?|requests?|conversations?)/i,
];

/** 响应体文本是否在表达「新建会话过于频繁」。 */
export function looksLikeRateLimit(text) {
  if (typeof text !== "string" || !text) return false;
  return RATE_LIMIT_MARKERS.some((re) => re.test(text));
}

/**
 * 从上游响应体里取可读文案：优先 error.message，其次顶层 message，
 * 都不是 JSON 时退回原文。取不到才用兜底文案。
 */
function upstreamMessage(text, fallback) {
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    /* 非 JSON：按原文处理 */
  }
  const trimmed = text.trim();
  return trimmed || fallback;
}

/**
 * 把 403/429 的会话限流响应改写为 429 rate_limit_error。
 * 其他状态码、非限流文案、读体失败都原样返回，不吞上游错误。
 */
export async function normalizeRateLimitResponse(res) {
  if (res.status !== 403 && res.status !== 429) return res;
  let text;
  try {
    text = await res.clone().text();
  } catch {
    return res;
  }
  if (!looksLikeRateLimit(text)) return res;

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return new Response(
    JSON.stringify({
      error: {
        message: upstreamMessage(text, "DevEco 新增会话请求过于频繁，请稍后重试。"),
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        param: null,
      },
    }),
    { status: 429, statusText: "Too Many Requests", headers },
  );
}
