/**
 * 用浏览器登录天翼 AI 控制台，把额度接口要用的 Cookie 抓出来。
 *
 * 控制台没有 OAuth，额度接口只认浏览器 Cookie。所以做法跟书生/端砚那类登录一样：
 * 开一个**只给插件用**的浏览器 profile（数据目录下的 browser\），让用户在里面自己登录，
 * 插件通过调试端口读 Cookie，并**真去打一次额度接口**确认这个登录态能用，然后关窗。
 *
 * 不读账号密码，只读 Cookie；profile 与日常浏览器完全隔离。
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"

import { dataDir } from "./paths.mjs"
import { fetchQuota } from "./console.mjs"

export const CONSOLE_PAGE = "https://console.teleai.com.cn/product/overview/TeleModel/Semantic"

const BROWSERS = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  (process.env.LOCALAPPDATA || "") + "\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 本机可用的浏览器；chars 指定路径优先（环境变量 TELEAI_MAAS_BROWSER 也行） */
export function findBrowser(explicit) {
  const wanted = String(explicit || process.env.TELEAI_MAAS_BROWSER || "").trim()
  if (wanted) {
    if (!existsSync(wanted)) throw new Error("指定的浏览器不存在：" + wanted)
    return wanted
  }
  for (const p of BROWSERS) if (p && existsSync(p)) return p
  throw new Error("没找到 Edge 或 Chrome。装一个再试，或者照 README「手动填」那节把控制台 Cookie 写进 config.json")
}

/** 从 start 起找一个没人监听的端口 */
async function freePort(start) {
  for (let port = start; port < start + 20; port++) {
    let busy = false
    try {
      await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(600) })
      busy = true
    } catch {
      busy = false
    }
    if (!busy) return port
  }
  throw new Error("找不到空闲的调试端口")
}

/** 连浏览器的调试端口，返回只会 send 的小客户端 */
async function cdpConnect(url, deadline) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连不上浏览器的调试端口")), 15000)
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer)
        resolve(null)
      },
      { once: true },
    )
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer)
        reject(new Error("连不上浏览器的调试端口"))
      },
      { once: true },
    )
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener("message", (ev) => {
    let msg
    try {
      msg = JSON.parse(String(ev.data))
    } catch {
      return
    }
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message || "浏览器调试接口报错"))
    else slot.resolve(msg.result)
  })
  return {
    send(method, params) {
      const mid = ++id
      return new Promise((resolve, reject) => {
        pending.set(mid, { resolve, reject })
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }))
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        /* 已经断了 */
      }
    },
  }
}

async function waitDebugger(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(1500) })
      if (res.ok) return await res.json()
    } catch {
      /* 还没起来 */
    }
    await sleep(400)
  }
  throw new Error("浏览器没有把调试端口开起来")
}

/** 属于 control 台的 Cookie，拼成请求头的写法 */
export function cookieHeader(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .filter((c) => String(c && c.domain).includes("teleai.com.cn"))
    .map((c) => c.name + "=" + c.value)
    .join("; ")
}

/**
 * 开窗等用户登录，直到抓到能查到额度的登录态。
 * 返回 { cookie, models }；超时/取消/关窗都会抛出带 cancelled 或 timeout 标记的错误。
 */
export async function signInWithBrowser({ browser, timeoutMs, startPort, signal, log } = {}) {
  const say = typeof log === "function" ? log : () => {}
  const exe = findBrowser(browser)
  const port = await freePort(Number(startPort || process.env.TELEAI_LOGIN_PORT || 9333))
  const dir = dataDir()
  const profile = join(dir, "browser")
  mkdirSync(profile, { recursive: true })

  say("浏览器：" + exe)
  say("要打开的页面：" + CONSOLE_PAGE)
  say("会弹出一个只给插件用的浏览器窗口，在里面登录天翼 AI 控制台，登录好就别动它。")

  const child = spawn(
    exe,
    [
      "--user-data-dir=" + profile,
      "--remote-debugging-port=" + String(port),
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      CONSOLE_PAGE,
    ],
    { stdio: "ignore" },
  )
  let closed = false
  child.on("exit", () => {
    closed = true
  })
  child.on("error", () => {
    closed = true
  })

  const total = Number(timeoutMs || process.env.TELEAI_LOGIN_TIMEOUT || 10 * 60 * 1000)
  const deadline = Date.now() + total
  const probeDir = join(dir, "login-probe")
  let client = null
  let saved = null

  const giveUp = (error) => {
    try {
      rmSync(probeDir, { recursive: true, force: true })
    } catch {
      /* 没建过 */
    }
    if (client) {
      Promise.resolve(client.send("Browser.close")).catch(() => {})
      client.close()
    }
    if (!closed) {
      try {
        child.kill()
      } catch {
        /* 已经退出 */
      }
    }
    throw error
  }

  try {
    const version = await waitDebugger(port, deadline)
    client = await cdpConnect(version.webSocketDebuggerUrl, deadline)
    let last = ""
    let tries = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const e = new Error("登录被取消")
        e.cancelled = true
        giveUp(e)
      }
      if (closed) {
        const e = new Error("浏览器被关掉了")
        e.cancelled = true
        giveUp(e)
      }
      let header = ""
      try {
        const out = await client.send("Storage.getCookies")
        header = cookieHeader(out && out.cookies)
      } catch {
        header = ""
      }
      if (header && header !== last) {
        last = header
        tries += 1
        say("读到 " + header.split("; ").length + " 个 Cookie，验证能不能查到额度…")
        try {
          const quota = await fetchQuota(header, { ttlMs: 0, dir: probeDir })
          if (quota && Array.isArray(quota.models) && quota.models.length) {
            saved = { cookie: header, models: quota.models }
            break
          }
        } catch {
          say("还没登录好，等你登录…（第 " + tries + " 次检查）")
        }
      }
      await sleep(2000)
    }
    if (!saved) {
      const e = new Error("等了 " + Math.round(total / 60000) + " 分钟也没读到能查到额度的登录态")
      e.timeout = true
      giveUp(e)
    }
  } catch (e) {
    if (e && (e.cancelled || e.timeout)) throw e
    giveUp(e)
  }

  try {
    rmSync(probeDir, { recursive: true, force: true })
  } catch {
    /* 没建过 */
  }
  try {
    await client.send("Browser.close")
  } catch {
    /* 已经关了 */
  }
  client.close()
  if (!closed) {
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
  }
  say("✓ 登录态可用，浏览器已关闭")
  return saved
}
