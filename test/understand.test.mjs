import assert from "node:assert/strict"
import { test } from "node:test"

import {
  DEFAULT_KIE_SCHEMA,
  OCR_KIE_URL,
  OCR_PARSE_URL,
  OCR_RESULT_URL,
  VL_TIMEOUT_MS,
  VL_URL,
  chatCompletion,
  classifyImage,
  extractMessages,
  kieSchemaFromText,
  ocrKie,
  ocrParse,
  toVlBody,
  vlChat,
} from "../lib/understand.mjs"

const KEY = "test-key"
const APP = "app-1"
const IMG_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="

/** 按 URL/方法路由的假上游，记录调用 */
function fakeFetch(routes) {
  const calls = []
  const fn = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase()
    calls.push({ url, method, headers: init.headers, body: init.body })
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

/** vlChat 发的是 Headers 实例，其他分支发普通对象：统一取一次 */
const hdr = (headers, name) => (typeof headers?.get === "function" ? headers.get(name) : headers?.[name])

const userWithImage = (url, text = "") => ({
  messages: [{ role: "user", content: [...(text ? [{ type: "text", text }] : []), { type: "image_url", image_url: { url } }] }],
})

test("extractMessages：字符串 content 只算文本，数组里的 image_url 才算图", () => {
  const plain = extractMessages([{ role: "user", content: "你好" }])
  assert.equal(plain.text, "你好")
  assert.deepEqual(plain.images, [])

  const mixed = extractMessages([
    { role: "system", content: "系统提示" },
    { role: "user", content: [{ type: "text", text: "解析这张" }, { type: "image_url", image_url: { url: "https://a/b.png" } }] },
  ])
  assert.equal(mixed.text, "系统提示\n解析这张")
  assert.deepEqual(mixed.images, ["https://a/b.png"])
})

test("classifyImage：data URL → base64(1)，http(s) → URL(0)，裸 base64 也认", () => {
  assert.deepEqual(classifyImage(IMG_DATA), { image: "iVBORw0KGgoAAAANSUhEUg==", image_type: 1 })
  assert.deepEqual(classifyImage("https://a/b.png"), { image: "https://a/b.png", image_type: 0 })
  const bare = "A".repeat(80)
  assert.deepEqual(classifyImage(bare), { image: bare, image_type: 1 })
  assert.equal(classifyImage("算了吧"), null)
})

test("kieSchemaFromText：消息里的 JSON schema 能用就用，坏 JSON 回退默认", () => {
  const custom = kieSchemaFromText('请抽取：{"type":"object","properties":{"发票号":{"type":"string"}}}')
  assert.deepEqual(custom, { type: "object", properties: { 发票号: { type: "string" } } })
  assert.equal(kieSchemaFromText("没有 schema 的普通文本"), null)
  assert.equal(kieSchemaFromText('{"type":"object","properties":'), null)
  assert.equal(DEFAULT_KIE_SCHEMA.properties["公民身份号码"].type, "string")
})

test("kieSchemaFromText：非 string 的字段类型被强制成 string（接口 V1.0 只支持 String）", () => {
  const custom = kieSchemaFromText('{"type":"object","properties":{"金额":{"type":"number"},"日期":{"type":"string"},"已盖章":{"type":"boolean"}}}')
  assert.deepEqual(custom, {
    type: "object",
    properties: { 金额: { type: "string" }, 日期: { type: "string" }, 已盖章: { type: "string" } },
  })
})

test("toVlBody：model 统一成 TeleAI/TeleMM，其余原样", () => {
  const { body } = toVlBody(JSON.stringify({ model: "xing-vl2.0", messages: [{ role: "user", content: "hi" }] }))
  const parsed = JSON.parse(body)
  assert.equal(parsed.model, "TeleAI/TeleMM")
  assert.deepEqual(parsed.messages, [{ role: "user", content: "hi" }])
  assert.equal(toVlBody("not json").body, "not json")
})

test("chatCompletion：标准 chat.completion 形状，content 是结果文本", async () => {
  const res = chatCompletion("TeleOCR-Parse", "# 标题\n\n正文")
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.model, "TeleOCR-Parse")
  assert.equal(body.choices[0].message.role, "assistant")
  assert.equal(body.choices[0].message.content, "# 标题\n\n正文")
  assert.equal(body.choices[0].finish_reason, "stop")
})

test("ocrParse：没有图片直接 400，不打上游", async () => {
  let called = 0
  const f = async () => {
    called += 1
    return jsonRes({})
  }
  const res = await ocrParse(JSON.stringify({ messages: [{ role: "user", content: "只有文字" }] }), { key: KEY, appId: APP, doFetch: f })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "missing_image")
  assert.match(body.error.message, /jpg/)
  assert.equal(called, 0)
})

