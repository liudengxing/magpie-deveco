// DevEco 用量查询：magpie 的 auth.usage 钩子。
//
// 优先查积分余额（/codeGenie/credit/query）；未开通积分的账号回退到
// 时/周/月 token 额度窗口（/sse/codeGenie/queryUsageQuota）。
// 错误带 signIn: "expired" 时由 magpie 标记账号需要重新登录。
import { DEVECO_BASE_URL, log } from "./vendor/config.js";

const expired = (message) =>
  Object.assign(new Error(message), { signIn: "expired" });

/**
 * @param {Function} fetchImpl
 * @param {string} access  Bearer access token
 * @returns {Promise<{windows:Array, plan?:string, user?:string}>}
 */
export async function queryUsage(fetchImpl, access) {
  const post = (path, extra = {}) =>
    fetchImpl(`${DEVECO_BASE_URL}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access}`, lang: "cn", ...extra },
      signal: AbortSignal.timeout(15_000),
    });

  // 1) 积分余额
  let res;
  try {
    res = await post("/codeGenie/credit/query", {
      "Content-Type": "application/json;charset=UTF-8",
    });
  } catch (err) {
    log.warn("credit/query failed", { error: String(err) });
    res = null;
  }

  let body;
  try {
    body = res ? await res.clone().json() : undefined;
  } catch {
    body = undefined;
  }

  if (body && (body.code === 401 || body.errorCode === 4016 || body.errorCode === 5002)) {
    throw expired("DevEco Code 登录已过期，请重新登录");
  }

  const notBuilt =
    !res ||
    res.status === 404 ||
    res.status === 501 ||
    (res.status === 401 && body && body.code === 124002);
  const disabled = res && res.status === 200 && body && body.code === 409;

  if (!notBuilt && !disabled) {
    if (res.status !== 200 || !body || body.code !== 200) {
      throw new Error((body && body.message) || `DevEco 积分查询返回 HTTP ${res.status}`);
    }
    const num = (v) => (v === "" || v == null ? NaN : Number(v));
    const balance = num(body.data && body.data.availableCredit);
    if (!Number.isFinite(balance)) throw new Error("DevEco 未返回积分余额");
    const used = num(body.data.totalUsedCredit);
    const total = num(body.data.totalGrantedCredit);
    const safe = Math.max(0, balance);
    return {
      windows: [
        {
          name: "积分余额",
          balance: safe,
          unit: "积分",
          ...(Number.isFinite(used) && Number.isFinite(total) && total > 0
            ? { display: `已用 ${used} / ${total} · 剩余 ${safe}` }
            : {}),
        },
      ],
    };
  }

  // 2) 回退：时/周/月 token 额度
  const q = await post("/sse/codeGenie/queryUsageQuota", {
    "Content-Type": "application/json",
    "Chat-Id": crypto.randomUUID().replace(/-/g, ""),
  });
  let quota;
  try {
    quota = await q.json();
  } catch {
    quota = undefined;
  }
  if (!q.ok) {
    if (q.status === 401) throw expired("DevEco Code 登录已过期，请重新登录");
    throw new Error(`DevEco 额度查询返回 HTTP ${q.status}`);
  }

  const windows = [];
  for (const [key, name, span] of [
    ["userHourly", "每小时额度", 3600],
    ["userWeekly", "每周额度", 7 * 86400],
    ["userMonthly", "每月额度", 30 * 86400],
  ]) {
    const w = quota && quota.data && quota.data[key];
    if (!w || !w.enabled) continue;
    const u = Object.values(w.usage || {})[0];
    if (!u || !(Number(u.total) > 0)) continue;
    const at = Date.parse(w.nextResetTime || "");
    windows.push({
      name,
      used: Math.min(100, (Number(u.used) / Number(u.total)) * 100),
      amount: Number(u.used),
      limit: Number(u.total),
      span,
      ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
    });
  }
  if (!windows.length) throw new Error("DevEco 未返回任何可用额度窗口");
  return { windows };
}
