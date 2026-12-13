// 从 vendor dist/proxy.js 原样移植的 conversationKey（只此一个函数，避免把
// 整个 proxy.js 拉进来）。用于在拿不到 magpie input.sessionID 时，从请求体
// 的「第一条 user 消息」推断稳定的会话键。
//
// 注意：vendor proxy.js 用的是 node crypto 的 createHash；这里改用
// node:crypto，行为一致。
import { createHash, randomUUID } from "node:crypto";

export function conversationKey(body) {
  try {
    const b = body;
    const mode = (process.env.DEVECO_SESSION_KEY_MODE || "first-message").toLowerCase();
    const messages = b.messages ?? [];
    const firstUserMessage =
      messages.find((m) => !!m && typeof m === "object" && m.role === "user") ?? messages[0] ?? "";
    const systemMessage = messages.find((m) => !!m && typeof m === "object" && m.role === "system");
    const systemText =
      (typeof b.system === "string" ? b.system : "") ||
      (typeof systemMessage?.content === "string" ? systemMessage.content : "");
    const head =
      mode === "system-first"
        ? JSON.stringify([systemText, firstUserMessage])
        : JSON.stringify(firstUserMessage);
    return createHash("sha256").update(head).digest("hex").slice(0, 32);
  } catch {
    return randomUUID().replace(/-/g, "");
  }
}
