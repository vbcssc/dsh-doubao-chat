# dsh-doubao-painter

把本机 **豆包桌面客户端**接进 DeepSeek Harness，给它两件事：

- **出图**：agent 一句话 `doubao_paint`，豆包在后台出图，**直接拿回无水印高清原图**
- **对话**：agent 一句话 `doubao_chat`，把问题转给豆包，拿回它的文字回答
- **传文件**：`doubao_chat` 可以带附件（PDF/Word/Excel/PPT/代码/图片/音视频），让豆包读文件后回答
- **指定会话**：`doubao_chat` 传 `session`（名字或 id）就固定在那个会话里，传新名字会自动建会话并改好豆包里的标题
- **列会话**：`doubao_sessions` 列出侧边栏里所有会话的 id 和标题，想接着旧的问又不知道 id 时用
- **工作任务模式（默认关）**：`allowWorkMode: true` 后可切到「本地电脑／云电脑」，用 18 个外部模型（DeepSeek/GLM/Qwen/Kimi/MiniMax/Step/MiMo），倍率低到 0.01x。**那两档是 agent 模式**：会把附件下载到本地、写脚本执行，读几个 40KB 源码要几十分钟；「对话」模式直接喂附件，几十秒就完。读代码建议保持关闭
- **选模型**：`doubao_model` 列出可选模型或切换。「工作任务」模式下能选外部模型——DeepSeek V4.1 / V4 Pro、GLM 5.4、Qwen 4 Max、Kimi K3.1、MiniMax M4、Step 5、MiMo V2.6，倍率从 0.01x 起；「对话」模式只有快速／专家。设定会被记住，`doubao_chat` 传 `model` 可单次覆盖

- 不逆向豆包私有接口
- 不需要火山方舟 API Key、不按张付费
- 不需要「去水印」——从源头拿的就是干净原图

---

## 先说水印这件事（这是本插件最值钱的部分）

同一张图在豆包 CDN 上有两个版本，实测（豆包 2.32.5 / 2026-10）：

| URL 里的模板 | 尺寸 | 水印 |
|---|---|---|
| `…-cthumb_lwm3:…png` | 384×216 | 右下角烧了「豆包 AI生成」 |
| `…-cgen_wm0_hflow:…png` | 2848×1600（图生图 2048×1152） | **无** |

聊天流里默认只挂 `cthumb`（缩略图）——这就是「豆包出的图带水印」的来源。
**点开图片**后豆包才会把 `cgen` 原图 URL 挂进 DOM。本插件做的就是：
等图 → 点开 → 抓 `cgen` → 下载。

所以「便宜的办法」不是找去水印工具（LaMa/IOPaint 要算力、裁切会毁构图、糊了还得修），
而是**在正确的层拿到本身就没有水印的那张图**：成本 0，画质还是 2K+ 原图。

> ⚠️ 合规提醒：如果生成的图要对外发布，按《人工智能生成合成内容标识办法》
> 等规定，AI 生成内容仍应做显著标识。本插件解决的是「素材被平台 logo 污染」，
> 不是让你绕过标识义务——请按自己所在地区/平台的规则来。

---

## 原理

豆包桌面端是 Electron（Chromium 147）。用调试端口启动它：

```powershell
"D:\Doubao\app\Doubao.exe" --remote-debugging-port=9225
```

它就在 `127.0.0.1:9225` 暴露 Chrome DevTools Protocol。插件通过 CDP：

1. 开一个新对话（不污染你正在聊的会话）
2. 往 ProseMirror 输入框里 `Input.insertText` 提示词、回车发送
3. 轮询 DOM 等 `rc_gen_image` 出现
4. 点开图片拿到 `cgen` 原图 URL
5. 下载到会话工作区的 `doubao-images/`

图生图（P 图）走文件输入：把参考图塞进豆包隐藏的 `input[type=file]`，等上传完再发指令。

---

## 安装

前提：

- 豆包桌面版已安装、**已登录**，且你机器上 `D:\Doubao\app\Doubao.exe` 存在（不是 launcher 那个 `D:\Doubao\Doubao.exe`）
- DSH 运行时自带 Node ≥ 22（插件跑子进程用）

