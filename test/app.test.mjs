// 应用管理：按名字找、创建、重置 Key、确保存在。

import assert from "node:assert/strict"
import { test } from "node:test"

import {
  appByName,
  createConsoleApp,
  ensurePluginApp,
  PLUGIN_APP_NAME,
  regenerateAppKey,
} from "../lib/console.mjs"

const COOKIE = "operToken=test"

const okJson = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

/** 造一行 applicationList */
const row = (appName, { appCode = "code-" + appName, appId = "id-" + appName, apiKey = "sk-" + appName, deletedStatus } = {}) => ({
  appName,
  appCode,
  appId,
  apiKey,
  ...(deletedStatus ? { deletedStatus: true } : {}),
})

// ---------- appByName ----------

test("appByName：按名字找，不区分大小写", () => {
  const rows = [row("other"), row("magpie")]
  assert.equal(appByName(rows, "magpie").appName, "magpie")
  assert.equal(appByName(rows, "MAGPIE").appName, "magpie")
  assert.equal(appByName(rows, "  magpie  ").appName, "magpie")
})

test("appByName：找不到返回 null", () => {
  assert.equal(appByName([row("other")], "magpie"), null)
  assert.equal(appByName([], "magpie"), null)
  assert.equal(appByName(null, "magpie"), null)
  assert.equal(appByName([row("magpie")], ""), null)
})

test("appByName：已删除的应用不算", () => {
  const rows = [row("magpie", { deletedStatus: true })]
  assert.equal(appByName(rows, "magpie"), null)
})

test("appByName：返回 appCode / appId / apiKey", () => {
  const hit = appByName([row("magpie", { appCode: "c1", appId: "a1", apiKey: "sk-1" })], "magpie")
  assert.equal(hit.appCode, "c1")
  assert.equal(hit.appId, "a1")
  assert.equal(hit.apiKey, "sk-1")
})

// ---------- createConsoleApp ----------

test("createConsoleApp：请求体照抄控制台表单", async () => {
  const seen = []
  const fake = async (url, init) => {
    seen.push({ url, init })
    return okJson({ code: 200, data: { appCode: "new-code" } })
  }
  const out = await createConsoleApp(COOKIE, {}, { fetch: fake })
  assert.equal(seen.length, 1)
  assert.ok(seen[0].url.includes("/application/create"))
  const body = JSON.parse(seen[0].init.body)
  assert.equal(body.appName, "magpie")
  assert.deepEqual(body.openInternet, ["1"])
  assert.equal("dyjd" in body, false, "dyjd 是界面字段，不该发出去")
  assert.equal(out.appCode, "new-code")
})

test("createConsoleApp：appName 截到 16 字符", async () => {
  let body
  const fake = async (url, init) => {
    body = JSON.parse(init.body)
    return okJson({ code: 200, data: { appCode: "x" } })
  }
  await createConsoleApp(COOKIE, { name: "a".repeat(30) }, { fetch: fake })
  assert.equal(body.appName.length, 16)
})

test("createConsoleApp：没有 Cookie 直接报错", async () => {
  await assert.rejects(() => createConsoleApp("", {}, { fetch: async () => okJson({}) }), /没有控制台 Cookie/)
})

test("createConsoleApp：控制台回错误码时抛，带原话", async () => {
  const fake = async () => okJson({ code: "10001", message: "应用名称已存在" })
  await assert.rejects(() => createConsoleApp(COOKIE, {}, { fetch: fake }), /应用名称已存在/)
})

test("createConsoleApp：HTTP 失败也抛", async () => {
  const fake = async () => okJson({ message: "服务不可用" }, 503)
  await assert.rejects(() => createConsoleApp(COOKIE, {}, { fetch: fake }), /创建应用失败 HTTP 503/)
})

test("createConsoleApp：返回不是 JSON 时抛", async () => {
  const fake = async () => new Response("<html>", { status: 200 })
  await assert.rejects(() => createConsoleApp(COOKIE, {}, { fetch: fake }), /不是 JSON/)
})

// ---------- regenerateAppKey ----------

test("regenerateAppKey：URL 里带 appCode", async () => {
  const seen = []
  const fake = async (url) => {
    seen.push(url)
    return okJson({ code: 200, data: { apiKey: "sk-new" } })
  }
  const out = await regenerateAppKey(COOKIE, "abc123", { fetch: fake })
  assert.ok(seen[0].includes("/application/updateKey/abc123"))
  assert.equal(out.apiKey, "sk-new")
})

test("regenerateAppKey：没 appCode 报错", async () => {
  await assert.rejects(() => regenerateAppKey(COOKIE, "", { fetch: async () => okJson({}) }), /没有 appCode/)
})

