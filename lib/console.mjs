/**
 * 电信天翼 AI 控制台（console.teleai.com.cn）的额度查询。
 *
 * 控制台「模型广场 / 概览」页用的就是这个接口：POST 一个 JSON，靠浏览器 Cookie 认人，
 * 返回每个模型的余量（yuLiangList: balanceInit 总量、balanceValue 剩余、unitName 单位）。
 *
 *   POST https://console.teleai.com.cn/teleai-api/console/productResource/list
 *   {"muluRoute":"Semantic","pageNum":1,"pageSize":100,"prodName":""}
 *
 * 坑：
 *   - muluRoute 必填，缺了报「muluRoute和muluRoutes不能同时为空」；
 *   - 取值是 "Semantic"（概览页 /product/overview/TeleModel/Semantic 的最后一段），
 *     填 "TeleModel" 只回空列表，填带斜杠的路径报「目录路由不存在」；
 *   - 除 content-type 外只要 Cookie，不需要 AUTH_TOKEN_TY / operToken（留空即可）。
 *
 * 这里的 Cookie 是控制台的登录态，等于账号密码，别外传；本模块的报错信息里永远不带它。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { dataDir } from "./paths.mjs"

export const CONSOLE_URL = "https://console.teleai.com.cn/teleai-api/console/productResource/list"

/**
 * 概览页的目录路由（见文件头注释）。资源包分两个目录：
 *   - Semantic：4 个对话模型（Xing4.0-29B-A4B / TeleChat3 / Xing4.0-29B-Intent / Xing4.1-Preview）
 *   - Multimodal：Xing-VL2.0（百万Tokens）、TeleOCR-Parse（页）、TeleOCR-KIE（次）
 * 面板要全，两个都得拉；填别的值要么回空列表要么报「目录路由不存在」。
 */
export const CONSOLE_ROUTES = ["Semantic", "Multimodal"]

/** 兼容旧调用方：第一个目录 */
export const CONSOLE_ROUTE = CONSOLE_ROUTES[0]

const CACHE_FILE = "console-quota.json"

/** 缓存多久算新鲜（毫秒） */
export const CACHE_TTL_MS = 60_000

/** 请求体，字段顺序和长度都与控制台一致（69 字节的那种写法少了 muluRoute 会被拒） */
export function consoleBody(route = CONSOLE_ROUTE) {
  return { muluRoute: route, pageNum: 1, pageSize: 100, prodName: "" }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 99.9994 → "99.9994"，100 → "100"，1234567 → "1,234,567" */
export function trimNumber(n) {
  const fixed = num(n).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")
  const [whole, frac] = fixed.split(".")
  const withCommas = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return frac ? withCommas + "." + frac : withCommas
}

/**
 * 把控制台响应整理成 [{ name, init, value, unit, paid }]。
 * 每个模型可能有多份资源包（免费 + 付费），免费那份放在顶层，付费那份放在 paid。
 *
 * @param {any} payload 控制台的响应体
 */
export function parseQuota(payload) {
  const list = payload?.data?.list
  if (!Array.isArray(list)) return { models: [] }
  const models = []
  for (const product of list) {
    const name = String(product?.websiteProdName || product?.prodName || "").trim()
    if (!name) continue
    const packs = Array.isArray(product?.yuLiangList) ? product.yuLiangList : []
    // 免费包 isFree:true，付费包 isFree:false。有的模型只卖付费包（免费活动早就结束），
    // 这时不能拿 packs[0] 顶替免费包——否则额度面板会把付费包标成免费包，paid 也一并丢掉。
    const free = packs.find((p) => p?.isFree === true) ?? null
    const paid = packs.find((p) => p?.isFree !== true) ?? null
    models.push({
      name,
      init: num(free?.balanceInit),
      value: num(free?.balanceValue),
      unit: String(free?.unitName || paid?.unitName || "百万Tokens"),
      paid: paid ? { init: num(paid.balanceInit), value: num(paid.balanceValue) } : null,
    })
  }
  return { models }
}

/** 单位是「百万Tokens」的包才能进 token 求和；「页」「次」不能混算 */
export function isTokenUnit(unit) {
  return String(unit ?? "").includes("Tokens")
}

function cachePath(dir) {
  return join(dir, CACHE_FILE)
}

function readCache(dir) {
  try {
    const file = cachePath(dir)
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed.at === "number" && Array.isArray(parsed.models) ? parsed : null
  } catch {
    return null
  }
}

function writeCache(dir, models, at) {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(cachePath(dir), JSON.stringify({ at, models }))
  } catch {
    /* 写不进缓存不影响本次结果 */
  }
}

/**
 * 查一次额度。ttlMs 内直接用缓存（不发请求）；请求失败时回退到旧缓存并标 stale。
 *
 * @param {string} cookie 控制台的 Cookie 头
 * @param {{ dir?: string, ttlMs?: number, now?: number, timeoutMs?: number, fetch?: typeof fetch }} [options]
 * @returns {Promise<{ models: any[], cached: boolean, stale?: boolean }>}
 */
