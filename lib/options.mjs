/**
 * 插件开关（magpie 供应商设置页里那几个勾）。
 *
 * 三处来源，优先级从高到低：
 *   1. 插件函数第二参数 options（工厂选项，测试和旧宿主用）
 *   2. magpie 的 settings.json → pluginOptions["teleai-maas"]（界面勾选落盘的地方）
 *   3. 宿主给的 magpie.option(provider, key) / magpie.options(provider)
 *   4. 声明的默认值
 *
 * 为什么第 2 条必须存在：magpie.option 对**没设过**的选项返回 false，
 * 和「用户明确关掉」分不开。默认开着的开关（reclaimKey / syncAppId / keepProfile）
 * 一旦只靠它，用户没动过就会被当成关掉。settings.json 里有键才算设过，读它最准。
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const PROVIDER_ID = "teleai-maas"

/** magpie 的配置目录（跟 plugin-auth.json 同一个地方） */
export function magpieHome() {
  return process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie")
}

/**
 * settings.json 里本插件的开关对象。没有、读不动、不是对象都当空。
 * 只读不写：写是宿主的事，插件去改会跟界面打架。
 */
export function storedOptions() {
  try {
    const raw = JSON.parse(readFileSync(join(magpieHome(), "settings.json"), "utf8"))
    const bag = raw?.pluginOptions?.[PROVIDER_ID]
    return bag && typeof bag === "object" && !Array.isArray(bag) ? bag : {}
  } catch {
    return {}
  }
}

/** 一个开关可能有两种写法：界面用 camelCase，命令行和文档里也认 snake_case */
function aliases(key) {
  const snake = key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())
  return snake === key ? [key] : [key, snake]
}

/**
 * 读一个布尔开关。
 *
 * @param {string} key camelCase 名（同时认 snake_case）
 * @param {boolean} fallback 谁都没设过时的值，与 auth.options 里声明的 default 一致
 * @param {Record<string, unknown>} [factory] 插件函数第二参数，最高优先级
 */
export function boolOption(key, fallback, factory) {
  const names = aliases(key)
  const bag = factory && typeof factory === "object" ? factory : {}
  for (const n of names) {
    if (typeof bag[n] === "boolean") return bag[n]
    if (bag[n] === "true" || bag[n] === "1") return true
    if (bag[n] === "false" || bag[n] === "0") return false
  }
  const stored = storedOptions()
  for (const n of names) {
    if (!Object.hasOwn(stored, n)) continue
    const v = stored[n]
    if (typeof v === "boolean") return v
    if (v === "true" || v === "1") return true
    if (v === "false" || v === "0") return false
  }
  return fallback
}

/**
 * 环境变量强制覆盖，给命令行和排障用。
 * TELEAI_MAAS_KEEP_PROFILE=0 这种写法比让人去翻 settings.json 快。
 */
export function envBool(key, fallback) {
  const name = "TELEAI_MAAS_" + key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()).toUpperCase()
  const raw = String(process.env[name] ?? "").trim().toLowerCase()
  if (!raw) return fallback
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true
  return fallback
}

/** 开关 + 环境变量覆盖，业务代码只调这个 */
export function option(key, fallback, factory) {
  return envBool(key, boolOption(key, fallback, factory))
}
