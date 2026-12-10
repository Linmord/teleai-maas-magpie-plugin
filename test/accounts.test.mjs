// 多账号：账号 id、按账号存、迁移、Cookie 不复用。

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const DATA = mkdtempSync(join(tmpdir(), "teleai-acc-"))
process.env.TELEAI_MAAS_DATA = DATA
after(() => {
  try {
    rmSync(DATA, { recursive: true, force: true })
  } catch {
    /* 清不掉就算了 */
  }
})

const {
  accountConfig,
  accountIdOf,
  accountIds,
  clearAccountConfig,
  CONFIG_VERSION,
  consoleSignedIn,
  keyHint,
  migrateFlatConfig,
  writeAccountConfig,
} = await import("../lib/accounts.mjs")
const { readConfig, replaceConfig } = await import("../lib/paths.mjs")

const KEY_A = "sk-aaaa1111222233334444555566667777"
const KEY_B = "sk-bbbb1111222233334444555566667777"

function reset() {
  rmSync(join(DATA, "config.json"), { force: true })
}

// ---------- 账号 id ----------

test("accountIdOf：同一把 Key 永远同一个 id", () => {
  assert.equal(accountIdOf(KEY_A), accountIdOf(KEY_A))
  assert.notEqual(accountIdOf(KEY_A), accountIdOf(KEY_B))
})

test("accountIdOf：不同 Key 不撞", () => {
  const ids = new Set()
  for (let i = 0; i < 500; i++) ids.add(accountIdOf("sk-" + i))
  assert.equal(ids.size, 500)
})

test("accountIdOf：空 Key 返回空串", () => {
  assert.equal(accountIdOf(""), "")
  assert.equal(accountIdOf("   "), "")
  assert.equal(accountIdOf(null), "")
})

test("accountIdOf：前缀稳定，不含 Key 明文", () => {
  const id = accountIdOf(KEY_A)
  assert.ok(id.startsWith("acc_"))
  assert.equal(id.includes("aaaa"), false, "不能把 Key 原文带进去")
  assert.equal(id.length, 4 + 16)
})

test("keyHint：只留尾号", () => {
  assert.equal(keyHint(KEY_A), "…7777")
  assert.equal(keyHint(""), "")
})

// ---------- 按账号读写 ----------

test("writeAccountConfig / accountConfig：两个账号互不影响", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "cookie-A", consoleAppId: "app-A", consoleSignedIn: true })
  writeAccountConfig(KEY_B, { consoleCookie: "cookie-B", consoleAppId: "app-B", consoleSignedIn: true })

  assert.equal(accountConfig(KEY_A).consoleCookie, "cookie-A")
  assert.equal(accountConfig(KEY_B).consoleCookie, "cookie-B")
  assert.equal(accountConfig(KEY_A).consoleAppId, "app-A")
  assert.equal(accountConfig(KEY_B).consoleAppId, "app-B")
  reset()
})

test("writeAccountConfig：合并保留同一个账号的其他键", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c1", consoleAppId: "a1" })
  writeAccountConfig(KEY_A, { consoleApp: "magpie" })
  const cfg = accountConfig(KEY_A)
  assert.equal(cfg.consoleCookie, "c1", "写第二个键不该把第一个冲掉")
  assert.equal(cfg.consoleAppId, "a1")
  assert.equal(cfg.consoleApp, "magpie")
  reset()
})

test("accountConfig：没存过的账号返回空对象", () => {
  reset()
  assert.deepEqual(accountConfig(KEY_A), {})
  assert.deepEqual(accountConfig(""), {})
  reset()
})

test("accountIds：列出所有账号", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c" })
  writeAccountConfig(KEY_B, { consoleCookie: "c" })
  const ids = accountIds()
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(accountIdOf(KEY_A)))
  assert.ok(ids.includes(accountIdOf(KEY_B)))
  reset()
})

test("clearAccountConfig：只删指定键，别的账号不动", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c-A", consoleAppId: "a-A" })
  writeAccountConfig(KEY_B, { consoleCookie: "c-B" })
  clearAccountConfig(KEY_A, ["consoleCookie"])
  assert.equal(accountConfig(KEY_A).consoleCookie, undefined)
  assert.equal(accountConfig(KEY_A).consoleAppId, "a-A", "别的键要留着")
  assert.equal(accountConfig(KEY_B).consoleCookie, "c-B", "别的账号不该被碰")
  reset()
})

test("config 里带 version: 2", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c" })
  assert.equal(readConfig().version, CONFIG_VERSION)
  assert.equal(CONFIG_VERSION, 2)
  reset()
})

// ---------- consoleSignedIn ----------

test("consoleSignedIn：显式 true / false 优先", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c", consoleSignedIn: true })
  assert.equal(consoleSignedIn(KEY_A), true)
  writeAccountConfig(KEY_A, { consoleSignedIn: false })
  assert.equal(consoleSignedIn(KEY_A), false, "有 Cookie 但标记 false 时仍算没登录")
  reset()
})

test("consoleSignedIn：老数据没有标记时看 Cookie", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "c" })
  assert.equal(consoleSignedIn(KEY_A), true, "没有标记但有 Cookie，按登录过处理")
  writeAccountConfig(KEY_B, { consoleAppId: "a" })
  assert.equal(consoleSignedIn(KEY_B), false, "没 Cookie 就是没登录")
  reset()
})

