/**
 * 豆包 CDP 桥 —— 把本机「豆包」桌面客户端当成一台可编程的生图机器。
 *
 * 原理：豆包客户端是 Electron 应用（Chromium 147）。用
 *   Doubao.exe --remote-debugging-port=9225
 * 启动后，它会在 127.0.0.1:9225 暴露 Chrome DevTools Protocol。
 * 本模块通过 CDP 操作聊天页（chrome://doubao-chat/chat）：
 *   1. 开新对话（不污染用户正在聊的会话）
 *   2. 在 ProseMirror 输入框里打字并回车发送
 *   3. 轮询 DOM，等新生成的图片 URL 出现
 *   4. 挑出 CDN 上「cgen 版本」的 URL —— 实测该版本是**无水印**的原图
 *   5. 下载到本地
 *
 * 水印说明（2026-10 实测，豆包 2.32.5）：
 *   - 同一张图在 CDN 上有多个 URL 变体：
 *       ~tplv-...-cthumb_lwm3:<b64>.png   → 384x216 缩略图，右下角烧了「豆包 AI生成」
 *       ~tplv-...-cgen_wm0_hflow:<b64>.png → 2848x1600 原图，**无水印**
 *   - 所以「去水印」不需要图像修复：直接取 cgen URL 即可，成本 0。
 *   - 若某天 cgen 也带水印，再走上层的本地兜底（见 utils）。
 *
 * 这就是「便宜的办法」：不花钱、不糊图、不猜。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 豆包的默认安装位置（含 launcher 与主程序）。 */
export const DEFAULT_APP_EXE = 'D:\\Doubao\\app\\Doubao.exe'
export const DEFAULT_CDP_PORT = 9225
export const CHAT_URL_MARK = 'doubao-chat/chat'

/**
 * DSH 在豆包里单独开的「项目」（= 分类文件夹）。
 * 每张图都在这个项目里新开对话，用户自己的对话列表就不会被一堆生图任务刷屏。
 */