export async function fetchQuota(cookie, options = {}) {
  const dir = options.dir ?? dataDir()
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS
  const now = options.now ?? Date.now()
  const doFetch = options.fetch ?? globalThis.fetch
  const cached = readCache(dir)
  if (cached && now - cached.at < ttlMs) return { models: cached.models, cached: true }
  const header = String(cookie ?? "").replace(/\r?\n/g, "").trim()
  const seen = new Set()
  const models = []
  try {
    for (const route of CONSOLE_ROUTES) {
      const res = await doFetch(CONSOLE_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/plain, */*",
          cookie: header,
        },
        body: JSON.stringify(consoleBody(route)),
        signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
      })
      const text = await res.text()
      if (!res.ok) throw new Error("控制台返回 HTTP " + res.status)
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error("控制台返回的不是 JSON")
      }
      if (payload?.code !== 200) throw new Error("控制台返回 code=" + payload?.code + " " + String(payload?.msg ?? ""))
      for (const m of parseQuota(payload).models) {
        if (seen.has(m.name)) continue
        seen.add(m.name)
        models.push(m)
      }
    }
    if (!models.length) throw new Error("控制台没有返回任何模型额度")
    writeCache(dir, models, now)
    return { models, cached: false }
  } catch (e) {
    if (cached) return { models: cached.models, cached: true, stale: true }
    throw e
  }
}

/** 只读缓存，不发请求；超过 ttlMs 就当作没有（用于请求路径上的额度判断） */
export function peekQuota(options = {}) {
  const dir = options.dir ?? dataDir()
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS
  const now = options.now ?? Date.now()
  const cached = readCache(dir)
  if (!cached || now - cached.at >= ttlMs) return null
  return { models: cached.models, cached: true }
}

/**
 * 所有**按 Tokens 计量**的资源包（免费 + 付费）还剩多少 tokens（按百万 tokens 换算）。
 * 单位是「页」「次」的包（OCR）不在这里——它们没有 token 口径，混进来会导致 429 误拦。
 * value / paid.value 是 balanceValue（剩余量），不是已用量——别再用 init - value。
 */
export function remainingTokens(models) {
  return models.reduce(
    (sum, m) => (isTokenUnit(m.unit) ? sum + (Math.max(0, m.value) + Math.max(0, m.paid?.value ?? 0)) * 1e6 : sum),
    0,
  )
}

/** 所有**按 Tokens 计量**的资源包（免费 + 付费）总量（tokens） */
export function totalTokens(models) {
  return models.reduce((sum, m) => (isTokenUnit(m.unit) ? sum + (m.init + (m.paid?.init ?? 0)) * 1e6 : sum), 0)
}

/** 控制台「应用及API Key」页的列表接口（GET，只要登录 Cookie） */
export const CONSOLE_APP_LIST =
"https://console.teleai.com.cn/teleai-api/surfing-api/change/applicationList"

/**
 * 从 applicationList 的 rows 里挑出「有 Key 且未删除」的应用。
 * 供 fetchConsoleApiKey 与按 Key 反查 appId 共用，两处判定标准必须一致。
 */
export function usableApps(rows) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((r) => r && typeof r.apiKey === "string" && r.apiKey.trim() && !r.deletedStatus)
}

/**
 * 按一把具体的 Key 找出它属于哪个应用。
 *
 * 为什么需要：一个账号下可以有多个应用，每把 Key 只认自己那个 appId。
 * 插件此前一律写 rows[0] 的 appId，导致「填了 A 应用的 Key、却带上 B 应用的 appId」，
 * 上游直接 401 code=10011008「Authorization appId 与 header appId 不一致」。
 * 找不到就返回 null——宁可让调用方保留原值，也不要写一个错的进去。
 */
export function appForApiKey(rows, apiKey) {
  const want = String(apiKey ?? "").trim()
  if (!want) return null
  const hit = usableApps(rows).find((r) => r.apiKey.trim() === want)
  if (!hit) return null
  return { apiKey: want, appName: hit.appName || "", appId: hit.appId || "" }
}

/**
 * 拉控制台「应用及API Key」页的完整 rows（未过滤）。
 * 返回数组；没 Cookie / 没登录 / 网络挂一律返回 []（不抛）。
 * 需要「按 Key 反查 appId」时用它，而不是 fetchConsoleApiKey——后者只回第一行。
 */
export async function fetchConsoleApps(cookie, options = {}) {
  const header = String(cookie || "").trim()
  if (!header) return []
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? 20_000
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await doFetch(CONSOLE_APP_LIST + "?pageNum=1&pageSize=50", {
      headers: { cookie: header, accept: "application/json" },
      signal: ctl.signal,
    })
    if (!res || res.ok === false) return []
    const payload = await res.json()
    return Array.isArray(payload?.rows) ? payload.rows : Array.isArray(payload?.data?.rows) ? payload.data.rows : []
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 用控制台 Cookie 把这个账号已有的 API Key 领回来。
 * 返回 { apiKey, appName, appId }；没有应用、没登录、网络挂了一律返回 null（不抛）。
 */
export async function fetchConsoleApiKey(cookie, options = {}) {
  const rows = await fetchConsoleApps(cookie, options)
  const usable = usableApps(rows)
  if (!usable.length) return null
  const pick = usable[0]
  return { apiKey: pick.apiKey.trim(), appName: pick.appName || "", appId: pick.appId || "" }
}
