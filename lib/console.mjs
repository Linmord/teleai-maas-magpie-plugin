/**
 * 天翼 AI 控制台的额度与应用管理。
 *
 * 额度接口靠浏览器 Cookie 认人：
 *   POST /teleai-api/console/productResource/list
 *   {"muluRoute":"Semantic","pageNum":1,"pageSize":100,"prodName":""}
 *
 * muluRoute 必填，取值来自控制台菜单树（GET /teleai-api/mulu/queryMuluListAll）的
 * muluRoute 字段，也就是概览页路径 /product/overview/TeleModel/<路由> 的最后一段：
 *   Semantic        文本模型
 *   Multimodal      多模态理解模型（VL2.0 / OCR）
 *   MultiGeneration 多模态生成模型（Xing-Video2.0 / Xing-Image2.0）
 * 其余取值要么回空列表，要么报「目录路由不存在」。除了 content-type 只要 Cookie。
 *
 * Cookie 等于账号密码，报错信息里永远不带它。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { dataDir } from "./paths.mjs"

export const CONSOLE_URL = "https://console.teleai.com.cn/teleai-api/console/productResource/list"

/**
 * 三个目录都得拉：对话模型在 Semantic，视觉 / OCR 在 Multimodal，
 * 图像 / 视频生成（Xing-Image2.0 / Xing-Video2.0）在 MultiGeneration。
 */
export const CONSOLE_ROUTES = ["Semantic", "Multimodal", "MultiGeneration"]

/** 兼容旧调用方：第一个目录 */
export const CONSOLE_ROUTE = CONSOLE_ROUTES[0]

const CACHE_FILE = "console-quota.json"

/** 缓存多久算新鲜（毫秒） */
export const CACHE_TTL_MS = 60_000

/** 请求体：muluRoute 必填，缺了控制台会拒 */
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
    // 没有任何资源包的条目（语音目录里那些按次计费的功能、项目专用模型）放进来只会多一行
    // 「0 / 0 百万Tokens」，单位还是瞎猜的——直接跳过，面板只显示真正有量的包。
    if (!packs.length) continue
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
    writeFileSync(cachePath(dir), JSON.stringify({ at, models }), { mode: 0o600 })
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
      // 目录不存在只是这一栏没有，不能拿它把整批读数（另外两个目录的）一起判死
      if (payload?.code !== 200 && String(payload?.msg ?? "").includes("目录路由不存在")) continue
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

// ---------- 应用管理 ----------

/** 插件自己建的那个应用叫什么。控制台限制 appName 最长 16 字符，magpie 刚好 6 个。 */
export const PLUGIN_APP_NAME = "magpie"

/** 应用描述，控制台限制 500 字符 */
const PLUGIN_APP_INFO = "Created by the magpie plugin for TeleAI MaaS"

export const CONSOLE_APP_CREATE = "https://console.teleai.com.cn/teleai-api/application/create"
export const CONSOLE_APP_UPDATE_KEY = (appCode) =>
  "https://console.teleai.com.cn/teleai-api/application/updateKey/" + encodeURIComponent(String(appCode))

/**
 * 按名字找应用（不区分大小写，去掉首尾空白）。
 *
 * 只认没被删的：控制台删掉应用后行还在列表里，带 deletedStatus。
 * 返回 { appName, appCode, appId, apiKey } 或 null。
 */
export function appByName(rows, name) {
  const want = String(name ?? "").trim().toLowerCase()
  if (!want) return null
  const list = Array.isArray(rows) ? rows : []
  const hit = list.find(
    (r) => r && !r.deletedStatus && String(r.appName ?? "").trim().toLowerCase() === want,
  )
  if (!hit) return null
  return {
    appName: String(hit.appName ?? "").trim(),
    appCode: String(hit.appCode ?? "").trim(),
    appId: String(hit.appId ?? "").trim(),
    apiKey: String(hit.apiKey ?? "").trim(),
  }
}

/**
 * 建应用。字段照抄控制台自己的创建表单：
 *   appName 必填最长 16，appInfo 最长 500，openInternet ["1"] = 公网。
 *   dyjd 是界面字段，控制台提交前会删掉，这里也不发。
 */
