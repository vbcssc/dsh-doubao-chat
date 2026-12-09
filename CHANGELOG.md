# Changelog

## 0.11.1 — 2026-12-09

### 修复

- **同一会话里第二次传附件报「文件没能挂到输入框」**。`countAttachments()` 原来数整页的
  `attachment_file_item`，把**历史消息里**的附件卡片也算进 `before`；同一会话再次上传时
  基线虚高，`after >= before + n` 的判据不成立，函数返回 0，`chat()` 便抛错 —— 表现是
  「第一次上传成功，后面每次都失败」。
  实测证据：页面上唯一的附件卡片 `inMessage: true`（在历史消息里），输入框区域是 0 个。
  改为只统计输入框区域（用 `!el.closest('[data-testid="union_message"]')` 排除历史卡片）。
  验证：同一会话连续两次 `attachFiles` 同一文件，修前第二次返回 0，修后返回 1。

## 0.11.0 — 2026-12-09

### 修复

- **长回答的段落被拍平成一整段**：豆包把每个段落放在独立的 `DIV` 里，但这些 DIV 的
  display 不让 `innerText` 插换行，3116 字的回答只出现 4 个空行，标题和正文粘在一起
  （「一、面试官会怎么问这块内容很少会被问成…」）。`blockText()` 改为按直接子节点分段，
  元素取 `innerText`、表格/代码块替换出的文本节点取原文，再以空行连接。同一回答的空行
  从 4 处恢复到 32 处。

### 变更

- **格式提示词改为「外层用四个反引号包围」**。原先要求用三个反引号包住整个回答，
  但回答里一旦出现 ` ```bash `（命令场景几乎必然），嵌套围栏会把外层提前闭合，
  后半段（标题 + 命令块）就落到块外，标题失去 `###` 前缀、命令变回富文本卡片。
  改成外层四个反引号、内部照常写三个，两层不再撞车。实测连跑两次：页面代码块 1 个、
  富文本表格 0 个，`##`/`###` 标题全部保留（含此前跑出去的「idblock 恢复」与「小结」）。
- **格式提示词保持「把回答放进代码块」**，并补上标题/空行/行内命令的约定。
  一度怀疑代码块会让豆包丢掉 `##`、段落不换行，改回普通 Markdown 后发现症状更明显；
  查下来真正的原因是上面那条 `innerText` 拍平 bug，与代码块无关。

### 变更

- **格式约定对调用方可见**：`doubao_chat` 的工具描述现在会原样带出 `formatHint` 的内容
  （引用块形式），并明确告诉模型「插件会自动附加这段，`prompt` 里不要再写格式要求，
  也不要要求 HTML/JSON 等别的格式」。此前这层提示是隐藏的，模型不知道，容易自己再写
  一套指令，两套叠加甚至冲突。描述随配置动态生成：`formatHint: ''` 时改为说明
  「当前没有配置格式约定」。

### 修复

- **豆包回答里的表格被拍平成 Tab 文本**：豆包把表格渲染成富文本 `<table>`，外面包着一张
  带「表格」标题和复制/下载按钮的卡片（`[data-visual-line-ignore]`）。
  `readLastAnswer()` 过去直接取 `innerText`，得到的是「表格」两个字加一串 Tab 分隔的行，
  拼成文档时还原不出表格。现在先把 `<table>` 转成 Markdown 表格、把整张卡片（含标题和
  按钮）换掉，再取文本，并压掉多余空行。
  实测：同一问题从「表格 + Tab 散行」变成规整的 `| 项目 | RK3562 | ... |` 表格。

### 新增

- **`formatHint` 配置**：发给豆包前附加一段格式约定。由插件内部拼接，不出现在工具 schema
  里，调用方看不到。默认开启，设成空串即可关闭；命令行对应 `--format-hint` /
  `--no-format-hint`。
  - 默认提示词的核心是**让豆包把整个回答写进一个 Markdown 代码块**。这是实测最有效的手段：
    豆包对普通正文里的表格会渲染成富文本并加「表格」卡片，放进代码块后不改写内容，
    表格保持 Markdown 原文，标题也会正经用 `##`。
  - `readLastAnswer()` 会把代码块连同 `bash` / `plaintext` 这类语言标签一起换成纯内容
    （标签挂在代码块容器上、不在 `<pre>` 内，所以替换的是整个容器）。
  - 还要禁止块内再写多行代码块（命令改用行内反引号）：豆包遇到嵌套围栏会把外层提前
    闭合，后半段（常常正是表格）就落到块外、又变回「表格」卡片。实测加上这条之后
    `htmlTableCount` 从 1 变成 0。
  - 实测对比：不加提示时返回「表格 + Tab 散行」；加提示后返回 `## 标题` + 标准
    Markdown 表格，无 Tab、无「表格」字样。

