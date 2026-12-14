/**
 * dsh-doubao-painter —— 让 DSH 里的 agent 把生图任务交给本机「豆包」客户端。
 *
 * 做法：不碰豆包的私有接口，也不装一堆逆向依赖；用 Electron 自带的
 * Chrome DevTools Protocol（--remote-debugging-port）驱动豆包聊天界面，
 * 把提示词打进去、等图出来、把 CDN 上的「原图版本」下载下来。
 *
 * 水印：豆包同一张图在 CDN 有多个变体，`cgen` 版本实测无水印且是 2848×1600
 * 的高清原图（缩略图 `cthumb` 才烧了水印）。所以这里天然不产生去水印成本。
 *
 * 架构：插件只是薄壳。真正干活的是 tools/paint.mjs（独立 node 子进程）——
 * 这样不会被 Electron 主进程的 Node 能力限制，也不会卡住主进程。
 *
 * @module dsh-doubao-painter
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-doubao-painter'

/** 需要 DSH 的工具注册表与会话工作目录。 */
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAINT_MJS = path.join(HERE, '..', 'tools', 'paint.mjs')
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')
const SESSIONS_MJS = path.join(HERE, '..', 'tools', 'sessions.mjs')
const MODEL_MJS = path.join(HERE, '..', 'tools', 'model.mjs')

/**
 * 发给豆包前附加的格式约定（对话用）。
 *
 * 为什么要"放进代码块"：豆包对普通正文里的表格会渲染成富文本 <table>，
 * 外面还包一张「表格」卡片，取文本时只能拿到 Tab 散行。放进代码块后它不改写内容，
 * 表格保持 Markdown 原文。readLastAnswer() 会把代码块连同语言标签一起换成纯内容。
 * 想关掉就在配置里把 formatHint 设为空串。
 */
const DEFAULT_FORMAT_HINT = [
  '【输出格式】请把整个回答放进一个 Markdown 代码块里，外层用四个连续反引号包围（比普通代码块多一个），代码块内保持纯文本：',
  '- 章节标题用 ##，小节用 ###，不要用 #### 及更深的层级；',
  '- 段落之间空一行，列表每条占一行；',
  '- 需要对比的内容用 | 分隔的 Markdown 表格，表头下一行加 |---| 分隔行，每行列数一致；',
  '- 用到命令时，在内部正常写三个反引号的 bash 代码块（外层是四个，不会冲突）。',
].join('\n')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9225,
  appExe: 'E:\\software\\Doubao\\app\\Doubao.exe',
  timeoutMs: 180000,
  /** 每个任务开一个新对话，避免污染用户正在聊的会话 */
  newChatPerTask: true,
  /** 输出子目录名（相对会话工作区） */
  outSubdir: 'doubao-images',
  /**
   * 是否允许用「工作任务」模式（本地电脑／云电脑）。
   *
   * 默认关。那两档是 agent 模式：会把附件下载到本地 workspace、写脚本执行，
   * 读几个源码文件要几十分钟；而「对话」模式是直接喂附件，几十秒就完。
   * 想用外部模型（DeepSeek/GLM/Qwen 等）时再打开。
   */
  allowWorkMode: false,
  /** 豆包侧边栏里的项目（分类文件夹）：DSH 的对话都塞这里，不和用户的混在一起 */
  projectName: '',   // 默认空 = 不归档（单会话出图，不会乱）
  /** 复用同一个固定会话（默认 true）：所有出图都在一个对话里，不会把列表堆满 */
  reuseSession: true,
  /** 对话前附加的格式约定；空串 = 不加 */
  formatHint: DEFAULT_FORMAT_HINT,
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    appExe: typeof c.appExe === 'string' && c.appExe.trim() ? c.appExe.trim() : DEFAULTS.appExe,
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    newChatPerTask: c.newChatPerTask === undefined ? DEFAULTS.newChatPerTask : Boolean(c.newChatPerTask),
    outSubdir: typeof c.outSubdir === 'string' && c.outSubdir.trim() ? c.outSubdir.trim() : DEFAULTS.outSubdir,
    projectName: typeof c.projectName === 'string' ? c.projectName.trim() : DEFAULTS.projectName,
    reuseSession: c.reuseSession === undefined ? DEFAULTS.reuseSession : Boolean(c.reuseSession),
    formatHint: typeof c.formatHint === 'string' ? c.formatHint : DEFAULTS.formatHint,
    allowWorkMode: c.allowWorkMode === undefined ? DEFAULTS.allowWorkMode : Boolean(c.allowWorkMode),
  }
}

