/**
 * 图像 / 视频生成：把 magpie 发来的「OpenAI 风格」请求翻译成天翼星辰MaaS 的自有协议。
 *
 * magpie 宿主对生成类模型只认 OpenAI 的两套协议（反查 host 明文确认）：
 *   - 图像：POST <base>/images/generations（可选 /images/edits），响应 data[].url 或 data[].b64_json
 *   - 视频：POST <base>/videos 建任务 → GET <base>/videos/{id} 轮询 → GET <base>/videos/{id}/content 取内容
 * 而电信这两套接口都不是 Chat Completions，各有独立端点和请求/响应体：
 *   - 图像：POST /aipaas/mllm/v1/aiGeneratedImage/multimodal，扁平字段 seq_id/task_id=10001/…，
 *           return_mode=1 拉取，结果用 GET /aipaas/lm/v1/asyncResult/query?requestId=<seq_id> 回查。
 *   - 视频：POST /v1/services/aigc/video-generation/video-synthesis，异步任务用 GET /v1/tasks/{task_id} 轮询。
 * 图片/视频产物都是「带签名的相对路径」，下载时前缀拼 /aipaas-file/lm。
 *
 * 这里只做协议翻译，不碰鉴权（Bearer 由调用方传入）。
 */

import { ORIGIN } from "./models.mjs"

export const IMAGE_URL = ORIGIN + "/aipaas/mllm/v1/aiGeneratedImage/multimodal"
export const IMAGE_RESULT_URL = ORIGIN + "/aipaas/lm/v1/asyncResult/query"
export const VIDEO_SUBMIT_URL = ORIGIN + "/v1/services/aigc/video-generation/video-synthesis"
export const VIDEO_TASK_URL = (id) => ORIGIN + "/v1/tasks/" + encodeURIComponent(String(id))
export const FILE_PREFIX = ORIGIN + "/aipaas-file/lm"

/** 图像接口允许的宽高比 */
const ALLOWED_RATIOS = [
  [1, 1],
  [9, 16],
  [16, 9],
  [4, 3],
  [3, 4],
  [2, 3],
  [3, 2],
]

const VIDEO_MODEL = "Xing-Video2.1"

function num(v, dflt = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : dflt
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

function msg(e) {
  return e && e.message ? e.message : String(e)
}

export function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } })
}

export function bad(status, message, code) {
  return jsonResponse(status, { error: { message, type: "invalid_request_error", code: code || "generation_failed" } })
}

