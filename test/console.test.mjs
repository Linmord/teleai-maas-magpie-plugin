import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const DATA = mkdtempSync(join(tmpdir(), "teleai-console-test-"))
process.env.TELEAI_MAAS_DATA = DATA
const { CACHE_TTL_MS, appForApiKey, consoleBody, fetchConsoleApiKey, fetchConsoleApps, fetchQuota, isTokenUnit, parseQuota, peekQuota, remainingTokens, totalTokens, trimNumber, usableApps } =
  await import(
  "../lib/console.mjs"
)

after(() => {
  try {
    rmSync(DATA, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
})

/** 控制台的响应（只留用得到的字段，值照抄真实返回） */
const PAYLOAD = {
  msg: "操作成功",
  code: 200,
  data: {
    total: 4,
    list: [
      { websiteProdName: "Xing4.0-29B-A4B", yuLiangList: [{ balanceInit: 100.0, balanceValue: 99.9994, unitName: "百万Tokens", isFree: true }] },
      { websiteProdName: "TeleChat3-438B-A24B", yuLiangList: [{ balanceInit: 100.0, balanceValue: 100.0, unitName: "百万Tokens", isFree: true }] },
      {
        websiteProdName: "Xing4.1-Preview",
        yuLiangList: [
          { balanceInit: 100.0, balanceValue: 99.9952, unitName: "百万Tokens", isFree: true },
          { balanceInit: 1000.0, balanceValue: 1000.0, unitName: "百万Tokens", isFree: false },
        ],
      },
    ],
  },
}

/** 第二个目录 Multimodal 的真实形状：VL 是 Tokens，OCR 两个是页/次 */
const PAYLOAD_MM = {
  msg: "操作成功",
  code: 200,
  data: {
    total: 3,
    list: [
      { websiteProdName: "Xing-VL2.0", yuLiangList: [{ balanceInit: 100.0, balanceValue: 99.5, unitName: "百万Tokens", isFree: true }] },
      { websiteProdName: "TeleOCR-Parse", yuLiangList: [{ balanceInit: 5000.0, balanceValue: 5000.0, unitName: "页", isFree: true }] },
      { websiteProdName: "TeleOCR-KIE", yuLiangList: [{ balanceInit: 5000.0, balanceValue: 4999.0, unitName: "次", isFree: true }] },
    ],
  },
}

/** 第三个目录 MultiGeneration 的真实形状：视频按秒、图片按张 */
const PAYLOAD_GEN = {
  msg: "操作成功",
  code: 200,
  data: {
    total: 2,
    list: [
      { websiteProdName: "Xing-Video2.0", yuLiangList: [{ balanceInit: 1200.0, balanceValue: 1195.0, unitName: "秒", isFree: true }] },
      { websiteProdName: "Xing-Image2.0", yuLiangList: [{ balanceInit: 1000.0, balanceValue: 983.0, unitName: "张", isFree: true }] },
    ],
  },
}

test("请求体：带 muluRoute（缺了会被拒），和长度 69 字节的控制台一致", () => {
  const body = consoleBody()
  assert.equal(body.muluRoute, "Semantic")
  assert.equal(body.pageNum, 1)
  assert.equal(body.pageSize, 100)
  assert.equal(JSON.stringify(body), '{"muluRoute":"Semantic","pageNum":1,"pageSize":100,"prodName":""}')
  assert.deepEqual(consoleBody("Multimodal"), { muluRoute: "Multimodal", pageNum: 1, pageSize: 100, prodName: "" }, "第二个目录按参数给")
  assert.deepEqual(
    consoleBody("MultiGeneration"),
    { muluRoute: "MultiGeneration", pageNum: 1, pageSize: 100, prodName: "" },
    "图像 / 视频生成在第三个目录",
  )
})

test("CONSOLE_ROUTES：三个目录，MultiGeneration 就是生成模型那栏", async () => {
  const { CONSOLE_ROUTES } = await import("../lib/console.mjs")
  assert.deepEqual(CONSOLE_ROUTES, ["Semantic", "Multimodal", "MultiGeneration"])
})

test("isTokenUnit：百万Tokens 进 token 求和，页/次不进", () => {
  assert.equal(isTokenUnit("百万Tokens"), true)
  assert.equal(isTokenUnit("Tokens"), true)
  assert.equal(isTokenUnit("页"), false)
  assert.equal(isTokenUnit("次"), false)
  assert.equal(isTokenUnit(undefined), false)
})

test("remaining/totalTokens：页/次单位的包不混进 token 求和", () => {
  const models = [
    { name: "Xing4.1-Preview", init: 100, value: 90, unit: "百万Tokens", paid: { init: 1000, value: 900 } },
    { name: "TeleOCR-Parse", init: 5000, value: 4999, unit: "页", paid: null },
    { name: "TeleOCR-KIE", init: 5000, value: 4998, unit: "次", paid: null },
    { name: "Xing-VL2.0", init: 100, value: 99, unit: "百万Tokens", paid: null },
  ]
  assert.equal(totalTokens(models), (100 + 1000 + 100) * 1e6, "只有 Tokens 单位的包参与求和")
  assert.ok(Math.abs(remainingTokens(models) - (90 + 900 + 99) * 1e6) < 1e-6)
})

test("parseQuota：免费包放顶层，付费包放 paid", () => {
  const { models } = parseQuota(PAYLOAD)
  assert.deepEqual(models.map((m) => m.name), ["Xing4.0-29B-A4B", "TeleChat3-438B-A24B", "Xing4.1-Preview"])
  assert.equal(models[0].init, 100)
  assert.equal(models[0].value, 99.9994)
  assert.equal(models[0].unit, "百万Tokens")
  assert.equal(models[0].paid, null)
  assert.deepEqual(models[2].paid, { init: 1000, value: 1000 })
})

test("parseQuota：结构不对时返回空列表，不抛错", () => {
  assert.deepEqual(parseQuota(null), { models: [] })
  assert.deepEqual(parseQuota({ code: 500, msg: "查询失败" }), { models: [] })
  assert.deepEqual(parseQuota({ data: { list: "nope" } }), { models: [] })
})

test("parseQuota：只有付费包的模型（免费活动已结束）不能被当成免费包", () => {
  const payload = {
    code: 200,
    data: {
      list: [
        {
          websiteProdName: "Xing4.1-Preview",
          yuLiangList: [{ balanceInit: 1000.0, balanceValue: 954.69, unitName: "百万Tokens", isFree: false }],
        },
      ],
    },
  }
  const [m] = parseQuota(payload).models
  assert.equal(m.init, 0, "没有免费包就是 0，别拿付费包顶替")
  assert.equal(m.value, 0)
  assert.equal(m.unit, "百万Tokens", "单位回退到付费包")
  assert.deepEqual(m.paid, { init: 1000, value: 954.69 })
})
test("parseQuota：没有任何资源包的条目不进面板（否则多一行 0 / 0）", () => {
  const payload = {
    code: 200,
    data: {
      list: [
        { websiteProdName: "报警短信", yuLiangList: null },
        { websiteProdName: "Xing-Image2.0", yuLiangList: [{ balanceInit: 1000, balanceValue: 983, unitName: "张", isFree: true }] },
        { websiteProdName: "空包模型", yuLiangList: [] },
      ],
    },
  }
  assert.deepEqual(parseQuota(payload).models.map((m) => m.name), ["Xing-Image2.0"])
})

test("剩余 / 总量按百万 tokens 换算成 tokens（含付费包）", () => {
  const { models } = parseQuota(PAYLOAD)
  assert.equal(totalTokens(models), (100 + 100 + 100 + 1000) * 1e6)
  assert.ok(Math.abs(remainingTokens(models) - (99.9994 + 100 + 99.9952 + 1000) * 1e6) < 1e-6)
})

test("trimNumber：去掉多余的 0，大的加千分位", () => {
  assert.equal(trimNumber(99.9994), "99.9994")
  assert.equal(trimNumber(100), "100")
  assert.equal(trimNumber(0), "0")
  assert.equal(trimNumber(1234567), "1,234,567")
  assert.equal(trimNumber(1000.5), "1,000.5")
  assert.equal(trimNumber("abc"), "0")
})

/** 假的控制台：记录调用次数，按需返回响应 */
function fakeConsole(responses, fallback = { status: 200, text: JSON.stringify(PAYLOAD) }) {
  let calls = 0
  const fn = async (url, init) => {
    calls += 1
    const next = responses.shift() ?? fallback
    assert.equal(url, "https://console.teleai.com.cn/teleai-api/console/productResource/list")
    assert.equal(init.method, "POST")
    const route = JSON.parse(init.body).muluRoute
    assert.ok(["Semantic", "Multimodal", "MultiGeneration"].includes(route), "目录只拉这三个：" + route)
    return { ok: next.status < 400, status: next.status, text: async () => next.text }
  }
  return { fn, calls: () => calls }
}

test("fetchQuota：三个目录各拉一次，VL/OCR/生成模型的包都进面板", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-mm-"))
  const seenRoutes = []
  const byRoute = { Semantic: PAYLOAD, Multimodal: PAYLOAD_MM, MultiGeneration: PAYLOAD_GEN }
  const fn = async (url, init) => {
    const route = JSON.parse(init.body).muluRoute
    seenRoutes.push(route)
    return { ok: true, status: 200, text: async () => JSON.stringify(byRoute[route] ?? PAYLOAD) }
  }
  try {
    const out = await fetchQuota("a=b", { dir, fetch: fn, now: 0 })
    assert.deepEqual(seenRoutes, ["Semantic", "Multimodal", "MultiGeneration"], "每个目录各拉一次")
    assert.equal(out.cached, false)
    assert.deepEqual(out.models.map((m) => m.name), [
      "Xing4.0-29B-A4B",
      "TeleChat3-438B-A24B",
      "Xing4.1-Preview",
      "Xing-VL2.0",
      "TeleOCR-Parse",
      "TeleOCR-KIE",
      "Xing-Video2.0",
      "Xing-Image2.0",
    ])
    assert.equal(out.models.find((m) => m.name === "TeleOCR-Parse").unit, "页")
    assert.equal(out.models.find((m) => m.name === "TeleOCR-KIE").unit, "次")
    const video = out.models.find((m) => m.name === "Xing-Video2.0")
    assert.deepEqual(
      { init: video.init, value: video.value, unit: video.unit, paid: video.paid },
      { init: 1200, value: 1195, unit: "秒", paid: null },
      "视频包按秒，余量与总量都得原样留着",
    )
    assert.equal(out.models.find((m) => m.name === "Xing-Image2.0").unit, "张")
    // 秒 / 张不是 token 口径：不能混进 token 求和，否则对话会被误拦
    assert.equal(totalTokens(out.models), (100 + 100 + 100 + 100 + 1000) * 1e6)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：目录路由不存在就跳过那一栏，不拖垮别的目录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-missing-"))
  const byRoute = {
    Semantic: PAYLOAD,
    Multimodal: { code: 500, msg: "查询失败！目录路由不存在：Multimodal" },
    MultiGeneration: PAYLOAD_GEN,
  }
  const fn = async (url, init) => {
    const route = JSON.parse(init.body).muluRoute
    return { ok: true, status: 200, text: async () => JSON.stringify(byRoute[route]) }
  }
  try {
    const out = await fetchQuota("a=b", { dir, fetch: fn, now: 0 })
    assert.equal(out.stale, undefined, "这不是失败，不该标 stale")
    assert.deepEqual(out.models.map((m) => m.name), ["Xing4.0-29B-A4B", "TeleChat3-438B-A24B", "Xing4.1-Preview", "Xing-Video2.0", "Xing-Image2.0"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：一个目录挂了整批回退旧缓存，不给半份数据", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-half-"))
  try {
    writeFileSync(join(dir, "console-quota.json"), JSON.stringify({ at: 0, models: [{ name: "旧数据", init: 100, value: 90, unit: "百万Tokens", paid: null }] }))
    let call = 0
    const fn = async () => {
      call += 1
      if (call === 1) return { ok: true, status: 200, text: async () => JSON.stringify(PAYLOAD) }
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 500, msg: "服务异常，请稍后重试。" }) }
    }
    const out = await fetchQuota("a=b", { dir, fetch: fn, now: 10 * CACHE_TTL_MS })
    assert.equal(out.stale, true)
    assert.equal(out.models[0].name, "旧数据")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：ttl 内直接用缓存，不再发请求", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-cache-"))
  const fake = fakeConsole([])
  try {
    const first = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 })
    assert.equal(first.cached, false)
    assert.equal(first.models.length, 3)
    assert.equal(fake.calls(), 3, "首次刷新拉三个目录")
    const second = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 + CACHE_TTL_MS - 1 })
    assert.equal(second.cached, true)
    assert.equal(fake.calls(), 3, "缓存期内不该再发请求")
    const third = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 + CACHE_TTL_MS + 1 })
    assert.equal(fake.calls(), 6, "过期后重新拉三个目录")
    assert.equal(third.models.length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：控制台出错时回退到旧缓存并标 stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-stale-"))
  try {
    writeFileSync(join(dir, "console-quota.json"), JSON.stringify({ at: 0, models: [{ name: "旧数据", init: 100, value: 90, unit: "百万Tokens", paid: null }] }))
    const fake = fakeConsole([{ status: 200, text: JSON.stringify({ code: 401, msg: "登录已失效" }) }])
    const out = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 10 * CACHE_TTL_MS })
    assert.equal(out.stale, true)
    assert.equal(out.models[0].name, "旧数据")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：没有缓存又失败时抛出（调用方要 catch）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-fail-"))
  const fake = fakeConsole([{ status: 502, text: "bad gateway" }])
  try {
    await assert.rejects(() => fetchQuota("a=b", { dir, fetch: fake.fn, now: 0 }), /HTTP 502/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：没登录（code 不是 200）时报出控制台的原话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-401-"))
  const fake = fakeConsole([{ status: 200, text: JSON.stringify({ code: 401, msg: "未登录" }) }])
  try {
    await assert.rejects(() => fetchQuota("a=b", { dir, fetch: fake.fn, now: 0 }), /code=401 未登录/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("peekQuota：只读缓存，过期就当没有（请求路径上不能发网络请求）", () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-peek-"))
  try {
    writeFileSync(join(dir, "console-quota.json"), JSON.stringify({ at: 5000, models: [{ name: "X", init: 100, value: 10, unit: "百万Tokens", paid: null }] }))
    assert.equal(peekQuota({ dir, now: 5000 + 10 }).models[0].name, "X")
    assert.equal(peekQuota({ dir, now: 5000 + CACHE_TTL_MS }), null)
    assert.equal(peekQuota({ dir: join(dir, "missing"), now: 5000 }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchQuota：Cookie 里的换行被清掉，不会拼坏请求头", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-cookie-"))
  const seen = []
  const fn = async (url, init) => {
    seen.push(init.headers.cookie)
    return { ok: true, status: 200, text: async () => JSON.stringify(PAYLOAD) }
  }
  try {
    await fetchQuota("  a=b; c=d\r\n", { dir, fetch: fn, now: 0 })
    assert.equal(seen[0], "a=b; c=d")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("fetchConsoleApiKey 取第一个有 Key 且未删除的应用", async () => {
  const seen = []
  const fn = async (url, init) => {
    seen.push(url, init.headers.cookie)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        total: 3,
        rows: [
          { apiKey: "  ", appName: "空应用" },
          { apiKey: " k-1 ", appName: "测试", appId: "a1", deletedStatus: 0 },
          { apiKey: "k-2", appName: "旧的", deletedStatus: 1 },
        ],
      }),
    }
  }
  const got = await fetchConsoleApiKey("c=d", { fetch: fn })
  assert.deepEqual(got, { apiKey: "k-1", appName: "测试", appId: "a1" })
  assert.match(seen[0], /applicationList\?pageNum=1&pageSize=50$/)
  assert.equal(seen[1], "c=d")
})

test("fetchConsoleApiKey 没 Cookie / 网络挂 / 401 都返回 null", async () => {
  assert.equal(await fetchConsoleApiKey(""), null)
  const boom = async () => {
    throw new Error("net")
  }
  assert.equal(await fetchConsoleApiKey("a=b", { fetch: boom }), null)
  const denied = async () => ({ ok: false, status: 401, json: async () => ({}) })
  assert.equal(await fetchConsoleApiKey("a=b", { fetch: denied }), null)
  const empty = async () => ({ ok: true, status: 200, json: async () => ({ rows: [] }) })
  assert.equal(await fetchConsoleApiKey("a=b", { fetch: empty }), null)
})

test("usableApps：只留「有 Key 且未删除」的应用", () => {
  const rows = [
    { apiKey: "  ", appName: "空" },
    { apiKey: "k-1", appName: "A", appId: "a1" },
    { apiKey: "k-2", appName: "旧的", appId: "a2", deletedStatus: 1 },
    { appName: "没有 Key", appId: "a3" },
    null,
  ]
  const got = usableApps(rows)
  assert.equal(got.length, 1)
  assert.equal(got[0].apiKey, "k-1")
  assert.deepEqual(usableApps(null), [])
  assert.deepEqual(usableApps(undefined), [])
})

test("appForApiKey：按 Key 精确找出它自己的应用，不拿第一行硬配", () => {
  const rows = [
    { apiKey: "k-first", appName: "默认应用", appId: "app-first" },
    { apiKey: "k-second", appName: "测试2", appId: "app-second" },
  ]
  assert.deepEqual(appForApiKey(rows, "k-second"), { apiKey: "k-second", appName: "测试2", appId: "app-second" })
  assert.deepEqual(appForApiKey(rows, "  k-first  "), { apiKey: "k-first", appName: "默认应用", appId: "app-first" })
  // 找不到就 null，让调用方保留原值，绝不写一个错的 appId 进去
  assert.equal(appForApiKey(rows, "k-unknown"), null)
  assert.equal(appForApiKey(rows, ""), null)
  assert.equal(appForApiKey(null, "k-first"), null)
  // 已删除的应用不参与匹配
  assert.equal(appForApiKey([{ apiKey: "k-dead", appId: "x", deletedStatus: 1 }], "k-dead"), null)
})

test("fetchConsoleApps：回全部 rows（含已删除），不是只回第一行", async () => {
  const fn = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      rows: [
        { apiKey: "k-1", appName: "A", appId: "a1" },
        { apiKey: "k-2", appName: "B", appId: "a2" },
      ],
    }),
  })
  const rows = await fetchConsoleApps("c=d", { fetch: fn })
  assert.equal(rows.length, 2)
  assert.equal(rows[1].appId, "a2")
  assert.deepEqual(await fetchConsoleApps(""), [])
  assert.deepEqual(await fetchConsoleApps("a=b", { fetch: async () => ({ ok: false, status: 401 }) }), [])
})