/**
 * 跑一次子进程（tools/paint.mjs / tools/chat.mjs），返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {string} script 要跑的子进程脚本绝对路径
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number, timeoutMessage?: string, failLabel?: string}} opts
 */
function runScript(runtime, script, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [script, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: opts.timeoutMessage || `子进程超时（>${Math.round(opts.timeoutMs / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      // 脚本约定：stdout 最后一个 JSON 对象就是结果
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        const j = JSON.parse(jsonText)
        finish(j)
      } catch {
        finish({ ok: false, error: (stderr || stdout || (opts.failLabel || '执行失败') + '（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/**
 * 通过 CDP 读全量 cookie，判断豆包是否处于登录态。
 *
 * 登录凭据是 httpOnly 的，页面里 `document.cookie` 读不到，只能走 Network.getAllCookies。
 * 判据是 sessionid / sid_tt 这类会话 cookie 存在且非空——豆包免登录也能聊天，
 * 所以「能答题」不能拿来当登录判据。
 *
 * @param port - CDP 调试端口。
 * @returns 已登录为 true，未登录为 false，无法判断（连不上/超时）为 null。
 */
async function detectLoggedIn(port) {
  let ws
  try {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
    const target = list.find((t) => (t.url || '').includes('doubao-chat/chat'))
      || list.find((t) => t.type === 'page')
    if (!target?.webSocketDebuggerUrl) return null

    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('连接失败')), { once: true })
      setTimeout(() => reject(new Error('连接超时')), 5000)
    })

    const reply = await new Promise((resolve, reject) => {
      const onMessage = (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
          if (msg.id === 1) { ws.removeEventListener('message', onMessage); resolve(msg) }
        } catch { /* 非 JSON 帧忽略 */ }
      }
      ws.addEventListener('message', onMessage)
      ws.send(JSON.stringify({ id: 1, method: 'Network.getAllCookies' }))
      setTimeout(() => reject(new Error('读取 cookie 超时')), 5000)
    })

    const cookies = reply.result?.cookies || []
    return cookies.some((c) => /doubao|bytedance/.test(c.domain || '')
      && ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard'].includes(c.name)
      && (c.value || '').length >= 16)
  } catch {
    return null
  } finally {
    try { ws?.close() } catch { /* 已关闭 */ }
  }
}

const PAINT_DESCRIPTION = [
  '把生图或改图任务交给本机「豆包」桌面客户端执行，返回无水印高清原图的本地路径。',
  '',
  '何时使用：',
  '- 用户要求画图、生成插画／海报／头像／壁纸，或按描述改图、换风格、换背景、加元素。',
  '- 画面里需要出现准确的中文文字：豆包（Seedream 底座）的中文字形与画面质感都强，这类活优先用它。',
  '',
  '何时不用：',
  '- 图表、示意图、流程图这类「内容正确比好看更重要」的图，用代码生成（mermaid、matplotlib、SVG）—— 生图模型会把框里的字画错。',
  '- 调用失败时不要改用代码画一张图顶替，那会交出一份与用户要求无关的东西。',
  '',
  '用法：',
  '- 文生图只给 `prompt`。写清主体、风格、构图、光线、比例，以及图上要出现的文字——中文文字要逐字写准，生图模型会照抄。',
  '- 一次要出 2~6 张就给 `prompts`：在同一个对话里排队跑完、最后统一归档。同批主题越接近越好（同一角色系列反而更稳），给了它就不用给 `prompt`。',
  '- 改图／P 图再给 `ref_images`（本地图片绝对路径，可多张）；不给就是文生图。',
  '- 输出默认落在当前会话工作区的 `doubao-images/`，要放到别处给 `out_dir`。',
  '',
  '返回 `files`（本地绝对路径）与 `urls`（豆包 CDN 原图地址，有时效）。要在回复里展示图片，用 `read_image` 读 `files` 里的路径；需要交付到工作区就把文件复制过去。',
].join('\n')

const PAINT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '生图描述。',
    },
    prompts: {
      type: 'array',
      items: { type: 'string' },
      description: '批量模式：一次给 2~6 个描述。',
    },
    ref_images: {
      type: 'array',
      items: { type: 'string' },
      description: '图生图／P 图的参考图，本地绝对路径，可多张。',
    },
    out_dir: {
      type: 'string',
      description: '输出目录的绝对路径，默认 doubao-images/。',
    },
    timeout_ms: {
      type: 'number',
      description: '单张图片的等待上限，毫秒，默认 180000。',
    },
  },
  additionalProperties: false,
}

const PAINT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      files: { type: 'array', items: { type: 'string' }, description: '生成图片的本地绝对路径' },
      urls: { type: 'array', items: { type: 'string' }, description: '豆包 CDN 上的原图地址（有时效）' },
      seconds: { type: 'number', description: '耗时（秒）' },
      batch: {
        type: 'array',
        description: '批量模式的分条结果',
        items: {
          type: 'object',
          properties: {
            index: { type: 'number' },
            prompt: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            error: { type: 'string' },
          },
        },
      },
    },
    required: ['files'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const lines = []
    if (Array.isArray(value.batch) && value.batch.length) {
      lines.push(`豆包批量出图完成（${value.seconds.toFixed(1)}s，${value.batch.length} 条）：`)
      for (const b of value.batch) {
        if (b.error) lines.push(`  #${b.index + 1} ❌ ${b.error}`)
        else lines.push(`  #${b.index + 1} ${b.files.join(', ')}`)
      }
      if (!value.files.length) lines.push('（没有任何一张成功）')
    } else if (value.files.length) {
      lines.push(`豆包出图完成（${value.seconds.toFixed(1)}s）：`)
      for (const f of value.files) lines.push('  ' + f)
    } else {
      lines.push('豆包没有返回图片')
    }
    return [{ type: 'text', text: lines.join('\n') }]
  },
}