## 0.10.0 — 2026-12-09

### 新增

- **`doubao_sessions`**：列出豆包侧边栏里的会话，同时返回 `id`、`title`，以及映射表里
  登记过的 `name` 和 `active`（是否为当前会话）。
  用 `doubao_chat` 接一个旧会话时，`session` 可以直接传这里拿到的 id。
  - id 来自列表项的 `data-conversation-id`，不需要逐个点进去。
  - 只覆盖界面当前渲染出来的会话：折叠的分组、滚动才加载的更早会话不在里面。
  - `tools/sessions.mjs` 提供命令行入口（支持 `--json`）。

## 0.9.0 — 2026-12-09

### 变更（不兼容）

- **`doubao_chat` 只用 `session` 一个会话入口**，删掉 `doubao_new_chat` 工具和 `new_chat` 参数：
  - 不传 `session`（或传 null）→ **新开一个会话**，不带任何上文；返回里回填 `session_id`
  - 传已用过的名字 → 回到那个会话，延续上下文
  - 传没用过的名字 → 新建会话并把它设为豆包里的标题
  - 传纯数字 → 当作 conversation id
- 默认行为从「复用固定会话」变成「每次新建」。需要连续追问就显式传同一个 `session`。
- 生图的固定会话（`~/.dsh/doubao-session.json`）不受影响，对话不再读写它。

### 删除

- 工具 `doubao_new_chat`、参数 `new_chat`、命令行 `--new-chat`、`tools/new-chat.mjs`。

## 0.8.0 — 2026-12-09

### 新增

- **命名会话**：新工具 `doubao_new_chat({ name })`，配合 `doubao_chat` 的 `session`
  参数（会话名称或豆包 conversation id）固定在一个会话里连续提问。
  - 名称 → id 映射存在 `~/.dsh/doubao-sessions.json`。
  - 豆包的会话 id 要等第一条消息发出后才生成，所以 `doubao_new_chat` 只开空白会话
    并登记名字、返回 `session_id: null`；第一次用这个名字发消息时绑定真实 id。
  - 绑定成功时把豆包界面里的会话标题也改成这个名字（点会话头部的
    `editable_conversation_name` 打开 `edit_conversation_dialog`，用原生 setter 写入
    `edit_conversation_dialog_name_input` 再点确定）。改标题失败不让提问失败，
    但返回 `renamed: false` 明确标出。
  - `session` 与 `new_chat` 互斥，同时传会报错。
  - `tools/new-chat.mjs` 提供命令行入口（`--name` / `--stdin-json`）。

### 修复

- **`new_chat: true` 偶发仍用旧会话**：`newChat()` 原来靠点侧边栏「新对话」按钮 +
  等 `location.href` 变化判断，点击失败（弹层遮挡、界面改版后选择器失效）时 URL 不变，
  而它把「本来就是新对话」和「点击没生效」当成同一件事，两种情况都返回成功；
  `chat()` 也没校验，于是继续往旧会话发消息。
  实测复现：拦住按钮点击后 `newChat()` 返回 true、耗时 20 秒、`conversationId` 停在原会话。
  现在改为 `Page.navigate` 到 `chrome://doubao-chat/chat`（豆包「新对话」的真实地址），
  用「URL 里没有 conversation id」作为成功判据，失败返回 false；五个调用点
  （`chat` / `ensureSession` / `generate` / `batchGenerate` / `newChatInProject` 兜底）
  全部校验返回值，换不到新对话就抛错中止，绝不往旧会话发消息或出图。

### 验证（真实豆包）

- `doubao_new_chat 测试会话` → 映射表登记，`session_id: null`
- 首次 `chat --session 测试会话` → 绑定 id；`renamed` 一开始误报 false，原因是标题异步更新、
  读回太早，加重试后为 true
- 改名后再确认：头部标题与侧边栏都显示用户给的名字
- 同一 session 连续追问，上下文正确延续；`sessionName` 每次都能回报

## 0.7.0 — 2026-12-08

### 新增

