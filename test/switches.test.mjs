import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

// 数据目录和 magpie 配置目录都指到临时目录：不碰真实 config.json / settings.json
const DATA = mkdtempSync(join(tmpdir(), "teleai-maas-sw-data-"))
const HOME = mkdtempSync(join(tmpdir(), "teleai-maas-sw-home-"))
process.env.TELEAI_MAAS_DATA = DATA
process.env.MAGPIE_HOME = HOME

const { default: teleai } = await import("../index.mjs")
const { writeConfig, readConfig } = await import("../lib/paths.mjs")
const { accountConfig, writeAccountConfig } = await import("../lib/accounts.mjs")

after(() => {
  for (const d of [DATA, HOME]) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* 删不掉不影响结果 */
    }
  }
})

const KEY = "k-live"
const COOKIE = "operToken=" + "x".repeat(40)
const APP_ID = "app-from-console"

/** 一个能过校验的控制台响应：额度接口 + 应用列表接口 */
function consoleFetch({ apps } = {}) {
  return async (url) => {
    const u = String(url)
    if (u.includes("productResource/list")) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: { list: [{ websiteProdName: "Xing4.1-Preview", yuLiangList: [{ isFree: true, balanceInit: 100, balanceValue: 99, unitName: "百万Tokens" }] }] },
        }),
        { status: 200 },
      )
    }
    if (u.includes("applicationList")) {
      return new Response(
        JSON.stringify({
          rows: apps ?? [
            { apiKey: "k-other", appName: "别的应用", appId: "app-other" },
            { apiKey: KEY, appName: "我的应用", appId: APP_ID },
          ],
        }),
        { status: 200 },
      )
    }
    // 上游 /v1/models：两把 Key 都活
    return new Response("{}", { status: 200 })
  }
}

function writeSettings(bag) {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ pluginOptions: { "teleai-maas": bag } }))
}

function clearAll() {
  rmSync(join(DATA, "config.json"), { force: true })
  rmSync(join(DATA, "console-quota.json"), { force: true })
  rmSync(join(HOME, "settings.json"), { force: true })
}

async function cookieSignIn(options) {
  const made = await teleai({}, options)
  const method = made.auth.methods.find((m) => String(m.label).includes("paste cookie"))
  return method.authorize({ cookie: COOKIE, apiKey: KEY })
}

test("auth.options：五个开关都声明了，且与读取端的默认值一致", async () => {
  const made = await teleai({}, {})
  const list = made.auth.options
  assert.ok(Array.isArray(list), "auth.options 必须是数组，界面才渲染得出来")
  const byKey = Object.fromEntries(list.map((o) => [o.key, o]))
  assert.deepEqual(Object.keys(byKey).sort(), ["allowOverage", "browserProxy", "keepProfile", "reclaimKey", "syncAppId"])
  assert.equal(byKey.reclaimKey.default, true)
  assert.equal(byKey.syncAppId.default, true)
  assert.equal(byKey.keepProfile.default, true)
  assert.equal(byKey.allowOverage.default, false, "按量计费默认不开，跟 allowOverage() 的 fallback 一致")
  assert.equal(byKey.browserProxy.default, "", "代理默认留空，跟随系统")
  for (const o of list) {
    assert.ok(o.label, o.key + " 缺 label")
    assert.ok(o.description, o.key + " 缺 description")
    // browserProxy 是文本选项，其余都是布尔
    if (o.key === "browserProxy") assert.equal(typeof o.default, "string", o.key + " 的 default 必须是字符串")
    else assert.equal(typeof o.default, "boolean", o.key + " 的 default 必须是布尔")
    assert.ok(o.labels?.zh, o.key + " 缺中文标签")
    assert.ok(o.descriptions?.zh, o.key + " 缺中文说明")
  }
})