const MODEL_DESCRIPTION = [
  '读取豆包当前可选的模型，或切换模型／工作模式。',
  '',
  '豆包有两种工作模式，模型池完全不同：',
  '- 对话：只有「快速」「专家」两个。',
  '- 工作任务（本地电脑／云电脑）：聚合了外部模型，按倍率计费——',
  '  DeepSeek V4.1 Flash、DeepSeek V4 Pro、GLM 5.4/5.3、Qwen 4 Max/3.8、',
  '  Kimi K3.1、MiniMax M4、Step 5、MiMo V2.6，以及豆包自家 2.1 Lite/Pro。',
  '',
  '什么时候用：',
  '- 想让豆包用某个特定模型的思路来回答（比如拿 DeepSeek 或 GLM 做第二意见）。',
  '- 想省钱：工作任务模式里有 0.01x～0.08x 的档位。',
  '- 不确定当前用的是哪个模型。',
  '',
  '切换是持久的：设一次之后，后续 doubao_chat 都会用这个模型，直到再改。',
  '模型名可以只给前缀（「DeepSeek」会命中第一个 DeepSeek 开头的）。',
].join(' \n')

const MODEL_PARAMETERS = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      description: '切换工作模式：对话 / 本地电脑 / 云电脑。不传则不动。',
    },
    model: {
      type: 'string',
      description: '切换模型，名称可只给前缀。不传则不动。',
    },
  },
  additionalProperties: false,
}