// ---------- 迁移 ----------

test("migrateFlatConfig：把扁平结构搬进 accounts", () => {
  reset()
  replaceConfig({
    consoleCookie: "flat-cookie",
    consoleApiKey: KEY_A,
    consoleAppId: "flat-app",
    consoleApp: "magpie",
    browserProxy: "socks5://127.0.0.1:7890",
  })
  const moved = migrateFlatConfig(KEY_A)
  assert.equal(moved, true)

  const cfg = readConfig()
  assert.equal(cfg.consoleCookie, undefined, "顶层旧键要删掉")
  assert.equal(cfg.consoleApiKey, undefined)
  assert.equal(cfg.consoleAppId, undefined)
  assert.equal(cfg.consoleApp, undefined)
  assert.equal(cfg.browserProxy, "socks5://127.0.0.1:7890", "插件设置不该被搬走")

  const acc = accountConfig(KEY_A)
  assert.equal(acc.consoleCookie, "flat-cookie")
  assert.equal(acc.consoleAppId, "flat-app")
  assert.equal(acc.consoleApp, "magpie")
  reset()
})

test("migrateFlatConfig：Key 不匹配时不搬（那是别的账号的残留）", () => {
  reset()
  replaceConfig({ consoleCookie: "other-cookie", consoleApiKey: KEY_B })
  const moved = migrateFlatConfig(KEY_A)
  assert.equal(moved, false)
  assert.equal(readConfig().consoleCookie, "other-cookie", "没搬就不该动")
  reset()
})

test("migrateFlatConfig：没有 Key 就什么都不做", () => {
  reset()
  replaceConfig({ consoleCookie: "c" })
  assert.equal(migrateFlatConfig(""), false)
  assert.equal(readConfig().consoleCookie, "c")
  reset()
})

test("migrateFlatConfig：没东西可搬时返回 false", () => {
  reset()
  replaceConfig({ browserProxy: "x" })
  assert.equal(migrateFlatConfig(KEY_A), false)
  reset()
})

test("migrateFlatConfig：不覆盖账号里已有的值", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "new-cookie" })
  replaceConfig({
    ...readConfig(),
    consoleCookie: "old-flat-cookie",
    consoleApiKey: KEY_A,
  })
  migrateFlatConfig(KEY_A)
  assert.equal(accountConfig(KEY_A).consoleCookie, "new-cookie", "账号里已有的更新，不该被旧的盖掉")
  reset()
})

// ---------- 关键场景：Cookie 不复用 ----------

test("两个账号各自登录控制台，Cookie 互不覆盖", () => {
  reset()
  // 账号 A 浏览器登录
  writeAccountConfig(KEY_A, {
    consoleCookie: "operToken=A",
    consoleApiKey: KEY_A,
    consoleAppId: "app-A",
    consoleApp: "magpie",
    consoleSignedIn: true,
  })
  // 账号 B 也登录
  writeAccountConfig(KEY_B, {
    consoleCookie: "operToken=B",
    consoleApiKey: KEY_B,
    consoleAppId: "app-B",
    consoleApp: "magpie",
    consoleSignedIn: true,
  })

  // 切回 A：读到的必须是 A 的
  assert.equal(accountConfig(KEY_A).consoleCookie, "operToken=A")
  assert.equal(accountConfig(KEY_A).consoleAppId, "app-A")
  assert.equal(accountConfig(KEY_B).consoleCookie, "operToken=B")
  assert.equal(accountConfig(KEY_B).consoleAppId, "app-B")
  reset()
})

test("账号 A 登录过控制台，账号 B 只填 Key：B 不该看到 A 的额度", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "operToken=A", consoleSignedIn: true })
  writeAccountConfig(KEY_B, { consoleApiKey: KEY_B, consoleSignedIn: false })

  assert.equal(consoleSignedIn(KEY_A), true)
  assert.equal(consoleSignedIn(KEY_B), false, "B 没登录控制台，就不该显示额度")
  assert.equal(accountConfig(KEY_B).consoleCookie, undefined, "B 根本没有 Cookie")
  reset()
})

test("账号 B 只填 Key 后，账号 A 的 Cookie 还在", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "operToken=A", consoleSignedIn: true })
  // B 走 API key only
  writeAccountConfig(KEY_B, { consoleApiKey: KEY_B, consoleSignedIn: false })
  assert.equal(accountConfig(KEY_A).consoleCookie, "operToken=A", "A 的 Cookie 不该被 B 冲掉")
  assert.equal(consoleSignedIn(KEY_A), true)
  reset()
})

test("同一个账号重新浏览器登录：Cookie 更新，其他键保留", () => {
  reset()
  writeAccountConfig(KEY_A, { consoleCookie: "old", consoleAppId: "app-A", consoleSignedIn: true })
  writeAccountConfig(KEY_A, { consoleCookie: "new" })
  const cfg = accountConfig(KEY_A)
  assert.equal(cfg.consoleCookie, "new")
  assert.equal(cfg.consoleAppId, "app-A", "appId 要留着")
  reset()
})
