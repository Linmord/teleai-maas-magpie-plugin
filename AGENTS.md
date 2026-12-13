# AGENTS.md

给在本仓库里干活的 AI agent / 开发者的项目说明。仓库注释与文档都是中文，改动请沿用中文注释与文案。

## 这是什么

`magpie-plugin-teleai-maas` —— 把中国电信「天翼星辰 MaaS」（天翼 AI 开放平台）接进 **magpie / OpenCode** 的供应商插件。
提供 3 个对话模型的 OpenAI 兼容 Chat Completions 转发，外加 **Xing-Image2.0 图像生成 / Xing-Video2.1 视频生成**（宿主按 OpenAI 生成协议调用，插件翻译成电信自有端点），并可选地读取控制台真实的「免费资源包 / 付费包」余量显示在额度面板里。

- 上游端点：`https://api-maas.teleai.com.cn/v1`（OpenAI 兼容）
- 控制台：`https://console.teleai.com.cn`（额度与 API Key 都从这里读）
- 纯 Node 内置模块，**无第三方依赖**，ESM（`"type": "module"`），入口 `index.mjs`
- `magpie.provider` 名固定为 `teleai-maas`（`index.mjs` 里的 `PROVIDER`）

## 常用命令

```sh
node --test test/*.test.mjs   # 跑全部测试（当前 214 个用例）

node quota.mjs                # 直接问控制台要余量（需先登录过，读 config.json 的 Cookie）
node quota.mjs --json         # 给脚本用

node login.mjs                # 命令行版「浏览器登录控制台」（Windows 可双击 login.cmd）
```

> `node --test test/`（带目录参数）在 Node 24 会报 `Cannot find module ...\test`，用 glob。

## 目录与模块职责

```
opencode.mjs           package.json 的 main：只导出 TeleaiMaasPlugin（1.x 只认纯插件导出）
opencode2.mjs          package.json 的 exports["."]：社区适配器字节级副本，给 OpenCode 2.x 的 {id, setup}
index.mjs              插件实现：默认导出 TeleaiMaasPlugin(input, options)，组装 config/auth
lib/models.mjs         模型表：BASE_URL、MODELS、GENERATION_MODELS、VISION_MODELS、staticModels()
lib/request.mjs        请求体改写：rewriteBody()、modelOfBody()、canonical()
lib/generate.mjs       图像/视频协议翻译：generateImage / createVideo / videoStatus / videoContent
lib/understand.mjs     视觉/文档解析：vlChat / ocrParse / ocrKie
lib/console.mjs        控制台额度与应用管理：fetchQuota / parseQuota / ensurePluginApp / createConsoleApp
lib/accounts.mjs       按账号存：accountIdOf / accountConfig / writeAccountConfig / migrateFlatConfig
lib/proxy.mjs          浏览器代理：normalizeProxy / proxyProblem / proxyArgs / proxyLabel
lib/paths.mjs          数据目录与 config.json 读写：dataDir / readConfig / writeConfig / replaceConfig
lib/browser-login.mjs  CDP 开专用浏览器登录控制台读 Cookie：signInWithBrowser()
lib/options.mjs        插件开关读取：option / boolOption / textOption（环境变量 > 工厂选项 > 文件）
lib/icon.mjs           ICON（base64），与 package.json 的 magpie.icon 同一份
quota.mjs              独立 CLI：查额度
login.mjs / login.cmd  独立 CLI：浏览器登录
test/                  node:test（host / console / request / generate / understand / options /
                       switches / accounts / app / action / proxy 十一个文件）
```

## 入口三分（OpenCode 1.x / 2.x）

`index.mjs` 导出 `PROVIDER`（字符串）和 `_internal`（对象）。**OpenCode 1.x 把 main 的每个导出都当插件，遇非函数整包拒绝**，所以：