const MODEL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      mode: { type: 'string', description: '当前工作模式' },
      current: { type: 'string', description: '当前选中的模型' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            price: { type: 'string', description: '计费倍率标签，可能为空' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  render: (_a, v) => [{
    type: 'text',
    text: `${v.mode || '?'} · ${v.current || '?'}（${v.items?.length || 0} 个可选）`,
  }],
}

const SESSIONS_DESCRIPTION = [
  '列出本机豆包侧边栏里的会话，返回每个会话的 id 和标题。',
  '',
  '何时使用：',
  '- 想接着某个旧会话继续问，但只记得标题、不知道 conversation id —— 拿到 id 后传给 `doubao_chat` 的 `session`。',
  '- 想确认某个会话是否已经建出来，或当前打开的是哪一个。',
  '',
  '限制：只覆盖豆包界面当前渲染出来的会话。侧边栏里折叠的分组、需要滚动才加载的更早会话不会出现 —— 要列全，先在侧边栏展开并滚到底，再调用一次。',
].join('\n')

const SESSIONS_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const SESSIONS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      count: { type: 'number', description: '列出的会话数量' },
      sessions: {
        type: 'array',
        description: '会话列表，按豆包侧边栏里的顺序',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '豆包 conversation id，可直接传给 doubao_chat 的 session' },
            title: { type: 'string', description: '豆包界面里显示的标题' },
            name: { type: 'string', description: '映射表里登记的名字（没登记过就没有这个字段）' },
            active: { type: 'boolean', description: '是否是当前打开的会话' },
          },
          required: ['id', 'title', 'active'],
          additionalProperties: false,
        },
      },
    },
    required: ['count', 'sessions'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    if (!value.count) return [{ type: 'text', text: '侧边栏里没找到会话（豆包可能没打开聊天页，或列表还没加载）。' }]
    const lines = value.sessions.map((s) => {
      const mark = s.active ? '* ' : '  '
      const alias = s.name ? `  [${s.name}]` : ''
      return `${mark}${s.id}  ${s.title}${alias}`
    })
    return [{ type: 'text', text: `豆包会话（${value.count} 个，* 为当前会话）：\n${lines.join('\n')}` }]
  },
}

const STATUS_DESCRIPTION = [
  '检查本机豆包客户端是否可被驱动：CDP 调试端口是否在监听、豆包是否已登录。',
  '',
  '何时使用：',
  '- `doubao_paint` 或 `doubao_chat` 报连接失败、找不到窗口、超时，先用它定位是哪一环断了。',
  '- 用户问「豆包装好了吗」「插件现在能用吗」时。',
  '',
  '返回 `cdpAlive`、`appExeExists`、`loggedIn` 和当前页面 URL，分别对应「豆包没启动」「程序路径配错」「没登录」三类故障。',
].join('\n')

/**
 * 生成 doubao_chat 的工具描述。
 *
 * 格式约定会随配置一起展示给调用方：模型如果不知道插件已经附加了一段，
 * 就会在自己的 prompt 里另写一套格式要求，两套叠加甚至互相冲突。
 * @param {string} formatHint 当前生效的格式约定
 * @returns {string}
 */
