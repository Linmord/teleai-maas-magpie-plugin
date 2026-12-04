import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

// 每个测试文件是独立进程：把数据目录指到临时目录，不碰真实配置
const DATA = mkdtempSync(join(tmpdir(), "teleai-maas-test-"))
process.env.TELEAI_MAAS_DATA = DATA
const { default: teleai } = await import("../index.mjs")
const { writeConfig } = await import("../lib/paths.mjs")

after(() => {
  try {
    rmSync(DATA, { recursive: true, force: true })
  } catch {
    /* 删不掉也不影响测试结果 */
  }
})

const KEY = "test-key-host"

/** 往额度缓存里塞一份读数（peekQuota 读的就是它） */
function seedQuota(models, at = Date.now()) {
  writeFileSync(join(DATA, "console-quota.json"), JSON.stringify({ at, models }))
}

const FULL_PACK = [
  { name: "Xing4.0-29B-A4B", init: 100, value: 99.9994, unit: "百万Tokens", paid: null },
  { name: "Xing4.1-Preview", init: 100, value: 99.9952, unit: "百万Tokens", paid: { init: 1000, value: 1000 } },
]
const EMPTY_PACK = [
  { name: "Xing4.0-29B-A4B", init: 100, value: 0, unit: "百万Tokens", paid: null },
]

/** 插件的 auth.usage() 结果 */
async function usageOf(input = {}, options = {}) {
  const made = await teleai(input, options)
  return made.auth.usage(async () => ({ type: "api", key: KEY }))
}

/** 换掉全局 fetch 后调 loader.fetch；fake 是替身上游 */
async function fetchWith(options, fake, init) {
  const made = await teleai({}, options)
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  const real = globalThis.fetch
  globalThis.fetch = fake
  try {
    return await loader.fetch(
      "https://example.invalid/chat/completions",
      init ?? {
        method: "POST",
        body: JSON.stringify({ model: "xing4.1-preview", messages: [{ role: "user", content: "hi" }] }),
      },
    )
  } finally {
    globalThis.fetch = real
  }
}

const ok = () => new Response(JSON.stringify({ id: "x" }), { status: 200, headers: { "content-type": "application/json" } })

test("config：声明供应商与 3 个对话 + 2 个生成模型", async () => {
  const made = await teleai()
  const cfg = {}
  await made.config(cfg)
  const p = cfg.provider["teleai-maas"]
  assert.equal(p.api, "https://api-maas.teleai.com.cn/v1")
  assert.equal(Object.keys(p.models).length, 5)
  assert.ok(p.models["xing4.1-preview"], "对话模型还在")
  assert.equal(p.models["Xing-Image2.0"].capabilities.output.image, true)
  assert.equal(p.models["Xing-Video2.1"].capabilities.output.video, true)
  // config 形态：OpenCode 只从 modalities 推输入/输出模态，缺了它生成模型会被当纯文本
  assert.deepEqual(p.models["Xing-Image2.0"].modalities.output, ["image"])
  assert.deepEqual(p.models["Xing-Video2.1"].modalities.output, ["video"])
  assert.deepEqual(p.models["Xing-Video2.1"].modalities.input, ["text", "image"])
})

test("provider.models：回一份带 capabilities 的完整目录（宿主据此认模态）", async () => {
  const made = await teleai()
  const listed = await made.provider.models({}, {})
  assert.equal(Object.keys(listed).length, 5)
  assert.equal(listed["Xing-Image2.0"].capabilities.output.image, true)
  assert.equal(listed["Xing-Video2.1"].capabilities.output.video, true)
  assert.equal(listed["Xing-Video2.1"].capabilities.input.image, true)
  assert.equal(listed["xing4.1-preview"].capabilities.input.text, true)
})

test("config：模型声明会合并进已有 provider，不丢生成模型", async () => {
  const made = await teleai()
  const cfg = { provider: { "teleai-maas": { name: "旧名", models: { "xing4.1-preview": { id: "xing4.1-preview" } } } } }
  await made.config(cfg)
  const p = cfg.provider["teleai-maas"]
  assert.equal(p.name, "旧名", "已有字段不覆盖")
  assert.equal(p.models["xing4.1-preview"].id, "xing4.1-preview", "宿主已有的模型条目保留")
  assert.ok(p.models["Xing-Video2.1"], "新模型合并进来")
})