export async function createConsoleApp(cookie, { name = PLUGIN_APP_NAME, info = PLUGIN_APP_INFO } = {}, options = {}) {
  const header = String(cookie || "").trim()
  if (!header) throw new Error("没有控制台 Cookie，建不了应用")
  const doFetch = options.fetch ?? globalThis.fetch

  const body = {
    appName: String(name).trim().slice(0, 16),
    appInfo: String(info).trim().slice(0, 500),
    openInternet: ["1"],
  }

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), options.timeoutMs ?? 20_000)
  let payload
  try {
    const res = await doFetch(CONSOLE_APP_CREATE, {
      method: "POST",
      headers: {
        cookie: header,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ctl.signal,
    })
    const text = await res.text().catch(() => "")
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      throw new Error("控制台返回的不是 JSON（" + String(text).slice(0, 200) + "）")
    }
    if (!res || res.ok === false) {
      const why = String(payload?.message ?? payload?.msg ?? "").trim()
      throw new Error("创建应用失败 HTTP " + (res?.status ?? "?") + (why ? "：" + why : ""))
    }
  } finally {
    clearTimeout(timer)
  }

  // 控制台的回包有两种写法：code 是数字 200 或字符串 "200"；失败带 message / msg
  const code = String(payload?.code ?? payload?.flag ?? "")
  if (code && code !== "200" && code !== "0" && code !== "true") {
    const why = String(payload?.message ?? payload?.msg ?? "").trim()
    throw new Error("控制台拒绝了创建应用" + (why ? "：" + why : "（code=" + code + "）"))
  }

  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  return {
    appCode: String(data?.appCode ?? data?.appId ?? "").trim(),
    raw: payload,
  }
}

/**
 * 给某个应用重新生成 API Key。
 *
 * 控制台「重置」按钮走的就是这个；返回里带新 Key。
 * 不是所有版本都需要它——create 有时直接回 apiKey——所以调用方应当先看 create 的返回。
 */
export async function regenerateAppKey(cookie, appCode, options = {}) {
  const header = String(cookie || "").trim()
  const code = String(appCode ?? "").trim()
  if (!header) throw new Error("没有控制台 Cookie，换不了 Key")
  if (!code) throw new Error("没有 appCode，换不了 Key")
  const doFetch = options.fetch ?? globalThis.fetch

  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), options.timeoutMs ?? 20_000)
  let payload
  try {
    const res = await doFetch(CONSOLE_APP_UPDATE_KEY(code), {
      method: "POST",
      headers: { cookie: header, accept: "application/json" },
      signal: ctl.signal,
    })
    const text = await res.text().catch(() => "")
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    if (!res || res.ok === false) return { apiKey: "", raw: payload }
  } finally {
    clearTimeout(timer)
  }

  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload
  return {
    apiKey: String(data?.apiKey ?? data?.appKey ?? "").trim(),
    raw: payload,
  }
}

/**
 * 确保账号里有个 magpie 应用，把它的 Key 与 appId 领回来。
 * 已有就用，没有就建，建完没 Key 就调 updateKey。
 * 拿不到 Key 时 apiKey 是空串，由调用方决定报错还是继续。
 */
export async function ensurePluginApp(cookie, options = {}) {
  const name = options.name ?? PLUGIN_APP_NAME
  const doFetch = options.fetch
  let created = false

  const readList = () => fetchConsoleApps(cookie, { fetch: doFetch, timeoutMs: options.timeoutMs })
  const pick = (rows) => appByName(rows, name)

  let rows = await readList()
  let app = pick(rows)

  if (!app) {
    const made = await createConsoleApp(cookie, { name, info: options.info ?? PLUGIN_APP_INFO }, { fetch: doFetch })
    created = true
    // 建完重拉列表：create 的回包不一定带 apiKey，列表里那份才是全的
    rows = await readList()
    app = pick(rows)
    if (!app && made.appCode) {
      // 列表还没来得及出现，先用 create 给的 appCode 兜底
      app = { appName: name, appCode: made.appCode, appId: "", apiKey: "" }
    }
  }

  if (!app) {
    return { apiKey: "", appId: "", appName: name, created }
  }

  if (!app.apiKey && app.appCode) {
    // 应用建好了但还没有 Key：调一次 updateKey 生成
    try {
      const regen = await regenerateAppKey(cookie, app.appCode, { fetch: doFetch })
      if (regen.apiKey) {
        app.apiKey = regen.apiKey
        // 重置之后列表里的 appId 可能跟着变，重拉一次
        const again = pick(await readList())
        if (again) app = { ...again, apiKey: app.apiKey }
      }
    } catch {
      /* 换不了就先返回没有 Key，让调用方提示 */
    }
  }

  return { apiKey: app.apiKey, appId: app.appId, appName: app.appName || name, created }
}
