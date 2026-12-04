import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const DATA = mkdtempSync(join(tmpdir(), "teleai-console-test-"))
process.env.TELEAI_MAAS_DATA = DATA
const { CACHE_TTL_MS, consoleBody, fetchConsoleApiKey, fetchQuota, parseQuota, peekQuota, remainingTokens, totalTokens, trimNumber } =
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

test("请求体：带 muluRoute（缺了会被拒），和长度 69 字节的控制台一致", () => {
  const body = consoleBody()
  assert.equal(body.muluRoute, "Semantic")
  assert.equal(body.pageNum, 1)
  assert.equal(body.pageSize, 100)
  assert.equal(JSON.stringify(body), '{"muluRoute":"Semantic","pageNum":1,"pageSize":100,"prodName":""}')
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
function fakeConsole(responses) {
  let calls = 0
  const fn = async (url, init) => {
    calls += 1
    const next = responses.shift() ?? { status: 500, text: "{}" }
    assert.equal(url, "https://console.teleai.com.cn/teleai-api/console/productResource/list")
    assert.equal(init.method, "POST")
    assert.equal(JSON.parse(init.body).muluRoute, "Semantic")
    return { ok: next.status < 400, status: next.status, text: async () => next.text }
  }
  return { fn, calls: () => calls }
}

test("fetchQuota：ttl 内直接用缓存，不再发请求", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teleai-console-cache-"))
  const fake = fakeConsole([{ status: 200, text: JSON.stringify(PAYLOAD) }])
  try {
    const first = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 })
    assert.equal(first.cached, false)
    assert.equal(first.models.length, 3)
    const second = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 + CACHE_TTL_MS - 1 })
    assert.equal(second.cached, true)
    assert.equal(fake.calls(), 1, "缓存期内不该再发请求")
    const third = await fetchQuota("a=b", { dir, fetch: fake.fn, now: 1000 + CACHE_TTL_MS + 1 })
    assert.equal(fake.calls(), 2, "过期后重新拉")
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