test("loader：换上 Bearer，模型名不动（已规范）", async () => {
  let seen
  const res = await fetchWith({}, async (url, init) => {
    seen = { url, auth: new Headers(init.headers).get("authorization"), model: JSON.parse(init.body).model }
    return ok()
  })
  assert.equal(res.status, 200)
  assert.equal(seen.auth, "Bearer " + KEY)
  assert.equal(seen.model, "Xing4.1-Preview", "改写上游认识的模型名")
  assert.equal(seen.url, "https://example.invalid/chat/completions")
})

test("loader：不认识模型直接 404，不打上游", async () => {
  let called = 0
  const res = await fetchWith(
    {},
    async () => {
      called += 1
      return ok()
    },
    { method: "POST", body: JSON.stringify({ model: "gpt-4o", messages: [] }) },
  )
  assert.equal(res.status, 404)
  assert.equal(called, 0)
  const body = await res.json()
  assert.match(body.error.message, /没有对话模型 gpt-4o/)
})

test("loader：上游 401 标成登录失效", async () => {
  const res = await fetchWith({}, async () => new Response("{}", { status: 401 }))
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("额度：控制台还有余量时照常转发", async () => {
  seedQuota(FULL_PACK)
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("额度：控制台显示用完了就 429，不打上游", async () => {
  seedQuota(EMPTY_PACK)
  let called = 0
  const res = await fetchWith({}, async () => {
    called += 1
    return ok()
  })
  assert.equal(res.status, 429)
  assert.equal(called, 0)
  const body = await res.json()
  assert.equal(body.error.code, "free_pack_exhausted")
})

test("额度：allowOverage 放行", async () => {
  seedQuota(EMPTY_PACK)
  const res = await fetchWith({ allowOverage: true }, async () => ok())
  assert.equal(res.status, 200)
})

test("额度：免费包用完但付费包还有 → 照常转发，不误判用完", async () => {
  seedQuota([{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: { init: 1000, value: 977.0882 } }])
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("usage：免费包见底但付费包有余量时不显示用完", async () => {
  seedQuota([{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: { init: 1000, value: 977.0882 } }])
  const out = await usageOf({}, { consoleCookie: "a=1" })
  const x41 = out.windows[0]
  assert.ok(x41.remaining > 0, "付费包还有 977.0882，不该显示 0")
  assert.ok(x41.used < 100, "不该显示 100% 用完")
  assert.match(x41.display, /合计剩余 977\.0882 \/ 1,100/)
})

test("额度：读数过期就不拦（宁可放行也不误伤）", async () => {
  seedQuota(EMPTY_PACK, Date.now() - 10 * 60 * 1000)
  const res = await fetchWith({}, async () => ok())
  assert.equal(res.status, 200)
})

test("usage：没有 Cookie 时不编数，提示去登录", async () => {
  rmSync(join(DATA, "console-quota.json"), { force: true })
  rmSync(join(DATA, "config.json"), { force: true })
  const out = await usageOf()
  assert.deepEqual(out.windows, [])
  assert.match(out.plan, /login/, "提示跑一次 login")
})

test("usage：有 Cookie 时报控制台每个模型的余量", async () => {
  seedQuota(FULL_PACK)
  const out = await usageOf({}, { consoleCookie: "a=1" })
  assert.equal(out.windows.length, 2)
  const x40 = out.windows.find((w) => w.name === "Xing4.0-29B-A4B")
  const x41 = out.windows.find((w) => w.name === "Xing4.1-Preview")
  assert.match(x40.display, /99\.9994 \/ 100 百万Tokens/)
  assert.match(x41.display, /付费 1,000 \/ 1,000/)
  assert.equal(x41.used, 0, "0.0048% 四舍五入到两位就是 0")
  assert.equal(x40.remaining, 100, "0.0006% 用掉的量四舍五入后余量仍是 100")
  assert.equal(out.windows[0].name, "Xing4.1-Preview", "用得多的窗口排前面，客户端只显示前几行时也看得见")
})

test("选项：第二个参数优先于 input.magpie 上的旧写法", async () => {
  const out = await usageOf({ magpie: { option: async (p, name) => (name === "consoleCookie" ? "from-magpie=1" : false) } }, { consoleCookie: "from-option=1" })
  assert.equal(out.windows.length, 2, "有缓存就显示控制台读数")
})

test("选项：magpie.option 对没设的选项返回 false，不算设置过", async () => {
  rmSync(join(DATA, "console-quota.json"), { force: true })
  const out = await usageOf({ magpie: { option: async () => false } })
  assert.deepEqual(out.windows, [])
})

/** 直接调 loader，用 options.fetch 注入上游，命中生成路由 */
async function fetchGen(url, init, fake, options = {}) {
  // 图像接口需要 consoleAppId：默认给测试种一份；seedAppId:false 模拟手动贴 key 的登录
  if (options.seedAppId !== false) writeConfig({ consoleAppId: options.consoleAppId ?? "app-test" })
  const made = await teleai({}, { fetch: fake })
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  try {
    return await loader.fetch(url, init)
  } finally {
    if (options.seedAppId !== false) rmSync(join(DATA, "config.json"), { force: true })
  }
}

test("路由：/images/generations 走图像生成，不按对话模型 404", async () => {
  const fake = async (u, m) => {
    if (String(m.method).toUpperCase() === "POST" && u.includes("/aipaas/mllm/v1/aiGeneratedImage/multimodal")) {
      return new Response(
        JSON.stringify({ code: "10000", flag: 1, data: { status: 2, task_result: { out_image: ["/aipaas/lm/v1/f/a.png"] } } }),
        { headers: { "content-type": "application/json" } },
      )
    }
    return new Response("x", { status: 404 })
  }
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫", response_format: "url" }) },
    fake,
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.data[0].url, "https://api-maas.teleai.com.cn/aipaas-file/lm/aipaas/lm/v1/f/a.png")
})

test("路由：/images/edits 明确报不支持", async () => {
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/edits",
    { method: "POST", body: JSON.stringify({ prompt: "猫" }) },
    async () => new Response("x"),
  )
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, "unsupported_operation")
})

test("路由：POST /videos 建任务", async () => {
  const fake = async (u, m) => {
    if (String(m.method).toUpperCase() === "POST" && u.endsWith("/v1/services/aigc/video-generation/video-synthesis")) {
      return new Response(JSON.stringify({ output: { task_id: "t9", task_status: "PENDING" } }), {
        headers: { "content-type": "application/json" },
      })
    }
    return new Response("x", { status: 404 })
  }
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/videos",
    { method: "POST", body: JSON.stringify({ model: "Xing-Video2.1", prompt: "海浪" }) },
    fake,
  )
  assert.equal(res.status, 200)
  assert.equal((await res.json()).id, "t9")
})

test("路由：生成路径 401 也要带 X-Magpie-Sign-In，宿主才会提示重新登录", async () => {
  const fake = async () => new Response(JSON.stringify({ message: "invalid token" }), { status: 401 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("路由：config 里没有 consoleAppId 时图像请求快速失败，并给修复指引", async () => {
  let called = 0
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    async () => {
      called += 1
      return new Response("x")
    },
    { seedAppId: false },
  )
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
  assert.match(body.error.message, /控制台登录/)
  assert.equal(called, 0, "缺 appId 就不该打上游")
})

test("路由：上游 403 code=10011013 映射成补 consoleAppId 的可操作报错", async () => {
  const fake = async () =>
    new Response(JSON.stringify({ code: "10011013", message: "该appid无访问权限", errorType: "REQUEST_REJECTED" }), { status: 403 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.error.code, "missing_app_id")
  assert.match(body.error.message, /consoleAppId/)
  assert.match(body.error.message, /该appid无访问权限/)
})

test("路由：上游 401 code=10011008（key 与 appId 不匹配）给指引，且仍标重登头", async () => {
  const fake = async () =>
    new Response(JSON.stringify({ code: "10011008", message: "header [Authorization] appId 与 header appId 不一致" }), { status: 401 })
  const res = await fetchGen(
    "https://api-maas.teleai.com.cn/v1/images/generations",
    { method: "POST", body: JSON.stringify({ model: "Xing-Image2.0", prompt: "猫" }) },
    fake,
  )
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, "app_id_mismatch")
  assert.match(body.error.message, /consoleAppId/)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired", "重新登录正是修法之一，重登提示要保留")
})
