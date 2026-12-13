// 从 vendor dist/plugin.js 移植的两个纯函数（mergeModels / exposeModelCatalog），
// 以及 config.js 的 exposedModelId 再导出。单独成文件，避免 import plugin.js
// 触发其代理启动等副作用。
import { exposedModelId } from "./config.js";

export { exposedModelId };

/**
 * 合并云端目录与用户配置：云端提供元数据（上下文、effort、modalities），
 * 用户显式条目仍逐字段胜出。
 */
export function mergeModels(catalog, userModels) {
  const merged = { ...catalog };
  if (!userModels || typeof userModels !== "object") return merged;
  for (const [id, userModel] of Object.entries(userModels)) {
    const fromCatalog = merged[id];
    merged[id] =
      fromCatalog && userModel && typeof userModel === "object"
        ? { ...fromCatalog, ...userModel }
        : userModel;
  }
  return merged;
}

/** 把目录键改成对外暴露的 id（供客户端选择）。 */
export function exposeModelCatalog(models) {
  const exposed = {};
  for (const [id, info] of Object.entries(models)) exposed[exposedModelId(id)] = info;
  return exposed;
}