test("browserProxy：登录提示里问代理，空值合法，写错的地址本地拒掉", async () => {
  const made = await teleai({}, {})
  const method = made.auth.methods.find((m) => m.id === "console")
  const prompt = method.prompts.find((p) => p.key === "proxy")
  assert.ok(prompt, "浏览器登录应当问一次代理")
  assert.equal(prompt.validate(""), undefined, "留空 = 跟随系统，要合法")
  assert.equal(prompt.validate("direct"), undefined)
  assert.equal(prompt.validate("http://127.0.0.1:7890"), undefined)
  assert.equal(prompt.validate("socks5://127.0.0.1:7890"), undefined)
  assert.match(prompt.validate("garbage"), /http:\/\/host:port/)
  assert.match(prompt.validate("socks4://127.0.0.1:1080"), /只支持 http/)
  assert.match(prompt.validate("http://127.0.0.1"), /没有端口/)
})

test("syncAppId 开：appId 跟着生效的那把 Key 走，不是列表第一个", async () => {
  clearAll()
  const out = await cookieSignIn({ fetch: consoleFetch() })
  assert.equal(out.type, "success")
  const cfg = accountConfig(KEY)
  assert.equal(cfg.consoleApiKey, KEY)
  assert.equal(cfg.consoleAppId, APP_ID, "应当取 k-live 那个应用的 ID，不是 rows[0] 的 app-other")
  clearAll()
})

test("syncAppId 关：只写 Key，appId 保留原值不动", async () => {
  clearAll()
  writeAccountConfig(KEY, { consoleAppId: "hand-picked" })
  writeSettings({ syncAppId: false })
  const out = await cookieSignIn({ fetch: consoleFetch() })
  assert.equal(out.type, "success")
  const cfg = accountConfig(KEY)
  assert.equal(cfg.consoleApiKey, KEY)
  assert.equal(cfg.consoleAppId, "hand-picked", "关掉后手工配的 ID 必须活下来")
  clearAll()
})

test("reclaimKey 关：控制台那把不进候选，没填 Key 就失败并说清原因", async () => {
  clearAll()
  writeSettings({ reclaimKey: false })
  const made = await teleai({}, { fetch: consoleFetch() })
  const method = made.auth.methods.find((m) => String(m.label).includes("paste cookie"))
  const out = await method.authorize({ cookie: COOKIE })
  assert.equal(out.type, "failed")
  assert.match(out.error, /自动创建 \/ 领回 API Key/)
  clearAll()
})

test("reclaimKey 关 + 自己填了 Key：照样登录成功", async () => {
  clearAll()
  writeSettings({ reclaimKey: false })
  const out = await cookieSignIn({ fetch: consoleFetch() })
  assert.equal(out.type, "success")
  assert.equal(accountConfig(KEY).consoleApiKey, KEY)
  clearAll()
})

test("allowOverage 走 settings.json 也能生效", async () => {
  clearAll()
  writeSettings({ allowOverage: true })
  // 上游一律 200；这个用例只验额度闸放不放行，不该真打网络
  const made = await teleai({}, { fetch: async () => new Response("{}", { status: 200 }) })
  // 塞一份「全用光」的额度缓存，让请求路径上的闸门有读数
  writeFileSync(
    join(DATA, "console-quota.json"),
    JSON.stringify({ at: Date.now(), models: [{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: null }] }),
  )
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  const res = await loader.fetch("https://api-maas.teleai.com.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "xing4.1-preview", messages: [{ role: "user", content: "hi" }] }),
    headers: { "content-type": "application/json" },
  })
  assert.notEqual(res.status, 429, "开关打开后不该被额度闸拦")
  clearAll()
})

test("allowOverage 没开：额度见底就 429，报错指向那个开关", async () => {
  clearAll()
  const made = await teleai({}, { fetch: async () => new Response("{}", { status: 200 }) })
  writeFileSync(
    join(DATA, "console-quota.json"),
    JSON.stringify({ at: Date.now(), models: [{ name: "Xing4.1-Preview", init: 100, value: 0, unit: "百万Tokens", paid: null }] }),
  )
  const loader = await made.auth.loader(async () => ({ type: "api", key: KEY }))
  const res = await loader.fetch("https://api-maas.teleai.com.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "xing4.1-preview", messages: [{ role: "user", content: "hi" }] }),
    headers: { "content-type": "application/json" },
  })
  assert.equal(res.status, 429)
  const body = await res.json()
  assert.match(body.error.message, /allowOverage/, "报错要说出开关名，用户才知道去哪打开")
  clearAll()
})
