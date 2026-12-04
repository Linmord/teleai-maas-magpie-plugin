import assert from "node:assert/strict"
import { test } from "node:test"

import {
  FILE_PREFIX,
  IMAGE_RESULT_URL,
  IMAGE_URL,
  VIDEO_SUBMIT_URL,
  VIDEO_TASK_URL,
  absFile,
  createVideo,
  generateImage,
  mapStatus,
  ratioFromSize,
  ratioStringFromSize,
  resolutionFromSize,
  toImageBody,
  toVideoBody,
  videoContent,
  videoStatus,
} from "../lib/generate.mjs"

const KEY = "test-key"

/** 用 URL/方法路由的假上游 */
function fakeFetch(routes) {
  const calls = []
  const fn = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase()
    calls.push({ url, method, body: init.body, headers: init.headers ?? {}, signal: init.signal })
    for (const r of routes) {
      if (r.match(url, method, init)) return r.reply(url, init, calls)
    }
    return new Response("not found: " + url, { status: 404 })
  }
  fn.calls = calls
  return fn
}

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("absFile：相对签名路径拼 aipaas-file/lm，绝对地址原样", () => {
  assert.equal(absFile("/aipaas/lm/v1/a.png"), FILE_PREFIX + "/aipaas/lm/v1/a.png")
  assert.equal(absFile("aipaas/lm/v1/a.png"), FILE_PREFIX + "/aipaas/lm/v1/a.png")
  assert.equal(absFile("https://x/y.png"), "https://x/y.png")
})

test("ratioFromSize / resolutionFromSize：常见尺寸映射", () => {
  assert.deepEqual(ratioFromSize("1024x1024"), [1, 1])
  assert.deepEqual(ratioFromSize("1792x1024"), [16, 9])
  assert.deepEqual(ratioFromSize("720x1280"), [9, 16])
  assert.deepEqual(ratioFromSize("1024x1536"), [2, 3])
  assert.deepEqual(ratioFromSize("16:9"), [16, 9])
  assert.deepEqual(ratioFromSize("看不懂"), [1, 1])
  assert.equal(resolutionFromSize("1280x720"), "720P")
  assert.equal(resolutionFromSize("854x480"), "480P")
})

test("ratioStringFromSize：视频接口要字符串比例", () => {
  assert.equal(ratioStringFromSize("720x1280"), "9:16")
  assert.equal(ratioStringFromSize("1280x720"), "16:9")
  assert.equal(ratioStringFromSize("9:16"), "9:16")
  assert.equal(ratioStringFromSize("1024x1024"), "1:1")
  assert.equal(ratioStringFromSize("看不懂"), "16:9")
})

test("toImageBody：扁平字段、task_id=10001、return_mode=1、batch 夹紧", () => {
  const b = toImageBody({ prompt: "猫", size: "1792x1024", n: 9, quality: "hd" }, "seq-1")
  assert.equal(b.seq_id, "seq-1")
  assert.equal(b.task_id, 10001)
  assert.equal(b.return_mode, 1)
  assert.deepEqual(b.resolution_ratio, [16, 9])
  assert.equal(b.batch_size, 4, "n 超过 4 夹到 4")
  assert.deepEqual(b.extra_message, [{ key: "quality", value: "highres" }])
})

test("toVideoBody：模型固定 Xing-Video2.1、秒数夹紧 [5,15]、比例仅文生视频带", () => {
  const b = toVideoBody({ prompt: "海浪", seconds: 2, size: "720x1280" })
  assert.equal(b.model, "Xing-Video2.1")
  assert.equal(b.input.prompt, "海浪")
  assert.equal(b.parameters.duration, 5, "小于 5 夹到 5")
  assert.equal(b.parameters.resolution, "720P")
  assert.equal(b.parameters.ratio, "9:16")
  assert.equal(b.parameters.prompt_extend, true)

  const withFrame = toVideoBody({ prompt: "x", input_reference: "https://a/f.png" })
  assert.deepEqual(withFrame.input.media, [{ type: "first_frame", url: "https://a/f.png" }])
  assert.equal("ratio" in withFrame.parameters, false, "带图时不传 ratio")
})

test("mapStatus：电信状态映射到 OpenAI 状态", () => {
  assert.equal(mapStatus("PENDING"), "queued")
  assert.equal(mapStatus("RUNNING"), "in_progress")
  assert.equal(mapStatus("SUCCEEDED"), "completed")
  assert.equal(mapStatus("FAILED"), "failed")
})