```powershell
# 1. 把插件链进 desktop profile
#    这一步会把依赖写进 package.json，并自动把 "dsh-doubao-painter" 加进 dsh.profile.bundles
dsh plugin --profile desktop add "link:D:\dsh-plugins\dsh-doubao-painter"

# 2. 如果 bundles 里没自动出现，手动在 ~/.dsh/profiles/desktop/package.json 的
#    dsh.profile.bundles 数组里加一行 "dsh-doubao-painter"

# 3. 重启 DeepSeek Harness（profile 的配置树只在启动时组装）
```

重启后问 agent「豆包在线吗」，它会调用 `doubao_status` 自检。

> 第一次调用 `doubao_paint` 时，如果豆包没在调试端口上跑，插件会自己用
> `--remote-debugging-port=9225` 拉起来。
> **如果豆包已经在普通模式下运行着**，需要先完全退出它（托盘 → 退出），
> 否则新实例不会抢端口。

### 让豆包常驻调试端口（推荐）

每次都要退出豆包太烦。把快捷方式改成带参数启动，以后点图标就是带端口的实例，
插件随时能连，不用再关窗口：

```powershell
# 桌面 + 开始菜单两个快捷方式都改（先备份成 .bat-20261031 之类的名字）
$s = (New-Object -ComObject WScript.Shell).CreateShortcut("$env:USERPROFILE\Desktop\豆包.lnk")
$s.TargetPath = "D:\Doubao\app\Doubao.exe"
$s.Arguments  = "--remote-debugging-port=9225"
$s.Save()
```

注意 Target 要写成 `D:\Doubao\app\Doubao.exe`（主程序），不是 launcher 的 `D:\Doubao\Doubao.exe`。

---

## 使用

### agent 里（推荐）

```
用户：帮我画一张「戴墨镜的橘猫在赛博朋克街头」的图
agent → doubao_paint({ prompt: "..." })
     ← { files: ["<工作区>/doubao-images/doubao-....png"], seconds: 21.2 }
```

P 图/改图：

```
agent → doubao_paint({
  prompt: "把参考图改成水彩风，保留构图",
  ref_images: ["C:\\path\\to\\ref.png"]
})
```

批量出图（推荐：一次 2~6 张，同一个对话排队跑，最后归档一次）：

```
agent → doubao_paint({
  prompts: [
    "橘猫趴窗台，水彩，方形",
    "柴犬雪地奔跑，油画，横版",
    "复古飞机穿云，扁平插画，横版"
  ]
})
```

批量模式比逐张开新对话省掉「切对话 + 归档」的开销，实测同对话连投不同主题**不串上下文**
（水彩猫 → 油画柴犬，各自独立）。建议同批主题相近，或者就是同一角色的系列图（一致性反而更好）。

> ⚠️ 豆包免费额度按天算（客户端显示「今日图片生成免费额度」）。额度用完时批量会提前收工，
> 返回里每条带 `额度用完` 标记，不会白等。

### 命令行（排障 / 手动）

```powershell
# 文生图
node tools\paint.mjs "一只披着斗篷的柯基宇航员站在月球上，电影级光影"

# 图生图
node tools\paint.mjs "改成蒸汽朋克机械狗" --ref "C:\path\ref.png" --out ".\out" --json

# 机器可读（插件内部就是走这个）
echo '{"prompt":"..."}' | node tools\paint.mjs --stdin-json --json
```

---

## 对话（`doubao_chat`）

把问题转给豆包，拿回它的文字回答。用途：要一个和当前模型不同的第二意见、
豆包擅长的中文写作与润色、联网搜索类的时效性问题，或者单纯复用豆包账号的额度。

```
agent → doubao_chat({ prompt: "用一句话解释什么是潮汐锁定" })
     ← { text: "潮汐锁定是指天体在引力相互作用下……", seconds: 7.8 }

# 在具名会话里问：名字第一次用时新建，之后延续上下文
agent → doubao_chat({ prompt: "先看违约责任", session: "合同审查" })
```

命令行：

```powershell
node tools\chat.mjs "用一句话解释什么是潮汐锁定"
node tools\chat.mjs "继续展开第三点" --json          # 复用固定会话，带上文
node tools\chat.mjs "它为什么叫这个名字" --new-chat  # 新开对话，不带上文
```

