/**
 * 插件开关（magpie 供应商设置页里那几个勾）。
 *
 * 优先级从高到低：
 *   1. 环境变量 TELEAI_MAAS_<SNAKE_CASE>（排障时不用改文件）
 *   2. 插件函数第二参数 options（工厂选项，测试用）
 *   3. magpie 的 plugins.json 里本插件条目的 options（`magpie plugin options` 写的就是这里）
 *   4. settings.json 的 pluginOptions["teleai-maas"]（老版本 magpie 用这个）
 *   5. 声明的默认值
 *
 * 为什么自己去读文件、而不是只用 magpie.option(provider, key)：
 * 宿主对**没设过**的选项返回 false，跟「用户明确关掉」分不开。默认开着的开关
 * （reclaimKey / syncAppId / keepProfile）靠它，用户没动过就会被当成关掉。
 * 文件里有这个键才算设过，这是唯一分得清的读法。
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

/**
 * `magpie plugin options <插件> '{"key": true}'` 写到 plugins.json 的插件条目里：
 *
 *   { "plugins": [ { "spec": "github:Owner/repo", "options": { "allowOverage": true } } ] }
 *
 * 条目按 spec 认人，`provides` 只有 plugin-loaded.json 才有，所以匹配 spec 里的插件名。
 */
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

/**
 * 读一个布尔开关。
 *
 * @param {string} key camelCase 名（同时认 snake_case）
 * @param {boolean} fallback 谁都没设过时的值，与 auth.options 里声明的 default 一致
 * @param {Record<string, unknown>} [factory] 插件函数第二参数，优先级仅次于环境变量
 */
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
