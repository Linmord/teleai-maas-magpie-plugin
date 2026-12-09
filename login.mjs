#!/usr/bin/env node
/**
 * 命令行版的「浏览器登录控制台」——跟 magpie 里点那个登录按钮是同一套代码。
 *
 *   node login.mjs        （Windows 上也可以直接双击 login.cmd）
 *
 * 也可以在 magpie 里登录：供应商设置 → 天翼星辰MaaS → 浏览器登录控制台。
 * 两者都只读 Cookie、都写同一个 config.json。
 *
 * 写进去的是三样：consoleCookie（查额度）、consoleApiKey（发请求）、
 * consoleAppId（图片/视频/视觉/OCR 的 x-app-id）。少了 appId，那四个模型会 403。
 */

import { writeConfig, readConfig, dataDir } from "./lib/paths.mjs"
import { signInWithBrowser } from "./lib/browser-login.mjs"
import { appForApiKey, fetchConsoleApps, trimNumber, usableApps } from "./lib/console.mjs"
import { option } from "./lib/options.mjs"

const say = (line) => console.log(line)

/** 探一次 Key：能列出模型才算活。控制台删过的旧 Key 会留着 401，不能盲信。 */
async function probeKey(key) {
  try {
    const res = await fetch("https://api-maas.teleai.com.cn/v1/models", {
      headers: { authorization: "Bearer " + key },
      signal: AbortSignal.timeout(15000),
    })
    return res.ok
  } catch {
    return false
  }
}

async function main() {
  // 开关与 magpie 面板里那四个共用一份读取逻辑，命令行登录的行为跟点按钮一致
  const keepProfile = option("keepProfile", true)
  const reclaim = option("reclaimKey", true)
  const syncAppId = option("syncAppId", true)

  const { cookie, models } = await signInWithBrowser({ log: say, keepProfile })
  writeConfig({ consoleCookie: cookie })

  // 登录只回 Cookie；Key 与 appId 得自己去控制台领。
  // 旧版这里什么都不写，于是重登后 config 里的 Key / appId 永远是上一次的旧值——
  // 「明明重新登录了还是 401」就是这么来的。
  const apps = reclaim ? await fetchConsoleApps(cookie) : []
  const usable = reclaim ? usableApps(apps) : []
  const saved = String(readConfig().consoleApiKey ?? "").trim()

  // 候选：上次存的 > 控制台列表第一把。谁活着用谁。
  const candidates = []
  if (saved) candidates.push({ key: saved, how: "saved" })
  for (const row of usable) {
    const k = row.apiKey.trim()
    if (!candidates.some((c) => c.key === k)) candidates.push({ key: k, how: "console" })
  }

  let picked = null
  for (const c of candidates) {
    if (await probeKey(c.key)) {
      picked = c
      break
    }
  }

  console.log("")
  if (!picked) {
    if (!reclaim) {
      console.log("⚠「浏览器登录后自动领回 API Key」这个开关是关着的，本机也没存过能用的 Key。")
      console.log("  要么在 magpie 供应商设置里打开它，要么设 TELEAI_MAAS_RECLAIM_KEY=1 重跑一次。")
      console.log("  额度查询已可用（Cookie 已保存）。")
      return 0
    }
    if (!usable.length) {
      console.log("⚠ 控制台里还没有「应用及API Key」。")
      console.log("  去 console.teleai.com.cn/application 建一个，再跑一次 login。")
    } else {
      console.log("⚠ 控制台里的 Key 都没通过上游校验（可能已被删除）。")
      console.log("  去 console.teleai.com.cn/application 重新创建一把，再跑一次 login。")
    }
    console.log("  额度查询已可用（Cookie 已保存）。")
    return 0
  }

  // 关键：按真正生效的那把 Key 反查它属于哪个应用，别拿 rows[0] 的 appId 硬配。
  const owner = syncAppId ? appForApiKey(apps, picked.key) : null
  if (owner) {
    writeConfig({ consoleApiKey: picked.key, consoleApp: owner.appName, consoleAppId: owner.appId || "" })
  } else {
    writeConfig({ consoleApiKey: picked.key })
  }

  console.log("✓ 登录态已保存：" + dataDir() + "\\config.json")
  console.log("  API Key：" + picked.key.slice(0, 8) + "…（" + picked.how + "）")
  if (owner && owner.appId) {
    console.log("  应用：「" + (owner.appName || "(未命名)") + "」 " + owner.appId)
    console.log("  图片 / 视频 / 视觉 / OCR 都可用了。")
  } else {
    console.log("  ⚠ 没能确定这把 Key 属于哪个应用，consoleAppId 保持原值。")
    console.log("    图片 / 视频 / 视觉 / OCR 需要它；去控制台「应用及API Key」复制应用 ID 填进 config.json。")
  }
  console.log("")
  for (const m of models) {
    console.log("   " + m.name + "  " + trimNumber(m.value) + " / " + trimNumber(m.init) + " " + (m.unit || "百万Tokens"))
  }
  console.log("")
  console.log("现在 magpie quota teleai-maas 就能看到这些余量了。")
  return 0
}

main().then(
  (code) => process.exit(code || 0),
  (e) => {
    console.log("")
    console.log("出错：" + (e && e.message ? e.message : String(e)))
    console.log("也可以在 magpie 里点「浏览器登录控制台」重试，或者照 README「手动填」那节写 config.json。")
    process.exit(1)
  },
)
