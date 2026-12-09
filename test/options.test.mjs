import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

// 每个测试文件是独立进程：把 magpie 配置目录指到临时目录，不碰真实 settings.json
const HOME = mkdtempSync(join(tmpdir(), "teleai-maas-opt-"))
process.env.MAGPIE_HOME = HOME

const { boolOption, declaredOptions, envBool, magpieHome, option, pluginEntryOptions, storedOptions, PROVIDER_ID } =
  await import("../lib/options.mjs")

after(() => {
  try {
    rmSync(HOME, { recursive: true, force: true })
  } catch {
    /* 删不掉不影响结果 */
  }
})

function writeSettings(bag) {
  writeFileSync(join(HOME, "settings.json"), JSON.stringify({ pluginOptions: { [PROVIDER_ID]: bag } }))
}

function writePluginsJson(plugins) {
  writeFileSync(join(HOME, "plugins.json"), JSON.stringify({ plugins }))
}

function clearSettings() {
  rmSync(join(HOME, "settings.json"), { force: true })
  rmSync(join(HOME, "plugins.json"), { force: true })
}

test("magpieHome：认 MAGPIE_HOME，不认就落 ~/.config/magpie", () => {
  assert.equal(magpieHome(), HOME)
})

test("storedOptions：没有 settings.json 时是空对象", () => {
  clearSettings()
  assert.deepEqual(storedOptions(), {})
})

test("storedOptions：settings.json 不是 JSON 时也是空对象，不抛", () => {
  writeFileSync(join(HOME, "settings.json"), "{ 这不是 JSON")
  assert.deepEqual(storedOptions(), {})
  clearSettings()
})

test("storedOptions：只取本插件那一格", () => {
  writeFileSync(
    join(HOME, "settings.json"),
    JSON.stringify({ pluginOptions: { "teleai-maas": { keepProfile: false }, zcode: { free_first: true } } }),
  )
  assert.deepEqual(storedOptions(), { keepProfile: false })
  clearSettings()
})

test("boolOption：谁都没设过时用 fallback", () => {
  clearSettings()
  assert.equal(boolOption("keepProfile", true), true)
  assert.equal(boolOption("allowOverage", false), false)
})

test("boolOption：工厂选项优先级最高", () => {
  writeSettings({ keepProfile: false })
  assert.equal(boolOption("keepProfile", true, { keepProfile: true }), true, "工厂参数要盖过 settings.json")
  clearSettings()
})

test("boolOption：settings.json 里有键就以它为准", () => {
  writeSettings({ syncAppId: false })
  assert.equal(boolOption("syncAppId", true), false, "用户明确关掉，不能被 fallback 顶回来")
  clearSettings()
})

test("boolOption：没设过的键不污染别的键", () => {
  writeSettings({ syncAppId: false })
  assert.equal(boolOption("reclaimKey", true), true)
  clearSettings()
})

test("boolOption：认 snake_case 写法", () => {
  writeSettings({ keep_profile: false })
  assert.equal(boolOption("keepProfile", true), false)
  clearSettings()
})

test("boolOption：字符串 \"false\" / \"0\" 也当假", () => {
  writeSettings({ reclaimKey: "false" })
  assert.equal(boolOption("reclaimKey", true), false)
  writeSettings({ reclaimKey: "0" })
  assert.equal(boolOption("reclaimKey", true), false)
  clearSettings()
})

test("boolOption：认不出的值退回 fallback", () => {
  writeSettings({ reclaimKey: "随便什么" })
  assert.equal(boolOption("reclaimKey", true), true)
  clearSettings()
})

test("boolOption：工厂参数里的字符串 \"true\" / \"1\" 也认真", () => {
  clearSettings()
  assert.equal(boolOption("keepProfile", false, { keepProfile: "true" }), true)
  assert.equal(boolOption("keepProfile", false, { keepProfile: "1" }), true)
})

test("envBool：没设环境变量时用 fallback", () => {
  assert.equal(envBool("keepProfile", true), true)
})

