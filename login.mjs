#!/usr/bin/env node
/**
 * 命令行版的「浏览器登录控制台」——跟 magpie 里点那个登录按钮是同一套代码。
 *
 *   node login.mjs        （Windows 上也可以直接双击 login.cmd）
 *
 * 也可以在 magpie 里登录：供应商设置 → 天翼星辰MaaS → 浏览器登录控制台。
 * 两者都只读 Cookie、都写同一个 config.json。
 */

import { writeConfig, dataDir } from "./lib/paths.mjs"
import { signInWithBrowser } from "./lib/browser-login.mjs"
import { trimNumber } from "./lib/console.mjs"

const say = (line) => console.log(line)

async function main() {
  const { cookie, models } = await signInWithBrowser({ log: say })
  writeConfig({ consoleCookie: cookie })
  console.log("")
  console.log("✓ 登录态已保存：" + dataDir() + "\\config.json")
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