### 传文件给豆包

给 `files` 一组本地绝对路径，豆包会先读文件再回答——总结报告、提取表格要点、
对比两份合同、让人读代码文件都行。**可以一次传多个**。

```
agent → doubao_chat({
  prompt: "对比这两份合同，指出金额、交付日期和违约责任的差异",
  files: ["C:\\contracts\\A.txt", "C:\\contracts\\B.txt"]
})
     ← { text: "合同 A 与合同 B 差异对比……", attached: 2, seconds: 14.1 }
```

```powershell
node tools\chat.mjs "这份简报的营收和毛利率是多少" --file "C:\path\季度简报.pdf" --json
```

支持的类型（取自聊天页 `input[type=file]` 的 `accept`）：

| 类别 | 扩展名 |
|---|---|
| 文档 | `.pdf` `.docx` `.doc` `.md` `.txt` `.epub` `.mobi` |
| 表格 | `.xlsx` `.xls` `.csv` |
| 演示 | `.pptx` `.ppt` |
| 图片 | `.png` `.jpg` `.jpeg` `.webp` |
| 音视频 | `.mp3` `.wav` `.m4a` `.wma` `.aac` `.ogg` `.amr` `.flac` `.aiff` `.ac3` |
| 代码 | `.py` `.java` `.js` `.ts` `.c` `.cpp`（走「上传」弹层里的另一个 input） |

实现要点：聊天页有**两个**隐藏的 `input[type=file]`——输入区那个收文档/图片/音视频，
「上传」弹层那个额外收代码文件。所以 `attachFiles()` 按文件扩展名与 `accept` 的重合度
挑最合适的那个，不盲取第一个。传完以 `[data-testid="attachment_file_item"]` 数量增加
作为「已到服务端」的判据（卡片上会显示「文件名 / 类型 · 大小」）。

### 会话（`session`）

`doubao_chat` 只有 `session` 一个会话入口：

| `session` | 行为 |
|---|---|
| 不给 / `null` | **新开一个会话**，不带任何上文 |
| 已用过的名字 | 回到那个会话，延续上下文 |
| 一个没用过的名字 | 新建会话，并把豆包里的标题改成这个名字 |
| 纯数字（conversation id） | 回到那个会话 |

```
agent → doubao_chat({ prompt: "用一句话解释潮汐锁定" })                    # 新会话
agent → doubao_chat({ prompt: "先看违约责任", session: "合同审查" })        # 新建并命名
agent → doubao_chat({ prompt: "那金额条款呢", session: "合同审查" })        # 同一会话
agent → doubao_chat({ prompt: "换个话题", session: "38459318052612866" })   # 按 id
```

名字与 id 的对应存在 `~/.dsh/doubao-sessions.json`：

```json
{ "sessions": { "合同审查": { "id": "38459318052612866", "at": "2026-12-08T23:50:00.000Z" } } }
```

**为什么命名要等第一条消息**：豆包的会话 id 要等第一条消息发出后才出现在 URL 里
（新建时是 `chrome://doubao-chat/chat`，没有 id）。所以传一个新名字时，插件先开空白会话，
发完第一条消息拿到 id 再绑定，并把豆包界面里的标题改成这个名字（点会话头部的
`editable_conversation_name` 打开重命名弹窗）。改标题失败不会让提问失败——消息已经
发出去了——但返回里 `renamed: false` 会明确标出来。

不传 `session` 时也会把生成的 `session_id` 回填到返回值里，之后可以拿它继续问。

**会话语义**（生图与对话不同，别搞混）：

| | `doubao_paint` | `doubao_chat` |
|---|---|---|
| 默认 | 复用固定会话（避免列表刷屏） | **新开会话** |
| 要连续追问 | 不适用 | 传同一个 `session` |
| 要指定会话 | 不支持 | `session: "名称或id"` |

生图的固定会话记录 `~/.dsh/doubao-session.json` 与对话无关，对话不会改写它。

### 列会话（`doubao_sessions`）

想接着某个旧会话问，但只记得标题、不知道 id：

```
agent → doubao_sessions()
     ← count: 21, sessions: [
         { id: "38415856216538370", title: "RK3566 VOP与VP关系", active: false },
         { id: "38459328637586946", title: "好的", active: true },
         ...
       ]

agent → doubao_chat({ prompt: "接着说", session: "38415856216538370" })
```

