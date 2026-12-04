/**
 * 多模态理解与文档解析：Xing-VL2.0 视觉对话 + TeleOCR-Parse / TeleOCR-KIE 文档解析。
 *
 * 宿主都按 OpenAI chat 形状发来（messages[].content 可带 image_url）：
 *   - Xing-VL2.0：POST /aipaas/mllm/v1/telemm30b/completions——请求/响应本身就是 chat 形状，
 *     插件只改写 URL、带 Bearer + X-APP-ID、透传 body（响应原样返回，不用翻译）。
 *   - TeleOCR-Parse：POST /aipaas/ocr/v1/xingchenOcr/multimodal 提交（return_mode=1 拉取），
 *     GET /aipaas/lm/v1/asyncResult/query?requestId=… 轮询，出 Markdown；
 *     结果包成 chat.completion 返回。
 *   - TeleOCR-KIE：POST /aipaas/ocr/v1/kie/ocr 同步返回字段-值 JSON；schema 默认用
 *     身份证字段组，消息文本里带 JSON 的话可自定义（能解析就解析）。
 *
 * 鉴权与图像生成同规则：网关按 x-app-id 识别应用，config 缺 consoleAppId 时快速失败
 * （lib/generate.mjs 的 missing_app_id 逻辑同样管这里）。
 */

import { ORIGIN } from "./models.mjs"
import { bad, jsonResponse, noBalanceFailure, readJson, timeoutSignal, upstreamFailure } from "./generate.mjs"

export const VL_URL = ORIGIN + "/aipaas/mllm/v1/telemm30b/completions"
export const OCR_PARSE_URL = ORIGIN + "/aipaas/ocr/v1/xingchenOcr/multimodal"
export const OCR_KIE_URL = ORIGIN + "/aipaas/ocr/v1/kie/ocr"
export const OCR_RESULT_URL = ORIGIN + "/aipaas/lm/v1/asyncResult/query"

/** KIE 默认抽取字段：身份证要素（仅 String 字段，PDF 只处理首页） */
export const DEFAULT_KIE_SCHEMA = {
  type: "object",
  properties: {
    姓名: { type: "string" },
    性别: { type: "string" },
    民族: { type: "string" },
    出生: { type: "string" },
    住址: { type: "string" },
    公民身份号码: { type: "string" },
  },
}