- `main` 指向 `opencode.mjs`，它只有一行 `export { default as TeleaiMaasPlugin } from "./index.mjs"`
- `exports["."]` 指向 `opencode2.mjs`，OpenCode 2.x 读这个，要 `default` 是 `{id, setup}`
- `opencode2.mjs` 必须与 `magpie-community/plugins` 的 `scripts/opencode2.mjs` **字节一致**（26 221 字节，SHA-256 `e2cd50b7…4459`），他们的 `scripts/check.mjs` 会比对，差一个字节就失败
- `files` 必须同时覆盖 `opencode.mjs` 和 `opencode2.mjs`，否则 check.mjs 报 `is not in files`
- 它按 `./opencode.mjs` 的导出来跑插件，两个壳缺一不可

改动 `index.mjs` 的导出时要重跑两个入口的加载检查（README「入口文件」节有命令）。


## 插件接口约定（magpie 宿主侧）

入口模块 `opencode.mjs`（`main`）**导出的每个函数都会被当插件调用**，所以 `index.mjs` 只在那里透出一个 `TeleaiMaasPlugin`；`index.mjs` 自己另导出的 `PROVIDER`（字符串）和 `_internal`（对象）不进 `main`，1.x 就不会拒绝整包。默认导出 `TeleaiMaasPlugin(input, options)` 返回：

- `config(cfg)` —— 往 `cfg.provider["teleai-maas"]` 填 `{ name, npm, api, models }`；`models` 用合并式 `{...staticModels(), ...(已有 models ?? {})}`，保留宿主已有模型并补上新增的，不整体覆盖
- `provider.models(provider, { auth })` —— 回一份带 `capabilities` 的完整模型目录。宿主对「插件给的模型」读 `capabilities`；`config` 那份是 OpenCode 的 config 形态，只认 `modalities`/`tool_call` 这些顶层字段，`capabilities` 会被丢掉，所以 `staticModels()` 两边都写。缺了这条钩子，Xing-Image2.0 / Xing-Video2.1 会被当成纯文本模型
- `auth`：
  - `provider` / `icon` / `maxConcurrency: 4`
  - `options` —— 五个开关（`browserProxy` / `reclaimKey` / `syncAppId` / `keepProfile` / `allowOverage`）。**`key` 必须与 `lib/options.mjs` 读取的名字一致，`default` 必须与那边的 fallback 一致**，两边写岔了就是「界面显示开、实际是关」。`browserProxy` 是文本选项，其余是布尔
  - `methods` —— 三种登录：`api`（仅 API key）、`oauth`（id `console`，浏览器登录 + 自动建 magpie 应用）、`api`（粘贴 Cookie）
  - `loader(getAuth)` —— 每条请求都过这里
  - `usage(getAuth)` —— 额度面板。没登录控制台时如果宿主支持 `magpie.cardActions`，挂一个补登按钮
  - `action(getAuth, provider, { id, signal })` —— 补登控制台（`id === "console-signin"`）。在账号作用域里跑，Cookie 只写这个账号；只补 `consoleCookie` / `consoleSignedIn` / `keyHint`，不动 Key 与 appId

**补登控制台（GUI 点不到时用命令行）：**

```sh
magpie quota action teleai-maas console-signin
magpie quota action "teleai-maas/API key …xxxx" console-signin   # 多账号时必须带账号名
```

- 账号名从 `magpie quota` 每行的供应商后面取；不指定时命令自己会列出候选。
- 参数顺序是 `<provider>[/<account>] [<action>] [--yes]`，顺序错了只打印 usage。
- 目前 magpie GUI 不渲染 `actions`（二进制里 `cardAction` 只出现在 TUI 与 CLI 侧），所以只有 CLI 能触发；插件侧逻辑（`usage` 挂 actions、`action` 执行）本身是对的。
- 测试里绝不能调真浏览器：`action` 与 `browserSignIn` 都从 `opts.browserSignIn` 取注入点，额度查询走 `opts.fetch`。

`options` 是插件选项（第二个参数，`magpie plugin options` 设置）；旧宿主也可能从 `input.magpie.option(...)` / `input.magpie.options(...)` 传，`readOption()` 两套都认。**`magpie.option` 对没设的选项返回 `false`，所以 `false` 不算「设置过」**。