命令行：`node tools\sessions.mjs`（加 `--json` 给机器读）。

id 直接来自列表项的 `data-conversation-id`，不用逐个点进去。同时返回标题，
`sessions` 里带 `name` 的是映射表登记过的名字（`session: "名字"` 用过一次就有）。

**只覆盖豆包界面当前渲染出来的会话**：折叠的分组、需要滚动才加载的更早会话不在里面。
要列出全部，先在豆包侧边栏里展开分组。

### 输出格式：表格会自动转成 Markdown

豆包把表格渲染成富文本 `<table>`，外面包着一张带「表格」标题和复制/下载按钮的卡片。
直接取 `innerText` 会得到「表格」两个字加一串 Tab 分隔的行 —— 粘进 Word 就成了纯文本，
还原不出表格。

`readLastAnswer()` 现在先做一次 DOM 转换再取文本：

```
| 项目 | RK3562 | RK3566 |
| --- | --- | --- |
| CPU | 四核 Cortex-A53，最高 2.0 GHz | 四核 Cortex-A55，典型 1.8 GHz |
```

卡片标题和按钮一并被换掉，多余空行也会压掉。所以 `doubao_chat` 返回的 `text` 里，
表格是标准的 Markdown 表格，直接交给 Markdown → docx 的转换器就能变成真表格。

另外可以在配置里给 `formatHint` 一段格式约定，插件会在问题前面拼上去，工具 schema 不变、
调用方看不到。默认开启，设成空串关闭。

**默认提示词的核心是「把回答放进 Markdown 代码块」**。这是实测出来的最有效手段：豆包对
普通正文里的表格会渲染成富文本 `<table>` 加「表格」卡片，但放进代码块后它不改写内容，
表格保持 Markdown 原文，标题也会正经地用 `##`。插件随后把代码块（连同 `bash` /
`plaintext` 这类语言标签）整个换成纯内容，所以调用方拿到的是干净 Markdown，不是等宽代码。

提示词里还要**禁止在块内再写多行代码块**（命令改用行内反引号）。原因是豆包遇到嵌套围栏
会把外层提前闭合，后半段（常常正是表格）就落到块外、又变回「表格」卡片 —— 实测加上这条
之后 `htmlTableCount` 从 1 变成 0，整个回答都在同一个代码块里。

这段约定**对调用方是可见的**：`doubao_chat` 的工具描述会把 `formatHint` 原样带出来，
并说明「插件会自动附加，`prompt` 里不要再写格式要求」。不这样做的话，模型不知道有这层
提示，会在自己的 prompt 里另写一套（甚至要求 HTML），两套指令打架。描述随配置生成，
把 `formatHint` 设成空串时改为说明「当前没有配置格式约定」。

实测同一问题：

```
## RK3562 与 RK3566 对比
| 项目 | RK3562 | RK3566 |
|---|---|---|
| CPU | 四核 Cortex-A53，最高 2.0GHz | 四核 Cortex-A55，最高 2.0GHz |
```

**完成判据**（`lib/bridge.mjs` 的 `readLastAnswer` + `chat`）：
最后一条 assistant 至少有一段正文、所有正文段 `data-streaming` 都不是 `"true"`、
文本与提问前不同且连续 1.8 秒不变。三个坑写在代码注释里，也不再犯：
- 不能用「回答条数增加」——豆包会虚拟化卸载滚出视口的旧消息，条数会不增反减；
- 回车不等于发送（有时只往输入框插一个换行），所以优先点
  `[data-testid="chat_input_send_button"]`，回车只兜底，发完还要校验输入框已清空；
- 不能要求「最后一条消息是 assistant」——传附件时附件会作为独立的 user 消息排在
  回答之后（实测顺序：附件 → 问题 → 回答 → 附件），那样判据会永远不成立、白等到超时。

实测耗时：简单问答约 7~10 秒，带代码的详细回答约 22 秒，多轮追问约 10~20 秒，
带附件（单个 PDF/两个 txt）约 10~14 秒。
超时（默认 180s）时返回已拿到的部分并标 `truncated: true`，不丢掉已有内容。