test("generateImage：轮询到成功后返回 url", async () => {
  let polls = 0
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ code: "10000", flag: 1, data: { status: 1 } }) },
    {
      match: (u, m) => m === "GET" && u.startsWith(IMAGE_RESULT_URL),
      reply: () => {
        polls += 1
        if (polls === 1) return jsonRes({ code: "990003", message: "任务处理中" })
        return jsonRes({ code: "10000", flag: 1, data: { status: 2, task_result: { out_image: ["/aipaas/lm/v1/f/out.png"] } } })
      },
    },
  ])
  const res = await generateImage(JSON.stringify({ prompt: "猫", response_format: "url" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.data[0].url, FILE_PREFIX + "/aipaas/lm/v1/f/out.png")
  assert.ok(polls >= 2, "至少轮询两次")
})

test("generateImage：b64_json 模式会下载并转 base64", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ code: "10000", flag: 1, data: { status: 2, task_result: { out_image: ["/aipaas/lm/v1/f/a.png"] } } }) },
    { match: (u, m) => m === "GET" && u.startsWith(FILE_PREFIX), reply: () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }) },
  ])
  const res = await generateImage(JSON.stringify({ prompt: "猫", response_format: "b64_json" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  const body = await res.json()
  assert.equal(body.data[0].b64_json, Buffer.from([1, 2, 3]).toString("base64"))
  assert.equal(body.data[0].mime_type, "image/png")
})

test("generateImage：上游失败透出 502", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ code: "10903", message: "入参校验不通过" }) },
  ])
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 502)
})

test("createVideo：提交后返回 OpenAI 视频对象（id=task_id）", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(VIDEO_SUBMIT_URL), reply: () => jsonRes({ output: { task_id: "t-1", task_status: "PENDING" }, request_id: "r-1" }) },
  ])
  const res = await createVideo(JSON.stringify({ prompt: "海浪", seconds: 8, size: "1280x720" }), { key: KEY, doFetch: f })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.id, "t-1")
  assert.equal(body.object, "video")
  assert.equal(body.status, "queued")
  // 检查发给上游的请求体
  const sent = JSON.parse(f.calls[0].body)
  assert.equal(sent.model, "Xing-Video2.1")
  assert.equal(sent.parameters.duration, 8)
  assert.equal(sent.parameters.ratio, "16:9")
})

test("videoStatus：RUNNING→in_progress、SUCCEEDED→completed", async () => {
  let status = "RUNNING"
  const f = fakeFetch([{ match: (u, m) => m === "GET" && u.startsWith(VIDEO_TASK_URL("t-1")), reply: () => jsonRes({ output: { task_status: status } }) }])
  let body = await (await videoStatus("t-1", { key: KEY, doFetch: f })).json()
  assert.equal(body.status, "in_progress")
  status = "SUCCEEDED"
  body = await (await videoStatus("t-1", { key: KEY, doFetch: f })).json()
  assert.equal(body.status, "completed")
  assert.equal(body.progress, 100)
})

test("videoContent：完成后下载视频字节", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "GET" && u.startsWith(VIDEO_TASK_URL("t-1")), reply: () => jsonRes({ output: { task_status: "SUCCEEDED", video_url: "/aipaas/lm/v1/f/v.mp4" } }) },
    { match: (u, m) => m === "GET" && u.startsWith(FILE_PREFIX), reply: () => new Response("VIDEOBYTES", { headers: { "content-type": "video/mp4" } }) },
  ])
  const res = await videoContent("t-1", { key: KEY, doFetch: f })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "video/mp4")
  assert.equal(await res.text(), "VIDEOBYTES")
})

test("videoContent：未完成返回 409", async () => {
  const f = fakeFetch([{ match: (u, m) => m === "GET" && u.startsWith(VIDEO_TASK_URL("t-1")), reply: () => jsonRes({ output: { task_status: "RUNNING" } }) }])
  const res = await videoContent("t-1", { key: KEY, doFetch: f })
  assert.equal(res.status, 409)
})

test("toImageBody：只传 style 时不伪造 quality，quality 正常才带", () => {
  const styleOnly = toImageBody({ prompt: "猫", style: "vivid" }, "s1")
  assert.equal("extra_message" in styleOnly, false, "style 上游没有对应字段，忽略而不是造一条 quality=normal")
  const withQuality = toImageBody({ prompt: "猫", quality: "hd" }, "s2")
  assert.deepEqual(withQuality.extra_message, [{ key: "quality", value: "highres" }])
})