function buildChatDescription(formatHint) {
  const hint = String(formatHint || '').trim()
  const lines = [
    '把问题发给本机「豆包」桌面客户端，拿回它生成的纯文本回答。',
    '',
    '何时使用：',
    '- 需要一个与当前模型不同的第二意见，或想让两边的答案互相印证。',
    '- 中文写作与润色：措辞和语感是豆包的强项。',
    '- 时效性问题：豆包可以联网搜索，比本地知识新。',
    '- 想复用豆包账号的额度，而不是走 API 计费。',
    '',
    '何时不用：',
    '- 几秒内就该回答完的问题。豆包是单界面串行执行，一次调用通常 10~40 秒。',
    '- 要生成图片：用 `doubao_paint`。',
    '- 用户正在手动使用豆包时不要发起调用：自动化会与真人输入抢同一个界面，可能打乱对方正在写的内容。',
    '',
    '用法：',
    '- 一次只问一件事：`prompt` 里写一个问题回答质量最稳；要问好几件事就分多次调用。',
    '- 会话：不给 `session` 就新开一个会话，不带任何上文；给已用过的名字或 id 就在那个会话里问，延续上下文；给一个没用过的名字会新建会话，并把豆包界面里的标题改成这个名字。连续追问必须传同一个值，否则豆包看不到上一轮。',
    '- 传文件：给 `files` 一组本地绝对路径，豆包会先读文件再回答。支持 PDF、Word、Excel、PPT、MD、TXT、CSV、EPUB、图片、音视频和代码文件，可一次传多个。典型用途：总结报告、提取表格要点、对比两份合同、读代码。',
    '- 不知道会话 id 就用 `doubao_sessions` 查。',
    '',
  ]

  if (hint) {
    lines.push(
      '输出格式（插件自动附加，不要再要求一遍）：',
      '每次调用前，插件会把下面这段拼在 `prompt` 前面一起发给豆包。',
      '所以 `prompt` 里只写问题本身，不要重复写格式要求；也不要要求别的格式（比如 HTML、JSON），那会和它冲突。',
      '',
      ...hint.split('\n').map((l) => '> ' + l),
      '',
    )
  } else {
    lines.push('输出格式：当前没有配置格式约定，豆包按自己的习惯排版；需要特定格式就在 `prompt` 里直接说。', '')
  }

  lines.push('返回 `text` 与耗时。`truncated` 为 true 表示等到超时、只拿到已生成的部分。')
  return lines.join('\n')
}

const CHAT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '要问豆包的问题或指令。实测 25 万字符能发出去，28 万起豆包不回答了——'
        + '而且不报错，只是没有任何回答。所以长材料别堆在这里，用 files 传路径。',
    },
    session: {
      type: 'string',
      description: '会话名称或豆包 conversation id。不给就新开一个会话。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '随问题上传的本地文件绝对路径。支持 PDF/Word/Excel/PPT/MD/TXT/CSV/图片/音视频等。'
        + '豆包读的是全文而不是摘要（实测 17KB 文档里中间和末尾的标记都能答对）；'
        + '实测 20 个文件全部可见。传文件时 prompt 里只写要它做什么。',
    },
    timeout_ms: {
      type: 'number',
      description: '等待回答的上限，毫秒。默认 180000；带大附件时可调大。',
    },
    wait: {
      type: 'boolean',
      description: '默认 true：发出后等回答再返回。设成 false 就是异步提交——发完立刻返回 session_id，'
        + '不等回答。适合长任务：拿到 id 后过一段时间用 read: true 回来取结果。',
    },
    read: {
      type: 'boolean',
      description: '只读不发送：打开 session 指定的会话，读出它最后一条回答。配合 wait: false 取结果。'
        + '设成 true 时不需要 prompt。',
    },
    model: {
      type: 'string',
      description: '这次用哪个模型回答（如 "DeepSeek V4.1 Flash"）。不传就沿用上次 doubao_model 设过的。',
    },
    mode: {
      type: 'string',
      description: '这次用哪个工作模式：对话 / 本地电脑 / 云电脑。不传就沿用上次设过的。',
    },
  },
  required: [],
  additionalProperties: false,
}