- **`doubao_chat` 可以传文件**：`files` 接收一组本地绝对路径，豆包先读文件再回答。
  支持 PDF / Word / Excel / PPT / MD / TXT / CSV / EPUB、图片、音视频，以及
  py/java/js/ts/c/cpp 代码文件；可一次传多个。命令行对应 `--file`。
  - `lib/bridge.mjs` 新增 `attachFiles()` / `countAttachments()`；`attachImages()` 改为转发。
  - 按文件扩展名与 `accept` 的重合度挑选上传入口——聊天页有两个隐藏的
    `input[type=file]`，代码文件只有「上传」弹层那个收，不能盲取第一个。
  - 以 `[data-testid="attachment_file_item"]` 数量增加作为「已到服务端」判据。
  - 返回新增 `attached`（实际挂上的附件数），`render` 会把它写进标题。

### 修复

- **带附件提问会超时**：旧判据要求「最后一条 union_message 是 assistant」，
  但上传附件时附件会作为独立的 user 消息排在回答之后（实测顺序 附件 → 问题 → 回答 → 附件），
  导致 `settled` 永远为 false、白等 180 秒。`readLastAnswer()` 改为只看最后一条
  assistant 自身是否写完，新回答由「文本与提问前不同」区分。

## 0.6.0 — 2026-11-30

### 新增

- **`doubao_chat`：与豆包对话**。把问题转给本机豆包客户端，拿回它的文字回答。
  - `lib/bridge.mjs` 新增 `chat()` / `readLastAnswer()` / `waitForAnswersStable()`。
  - 新增 `tools/chat.mjs` 子进程入口（与 `paint.mjs` 同构，支持 `--stdin-json`）。
  - 默认复用固定会话以延续上下文；`new_chat: true` 真正开新对话（且不改写固定会话记录）。
  - 超时返回已生成的部分并标 `truncated: true`。

### 修复

- **`appExe` 默认路径改成 `E:\software\Doubao\app\Doubao.exe`**（原值
  `D:\Doubao\app\Doubao.exe` 在本机不存在）。装到别处的用户请在配置里改。
- **发送消息改用发送按钮**：`submit()` 优先点 `[data-testid="chat_input_send_button"]`，
  回车只作兜底，并在发完后校验输入框已清空。实测回车在部分状态下只往 ProseMirror
  插入换行，消息根本没发出去，调用方会白等 180 秒。生图路径同时受益。

### 关于「新回答」判据（实测踩坑）

- 不能用「回答条数增加」：豆包会虚拟化卸载滚出视口的旧消息，长会话里
  `receive_message` 条数会从 4 掉到 3，差集判据永远等不到。
  改为「最后一条 union_message 是 assistant + 所有正文段非流式 + 文本 1.8s 不变」。

## 0.5.1 — 2026-10-31

### 修复

- **冷启动后第一张图偶尔拿到上一张旧图**：豆包刚被拉起、或插件刚 `Page.navigate` 跳回固定会话时，
  历史消息是异步渲染进 DOM 的。原来的基线（`beforeKeys`）抓得太早，之后才渲染出来的旧图会被
  误判成「这次的新图」。
  - 新增 `waitForImagesStable()`：抓基线前先等页面上的生成图数量稳定下来（连续 1.2s 不变）。
  - 提交后再采样一次基线，把「发送之后才渲染出来的历史图」一并计入，避免误伤本次结果。
  - `generateBatch` 每一张投递前同样先等图片数量稳定。
- 实测：杀掉豆包冷启动 → 第一张图即为本次 prompt（0.5.0 下这一步会抓到 10-28 的旧图）。

### 文档

- README 新增「让豆包常驻调试端口（推荐）」：改一次快捷方式（`TargetPath` 指向
  `D:\Doubao\app\Doubao.exe`，`Arguments` 加 `--remote-debugging-port=9225`），
  以后不用每次退出豆包。
- 排障表补充「冷启动拿到旧图」一条。

## 0.5.0 — 2026-10-28

- 批量出图：一次投 2~6 条 prompt，同一对话排队跑，跑完归档一次。
- 默认单会话复用（记住 conversation id，直接跳回，不再每次点新对话）。
- `projectName` 改为可选项，默认不归档。
- 摸清豆包本地 112 个技能，`tools/video.mjs`、`tools/skill.mjs` 直接调脚本不走 UI。
- AI 抠图（u2netp）。

## 0.4.0 — 2026-10-27

- 出图改走普通对话（约 30 秒一张，原来项目工作台要 1~2 分钟）。
- 出图后自动归档进「DSH 和豆包的秘密画室」项目（可关闭）。
- 新增 `tools/video.mjs`：下 B站/YouTube/TikTok 视频并转 mp3。
- 新增 `tools/skill.mjs`：把豆包本地技能脚本挂出来直接跑。
- 修复 webp 扩展名、新对话切换、归档重试。