界面开关走 `lib/options.mjs`，不经过 `readOption()`：`magpie.option` 分不清「没设过」和「明确关掉」，默认开的开关靠它会全变成关。`magpie plugin options <插件> '{"key": true}'` 实测写进的是 **`plugins.json` 里该插件条目的 `options`**（不是 `settings.json` 的 `pluginOptions`，那是老版本的位置）；两处都读，`plugins.json` 优先。环境变量 `TELEAI_MAAS_<SNAKE_CASE>` 优先级最高，排障时不用改文件。

## 模型

`lib/models.mjs` 里上架 3 个对话模型（`/v1/models` 实际还有 `xing4.0-29b-intent` 意图识别，不进菜单，但模型名映射里留着；`xing-vl2.0` 已作为视觉模型接进来）：

| id（小写，目录用） | 显示名 | 思考 | toolcall | json_schema |
| --- | --- | --- | --- | --- |
| `xing4.1-preview` | Xing4.1-Preview | 默认开 | ✅ | ✅ |
| `xing4.0-29b-a4b` | Xing4.0-29B-A4B | 无 | ✅ | ❌ |
| `telechat3-438b-a24b` | TeleChat3-438B-A24B | 无 | ✅ | ✅ |

上下文/建议输出按文档「模型设置 - 5.2 模型限制」填写，不再是估测：标准模型（`xing4.0-29b-a4b`、`telechat3-438b-a24b`）**262144 / 65536**，`xing4.1-preview` **1048576 / 131072**。服务端只约束「输入+输出 ≤ 上下文长度」，表里是建议配比不是硬上限。发请求时 `model` 统一转成文档写法（区分大小写，如 `Xing4.1-Preview`）。

另有 2 个生成模型（`GENERATION_MODELS`，走独立端点、由插件翻译，见下）：

| id | 类型 | 上游能力 |
| --- | --- | --- |
| `Xing-Image2.0` | 图像生成 | 文生图，批量 1~4，1:1/16:9/9:16 等 |
| `Xing-Video2.1` | 视频生成 | 文生视频 / 首帧图生视频，5~15 秒，720P/480P |

另有 3 个视觉 / OCR 模型（`VISION_MODELS`，宿主当对话模型用，插件在 chat 路径按模型名拦截，见下）：

| id | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `Xing-VL2.0` | 文本 + 图片 | 文本 | 改写到 `telemm30b/completions`，思考可关（`chat_template_kwargs.enable_thinking`） |
| `TeleOCR-Parse` | 图片 / PDF | Markdown | 提交 `/aipaas/ocr/v1/xingchenOcr/multimodal` + 轮询 `asyncResult/query` |
| `TeleOCR-KIE` | 图片 | 键值文本 | 同步 `/aipaas/ocr/v1/kie/ocr`，默认身份证字段组，schema 可从消息文本里读 |

## 请求改写（lib/request.mjs）

`rewriteBody(modelId, body)` 把 OpenAI 兼容客户端的请求体翻成电信认识的样子：

- `max_tokens` / `max_output_tokens` → `max_completion_tokens`（前者已弃用）
- 删 `reasoning_effort`；取值为 `none/minimal/off/disable/disabled`（`DISABLING_EFFORTS`）时补 `chat_template_kwargs: { enable_thinking: false }`
- `enable_thinking` → `chat_template_kwargs.enable_thinking`
- `thinking: {type:"disabled"|enabled:false}` → `chat_template_kwargs.enable_thinking=false`
- `stream: true` → 补 `stream_options.include_usage = true`
- `messages[].content` 数组只保留 text 部件（接口只支持文本）

`loader.fetch` 里的额外逻辑：模型不在 `CANONICAL_MODELS` → 本地 `404 model_not_found`（不打上游）；额度见底 → `429 free_pack_exhausted`（见下）；换 `Authorization: Bearer <key>`；上游 `401` → 加响应头 `X-Magpie-Sign-In: expired` 让宿主提示重新登录。

