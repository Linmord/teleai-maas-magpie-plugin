/**
 * 插件在本机的数据目录。
 *
 * 控制台 Cookie、额度缓存、登录用的浏览器配置都放在这里，不碰你自己的浏览器。
 * 想换位置设环境变量 TELEAI_MAAS_DATA。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** config.json 里有控制台 Cookie，只有本用户能读 */
const FILE_MODE = 0o600

/** 已有的旧文件补一次权限；Windows 上 chmod 只管只读位，失败不算错 */
function tighten(file) {
  try {
    chmodSync(file, FILE_MODE)
  } catch {
    /* 权限收紧是加分项，改不动不影响功能 */
  }
}

export function dataDir() {
  const env = process.env.TELEAI_MAAS_DATA
  if (env) return env
  return join(homedir(), ".local", "share", "teleai-maas")
}

export function configPath() {
  return join(dataDir(), "config.json")
}

/** config.json 的内容；没有、读不动、不是对象都当空配置 */
export function readConfig() {
  try {
    const file = configPath()
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 合并写回 config.json（保留别的键），返回写完的内容 */
export function writeConfig(patch) {
  mkdirSync(dataDir(), { recursive: true })
  const next = { ...readConfig(), ...patch }
  writeFileSync(configPath(), JSON.stringify(next, null, 2) + "\n", { mode: FILE_MODE })
  tighten(configPath())
  return next
}

/**
 * 整体替换 config.json（不合并）。
 *
 * 只在迁移这种「要删掉旧键」的场合用：writeConfig 是合并写，
 * 传进去的对象里没有的键会保留，删不掉东西。
 */
export function replaceConfig(next) {
  mkdirSync(dataDir(), { recursive: true })
  const value = next && typeof next === "object" && !Array.isArray(next) ? next : {}
  writeFileSync(configPath(), JSON.stringify(value, null, 2) + "\n", { mode: FILE_MODE })
  tighten(configPath())
  return value
}