> 豆包是**单界面串行**执行，同一时刻只能跑一个任务（插件用文件锁保证）。
> 会动你的豆包窗口，任务进行中别手动操作它。

---

## 附：视频取用（`tools/video.mjs`）

借用豆包 `video-extract` 技能的脚本，下载在线视频 + 自动转 mp3，**不消耗对话额度、不用开豆包 UI**：

```powershell
node tools\video.mjs info "https://www.bilibili.com/video/BV..."          # 元数据（标题/时长/播放/封面）
node tools\video.mjs download "https://www.bilibili.com/video/BV..." --out D:\videos
```

支持 B站 / YouTube / TikTok / 快手 / 微博 / X / Instagram 等 20 个平台，产物是 mp4 + mp3 一对。

转写（逐字稿）依赖飞书妙记，需要 `lark-cli` 授权，未授权会失败——但 mp3 已经在本地，接 whisper 就能补。

---

## 附：直接调用豆包的技能脚本（`tools/skill.mjs`）

豆包把它的技能放在

```
%LOCALAPPDATA%\Doubao\User Data\Default\.doubao\agent_mode\workspace\.skills\<技能名>\
```

每个技能 = `SKILL.md`（说明书）+ `scripts/`（Python 工具集）+ `references/`（平台文档）。
共 112 个技能，其中 47 个带脚本（`ppt` 265 个 py、`pdf` 18、`video-extract` 28…）。

**这些脚本可以在本地直接跑**，不走 UI、不消耗对话额度——用豆包自带的沙箱 Python：

```powershell
node tools\skill.mjs list                        # 112 个技能
node tools\skill.mjs read doubao-video-extract   # 看说明书
node tools\skill.mjs scripts pdf                 # 看有哪些脚本
node tools\skill.mjs run doubao-video-extract scripts/minutes/social_video_to_minutes.py -- "<url>" --media-mode video
```

实测能跑通的：视频下载（B站/YouTube/TikTok 等 20 个平台）、视频转音频、PDF/Word 分析工具。

**跑不通的**：生图、云端媒体处理、飞书妙记转写——这些脚本最终调云端接口，
需要豆包运行时注入的凭证（`DOUBAO_OFFICE_PLATFORM_APP_ID` 等），只能走豆包 UI。

小细节：跑脚本务必带 `PYTHONIOENCODING=utf-8`（`skill.mjs` 已经设好了），
否则 Windows 默认 GBK 会在输出中文时炸掉。

---

## 配置（`cordis.patch.yml`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉插件 |
| `cdpPort` | `9225` | CDP 端口；和别的调试程序冲突时改 |
| `appExe` | `D:\Doubao\app\Doubao.exe` | 豆包主程序（**不是** launcher） |
| `timeoutMs` | `180000` | 单张图等待上限 |
| `newChatPerTask` | `true` | 每单开新对话；关掉会写进你当前对话 |
| `outSubdir` | `doubao-images` | 输出目录（相对会话工作区） |
| `projectName` | `''`（不归档） | 可选：豆包侧边栏里的项目（分类文件夹）。填了名字才会自动建项目并把对话拖进去 |

### 对话模型：固定会话复用，不归档

出图走**普通对话**（约 20~30 秒），批量模式在**同一个对话里**连投 2~6 条。
实测 5 连投：19.6 / 22.6 / 20.0 / 20.6 / 21.9 秒，**没有变慢、没有串上下文**
（水彩猫 → 油画狗 → 扁平飞机 → 水墨玫瑰 → 水彩灯塔，各自独立）。

**默认所有出图都复用一个固定会话**（`reuseSession: true`）：

- 第一次出图时新建一个对话，把它的 conversation id 记到 `~/.dsh/doubao-session.json`
- 之后每次出图直接 `Page.navigate` 跳回那个对话，不再点「新对话」

所以豆包侧边栏里**只会有一个** DSH 出图对话，不会每次堆一条「图生图修图需求」。
想换新会话就删掉 `~/.dsh/doubao-session.json`，下次会自动新建一个。

正因为都在一个会话里，所以**默认不做归档**——没有「拖进项目」这一步，也就没有拖拽失败的问题。