export const DEFAULT_PROJECT_NAME = 'DSH 和豆包的秘密画室'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一个极简 CDP 客户端（只依赖 Node 内置全局 WebSocket）。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._listeners = new Map()
    this._closed = false
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) {
        // 事件（Page.fileChooserOpened 等）按方法名分发给订阅者
        const hs = this._listeners.get(msg.method)
        if (hs) {
          for (const h of [...hs]) {
            try { h(msg.params || {}) } catch { /* 监听器异常不能拖垮会话 */ }
          }
        }
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`)) : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件会兜底 */ })
  }

  /** 订阅一个 CDP 事件，返回取消订阅的函数。 */
  on(method, handler) {
    if (!this._listeners.has(method)) this._listeners.set(method, new Set())
    this._listeners.get(method).add(handler)
    return () => { this._listeners.get(method)?.delete(handler) }
  }

  /** 发一条 CDP 命令，返回 result。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 在页面里执行一段 JS，返回其值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 500))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

/** 打开一个 WebSocket（带超时）。 */
function openWebSocket(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('当前 Node 没有全局 WebSocket（需要 Node ≥ 22），无法连 CDP'))
      return
    }
    const ws = new WebSocket(url)
    const timer = setTimeout(() => { try { ws.close() } catch {} ; reject(new Error('连接 CDP 超时: ' + url)) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 CDP 失败: ' + url)) })
  })
}

/** 探测 CDP 是否已就绪。 */
export async function isCdpAlive(port = DEFAULT_CDP_PORT, timeoutMs = 1500) {
  try {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), timeoutMs)
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ac.signal })
    clearTimeout(t)
    return res.ok
  } catch { return false }
}

/** 列出所有 CDP target。 */
export async function listTargets(port = DEFAULT_CDP_PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  if (!res.ok) throw new Error(`CDP /json/list 返回 ${res.status}`)
  return res.json()
}

/** 用带调试端口的方式拉起豆包（不接管已有进程）。 */
export function launchDoubao({ exe = DEFAULT_APP_EXE, port = DEFAULT_CDP_PORT } = {}) {
  if (!fs.existsSync(exe)) throw new Error(`找不到豆包主程序：${exe}\n请在插件设置里配置 doubaoAppExe`)
  const child = spawn(exe, [`--remote-debugging-port=${port}`], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()
}

/** 豆包进程是否已经在跑（Windows）。用来区分「没开」和「开了但没调试端口」。 */
export function isDoubaoProcessRunning() {
  if (process.platform !== 'win32') return false
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq Doubao.exe" /NH', {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    })
    return /Doubao\.exe/i.test(out)
  } catch { return false }
}

/** 等到 CDP 可用（或超时）。 */
export async function waitForCdp(port = DEFAULT_CDP_PORT, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isCdpAlive(port)) return true
    await sleep(700)
  }
  return false
}

/** 从 URL 列表里挑出「无水印原图」候选。 */
export function pickBestImageUrls(urls) {
  const gen = [...new Set(urls.filter((u) => typeof u === 'string' && u.includes('rc_gen_image')))]
  if (gen.length === 0) return []
  // cgen = 生成图原图；实测无水印
  const cgen = gen.filter((u) => u.includes('cgen_'))
  if (cgen.length) return cgen
  // 退一步：非缩略图
  const nonThumb = gen.filter((u) => !u.includes('cthumb'))
  return nonThumb.length ? nonThumb : gen
}

/** 用图片路径（rc_gen_image/<hash>.<ext>）做去重键，忽略签名参数。 */
export function imageKey(url) {
  try {
    const m = String(url).match(/rc_gen_image\/([^~?]+)/)
    return m ? m[1] : String(url).slice(0, 200)
  } catch { return String(url).slice(0, 200) }
}

/** 下载图片到本地，返回 { file, bytes }。扩展名按响应头的真实格式纠正（豆包 CDN 会返回 webp）。 */
export async function downloadImage(url, filePath, { referer = 'https://www.doubao.com/', timeoutMs = 60000 } = {}) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  let res
  try {
    res = await fetch(url, {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
        Referer: referer,
      },
    })
  } finally { clearTimeout(t) }
  if (!res.ok) throw new Error(`下载图片失败 HTTP ${res.status}: ${url.slice(0, 160)}`)
  const buf = Buffer.from(await res.arrayBuffer())
  // URL 里的后缀（.jpeg~tplv-xxx.webp）不可靠，以 content-type 为准
  const ct = String(res.headers.get('content-type') || '').toLowerCase()
  let real = filePath
  const wantExt = ct.includes('webp') ? '.webp' : (ct.includes('jpeg') || ct.includes('jpg')) ? '.jpg' : ct.includes('png') ? '.png' : ''
  if (wantExt && !filePath.toLowerCase().endsWith(wantExt)) {
    real = filePath.replace(/\.\w+$/, wantExt)
  }
  fs.mkdirSync(path.dirname(real), { recursive: true })
  fs.writeFileSync(real, buf)
  return { file: real, bytes: buf.length }
}

/**
 * 单实例锁：豆包只有一个界面，同一时刻只能跑一个生图任务。
 * 用文件锁 + 过期时间，避免两个 agent 同时抢输入框。
 */
export class FileLock {
  constructor(lockFile, staleMs = 15 * 60 * 1000) {
    this.lockFile = lockFile
    this.staleMs = staleMs
    this.held = false
  }
  async acquire({ waitMs = 10 * 60 * 1000, pollMs = 800 } = {}) {
    const deadline = Date.now() + waitMs
    for (;;) {
      try {
        fs.mkdirSync(path.dirname(this.lockFile), { recursive: true })
        fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' })
        this.held = true
        return true
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        // 过期锁清理
        try {
          const st = fs.statSync(this.lockFile)
          let stale = Date.now() - st.mtimeMs > this.staleMs
          if (!stale) {
            try {
              const j = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'))
              if (j?.at && Date.now() - j.at > this.staleMs) stale = true
              if (j?.pid === process.pid) stale = true
            } catch { stale = true }
          }
          if (stale) { fs.unlinkSync(this.lockFile); continue }
        } catch { /* 被别人先删了，重试 */ }
        if (Date.now() > deadline) throw new Error('豆包正在被另一个任务占用（等待超时）')
        await sleep(pollMs)
      }
    }
  }
  release() {
    if (!this.held) return
    this.held = false
    try { fs.unlinkSync(this.lockFile) } catch { /* ignore */ }
  }
}

/**
 * 豆包桥：一次 connect → 一次生成。
 * 用法：
 *   const b = new DoubaoBridge({ port })
 *   await b.generate({ prompt, outDir })
 */
export class DoubaoBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_CDP_PORT
    this.appExe = options.appExe ?? DEFAULT_APP_EXE
    this.autoLaunch = options.autoLaunch ?? true
    /** 项目名（归档用）：默认空 = 不归档。所有出图都在一个会话里，没有列表混乱问题 */
    this.projectName = typeof options.projectName === 'string'
      ? options.projectName.trim()
      : ''
    /** 复用同一个固定会话（默认 true）：所有出图都在一个对话里，不会把列表堆满 */
    this.reuseSession = options.reuseSession === undefined ? true : Boolean(options.reuseSession)
    this.session = null
  }

  /** 确保豆包进程带 CDP 端口在跑，并连上聊天页。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`豆包没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请先运行：\n  "${this.appExe}" --remote-debugging-port=${this.port}\n` +
          `或在插件设置里打开「自动启动豆包」。`)
      }
      // 豆包已经在普通模式下跑着：新实例不会抢到调试端口，先给出可操作的提示，
      // 别让调用方白等一分钟再超时。
      if (isDoubaoProcessRunning()) {
        throw new Error(
          '豆包正在运行，但没有开调试端口（不是插件启动的实例）。\n' +
          '请先完全退出豆包（托盘图标右键 → 退出，或在任务管理器结束 Doubao.exe），然后重试——\n' +
          `插件会用 "${this.appExe}" --remote-debugging-port=${this.port} 自动拉起它。`
        )
      }
      launchDoubao({ exe: this.appExe, port: this.port })
      const ok = await waitForCdp(this.port, launchTimeoutMs)
      if (!ok) throw new Error(`启动豆包后 ${launchTimeoutMs / 1000}s 内 CDP 仍不可用（端口 ${this.port}）。请确认豆包能正常启动并已登录。`)
    }
    const targets = await listTargets(this.port)
    const chat = targets.find((t) => (t.url || '').includes(CHAT_URL_MARK))
    if (!chat) throw new Error('连上了 CDP，但没找到豆包聊天页（chrome://doubao-chat/chat）。请确认豆包已登录并停在主界面。')
    const ws = await openWebSocket(chat.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, chat)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    return this.session
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 当前聊天页是否已登录（用 localStorage 的 has_login 标记判断）。 */
  /** 在页面坐标处点一下。菜单项用 el.click() 点不动，必须发真实鼠标事件。 */
  async clickAt(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.session.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
  }

  /** 按 Esc 关掉当前弹出的菜单。 */
  async closeMenu() {
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    })
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    })
    await sleep(300)
  }

  /** 模式选择按钮的位置与当前模式（对话／工作任务·本地电脑／工作任务·云电脑）。 */
  async modeButton() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('[data-testid="chat_input_action_mode"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, current: (el.textContent || '').trim() }
    })()`).catch(() => null)
  }

  /**
   * 切换输入框下方的工作模式。
   *
   * 三档：对话、工作任务·本地电脑、工作任务·云电脑。只有「工作任务」两档才有多模型可选；
   * 「对话」模式只有快速／专家两个。
   *
   * @returns 切换后的当前模式名。
   */
  async setMode(name) {
    const want = String(name || '').trim()
    if (!want) throw new Error('模式名不能为空')

    await this.closeMenu()
    await sleep(400)
    const btn = await this.modeButton()
    if (!btn) throw new Error('找不到模式选择按钮（chat_input_action_mode），豆包界面可能改版了')

    await this.clickAt(btn.x, btn.y)
    await sleep(1000)
    const raw = await this.session.evaluate(`(() => {
      const norm = (v) => (v || '').toLowerCase().replace(/[\\s]+/g, '')
      const target = norm(${JSON.stringify(want)})
      const ms = [...document.querySelectorAll('[role="menuitem"]')]
      const hit = ms.find((e) => {
        const n = norm(e.textContent || '')
        return n === target || n.includes(target)
      })
      if (!hit) {
        const names = ms.map((e) => (e.textContent || '').trim())
        return JSON.stringify({ ok: false, names })
      }
      const r = hit.getBoundingClientRect()
      return JSON.stringify({ ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 })
    })()`).catch(() => null)

    if (!raw) {
      await this.closeMenu()
      throw new Error('读取模式菜单失败')
    }
    const picked = JSON.parse(raw)
    if (!picked.ok) {
      await this.closeMenu()
      throw new Error(`菜单里没有「${want}」。可选：${(picked.names || []).join('、')}`)
    }

    await this.clickAt(picked.x, picked.y)
    await sleep(1500)
    const now = await this.modeButton()
    return now?.current || ''
  }

  /** 模型选择按钮的位置与当前选中项；没有这个按钮（「对话」模式）时返回 null。 */
  async modelButton() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('[data-testid="chat_input_action_model"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      // 按钮文字是「模型名」+「推理强度」两行。innerText 带换行、能分开，
      // 但元素不在视口内时它会返回空串，那时退回 textContent 并去掉结尾的强度字样。
      const text = (el.innerText || '').trim()
      const label = text
        ? text.split(String.fromCharCode(10))[0].trim()
        : (el.textContent || '').trim().replace(/(低|中|高)$/, '')
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, current: label }
    })()`).catch(() => null)
  }

  /**
   * 读出当前可选的模型。
   *
   * 模型选择只存在于「工作任务」模式；「对话」模式下按钮不存在，返回 null。
   * 每项第一行是模型名，第二行是计费倍率。
   */
  async listModels() {
    if (!(await this.modelButton())) return null

    // 菜单可能已经是开的（上一次调用留下的）；先按 Esc 关掉并等动画结束，
    // 再重新取一次坐标——按 Esc 期间按钮位置可能变。
    await this.closeMenu()
    await sleep(400)
    const btn = await this.modelButton()
    if (!btn) return null
    await this.clickAt(btn.x, btn.y)
    await sleep(1200)
    const raw = await this.session.evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].map((e) => {
        const lines = (e.innerText || '').split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean)
        // 「推理强度」是子菜单入口，不是模型
        if (!lines.length || /推理强度/.test(lines[0])) return null
        return { name: lines[0], price: lines[1] || '' }
      }).filter(Boolean)
      return JSON.stringify(items)
    })()`).catch(() => null)
    await this.closeMenu()
    return { current: btn.current, items: raw ? JSON.parse(raw) : [] }
  }

  /**
   * 切换模型。
   *
   * 名称比对忽略大小写和空格，允许只给前缀（「Kimi」会命中第一项 Kimi 开头的）。
   *
   * @returns 切换后的当前模型名。
   */
  async setModel(name) {
    const want = String(name || '').trim()
    if (!want) throw new Error('模型名不能为空')

    const btn = await this.modelButton()
    if (!btn) {
      throw new Error('当前没有模型选择按钮：模型只在「工作任务」模式下可选，'
        + '请先在输入框下方把模式切到「本地电脑」或「云电脑」')
    }

    await this.closeMenu()
    await this.clickAt(btn.x, btn.y)
    await sleep(900)
    const raw = await this.session.evaluate(`(() => {
      const norm = (v) => (v || '').toLowerCase().replace(/[\\s]+/g, '')
      const target = norm(${JSON.stringify(want)})
      const ms = [...document.querySelectorAll('[role="menuitem"]')]
      const hit = ms.find((e) => {
        const first = (e.innerText || '').split(String.fromCharCode(10))[0] || ''
        const n = norm(first)
        return n === target || n.startsWith(target)
      })
      if (!hit) {
        const names = ms.map((e) => ((e.innerText || '').split(String.fromCharCode(10))[0] || '').trim())
        return JSON.stringify({ ok: false, names })
      }
      const r = hit.getBoundingClientRect()
      return JSON.stringify({ ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 })
    })()`).catch(() => null)

    if (!raw) {
      await this.closeMenu()
      throw new Error('读取模型菜单失败')
    }
    const picked = JSON.parse(raw)
    if (!picked.ok) {
      await this.closeMenu()
      throw new Error(`菜单里没有「${want}」。可选：${(picked.names || []).join('、')}`)
    }

    await this.clickAt(picked.x, picked.y)
    await sleep(800)

    const now = await this.modelButton()
    const current = now?.current || ''
    if (current && !current.toLowerCase().replace(/[\\s]+/g, '').startsWith(want.toLowerCase().replace(/[\\s]+/g, ''))) {
      throw new Error(`切了但没生效：现在仍是「${current}」`)
    }
    return current
  }

  async isLoggedIn() {
    try {
      return await this.session.evaluate(`(() => { try { return localStorage.getItem('flow_web_has_login') === 'true' || /用户\\d+/.test(document.body.innerText) } catch { return null } })()`)
    } catch { return null }
  }

  /**
   * 开一个干净的新对话，返回是否确实到了「没有 conversation id」的聊天页。
   *
   * 用 `Page.navigate` 直接跳 `chrome://doubao-chat/chat`（这正是豆包「新对话」的地址），
   * 而不是去点侧边栏的「新对话」按钮。原因是点击这条路无法证明成功：
   * 按钮可能被弹层挡住、界面改版后选择器失效，而点击失败时 URL 根本不变——
   * 旧实现把「本来就是新对话」和「点击没生效」都当成成功返回，
   * 调用方于是继续往**旧会话**里发消息。
   * 实测复现：拦住按钮点击后 newChat() 仍返回 true，conversationId 停在原会话，
   * 白白轮询 20 秒，用户看到的就是「new_chat: true 却用了旧会话」。
   *
   * @returns {Promise<boolean>} 是否真的处在新建的空白对话里
   */
  async newChat() {
    // 已经站在空白新对话页而且输入框就绪，不用再导航（避免多一次整页重载）
    if ((await this.currentConversationId()) === null && await this.hasComposer()) return true

    await this.session.send('Page.navigate', { url: 'chrome://doubao-chat/chat' }).catch(() => {})
    for (let i = 0; i < 30; i++) {
      await sleep(400)
      if ((await this.currentConversationId()) === null && await this.hasComposer()) return true
    }
    return false
  }

  /** 输入框（ProseMirror）是否已渲染出来。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('div.tiptap.ProseMirror, [contenteditable="true"]')
      return !!(el && el.getBoundingClientRect().width > 0)
    })()`).catch(() => false)
  }

  /** 模型偏好文件：记下上次 doubao_model 选定的模式与模型。 */
  get modelPrefFile() {
    const home = process.env.USERPROFILE || process.env.HOME || '.'
    return path.join(home, '.dsh', 'doubao-model.json')
  }

  /** 读出上次设定的模式与模型；没有或读坏了都返回空对象。 */
  async readModelPref() {
    try {
      const raw = await fs.promises.readFile(this.modelPrefFile, 'utf8')
      const j = JSON.parse(raw)
      return { mode: j?.mode ? String(j.mode) : '', model: j?.model ? String(j.model) : '' }
    } catch {
      return { mode: '', model: '' }
    }
  }

  /** 记下当前选择，供下次新开对话时恢复。 */
  async writeModelPref(pref) {
    try {
      await fs.promises.mkdir(path.dirname(this.modelPrefFile), { recursive: true })
      await fs.promises.writeFile(this.modelPrefFile, JSON.stringify(pref), 'utf8')
    } catch {
      // 记不住不致命：下次新开对话掉回默认而已，不该让整次调用失败
    }
  }

  /** 固定会话记录文件（记住 DSH 出图专用对话的 id）。 */
  get sessionFile() {
    const home = process.env.USERPROFILE || process.env.HOME || '.'
    return path.join(home, '.dsh', 'doubao-session.json')
  }

  /** 当前页面对应的 conversation id。 */
  async currentConversationId() {
    const href = await this.session.evaluate('location.href').catch(() => '')
    const m = String(href || '').match(/\/chat\/(\d+)/)
    return m ? m[1] : null
  }

  /**
   * 列出侧边栏里的会话。
   *
   * 列表项自带 `data-conversation-id`，不用逐个点进去就能拿到 id。
   * 只覆盖豆包界面**当前渲染出来**的会话：折叠的分组、需要滚动才加载的更早会话不在里面。
   *
   * @returns {Promise<Array<{id: string, title: string, active: boolean}>>}
   */
  async listSessions() {
    if (!this.session) await this.connect()
    return await this.session.evaluate(`(() => {
      const NL = String.fromCharCode(10)
      const items = [...document.querySelectorAll('[data-testid="conversation-list-v2-item"]')]
      const out = []
      const seen = new Set()
      for (const el of items) {
        const id = el.getAttribute('data-conversation-id')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const title = (el.innerText || '').split(NL).map((x) => x.trim()).filter(Boolean)[0] || ''
        out.push({ id, title: title.slice(0, 120), active: el.getAttribute('data-conversation-active') === 'true' })
      }
      return out
    })()`).catch(() => [])
  }

  /**
   * 给会话列表补上映射表里的名字（名称 → id 的反查）。
   *
   * @param {Array<{id: string}>} sessions listSessions() 的结果
   * @returns {Array<{id: string, title: string, active: boolean, name: string|null}>}
   */
  annotateSessionNames(sessions) {
    const map = this.readSessionMap()
    const byId = {}
    for (const [name, rec] of Object.entries(map)) {
      if (rec && rec.id) byId[String(rec.id)] = name
    }
    return (sessions || []).map((s) => ({ ...s, name: byId[s.id] || null }))
  }

  async readSessionId() {
    try {
      const j = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'))
      return j && j.id ? String(j.id) : null
    } catch { return null }
  }

  async writeSessionId(id) {
    try {
      fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true })
      fs.writeFileSync(this.sessionFile, JSON.stringify({ id: String(id), at: new Date().toISOString() }, null, 2))
    } catch { /* 写不进去就算了，不影响出图 */ }
  }

  /** 命名会话的映射表文件（名称 → 豆包 conversation id）。 */
  get sessionsFile() {
    const home = process.env.USERPROFILE || process.env.HOME || '.'
    return path.join(home, '.dsh', 'doubao-sessions.json')
  }

  /** @returns {Record<string, {id: string|null, at: string}>} 名称 → 会话记录 */
  readSessionMap() {
    try {
      const j = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8'))
      return j && j.sessions && typeof j.sessions === 'object' ? j.sessions : {}
    } catch { return {} }
  }

  writeSessionMap(sessions) {
    try {
      fs.mkdirSync(path.dirname(this.sessionsFile), { recursive: true })
      fs.writeFileSync(this.sessionsFile, JSON.stringify({ sessions }, null, 2))
      return true
    } catch { return false }
  }

  /**
   * 把「会话名称或 conversation id」解析成目标。
   *
   * 先查映射表（名称优先，允许名称本身长得像数字）；查不到且是纯数字，
   * 就当成豆包原生 id 直接用；其余情况视为「尚未创建的名字」，
   * 由调用方在第一条消息发出、豆包生成 id 之后绑定。
   *
   * @param {string} ref 会话名称或 id
   * @returns {{name: string|null, id: string|null}|null}
   */
  resolveSessionRef(ref) {
    const key = String(ref || '').trim()
    if (!key) return null
    const sessions = this.readSessionMap()
    if (sessions[key]) return { name: key, id: sessions[key].id || null }
    if (/^\d{6,}$/.test(key)) return { name: null, id: key }
    return { name: key, id: null }
  }

  /** 把名称和真实 conversation id 绑定起来（首条消息发出后才有 id）。 */
  bindSessionName(name, id) {
    const key = String(name || '').trim()
    if (!key || !id) return false
    const sessions = this.readSessionMap()
    sessions[key] = { id: String(id), at: new Date().toISOString() }
    return this.writeSessionMap(sessions)
  }

  /** 等豆包把 conversation id 生成出来（发出第一条消息后 URL 才有 id）。 */
  async waitForConversationId(timeoutMs = 9000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const id = await this.currentConversationId()
      if (id) return id
      await sleep(300)
    }
    return null
  }

  /**
   * 把当前会话在豆包界面里的标题改成 name。
   *
   * 点会话头部的 [data-testid="editable_conversation_name"] 会弹出重命名对话框
   * （[data-testid="edit_conversation_dialog"]），里面有输入框和「确定」按钮。
   * 输入框是 React 受控组件：直接改 value 不会触发 onChange，必须用原生 setter
   * 再派发 input 事件；CDP 的 Input.insertText 在窗口失焦时不生效，不能依赖它。
   *
   * @param {string} name 目标标题
   * @returns {Promise<boolean>} 是否改成功（以标题文本最终等于目标值为准）
   */
  async renameConversation(name) {
    const want = String(name || '').trim()
    if (!want) return false

    const readTitle = `(() => {
      const el = document.querySelector('[data-testid="editable_conversation_name"]')
      return el ? (el.innerText || '').trim() : ''
    })()`
    if ((await this.session.evaluate(readTitle).catch(() => '')) === want) return true

    // 点标题打开重命名对话框
    const clicked = await this.session.evaluate(`(() => {
      const el = document.querySelector('[data-testid="editable_conversation_name"]')
      if (!el) return false
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return false
      el.click()
      return true
    })()`).catch(() => false)
    if (!clicked) return false

    let ready = false
    for (let i = 0; i < 20; i++) {
      await sleep(200)
      const has = await this.session
        .evaluate(`!!document.querySelector('[data-testid="edit_conversation_dialog_name_input"]')`)
        .catch(() => false)
      if (has) { ready = true; break }
    }
    if (!ready) return false

    // 失败时把对话框关掉，别把它留在用户界面上
    const dismiss = async () => {
      await this.session.evaluate(`(() => {
        const c = document.querySelector('[data-testid="edit_conversation_dialog_cancel_button"]')
        if (c) { c.click(); return true }
        return false
      })()`).catch(() => false)
    }

    const typed = await this.session.evaluate(`(() => {
      const inp = document.querySelector('[data-testid="edit_conversation_dialog_name_input"]')
      if (!inp) return false
      inp.focus()
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(inp, ${JSON.stringify(want)})
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      return inp.value === ${JSON.stringify(want)}
    })()`).catch(() => false)
    if (!typed) { await dismiss(); return false }

    await sleep(300)
    const confirmed = await this.session.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="edit_conversation_dialog_confirm_button"]')
      if (!btn) return false
      const r = btn.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return false
      btn.click()
      return true
    })()`).catch(() => false)
    if (!confirmed) { await dismiss(); return false }

    // 等对话框关掉再读回标题
    for (let i = 0; i < 20; i++) {
      await sleep(300)
      const open = await this.session
        .evaluate(`!!document.querySelector('[data-testid="edit_conversation_dialog"]')`)
        .catch(() => true)
      if (!open) break
    }
    // 标题是异步更新的：点完确定还会晚一点才渲染成新值，读一次就判会误报失败
    for (let i = 0; i < 12; i++) {
      if ((await this.session.evaluate(readTitle).catch(() => '')) === want) return true
      await sleep(250)
    }
    return false
  }

  /** 按 id 打开对话（直接 Page.navigate，比点侧边栏稳）。 */
  async openSessionById(id) {
    if (!id) return false
    const cur = await this.currentConversationId()
    if (cur === String(id)) return true
    const target = `chrome://doubao-chat/chat/${id}`
    await this.session.send('Page.navigate', { url: target }).catch(() => {})
    await sleep(2600)
    const now = await this.currentConversationId()
    if (now !== String(id)) return false
    return await this.waitForComposer(8000)
  }

  /**
   * 打开（或创建）固定的出图会话。
   *
   * 注意：豆包的新对话在**发出第一条消息后**才有 conversation id
   * （发消息前 URL 是 chrome://doubao-chat/chat，没有 id），
   * 所以这里只负责「导航到已保存的会话」或「开一个空白新对话」，
   * id 的落盘交给 generate/generateBatch 在 submit 之后做。
   * @returns {Promise<string|null>} 复用的会话 id（新开时为 null）
   */
  async ensureSession() {
    const saved = await this.readSessionId()
    if (saved && await this.openSessionById(saved)) return saved
    await this.exitProjectContext()
    if (!(await this.newChat())) {
      throw new Error('没能开新对话（豆包可能卡住或界面改版了）')
    }
    return null
  }

  /** 发完消息后把当前会话 id 记下来（下次就能直接跳回来）。 */
  async rememberSession() {
    if (!this.reuseSession) return null
    for (let i = 0; i < 12; i++) {
      const id = await this.currentConversationId()
      if (id) { await this.writeSessionId(id); return id }
      await sleep(400)
    }
    return null
  }

  /** 等输入框（ProseMirror）就绪。 */
  async waitForComposer(timeoutMs = 9000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ok = await this.session.evaluate(`(() => {
        const el = document.querySelector('div.tiptap.ProseMirror, [contenteditable="true"]')
        return !!(el && el.getBoundingClientRect().width > 0)
      })()`).catch(() => false)
      if (ok) return true
      await sleep(300)
    }
    return false
  }

  /** 在侧边栏里找项目行，返回它的位置；找不到返回 null。 */
  async findProjectRow() {
    return await this.session.evaluate(`(() => {
      const target = ${JSON.stringify(this.projectName)}
      const rows = [...document.querySelectorAll('[class*="project-row"]')]
      const row = rows.find((r) => (r.innerText || '').includes(target))
      if (!row) return null
      const b = row.getBoundingClientRect()
      if (b.width === 0) return null
      return { x: Math.round(b.left + 8), y: Math.round(b.top + b.height / 2), w: Math.round(b.width), h: Math.round(b.height) }
    })()`).catch(() => null)
  }

  /**
   * 确保豆包里存在 DSH 专属项目；没有就现场建一个。
   * 项目就是豆包侧边栏的「分类文件夹」——所有 DSH 发起的对话都往里塞。
   * @returns {Promise<boolean>} 项目是否就绪
   */
  async ensureProject() {
    if (await this.findProjectRow()) return true

    // hover「项目」分区，让「新建项目」按钮从 opacity-0 变成可点，然后点它
    const opened = await this.session.evaluate(`(() => {
      const h = [...document.querySelectorAll('div')].find((el) => el.getBoundingClientRect().width > 0 && (el.innerText || '').trim() === '项目')
      if (h) {
        const sec = h.closest('[role="button"]') || h.parentElement
        for (const t of ['mouseover', 'mouseenter', 'mousemove']) sec.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }))
      }
      const btn = document.querySelector('[aria-label="新建项目"]')
      if (btn) btn.click()
      return !!btn
    })()`)
    if (!opened) throw new Error('找不到「新建项目」按钮（豆包界面可能改版了）')
    await sleep(1400)

    const focused = await this.session.evaluate(`(() => {
      const vis = [...document.querySelectorAll('input, textarea')].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 40 && r.height > 16
      })
      const input = vis.find((el) => /项目名称|输入项目/i.test(el.getAttribute('placeholder') || '')) || vis[0]
      if (!input) return false
      input.focus()
      return true
    })()`)
    if (!focused) throw new Error('创建项目时没找到名称输入框（豆包界面可能改版了）')

    await this.session.send('Input.insertText', { text: this.projectName })
    await sleep(500)
    const created = await this.session.evaluate(`(() => {
      const btns = [...document.querySelectorAll('button')].filter((b) => {
        const r = b.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && (b.innerText || '').trim() === '创建'
      })
      if (!btns.length) return false
      btns[btns.length - 1].click()
      return true
    })()`)
    if (!created) throw new Error('创建项目时没找到「创建」按钮')
    await sleep(2200)
    return Boolean(await this.findProjectRow())
  }

  /**
   * 回到普通空间（点侧边栏「主对话」）。
   * 豆包一旦处于项目上下文里，连「新对话」也会继承项目的工作台流程，
   * 所以关掉项目隔离时要先把上下文退出来。
   */
  async exitProjectContext() {
    const clicked = await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('a,div,button')].find((x) => {
        const t = (x.innerText || '').trim()
        return t === '主对话' && x.getBoundingClientRect().width > 0
      })
      if (!el) return false
      el.click()
      return true
    })()`).catch(() => false)
    if (clicked) await sleep(1200)
    return clicked
  }

  /**
   * 模拟一次指针拖拽。豆包侧边栏用 dnd-kit（pointer 事件驱动），
   * 关键点：按下后要「立刻」移动超过 5px 激活阈值，否则会被识别成点击。
   */
  async dragByPointer(x1, y1, x2, y2) {
    const s = this.session
    const dx = x2 - x1
    const dy = y2 - y1
    const len = Math.hypot(dx, dy) || 1
    // 1) 先把鼠标挪到起点，触发 hover，让这一行进入稳定状态
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, button: 'none' })
    await sleep(220)
    // 2) 按下
    await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 })
    // 3) 第一跳直接 16px，越过 dnd-kit 的 distance 激活约束
    await s.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x1 + (dx / len) * 16),
      y: Math.round(y1 + (dy / len) * 16),
      button: 'left',
      buttons: 1,
    })
    await sleep(40)
    // 4) 快速走完剩下的路：拖太慢会触发 dnd-kit 的 auto-scroll，
    //    侧边栏一滚，项目行的落点就漂了。
    const steps = 8
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      await s.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(x1 + dx * t),
        y: Math.round(y1 + dy * t),
        button: 'left',
        buttons: 1,
      })
      await sleep(28)
    }
    // 5) 在目标上停一下再松手，给 drop 留出判定时间
    await sleep(420)
    await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(1800)
  }

  /** 等侧边栏布局静止（连续两次采样的对话行位置一致），刚出完图时很关键。 */
  async waitSidebarStable(timeoutMs = 7000) {
    const deadline = Date.now() + timeoutMs
    let prev = null
    while (Date.now() < deadline) {
      const sig = await this.session.evaluate(`(() => {
        const rows = [...document.querySelectorAll('[class*="conversation-item"]')].slice(0, 10)
        return rows.map((el) => {
          const r = el.getBoundingClientRect()
          return Math.round(r.top) + ':' + Math.round(r.height)
        }).join('|')
      })()`).catch(() => '')
      if (sig && sig === prev) return true
      prev = sig
      await sleep(320)
    }
    return false
  }

  /** 检查某个标题是不是已经在项目里、且不在「最近」里了。 */
  async isArchivedToProject(name) {
    const key = String(name).slice(0, 24)
    return await this.session.evaluate(`(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
      const key = ${JSON.stringify(key)}
      const headers = [...document.querySelectorAll('[class*="section-header"]')]
      const recent = headers.find((s) => clean(s.innerText) === '最近')
      const recentTop = recent ? recent.getBoundingClientRect().bottom : 1e9
      const proj = [...document.querySelectorAll('[class*="project-row"]')].find((r) => {
        const b = r.getBoundingClientRect()
        return b.width > 0 && (r.innerText || '').includes(${JSON.stringify(this.projectName)})
      })
      if (!proj) return false
      const projTop = proj.getBoundingClientRect().top
      let inProject = false
      let stillRecent = false
      for (const el of document.querySelectorAll('[class*="conversation-item"]')) {
        const r = el.getBoundingClientRect()
        if (!clean(el.innerText).includes(key)) continue
        if (r.top > projTop && r.top < recentTop) inProject = true
        else if (r.top >= recentTop) stillRecent = true
      }
      return inProject && !stillRecent
    })()`).catch(() => false)
  }

  /** 列出「最近」区里的对话标题（用来找出刚生成的那个）。 */
  async listRecentNames() {
    return await this.session.evaluate(`(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
      const headers = [...document.querySelectorAll('[class*="section-header"]')]
      const recent = headers.find((s) => clean(s.innerText) === '最近')
      const ry = recent ? recent.getBoundingClientRect().bottom : 0
      return [...document.querySelectorAll('[class*="conversation-item"]')]
        .filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.top > ry && clean(el.innerText)
        })
        .map((el) => clean(el.innerText).slice(0, 40))
    })()`).catch(() => [])
  }

  /**
   * 把「最近」里新出现的那个对话拖进 DSH 项目。
   *
   * 出图走普通对话（20 来秒），归档这一步靠拖拽（1 秒）。
   * 稳定性靠三件事：
   *   1. 拖之前等侧边栏布局静止（刚出完图时会插入新行、位置在变）
   *   2. 拖完校验「项目区有它 + 最近区没它」，不成立就重试（最多 3 次）
   *   3. 重试用 beforeNames 差集重新定位，不会越拖越偏
   *
   * @param {string[]} [beforeNames] 生成前的「最近」列表；用来精确找出这次新建的对话
   * @returns {Promise<string|null>} 被移动的对话标题
   */
  async moveLatestConversationToProject(beforeNames = []) {
    const before = new Set(beforeNames || [])

    // 1) 先等「刚生成的那条对话」真的出现在侧边栏里——它刚出来时列表还在长，
    //    此时去拖必然拖空。这一步比任何坐标校准都关键。
    let target = null
    for (let i = 0; i < 22; i++) {
      const names = await this.listRecentNames()
      const fresh = names.filter((n) => !before.has(n))
      if (fresh.length) { target = fresh[0]; break }
      await sleep(400)
    }
    if (!target) { console.error('[archive] 等不到新对话出现在「最近」'); return null }
    console.error('[archive] 目标对话:', target)

    // 2) 刚出完图界面还在刷新，先静一静；然后反复「拖最近区第一行 → 校验第一行变了」
    await sleep(2500)
    for (let attempt = 0; attempt < 4; attempt++) {
      await this.waitSidebarStable(attempt === 0 ? 4000 : 2500)
      // 源行贴到窗口底部（y > 700）时拖拽容易失手，先把它滚到视口中间
      const recentName = (await this.listRecentNames())[0] || ''
      if (recentName) {
        await this.session.evaluate(`(() => {
          const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
          const item = [...document.querySelectorAll('[class*="conversation-item"]')]
            .find((el) => clean(el.innerText).includes(${JSON.stringify(recentName.slice(0, 18))}))
          if (item) {
            const r = item.getBoundingClientRect()
            if (r.top > window.innerHeight * 0.82) item.scrollIntoView({ block: 'center' })
          }
          return true
        })()`).catch(() => {})
        await sleep(500)
      }
      const beforeFirst = (await this.listRecentNames())[0] || null
      const geo = await this.session.evaluate(`(() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
        const H = window.innerHeight
        const headers = [...document.querySelectorAll('[class*="section-header"]')]
        const recent = headers.find((s) => clean(s.innerText) === '最近')
        const ry = recent ? recent.getBoundingClientRect().bottom : 0
        const rows = [...document.querySelectorAll('[class*="conversation-item"]')].filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.top >= 0 && r.bottom <= H && clean(el.innerText)
        })
        const item = rows.filter((el) => el.getBoundingClientRect().top > ry)[0] || rows[0]
        const proj = [...document.querySelectorAll('[class*="project-row"]')].find((r) => {
          const b = r.getBoundingClientRect()
          return b.width > 0 && (r.innerText || '').includes(${JSON.stringify(this.projectName)})
        })
        if (!item || !proj) return { ok: false, hasItem: !!item, hasProj: !!proj }
        const ir = item.getBoundingClientRect()
        const pr = proj.getBoundingClientRect()
        return {
          ok: true,
          name: clean(item.innerText).slice(0, 40),
          src: { x: Math.round(ir.left + ir.width / 2), y: Math.round(ir.top + ir.height / 2) },
          // 落点压在项目行的名字区域（避开最左的展开箭头和右侧按钮）
          dst: { x: Math.round(pr.left + 70), y: Math.round(pr.top + pr.height / 2) },
        }
      })()`).catch(() => null)
      if (!geo?.ok) { console.error('[archive] 定位失败:', JSON.stringify(geo)); return null }
      console.error('[archive] 尝试', attempt + 1, 'src=', JSON.stringify(geo.src), 'dst=', JSON.stringify(geo.dst), 'name=', geo.name)
      const countBefore = (await this.listRecentNames()).length
      await this.dragByPointer(geo.src.x, geo.src.y, geo.dst.x, geo.dst.y)
      await sleep(1000)
      // 校验：最近区少了一行 = 这一行被拖走了。
      // 用「数量减少」而不是「第一行变了」——批量模式下可能有好几个同名对话，
      // 拖走第一个后第一行标题不变，用标题判断会误判失败。
      const countAfter = (await this.listRecentNames()).length
      const moved = countAfter < countBefore
      console.error('[archive] 结果:', moved, '| 最近区', countBefore, '->', countAfter)
      if (moved) return geo.name || beforeFirst
      await sleep(1200 + attempt * 600)
    }
    return null
  }

  /** 读当前对话的标题（页面标题去掉「- 豆包」后缀）。 */
  async getCurrentConversationTitle() {
    return await this.session.evaluate(`(() => (document.title || '').replace(/\\s*[-–—]\\s*豆包\\s*$/, '').trim())()`).catch(() => '')
  }

  /**
   * 按标题把「最近」里的某个对话拖进项目。
   *
   * 比差集法可靠：批量模式下对话是跑之前就建好的，标题又是异步生成的，
   * 差集经常找不到；而「当前打开的对话标题」一定是对的（跑完就在这个对话里）。
   * @param {string} title
   * @returns {Promise<string|null>}
   */
  async archiveConversationByTitle(title) {
    if (!title) return null
    const key = title.slice(0, 24)
    // 先点开它，让目标对话成为「当前项」——实测当前项拖拽成功率明显更高
    try {
      await this.session.evaluate(`(() => {
        const key = ${JSON.stringify(key)}
        const row = [...document.querySelectorAll('[class*="conversation-item"]')].find((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && (el.innerText || '').includes(key)
        })
        if (!row) return false
        const btn = row.querySelector('button') || row
        btn.click()
        return true
      })()`)
    } catch { /* 点不到就继续 */ }
    await sleep(1800)
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.waitSidebarStable(attempt === 0 ? 5000 : 3000)
      const geo = await this.session.evaluate(`(() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
        const key = ${JSON.stringify(key)}
        const H = window.innerHeight
        const rows = [...document.querySelectorAll('[class*="conversation-item"]')].filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.top >= 0 && r.bottom <= H && clean(el.innerText).includes(key)
        })
        const item = rows[0]
        const proj = [...document.querySelectorAll('[class*="project-row"]')].find((r) => {
          const b = r.getBoundingClientRect()
          return b.width > 0 && (r.innerText || '').includes(${JSON.stringify(this.projectName)})
        })
        if (!item || !proj) return { ok: false, hasItem: !!item, hasProj: !!proj }
        const ir = item.getBoundingClientRect()
        const pr = proj.getBoundingClientRect()
        return {
          ok: true,
          name: clean(item.innerText).slice(0, 40),
          src: { x: Math.round(ir.left + ir.width / 2), y: Math.round(ir.top + ir.height / 2) },
          dst: { x: Math.round(pr.left + 70), y: Math.round(pr.top + pr.height / 2) },
        }
      })()`).catch(() => null)
      if (!geo?.ok) { console.error('[archive] 按标题定位失败:', JSON.stringify(geo)); return null }
      const countBefore = (await this.listRecentNames()).length
      await this.dragByPointer(geo.src.x, geo.src.y, geo.dst.x, geo.dst.y)
      await sleep(1000)
      const countAfter = (await this.listRecentNames()).length
      const moved = countAfter < countBefore
      console.error('[archive] 按标题归档:', moved, '|', geo.name, '| 最近区', countBefore, '->', countAfter)
      if (moved) return geo.name || title
      await sleep(1200 + attempt * 600)
    }
    return null
  }


  /**
   * 清掉豆包侧边栏「草稿」区里没用的草稿（失败的任务会在那里堆残留）。
   * @param {{matchText?: string}} [opts] 只删包含该片段的草稿（防止误删用户自己的草稿）
   * @returns {Promise<number>} 删掉几条
   */
  async deleteDrafts(opts = {}) {
    const matchText = typeof opts.matchText === 'string' ? opts.matchText.trim() : ''
    let total = 0
    for (let round = 0; round < 5; round++) {
      const n = await this.session.evaluate(`(() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim()
        const match = ${JSON.stringify(matchText)}
        const headers = [...document.querySelectorAll('[class*="section-header"]')]
        const draft = headers.find((s) => clean(s.innerText) === '草稿')
        if (!draft) return 0
        const top = draft.getBoundingClientRect().bottom
        const next = headers.find((s) => {
          const t = clean(s.innerText)
          return (t === '置顶' || t === '项目' || t === '最近') && s.getBoundingClientRect().top > top
        })
        const limit = next ? next.getBoundingClientRect().top : top + 400
        const items = [...document.querySelectorAll('[class*="conversation-item"]')].filter((el) => {
          const r = el.getBoundingClientRect()
          if (!(r.width > 0 && r.top > top && r.top < limit)) return false
          if (match && !(el.innerText || '').includes(match)) return false
          return true
        })
        let n = 0
        for (const el of items) {
          const r = el.getBoundingClientRect()
          for (const t of ['mouseover', 'mouseenter', 'mousemove']) {
            el.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: r.left + 5, clientY: r.top + 5, view: window }))
          }
          const btn = el.querySelector('[aria-label="从对话列表删除"]')
          if (btn) { btn.click(); n++ }
        }
        return n
      })()`).catch(() => 0)
      total += n
      if (!n) break
      await sleep(900)
      // 可能的二次确认
      await this.session.evaluate(`(() => {
        const b = [...document.querySelectorAll('button')].find((x) => /^(删除|确认|确定)$/.test((x.innerText || '').trim()) && x.getBoundingClientRect().width > 0)
        if (b) b.click()
        return !!b
      })()`).catch(() => false)
      await sleep(600)
    }
    return total
  }

  /**
   * 在 DSH 专属项目里开新对话。
   * 对话会挂在项目下，用户的「最近」列表不会被一堆生图任务刷屏。
   * @returns {Promise<boolean>} 是否成功在项目内开了对话
   */
  async newChatInProject() {
    await this.ensureProject()
    // 先关掉可能残留的弹层/菜单，免得挡住点击
    for (const type of ['keyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
    }
    await sleep(300)
    const clicked = await this.session.evaluate(`(() => {
      const target = ${JSON.stringify(this.projectName)}
      const rows = [...document.querySelectorAll('[class*="project-row"]')]
      const row = rows.find((r) => (r.innerText || '').includes(target))
      if (!row) return { ok: false, reason: 'no-row' }
      const b = row.getBoundingClientRect()
      // 行内按钮默认 opacity-0 + pointer-events-none，先派发 hover 让它们可点
      for (const t of ['mouseover', 'mouseenter', 'mousemove']) {
        row.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: b.left + 8, clientY: b.top + 8, view: window }))
      }
      const btn = row.querySelector('[aria-label="新对话"]')
      if (!btn) return { ok: false, reason: 'no-new-chat-btn' }
      btn.click()
      return { ok: true }
    })()`)
    if (!clicked?.ok) {
      // 兜底：没有项目内按钮就退回普通新对话，至少别把图生成到别的会话里
      if (!(await this.newChat())) {
        throw new Error('没能新开对话，为避免把图生成到旧会话里已中止（豆包可能卡住或界面改版了）')
      }
      return false
    }
    await sleep(1800)
    return await this.waitForComposer()
  }

  /** 把文字写进输入框（先清空旧草稿）。 */
  async type(text) {
    const focused = await this.session.evaluate(`(() => {
      const el = document.querySelector('div.tiptap.ProseMirror, [contenteditable="true"]')
      if (!el) return { ok: false, reason: 'no-input' }
      el.focus()
      // 清空已有内容（草稿）
      try {
        const sel = window.getSelection()
        const range = document.createRange()
        range.selectNodeContents(el)
        sel.removeAllRanges()
        sel.addRange(range)
        document.execCommand('delete', false, null)
      } catch {}
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
      return { ok: true }
    })()`)
    if (!focused?.ok) throw new Error('找不到豆包输入框（可能页面结构变了，或豆包没停在聊天页）')
    // insertText 会触发 ProseMirror 的 beforeinput，比直接改 innerText 可靠
    await this.session.send('Input.insertText', { text })
    await sleep(500)
    return true
  }

  /**
   * 发送输入框里的内容。
   *
   * 优先点 `[data-testid="chat_input_send_button"]`：豆包对回车键的处理不总是「发送」，
   * 实测在部分状态下回车只会在 ProseMirror 里插入一个换行，消息根本没离开输入框，
   * 于是调用方一直等一个永远不会出现的回答。
   * 找不到按钮时才退回回车，并在发出后校验输入框是否真的被清空。
   * @returns {Promise<boolean>} 是否确实发出去了
   */
  async submit() {
    const cleared = `(() => {
      const el = document.querySelector('div.tiptap.ProseMirror, [contenteditable="true"]')
      if (!el) return true
      return !(el.innerText || '').trim()
    })()`

    const clicked = await this.session.evaluate(`(() => {
      const btn = document.querySelector('[data-testid="chat_input_send_button"]')
      if (!btn) return false
      const r = btn.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return false
      if (btn.getAttribute('disabled') !== null || btn.getAttribute('aria-disabled') === 'true') return false
      btn.click()
      return true
    })()`).catch(() => false)

    if (clicked) {
      await sleep(900)
      if (await this.session.evaluate(cleared).catch(() => false)) return true
    }

    // 兜底：回车
    for (const type of ['keyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      })
    }
    await sleep(900)
    return await this.session.evaluate(cleared).catch(() => true)
  }

  /** 读出页面上所有生成图 URL。 */
  async collectImageUrls() {
    return await this.session.evaluate(`(() => {
      const out = []
      for (const el of document.querySelectorAll('img')) {
        const u = el.currentSrc || el.src || ''
        if (u && u.includes('rc_gen_image')) out.push(u)
      }
      return out
    })()`)
  }

  /**
   * 等页面上的生成图数量稳定下来（会话历史异步渲染完再抓基线）。
   * 冷启动 / 刚跳回固定会话时，历史图片是分批挂进 DOM 的，数量会持续上涨；
   * 不等稳定就抓 beforeKeys，之后渲染出来的旧图会被误判成本次的新图
   * （v0.5.0 冷启动第一次出图偶尔抓到上一张图，就是这个原因）。
   */
  async waitForImagesStable({ quietMs = 1200, maxMs = 8000, pollMs = 400 } = {}) {
    const deadline = Date.now() + maxMs
    let prev = -1
    let stableSince = Date.now()
    while (Date.now() < deadline) {
      const n = (await this.collectImageUrls().catch(() => [])).length
      if (n !== prev) {
        prev = n
        stableSince = Date.now()
      } else if (Date.now() - stableSince >= quietMs) {
        return n
      }
      await sleep(pollMs)
    }
    return prev
  }

  /** 等生成完成：出现新的生成图 URL 且稳定下来。 */
  async waitForNewImages(beforeKeys, { timeoutMs = 180000, pollMs = 1500 } = {}) {
    const before = new Set(beforeKeys || [])
    const deadline = Date.now() + timeoutMs
    let last = []
    let lastText = ''
    while (Date.now() < deadline) {
      await sleep(pollMs)
      let urls = []
      try { urls = await this.collectImageUrls() } catch { continue }
      const fresh = urls.filter((u) => !before.has(imageKey(u)))
      last = urls
      try {
        lastText = await this.session.evaluate(`(document.body?.innerText || '').slice(-600)`)
      } catch { /* ignore */ }
      if (fresh.length > 0) {
        // 图片出现即视为生成完毕（豆包是生成完才挂图的）；
        // 「图片已生成」文案只是加分项——不同技能的文案不一样，不能只靠它。
        const hinted = /图片已生成|生成完成|已完成/.test(lastText || '')
        await sleep(hinted ? 700 : 1100)
        const urls2 = await this.collectImageUrls().catch(() => urls)
        const fresh2 = urls2.filter((u) => !before.has(imageKey(u)))
        if (fresh2.length > 0) {
          return {
            urls: pickBestImageUrls(fresh2),
            keys: [...new Set(fresh2.map(imageKey))],
            all: urls2,
            pageText: lastText,
          }
        }
        continue
      }
      // 出错提示提前结束
      if (/生成失败|无法生成|请稍后再试|额度不足|次数已用完/.test(lastText || '')) {
        return { urls: [], keys: [], all: last, pageText: lastText, error: (lastText || '').slice(-200) }
      }
    }
    const fresh = last.filter((u) => !before.has(imageKey(u)))
    return { urls: pickBestImageUrls(fresh), keys: [...new Set(fresh.map(imageKey))], all: last, pageText: lastText, timeout: true }
  }

  /** 点开一张生成图，让豆包把「原图 URL」挂进 DOM。 */
  async openPreviewForKey(key) {
    const ok = await this.session.evaluate(`(() => {
      const key = ${JSON.stringify(String(key))}
      const imgs = [...document.querySelectorAll('img')].filter((i) => (i.currentSrc || i.src || '').includes('rc_gen_image') && (i.currentSrc || i.src || '').includes(key))
      if (!imgs.length) return false
      const el = imgs[imgs.length - 1]
      try { el.scrollIntoView({ block: 'center' }) } catch {}
      const r = el.getBoundingClientRect()
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }))
      }
      return true
    })()`)
    return Boolean(ok)
  }

  /** 关掉图片预览面板（Esc 优先，兜底点关闭按钮）。 */
  async closePreview() {
    for (const type of ['keyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {})
    }
    await sleep(500)
    const still = await this.session.evaluate(`(() => {
      const btn = [...document.querySelectorAll('button,[role="button"]')].find((b) => {
        const t = (b.getAttribute('aria-label') || b.innerText || '').trim()
        return b.offsetParent && /^(关闭|close)$/i.test(t)
      })
      if (btn) { btn.click(); return 'clicked-close' }
      return 'no-close-button'
    })()`).catch(() => 'err')
    await sleep(400)
    return still
  }

  /**
   * 把缩略图 URL 升级成无水印原图 URL。
   * 豆包聊天流里默认只挂缩略图（cthumb = 带水印）；点开图片后才会挂 cgen（原图，无水印）。
   */
  async ensureOriginalUrls(keys) {
    if (!keys?.length) return []
    const current = await this.collectImageUrls()
    const have = current.filter((u) => u.includes('cgen_'))
    const haveKeys = new Set(have.map(imageKey))
    const missing = keys.filter((k) => !haveKeys.has(k))
    if (!missing.length) return have
    for (const k of missing) {
      const opened = await this.openPreviewForKey(k).catch(() => false)
      if (!opened) continue
      await sleep(2000)
      const urls = await this.collectImageUrls().catch(() => [])
      for (const u of urls) {
        if (u.includes('cgen_') && !have.includes(u)) have.push(u)
      }
      await this.closePreview().catch(() => {})
      await sleep(500)
    }
    return have
  }

  /** 当前输入区里挂着的附件卡片数量。 */
  async countAttachments() {
    // 只数输入框里的待发附件，排除历史消息里的卡片。
    // 同一会话里发过附件后，消息区会留着 attachment_file_item；把它算进来会让
    // 「上传前/上传后」两个计数都虚高，重复上传同一文件时判据永远不成立。
    return await this.session.evaluate(`(() => {
      const all = [...document.querySelectorAll('[data-testid="attachment_file_item"]')]
      return all.filter((el) => !el.closest('[data-testid="union_message"]')).length
    })()`).catch(() => 0)
  }

  /**
   * 把本地文件挂到聊天输入框（附件）。
   *
   * 豆包聊天页有两个隐藏的 `input[type=file]`：一个在输入区（收文档/表格/PPT/图片/音视频），
   * 一个在「上传」弹层里（额外收 py/java/js/ts/c/cpp 等代码文件）。
   * 所以不能盲取第一个——代码文件只有弹层那个收。这里按文件扩展名与 accept 的重合度挑。
   *
   * 传完等附件卡片出现：`[data-testid="attachment_file_item"]` 数量增加到期望值。
   * 卡片会显示「文件名 / 类型 · 大小」，渲染出来即代表文件已到服务端。
   *
   * @param {string[]} filePaths 本地绝对路径
   * @returns {Promise<number>} 实际挂上的附件数（增量；上传失败为 0）
   */
  /**
   * 「工作任务」模式下豆包执行动作前会弹权限确认（是否允许下载文件到系统目录等）。
   * 不点它，回答就卡在那里不动。
   *
   * @param {'allow'|'deny'} [choice] allow 点「允许一次」，deny 点「拒绝」。
   * @returns 是否找到并点击了按钮。
   */
  async approvePermission(choice = 'allow') {
    const want = choice === 'deny' ? '拒绝' : '允许一次'
    const btn = await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('button')].find((b) => {
        const t = (b.textContent || '').replace(String.fromCharCode(10), '').trim()
        return t === ${JSON.stringify(want)} && b.getBoundingClientRect().width > 0
      })
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`).catch(() => null)
    if (!btn) return false
    await this.clickAt(btn.x, btn.y)
    await sleep(600)
    return true
  }

  /** 当前是否有等待确认的权限请求。 */
  async hasPendingPermission() {
    return await this.session.evaluate(`(() => {
      return [...document.querySelectorAll('button')].some((b) => {
        const t = (b.textContent || '').replace(String.fromCharCode(10), '').trim()
        return (t === '允许一次' || t === '拒绝') && b.getBoundingClientRect().width > 0
      })
    })()`).catch(() => false)
  }

  /** 页面上有几个 input[type=file]。「工作任务」模式是 0，「对话」模式通常 2 个。 */
  async countFileInputs() {
    return await this.session.evaluate(`document.querySelectorAll('input[type="file"]').length`).catch(() => 0)
  }

  async attachFiles(filePaths) {
    if (!filePaths?.length) return 0
    for (const p of filePaths) {
      if (!fs.existsSync(p)) throw new Error('文件不存在: ' + p)
    }
    const exts = filePaths.map((p) => path.extname(p).toLowerCase())
    const before = await this.countAttachments()

    const doc = await this.session.send('DOM.getDocument', { depth: -1 })
    const q = await this.session.send('DOM.querySelectorAll', {
      nodeId: doc.root.nodeId,
      selector: 'input[type="file"]',
    })

    if (q.nodeIds?.length) {
      const idx = await this.session.evaluate(`(() => {
        const exts = ${JSON.stringify(exts)}
        const inputs = [...document.querySelectorAll('input[type="file"]')]
        let best = 0
        let bestScore = -1
        inputs.forEach((el, i) => {
          const acc = (el.getAttribute('accept') || '').toLowerCase()
          const score = acc ? exts.filter((e) => acc.includes(e)).length : 0
          if (score > bestScore) { bestScore = score; best = i }
        })
        return best
      })()`).catch(() => 0)
      const nodeId = q.nodeIds[idx] ?? q.nodeIds[0]
      await this.session.send('DOM.setFileInputFiles', { nodeId, files: filePaths })
    } else {
      // 「工作任务」模式下页面没有常驻的 input[type=file]：附件入口是输入框左边的 +，
      // 而它走 Electron 主进程的原生对话框，CDP 的 fileChooser 拦截收不到事件，
      // 也没法用 dispatchDragEvent 塞真实文件路径。
      // 实测可行的绕路：临时切到「对话」模式（那里有常驻 input）传完再切回来，
      // 附件会留在输入框里。
      const originalMode = (await this.modeButton())?.current || ''
      const switched = originalMode && originalMode !== '对话'
      if (switched) {
        await this.setMode('对话')
        for (let i = 0; i < 20; i++) {
          if (await this.countFileInputs()) break
          await sleep(300)
        }
      }
      try {
        const doc2 = await this.session.send('DOM.getDocument', { depth: -1 })
        const q2 = await this.session.send('DOM.querySelectorAll', {
          nodeId: doc2.root.nodeId,
          selector: 'input[type="file"]',
        })
        if (!q2.nodeIds?.length) {
          throw new Error('豆包里找不到文件上传入口：'
            + (switched ? '已尝试临时切到「对话」模式仍无 input，页面结构可能变了' : '页面结构可能变了'))
        }
        const idx2 = await this.session.evaluate(`(() => {
          const exts = ${JSON.stringify(exts)}
          const inputs = [...document.querySelectorAll('input[type="file"]')]
          let best = 0
          let bestScore = -1
          inputs.forEach((el, i) => {
            const acc = (el.getAttribute('accept') || '').toLowerCase()
            const score = acc ? exts.filter((e) => acc.includes(e)).length : 0
            if (score > bestScore) { bestScore = score; best = i }
          })
          return best
        })()`).catch(() => 0)
        await this.session.send('DOM.setFileInputFiles', {
          nodeId: q2.nodeIds[idx2] ?? q2.nodeIds[0],
          files: filePaths,
        })
      } finally {
        if (switched) await this.setMode(originalMode).catch(() => {})
      }
    }

    const want = before + filePaths.length
    for (let i = 0; i < 50; i++) {
      await sleep(400)
      if (await this.countAttachments() >= want) break
    }
    return Math.max(0, (await this.countAttachments()) - before)
  }

  /** 上传参考图（图生图用）。保留旧名，等同 attachFiles。 */
  async attachImages(filePaths) {
    return await this.attachFiles(filePaths)
  }

  /**
   * 生成一张图（或图生图）。
   * @param {object} req
   * @param {string} req.prompt 提示词
   * @param {string} [req.outDir] 输出目录
   * @param {string[]} [req.refImages] 参考图绝对路径（图生图）
   * @param {boolean} [req.newChat] 是否开新对话（默认 true）
   * @param {boolean} [req.archiveToProject] 出图后把对话拖进项目（默认 true，需 projectName 非空）
   * @param {number} [req.timeoutMs]
   * @returns {Promise<{files: string[], urls: string[], pageText: string}>}
   */
  async generate(req) {
    const {
      prompt,
      outDir,
      refImages = [],
      newChat = true,
      archiveToProject = true,
      timeoutMs = 180000,
      fileNamePrefix = 'doubao',
    } = req
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')

    if (!this.session) await this.connect()
    // 出图一律走普通对话（快）；默认复用同一个固定会话，避免把对话列表堆满
    if (newChat) {
      if (this.reuseSession) {
        await this.ensureSession()
      } else {
        await this.exitProjectContext()
        if (!(await this.newChat())) {
          throw new Error('没能新开对话，为避免把图生成到旧会话里已中止（豆包可能卡住或界面改版了）')
        }
      }
    }
    // 记下「最近」里已有的对话，出图后靠差集找出这次新建的那个再拖走
    const beforeRecent = this.projectName ? await this.listRecentNames() : []

    if (refImages.length) await this.attachImages(refImages)

    // 等会话历史渲染稳定再抓基线。刚冷启动、或刚 Page.navigate 跳回固定会话时，
    // 历史消息是异步挂上来的；抓早了，稍后才渲染出来的旧图会被当成「这次的新图」。
    await this.waitForImagesStable()

    const beforeKeys = (await this.collectImageUrls().catch(() => [])).map(imageKey)
    await this.type(prompt)
    await this.submit()
    // 发出第一条消息后才有 conversation id，这时候记下来，下次直接跳回来
    await this.rememberSession()

    // 提交后再采一次基线：豆包偶尔在发送之后才把历史消息渲染完，把这些「迟到的旧图」
    // 也并进基线。新图至少要十几秒才出现，这里不会把本次结果误伤掉。
    const baseline = new Set(beforeKeys)
    await sleep(1500)
    for (const u of await this.collectImageUrls().catch(() => [])) baseline.add(imageKey(u))

    const result = await this.waitForNewImages([...baseline], { timeoutMs })
    if (!result.urls.length) {
      throw new Error(
        '豆包没有返回图片。' +
        (result.error ? `页面提示：${result.error}` : result.timeout ? '等待超时。' : '') +
        `\n页面尾部文本：${String(result.pageText || '').slice(-300)}`
      )
    }

    // 聊天流里先出现的是带水印缩略图；点开图片拿无水印原图（cgen）。
    let urls = result.urls
    let resolution = 'thumb'
    try {
      const originals = await this.ensureOriginalUrls(result.keys)
      const keySet = new Set(result.keys)
      const matched = originals.filter((u) => keySet.has(imageKey(u)))
      if (matched.length) {
        urls = matched
        resolution = 'original'
      }
    } catch { /* 拿不到原图就退回缩略图，至少别让任务失败 */ }

    const dir = outDir || path.resolve(process.cwd(), 'doubao-images')
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const files = []
    let i = 0
    for (const url of urls) {
      const ext = /\.png/i.test(url) ? 'png' : (/\.jpe?g/i.test(url) ? 'jpg' : 'png')
      const file = path.join(dir, `${fileNamePrefix}-${stamp}-${++i}.${ext}`)
      try {
        const got = await downloadImage(url, file)
        files.push(got.file)
      } catch (e) {
        // 一张失败不影响其它
        if (i === 1) throw e
      }
    }
    if (!files.length) throw new Error('图片 URL 拿到了，但下载全部失败')

    // 出图完成后，把这次对话拖进 DSH 项目（普通对话出图 20 来秒，比项目工作台快 2~4 倍）
    let archived = null
    if (archiveToProject && this.projectName) {
      try {
        await this.ensureProject()
        archived = await this.moveLatestConversationToProject(beforeRecent)
      } catch { /* 归档失败不影响出图 */ }
    }
    return { files, urls, pageText: result.pageText || '', resolution, archived }
  }

  /**
   * 读会话里最后一条回答的纯文本及其完成状态。
   *
   * 为什么不用「回答条数增加」：豆包会**虚拟化卸载**滚出视口的旧消息，
   * 长会话里条数会不增反减（实测同一对话问答几轮后 from 4 掉到 3），
   * 用条数差集会永远等不到。改用「最后一条 assistant」判据。
   *
   * 为什么不要求「最后一条 union_message 是 assistant」：上传附件时，
   * 附件会作为独立的 user 消息排在回答之后（实测顺序为 附件 → 问题 → 回答 → 附件），
   * 那样要求会让 settled 永远为 false，调用方白等到超时。
   * 调用方用「文本与提问前不同」来区分新回答，所以这里只看 assistant 自身是否写完。
   *
   * 取文本只取 message_text_content，不能取整个 receive_message 容器：
   * 容器的 innerText 会混进「免费 / 今天 09:43」这类状态栏文字。
   *
   * @returns {Promise<{count: number, text: string, streaming: boolean, settled: boolean}|null>}
   */
  async readLastAnswer() {
    return await this.session.evaluate(`(() => {
      const unions = [...document.querySelectorAll('[data-testid="union_message"]')]
      const assistants = unions.filter((u) => u.querySelector('[data-testid="receive_message"]'))
      if (!assistants.length) return { count: 0, text: '', streaming: false, settled: false }
      const last = assistants[assistants.length - 1]
      const rec = last.querySelector('[data-testid="receive_message"]')
      const blocks = [...rec.querySelectorAll('[data-testid="message_text_content"]')]
      // 豆包的表格是富文本 <table>，包在一个 data-visual-line-ignore 的卡片里，
      // 卡片标题写着「表格」、旁边还有复制/下载按钮。直接取 innerText 会得到
      // 「表格」两个字加一串 Tab 分隔的行，拼文档时还原不出表格。
      // 这里把 table 转成 Markdown，并把整张卡片（含标题和按钮）换掉。
      const tableToMd = (t) => {
        const rows = [...t.rows].map((r) => [...r.cells].map((c) => (c.innerText || '').replace(/\\s+/g, ' ').trim()))
        if (!rows.length) return ''
        const cols = Math.max(...rows.map((r) => r.length))
        const norm = rows.map((r) => { const x = r.slice(); while (x.length < cols) x.push(''); return x })
        const head = norm[0]
        const out = ['| ' + head.join(' | ') + ' |', '| ' + head.map(() => '---').join(' | ') + ' |']
        for (const r of norm.slice(1)) out.push('| ' + r.join(' | ') + ' |')
        return out.join('\\n')
      }
      const blockText = (b) => {
        const clone = b.cloneNode(true)
        // 被要求「放进代码块」时，豆包不渲染富文本表格，内容在 <pre> 里是纯文本。
        // 语言标签在代码块容器的头部，所以连同容器一起换成内容，围栏也去掉 ——
        // 调用方拿到的是干净 Markdown，不是一段等宽代码。
        for (const pre of [...clone.querySelectorAll('pre')]) {
          const inner = (pre.textContent || '').replace(/\\n+$/, '')
          // 语言标签（bash / plaintext）挂在代码块容器里、不在 <pre> 内：
          // pre.textContent 不含它，所以必须把整个代码块容器换掉，否则标签会留在正文开头。
          const box = pre.closest('[class*="code-area"], [class*="code-block-element"]')
            || pre.closest('[class*="code-content"]') || pre
          box.replaceWith(document.createTextNode('\\n' + inner + '\\n'))
        }
        for (const w of [...clone.querySelectorAll('[data-visual-line-ignore]')]) {
          const t = w.querySelector('table')
          if (t) w.replaceWith(document.createTextNode('\\n' + tableToMd(t) + '\\n'))
          else w.remove()
        }
        for (const t of [...clone.querySelectorAll('table')]) {
          t.replaceWith(document.createTextNode('\\n' + tableToMd(t) + '\\n'))
        }
        // 豆包把每个段落放在独立的 DIV 里，但这些 DIV 的 display 不会让 innerText
        // 插换行，整篇会粘成一坨（实测 3116 字的回答只出现 4 个空行）。
        // 所以按直接子节点分段拼接：元素取 innerText，表格/代码块替换成的文本节点取原文。
        const parts = []
        for (const node of [...clone.childNodes]) {
          const s = node.nodeType === 3 ? (node.textContent || '') : (node.innerText || '')
          const v = s.trim()
          if (v) parts.push(v)
        }
        return parts.length ? parts.join('\\n\\n') : (clone.innerText || '')
      }
      const text = blocks.map(blockText).join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim()
      const streaming = blocks.some((b) => b.getAttribute('data-streaming') === 'true')
      // 刚挂进 DOM 的回答可能还没有文本块，那时不能算「已结束」
      const settled = blocks.length > 0 && !streaming && text.length > 0
      return { count: assistants.length, text, streaming, settled }
    })()`).catch(() => null)
  }

  /**
   * 把问题发给豆包并把它的文字回答取回来。
   *
   * 完成判据（实测，见 README 的「对话」一节）：
   *   1. 最后一条 assistant 至少有一段 message_text_content（刚挂上时可能是空的）
   *   2. 所有段的 data-streaming 都不是 "true"
   *   3. 文本与提问前不同，且连续 quietMs 没有变化
   * 单看 data-streaming 不够：新回答刚出现时还没有文本块，会被误判成「已完成」。
   *
   * @param {object} req
   * @param {string} req.prompt 问题
   * @param {string[]} [req.files] 要随问题上传的本地文件绝对路径（可选）
   * @param {string} [req.session] 会话名称或 conversation id；不给就新建一个匿名会话
   * @param {number} [req.timeoutMs] 等待上限
   * @returns {Promise<{answer: string, seconds: number, truncated?: boolean, attached?: number, sessionId?: string|null, sessionName?: string|null, renamed?: boolean}>}
   */
  async chat(req) {
    const { prompt, files = [], session, timeoutMs = 180000, formatHint = '', mode = '', model = '', allowWorkMode = true, wait = true } = req
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')

    if (!this.session) await this.connect()

    // 会话由 session 一个参数决定：
    //   给了名字或 id → 就在那个会话里问（名字没登记过就新建一个并把它当标题）
    //   没给（含 null / 空串） → 新开一个匿名会话
    let pendingName = null
    let targetId = null
    let sessionLabel = null
    if (session) {
      const target = this.resolveSessionRef(session)
      if (!target) throw new Error('session 不能为空')
      sessionLabel = target.name
      if (target.id) {
        if (!(await this.openSessionById(target.id))) {
          throw new Error(`打不开会话「${session}」（id ${target.id}）。豆包可能卡住，或该会话已被删除。`)
        }
        targetId = target.id
      } else {
        // 名字还没绑定 id：必须站在空白新对话上，否则消息会落进当前会话
        pendingName = target.name
        if ((await this.currentConversationId()) !== null) {
          await this.exitProjectContext()
          if (!(await this.newChat())) {
            throw new Error(`没能为会话「${pendingName}」开一个空白对话（豆包可能卡住或界面改版了）`)
          }
        }
      }
    } else {
      // 不给 session = 新会话，避免把问题灌进用户正在聊的会话里
      await this.exitProjectContext()
      const beforeId = await this.currentConversationId()
      const fresh = await this.newChat()
      const afterId = await this.currentConversationId()
      // 没换到新对话就中止：再往下走会把问题灌进旧会话，
      // 而且调用方看到的是「成功」，用户只发现上下文串了。
      if (!fresh || (afterId !== null && afterId === beforeId)) {
        throw new Error(
          `没能新开对话，已中止以保护旧会话（当前仍停在 ${afterId || beforeId || '未知会话'}）。\n` +
          `豆包可能卡住或界面改版了。可以重试；要接着某个会话问，就传 session。`,
        )
      }
    }
    // 和历史渲染赛跑：等最后一条回答稳定，别把上一轮的尾巴当成本次结果
    await this.waitForAnswersStable()

    // 新开对话会整页重载，工作模式和模型都掉回默认（对话 + 快速）。
    // 先按本次显式指定的、再按上次设过的顺序把它们摆回去，否则「设了 DeepSeek」
    // 下次调用又变成快速，用户看到的模型和实际用的不是一回事。
    const saved = await this.readModelPref()
    let wantMode = String(mode || '').trim() || String(saved.mode || '').trim()
    let wantModel = String(model || '').trim() || String(saved.model || '').trim()
    // 工作任务模式被禁用时，即使偏好里存着它也不要用：那是 agent 模式，
    // 读几个源码文件要几十分钟。直接落回「对话」，并且丢掉只存在于工作任务
    // 模式的外部模型（DeepSeek/GLM 等），免得每次调用都报一条无用的切换失败。
    if (!allowWorkMode) {
      wantMode = '对话'
      if (!['快速', '专家'].includes(wantModel)) wantModel = ''
    }
    // 刚重载完页面时这两个按钮还没渲染出来，直接调会静默失败。
    let modelWarning = ''
    if (wantMode || wantModel) {
      for (let i = 0; i < 20; i++) {
        if (await this.modeButton()) break
        await sleep(300)
      }
      if (wantMode) {
        try { await this.setMode(wantMode) } catch (e) { modelWarning += `切模式失败：${e?.message || e}；` }
      }
      if (wantModel) {
        try { await this.setModel(wantModel) } catch (e) { modelWarning += `切模型失败：${e?.message || e}；` }
      }
    }
    if (String(mode || '').trim() || String(model || '').trim()) {
      await this.writeModelPref({ mode: wantMode, model: wantModel })
    }

    // 先把附件挂上，再提问：豆包在发送时把输入框里的附件一并提交
    let attached = 0
    if (Array.isArray(files) && files.length) {
      attached = await this.attachFiles(files)
      if (!attached) {
        throw new Error(`文件没能挂到输入框：${files.join(', ')}\n` +
          `可能格式不被支持，或上传超时。豆包接受 PDF/Word/Excel/PPT/MD/TXT/图片/音视频等。`)
      }
    }

    const beforeText = (await this.readLastAnswer())?.text || ''
    const startedAt = Date.now()
    // 格式提示是插件加的，不出现在工具 schema 里，调用方看不到也管不着。
    // 放在问题前面，让豆包先看到约定再读正文。
    const body = String(formatHint || '').trim()
    await this.type(body ? `${body}\n\n${prompt}` : prompt)
    const sent = await this.submit()
    if (!sent) throw new Error('消息没能发出去：输入框里还留着内容。豆包界面可能改版了，或输入框被弹层挡住。')

    // 命名会话在这一步才拿到 id：豆包发出第一条消息后 URL 里才出现 conversation id。
    // 绑不上不影响已经把消息发出去的事实，所以只报出来，不抛错。
    let sessionId = targetId
    if (pendingName) {
      sessionId = await this.waitForConversationId()
      if (sessionId) this.bindSessionName(pendingName, sessionId)
    } else if (!sessionId) {
      // 匿名新会话：把豆包生成的 id 回填给调用方，否则以后没法再回到这个会话
      sessionId = await this.waitForConversationId()
    }

    // 改标题要等回答写完再做：回答还在流式输出时页面一直重排，
    // 点头部标题、等弹窗这些操作容易被挤掉。
    const finish = async (answer, truncated) => {
      const renamed = pendingName ? await this.renameConversation(pendingName) : false
      // 回传实际生效的模式与模型：调用方没法从界面确认，而「设了什么」和「真用了什么」
      // 在重载丢状态那类 bug 下会不一致，不报出来就查不了。
      const usedMode = (await this.modeButton())?.current || ''
      const usedModel = (await this.modelButton())?.current || ''
      return {
        answer,
        seconds: (Date.now() - startedAt) / 1000,
        attached,
        sessionId,
        sessionName: sessionLabel,
        renamed,
        ...(usedMode ? { mode: usedMode } : {}),
        ...(usedModel ? { model: usedModel } : {}),
        ...(modelWarning ? { modelWarning } : {}),
        ...(truncated ? { truncated: true } : {}),
      }
    }

    // 不等回答：把会话 id 交回去，调用方稍后用 readSessionAnswer 取结果
    if (!wait) {
      const usedMode = (await this.modeButton())?.current || ''
      const usedModel = (await this.modelButton())?.current || ''
      return {
        answer: '',
        pending: true,
        seconds: (Date.now() - startedAt) / 1000,
        attached,
        sessionId,
        sessionName: sessionLabel,
        ...(usedMode ? { mode: usedMode } : {}),
        ...(usedModel ? { model: usedModel } : {}),
      }
    }

    const deadline = startedAt + timeoutMs
    const quietMs = 1800
    let lastLen = -1
    let stableSince = null
    while (Date.now() < deadline) {
      await sleep(800)
      // 工作任务模式下豆包会先弹权限确认（下载文件、执行命令等），不点它就一直卡着。
      // 这是用户自己的客户端、自己的机器，调用方要的就是让它把活干完。
      if (await this.hasPendingPermission()) {
        await this.approvePermission('allow').catch(() => {})
      }
      const st = await this.readLastAnswer()
      if (!st || !st.settled) { stableSince = null; continue }
      // 文本没变说明还没轮到我这条问题的回答
      if (st.text === beforeText) { stableSince = null; continue }
      if (st.text.length !== lastLen) { lastLen = st.text.length; stableSince = Date.now(); continue }
      if (stableSince && Date.now() - stableSince >= quietMs) {
        return await finish(st.text, false)
      }
    }

    // 超时：把已经拿到的部分交回去，比直接失败有用
    const st = await this.readLastAnswer()
    if (st?.settled && st.text && st.text !== beforeText) {
      return await finish(st.text, true)
    }
    throw new Error(`等了 ${Math.round(timeoutMs / 1000)}s 豆包没有给出文字回答（可能卡在联网搜索或额度不足）`)
  }

  /** 等最后一条回答的文本稳定（历史消息是异步渲染的）。 */
  async waitForAnswersStable({ quietMs = 1000, maxMs = 8000, pollMs = 350 } = {}) {
    const deadline = Date.now() + maxMs
    let prev = null
    let stableSince = Date.now()
    while (Date.now() < deadline) {
      const t = (await this.readLastAnswer())?.text || ''
      if (t !== prev) { prev = t; stableSince = Date.now() }
      else if (Date.now() - stableSince >= quietMs) return t
      await sleep(pollMs)
    }
    return prev
  }

  /**
   * 批量出图：**同一个对话**里连续投多个 prompt，跑完归档一次。
   *
   * 为什么要这样：每张图都开新对话 + 归档，开销大（切对话 1.8s + 拖拽 5s×重试）。
   * 实测同对话连投不同主题不会串上下文（水彩猫 → 油画柴犬，各自独立），
   * 所以一次开一个对话、连投 4~6 张、最后拖一次，能省掉一大半操作。
   *
   * 注意：
   *   - 同批次里主题越接近越好（同一角色系列图反而更稳）
   *   - 长对话里抓图靠「生成前后的图集差集」，所以每张都重新采样 beforeKeys
   *
   * @param {object} req
   * @param {string[]} req.prompts 提示词数组
   * @param {string} [req.outDir]
   * @param {boolean} [req.archiveToProject] 跑完把整个对话拖进项目（默认 true）
   * @param {number} [req.timeoutMs] 单张等待上限
   * @returns {Promise<{items: Array, archived: string|null}>}
   */
  async generateBatch(req) {
    const {
      prompts = [],
      outDir,
      archiveToProject = true,
      timeoutMs = 180000,
      fileNamePrefix = 'doubao',
    } = req
    if (!Array.isArray(prompts) || !prompts.length) throw new Error('prompts 不能为空')
    const clean = prompts.map((p) => String(p ?? '').trim()).filter(Boolean)
    if (!clean.length) throw new Error('prompts 里没有有效内容')

    if (!this.session) await this.connect()
    if (this.reuseSession) {
      await this.ensureSession()
    } else {
      await this.exitProjectContext()
      if (!(await this.newChat())) {
        throw new Error('没能新开对话，为避免把图生成到旧会话里已中止（豆包可能卡住或界面改版了）')
      }
    }
    const beforeRecent = this.projectName ? await this.listRecentNames() : []

    const dir = outDir || path.resolve(process.cwd(), 'doubao-images')
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const items = []

    for (let idx = 0; idx < clean.length; idx++) {
      const prompt = clean[idx]
      const item = { index: idx, prompt, files: [], urls: [], error: null, ms: 0 }
      const t0 = Date.now()
      try {
        // 同上：先等已有图片稳定，避免把历史图当成这一张的新图
        await this.waitForImagesStable({ quietMs: 900, maxMs: 6000 })
        const beforeKeys = (await this.collectImageUrls().catch(() => [])).map(imageKey)
        await this.type(prompt)
        await this.submit()
        if (idx === 0) await this.rememberSession()
        const result = await this.waitForNewImages(beforeKeys, { timeoutMs })
        if (!result.urls.length) {
          item.error = result.error || (result.timeout ? '等待超时' : '没等到图片')
          // 额度用完时提前收工，不白跑后面的
          if (/额度|订阅|次数/.test(String(result.pageText || ''))) {
            item.error = '额度用完'
            items.push(item)
            for (let k = idx + 1; k < clean.length; k++) items.push({ index: k, prompt: clean[k], files: [], urls: [], error: '额度用完，未执行', ms: 0 })
            break
          }
          items.push(item)
          continue
        }
        // 缩略图 → 无水印原图
        let urls = result.urls
        try {
          const originals = await this.ensureOriginalUrls(result.keys)
          const keySet = new Set(result.keys)
          const matched = originals.filter((u) => keySet.has(imageKey(u)))
          if (matched.length) urls = matched
        } catch { /* 退回缩略图 */ }
        item.urls = urls
        let n = 0
        for (const url of urls) {
          const ext = /\.png/i.test(url) ? 'png' : (/\.jpe?g/i.test(url) ? 'jpg' : 'png')
          const file = path.join(dir, `${fileNamePrefix}-${stamp}-b${idx + 1}-${++n}.${ext}`)
          try {
            const got = await downloadImage(url, file)
            item.files.push(got.file)
          } catch { /* 单张下载失败不影响批次 */ }
        }
      } catch (e) {
        item.error = String(e?.message || e).slice(0, 300)
      }
      item.ms = Date.now() - t0
      items.push(item)
      await sleep(900) // 给下一轮留点喘息，别把输入框顶满
    }

    let archived = null
    if (archiveToProject && this.projectName) {
      try {
        await this.ensureProject()
        // 批量跑完就停在这次的新对话里，用「当前对话标题」定位最可靠
        await sleep(1500)
        const title = await this.getCurrentConversationTitle()
        archived = await this.archiveConversationByTitle(title)
      } catch { /* 归档失败不影响出图 */ }
    }
    return { items, archived }
  }

  /**
   * 打开指定会话，读出它最后一条回答。
   *
   * 配合 chat 的 wait: false 使用：先放手发出消息，过一会儿用会话 id 回来取。
   * 打开会话时回答可能还在流式输出，所以等到文本连续两次相同才算写完，
   * 否则会把半截答案当成完整答案交回去。
   * @param {string} sessionId 会话 id（chat 返回的 sessionId）
   * @param {{timeoutMs?: number}} [opts] 最多等多久
   */
  async readSessionAnswer(sessionId, { timeoutMs = 120000 } = {}) {
    if (!sessionId) throw new Error('读回答需要会话 id（上一次调用返回的 sessionId）')
    if (!this.session) await this.connect()
    if (!(await this.openSessionById(sessionId))) {
      throw new Error(`打不开会话 ${sessionId}：豆包可能卡住，或该会话已被删除。`)
    }
    const deadline = Date.now() + timeoutMs
    const quietMs = 1800
    let lastLen = -1
    let stableSince = null
    let last = null
    while (Date.now() < deadline) {
      const st = await this.readLastAnswer()
      if (st?.settled && st.text) {
        last = st
        if (st.text.length !== lastLen) {
          lastLen = st.text.length
          stableSince = Date.now()
        } else if (stableSince && Date.now() - stableSince >= quietMs) {
          return { answer: st.text, sessionId, pending: false }
        }
      }
      await sleep(800)
    }
    return { answer: last?.text || '', sessionId, pending: !last?.text }
  }
}