/** 带签名的相对路径 → 可下载的绝对 URL（已是绝对地址就原样返回） */
export function absFile(path) {
  const s = String(path ?? "").trim()
  if (!s) return s
  if (/^https?:\/\//i.test(s)) return s
  return FILE_PREFIX + (s.startsWith("/") ? s : "/" + s)
}

/** "1792x1024" / "1024*1536" → 最接近的允许宽高比 [w,h]；认不出就 [1,1] */
export function ratioFromSize(size) {
  // 同时认 "1792x1024" 与 "16:9" 两种写法
  const m = /(\d+)\s*(?:[x×*]|:)\s*(\d+)/i.exec(String(size ?? ""))
  if (!m) return [1, 1]
  const w = Number(m[1])
  const h = Number(m[2])
  if (!w || !h) return [1, 1]
  const want = w / h
  let best = ALLOWED_RATIOS[0]
  let bestErr = Infinity
  for (const r of ALLOWED_RATIOS) {
    const err = Math.abs(Math.log(want / (r[0] / r[1])))
    if (err < bestErr) {
      bestErr = err
      best = r
    }
  }
  return best
}

/** 视频接口允许的宽高比（注意是 "16:9" 这样的字符串，不是数组） */
const VIDEO_RATIOS = [
  ["16:9", 16, 9],
  ["4:3", 4, 3],
  ["1:1", 1, 1],
  ["3:4", 3, 4],
  ["9:16", 9, 16],
  ["21:9", 21, 9],
]

/** "720x1280" / "9:16" → 最接近的允许比例字符串（视频接口要 string） */
export function ratioStringFromSize(size) {
  const s = String(size ?? "").trim()
  let w = 0
  let h = 0
  const colon = /^(\d+)\s*:\s*(\d+)$/.exec(s)
  const cross = /(\d+)\s*[x×*]\s*(\d+)/i.exec(s)
  if (colon) {
    w = Number(colon[1])
    h = Number(colon[2])
  } else if (cross) {
    w = Number(cross[1])
    h = Number(cross[2])
  }
  if (!w || !h) return "16:9"
  const want = w / h
  let best = VIDEO_RATIOS[0]
  let bestErr = Infinity
  for (const r of VIDEO_RATIOS) {
    const err = Math.abs(Math.log(want / (r[1] / r[2])))
    if (err < bestErr) {
      bestErr = err
      best = r
    }
  }
  return best[0]
}

/** 视频清晰度：认 size 高度，≥1024 记 720P，否则看 480；默认 720P */
export function resolutionFromSize(size) {
  const m = /(\d+)\s*[x×*]\s*(\d+)/i.exec(String(size ?? ""))
  if (m) {
    const h = Math.min(Number(m[1]), Number(m[2]))
    if (h <= 540) return "480P"
  }
  return "720P"
}

function qualityValue(quality) {
  const q = String(quality ?? "").toLowerCase()
  if (q === "hd" || q === "high" || q === "highres") return "highres"
  if (q === "standard" || q === "medium" || q === "midres") return "midres"
  return "normal"
}

/** 生成不会重复的 seq_id（1~256 字符，重复会报 10903） */
function newSeqId() {
  const rand = Math.random().toString(36).slice(2, 10)
  return "teleai-" + Date.now().toString(36) + "-" + rand
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** OpenAI images 请求体 → 电信图像请求体（导出的纯函数便于单测） */
export function toImageBody(input, seqId) {
  const body = {
    seq_id: String(seqId),
    task_id: 10001,
    prompt: String(input?.prompt ?? ""),
    batch_size: clamp(Math.round(num(input?.n ?? input?.batch_size, 1)), 1, 4),
    resolution_ratio: ratioFromSize(input?.size),
    return_mode: 1,
  }
  const extra = []
  // 上游没有 style 字段：OpenAI 的 style 传过来只能忽略，不能拿它伪造一条 quality=normal
  if (input && input.quality != null) extra.push({ key: "quality", value: qualityValue(input.quality) })
  // 默认 t2i（文生图）；保留 s2v 的扩展位，用户显式传 task 才改
  if (input && input.task === "s2v") extra.push({ key: "task", value: "s2v" })
  if (extra.length) body.extra_message = extra
  return body
}

/** OpenAI videos 请求体 → 电信视频请求体 */
export function toVideoBody(input) {
  const prompt = String(input?.prompt ?? "").trim()
  const seconds = num(input?.seconds ?? input?.duration_seconds ?? input?.duration, 5)
  const size = String(input?.size ?? "")
  const parameters = {
    resolution: resolutionFromSize(size),
    duration: clamp(seconds, 5, 15),
    prompt_extend: true,
  }
  const media = []
  const frame = input?.input_reference ?? input?.first_frame ?? input?.image
  if (typeof frame === "string" && /^https?:\/\//i.test(frame)) media.push({ type: "first_frame", url: frame })
  // ratio 仅文生视频生效；带首帧图时自适应，不传
  if (!media.length) parameters.ratio = ratioStringFromSize(size)
  const body = { model: VIDEO_MODEL, input: { prompt } }
  if (media.length) body.input.media = media
  body.parameters = parameters
  return body
}

/** 电信 task_status → OpenAI 视频状态 */
export function mapStatus(status) {
  const s = String(status ?? "").toUpperCase()
  if (s === "PENDING" || s === "QUEUED" || s === "SUBMITTED") return "queued"
  if (s === "RUNNING" || s === "IN_PROGRESS" || s === "PROCESSING") return "in_progress"
  if (s === "SUCCEEDED" || s === "SUCCESS" || s === "COMPLETED") return "completed"
  if (s === "FAILED" || s === "ERROR" || s === "CANCELLED") return "failed"
  return "in_progress"
}

/**
 * created_at 要跨轮询稳定：OpenAI 语义里它是任务创建时间，不该每次轮询重算。
 * 只留最近 200 个任务，避免长期运行越攒越多。
 */
const CREATED_AT = new Map()
function createdAtOf(id) {
  const key = String(id)
  const known = CREATED_AT.get(key)
  if (known != null) return known
  const now = Math.floor(Date.now() / 1000)
  if (CREATED_AT.size >= 200) CREATED_AT.delete(CREATED_AT.keys().next().value)
  CREATED_AT.set(key, now)
  return now
}

/** 组装 OpenAI 视频对象（宿主据此轮询） */
export function openAIVideoObject({ id, status, model, seconds, size }) {
  const mapped = mapStatus(status)
  const obj = {
    id: String(id),
    object: "video",
    model: model || VIDEO_MODEL,
    created_at: createdAtOf(id),
    status: mapped,
    progress: mapped === "completed" ? 100 : mapped === "in_progress" ? 50 : 0,
  }
  if (seconds != null && seconds !== "") obj.seconds = String(seconds)
  if (size) obj.size = String(size)
  return obj
}

export async function readJson(res) {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { __text: text, __status: res?.status }
  }
}

/**
 * 单次上游请求的超时：轮询总时长由 timeoutMs 管，单次 fetch 挂住也得能断。
 * 默认 30 秒对生成/OCR 够用；VL 的对话要单独放宽（见 lib/understand.mjs 的 vlChat）。
 */
export function timeoutSignal(ctx) {
  const ms = Number(ctx?.requestTimeoutMs ?? 30_000)
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return AbortSignal.timeout(ms)
}

/**
 * 网关按 x-app-id 鉴权：不带头是 403 code=10011013「该appid无访问权限」，
 * 头和 key 不是同一个应用是 401 code=10011008「Authorization appId 与 header appId 不一致」。
 * 这两种都不是重试能好的，报错里直接给修复路径。
 */
function appIdHint(data) {
  const code = String(data?.code ?? "")
  if (code === "10011013") {
    return {
      code: "missing_app_id",
      hint: "图像接口需要 x-app-id（应用 ID），config.json 里没有 consoleAppId。用控制台登录（magpie plugin login teleai-maas 或双击 login.cmd）重新登录一次即可自动写入，或手动把控制台「应用及API Key」里的应用 ID 补进 consoleAppId 字段。",
    }
  }
  if (code === "10011008") {
    return {
      code: "app_id_mismatch",
      hint: "API Key 与 x-app-id（应用 ID）不是同一个应用。用控制台登录重新领一次配套的 key，或把 consoleAppId 改成这把 key 所属的应用 ID。",
    }
  }
  return null
}

/**
 * 账户无余额 / 订单失效：网关 code=10011041（常见 HTTP 429）。
 * OCR 有时 HTTP 200 里也带这个 code——提交路径要单独识别，否则会被当成「成功但没有 requestId」。
 */
export function noBalanceFailure(data) {
  const code = String(data?.code ?? data?.respCode ?? "")
  if (code !== "10011041") return null
  return jsonResponse(429, {
    error: {
      message: "账户无余额或订单已失效（10011041）：去 console.teleai.com.cn 充值或续订资源包后再试。",
      type: "insufficient_quota",
      code: "insufficient_quota",
    },
  })
}

/**
 * 上游非 2xx 时统一出口：把真实状态码带出去。
 *
 * 之前所有分支都只解析响应体、不看 `res.ok`，上游 500/401 会被当成「没拿到结果」，
 * 一路报成「生成超时（504）」——真实原因被埋掉，用户按提示重试也永远好不了。
 * 401 单独透出：index.mjs 会给它加 `X-Magpie-Sign-In`，宿主据此提示重新登录。
 */
export function upstreamFailure(res, data, what) {
  const status = Number(res?.status) || 502
  const detail = String(data?.message ?? data?.msg ?? data?.error?.message ?? (data?.__text ? String(data.__text).slice(0, 200) : "")).trim()
  const noBalance = noBalanceFailure(data)
  if (noBalance) return noBalance
  const appIdError = appIdHint(data)
  if (appIdError) {
    // 保持上游状态码：401 的不匹配会再被 index.mjs 补 X-Magpie-Sign-In，重新登录正是修法之一
    return jsonResponse(status, {
      error: { message: what + "：" + appIdError.hint + (detail ? "（上游：" + detail + "）" : ""), type: "invalid_request_error", code: appIdError.code },
    })
  }
  if (status === 401) {
    return jsonResponse(401, {
      error: { message: what + "：API Key 失效或未授权（401），请重新登录", type: "authentication_error", code: "unauthorized" },
    })
  }
  const suffix = detail && !/^HTTP \d+$/.test(detail) ? " · " + detail : ""
  return bad(502, what + "：上游返回 HTTP " + status + suffix, "upstream_error")
}

/** 从图像提交/回查响应里提取状态与图片列表 */
function extractImage(data) {
  if (!data || typeof data !== "object") return { pending: true }
  const code = String(data.code ?? "")
  const root = data.data && typeof data.data === "object" ? data.data : data
  const status = root?.status
  const images = root?.task_result?.out_image
  const gatewayBusy = String(data.respCode ?? "")
  if (gatewayBusy === "990003" || gatewayBusy === "990004") return { pending: true, message: data.msg }
  if (code === "990003" || code === "990004" || /处理中|processing/i.test(String(data.message ?? data.msg ?? ""))) {
    return { pending: true, message: data.message || data.msg }
  }
  if (Array.isArray(images) && images.length && (status === 2 || status === "2" || code === "10000")) {
    return { done: true, images }
  }
  if (status === 2 || status === "2") return { done: true, images: Array.isArray(images) ? images : [] }
  if (status === 0 || status === 1 || status === "0" || status === "1") return { pending: true }
  if (code === "10000" && data.flag === 1) {
    // 成功但没有图片：当作失败，避免空结果
    return { failed: true, message: "图像接口返回成功但没有图片" }
  }
  if (code && code !== "10000") return { failed: true, message: data.message || data.msg || "图像接口返回 code=" + code }
  if (status === 3 || status === "3") return { failed: true, message: data.message || data.msg || "图像生成失败" }
  return { pending: true }
}

/**
 * 处理 POST /images/generations。
 * @param {string} rawBody OpenAI 请求体 JSON
 * @param {{key:string, appId:string, doFetch?:typeof fetch, pollMs?:number, timeoutMs?:number, requestTimeoutMs?:number}} ctx
 */
export async function generateImage(rawBody, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let input
  try {
    input = JSON.parse(rawBody || "{}")
  } catch {
    return bad(400, "图像请求体不是合法 JSON")
  }
  const prompt = String(input?.prompt ?? "").trim()
  if (!prompt) return bad(400, "缺少 prompt")

  // 图像接口靠 x-app-id 识别应用：不带会被网关 403（code=10011013）直接拒，
  // 与其等上游拒绝再解释，缺了就本地快速失败并给修复指引
  const appId = String(ctx.appId ?? "").trim()
  if (!appId) {
    return bad(400, "图像生成缺少 x-app-id（应用 ID）：手动贴 API Key 的登录不会带出 consoleAppId。用控制台登录（magpie plugin login teleai-maas 或双击 login.cmd）重新登录一次自动获取，或手动在 config.json 里补 consoleAppId 字段。", "missing_app_id")
  }
  const seqId = newSeqId()
  const payload = toImageBody(input, seqId)
  const headers = { "content-type": "application/json", authorization: "Bearer " + ctx.key }
  headers["x-app-id"] = appId

  let data
  let submitted
  try {
    submitted = await doFetch(IMAGE_URL, { method: "POST", headers, body: JSON.stringify(payload), signal: timeoutSignal(ctx) })
    data = await readJson(submitted)
  } catch (e) {
    return bad(502, "图像接口请求失败：" + msg(e))
  }
  if (!submitted.ok) return upstreamFailure(submitted, data, "图像生成")

  let state = extractImage(data)
  const pollMs = ctx.pollMs ?? 1500
  const deadline = Date.now() + (ctx.timeoutMs ?? 120_000)
  while (state.pending && !state.done && !state.failed && Date.now() < deadline) {
    await sleep(pollMs)
    try {
      const res = await doFetch(IMAGE_RESULT_URL + "?requestId=" + encodeURIComponent(seqId), { method: "GET", headers, signal: timeoutSignal(ctx) })
      data = await readJson(res)
      if (!res.ok) return upstreamFailure(res, data, "图像结果查询")
      state = extractImage(data)
    } catch (e) {
      return bad(502, "图像结果查询失败：" + msg(e))
    }
  }

  if (state.failed) return bad(502, state.message || "图像生成失败")
  if (!state.done) return bad(504, "图像生成超时，请稍后重试")

  const urls = state.images.map(absFile).filter(Boolean)
  if (!urls.length) return bad(502, "上游没有返回图片")

  const wantB64 = String(input.response_format ?? "").toLowerCase() === "b64_json"
  const out = []
  for (const url of urls) {
    const item = { url }
    if (wantB64) {
      try {
        const r = await doFetch(url, { method: "GET", signal: timeoutSignal(ctx) })
        const buf = Buffer.from(await r.arrayBuffer())
        item.b64_json = buf.toString("base64")
        item.mime_type = r.headers?.get?.("content-type") || "image/png"
      } catch {
        /* 下载失败就只给 url，别让整次生成失败 */
      }
    }
    out.push(item)
  }
  return jsonResponse(200, { created: Math.floor(Date.now() / 1000), data: out })
}

function videoError(data) {
  const parts = []
  if (data?.code != null) parts.push("code=" + data.code)
  if (data?.message) parts.push(String(data.message))
  else if (data?.msg) parts.push(String(data.msg))
  return parts.length ? "视频接口返回错误（" + parts.join(" ") + "）" : "视频接口返回错误"
}

/** 处理 POST /videos：提交异步视频任务，返回 OpenAI 视频对象 */
export async function createVideo(rawBody, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let input
  try {
    input = JSON.parse(rawBody || "{}")
  } catch {
    return bad(400, "视频请求体不是合法 JSON")
  }
  const body = toVideoBody(input)
  if (!body.input.prompt) return bad(400, "缺少 prompt")

  let data
  let submitted
  try {
    submitted = await doFetch(VIDEO_SUBMIT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + ctx.key },
      body: JSON.stringify(body),
      signal: timeoutSignal(ctx),
    })
    data = await readJson(submitted)
  } catch (e) {
    return bad(502, "视频接口请求失败：" + msg(e))
  }
  if (!submitted.ok) return upstreamFailure(submitted, data, "视频生成")

  const out = data?.output || {}
  const taskId = out.task_id || data?.task_id
  if (!taskId) return bad(502, videoError(data))
  return jsonResponse(
    200,
    openAIVideoObject({ id: taskId, status: out.task_status, seconds: body.parameters.duration, size: String(input?.size ?? "") }),
  )
}

