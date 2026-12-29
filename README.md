# SenseNova (商汤日日新) Token Plan / SenseNova AI

SenseNova（商汤日日新）**Token Plan** 的积分额度与模型，接进 OpenCode 和
[magpie](https://usemagpie.ai)：一次登录同时拿到**额度**（积分池、5 小时 /
7 天窗口、返赠余额与到期）和**模型**（控制台计划内的模型，OpenAI 兼容推理）。

> 非官方插件，风险自负。本包与商汤无隶属或背书关系。它读取控制台未公开的
> `pool-usage` 接口，浏览器登录会在本机起一个一次性 Chromium，并会在你自己的
> 账号里复用或创建（开启清理时也会删除）名为 `magpie` 的 API Key。平台没有公开
> 这些接口，随时可能变化或失效。本插件不绕过验证码、限流或任何平台限制。

## SenseNova AI（国际站）

国际站使用独立 provider `sensenova-ai`（**SenseNova AI**），只有两种登录方式：

- **Refresh token**：从控制台登录回调里一次性取出 `refresh_token` 粘贴到 Magpie。插件用它换取 access token、读取控制台账号的邮箱与用户名用于账号展示、查询或创建名为 `magpie` 的 API Key，并在 access token 过期时自动续期；之后不需要每 3 小时重新登录。
- **API key**：粘贴在[国际站控制台](https://platform.sensenova.ai/console/keys)创建的 `sk-` Key。插件先确认 `/models` 返回模型目录，验证成功后才保存 Key；这种方式只用模型、不读额度。

国际站登录页未提供独立账号密码入口，也不提供本地浏览器或控制台 access token 登录。插件通过
`https://token.sensenova.ai/v1` 动态读取模型并调用 Chat Completions；Magpie 宿主下还会列出
国际站的 `sensenova-decision` 决策模型（System One）。
国际站的额度接口只接受 refresh token 换来的控制台 access token；只粘贴 API Key 的方式
没有这个令牌，仍需在[官方控制台概览](https://platform.sensenova.ai/console)查看积分余额。

控制台登录是 GitHub / Google OAuth，回调地址固定为 `https://platform.sensenova.ai`，
授权码由控制台页面自己消费，因此没有可复制回来交换的授权码。

### 一次性取得 refresh token

控制台登录回调会返回 `refresh_token`，但页面只把 `access_token` 放进 localStorage。
可以在**你自己的浏览器**里抓一次：

1. 打开 <https://platform.sensenova.ai/login>，先按 F12 切到 Network，勾选 **Preserve log**，并清空请求列表。
2. 如果控制台已经登录，先在 Console 执行 `localStorage.removeItem("access_token")` 并刷新；然后用 GitHub 或 Google 登录。
3. 登录回到控制台后，在 Network 里筛选 `callback`（或看 `iam.ms-sc-01.maoshanwangtechapi.com` 域名），打开
   `POST /iam/authn/v1/auth/nova/callback` 的 Response；复制 `refresh_token` 的值（或复制整个 JSON 响应）。
4. 回到 Magpie，选择 **Refresh token**，粘贴这个值。

之后插件会用 refresh token 自动续期。如果回调响应里没有 `refresh_token`，这个方式不可用，
只能用 API key（模型可用，额度不可见）。
国内站仍使用
`sensenova-token-plan`。参见[国际站 API 文档](https://platform.sensenova.ai/docs)。

## 登录

三条路，产出的都是同一个 `sensenova-token-plan` 账号。

| 方式 | 做什么 | 需要 |
|---|---|---|
| **浏览器登录（会创建 API Key），首选** | 起一个一次性 Chromium 窗口，在窗口里登录控制台（密码、短信码或扫码均可）。插件在 OAuth 回调落地时截住 `code`，随后复用或创建本账号的 Token Plan API Key | 有 Edge、Chrome、Chromium 或 Brave 的桌面环境（标准安装位置；装了两个及以上时先问用哪个） |
| **账号密码** | 控制台自己的 OIDC 授权码流，密码在本机封成 JWE 后才离开；登录后密码用 `seal` 加密保存（Windows 优先 DPAPI，其他平台为 AES-256-GCM），仅用于 refresh token 失效时自动重登。可粘贴一个已有的 API Key；不填时复用或创建名为 `magpie` 的 Key | 无（无头可用） |
| **仅 API Key** | 只用粘贴的 key 服务模型；额度不可见 | 一个 API Key |

登录时创建的 Key（浏览器或账号密码）名为 `magpie`：同一账号再次登录会复用最新的
可用 Key，没有时才创建一个。provider 设置里有两个开关：

- **Create an API key on sign-in**（默认开）：浏览器或账号密码登录后，若账号里
  没有可复用的 `magpie` Key，就创建一个。
- **Prune old magpie API keys**（默认关）：只保留**本账号**最新的两个 `magpie`
  Key，删除更旧的。其他名字的 Key、以及创建时间读不出的 Key 永不删除。

账号密码登录必须拿到控制台的 `refresh_token`；服务端不返回时登录会直接失败，
不会留下一个 access token 过期后读不到额度的账号。

密码登录会把 `username` 和加密后的 `password` 一并保存在该账号的 auth 记录里：
Windows 优先用 DPAPI（`dpapi:…`），其他平台或 DPAPI 不可用时用 AES-256-GCM
（`aesgcm:v1:…`），不会以明文写入 `plugin-auth.json`。密码不会写入日志或错误信息，
只用于 refresh token 失效时的自动重登。没有可解的加密密码时，`invalid_grant` 会
清除已保存密码和失效的 token 对，并提示重新登录。0.3.20 及更早版本留下的明文密码
会在首次读取认证记录时迁移为密文并写回；若加密或写回失败，插件告警并移除该密码，
不会继续以明文使用或保存。

设置 `SENSENOVA_BROWSER_CDP` 后，浏览器登录改为连接这个专用 Chromium
（`http(s)://` 或 `ws(s)://`，不能带用户名密码），不再启动本机浏览器。
每个账号的登录标签页在独立的 `BrowserContext` 里，默认上下文既不读也不写。
登录时把该上下文里平台域名下的会话 cookie 密封保存为 `browserSession`，
`metadata` 只记 `browserContextId`。外部 Chromium 重启、上下文丢失后，
下一次续期用这份会话材料静默重新授权——只有恢复出的身份与本账号一致、
并且平台用它读过一次额度，才保存新的 `browserContextId`。任何一步失败都销毁
新上下文，回到原来的刷新令牌流程。

## 续期

SenseNova 的 refresh token 是一次性的（Hydra 会轮换），刷新后的新凭证必须可靠
持久化，否则重启或上游拒绝时会掉线。插件做了这些保护：

- **保存重试**：写回新凭证失败时最多重试 3 次，仍失败则记 error 日志，而不是
  假定旧 token 还能用。
- **失败凭证补写**：保存失败的新凭证暂存在内存（按被消耗的 refresh token 索引），
  下次使用同一账号时再补写；期间 `auth.refresh` 被要求续期同一旧凭证时直接交出
  这份新凭证，避免二次消耗。
- **续期互斥锁**：额度读取遇到 401/403 要在插件内续期时，持有 magpie 的账号续期
  锁（`client.auth.lock`），避免多个 magpie 进程同时花掉同一个一次性 refresh
  token——Hydra 判定重放后会吊销整个登录态。没有锁的宿主（OpenCode 或旧版
  magpie）按原行为续期。
- **重放检测**：续期返回 `invalid_grant` 时，先等待并重读存储；若其它进程已保存
  更新的凭证就直接使用它，而不是误报掉线。
- **密码自动重登**：仅当 `tokenHost === "password"`、refresh grant 返回
  `invalid_grant` 且账号保存了可解的加密密码时，自动用账号密码重新登录一次，换取新的
  access/refresh；已有 API Key 保留，没有时按 `ensureKey` 复用或创建 `magpie`
  Key。宿主 `auth.refresh` 与 usage 401/403 的 `recover` 共用同一逻辑，在续期锁内
  单飞并重读存储，已有更新凭证时不重复登录；网络错误、5xx、非 `invalid_grant`
  不触发。重登失败（账号锁定/限流、密码错误、缺少 `refresh_token`、验证码/2FA/
  风控等）或没有可用加密密码时，立即停止、清除已保存密码和失效的 access/refresh，
  返回“重新登录”提示，账号进入 expired/lapsed，不循环重试。

## 额度

国内站与 `sensenova-ai` 的控制台登录（本地浏览器或远程粘贴控制台令牌）都读
`GET /lite/console/v1/tokenplan/pool-usage`，把每个积分池的
`window_5h` / `window_7d` 显示成额度窗口，把 `grant_balance` 显示成卡片的
**余额**——数字（magpie 自己的千分位格式）加「积分」，到期时间紧凑地跟在
旁边（`· 11-04 到期`，跨年带年份）。到期是**积分的到期**，不是套餐的，所以
不放进卡片头部的套餐到期位（`until`）。多个积分池的赠款相加，到期取最早的
一个。

窗口的 `used` 是已用份额；控制台没给 `used` 时用 `limit - remaining` 兜底；
两者都没有的窗口跳过，而不是显示成 0%（那会读成「一点没用」）。超支不截断。

通用池的窗口带 `notModels`（专属池的模型），Flash-Lite 池的窗口带 `models`：
商汤先从 Flash-Lite 自己的池扣费，所以通用池用满时不应连带卡住仍有余额的
Flash-Lite。

## 网关速度与用量

Magpie 的网关、路由和用量页按厂商的 `usage` 计算输出速度。SenseNova 的流式
Chat Completions 只在请求带 `stream_options: {"include_usage": true}` 时才在
流的末尾返回 token 数；Magpie 把 Chat 请求原样转给插件时不会替客户端补这个
字段。插件对经过自己的流式 Chat 请求补上它（客户端已明确写出的
`include_usage` 不会被改写），所以网关能显示 tok/s 和 token 数。非流式请求和
Responses / Messages 请求不动；后者本来就带 usage。

## 模型

模型列表是**账号目录 ∩ 计划覆盖**：计划不覆盖的模型（平台会回 403）不会列出。
DeepSeek 系列的输出上限用实测值（393,216 / 384,000，2026-10-29 在真实账号上
测到），而不是目录里偏保守的 `max_output_length`。输入/输出能力以官网文档为准：
即使 `/v1/models` 只写 `text`，`deepseek-flash` 仍声明图片与视频输入（视频仅
Chat），`kimi-k3` 仍声明图片输入；接口行只补充上下文与输出上限。没有 API Key 的账号不列
模型；被平台拒绝的 key 也不列。官方文档逐个写明档位的模型给文档里的档位
（`kimi-k3` low/medium/high/max，`glm-5.3` low/high/max，`deepseek-flash`
none/low/high/max，`deepseek-v4-flash` none/minimal/low/medium/high/xhigh/max，
`sensenova-6.8-flash-lite` none/low/medium/high/max）；
其余会推理的模型给出 `none` / `low` / `high` 三档——这是一套**刻意收窄的通用值**：
多给一档会在任务中途冒出 400，少给一档只是少一个选项。

models.dev 尚未收录的模型由 `MODEL_OVERRIDES` 提供本地规格，数据取自
SenseNova 官方文档的逐模型章节：
[6.8 Flash](https://platform.sensenova.cn/docs#model-sensenova-68-flash)、
[6.9 Flash（国内站）](https://platform.sensenova.cn/docs#model-sensenova-69-flash) /
[6.9 Flash（国际站，口径一致）](https://platform.sensenova.ai/docs#model-sensenova-69-flash)、
[GLM-5.3](https://platform.sensenova.cn/docs#model-glm-5-3) 和
[U1.6 Lite](https://platform.sensenova.cn/docs#model-u1-6-lite)。目前覆盖
`sensenova-6.8-flash`（1M 上下文、131,072 输出，思考不可关闭，档位
`minimal/low/medium/high/xhigh/max`）、`sensenova-6.9-flash`（1M 上下文、
393,216 输出，只上报原生档位 `none/low/high/max`；`minimal→low`、
`medium/xhigh→high` 为服务端映射，`none` 关闭思考，默认 `high`）和
`glm-5.3`（1M 上下文、128K 输出）。`sensenova-6.8-flash-lite` 是另一个型号
（256K 上下文、65,536 输出），规格由实时目录提供，思考档位按官方文档
`none/low/medium/high/max`，models.dev 漏掉 `max` 时仍以文档表为准。
`sensenova-u1.6-lite` 是图像生成/编辑模型，官方只发布分辨率，没有
token 上下文，因此本地规格记为 0（不适用），避免被通用默认值显示成 1M。
6.8 Flash 章节可对照
[2026-11-10 官方文档快照](https://web.archive.org/web/20261110142538/https://platform.sensenova.cn/docs#model-sensenova-68-flash)
核对。当前两站官方文档已改列 `sensenova-6.9-flash`，未再列出
`sensenova-6.8-flash`，也未声明 6.8 Flash 会路由到 6.9 Flash（官方未声明）；
插件不做自动映射，只在实时 `/v1/models` 仍返回该 ID 时按快照规格列出。
override 只作用于这些 models.dev 缺失的 id，models.dev 已有数据的模型行为不变。

Magpie 宿主下列表还包括计划覆盖的绘图模型（如 `sensenova-u1.5-lite`），按目录
声明输出 `image`（`capabilities.output: { text: false, image: true }`，不提供
工具），供 Drawers 识别；OpenCode 下不列图像模型。

两个站点的 `sensenova-decision` 都只在 Magpie 下列出，作为**决策模型**而不是聊天
模型：它走 System One（国内站 `POST https://token.sensenova.cn/sensenova-decision/v1/systemone`，
国际站 `POST https://token.sensenova.ai/sensenova-decision/v1/systemone`），
输入文本与图像，输出结构化 `json`，不提供工具，也不进入聊天或默认模型选择，
避免 Chat Completions 返回 400。插件把 provider 标记为 `decide: true`、该模型
标记为 `decides`，magpie 才会把它当路由分类器/决策模型。决策端点不是写死的常量：
插件用 `lib/systemone.mjs` 的 `decisionEndpoint()` 按 provider 的聊天基址推导，
所以国际站的请求留在 `token.sensenova.ai`，国内站仍走 `token.sensenova.cn`。
`/v1/models` 行里的 `video` 不上报，因为官方文档明确 API 暂不支持视频。
OpenCode 下不列决策模型。

官方文档列出三种兼容格式：Chat Completions、Anthropic Messages、OpenAI Responses。
所有对话模型都声明 Chat 与 Messages；Responses 只声明官方表里列出的模型：
国际站 `sensenova-6.9-flash` / `sensenova-6.8-flash-lite`，国内站
`sensenova-6.9-flash` / `sensenova-6.8-flash-lite` / `deepseek-flash` /
`kimi-k3`。这些模型会按客户端请求的格式原样转发；其余模型的 Responses 请求由
Magpie 翻译成 Chat。`protocol` 选项只决定首选 API，默认 `chat`。
Responses 不接收视频输入；推理档位仍按模型声明（`none` / `low` / `high` 等），
但平台目前只认 `none` 的效果，其余档位会被静默按默认档处理。

## 上下文守卫与推理别名

`context_guard`（默认开）不改请求体，也不在发送前拦截：请求总是先发给
SenseNova，HTTP 200 和所有非 400 响应原样透传。只有收到 SenseNova 的通用 400
（`inference request is invalid`）且对提示词的估算达到模型声明窗口时，才把错误
改写为 `400 context_length_exceeded` 并保留厂商原文。默认使用刻意偏低的低估
估算；打开 `context_guard_generous_estimate` 改用高估（偏向召回率，可能多改写
一些通用 400，但不会阻断厂商已服务的请求）。守卫只覆盖 `sensenova-*` 模型：
DeepSeek 的 400 本身已足够具体。

SenseNova 的 `400 safety check failed`（`failed_precondition_error`）会原样重发
最多 2 次，退避 1s、2s。**该重试基于「内容相关拒绝仍可能瞬时」的假设**，并未
被证实；它只匹配该错误（HTTP 400 + `failed_precondition_error` + 消息含
`safety check failed`），其他 4xx/5xx 行为不变；最终仍失败时原样返回厂商响应，
保留 request id 供排查。

`repair_reasoning_alias`（默认开）修复 magpie#7668：在 SenseNova 6.8 Flash 的
chat-completions 路径上，发送前从同时带 `reasoning` 和 `reasoning_content` 的
assistant 消息里删掉 `reasoning`，保留 `reasoning_content`（与 magpie core 一致）。
单独的 `reasoning`、user/tool 消息、其他模型和其他路径原样通过。它独立于
`context_guard`，关掉守卫不影响此项。

## OpenCode 2.x

2.x 的桥没有 magpie 的 `auth.usage`、`auth.refresh` 和 provider options 的位置：
在 OpenCode 2.x 下没有额度卡片、也不会自动续期（对话仍走 API Key）。密码输入
在那里显示为普通文本框。

## 凭证

Windows 上优先用 DPAPI 密封后再保存（`dpapi:…`），只有当前 Windows 用户能读。
DPAPI 不可用时（漫游配置、损坏的 profile、没有用户凭据的会话）改用本机
AES-256-GCM，不再回退明文。其他平台一律使用 AES-256-GCM（`aesgcm:v1:…`）。

AES-256-GCM 的 256 位密钥随机生成，与 `plugin-auth.json` 分开保存：

- 默认路径：Linux 为 `$XDG_STATE_HOME/magpie-sensenova/secret.key`（未设置
  `XDG_STATE_HOME` 时是 `~/.local/state/magpie-sensenova/secret.key`）；macOS 为
  `~/Library/Application Support/magpie-sensenova/secret.key`；Windows 回退路径为
  `%LOCALAPPDATA%\magpie-sensenova\secret.key`。目录权限 `0700`，密钥文件 `0600`。
- 可用 `SENSENOVA_SECRET_KEY` 注入 base64 编码的 32 字节密钥，或用
  `SENSENOVA_SECRET_KEY_FILE` 指向仅属主可读的密钥文件（`0600` 或更严格；权限过宽
  会拒绝加载）。环境变量优先于文件。密钥不会写入 `plugin-auth.json`、日志或错误信息。

密钥在第一次需要 AES-GCM 加密时生成，之后一直复用；本版本不自动轮换。删除、替换或
丢失密钥会让已有 `aesgcm:v1:` 密文（包括保存的密码）无法解开，需要重新登录后写入；
请把密钥和 `plugin-auth.json` 放在同等严格的权限与备份策略下，不要只恢复其中一个。
如果多个 magpie 实例共享同一份 `plugin-auth.json`（例如 RWX NFS），必须通过
`SENSENOVA_SECRET_KEY` 或 `SENSENOVA_SECRET_KEY_FILE` 给它们注入**同一个**密钥；
否则每个实例会在自己的状态目录生成不同密钥，无法解开彼此写入的密文。

安全边界：自加密只保护**未同时拿到密钥的静态副本**，例如单独泄漏的
`plugin-auth.json`、备份或被误配的 NFS 卷。同一操作系统用户（以及 root、同权限容器
进程）可以同时读取密文和密钥，也能从进程内存取得解密后的密码；本方案不防御这类攻击。
通过环境变量注入同样受这一权限边界约束（同用户通常能读进程环境）。部署侧可以用受限
Secret 文件或环境变量注入密钥并收紧权限，但本单不默认依赖外部 Secret。

0.3.20 及更早版本的明文密码会在认证记录首次加载或使用时迁移为密文并立即写回。
迁移失败会告警并移除记录中的密码，之后的 `invalid_grant` 只提示重新登录，插件不会
再写回明文。宿主在升级前已经生成的明文备份不在插件可控范围内，升级后应清理并按需
轮换密码。旧 token/API Key 若没有 `dpapi:` 或 `aesgcm:v1:` 前缀仍按历史明文读取，
直到其正常续期或重写时才改为加密。外部登录的会话 cookie 同样密封在
`browserSession` 里；`metadata` 只有 `browserContextId`，不含凭据。

## 开发

    bun test

`testdata/` 里有一次真实的 `/v1/models` 回复和一次真实的 `pool-usage` 回复
（只替换了账号自己的 pool id），解析器由平台的原始字节驱动。

## English

For **SenseNova AI** (`sensenova-ai`) on a remote server, there are only two
sign-in methods:

- **Refresh token**: capture `refresh_token` once from the
  console login callback:
  1. Open <https://platform.sensenova.ai/login> with DevTools → Network and
     **Preserve log** on, and clear the request list.
  2. If the console is signed in, run
     `localStorage.removeItem("access_token")` and reload; then sign in with
     GitHub or Google.
  3. Back on the console, filter for `callback` (or the
     `iam.ms-sc-01.maoshanwangtechapi.com` domain) and open the
     `POST /iam/authn/v1/auth/nova/callback` response; copy `refresh_token` (or
     the whole JSON response).
  4. In Magpie choose **Refresh token** and paste it.

  The plugin exchanges it for an access token, reads the console account's
  email and username for the account display, reuses or creates an API key
  named `magpie`, and renews the access token automatically.
- **API key**: paste an `sk-` key from the
  [international console](https://platform.sensenova.ai/console/keys); models
  work, credits are not visible.

The provider uses `https://token.sensenova.ai/v1` for live chat models and
OpenAI-compatible inference; under Magpie it also lists the international
site's `sensenova-decision` decision model (System One). Only the
refresh-token sign-in keeps a console
session; pasted API keys have no console session, so view their balance in the
[official console overview](https://platform.sensenova.ai/console).

Unofficial. Three sign-in methods produce the same `sensenova-token-plan` account:
browser sign-in (one-off Chromium, CDP capture of the OAuth redirect, then reuse or
create a Token Plan API key), the console password walk (headless fallback; the
password is sealed to a JWE before it leaves the machine, and it likewise reuses or
creates a key), and API key only (models, no credit pools). The password walk also
seals the password into the sign-in record with DPAPI on Windows and AES-256-GCM
elsewhere for automatic re-sign-in when the refresh token is rejected; it is never
written in plaintext and never logged.

`SENSENOVA_BROWSER_CDP` switches browser sign-in to that dedicated Chromium
(`http(s)://` or `ws(s)://`, no credentials in the URL) and never launches a
local browser. Each account's login tab lives in its own `BrowserContext`; the
default context is neither read nor written. The platform-host cookies of that
context are sealed in `browserSession` (`metadata` holds only
`browserContextId`). When the external Chromium restarts and the context is gone,
the next renewal silently re-authorizes from that saved session: a new
`browserContextId` is saved only after the recovered identity matches this
account and the platform serves a request with the recovered token. Any failure
disposes the new context and falls back to the refresh token.

Rotation protection: a renewed credential is saved with up to three retries and
an error log; a save that still fails is kept in memory and re-saved at the
account's next use; an in-band renewal from a 401/403 usage read holds magpie's
per-account renewal lock (`client.auth.lock`) so two hosts never spend the same
one-time refresh token; and an `invalid_grant` waits briefly and re-reads the
store, using a newer credential another process saved instead of reporting a
sign-out.

Password re-sign-in: only when `tokenHost === "password"`, the refresh grant
answers `invalid_grant`, and the account has a decryptable encrypted password, the
plugin signs in once with that account and password to obtain a fresh access/refresh
pair. An existing API key is kept; otherwise `ensureKey` reuses or creates the
`magpie` key. Both the host's `auth.refresh` and the usage 401/403 `recover` path
share this logic, single-flighted under the renewal lock and re-reading the store,
so an already renewed credential is used instead of signing in again. Network
errors, 5xx, and non-`invalid_grant` responses never trigger it. Any failure
(locked or rate-limited account, wrong password, missing `refresh_token`,
captcha/2FA/risk control), or no usable encrypted password, stops immediately,
removes the saved password and the rejected access/refresh pair, returns a
sign-in-again error, and marks the account expired/lapsed with no retry loop.

Keys created at sign-in are named `magpie`. A saved sign-in reuses that account's
newest working `magpie` key, and only creates one when none answers. Two provider
options: create a key on sign-in (default on), prune old magpie keys (default off,
keeps this account's newest two).

## Gateway speed and usage

Magpie times output speed on its Gateway, Routing and Usage pages from the
vendor's `usage`. SenseNova's streamed Chat Completions returns token counts
only when the request asks for them with
`stream_options: {"include_usage": true}`, and Magpie relays a Chat body to a
plugin unchanged. The plugin adds that ask to its own streamed Chat requests
(an explicit `include_usage` is never overridden), so the gateway can show
tok/s and token counts. Non-streamed requests and Responses / Messages are
left alone; those carry usage themselves.

The credit-pool windows carry `notModels` for the dedicated pool's models so a full
general pool does not gate Flash-Lite. The model listing is the catalogue
intersected with the plan's coverage. Capabilities follow the official docs rather
than the live rows: `deepseek-flash` keeps image and video input (video on Chat) and
`kimi-k3` keeps image input even though `/v1/models` lists both as text-only; the
live row only supplies context and output limits. Windows credentials are
DPAPI-sealed when available; other platforms, and Windows sessions where DPAPI
refuses, use AES-256-GCM. Nothing falls back to plaintext. The random 256-bit AES
key is kept out of `plugin-auth.json` in a `0600` file
(`$XDG_STATE_HOME/magpie-sensenova/secret.key` on Linux,
`~/Library/Application Support/magpie-sensenova/secret.key` on macOS, or
`%LOCALAPPDATA%\magpie-sensenova\secret.key` as the Windows fallback), or is
injected with `SENSENOVA_SECRET_KEY` / `SENSENOVA_SECRET_KEY_FILE`.
The key lives for the life of the installation and is not rotated automatically;
losing or replacing it makes existing `aesgcm:v1:` ciphertext, including the saved
password, undecryptable and requires signing in again.
If several magpie instances share one `plugin-auth.json` (for example over RWX
NFS), inject the **same** key into all of them with `SENSENOVA_SECRET_KEY` or
`SENSENOVA_SECRET_KEY_FILE`; otherwise each instance creates a different key in
its own state directory and cannot decrypt what another one wrote.

This protects static copies that do not carry the key, such as a leaked auth file,
its backup, or a mis-scoped NFS volume. A process running as the same OS user (or
root, or a container with equivalent access) can read both the key and the
ciphertext, and can recover the password from process memory; that is outside this
scheme's threat model. Environment injection has the same boundary (the same user
can often read the process environment). Plaintext passwords left by 0.3.20 or
earlier are migrated on first load/use; if encryption or its write-back fails, the
password is removed with a warning and `invalid_grant` only asks for a new sign-in.
Backups the host made before the upgrade are outside the plugin's control and
should be removed after upgrading. Legacy token/API-key values without a
`dpapi:` or `aesgcm:v1:` prefix remain readable until their normal renewal or
rewrite saves them encrypted.

Models models.dev does not publish yet get local specs from `MODEL_OVERRIDES`,
sourced from the per-model SenseNova doc sections:
[6.8 Flash](https://platform.sensenova.cn/docs#model-sensenova-68-flash),
[6.9 Flash (.cn)](https://platform.sensenova.cn/docs#model-sensenova-69-flash) /
[6.9 Flash (.ai, same wording)](https://platform.sensenova.ai/docs#model-sensenova-69-flash),
[GLM-5.3](https://platform.sensenova.cn/docs#model-glm-5-3) and
[U1.6 Lite](https://platform.sensenova.cn/docs#model-u1-6-lite). It covers
`sensenova-6.8-flash` (1M context, 131,072 output, thinking always on, tiers
`minimal/low/medium/high/xhigh/max`), `sensenova-6.9-flash` (1M context,
393,216 output, native tiers only as `none/low/high/max`; `minimal→low` and
`medium/xhigh→high` are server-side mappings, `none` disables thinking, default
`high`) and `glm-5.3` (1M context, 128K output). `sensenova-6.8-flash-lite` is
a separate model (256K context, 65,536 output); its limits come from the live
catalogue and its effort tiers follow the docs
`none/low/medium/high/max`, restoring `max` when models.dev omits it.
`sensenova-u1.6-lite` is an image model and the docs publish no token context, so its local context is 0
rather than the generic 1M default. The 6.8 Flash section can be checked
against the
[2026-11-10 docs snapshot](https://web.archive.org/web/20261110142538/https://platform.sensenova.cn/docs#model-sensenova-68-flash).
The current docs on both sites now list `sensenova-6.9-flash` instead, no
longer list `sensenova-6.8-flash`, and do not state that 6.8 Flash routes to
6.9 Flash (officially undeclared); the plugin does not alias it and only lists
6.8 Flash when the live `/v1/models` still returns that ID. The override only
covers ids models.dev lacks; models models.dev already lists keep their live
limits.

`sensenova-decision` is listed only under Magpie for both sites, as a **decision
model**, not a chat model: it answers through System One
(`POST https://token.sensenova.cn/sensenova-decision/v1/systemone` on the
mainland site, `POST https://token.sensenova.ai/sensenova-decision/v1/systemone`
on the international one) with text and image input and structured `json`
output, offers no tools, and is never part of the chat/default model selection
(Chat Completions answers 400 to it). The plugin sets `decide: true` on the
provider and `decides` on the model so magpie treats it as a routing
classifier/decision model. The endpoint is not a constant: `decisionEndpoint()`
in `lib/systemone.mjs` derives it from the provider's chat base, so the
international request stays on `token.sensenova.ai` and the mainland one keeps
`token.sensenova.cn`. The live row's `video` input is not advertised because the
docs say the API does not support video yet. OpenCode does not list decision
models.

`context_guard` (default on) never touches the request body or blocks a request
before sending: HTTP 200 and every non-400 response pass through untouched. Only
an upstream generic 400 (`inference request is invalid`) whose estimated prompt
reaches the model's declared window is re-labelled `400 context_length_exceeded`,
keeping the vendor's message. The default is the deliberately low estimate;
`context_guard_generous_estimate` opts into the generous one. The guard covers
`sensenova-*` models only.

SenseNova's `400 safety check failed` (`failed_precondition_error`) is resent at
most twice, with 1s and 2s backoff. **This rests on the unverified assumption
that a content-related rejection may still be transient.** Only that exact error
(HTTP 400, `failed_precondition_error`, message containing `safety check failed`)
is matched; other 4xx/5xx behaviour is unchanged, and a final failure returns
the vendor's response untouched so its request id is kept.

`repair_reasoning_alias` (default on, independent of `context_guard`) fixes
magpie#7668: on the chat-completions path of SenseNova 6.8 Flash, an assistant
message carrying both `reasoning` and `reasoning_content` loses only `reasoning`
before sending; a lone `reasoning`, user/tool messages, other models and other
paths pass through untouched.

The official docs list three compatible formats: Chat Completions, Anthropic
Messages, and OpenAI Responses. Every chat model declares Chat and Messages;
Responses is declared only for the models its docs list: `sensenova-6.9-flash` /
`sensenova-6.8-flash-lite` on the international site, and `sensenova-6.9-flash` /
`sensenova-6.8-flash-lite` / `deepseek-flash` / `kimi-k3` on the mainland site.
Those models relay the client's format as sent; other models' Responses requests
are translated to Chat by Magpie. The `protocol` option only chooses the
preferred API (`chat` by default).
Responses takes no video input. Models keep their declared reasoning tiers
(`none`, `low`, `high`, and so on), read from models.dev's SenseNova catalogue;
the platform currently only honors `none` and silently uses the default for the
rest.

## 许可证

MIT