test("ocrParse：data URL 走 base64 提交，轮询到 words_result 后包成 chat.completion", async () => {
  const f = fakeFetch([
    {
      match: (u, m) => m === "POST" && u === OCR_PARSE_URL,
      reply: () => jsonRes({ code: "10000", data: { requestId: "rq-1" } }),
    },
    {
      match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL),
      // 真实形状：没有 status，完成信号是顶层 code=10000 + data.words_result（实测）
      reply: () => jsonRes({ code: "10000", flag: 1, data: { words_result: [{ markdown: "# 标题" }, { markdown: "正文" }], timeSecond: 1.2 } }),
    },
  ])
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f, pollMs: 0 })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.model, "TeleOCR-Parse")
  assert.equal(body.choices[0].message.content, "# 标题\n\n正文")

  const submit = JSON.parse(f.calls[0].body)
  assert.equal(submit.image, "iVBORw0KGgoAAAANSUhEUg==")
  assert.equal(submit.image_type, 1, "data URL 用 base64 形态")
  assert.equal(submit.return_mode, 1, "拉取模式")
  assert.ok(submit.seqid)
  assert.equal(f.calls[0].headers["x-app-id"], APP)
  assert.match(f.calls[1].url, /requestId=rq-1$/)
})

test("ocrParse：http(s) 图片用 URL 形态提交（image_type=0）", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u === OCR_PARSE_URL, reply: () => jsonRes({ code: "10000", data: { requestId: "rq-2" } }) },
    {
      match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL),
      reply: () => jsonRes({ code: "10000", flag: 1, data: { words_result: [{ markdown: "ok" }] } }),
    },
  ])
  await ocrParse(JSON.stringify(userWithImage("https://a/b.png")), { key: KEY, appId: APP, doFetch: f, pollMs: 0 })
  const submit = JSON.parse(f.calls[0].body)
  assert.equal(submit.image, "https://a/b.png")
  assert.equal(submit.image_type, 0)
})

test("ocrParse：上游 403 code=10011013 映射成补 consoleAppId 的指引", async () => {
  const f = async () =>
    new Response(JSON.stringify({ code: "10011013", message: "该appid无访问权限", errorType: "REQUEST_REJECTED" }), { status: 403 })
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f })
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
})

test("ocrParse：上游 HTTP 429 code=10011041 报无余额，不是 502 通用错", async () => {
  const f = async () => new Response(JSON.stringify({ code: "10011041", message: "账户无余额" }), { status: 429 })
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f })
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.equal(body.error.code, "insufficient_quota")
  assert.match(body.error.message, /无余额|订单已失效/)
})

test("ocrParse：HTTP 200 但 body code=10011041 也报无余额，不当「没有 requestId」", async () => {
  const f = async () => jsonRes({ code: "10011041", message: "订单已失效" })
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f })
  assert.equal(res.status, 429)
  assert.equal((await res.json()).error.code, "insufficient_quota")
})

test("ocrParse：解析完成但没有 markdown 报 502 empty_result，真超时才报 504", async () => {
  const empty = fakeFetch([
    { match: (u, m) => m === "POST" && u === OCR_PARSE_URL, reply: () => jsonRes({ code: "10000", data: { requestId: "rq-e" } }) },
    // 完成信号是 code=10000，但 words_result 为空 → 502 empty_result
    { match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL), reply: () => jsonRes({ code: "10000", flag: 1, data: { words_result: [] } }) },
  ])
  const done = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: empty, pollMs: 0 })
  assert.equal(done.status, 502)
  assert.equal((await done.json()).error.code, "empty_result")

  const never = fakeFetch([
    { match: (u, m) => m === "POST" && u === OCR_PARSE_URL, reply: () => jsonRes({ code: "10000", data: { requestId: "rq-t" } }) },
    // 真实「处理中」形状：只有 code=990003 和 message，没有 data
    { match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL), reply: () => jsonRes({ code: "990003", message: "任务处理中" }) },
  ])
  const timedOut = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: never, pollMs: 0, timeoutMs: 30 })
  assert.equal(timedOut.status, 504)
  assert.match((await timedOut.json()).error.message, /超时/)
})

test("ocrParse：完成响应没有 status 字段也认（回归：曾因此一直轮询到超时）", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u === OCR_PARSE_URL, reply: () => jsonRes({ msg: "调用成功", code: "10000", requestId: "rq-nostatus" }) },
    {
      match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL),
      reply: () => jsonRes({ code: "10000", flag: 1, data: { words_result: [{ markdown: "# 简历", pages: [] }], timeSecond: 0.8 } }),
    },
  ])
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f, pollMs: 0 })
  assert.equal(res.status, 200, "没有 status 字段也要判完成，不能等到超时")
  assert.equal((await res.json()).choices[0].message.content, "# 简历")
})

test("ocrParse：只有 pages[].md_str 时按页拼出 markdown", async () => {
  const f = fakeFetch([
    { match: (u, m) => m === "POST" && u === OCR_PARSE_URL, reply: () => jsonRes({ code: "10000", requestId: "rq-pages" }) },
    {
      match: (u, m) => m === "GET" && u.startsWith(OCR_RESULT_URL),
      reply: () => jsonRes({ code: "10000", flag: 1, data: { words_result: [{ pages: [{ page_id: 0, md_str: "# 第一页" }, { page_id: 1, md_str: "# 第二页" }] }] } }),
    },
  ])
  const res = await ocrParse(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f, pollMs: 0 })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "# 第一页\n\n# 第二页")
})