test("regenerateAppKey：失败时返回空 Key 不抛", async () => {
  const fake = async () => okJson({ message: "nope" }, 500)
  const out = await regenerateAppKey(COOKIE, "abc", { fetch: fake })
  assert.equal(out.apiKey, "")
})

// ---------- ensurePluginApp ----------

/** 造一个会把 create 与 list 串起来的假控制台 */
function fakeConsole({ apps = [], onCreate, onUpdateKey } = {}) {
  let list = [...apps]
  return async (url, init = {}) => {
    const u = String(url)
    if (u.includes("applicationList")) {
      return okJson({ rows: list })
    }
    if (u.includes("/application/create")) {
      const body = JSON.parse(init.body ?? "{}")
      const made = onCreate ? onCreate(body) : row(body.appName, { appCode: "new-code", appId: "new-id", apiKey: "sk-new" })
      list.push(made)
      return okJson({ code: 200, data: { appCode: made.appCode } })
    }
    if (u.includes("/application/updateKey/")) {
      const appCode = u.split("/application/updateKey/")[1]
      const key = onUpdateKey ?? "sk-regen"
      const target = list.find((r) => r.appCode === appCode)
      if (target) target.apiKey = key
      return okJson({ code: 200, data: { apiKey: key } })
    }
    return okJson({})
  }
}

test("ensurePluginApp：已有 magpie 应用就直接用，不建", async () => {
  let created = 0
  const fake = fakeConsole({
    apps: [row("magpie", { appCode: "c1", appId: "a1", apiKey: "sk-1" })],
    onCreate: () => {
      created++
      return row("magpie")
    },
  })
  const out = await ensurePluginApp(COOKIE, { fetch: fake })
  assert.equal(out.apiKey, "sk-1")
  assert.equal(out.appId, "a1")
  assert.equal(out.created, false)
  assert.equal(created, 0, "已有就不该建")
})

test("ensurePluginApp：没有 magpie 应用就建一个", async () => {
  const fake = fakeConsole({ apps: [row("other")] })
  const out = await ensurePluginApp(COOKIE, { fetch: fake })
  assert.equal(out.created, true)
  assert.equal(out.appName, "magpie")
  assert.equal(out.apiKey, "sk-new")
  assert.equal(out.appId, "new-id")
})

test("ensurePluginApp：应用在但没 Key 时重置一次", async () => {
  const fake = fakeConsole({
    apps: [row("magpie", { appCode: "c1", appId: "a1", apiKey: "" })],
  })
  const out = await ensurePluginApp(COOKIE, { fetch: fake })
  assert.equal(out.apiKey, "sk-regen")
  assert.equal(out.created, false)
})

test("ensurePluginApp：建完列表还没出现时用 create 的 appCode 兜底", async () => {
  let phase = 0
  const fake = async (url, init = {}) => {
    const u = String(url)
    if (u.includes("applicationList")) {
      phase++
      // 第一次空，create 之后还是空（模拟列表延迟）
      return okJson({ rows: [] })
    }
    if (u.includes("/application/create")) {
      return okJson({ code: 200, data: { appCode: "fallback-code" } })
    }
    if (u.includes("/application/updateKey/")) {
      return okJson({ code: 200, data: { apiKey: "sk-from-fallback" } })
    }
    return okJson({})
  }
  const out = await ensurePluginApp(COOKIE, { fetch: fake })
  assert.equal(out.created, true)
  assert.equal(out.apiKey, "sk-from-fallback", "应当用 create 给的 appCode 去换 Key")
})

test("ensurePluginApp：建应用失败时抛出，由调用方决定怎么办", async () => {
  const fake = async (url) => {
    if (String(url).includes("applicationList")) return okJson({ rows: [] })
    return okJson({ code: "10001", message: "应用数已达上限" })
  }
  await assert.rejects(() => ensurePluginApp(COOKIE, { fetch: fake }), /应用数已达上限/)
})

test("ensurePluginApp：拿不到 Key 时返回空串，不抛", async () => {
  const fake = fakeConsole({
    apps: [row("magpie", { appCode: "", appId: "a1", apiKey: "" })],
  })
  const out = await ensurePluginApp(COOKIE, { fetch: fake })
  assert.equal(out.apiKey, "")
  assert.equal(out.appId, "a1")
})

test("PLUGIN_APP_NAME：就是 magpie，且不超过 16 字符", () => {
  assert.equal(PLUGIN_APP_NAME, "magpie")
  assert.ok(PLUGIN_APP_NAME.length <= 16)
})