const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '豆包回答的正文' },
      seconds: { type: 'number', description: '耗时（秒）' },
      attached: { type: 'number', description: '实际上传的附件数量' },
      session_id: { type: 'string', description: '实际使用的豆包会话 id' },
      session_name: { type: 'string', description: '会话名称（传了 session 名称时才有）' },
      renamed: { type: 'boolean', description: '是否成功把豆包界面里的会话标题改成了 session_name' },
      truncated: { type: 'boolean', description: '是否因超时只拿到部分回答' },
      mode: { type: 'string', description: '实际生效的工作模式（对话／本地电脑／云电脑）' },
      model: { type: 'string', description: '实际生效的模型名' },
      model_warning: { type: 'string', description: '切换模式或模型失败时的说明；成功时不出现' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const bits = [`${value.seconds.toFixed(1)}s`]
    if (value.attached) bits.push(`${value.attached} 个附件`)
    if (value.session_name) bits.push(`会话「${value.session_name}」${value.renamed ? '' : '（标题未改成功）'}`)
    else if (value.session_id) bits.push(`会话 ${value.session_id}`)
    if (value.truncated) bits.push('超时截断，仅为已生成部分')
    return [{ type: 'text', text: `豆包回答（${bits.join('，')}）：\n${value.text}` }]
  },
}

