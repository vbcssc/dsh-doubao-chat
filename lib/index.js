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
const NEW_CHAT_MJS = path.join(HERE, '..', 'tools', 'new-chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9225,
  appExe: 'E:\\software\\Doubao\\app\\Doubao.exe',
  timeoutMs: 180000,
  /** 每个任务开一个新对话，避免污染用户正在聊的会话 */
  newChatPerTask: true,
  /** 输出子目录名（相对会话工作区） */
  outSubdir: 'doubao-images',
  /** 豆包侧边栏里的项目（分类文件夹）：DSH 的对话都塞这里，不和用户的混在一起 */
  projectName: '',   // 默认空 = 不归档（单会话出图，不会乱）
  /** 复用同一个固定会话（默认 true）：所有出图都在一个对话里，不会把列表堆满 */
  reuseSession: true,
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

const PAINT_DESCRIPTION = [
  '把生图/P图任务交给本机的「豆包」桌面客户端执行，返回无水印高清原图的本地路径。',
  '适用：用户要画图、生成插画/海报/头像/壁纸、按描述改图、换风格、换背景、加元素等。',
  '豆包（Seedream 底座）中文文字与画面质感强，这类活优先用它，不要自己用代码画图。',
  '文生图：只给 prompt。图生图/P图：再给 ref_images（本地图片的绝对路径数组）。',
  '返回后可用 read_image 工具把图展示给用户；需要交付到工作区时把文件复制过去。',
].join('\n')

const PAINT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '生图描述。写清主体、风格、构图、光线、比例、图上要出现的文字（中文文字要逐字写准）。',
    },
    prompts: {
      type: 'array',
      items: { type: 'string' },
      description: '批量模式：一次给多个描述（2~6 个），在同一个对话里排队跑完、最后归档一次。给了它就不用给 prompt。同批主题越接近越好（同一角色系列反而更稳）。',
    },
    ref_images: {
      type: 'array',
      items: { type: 'string' },
      description: '参考图的本地绝对路径（可选，图生图/P图时用；可以多张）',
    },
    out_dir: {
      type: 'string',
      description: '输出目录（绝对路径，可选）。默认是当前会话工作区下的 doubao-images/',
    },
    timeout_ms: {
      type: 'number',
      description: '单张等待超时毫秒数（可选，默认 180000）',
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

const STATUS_DESCRIPTION = [
  '检查本机豆包客户端是否处于「可被驱动」状态：CDP 调试端口是否在跑、是否已登录聊天页。',
  '生图或对话报错时先用它排障。',
].join('\n')

const CHAT_DESCRIPTION = [
  '把问题发给本机「豆包」桌面客户端，拿回它的纯文字回答。',
  '适用：需要一个和当前模型不同的第二意见、豆包擅长的中文写作/润色、联网搜索类的时效性问题、或单纯想复用豆包账号的额度。',
  '传文件：给 files 一组本地绝对路径即可，豆包会先读文件再回答。支持 PDF/Word/Excel/PPT/MD/TXT/CSV/EPUB 和图片、音视频，也可以一次传多个。典型用法：总结报告、提取表格要点、对比两份合同、读代码文件。',
  '指定会话：传 session（会话名称或豆包 conversation id）就固定在这个会话里问，后续同一个 session 会延续上下文。配合 doubao_new_chat 可以先建一个命名会话。',
  '注意：豆包是单界面串行执行，一次 10~40 秒（带附件解析会更久），别用它做几秒就该完成的事；回答里的图片不会下载（要图请用 doubao_paint）。',
  '不传 session 时：默认复用同一个固定会话，所以连续调用会带上上一轮的上下文；要独立提问就传 new_chat: true。',
  '返回 text 是豆包回答的正文；truncated 为 true 说明等待超时、只拿到已生成的部分。',
].join('\n')

const CHAT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '要问豆包的问题或指令。一次只问一件事，回答质量更稳。传了 files 时，这里写对文件的要求（例如「总结这份文档的三个要点」）。',
    },
    session: {
      type: 'string',
      description: '会话名称或豆包 conversation id（可选）。给了就固定在这个会话里发消息，同名/同 id 的后续调用延续上下文；名字第一次用时会在豆包界面新建会话并把标题改成这个名字。与 new_chat 互斥。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '要随问题一起上传的本地文件绝对路径（可选，可多个）。支持 PDF/Word/Excel/PPT/MD/TXT/CSV/EPUB、图片和音视频；代码文件（py/js/ts/c/cpp 等）也支持。',
    },
    new_chat: {
      type: 'boolean',
      description: '是否新开一个匿名的对话（默认 false = 复用固定会话，保留多轮上下文）。独立问题传 true，避免被前面的对话带偏。要命名会话请用 session。',
    },
    timeout_ms: {
      type: 'number',
      description: '等待回答的上限毫秒数（可选，默认 180000）。带大附件时可适当调大。',
    },
  },
  required: ['prompt'],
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