想让 DSH 的出图对话单独归类，就在 `cordis.patch.yml` 里填 `projectName`
（插件会自动建项目，跑完拖进去）。归档是尽力而为的，批量模式下偶尔拖不准，
可以手动补一刀：

```powershell
node tools\archive.mjs
```

---

## 已知限制（都是「用 UI」换来的）

- **会动你的豆包窗口**：任务进行中会点开图片预览、开新对话。别在它干活时手动操作豆包。
- **需要调试端口**：豆包必须带 `--remote-debugging-port` 启动。从快捷方式正常启动的实例没有这个端口——按上面「让豆包常驻调试端口」改一次快捷方式即可一劳永逸。
- **豆包改版会坏**：DOM 结构、CDN 模板名都可能变。坏了先跑 `node tools\paint.mjs "test" --json` 看报错，再改 `lib/bridge.mjs` 里的选择器。
- **串行**：豆包只有一个界面，插件用文件锁保证同一时刻只跑一个任务。
- **额度**：吃的是你豆包账号的免费额度（用页面上的「今日签到领 200 额度」那套）。
- **不保证多图**：豆包一次给几张由它自己决定，插件把拿到的都下下来。

---

## 排障

| 现象 | 原因 / 处理 |
|---|---|
| `CDP 仍不可用` | 豆包已在普通模式运行。完全退出豆包（托盘退出）后重试 |
| `没找到豆包聊天页` | 豆包没登录，或停在非聊天页。手动打开一次主界面 |
| `页面提示：额度不足` | 豆包免费额度用完了，去客户端签到/等明天 |
| 拿到 384×216 小图 | 原图升级那步没成功（预览没点开）。重跑一次；或看 `lib/bridge.mjs` 的 `openPreviewForKey` |
| 冷启动后第一张图拿到的是上一张旧图 | 0.5.1 已修：刚启动/刚跳回会话时历史消息异步渲染，基线抓早了。现在会等图片数量稳定再抓基线，并在提交后二次采样 |
| `doubao_chat` 返回 `消息没能发出去` | 输入框里还留着内容，说明发送按钮点不动（豆包改版或被弹层挡住）。看 `lib/bridge.mjs` 的 `submit()` |
| `doubao_chat` 等到超时但页面上明明有答案 | 老版本用「回答条数增加」判新回答，长会话里旧消息被虚拟化卸载导致条数不增反减。`readLastAnswer()` 已改用「最后一条 assistant」判据 |
| `doubao_chat` 报 `文件没能挂到输入框` | 格式不在 `accept` 里，或上传超时。先用 `doubao_status` 确认 CDP 在线；代码文件走的是「上传」弹层里的另一个 input，`attachFiles()` 会自己挑 |
| `doubao_chat` 带附件时超时，但页面已有答案 | 旧版要求「最后一条消息是 assistant」，而附件会排在回答之后。`readLastAnswer()` 已去掉这个要求（0.7.0） |
| 没传 `session` 却把消息发进了旧会话 | 旧版 `newChat()` 点击失败时 URL 不变，无法区分「本来就是新对话」和「点击没生效」。0.8.0 起改为 `Page.navigate` 到无 id 的聊天页并校验 conversationId，换不到就抛错中止 |
| 会话标题没改成 `session` 的名字 | 重命名走会话头部的 `editable_conversation_name`，豆包改版可能失效。消息本身已发出，返回里 `renamed: false` 会标出来；用 id 继续访问不受影响 |
| 报 `找不到可执行脚本的 node` | 设环境变量 `DSH_NODE` 为真实 node 路径 |

---

## 文件

```
lib/bridge.mjs        CDP 驱动核心（连接/发消息/抓图/下载/原图升级/对话/上传附件/会话映射）
lib/index.js          cordis 插件壳：注册 doubao_paint / doubao_chat / doubao_sessions / doubao_status
lib/resolve-node.mjs  在 Electron 里找真 node
tools/paint.mjs       CLI（插件走子进程调它，也可手动用）
tools/chat.mjs        对话 CLI（同上，支持 --file 传附件、--session 指定会话）
tools/sessions.mjs    列会话 CLI
cordis.patch.yml      bundle patch
tests/plugin.test.mjs 离线测试（不启动豆包）
```

## License

MIT
