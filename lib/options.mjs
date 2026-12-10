/**
 * 插件开关。优先级：环境变量 > 工厂参数 > plugins.json > settings.json > 默认值。
 *
 * 自己去读文件而不是只用 magpie.option()：宿主对没设过的选项返回 false，
 * 跟「明确关掉」分不开，默认开着的开关会被当成关掉。
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const PROVIDER_ID = "teleai-maas"

/** magpie 的配置目录（跟 plugins.json、plugin-auth.json 同一个地方） */
export function magpieHome() {
  return process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie")
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

/** plugins.json 里本插件条目的 options；provides 只有 plugin-loaded.json 有，所以也认 spec 里的名字 */
export function pluginEntryOptions() {
  const raw = readJson(join(magpieHome(), "plugins.json"))
  const list = Array.isArray(raw?.plugins) ? raw.plugins : []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const spec = String(entry.spec ?? "")
    const provides = Array.isArray(entry.provides) ? entry.provides.map(String) : []
    if (!provides.includes(PROVIDER_ID) && !/teleai[-_]maas/i.test(spec)) continue
    const bag = entry.options
    if (bag && typeof bag === "object" && !Array.isArray(bag)) return bag
  }
  return {}
}

/** settings.json 里本插件的开关对象（老版本 magpie 的落盘位置） */
export function storedOptions() {
  const raw = readJson(join(magpieHome(), "settings.json"))
  const bag = raw?.pluginOptions?.[PROVIDER_ID]
  return bag && typeof bag === "object" && !Array.isArray(bag) ? bag : {}
}

/** 两处落盘位置合并；plugins.json 那份更新，优先 */
export function declaredOptions() {
  return { ...storedOptions(), ...pluginEntryOptions() }
}

/** 一个开关可能有两种写法：界面用 camelCase，命令行和文档里也认 snake_case */
function aliases(key) {
  const snake = key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())
  return snake === key ? [key] : [key, snake]
}

function asBool(v) {
  if (typeof v === "boolean") return v
  if (v === "true" || v === "1" || v === 1) return true
  if (v === "false" || v === "0" || v === 0) return false
  return undefined
}

/** 读布尔开关；camelCase 与 snake_case 都认 */
export function boolOption(key, fallback, factory) {
  const names = aliases(key)
  const bag = factory && typeof factory === "object" ? factory : {}
  for (const n of names) {
    const v = asBool(bag[n])
    if (v !== undefined) return v
  }
  const stored = declaredOptions()
  for (const n of names) {
    if (!Object.hasOwn(stored, n)) continue
    const v = asBool(stored[n])
    if (v !== undefined) return v
  }
  return fallback
}

/** TELEAI_MAAS_KEEP_PROFILE 这种环境变量名 */
export function envName(key) {
  return "TELEAI_MAAS_" + key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()).toUpperCase()
}

/** 环境变量覆盖，给命令行和排障用 */
export function envBool(key, fallback) {
  const raw = String(process.env[envName(key)] ?? "").trim().toLowerCase()
  if (!raw) return fallback
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true
  return fallback
}

/** 开关 + 环境变量覆盖，业务代码只调这个 */
export function option(key, fallback, factory) {
  return envBool(key, boolOption(key, fallback, factory))
}

// ---------- 文本开关 ----------

/** 读文本开关（目前只有 browserProxy）；空字符串算「没设」，好让下层继续找 */
export function textOption(key, fallback = "", factory) {
  const env = String(process.env[envName(key)] ?? "").trim()
  if (env) return env

  const names = aliases(key)
  const bag = factory && typeof factory === "object" ? factory : {}
  for (const n of names) {
    const v = bag[n]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  const stored = declaredOptions()
  for (const n of names) {
    if (!Object.hasOwn(stored, n)) continue
    const v = stored[n]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return fallback
}