/**
 * 插件入口。
 * @param {object} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtime
  try {
    runtime = resolveRuntime(process.env.DSH_HOME)
  } catch (e) {
    console.error('[dsh-doubao-painter] ' + (e?.message || e))
    return
  }

  ctx.tools.register({
    name: 'doubao_paint',
    description: PAINT_DESCRIPTION,
    parameters: PAINT_PARAMETERS,
    output: PAINT_OUTPUT,
    async execute(args, exec) {
      const batchPrompts = Array.isArray(args.prompts)
        ? args.prompts.map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      const prompt = String(args.prompt ?? '').trim()
      if (!batchPrompts.length && !prompt) throw new Error('prompt / prompts 至少要给一个')

      const refImages = Array.isArray(args.ref_images) ? args.ref_images.filter((p) => typeof p === 'string' && p.trim()) : []
      for (const p of refImages) {
        if (!path.isAbsolute(p)) throw new Error(`ref_images 必须是绝对路径：${p}`)
        if (!fs.existsSync(p)) throw new Error(`参考图不存在：${p}`)
      }

      let outDir = args.out_dir
      if (!outDir) {
        const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        outDir = path.join(cwd, config.outSubdir)
      }
      if (!path.isAbsolute(outDir)) throw new Error(`out_dir 必须是绝对路径：${outDir}`)

      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const isBatch = batchPrompts.length > 1
      const result = await runScript(runtime, PAINT_MJS, {
        // 批量模式：一个对话连投多张，最后归档一次
        ...(isBatch ? { prompts: batchPrompts } : { prompt }),
        refImages,
        outDir,
        newChat: config.newChatPerTask,
        timeoutMs,
        cdpPort: config.cdpPort,
        appExe: config.appExe,
        projectName: config.projectName,
        reuseSession: config.reuseSession,
        // 批量时总超时按张数放宽
        ...(isBatch ? { batchTimeoutMs: timeoutMs * batchPrompts.length + 60000 } : {}),
      }, {
        signal: exec.signal,
        timeoutMs: isBatch ? timeoutMs * batchPrompts.length + 120000 : timeoutMs,
        timeoutMessage: `豆包生成超时（>${Math.round(timeoutMs / 1000)}s）`,
        failLabel: '生成失败',
      })

      if (!result?.ok) throw new Error(result?.error || '豆包生成失败（无返回）')
      if (isBatch) {
        const items = Array.isArray(result.items) ? result.items : []
        const files = items.flatMap((it) => Array.isArray(it.files) ? it.files : [])
        return {
          files,
          urls: [],
          seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
          batch: items.map((it) => ({
            index: Number(it.index) || 0,
            prompt: String(it.prompt || ''),
            files: Array.isArray(it.files) ? it.files : [],
            error: it.error ? String(it.error) : '',
          })),
        }
      }
      return {
        files: Array.isArray(result.files) ? result.files : [],
        urls: Array.isArray(result.urls) ? result.urls : [],
        seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_chat',
    description: buildChatDescription(config.formatHint),
    parameters: CHAT_PARAMETERS,
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const readOnly = args.read === true
      const sessionArg = String(args.session ?? '').trim()
      const prompt = String(args.prompt ?? '').trim()
      if (readOnly) {
        if (!sessionArg) throw new Error('read: true 需要同时给 session（上一次调用返回的 session_id）')
        const result = await runScript(runtime, CHAT_MJS, {
          action: 'read',
          session: sessionArg,
          timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs,
          cdpPort: config.cdpPort,
          appExe: config.appExe,
          projectName: config.projectName,
        }, {
          signal: exec.signal,
          timeoutMs: Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs,
          failLabel: '读取豆包回答失败',
        })
        if (!result?.ok) throw new Error(result?.error || '读取豆包回答失败（无返回）')
        return {
          text: String(result.answer ?? ''),
          seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
          ...(result.sessionId ? { session_id: String(result.sessionId) } : {}),
          pending: Boolean(result.pending),
        }
      }
      if (!prompt) throw new Error('prompt 不能为空')

      const files = Array.isArray(args.files)
        ? args.files.map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      for (const p of files) {
        if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
        if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
      }

      // null / 空串都按「不指定会话」处理，由 bridge 新开一个会话
      const session = String(args.session ?? '').trim()
      const model = String(args.model ?? '').trim()
      let mode = String(args.mode ?? '').trim()
      if (!config.allowWorkMode) {
        if (mode && mode !== '对话') {
          throw new Error(`「${mode}」模式已在插件配置里禁用（allowWorkMode: false）。`
            + '它是 agent 模式，读几个源码文件要几十分钟；读代码请用「对话」模式。'
            + '确实要用外部模型就打开 allowWorkMode。')
        }
        mode = '对话'
      }

      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const result = await runScript(runtime, CHAT_MJS, {
        prompt,
        files,
        session: session || undefined,
        timeoutMs,
        cdpPort: config.cdpPort,
        appExe: config.appExe,
        projectName: config.projectName,
        reuseSession: config.reuseSession,
        formatHint: config.formatHint,
        mode,
        model,
        allowWorkMode: config.allowWorkMode,
        wait: args.wait !== false,
      }, {
        signal: exec.signal,
        timeoutMs,
        timeoutMessage: `豆包回答超时（>${Math.round(timeoutMs / 1000)}s）`,
        failLabel: '对话失败',
      })

      if (!result?.ok) throw new Error(result?.error || '豆包对话失败（无返回）')
      return {
        text: String(result.answer ?? ''),
        seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
        attached: Number(result.attached) || 0,
        ...(result.sessionId ? { session_id: String(result.sessionId) } : {}),
        ...(result.sessionName ? { session_name: String(result.sessionName) } : {}),
        renamed: Boolean(result.renamed),
        truncated: Boolean(result.truncated),
        pending: Boolean(result.pending),
        ...(result.mode ? { mode: String(result.mode) } : {}),
        ...(result.model ? { model: String(result.model) } : {}),
        ...(result.modelWarning ? { model_warning: String(result.modelWarning) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_model',
    description: MODEL_DESCRIPTION,
    parameters: MODEL_PARAMETERS,
    output: MODEL_OUTPUT,
    async execute(args, exec) {
      const mode = String(args.mode ?? '').trim()
      const model = String(args.model ?? '').trim()
      if (!config.allowWorkMode && mode && mode !== '对话') {
        throw new Error(`「${mode}」模式已在插件配置里禁用（allowWorkMode: false）。`
          + '它是 agent 模式，速度慢一个数量级；要用就打开 allowWorkMode。')
      }
      const r = await runScript(runtime, MODEL_MJS, {
        cdpPort: config.cdpPort,
        appExe: config.appExe,
        mode,
        model,
        allowWorkMode: config.allowWorkMode,
      }, {
        signal: exec.signal,
        timeoutMs: 120000,
        timeoutMessage: '读取/切换豆包模型超时（>120s）',
        failLabel: '读取豆包模型失败',
      })
      if (!r?.ok) throw new Error(r?.error || '读取豆包模型失败（无返回）')
      return {
        mode: String(r.mode ?? ''),
        current: String(r.current ?? ''),
        items: Array.isArray(r.items)
          ? r.items.map((x) => ({
            name: String(x?.name ?? ''),
            ...(x?.price ? { price: String(x.price) } : {}),
          }))
          : [],
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_sessions',
    description: SESSIONS_DESCRIPTION,
    parameters: SESSIONS_PARAMETERS,
    output: SESSIONS_OUTPUT,
    async execute(_args, exec) {
      const result = await runScript(runtime, SESSIONS_MJS, {
        cdpPort: config.cdpPort,
        appExe: config.appExe,
      }, {
        signal: exec.signal,
        timeoutMs: 60000,
        timeoutMessage: '列出豆包会话超时（>60s）',
        failLabel: '列出会话失败',
      })

      if (!result?.ok) throw new Error(result?.error || '列出豆包会话失败（无返回）')
      const sessions = Array.isArray(result.sessions) ? result.sessions : []
      return {
        count: Number(result.count) || sessions.length,
        sessions: sessions.map((s) => ({
          id: String(s.id ?? ''),
          title: String(s.title ?? ''),
          ...(s.name ? { name: String(s.name) } : {}),
          active: Boolean(s.active),
        })),
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_status',
    description: STATUS_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          cdpAlive: { type: 'boolean' },
          port: { type: 'number' },
          appExe: { type: 'string' },
          appExeExists: { type: 'boolean' },
          chatPageFound: { type: 'boolean' },
          loggedIn: { type: 'boolean' },
          hint: { type: 'string' },
        },
        required: ['cdpAlive'],
        additionalProperties: false,
      },
      render: (_a, v) => [{ type: 'text', text: v.hint || (v.cdpAlive ? '豆包在线' : '豆包离线') }],
    },
    async execute() {
      const alive = await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`).then((r) => r.ok).catch(() => false)
      const appExeExists = fs.existsSync(config.appExe)
      const result = { cdpAlive: alive, port: config.cdpPort, appExe: config.appExe, appExeExists, chatPageFound: false, loggedIn: false, hint: '' }
      if (!alive) {
        result.hint = appExeExists
          ? `豆包没有带调试端口运行。第一次调用 doubao_paint 会自动用 --remote-debugging-port=${config.cdpPort} 拉起它（如果豆包已经在运行但没有该端口，需要先完全退出豆包）。`
          : `找不到豆包主程序：${config.appExe}（请在插件配置 appExe 里改成实际路径）`
        return result
      }
      try {
        const list = await fetch(`http://127.0.0.1:${config.cdpPort}/json/list`).then((r) => r.json())
        const chat = list.find((t) => (t.url || '').includes('doubao-chat/chat'))
        result.chatPageFound = Boolean(chat)
        result.hint = chat ? '豆包在线，可以生图' : 'CDP 在线但没找到聊天页，请确认豆包停在上次的主界面'
      } catch (e) {
        result.hint = 'CDP 在跑但读取页面列表失败：' + (e?.message || e)
      }
      const loggedIn = await detectLoggedIn(config.cdpPort)
      if (loggedIn === null) {
        // 判断不了就不给结论：恒 false 会让调用方以为掉登录了
        delete result.loggedIn
      } else {
        result.loggedIn = loggedIn
      }
      return result
    },
  })
}

export default { name, inject, apply }
