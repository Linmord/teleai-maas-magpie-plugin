// 模型表：天翼星辰MaaS 的 3 个对话模型（文档「星辰语义大模型 - 兼容 Chat Completions API」）
//
// /v1/models 实测返回 5 个：telechat3-438b-a24b、xing-vl2.0、xing4.0-29b-a4b、
// xing4.0-29b-intent、xing4.1-preview。其中 xing-vl2.0（视觉）与 xing4.0-29b-intent（意图识别）
// 不是对话模型，本插件只接 3 个 chat 模型。

export const ORIGIN = "https://api-maas.teleai.com.cn"
export const BASE_URL = ORIGIN + "/v1"

/** 文档里的模型名区分大小写；请求时统一转成下面的写法 */
const CANONICAL = {
  "xing4.1-preview": "Xing4.1-Preview",
  "xing4.0-29b-a4b": "Xing4.0-29B-A4B",
  "telechat3-438b-a24b": "TeleChat3-438B-A24B",
}

/** 请求时发给电信的 model 名（区分大小写，按文档写法） */
export function canonicalModel(id) {
  const k = String(id ?? "").toLowerCase()
  return CANONICAL[k] ?? id
}

/** 模型 id 用 /v1/models 返回的小写名，电信用户在控制台看到的也是这个 */
const MODELS = [
  {
    id: "xing4.1-preview",
    name: "Xing4.1-Preview",
    thinking: true,
    toolCall: true,
    jsonSchema: true,
    context: 131_072,
    output: 32_768,
  },
  {
    id: "xing4.0-29b-a4b",
    name: "Xing4.0-29B-A4B",
    thinking: false,
    toolCall: true,
    jsonSchema: false,
    context: 131_072,
    output: 32_768,
  },
  {
    id: "telechat3-438b-a24b",
    name: "TeleChat3-438B-A24B",
    thinking: false,
    toolCall: true,
    jsonSchema: true,
    context: 131_072,
    output: 32_768,
  },
]

/** 上游目录里的非对话模型：不进菜单，但模型名映射里留着（用户手填也认） */
const NON_CHAT = ["xing-vl2.0", "xing4.0-29b-intent"]

export function staticModels() {
  const out = {}
  for (const m of MODELS) {
    const caps = {
      temperature: true,
      reasoning: m.thinking,
      attachment: false,
      toolcall: m.toolCall,
      input: { text: true },
      output: { text: true },
      interleaved: true,
    }
    out[m.id] = {
      id: m.id,
      name: m.name,
      api: { id: m.id, url: BASE_URL, npm: "@ai-sdk/openai-compatible" },
      limit: { context: m.context, output: m.output },
      capabilities: caps,
      // 免费资源包期间 cost 记 0：magpie 会据 rate 计算费用
      free: true,
    }
  }
  return out
}

export { MODELS, NON_CHAT }
