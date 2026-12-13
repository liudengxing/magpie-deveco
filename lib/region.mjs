// 地区/实名相关的小工具。
//
// DevEco 与官方客户端一致：只服务中国大陆账号，且不从欧洲时区发起请求
// （返回 HTTP 451）。这里提供时区判定与提示文案。
export const MAINLAND_ONLY =
  "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。";
export const CHINA_ACCOUNT_ONLY = "DevEco Code 仅支持中国大陆地区的华为账号。";
export const REAL_NAME_REQUIRED =
  "该华为账号尚未完成实名认证，请先完成华为账号实名认证后再重新登录。";

/** 是否为欧洲时区（IANA id 以 Europe/ 开头，或常见欧洲缩写）。 */
export function isEuropeanTimezone(tz) {
  const t = String(tz || "");
  if (t.startsWith("Europe/")) return true;
  // 少数运行时给的是缩写
  return /^(WET|CET|EET|MSK|GMT[+-]?[01]|UTC[+-]?[01])$/.test(t);
}

/** 当前进程时区。 */
export function localTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

/** 构造 451 响应（欧洲时区拦截）。 */
export function mainlandOnlyResponse() {
  return new Response(
    JSON.stringify({ error: { message: MAINLAND_ONLY, type: "invalid_request_error" } }),
    {
      status: 451,
      statusText: "Unavailable For Legal Reasons",
      headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" },
    },
  );
}
