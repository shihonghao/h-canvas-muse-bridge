// Shared policy for the infinite-canvas bridge (proxy + CLI).
// Source of truth for tool names: packages/shared/src/canvas/tools/schemas.ts
// in basketikun/infinite-canvas (audited commit ccb4d38).

export const BUILTIN_TOOLS = [
  "canvas_get_state",
  "canvas_get_nodes",
  "canvas_list_models",
  "canvas_apply_ops",
  "canvas_list_references",
  "canvas_insert_media",
  "canvas_view_image",
  "canvas_create_text_nodes",
  "canvas_create_generation_flow",
  "generation_get_status",
  "prompts_search",
  "assets_list",
  "assets_add",
];

const DANGEROUS_OPS = {
  delete_node: "delete_node 会删除画布节点",
  delete_connections: "delete_connections 会删除连线（all:true 时删全部）",
  run_generation: "run_generation 会触发生成，可能花模型密钥的钱",
};

/**
 * Return a list of human-readable reasons this call is dangerous.
 * Empty list = safe to run without explicit confirmation.
 */
export function dangerousReasons(name, input = {}) {
  const reasons = [];
  if (!BUILTIN_TOOLS.includes(name)) {
    reasons.push(`未知/插件工具 ${name}，能力不可知`);
    return reasons;
  }
  if (name === "canvas_apply_ops" && Array.isArray(input?.ops)) {
    for (const op of input.ops) {
      const reason = DANGEROUS_OPS[op?.type];
      if (reason && !reasons.includes(reason)) reasons.push(reason);
      if (op?.type === "delete_connections" && op?.all === true) {
        reasons.push("delete_connections 带 all:true，会删掉全部连线");
      }
    }
  }
  if (name === "canvas_create_generation_flow" && input?.autoRun === true) {
    reasons.push("autoRun:true 会立即提交生成，可能花模型密钥的钱");
  }
  if (name === "assets_add" && typeof input?.imageUrl === "string" && /^https?:\/\//i.test(input.imageUrl)) {
    reasons.push("assets_add 的 http(s) imageUrl 会让本机去抓任意地址");
  }
  return reasons;
}
