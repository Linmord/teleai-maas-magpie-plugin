// 模型表：天翼星辰MaaS 的 3 个对话模型（文档「星辰语义大模型 - 兼容 Chat Completions API」）
//
// /v1/models 实测返回 5 个：telechat3-438b-a24b、xing-vl2.0、xing4.0-29b-a4b、
// xing4.0-29b-intent、xing4.1-preview。其中 xing4.0-29b-intent（意图识别）不是对话模型，
// 不接；xing-vl2.0 走独立端点（telemm30b），在下面 VISION_MODELS 里接。
//
// 上下文 / 建议输入 / 建议输出（含思维链）来自文档「模型设置 - 5.2 模型限制」，
// 不再按 131072/32768 瞎估：标准模型 256K（输入 ≤192K、输出 ≤64K），
// Xing4.1-Preview 是 1M（输入 ≤896K、输出 ≤128K）。服务端只看「输入+输出 ≤ 上下文长度」，
// 表里是建议配比，不是硬上限。

/** 插件在 magpie 里的供应商 id，config / auth / 测试共用同一份 */
export const PROVIDER = "teleai-maas"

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
    // 文档：Xing4.1-Preview 上下文 1M，建议输入 ≤896K、建议输出（含思维链）≤128K
    context: 1_048_576,
    output: 131_072,
  },
  {
    id: "xing4.0-29b-a4b",
    name: "Xing4.0-29B-A4B",
    thinking: false,
    toolCall: true,
    jsonSchema: false,
    // 文档：标准模型上下文 256K，建议输入 ≤192K、建议输出（含思维链）≤64K
    context: 262_144,
    output: 65_536,
  },
  {
    id: "telechat3-438b-a24b",
    name: "TeleChat3-438B-A24B",
    thinking: false,
    toolCall: true,
    jsonSchema: true,
    // 文档：标准模型上下文 256K，建议输入 ≤192K、建议输出（含思维链）≤64K
    context: 262_144,
    output: 65_536,
  },
]

/** 上游目录里的非对话模型：不进菜单，但模型名映射里留着（用户手填也认） */
const NON_CHAT = ["xing4.0-29b-intent"]

/**
 * 视觉理解 / 文档解析模型：宿主按 chat 形状调用，插件在 chat 路径拦截改写
 * （lib/understand.mjs）。VL 走 telemm30b 端点，OCR 两个把消息里的图片转 OCR 请求。
 */
const VISION_MODELS = [
  {
    id: "Xing-VL2.0",
    name: "Xing-VL2.0",
    kind: "vision",
    input: { text: true, image: true },
    output: { text: true },
    context: 32_768,
    output_limit: 6144,
  },
  {
    id: "TeleOCR-Parse",
    name: "TeleOCR-Parse",
    kind: "ocr",
    input: { text: true, image: true },
    output: { text: true },
    context: 0,
    output_limit: 0,
  },
  {
    id: "TeleOCR-KIE",
    name: "TeleOCR-KIE",
    kind: "ocr",
    input: { text: true, image: true },
    output: { text: true },
    context: 0,
    output_limit: 0,
  },
]

/**
 * 图像 / 视频生成模型：走电信自有协议（lib/generate.mjs），不是 Chat Completions。
 * magpie 按输出的模态把它们归为 image / video 模型；用户在「设置 › 模型」里选来画图、出片。
 */
const GENERATION_MODELS = [
  {
    id: "Xing-Image2.0",
    name: "Xing-Image2.0",
    kind: "image",
    input: { text: true },
    output: { image: true },
  },
  {
    id: "Xing-Video2.1",
    name: "Xing-Video2.1",
    kind: "video",
    input: { text: true, image: true },
    output: { video: true },
  },
]

/** {image:true} → ["image"]，给 config 形态的 modalities 用 */
function modalitiesOf(caps) {
  return ["text", "image", "audio", "video", "pdf"].filter((k) => caps[k] === true)
}

/**
 * 静态模型表，同一份数据喂给两条路：
 *  - `config` 里的模型走 OpenCode 的 config 形态，只认 `modalities`/`tool_call` 这些顶层字段，
 *    不读 `capabilities`，所以两边都写，宿主才不至于把图像/视频模型当成纯文本；
 *  - `auth.provider.models` 钩子走完整 Model 形态，宿主读的是 `capabilities`，这里原样给出。
 */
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
      providerID: PROVIDER,
      name: m.name,
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      api: { id: m.id, url: BASE_URL, npm: "@ai-sdk/openai-compatible" },
      limit: { context: m.context, output: m.output },
      capabilities: caps,
      // config 形态：OpenCode 只从 modalities 推输入/输出模态
      modalities: { input: modalitiesOf(caps.input), output: modalitiesOf(caps.output) },
      tool_call: caps.toolcall,
      reasoning: caps.reasoning,
      attachment: false,
      // 免费资源包期间 cost 记 0：magpie 会据 rate 计算费用
      free: true,
    }
  }
  // 生成类模型：输出模态决定宿主把它们认成 image / video 模型，
  // 真正的协议翻译在 lib/generate.mjs 的 fetch 分支里。
  for (const m of GENERATION_MODELS) {
    const caps = {
      temperature: false,
      reasoning: false,
      attachment: m.kind === "video",
      toolcall: false,
      input: m.input,
      output: m.output,
      interleaved: false,
    }
    out[m.id] = {
      id: m.id,
      providerID: PROVIDER,
      name: m.name,
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      api: { id: m.id, url: BASE_URL, npm: "@ai-sdk/openai-compatible" },
      limit: { context: 0, output: 0 },
      capabilities: caps,
      modalities: { input: modalitiesOf(caps.input), output: modalitiesOf(caps.output) },
      tool_call: false,
      reasoning: false,
      attachment: caps.attachment,
      free: true,
    }
  }
  // 视觉 / OCR 模型：宿主当对话模型用（chat 形状），插件在 chat 路径拦截翻译
  for (const m of VISION_MODELS) {
    const caps = {
      temperature: m.kind === "vision",
      // VL 文档里支持 chat_template_kwargs.enable_thinking，思考可关；OCR 是解析不是推理
      reasoning: m.kind === "vision",
      attachment: true,
      toolcall: false,
      input: m.input,
      output: m.output,
      interleaved: false,
    }
    out[m.id] = {
      id: m.id,
      providerID: PROVIDER,
      name: m.name,
      status: "active",
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      api: { id: m.id, url: BASE_URL, npm: "@ai-sdk/openai-compatible" },
      limit: { context: m.context, output: m.output_limit },
      capabilities: caps,
      modalities: { input: modalitiesOf(caps.input), output: modalitiesOf(caps.output) },
      tool_call: false,
      reasoning: m.kind === "vision",
      attachment: true,
      free: true,
    }
  }
  return out
}

export { MODELS, NON_CHAT, GENERATION_MODELS, VISION_MODELS }