生成类请求先按 URL 路径分流（在 Chat 逻辑之前）：`/images/generations` → `generateImage`（提交 `/aipaas/mllm/v1/aiGeneratedImage/multimodal` 后轮询 `/aipaas/lm/v1/asyncResult/query?requestId=`）；`/images/edits` → 400（Xing-Image2.0 不支持编辑）；`POST /videos` → `createVideo`（`/v1/services/aigc/video-generation/video-synthesis`）；`GET /videos/{id}` → `videoStatus`（`/v1/tasks/{id}`）；`GET /videos/{id}/content` → `videoContent`。电信返回的是带签名相对路径，统一下载时拼 `https://api-maas.teleai.com.cn/aipaas-file/lm`。

Chat 路径里先按模型名分流（`lib/understand.mjs`）：

- `xing-vl2.0`（也认 `TeleAI/TeleMM`）→ `vlChat()`：URL 改写到 `POST /aipaas/mllm/v1/telemm30b/completions`，body 的 `model` 统一成 `TeleAI/TeleMM`，带 `X-APP-ID`，响应（JSON / SSE）原样透传。**放在额度闸之后**——VL 的包是「百万Tokens」，和对话模型共用 token 求和。**超时单独放宽**：非流式默认 120 秒（`vlTimeoutMs` 可覆盖，真机一次约 23 秒），**流式不挂 AbortSignal**（掐断 SSE 会让宿主收到半截响应）；超时报 504 而不是笼统 502。
- `TeleOCR-Parse` / `TeleOCR-KIE` → `ocrParse()` / `ocrKie()`：从 `messages[].content` 的 `image_url` 部件取图片（`data:image/...;base64,` 或 http(s) URL），**只取第一张**（多图静默忽略，接口一次处理一份），没图直接 400 `missing_image`；Parse 提交 `POST /aipaas/ocr/v1/xingchenOcr/multimodal`（`return_mode=1`）后轮询 `GET /aipaas/lm/v1/asyncResult/query?requestId=` 取 `data.task_result.words_result[].markdown`，KIE 同步 `POST /aipaas/ocr/v1/kie/ocr` 取 `data.words_result`；结果统一包成 `chat.completion` 返回。**放在额度闸之前**——它们的包是「页」「次」，没有 token 口径，不该被 token 额度误拦，余量由上游判定。Parse 区分「完成但没内容」（502 `empty_result`）与「真超时」（504）。KIE 的 schema 默认身份证字段组，消息文本里带 `{"type":"object","properties":{…}}` 就用那个，**字段类型一律强制 string**（接口 V1.0 只支持 String）。

**无余额统一出口**：`noBalanceFailure()` 认网关 `code=10011041`，回 429 `insufficient_quota`。`upstreamFailure()` 先查它，所以图像 / 视频 / OCR 的 HTTP 429 都映射成同一句；OCR 的**提交与轮询**另外单独查一次——它有时 HTTP 200 带这个 code，不查会被当成「成功但没有 requestId」。

## 鉴权与额度流程