const NEW_CHAT_DESCRIPTION = [
  '在本机「豆包」里新建一个命名会话，之后用 doubao_chat 传同名 session 就能一直在这个会话里问。',
  '为什么单独一个工具：豆包的会话 id 要等第一条消息发出后才生成，新建时拿不到 id，所以这里只开空白会话并登记名字，第一次发消息时自动绑定 id。',
  '新建时还会把豆包界面里的会话标题也改成这个名字，方便你切回豆包时一眼认出来。',
  '如果这个名字已经用过，会覆盖登记并重开一个空白会话（旧会话仍留在豆包的会话列表里，不会被删除）。',
].join('\n')

const NEW_CHAT_PARAMETERS = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description: '会话名称，之后用这个名字在 doubao_chat 的 session 参数里引用。建议简短、能一眼看出用途，例如「周报」「合同审查」。',
    },
  },
  required: ['name'],
  additionalProperties: false,
}

const NEW_CHAT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '会话名称' },
      session_id: { type: 'string', description: '会话 id（新建时为 null，首次发消息后生成）' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  render: (_args, value) => [{
    type: 'text',
    text: value.session_id
      ? `已在豆包里打开会话「${value.name}」（id ${value.session_id}）。`
      : `已在豆包里开好空白会话「${value.name}」。豆包要等第一条消息才生成会话 id，下一次 doubao_chat 传 session: "${value.name}" 就会绑定并改好标题。`,
  }],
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
        batchTimeoutMs: isBatch ? timeoutMs * batchPrompts.length + 60000 : undefined,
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
    description: CHAT_DESCRIPTION,
    parameters: CHAT_PARAMETERS,
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const prompt = String(args.prompt ?? '').trim()
      if (!prompt) throw new Error('prompt 不能为空')

      const files = Array.isArray(args.files)
        ? args.files.map((p) => String(p ?? '').trim()).filter(Boolean)
        : []
      for (const p of files) {
        if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
        if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
      }

      const session = String(args.session ?? '').trim()
      if (session && args.new_chat) {
        throw new Error('session 和 new_chat 不能同时用：session 指定一个会话，new_chat 开一个匿名会话，二选一')
      }

      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const result = await runScript(runtime, CHAT_MJS, {
        prompt,
        files,
        session: session || undefined,
        // 对话默认复用固定会话（保留上下文），与生图的 newChatPerTask 语义相反
        newChat: Boolean(args.new_chat),
        timeoutMs,
        cdpPort: config.cdpPort,
        appExe: config.appExe,
        projectName: config.projectName,
        reuseSession: config.reuseSession,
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
        session_id: result.sessionId ? String(result.sessionId) : undefined,
        session_name: result.sessionName ? String(result.sessionName) : undefined,
        renamed: Boolean(result.renamed),
        truncated: Boolean(result.truncated),
      }
    },
  })

  ctx.tools.register({
    name: 'doubao_new_chat',
    description: NEW_CHAT_DESCRIPTION,
    parameters: NEW_CHAT_PARAMETERS,
    output: NEW_CHAT_OUTPUT,
    async execute(args, exec) {
      const name = String(args.name ?? '').trim()
      if (!name) throw new Error('name 不能为空')

      const result = await runScript(runtime, NEW_CHAT_MJS, {
        name,
        cdpPort: config.cdpPort,
        appExe: config.appExe,
      }, {
        signal: exec.signal,
        timeoutMs: 60000,
        timeoutMessage: '新建豆包会话超时（>60s）',
        failLabel: '新建会话失败',
      })

      if (!result?.ok) throw new Error(result?.error || '新建豆包会话失败（无返回）')
      return {
        name: String(result.name ?? name),
        session_id: result.sessionId ? String(result.sessionId) : undefined,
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
      return result
    },
  })
}

export default { name, inject, apply }
