// 请求体改写：把 OpenAI 兼容客户端（@ai-sdk/openai-compatible）发来的请求体
// 翻译成天翼星辰MaaS 认的样子。
//
// 电信文档「星辰语义大模型 - 兼容 Chat Completions API」写明的差异：
//   - max_tokens 已弃用（仍生效）→ 统一成 max_completion_tokens；
//   - reasoning_effort 三个模型都不支持（传了不报错也不生效）→ 删掉；
//   - 思考开关：Xing4.1-Preview 默认开思考，chat_template_kwargs:{"enable_thinking": false} 关闭；
//   - content 只支持 text → 剥掉 content 数组里的图片等非文本部件；
//   - 流式要拿用量必须带 stream_options.include_usage。

/** 文档写法的模型名（区分大小写） */
const CANONICAL = {
  "xing4.1-preview": "Xing4.1-Preview",
  "xing4.0-29b-a4b": "Xing4.0-29B-A4B",
  "telechat3-438b-a24b": "TeleChat3-438B-A24B",
}

export const CANONICAL_MODELS = CANONICAL

/** 任意大小写写法 → 文档写法；不认识的 id 原样返回 */
export function canonical(id) {
  return CANONICAL[String(id ?? "").toLowerCase()] ?? id
}

/** 客户端要求关闭思考时 reasoning_effort 的取值 */
export const DISABLING_EFFORTS = new Set(["none", "minimal", "off", "disable", "disabled"])

function textOnly(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content
  const kept = content
    .filter((part) => part && typeof part === "object" && (part.type === "text" || part.type === undefined))
    .map((part) => (typeof part.text === "string" ? { type: "text", text: part.text } : part))
  return kept.length === 1 && kept[0].type === "text" ? kept[0].text : kept
}

/**
 * 改写请求体，返回 JSON 字符串；解析不了或不是对象就原样返回。
 * @param {string} modelId 目录里的小写 id
 * @param {string} body 请求体 JSON 字符串
 */
export function rewriteBody(modelId, body) {
  if (typeof body !== "string" || !body) return body
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body

  if (typeof parsed.model === "string") parsed.model = canonical(modelId || parsed.model)

  if ("max_tokens" in parsed) {
    if (parsed.max_completion_tokens == null) parsed.max_completion_tokens = parsed.max_tokens
    delete parsed.max_tokens
  }
  if ("max_output_tokens" in parsed) {
    if (parsed.max_completion_tokens == null) parsed.max_completion_tokens = parsed.max_output_tokens
    delete parsed.max_output_tokens
  }

  if ("reasoning_effort" in parsed) {
    const off = DISABLING_EFFORTS.has(String(parsed.reasoning_effort).toLowerCase())
    delete parsed.reasoning_effort
    if (off) parsed.chat_template_kwargs = { enable_thinking: false }
  }
  if ("enable_thinking" in parsed) {
    const flag = parsed.enable_thinking === true
    delete parsed.enable_thinking
    parsed.chat_template_kwargs = { enable_thinking: flag }
  }
  if ("thinking" in parsed && parsed.thinking && typeof parsed.thinking === "object") {
    const t = parsed.thinking
    if (t.type === "disabled" || t.enabled === false) parsed.chat_template_kwargs = { enable_thinking: false }
    delete parsed.thinking
  }

  if (parsed.stream === true) {
    parsed.stream_options = { ...(parsed.stream_options ?? {}), include_usage: true }
  }

  if (Array.isArray(parsed.messages)) {
    for (const msg of parsed.messages) {
      if (msg && typeof msg === "object" && "content" in msg) msg.content = textOnly(msg.content)
    }
  }

  return JSON.stringify(parsed)
}

/** 从请求体里取 model；拿不到返回空串 */
export function modelOfBody(body) {
  if (typeof body !== "string" || body.length === 0) return ""
  try {
    const parsed = JSON.parse(body)
    return typeof parsed?.model === "string" ? parsed.model : ""
  } catch {
    return ""
  }
}