- **Cookie 才是控制台的关键**：实测控制台额度接口只认 `operToken`（其余统计项可有可无）。`tidyCookie()` 会去掉 `Cookie:` 前缀、折行，只贴值也能补成 `operToken=…`。
- **图像接口必须带 `x-app-id`**：网关按应用鉴权，不带头 403 `code=10011013`「该appid无访问权限」，头与 key 不同应用 401 `code=10011008`。控制台登录会把 appId 存进 `config.json` 的 `consoleAppId`；手动贴 key 拿不到它，`generateImage` 会本地快速失败（400 `missing_app_id`）并给修复指引，上游这两种 code 也会被 `upstreamFailure()` 映射成同样的可操作报错（`missing_app_id` / `app_id_mismatch`），401 的仍会补 `X-Magpie-Sign-In`。
- 两种能显示额度的登录（浏览器 `signInWithBrowser` / 手动粘贴）都走 `adoptCookie()`：先**真打一次额度接口**校验 Cookie，再挑一把可用的 API Key（依次试：手填 > 控制台当前那家应用 > 已存的），每把都拿 `/v1/models` 探测，谁 `200` 用谁；控制台删过的旧 Key 会 401，不能盲信。`adoptCookie()` 里的 `fetchQuota` / `fetchConsoleApps` 都吃 `opts.fetch`，测试才能不打真实网络。
- 额度接口：`POST https://console.teleai.com.cn/teleai-api/console/productResource/list`，body `{"muluRoute":"<目录>","pageNum":1,"pageSize":100,"prodName":""}`（`muluRoute` 必填）。只带 `Cookie` 头即可。
- **资源包分三个目录**（实测）：`Semantic` 回 4 个对话模型；`Multimodal` 回 `Xing-VL2.0`（百万Tokens）/ `TeleOCR-Parse`（页）/ `TeleOCR-KIE`（次）；`MultiGeneration` 回 `Xing-Video2.0`（秒）/ `Xing-Image2.0`（张）。`TeleModel`（语音）回空列表，`NewSpeechModel` 有 33 个条目但都没有 `yuLiangList`。其它值报「目录路由不存在」——取值就是菜单树 `GET /teleai-api/mulu/queryMuluListAll` 里的 `muluRoute`，也是概览页路径 `/product/overview/TeleModel/<路由>` 的最后一段。`fetchQuota()` 三个目录都拉、按模型名去重合并；任一目录失败整批回退旧缓存（不给半份数据），但「目录路由不存在」只跳过那一栏——那是这个账号没开那项服务，不是失败。
- `parseQuota()` 跳过 `yuLiangList` 为空的条目：语音目录、项目专用模型里那些按次计费的功能没有资源包，放进来只会多一行「0 / 0 百万Tokens」，单位还是瞎猜的。
- 响应解析：`data.list[].yuLiangList[]`，字段 `balanceInit`（总量）/`balanceValue`（剩余）/`unitName`/`isFree`。免费包放顶层，付费包放 `m.paid`。
- 缓存：`console-quota.json`，TTL 60s（`CACHE_TTL_MS`）；请求路径上用 `peekQuota()` **只读缓存不发网络**；过期读数不拦请求（宁可放行也不误伤）。请求失败回退旧缓存并标 `stale`。
- 拦请求条件：免费+付费**合计**剩余 ≤ 0 且未开 `allowOverage` → 429。付费包还有量时绝不能误判「用完」。**token 总量为 0 时一律不拦**——那说明缓存里没有任何 token 口径的读数（比如只剩「秒」「张」的生成包），是没有数据，不是没有额度。
- **单位感知**：`remainingTokens()` / `totalTokens()` 只累加 `unitName` 含「Tokens」的包（`isTokenUnit()`），「页」「次」（OCR）与「秒」「张」（生成）不参与 token 求和——混进来会让 429 误拦。额度面板（`consoleWindow()`）按原单位显示，这些窗口的 `amount`/`limit` 不做 ×1e6 换算。
- **生成模型有独立的免费包**：`Xing-Video2.0`（秒）/ `Xing-Image2.0`（张）在 `MultiGeneration` 目录里，面板照实显示。但它们不是 token 口径，额度闸（token 求和）对它们不成立，也不要把它提前到生成分支前面——那会拿对话模型的余量误拦画图/出片。生成请求能否发出由 MaaS 侧「开通后付费」决定，插件只负责把上游状态码如实透出（401 透出后由 `withSignIn()` 补 `X-Magpie-Sign-In`）。

## 配置与数据目录

- 数据目录：`TELEAI_MAAS_DATA` 覆盖，默认 `~/.local/share/teleai-maas`。里面放 `config.json`、`console-quota.json`、登录浏览器 profile `browser/`（`keepProfile=false` 时是 `browser-<时间戳>/`，用完即删）、`login-probe/`。
- `config.json` 与 `console-quota.json` 都按 **0600** 写（`lib/paths.mjs` 的 `FILE_MODE`，`lib/console.mjs` 的 `writeCache`），并在启动时对已有文件补一次 `chmodSync`——它们存 `consoleCookie`，等同账号登录态，不能让同机其他用户读。
- `config.json` 结构：顶层 `{ version, browserProxy, accounts }`。每个账号在 `accounts[acc_<sha256(key) 前 16 位>]` 下，字段是 `consoleCookie` / `consoleApiKey` / `consoleAppId` / `consoleApp` / `consoleSignedIn` / `keyHint`。
  - **Cookie 与 appId 必须按账号存**：全局一份会被下一个登录的账号盖掉，切回去就显示别人的额度。
  - `consoleSignedIn` 决定额度面板显不显示：API key only 登录写 `false`，浏览器登录写 `true`。
  - 老版本的四个扁平键由 `migrateFlatConfig()` 搬进 `accounts`，Key 不匹配就不搬。