test("envBool：0/false/no/off 当假，1/true/yes/on 当真", () => {
  for (const v of ["0", "false", "no", "off", "FALSE"]) {
    process.env.TELEAI_MAAS_KEEP_PROFILE = v
    assert.equal(envBool("keepProfile", true), false, v + " 应当是假")
  }
  for (const v of ["1", "true", "yes", "on", "TRUE"]) {
    process.env.TELEAI_MAAS_KEEP_PROFILE = v
    assert.equal(envBool("keepProfile", false), true, v + " 应当是真")
  }
  delete process.env.TELEAI_MAAS_KEEP_PROFILE
})

test("envBool：认不出的值退回 fallback", () => {
  process.env.TELEAI_MAAS_KEEP_PROFILE = "也许"
  assert.equal(envBool("keepProfile", true), true)
  delete process.env.TELEAI_MAAS_KEEP_PROFILE
})

test("option：环境变量盖过 settings.json", () => {
  writeSettings({ keepProfile: true })
  process.env.TELEAI_MAAS_KEEP_PROFILE = "0"
  assert.equal(option("keepProfile", true), false, "排障时要能不翻配置文件就关掉")
  delete process.env.TELEAI_MAAS_KEEP_PROFILE
  clearSettings()
})

// —— plugins.json：`magpie plugin options` 真正的落盘位置 ——
//
// 实测（magpie 2026-12-10）：
//   magpie plugin options magpie-plugin-teleai-maas '{"allowOverage": true}'
// 写进的是 plugins.json 里该插件条目的 options，不是 settings.json 的 pluginOptions。

test("pluginEntryOptions：按 spec 认出本插件，读它的 options", () => {
  clearSettings()
  writePluginsJson([
    { spec: "@magpie-community/opencode-zcode-auth@latest" },
    { spec: "github:Linmord/teleai-maas-magpie-plugin", options: { allowOverage: true } },
  ])
  assert.deepEqual(pluginEntryOptions(), { allowOverage: true })
  clearSettings()
})

test("pluginEntryOptions：认 provides 里的 teleai-maas", () => {
  clearSettings()
  writePluginsJson([{ spec: "some-fork", provides: [PROVIDER_ID], options: { syncAppId: false } }])
  assert.deepEqual(pluginEntryOptions(), { syncAppId: false })
  clearSettings()
})

test("pluginEntryOptions：spec 名字带 teleai_maas 也认（大小写、连字符）", () => {
  clearSettings()
  writePluginsJson([{ spec: "github:Someone/TeleAI_MaaS-fork", options: { keepProfile: false } }])
  assert.deepEqual(pluginEntryOptions(), { keepProfile: false })
  clearSettings()
})

test("pluginEntryOptions：别的插件的 options 不会被读到", () => {
  clearSettings()
  writePluginsJson([
    { spec: "opencode-lobster-auth@latest", options: { allowOverage: true } },
    { spec: "github:Linmord/teleai-maas-magpie-plugin" },
  ])
  assert.deepEqual(pluginEntryOptions(), {}, "别的插件的同名选项绝不能串过来")
  clearSettings()
})

test("pluginEntryOptions：plugins.json 缺失或损坏时是空对象，不抛", () => {
  clearSettings()
  assert.deepEqual(pluginEntryOptions(), {})
  writeFileSync(join(HOME, "plugins.json"), "{ 坏掉的")
  assert.deepEqual(pluginEntryOptions(), {})
  clearSettings()
})

test("declaredOptions：plugins.json 盖过 settings.json", () => {
  clearSettings()
  writeSettings({ allowOverage: false, keepProfile: true })
  writePluginsJson([{ spec: "github:Linmord/teleai-maas-magpie-plugin", options: { allowOverage: true } }])
  const merged = declaredOptions()
  assert.equal(merged.allowOverage, true, "plugin options 是新的落盘位置，优先")
  assert.equal(merged.keepProfile, true, "settings.json 里独有的键要保留")
  clearSettings()
})

test("boolOption：magpie plugin options 设的值直接生效", () => {
  clearSettings()
  writePluginsJson([{ spec: "github:Linmord/teleai-maas-magpie-plugin", options: { allowOverage: true } }])
  assert.equal(boolOption("allowOverage", false), true)
  clearSettings()
})
