/**
 * 天翼星辰MaaS 的 magpie / OpenCode v1 供应商插件。
 *
 * 入口模块只导出插件函数（magpie 把入口模块导出的每个函数都当一个插件调用），
 * 辅助逻辑都在 lib/ 里；_internal 是对象，不会被当成插件。
 *
 *   1. config：声明供应商 teleai-maas 与 8 个模型（3 对话 + 2 生成 + 3 视觉/OCR）；
 *   2. auth.methods：API Key 登录；以及「浏览器登录控制台」——开一个专用浏览器窗口登录，
 *      插件只读 Cookie 用来显示真实额度，不动你已配的 API Key；
 *   3. auth.loader：每个账号一个 fetch，换上真 key、改写模型名；
 *   4. auth.usage：报控制台的真实资源包余量（Cookie 由 login.mjs 登录一次自动写入）；
 *   5. provider.models：沿用 magpie 传入的目录，只补自己的显示名。
 *
 * 选项（优先级：插件选项 > 数据目录 config.json > 环境变量）：
 *   consoleCookie   控制台的 Cookie；一般不用手填，跑一次 login.mjs 就写进 config.json
 *   allowOverage    控制台显示免费资源包已用完时是否继续转发，默认 false
 * 设置插件选项要用插件目录：magpie plugin options <插件目录> '{"allowOverage": true}'
 */

import { appendFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
/** 设了 TELEAI_DEBUG 就记一行到临时目录，用来查宿主到底什么时候问额度 */
function debug(what) {
  if (!process.env.TELEAI_DEBUG) return
  try {
    appendFileSync(join(tmpdir(), "teleai-usage.log"), new Date().toISOString() + " " + what + "\n")
  } catch {
    /* 记不上就算了 */
  }
}

import { homedir } from "node:os"
import { join } from "node:path"

import { BASE_URL, MODELS, PROVIDER, staticModels } from "./lib/models.mjs"
import { CANONICAL_MODELS, canonical, modelOfBody, rewriteBody } from "./lib/request.mjs"
import { createVideo, generateImage, videoContent, videoStatus } from "./lib/generate.mjs"
import { ocrKie, ocrParse, vlChat } from "./lib/understand.mjs"
import {
  appForApiKey,
  fetchConsoleApps,
  fetchQuota,
  peekQuota,
  remainingTokens,
  totalTokens,
  trimNumber,
  usableApps,
} from "./lib/console.mjs"
import { readConfig, writeConfig } from "./lib/paths.mjs"
import { ICON } from "./lib/icon.mjs"
import { signInWithBrowser } from "./lib/browser-login.mjs"
import { option as pluginOption, declaredOptions } from "./lib/options.mjs"

export { PROVIDER }

// 图标在 lib/icon.mjs 里，package.json 的 magpie.icon 用同一个

/**
 * 控制台的一个模型额度 → magpie 的额度窗口。
 * 免费包和付费包都算进额度：付费包还有量就不该显示「用完」。
 * used 是「用掉的百分比」，display 分项展示免费/付费，再给一行合计。
 */
function consoleWindow(m) {
  const paid = m.paid || { init: 0, value: 0 }
  const limit = m.init + paid.init
  const left = Math.max(0, m.value) + Math.max(0, paid.value)
  const usedPct = limit > 0 ? Math.min(100, Math.round((10000 * (limit - left)) / limit) / 100) : 0
  const unit = m.unit || "百万Tokens"
  const parts = []
  // 只有付费包的模型（免费活动已结束）不显示「0 / 0」，否则看着像没额度
  if (m.init > 0 || !m.paid) parts.push(trimNumber(m.value) + " / " + trimNumber(m.init) + " " + unit)
  if (m.paid) {
    parts.push("付费 " + trimNumber(paid.value) + " / " + trimNumber(paid.init))
    parts.push("合计剩余 " + trimNumber(left) + " / " + trimNumber(limit) + " " + unit)
  }
  return {
    name: m.name,
    used: usedPct,
    remaining: Math.max(0, Math.round((100 - usedPct) * 100) / 100),
    // OCR 的包单位是页/次，没有 token 口径；面板按原单位显示，不换算
    amount: Math.round((limit - left) * (String(m.unit || "").includes("Tokens") ? 1e6 : 1)),
    limit: Math.round(limit * (String(m.unit || "").includes("Tokens") ? 1e6 : 1)),
    unit: String(m.unit || "").includes("Tokens") ? "tokens" : m.unit || "",
    display: parts.join(" · "),
  }
}

/** 给测试用的内部件（对象不会被当成插件） */
export const _internal = { consoleWindow }

function lower(s) {
  return String(s ?? "").toLowerCase()
}

function fmt(n) {
  return Number(n ?? 0).toLocaleString("en-US")
}

/** 请求头：删掉旧 auth 头与 content-length，换成这个账号的 Bearer */
function signedHeaders(key, headers) {
  const h = new Headers(headers ?? undefined)
  for (const name of ["authorization", "x-api-key", "content-length"]) h.delete(name)
  h.set("authorization", "Bearer " + key)
  return h
}

/** 401 响应加 X-Magpie-Sign-In，让 magpie 知道是 key 失效 */
function expiredResponse(res) {
  const headers = new Headers(res.headers)
  headers.set("x-magpie-sign-in", "expired")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * 生成路径的统一出口：401 也要补 `X-Magpie-Sign-In`。
 * 生成请求不走下面 Chat 的那段，漏了这一步，key 失效时宿主只会报「生成失败」，不会提示重新登录。
 */
function withSignIn(res) {
  return res && res.status === 401 ? expiredResponse(res) : res
}

function json(status, payload, extraHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
  })
}