/** 处理 GET /videos/{id}：轮询任务状态 */
export async function videoStatus(id, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let data
  let res
  try {
    res = await doFetch(VIDEO_TASK_URL(id), {
      method: "GET",
      headers: { authorization: "Bearer " + ctx.key },
      signal: timeoutSignal(ctx),
    })
    data = await readJson(res)
  } catch (e) {
    return bad(502, "视频任务查询失败：" + msg(e))
  }
  if (!res.ok) return upstreamFailure(res, data, "视频任务查询")
  const out = data?.output || {}
  if (!out.task_status) return bad(502, videoError(data))
  return jsonResponse(200, openAIVideoObject({ id, status: out.task_status, model: out.model }))
}

/** 处理 GET /videos/{id}/content：任务完成后取视频字节 */
export async function videoContent(id, ctx = {}) {
  const doFetch = ctx.doFetch ?? globalThis.fetch
  let data
  let res
  try {
    res = await doFetch(VIDEO_TASK_URL(id), { method: "GET", headers: { authorization: "Bearer " + ctx.key }, signal: timeoutSignal(ctx) })
    data = await readJson(res)
  } catch (e) {
    return bad(502, "视频任务查询失败：" + msg(e))
  }
  if (!res.ok) return upstreamFailure(res, data, "视频任务查询")
  const out = data?.output || {}
  if (mapStatus(out.task_status) !== "completed") return bad(409, "视频还没生成完成")
  if (!out.video_url) return bad(502, "任务成功但没有 video_url")
  try {
    const r = await doFetch(absFile(out.video_url), { method: "GET", signal: timeoutSignal(ctx) })
    if (!r.ok) return bad(502, "下载视频失败 HTTP " + r.status)
    return new Response(r.body, {
      status: 200,
      headers: { "content-type": r.headers?.get?.("content-type") || "video/mp4" },
    })
  } catch (e) {
    return bad(502, "下载视频失败：" + msg(e))
  }
}