function msg(e) {
  return e && e.message ? e.message : String(e)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** chat.completion 包装：OCR 结果没有天然的选择与用量，choice 只有一席 */
export function chatCompletion(model, text) {
  return jsonResponse(200, {
    id: "chatcmpl-teleai-ocr-" + Date.now().toString(36),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

/** 带 X-APP-ID 的公共头；appId 是必填（生成同款快速失败在 index.mjs 管不到 chat 路径，这里自己管） */
function appHeaders(ctx, extra = {}) {
  const appId = String(ctx?.appId ?? "").trim()
  if (!appId) {
    return {
      error: bad(
        400,
        "该模型需要 x-app-id（应用 ID）：手动贴 API Key 的登录不会带出 consoleAppId。用控制台登录（magpie plugin login teleai-maas 或双击 login.cmd）重新登录一次自动获取，或手动在 config.json 里补 consoleAppId 字段。",
        "missing_app_id",
      ),
    }
  }
  return { headers: { "content-type": "application/json", authorization: "Bearer " + ctx.key, "x-app-id": appId, ...extra } }
}

/**
 * 从 messages 里收集图片：content 数组的 image_url 部件（data: base64 或 http(s) URL）。
 * 返回 { text, images }：text 是所有文本部件拼起来的（KIE 可从中读自定义 schema）。
 */
export function extractMessages(messages) {
  const texts = []
  const images = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const content = m?.content
    if (typeof content === "string") {
      if (content.trim()) texts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) texts.push(part.text)
      const url = part?.image_url?.url ?? part?.image_url
      if ((part.type === "image_url" || part.type === "input_image") && typeof url === "string") {
        images.push(url)
      }
    }
  }
  return { text: texts.join("\n").trim(), images }
}

/** "data:image/png;base64,xxxx" → { data: "xxxx", type: 1 }；http(s) URL → { data: url, type: 0 } */
export function classifyImage(url) {
  const s = String(url ?? "")
  const dataMatch = /^data:[^;,]+;base64,(.*)$/s.exec(s)
  if (dataMatch) return { image: dataMatch[1], image_type: 1 }
  if (/^https?:\/\//i.test(s)) return { image: s, image_type: 0 }
  // 不带前缀的裸 base64 也当 base64 处理（文档 image_type=1 就是这么用的）
  if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 64) return { image: s.replace(/\s+/g, ""), image_type: 1 }
  return null
}

/** OCR 公共入口校验：没图直接给可操作的 400，不打上游 */
function noImageGuard(images, model) {
  if (images.length) return null
  return bad(
    400,
    model + " 需要图片：在消息里附上要解析的图片（支持 jpg / png / bmp / webp / pdf，≤10M，PDF 仅 Parse 支持多页、KIE 只处理首页）。",
    "missing_image",
  )
}

/** TeleOCR-Parse：提交 + 轮询 asyncResult/query，把 Markdown 打包成 chat.completion */
export async function ocrParse(rawBody, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let input
  try {
    input = JSON.parse(rawBody || "{}")
  } catch {
    return bad(400, "请求体不是合法 JSON")
  }
  const { images } = extractMessages(input?.messages)
  const guard = noImageGuard(images, "TeleOCR-Parse")
  if (guard) return guard
  const auth = appHeaders(ctx)
  if (auth.error) return auth.error

  const seqid = "teleai-parse-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
  // 只发第一张：接口一次解析一份文档，多图静默忽略（README 有写明）
  const images_ = images.map(classifyImage)
  if (images_.some((x) => !x)) {
    return bad(400, "图片地址认不出来：只支持 data:image base64 或 http(s) URL。", "bad_image")
  }
  const body = {
    seqid,
    image: images_[0].image,
    image_type: images_[0].image_type,
    return_mode: 1,
  }
  if (Number.isFinite(Number(input?.needed_pages)) && Number(input.needed_pages) > 0) body.needed_pages = Number(input.needed_pages)
  if (typeof input?.html_escape === "boolean") body.html_escape = input.html_escape

  let data
  let res
  try {
    res = await doFetch(OCR_PARSE_URL, { method: "POST", headers: auth.headers, body: JSON.stringify(body), signal: timeoutSignal(ctx) })
    data = await readJson(res)
  } catch (e) {
    return bad(502, "OCR 提交失败：" + msg(e))
  }
  if (!res.ok) return upstreamFailure(res, data, "TeleOCR-Parse 提交")
  const noBalance = noBalanceFailure(data)
  if (noBalance) return noBalance
  const requestId = data?.data?.requestId ?? data?.requestId
  if (!requestId) return bad(502, "OCR 提交成功但没有 requestId（上游：" + JSON.stringify(data).slice(0, 200) + "）")

  const pollMs = ctx.pollMs ?? 1500
  const deadline = Date.now() + (ctx.timeoutMs ?? 120_000)
  let last = data
  let finished = false
  while (Date.now() < deadline) {
    await sleep(pollMs)
    let poll
    try {
      poll = await doFetch(OCR_RESULT_URL + "?requestId=" + encodeURIComponent(requestId), {
        method: "GET",
        headers: auth.headers,
        signal: timeoutSignal(ctx),
      })
      last = await readJson(poll)
    } catch (e) {
      return bad(502, "OCR 结果查询失败：" + msg(e))
    }
    if (!poll.ok) return upstreamFailure(poll, last, "TeleOCR-Parse 结果查询")
    const noMoney = noBalanceFailure(last)
    if (noMoney) return noMoney
    // 实测的真实形状（别按文档猜）：
    //   处理中 → {"code":"990003","message":"任务处理中"}   ← 没有 data
    //   完成   → {"code":"10000","flag":1,"data":{"words_result":[{"markdown":…,"pages":[…]}],"timeSecond":…}}
    // 也就是说**没有 status 字段**，完成信号是顶层 code=10000 且 words_result 就位；
    // 之前等 data.status===2 会一直等不到，图片解析完也只会报「超时」。
    const root = last?.data && typeof last.data === "object" ? last.data : last
    const words = root?.task_result?.words_result ?? root?.words_result
    const done = last?.code === "10000" || last?.flag === 1 || root?.status === 2 || root?.status === "2"
    // 完成就是完成：words_result 为空数组也算（那是「解析完但没内容」，要报 empty_result 而不是等到超时）
    if (done && Array.isArray(words)) {
      finished = true
      break
    }
    const failed = root?.status === 3 || root?.status === "3" || (last?.code && last.code !== "10000" && last.code !== "990003" && last.code !== "990004")
    if (failed) {
      return bad(502, String(root?.task_result?.error_msg || last?.message || last?.msg || "OCR 解析失败"))
    }
  }
  const root = last?.data && typeof last.data === "object" ? last.data : last
  const words = root?.task_result?.words_result ?? root?.words_result
  // 整份 markdown 优先；没有就按页拼 pages[].md_str（实测两处都可能出现，多页 PDF 尤其如此）
  const whole = (Array.isArray(words) ? words : []).map((w) => String(w?.markdown ?? "")).join("\n\n").trim()
  const paged = (Array.isArray(words) ? words : [])
    .flatMap((w) => (Array.isArray(w?.pages) ? w.pages : []))
    .map((p) => String(p?.md_str ?? ""))
    .join("\n\n")
    .trim()
  const markdown = whole || paged
  if (!markdown) {
    // 完成但没有内容 ≠ 超时：分开报，用户才知道该换张图还是再等等
    if (finished) return bad(502, "解析完成但没有 markdown 内容（上游：" + JSON.stringify(root).slice(0, 200) + "）", "empty_result")
    return bad(504, "OCR 解析超时，请稍后重试")
  }
  return chatCompletion("TeleOCR-Parse", markdown)
}

/** 从消息文本里挖 KIE 的自定义 schema：第一段能 JSON.parse 出 {type:"object"} 的就用它 */
export function kieSchemaFromText(text) {
  const jsonMatch = /\{[\s\S]*"type"\s*:\s*"object"[\s\S]*\}/.exec(String(text ?? ""))
  if (!jsonMatch) return null
  try {
    const parsed = JSON.parse(jsonMatch[0])
    if (parsed && parsed.type === "object" && parsed.properties && typeof parsed.properties === "object") {
      // 接口 V1.0 只支持 String 字段：不管写的是什么类型，一律按 string 发
      const properties = {}
      for (const key of Object.keys(parsed.properties)) properties[key] = { type: "string" }
      return { type: "object", properties }
    }
  } catch {
    /* 掉回默认 */
  }
  return null
}

/** TeleOCR-KIE：同步接口，字段-值 JSON 包成 chat.completion */
export async function ocrKie(rawBody, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let input
  try {
    input = JSON.parse(rawBody || "{}")
  } catch {
    return bad(400, "请求体不是合法 JSON")
  }
  const { text, images } = extractMessages(input?.messages)
  const guard = noImageGuard(images, "TeleOCR-KIE")
  if (guard) return guard
  const auth = appHeaders(ctx)
  if (auth.error) return auth.error

  // 只发第一张：KIE 一次抽一份，多图静默忽略（README 有写明）
  const images_ = images.map(classifyImage)
  if (images_.some((x) => !x)) {
    return bad(400, "图片地址认不出来：只支持 data:image base64 或 http(s) URL。", "bad_image")
  }
  const schema = kieSchemaFromText(text) ?? DEFAULT_KIE_SCHEMA
  const body = {
    seqid: "teleai-kie-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
    image: images_[0].image,
    image_type: images_[0].image_type,
    schema,
  }
  if (typeof input?.html_escape === "boolean") body.html_escape = input.html_escape

  let data
  let res
  try {
    res = await doFetch(OCR_KIE_URL, { method: "POST", headers: auth.headers, body: JSON.stringify(body), signal: timeoutSignal(ctx) })
    data = await readJson(res)
  } catch (e) {
    return bad(502, "KIE 请求失败：" + msg(e))
  }
  if (!res.ok) return upstreamFailure(res, data, "TeleOCR-KIE")
  const noBalance = noBalanceFailure(data)
  if (noBalance) return noBalance
  const root = data?.data && typeof data.data === "object" ? data.data : data
  const words = root?.task_result?.words_result ?? root?.words_result
  if (!words || typeof words !== "object") {
    return bad(502, "KIE 返回里没有字段结果（上游：" + JSON.stringify(data).slice(0, 200) + "）")
  }
  const lines = Object.entries(words).map(([k, v]) => k + "：" + (v == null ? "" : String(v)))
  return chatCompletion("TeleOCR-KIE", lines.join("\n"))
}

/**
 * Xing-VL2.0：请求/响应都是 chat 形状，改写 URL 透传即可。
 * 宿主发的 model 名可能是 Xing-VL2.0 / xing-vl2.0 / TeleAI/TeleMM，发给上游统一 TeleAI/TeleMM。
 * 注意：VL 额度包在 Multimodal 目录（百万Tokens），token 求和口径不变。
 */
export function toVlBody(rawBody) {
  if (typeof rawBody !== "string" || !rawBody) return { body: rawBody }
  try {
    const parsed = JSON.parse(rawBody)
    if (parsed && typeof parsed === "object") parsed.model = "TeleAI/TeleMM"
    return { body: JSON.stringify(parsed) }
  } catch {
    return { body: rawBody }
  }
}

/**
 * VL 的请求超时默认 120 秒：真机一次视觉对话已经跑到 22.9 秒，长回答只会更久；
 * 沿用生成的 30 秒会把回答（尤其是流式）在半路掐断。
 */
export const VL_TIMEOUT_MS = 120_000

/** VL 用单独的超时；流式不挂 abort——掐断 SSE 会让宿主收到半截响应 */
function vlSignal(ctx, streaming) {
  if (streaming) return undefined
  const ms = Number(ctx?.vlTimeoutMs ?? ctx?.requestTimeoutMs ?? VL_TIMEOUT_MS)
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return AbortSignal.timeout(ms)
}

export async function vlChat(url, init = {}, ctx = {}) {
  const appId = String(ctx?.appId ?? "").trim()
  if (!appId) {
    return bad(
      400,
      "Xing-VL2.0 需要 x-app-id（应用 ID）：手动贴 API Key 的登录不会带出 consoleAppId。用控制台登录（magpie plugin login teleai-maas 或双击 login.cmd）重新登录一次自动获取，或手动在 config.json 里补 consoleAppId 字段。",
      "missing_app_id",
    )
  }
  const { body } = toVlBody(init?.body)
  let streaming = false
  try {
    streaming = JSON.parse(String(body ?? "{}"))?.stream === true
  } catch {
    /* 解析不了就按非流式处理 */
  }
  const headers = new Headers(init?.headers ?? undefined)
  headers.set("authorization", "Bearer " + ctx.key)
  headers.set("x-app-id", appId)
  if (typeof body === "string" && body && !headers.has("content-type")) headers.set("content-type", "application/json")
  let res
  try {
    res = await (ctx.doFetch ?? globalThis.fetch)(VL_URL, { ...init, body, headers, signal: vlSignal(ctx, streaming) })
  } catch (e) {
    const aborted = e && (e.name === "TimeoutError" || e.name === "AbortError")
    return bad(504, aborted ? "VL 请求超时（" + Math.round(Number(ctx?.vlTimeoutMs ?? VL_TIMEOUT_MS) / 1000) + " 秒），可以调小 max_tokens 或稍后重试" : "VL 请求失败：" + msg(e))
  }
  // 响应本身就是 chat.completion / SSE chunk，原样透出（401 由 index.mjs 补重登头）
  return res
}
