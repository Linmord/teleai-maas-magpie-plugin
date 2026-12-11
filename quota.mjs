#!/usr/bin/env node
/**
 * 不经过 magpie 界面，直接问电信控制台要余量。
 *
 *   node quota.mjs          # 人读的一行一个模型
 *   node quota.mjs --json   # 给脚本用
 *
 * 用的是 config.json 里的控制台 Cookie（= 登录态），所以先跑过 login.cmd 或 magpie 里的浏览器登录。
 */

import { readConfig } from "./lib/paths.mjs"
import { fetchQuota, trimNumber } from "./lib/console.mjs"

/**
 * 取一段能用的控制台 Cookie：
 *   1. TELEAI_MAAS_CONSOLE_COOKIE
 *   2. v2 的按账号结构里第一个存了 Cookie 的账号
 *   3. v1 的扁平键（老配置，迁移之前）
 * 多账号时不猜「你想要哪个」——第一个就够；要看别的账号，设环境变量指定。
 */
function consoleCookie() {
  const fromEnv = String(process.env.TELEAI_MAAS_CONSOLE_COOKIE || "").trim()
  if (fromEnv) return fromEnv
  const cfg = readConfig() || {}
  const accounts = cfg.accounts && typeof cfg.accounts === "object" && !Array.isArray(cfg.accounts) ? cfg.accounts : {}
  for (const bag of Object.values(accounts)) {
    const cookie = String(bag?.consoleCookie ?? "").trim()
    if (cookie) return cookie
  }
  return String(cfg.consoleCookie ?? "").trim()
}

const wantJson = process.argv.includes("--json")
const cookie = consoleCookie()
if (!cookie) {
  console.error("还没有控制台登录态：先跑 login.cmd（或在 magpie 里点「浏览器登录控制台」）")
  process.exit(1)
}

let got
try {
  got = await fetchQuota(String(cookie), { ttlMs: 0 })
} catch (e) {
  console.error("查额度失败：" + (e && e.message ? e.message : String(e)))
  process.exit(1)
}

const models = got.models || []
if (wantJson) {
  console.log(JSON.stringify({ at: new Date().toISOString(), models }, null, 2))
  process.exit(0)
}

// 插件菜单里的对话模型；控制台比它多出来的（意图识别、视觉、OCR、生成）另行标注
const API_MODELS = new Set(["Xing4.1-Preview", "Xing4.0-29B-A4B", "TeleChat3-438B-A24B"])
const MULTIMODAL = new Set(["Xing-VL2.0", "TeleOCR-Parse", "TeleOCR-KIE"])
const GENERATION = new Set(["Xing-Video2.0", "Xing-Image2.0"])
console.log("天翼星辰MaaS · 资源包余量 · " + new Date().toLocaleString("zh-CN", { hour12: false }))
for (const m of models) {
  const unit = m.unit || "百万Tokens"
  const paid = m.paid || { init: 0, value: 0 }
  const limit = m.init + paid.init
  const remaining = Math.max(0, m.value) + Math.max(0, paid.value)
  const left = trimNumber(m.value) + " / " + trimNumber(m.init) + " " + unit
  const usedPct = limit > 0 ? ((limit - remaining) / limit) * 100 : 0
  const parts = [left, "已用 " + usedPct.toFixed(usedPct >= 1 ? 0 : 2) + "%"]
  if (m.paid) {
    parts.push("付费 " + trimNumber(paid.value) + " / " + trimNumber(paid.init))
    parts.push("合计剩余 " + trimNumber(remaining) + " / " + trimNumber(limit) + " " + unit)
  }
  if (MULTIMODAL.has(m.name)) parts.push("（视觉 / 文档解析）")
  else if (GENERATION.has(m.name)) parts.push("（图像 / 视频生成）")
  else if (!API_MODELS.has(m.name)) parts.push("（非对话模型，没进插件菜单）")
  console.log("  " + m.name.padEnd(22, " ") + parts.join(" · "))
}
if (got.stale) console.log("  （这次是缓存的旧读数，控制台暂时没响应）")