/** 解析请求 URL 的 pathname；解析不了返回空串（交给原来的聊天逻辑兜底） */
function pathOf(url) {
  try {
    return new URL(String(url)).pathname
  } catch {
    return ""
  }
}

export default async function TeleaiMaasPlugin(input = {}, options = {}) {
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {}

  /**
   * 读一个插件选项，没设置的返回 undefined。
   * 宿主把 magpie plugin options 设的值作为插件函数的第二个参数传进来；
   * 旧宿主给的是 input.magpie.option(供应商, 选项名) / input.magpie.options(供应商)，这里也认。
   * magpie.option 对没设的选项返回 false，所以 false 不算「设了」。
   */
  async function readOption(name) {
    const own = opts[name]
    if (own !== undefined && own !== null && own !== "") return own
    const m = input?.magpie
    const call = async (fn, args) => {
      if (typeof fn !== "function") return undefined
      try {
        return await fn(...args)
      } catch {
        return undefined
      }
    }
    const pick = (bag) => (bag && typeof bag === "object" ? bag[name] : undefined)
    const first = await call(m?.option, [PROVIDER, name])
    const value = first === false ? undefined : first
    return (
      value ??
      pick(await call(m?.options, [PROVIDER])) ??
      pick(m?.options?.[PROVIDER]) ??
      pick(m?.options) ??
      pick(m?.option?.[PROVIDER]) ??
      undefined
    )
  }

  /** 控制台显示免费资源包用完后，是否还继续转发（默认不转发，避免走按量计费） */
  async function allowOverage() {
    const raw =
      (await readOption("allowOverage")) ??
      (await readOption("allow_overage")) ??
      readConfig().allowOverage ??
      declaredOptions().allowOverage
    return raw === true || raw === 1 || raw === "1" || raw === "true"
  }

  /**
   * 界面上的三个行为开关。默认全开——它们都是「把本可以自动做的事继续自动做」，
   * 关掉只是让人手工接管，不该是新装用户的第一印象。
   */
  const switchOn = (key, fallback = true) => pluginOption(key, fallback, opts)

  /**
   * 控制台的实时额度（配了 consoleCookie 才有）；没配或取不到都返回 null。
   * fresh=true 时绕开本地 60 秒缓存——宿主问「现在剩多少」的时候要给真数。
   */
  async function consoleQuota(fresh = false) {
    const cookie =
      (await readOption("consoleCookie")) ??
      (await readOption("console_cookie")) ??
      readConfig().consoleCookie ??
      process.env.TELEAI_MAAS_CONSOLE_COOKIE
    if (!cookie) return null
    try {
      return await fetchQuota(String(cookie), fresh ? { ttlMs: 0 } : undefined)
    } catch {
      return null
    }
  }


  /**
   * 这个账号里现在存着的 API Key。
   * 浏览器登录只负责补「额度显示」，不能把 Key 弄丢，所以登录前先把它读出来，
   * 成功后原样写回凭证里。宿主给了 getAuth 就直接用，没有就退回读 magpie 的凭证文件。
   */
  async function apiKeyNow() {
    try {
      const auth = await input?.getAuth?.()
      const key = typeof auth?.key === "string" ? auth.key.trim() : ""
      if (key) return key
      const apiKey = typeof auth?.apiKey === "string" ? auth.apiKey.trim() : ""
      if (apiKey) return apiKey
    } catch {
      /* 宿主不给就算了 */
    }
    try {
      const file = join(process.env.MAGPIE_HOME || join(homedir(), ".config", "magpie"), "plugin-auth.json")
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw && typeof raw === "object") {
        const own = raw[PROVIDER]
        if (own && typeof own.key === "string" && own.key.trim()) return own.key.trim()
        for (const [name, entry] of Object.entries(raw)) {
          if (name.startsWith(PROVIDER + "#") && entry && typeof entry.key === "string" && entry.key.trim()) {
            return entry.key.trim()
          }
        }
      }
    } catch {
      /* 读不到就当没有 */
    }
    return ""
  }

  /**
   * 这把 Key 现在还能不能用：直接拿它问一次上游 /v1/models。
   * 控制台里删掉旧 Key 之后，magpie 存着的那把会变成 401——必须验，不能只信长度。
   */
  async function probeKey(key) {
    if (!key) return false
    const doFetch = opts.fetch ?? globalThis.fetch
    try {
      const res = await doFetch(BASE_URL + "/models", {
        headers: { authorization: "Bearer " + key },
        signal: AbortSignal.timeout(15000),
      })
      return res.ok
    } catch {
      return false
    }
  }
  /** 把粘贴进来的东西整理成 Cookie 头：去掉开头那个 "Cookie:"，换行折成一行，分号两侧的空格统一 */
  function tidyCookie(raw) {
    let s = String(raw ?? "").trim()
    if (/^cookie\s*:/i.test(s)) s = s.replace(/^cookie\s*:/i, "")
    // 只贴了 operToken 的值（没有 name=）也认：控制台真正需要的就它一个
    if (s && !s.includes("=") && !s.includes(";") && s.length >= 32) s = "operToken=" + s
    return s
      .replace(/[\r\n]+/g, " ")
      .replace(/\s*;\s*/g, "; ")
      .replace(/^[;\s]+|[;\s]+$/g, "")
  }

  /** 余量清单：登录成功后直接给人看一眼，省得他再点开 panel */
  function quotaLines(models) {
    return models
      .map((m) => "  " + m.name + "  " + trimNumber(m.value) + " / " + trimNumber(m.init) + " " + (m.unit || "百万Tokens"))
      .join("\n")
  }

  /**
   * 拿一段 Cookie 去真问一次控制台：能查到资源包才算这段 Cookie 有效，顺手把 Key 补齐。
   * 两种登录入口（浏览器 / 手动粘贴）共用这一段，行为才一致。
   */
  async function adoptCookie(raw, givenKey) {
    const cookie = tidyCookie(raw)
    if (!cookie) {
      throw new Error("没收到 Cookie：从浏览器开发者工具里复制 console.teleai.com.cn 请求的整段 Cookie 请求头再贴进来。")
    }
    if (!/operToken/i.test(cookie)) {
      throw new Error("这段 Cookie 里没有 operToken。控制台真正认的就它一个（实测：只有 operToken=… 也查得到额度和 Key），从 console.teleai.com.cn 的请求头里把它复制进来就行。")
    }
    // 探测用一次性目录，避免旧的缓存把「校验失败」盖成「成功」
    const doFetch = opts.fetch ?? globalThis.fetch
    let live
    try {
      live = await fetchQuota(cookie, { ttlMs: 0, dir: join(tmpdir(), "teleai-probe-" + Date.now()), fetch: doFetch })
    } catch (e) {
      throw new Error(
        "Cookie 没通过校验：" + (e && e.message ? e.message : String(e)) + "。可能复制时漏了一段，或者控制台已经掉登录，重新登一次再复制。",
      )
    }
    // Key 候选：这次填的 > 控制台现在挂着的那把 > magpie 里存着的。
    // 三把都拿去问一次上游，谁 200 用谁——控制台删过的旧 Key 会留着 401，不能盲信。
    //
    // reclaimKey 关掉时：控制台那把不进候选，只用 typed / saved。
    // 有人账号下挂着一堆应用，不想让插件擅自换成「第一把」。
    const reclaim = switchOn("reclaimKey", true)
    const typed = typeof givenKey === "string" ? givenKey.trim() : ""
    const saved = await apiKeyNow()
    const apps = await fetchConsoleApps(cookie, { fetch: doFetch })
    const found = usableApps(apps)[0] ?? null
    const fresh = reclaim && found && found.apiKey ? found.apiKey.trim() : ""
    let key = ""
    let source = ""
    for (const [cand, how] of [
      [typed, "typed"],
      [fresh, "console"],
      [saved, "saved"],
    ]) {
      if (!cand || cand === key) continue
      if (await probeKey(cand)) {
        key = cand
        source = how
        break
      }
    }
    if (!key) {
      if (!reclaim && !typed && !saved) {
        throw new Error(
          "登录成功了，但「浏览器登录后自动领回 API Key」这个开关是关着的，而你没填 Key，本机也没存过能用的。要么打开那个开关，要么这次登录时把 Key 填进输入框。",
        )
      }
      if (typed || saved || fresh) {
        throw new Error(
          "额度拿到了，但现有的 API Key 都被上游拒了（401）。去 console.teleai.com.cn/application 重新创建一个，创建后把这个登录流程再走一遍；插件会自己领回新的那把。",
        )
      }
      throw new Error(
        "额度拿到了，但这个账号在控制台里还没有「应用及API Key」。去 console.teleai.com.cn/application 建一个，再把 Key 填进来。",
      )
    }
    // 存 Cookie，然后**按真正生效的那把 Key**找它的应用，一起写 Key 与 appId。
    //
    // 旧写法是「只要控制台给了 Key 就写 rows[0] 的 appId」，两个坑：
    //   1. typed / saved 赢了探测时 fresh 可能为空，整段不执行 → appId 永远是旧的孤儿值；
    //   2. 即使执行，写的也是 rows[0] 的 appId，跟赢家 Key 不属于同一个应用时上游 401。
    // 现在按 Key 精确匹配，匹配不到就只写 Key，appId 保留原值（不写错的）。
    writeConfig({ consoleCookie: cookie })
    // syncAppId 关掉时只写 Key，appId 完全交给人手填——有人故意要给某把 Key 配别的应用 ID。
    const owner = switchOn("syncAppId", true) ? appForApiKey(apps, key) : null
    if (owner) {
      writeConfig({ consoleApiKey: key, consoleApp: owner.appName, consoleAppId: owner.appId || "" })
    } else {
      writeConfig({ consoleApiKey: key })
    }
    return { cookie, models: live.models, key, found, owner, keySource: source, usedSavedKey: source === "saved" }
  }

  /** 方式二：开专用浏览器登控制台，Cookie 管额度，登录完顺手把这个账号在控制台里的 API Key 领回来 */
  function browserSignIn(inputs = {}) {
    const typedKey = typeof inputs.apiKey === "string" ? inputs.apiKey.trim() : ""
    return {
      url: "",
      opened: true,
      method: "auto",
      instructions:
        "A private browser window opens on the TeleAI console. Sign in there: the plugin reads the cookie for real resource-pack quotas and fetches this account's existing API key. No password is read.",
      async callback(_code, { signal } = {}) {
        const trail = []
        try {
          const { cookie } = await signInWithBrowser({
            signal,
            // keepProfile 关掉时用一次性 profile，登录完删掉，本机不留控制台登录态。
            keepProfile: switchOn("keepProfile", true),
            // 进度落到插件日志里；失败时最后几步拼进面板错误信息，不再无声消失。
            log: (m) => {
              trail.push(m)
              console.error("[teleai-maas] " + m)
            },
          })
          const adopted = await adoptCookie(cookie, typedKey)
          return {
            type: "success",
            access: adopted.key,
            key: adopted.key,
            apiKey: adopted.key,
            source: "browser",
            message:
              (adopted.usedSavedKey
                ? "登录成功，Key 用的是你填的 / 原来那个，"
                : "登录成功，已领回应用「" + (adopted.found?.appName || "") + "」的 API Key，") +
              "资源包余量：\n" +
              quotaLines(adopted.models),
          }
        } catch (e) {
          const why = e && e.message ? e.message : String(e)
          const steps = trail.length ? "\n（" + trail.slice(-3).join("；") + "）" : ""
          return { type: "failed", error: (e?.cancelled ? "登录被取消" : "浏览器登录失败：" + why) + steps }
        }
      },
    }
  }

  /** 方式三：手动贴 Cookie（浏览器起不来、或者想用别的浏览器时用），Key 同样可以留空自动领 */
  async function cookieSignIn(inputs = {}) {
    try {
      const adopted = await adoptCookie(inputs.cookie, inputs.apiKey)
      return {
        type: "success",
        access: adopted.key,
        key: adopted.key,
        apiKey: adopted.key,
        source: "cookie",
        message:
          (adopted.usedSavedKey
            ? "Cookie 有效，Key 用的是你填的 / 原来那个，"
            : "Cookie 有效，已领回应用「" + (adopted.found?.appName || "") + "」的 API Key，") +
          "资源包余量：\n" +
          quotaLines(adopted.models),
      }
    } catch (e) {
      return { type: "failed", error: e && e.message ? e.message : String(e) }
    }
  }

  /**
   * 这次请求还能不能发：只看已经缓存的额度读数（peekQuota 不发请求），
   * 请求路径上不能为了判断额度多等一次网络。没有读数就不拦。
   */
  function budget() {
    const peeked = peekQuota()
    if (!peeked) return null
    const limit = totalTokens(peeked.models)
    const remaining = remainingTokens(peeked.models)
    return { limit, remaining, used: limit - remaining }
  }

  /**
   * 方式一：只填 API Key，不登录控制台。
   *
   * 这条路径拿不到 Cookie，因此查不到资源包余量，也**无法自动反查应用 ID**——
   * 应用列表接口只认 Cookie。而图片 / 视频 / 视觉 / OCR 四个模型都要 x-app-id，
   * 缺了上游直接 403 code=10011013。所以这里把 appId 做成可选提示：
   *   - 填了：写进 config，四个生成类模型立刻可用；
   *   - 没填：只用对话模型也完全没问题，等真要画图时再补。
   * 填了还要顺手探一次 Key，别让明显错的 Key 静默存进去。
   */
  async function apiKeyOnlySignIn(inputs = {}) {
    const key = String(inputs?.apiKey ?? "").trim()
    if (!key) return { type: "failed", error: "API Key 必填。" }
    const appId = String(inputs?.appId ?? "").trim()

    let ok = false
    try {
      ok = await probeKey(key)
    } catch {
      ok = false
    }
    if (!ok) {
      return {
        type: "failed",
        error:
          "这把 API Key 没能通过上游校验（401/403）。去 console.teleai.com.cn/application 确认它还在、没被删，或者重新创建一把。",
      }
    }

    const patch = { consoleApiKey: key }
    if (appId) patch.consoleAppId = appId
    writeConfig(patch)

    return {
      type: "success",
      access: key,
      key,
      apiKey: key,
      source: "api",
      message: appId
        ? "API Key 已保存，应用 ID 也记下了——对话、图片、视频、视觉、OCR 全部可用。"
        : "API Key 已保存。只填 Key 时能用的只有对话模型；图片 / 视频 / 视觉 / OCR 还需要应用 ID，到控制台「应用及API Key」复制后补进来即可。",
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // 新模型要「合并」进来：provider 可能已由宿主或上一次调用建好，直接 ??= 会把图像/视频模型丢掉
      const p = (cfg.provider[PROVIDER] ??= {})
      p.name ??= "天翼星辰MaaS"
      p.npm ??= "@ai-sdk/openai-compatible"
      p.api ??= BASE_URL
      p.models = { ...staticModels(), ...(p.models ?? {}) }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      /**
       * 供应商设置页里的开关。key 与 lib/options.mjs 读的名字一致，
       * default 与那边的 fallback 一致——两边写岔了，界面上显示开、实际是关。
       */
      options: [
        {
          key: "reclaimKey",
          label: "Reclaim the account's API key on browser sign-in",
          description:
            "After a console sign-in, take the API key this account already has and save it. Off: only a key you paste is used, so an account with several applications never gets silently switched to the first one.",
          labels: {
            zh: "浏览器登录后自动领回 API Key",
            "zh-TW": "瀏覽器登入後自動領回 API Key",
          },
          descriptions: {
            zh: "登录控制台后，把账号里已有的 API Key 领回来并保存。关掉后只用你自己填的那把——账号下挂着多个应用时，不会被悄悄换成列表里的第一把。",
            "zh-TW": "登入控制台後，把帳號裡已有的 API Key 領回來並儲存。關掉後只用你自己填的那把——帳號下掛著多個應用時，不會被悄悄換成清單裡的第一把。",
          },
          default: true,
        },
        {
          key: "syncAppId",
          label: "Match the application ID to the key in use",
          description:
            "Write the application ID of whichever key actually passed the upstream check, instead of always the first application in the console list. Off: the application ID in config.json is left alone, so a manually chosen ID survives every sign-in.",
          labels: {
            zh: "按生效的 Key 同步应用 ID",
            "zh-TW": "按生效的 Key 同步應用 ID",
          },
          descriptions: {
            zh: "写进 config.json 的应用 ID 跟着「真正通过上游校验的那把 Key」走，而不是永远取控制台列表里的第一个应用。关掉后应用 ID 完全不动，手工配的 ID 每次登录都不会被覆盖。",
            "zh-TW": "寫進 config.json 的應用 ID 跟著「真正通過上游校驗的那把 Key」走，而不是永遠取控制台清單裡的第一個應用。關掉後應用 ID 完全不動，手工配的 ID 每次登入都不會被覆蓋。",
          },
          default: true,
        },
        {
          key: "keepProfile",
          label: "Keep a browser profile for the console session",
          description:
            "Keep the dedicated browser profile, so the next sign-in skips the account form and an expiring cookie can be renewed headlessly. Off: a one-off profile is deleted right after each sign-in and nothing is left on this machine.",
          labels: {
            zh: "保留浏览器配置（记住控制台登录态）",
            "zh-TW": "保留瀏覽器設定（記住控制台登入狀態）",
          },
          descriptions: {
            zh: "保留专用浏览器配置：下次登录不用再输账号，Cookie 快过期时也能无头续期。关掉则每次登录用一个一次性配置，用完立刻删掉，本机不留任何控制台登录态。",
            "zh-TW": "保留專用瀏覽器設定：下次登入不用再輸帳號，Cookie 快過期時也能無痕續期。關掉則每次登入用一個一次性設定，用完立刻刪掉，本機不留任何控制台登入狀態。",
          },
          default: true,
        },
        {
          key: "allowOverage",
          label: "Keep serving after the free packs run out",
          description:
            "When the console shows every free pack at zero, keep forwarding to the pay-as-you-go tier instead of answering 429. Off: the request is refused with a quota error, so no billable usage happens by surprise.",
          labels: {
            zh: "免费资源包用完后继续按量转发",
            "zh-TW": "免費資源包用完後繼續按量轉發",
          },
          descriptions: {
            zh: "控制台显示免费资源包全部见底后，继续按量付费转发，而不是直接回 429。关掉时请求会被额度错误拦住，不会在不知情的情况下产生计费。",
            "zh-TW": "控制台顯示免費資源包全部見底後，繼續按量付費轉發，而不是直接回 429。關掉時請求會被額度錯誤攔住，不會在不知情的情況下產生計費。",
          },
          default: false,
        },
      ],

      methods: [
        {
          type: "api",
          label: "API key only (no quota view)",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "API key",
              placeholder: "sk-…  Create one at console.teleai.com.cn/application",
              validate: (v) => (String(v ?? "").trim() ? undefined : "API key is required"),
            },
            {
              type: "text",
              key: "appId",
              message: "应用 ID（可选；图片 / 视频 / 视觉 / OCR 需要，纯对话模型不需要）",
              placeholder: "控制台「应用及API Key」里的应用 ID，例如 77c733c1…",
            },
          ],
          authorize: (inputs) => apiKeyOnlySignIn(inputs),
        },
        {
          type: "oauth",
          id: "console",
          label: "API key + console sign-in (quota + key)",
          prompts: [
            {
              key: "apiKey",
              type: "text",
              message: "API key (optional — fetched from console after sign-in)",
              placeholder: "sk-…",
            },
          ],
          authorize: (inputs) => browserSignIn(inputs),
        },
        {
          type: "api",
          label: "API key + paste cookie (quota only path)",
          prompts: [
            {
              key: "apiKey",
              type: "text",
              message: "API key (optional — fetched with the cookie)",
              placeholder: "sk-…",
            },
            {
              key: "cookie",
              type: "text",
              message: "Console cookie (operToken is all that is needed)",
              placeholder: "operToken=…",
            },
          ],
          authorize: (inputs) => cookieSignIn(inputs),
        },
      ],

      /** 每条请求都从这里过：认模型、看额度、换 Key、改上游认识的字段 */
      async loader(getAuth) {
        const auth = await getAuth()
        const key = typeof auth?.key === "string" ? auth.key.trim() : ""
        if (!key) return {}

        return {
          apiKey: key,
          baseURL: BASE_URL,
          async fetch(url, init = {}) {
            const body = typeof init?.body === "string" ? init.body : ""
            const method = String(init?.method || "GET").toUpperCase()
            const path = pathOf(url)
            const doFetch = opts.fetch ?? globalThis.fetch

            // —— 图像 / 视频生成：magpie 用 OpenAI 协议发来，这里翻译成电信自有协议 ——
            //
            // 注意：生成模型**不占**控制台的资源包（productResource 的 Semantic / Multimodal
            // 两个目录里都没有图像/视频模型，它们走的是 AIGC 独立服务），所以下面
            // 「免费包用完就拦」那段只对对话模型（含 Xing-VL2.0）成立。
            // 别把额度判断提前到这里——那会拿对话模型的余量去误拦画图/出片。
            // 生成请求能不能发出去，由 MaaS 侧「开通后付费」决定，插件只负责把上游错误如实透出。
            if (/\/images\/generations\/?$/.test(path)) {
              return withSignIn(await generateImage(body, { key, appId: readConfig().consoleAppId, doFetch }))
            }
            if (/\/images\/edits\/?$/.test(path)) {
              return json(400, {
                error: {
                  message: "Xing-Image2.0 只支持文生图（/images/generations），不支持图像编辑（/images/edits）。",
                  type: "invalid_request_error",
                  code: "unsupported_operation",
                },
              })
            }
            const contentMatch = path.match(/\/videos\/([^/]+)\/content\/?$/)
            if (contentMatch) return withSignIn(await videoContent(decodeURIComponent(contentMatch[1]), { key, doFetch }))
            const videoMatch = path.match(/\/videos\/([^/]+)\/?$/)
            if (videoMatch) return withSignIn(await videoStatus(decodeURIComponent(videoMatch[1]), { key, doFetch }))
            if (/\/videos\/?$/.test(path) && method === "POST") return withSignIn(await createVideo(body, { key, doFetch }))

            // —— 以下为 Chat Completions 转发 ——
            const asked = body ? modelOfBody(body) : ""
            const lowerAsked = String(asked || "").toLowerCase()
            const appId = readConfig().consoleAppId

            // —— 视觉理解 / 文档解析：宿主按 chat 形状发来，这里按模型名分流 ——
            const isVision = lowerAsked === "xing-vl2.0" || lowerAsked === "xing_vl2.0" || asked === "TeleAI/TeleMM"
            if (lowerAsked === "teleocr-parse") {
              // OCR 的包是「页」/「次」，没有 token 口径：不走下面的 token 额度闸，余量由上游判定
              return withSignIn(await ocrParse(body, { key, appId, doFetch }))
            }
            if (lowerAsked === "teleocr-kie") {
              return withSignIn(await ocrKie(body, { key, appId, doFetch }))
            }

            if (asked && !CANONICAL_MODELS[lowerAsked] && !isVision) {
              return json(404, {
                error: {
                  message: "天翼星辰MaaS 没有对话模型 " + asked + "。这个账号能用的对话模型：" + Object.keys(CANONICAL_MODELS).join(" / "),
                  type: "invalid_request_error",
                  code: "model_not_found",
                },
              })
            }

            // 免费 + 付费资源包都见底才拦；付费包还有量时不误判用完。读数是缓存，过期就不拦
            const quota = budget()
            if (quota && quota.remaining <= 0 && !(await allowOverage())) {
              debug("拦住请求：所有资源包见底 remaining=" + quota.remaining)
              return json(429, {
                error: {
                  message:
                    "所有资源包（免费 + 付费）都用完了（" + fmt(quota.limit) + " tokens 全用光）。去 console.teleai.com.cn 升配，或者在插件选项里打开 allowOverage 继续按量付费。",
                  type: "insufficient_quota",
                  code: "free_pack_exhausted",
                },
              })
            }

            // VL 的包在 Multimodal 目录、单位是百万Tokens，和对话模型共用 token 求和，所以放在额度闸之后
            // VL 超时单独放宽（默认 120 秒，流式不挂 abort）；可用插件选项 vlTimeoutMs 覆盖
            if (isVision) {
              const vlTimeoutMs = Number(opts.vlTimeoutMs) > 0 ? Number(opts.vlTimeoutMs) : undefined
              return withSignIn(await vlChat(url, init, { key, appId, doFetch, vlTimeoutMs }))
            }

            const next = body ? rewriteBody(asked, body) : init?.body
            const res = await globalThis.fetch(url, { ...init, body: next, headers: signedHeaders(key, init?.headers) })
            if (res.status === 401) return expiredResponse(res)
            return res
          },
        }
      },

      /** 额度面板：读控制台真实资源包余量（没登录就直说，不编数） */
      async usage() {
        const live = await consoleQuota(true)
        if (!live || !Array.isArray(live.models) || live.models.length === 0) {
          return {
            plan: "未登录控制台 · 跑一次 login.cmd 或 magpie plugin login teleai-maas，才能看到真实资源包余量",
            windows: [],
          }
        }
        const windows = live.models.map(consoleWindow).sort((a, b) => (b.amount || 0) - (a.amount || 0))
        return {
          plan: "免费资源包（控制台）" + (live.stale ? " · 控制台暂时没连上，这是上次成功的读数" : ""),
          windows,
        }
      },
    },

    /**
     * 每个账号的模型目录。宿主对「插件给的模型」读的是 capabilities 形态；
     * config 里那份是 OpenCode 的 config 形态，capabilities 会被丢掉。
     * 显式回一份完整目录，图像/视频模型才能被判成 image / video 模型，
     * 而不是默认的纯文本模型。
     */
    provider: {
      id: PROVIDER,
      async models() {
        // 不论是否已登录都回完整目录：config 里那份缺 capabilities，
        // 回退到它会又变成纯文本模型。
        return staticModels()
      },
    },
  }
}