test("ocrParse / ocrKie：缺 appId 快速失败，不打上游", async () => {
  let called = 0
  const f = async () => {
    called += 1
    return jsonRes({})
  }
  for (const fn of [ocrParse, ocrKie]) {
    const res = await fn(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, doFetch: f })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, "missing_app_id")
  }
  assert.equal(called, 0)
})

test("ocrKie：默认身份证字段组，同步结果包成 chat.completion", async () => {
  const f = fakeFetch([
    {
      match: (u, m) => m === "POST" && u === OCR_KIE_URL,
      reply: () =>
        jsonRes({ code: "10000", data: { words_result: { 姓名: "张三", 性别: "女", 公民身份号码: "11010119900101001X" } } }),
    },
  ])
  const res = await ocrKie(JSON.stringify(userWithImage(IMG_DATA)), { key: KEY, appId: APP, doFetch: f })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.model, "TeleOCR-KIE")
  assert.match(body.choices[0].message.content, /姓名：张三/)
  assert.match(body.choices[0].message.content, /公民身份号码：/)

  const submit = JSON.parse(f.calls[0].body)
  assert.deepEqual(Object.keys(submit.schema.properties), ["姓名", "性别", "民族", "出生", "住址", "公民身份号码"])
  assert.equal(submit.schema.type, "object")
})

test("ocrKie：消息文本里的自定义 schema 会替换默认字段组", async () => {
  const f = fakeFetch([
    {
      match: (u, m) => m === "POST" && u === OCR_KIE_URL,
      reply: () => jsonRes({ code: "10000", data: { words_result: { 发票号: "123" } } }),
    },
  ])
  const text = '请抽取以下字段：{"type":"object","properties":{"发票号":{"type":"string"}}}'
  await ocrKie(JSON.stringify(userWithImage(IMG_DATA, text)), { key: KEY, appId: APP, doFetch: f })
  const submit = JSON.parse(f.calls[0].body)
  assert.deepEqual(submit.schema.properties, { 发票号: { type: "string" } })
})

test("vlChat：缺 appId 快速失败；有 appId 时改写到 telemm30b，响应原样透出", async () => {
  let called = 0
  const missing = await vlChat(
    "https://api-maas.teleai.com.cn/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "xing-vl2.0", messages: [] }) },
    { key: KEY, doFetch: async () => (called += 1) },
  )
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).error.code, "missing_app_id")
  assert.equal(called, 0)

  const f = fakeFetch([
    { match: (u, m) => u === VL_URL, reply: () => jsonRes({ object: "chat.completion", choices: [{ message: { content: "这是一只猫" } }] }) },
  ])
  const res = await vlChat(
    "https://api-maas.teleai.com.cn/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "xing-vl2.0", messages: [{ role: "user", content: "看图" }] }) },
    { key: KEY, appId: APP, doFetch: f },
  )
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "这是一只猫")
  assert.equal(JSON.parse(f.calls[0].body).model, "TeleAI/TeleMM")
  assert.equal(hdr(f.calls[0].headers, "x-app-id"), APP)
  assert.equal(hdr(f.calls[0].headers, "authorization"), "Bearer " + KEY)
})

test("vlChat：非流式挂 VL 专用超时（默认 120 秒），流式不挂 abort", async () => {
  const seen = []
  const f = async (u, init = {}) => {
    seen.push(init.signal)
    return jsonRes({ object: "chat.completion", choices: [] })
  }
  await vlChat(
    "https://api-maas.teleai.com.cn/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "xing-vl2.0", messages: [] }) },
    { key: KEY, appId: APP, doFetch: f },
  )
  assert.ok(seen[0] instanceof AbortSignal, "非流式要能断")
  assert.equal(VL_TIMEOUT_MS, 120_000, "默认 120 秒，不是生成的 30 秒")

  const streamSeen = []
  const fs = async (u, init = {}) => {
    streamSeen.push(init.signal)
    return new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })
  }
  await vlChat(
    "https://api-maas.teleai.com.cn/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "xing-vl2.0", messages: [], stream: true }) },
    { key: KEY, appId: APP, doFetch: fs },
  )
  assert.equal(streamSeen[0], undefined, "流式不挂 abort，否则 SSE 会被半路掐断")
})

test("vlChat：超时报 504 而不是笼统 502", async () => {
  const f = async () => {
    const err = new Error("The operation was aborted")
    err.name = "TimeoutError"
    throw err
  }
  const res = await vlChat(
    "https://api-maas.teleai.com.cn/v1/chat/completions",
    { method: "POST", body: JSON.stringify({ model: "xing-vl2.0", messages: [] }) },
    { key: KEY, appId: APP, doFetch: f, vlTimeoutMs: 5000 },
  )
  assert.equal(res.status, 504)
  assert.match((await res.json()).error.message, /超时/)
})