- 选项优先级：**环境变量 > 工厂选项 > `plugins.json` 的 `options` > `settings.json` 的 `pluginOptions` > `config.json` > 默认值**。相关环境变量：
  - `TELEAI_MAAS_DATA`（数据目录）、`TELEAI_MAAS_BROWSER_PROXY`（浏览器代理）
  - `TELEAI_LOGIN_PORT`（登录调试端口）、`TELEAI_MAAS_BROWSER`（指定浏览器绝对路径，三端通用）
  - `TELEAI_MAAS_RECLAIM_KEY` / `TELEAI_MAAS_SYNC_APP_ID` / `TELEAI_MAAS_KEEP_PROFILE` / `TELEAI_MAAS_ALLOW_OVERAGE`
  - `TELEAI_DEBUG`（设了会往临时目录 `teleai-usage.log` 记宿主何时问额度）
- `allowOverage` 默认 `false`：免费包用完就不转发，避免悄悄烧付费包。`reclaimKey` / `syncAppId` / `keepProfile` 默认都是 `true`。
- **浏览器路径表是三端的**（`browserCandidates()`）：Windows 查 Edge 系统级/用户级与 Chrome 三处安装目录；macOS 查 `/Applications` 与 `~/Applications` 的 `.app/Contents/MacOS/` 可执行文件；Linux 查 `/usr/bin`、`/opt`、snap、flatpak。CDP 协议本身跨平台，只有路径不同。**实测只在 Windows 11 + Edge 上跑过**，Mac/Linux 首次使用若报找不到浏览器，先设 `TELEAI_MAAS_BROWSER`。

## 安全红线（务必遵守）

- **控制台 Cookie = 账号登录态，等同账号密码**：绝不能出现在日志、报错、缓存文件、提交里。`lib/console.mjs` 的报错信息刻意不带 Cookie，测试里也有一条专门守着。
- `config.json`、`console-quota.json`、`login-probe/` 已在 `.gitignore`，不要提交。
- 浏览器登录只读 Cookie，不碰账号密码、不上传任何东西；专用 profile 与用户日常浏览器隔离。
- 改额度/鉴权代码时，先跑 `node --test`，别破坏既有的安全与「不误伤」用例。

## 开发约定

- ESM + Node 内置模块，**不引第三方依赖**；无分号、2 空格缩进、双引号（跟随现有风格）。
- 注释写「为什么」，用中文；错误文案面向中文用户、可操作。
- 测试用 `node:test` + `node:assert/strict`；每个测试文件是独立进程，开局把 `TELEAI_MAAS_DATA` **和 `MAGPIE_HOME`** 都指到 `mkdtemp` 临时目录。只隔离前者不够——`lib/options.mjs` 会读 `MAGPIE_HOME` 下的 `plugins.json`，开发机上勾过 `allowOverage` 就会让额度用例静默变绿。测试替身通过 `options.fetch` / 覆盖 `globalThis.fetch` 注入。
- 提交前：`node --test` 全绿，并跑一遍 README「入口文件」节的两个入口加载检查。
- **发版要同时动三处**：`package.json` 的 `version`、`README` 里如果写了版本、`git tag` 与 GitHub Release。tag 用 `v<version>`，正式版不加 `-alpha` 后缀。`opencode2.mjs` 是社区副本，**发版时不要重写它**，只在社区上游更新时整体覆盖。

## 参考

- 接口文档：https://www.teleai.com.cn/doc/cQo5DXMRNoHECdaPasOv/hjQ3zhABy0YZFlT3o42b
- 仓库：https://github.com/Linmord/teleai-maas-magpie-plugin
- 更面向用户的安装/登录/额度说明见 `README.md`