test("generateImage：缺 appId 快速失败，不打上游", async () => {
  let calls = 0
  const f = async () => {
    calls += 1
    return new Response("x")
  }
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, doFetch: f, pollMs: 0 })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "missing_app_id")
  assert.equal(calls, 0)
})

test("generateImage：x-app-id 头取自 ctx.appId，每次上游请求都带 AbortSignal", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ code: "10000", flag: 1, data: { status: 1 } }) },
    { match: (u, m) => m === "GET" && u.startsWith(IMAGE_RESULT_URL), reply: () => jsonRes({ code: "10903", message: "终止" }) },
  ])
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 502)
  const posts = f.calls.filter((c) => c.method === "POST")
  assert.equal(posts[0].headers["x-app-id"], "APP-1")
  assert.ok(f.calls.length >= 2, "提交 + 至少一次轮询")
  assert.ok(f.calls.every((c) => c.signal instanceof AbortSignal), "每个上游请求都该带超时 signal")
})

test("generateImage：上游 403 code=10011013 映射成补 appId 指引", async () => {
  const f = async () => new Response(JSON.stringify({ code: "10011013", message: "该appid无访问权限" }), { status: 403 })
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f })
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
})

test("generateImage：上游 429 code=10011041 报无余额，不是通用 502", async () => {
  const f = async () => new Response(JSON.stringify({ code: "10011041", message: "账户无余额" }), { status: 429 })
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f })
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.equal(body.error.code, "insufficient_quota")
  assert.equal(body.error.type, "insufficient_quota")
})

test("openAIVideoObject：created_at 跨轮询稳定", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "GET" && u.startsWith(VIDEO_TASK_URL("t-stable")), reply: () => jsonRes({ output: { task_status: "RUNNING" } }) },
  ])
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    const a = await (await videoStatus("t-stable", { key: KEY, doFetch: f })).json()
    now += 5000
    const b = await (await videoStatus("t-stable", { key: KEY, doFetch: f })).json()
    assert.equal(b.created_at, a.created_at, "同一任务两次查询 created_at 不变")
  } finally {
    Date.now = realNow
  }
})

test("generateImage：上游 500 要带出真实状态码，不能报成 504 超时", async () => {
  const f = fakeFetch([{ match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ message: "内部服务异常" }, 500) }])
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 502, "上游挂了不是超时")
  const body = await res.json()
  assert.match(body.error.message, /HTTP 500/)
  assert.match(body.error.message, /内部服务异常/)
  assert.equal(body.error.code, "upstream_error")
})

test("generateImage：401 原样透出，交给宿主提示重新登录", async () => {
  const f = fakeFetch([{ match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ message: "invalid token" }, 401) }])
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "unauthorized")
  assert.equal(body.error.type, "authentication_error")
})

test("generateImage：轮询阶段上游 500 也要透出状态码", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u.startsWith(IMAGE_URL), reply: () => jsonRes({ code: "10000", flag: 1, data: { status: 1 } }) },
    { match: (u, m) => m === "GET" && u.startsWith(IMAGE_RESULT_URL), reply: () => jsonRes({ message: "查询服务不可用" }, 500) },
  ])
  const res = await generateImage(JSON.stringify({ prompt: "猫" }), { key: KEY, appId: "APP-1", doFetch: f, pollMs: 0 })
  assert.equal(res.status, 502)
  assert.match((await res.json()).error.message, /HTTP 500/)
})

test("createVideo / videoStatus：上游错误码不再被吞", async () => {
  const submitFake = fakeFetch([{ match: (u, m) => m === "POST" && u.startsWith(VIDEO_SUBMIT_URL), reply: () => jsonRes({ message: "配额不足" }, 502) }])
  const submit = await createVideo(JSON.stringify({ prompt: "海浪" }), { key: KEY, doFetch: submitFake })
  assert.equal(submit.status, 502)
  assert.match((await submit.json()).error.message, /HTTP 502/)

  const statusFake = fakeFetch([{ match: (u, m) => m === "GET" && u.startsWith(VIDEO_TASK_URL("t-1")), reply: () => jsonRes({}, 503) }])
  const status = await videoStatus("t-1", { key: KEY, doFetch: statusFake })
  assert.equal(status.status, 502)
  assert.match((await status.json()).error.message, /HTTP 503/)
})
