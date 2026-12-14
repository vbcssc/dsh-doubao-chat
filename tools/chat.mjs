#!/usr/bin/env node
/**
 * 豆包对话 · 命令行入口（也用于自测）
 *
 * 用法一（位置参数）：
 *   node tools/chat.mjs "用一句话解释什么是水循环"
 *   node tools/chat.mjs "总结这份文档的要点" --file "C:\path\report.pdf"
 *   node tools/chat.mjs "继续展开第三点" --session 日报
 *
 * 用法二（JSON over stdin，插件调用这个，免去命令行转义问题）：
 *   echo '{"prompt":"...","files":["C:\\report.pdf"]}' | node tools/chat.mjs --stdin-json --json
 *
 * 参数：
 *   --prompt <text>  问题（也可作为位置参数）
 *   --file <path>    随问题上传的文件（可重复，支持 PDF/Word/Excel/PPT/MD/TXT/图片等）
 *   --cdp <port>     CDP 端口（默认 9225）
 *   --exe <path>     豆包主程序路径
 *   --project <name> 归档到的项目名（默认不归档）
 *   --session <name|id> 在指定会话里问（名称或 id）；不给就新开一个会话
 *   --format-hint <text>  发给豆包前附加的格式约定（默认不加）
 *   --no-format-hint      明确不加格式约定
 *   --timeout <ms>   等待超时（默认 180000）
 *   --stdin-json     从 stdin 读 JSON 请求
 *   --json           输出 JSON
 */
import { DoubaoBridge, DEFAULT_APP_EXE, DEFAULT_CDP_PORT } from '../lib/bridge.mjs'

const argv = process.argv.slice(2)
const positional = []
const opts = { cdp: DEFAULT_CDP_PORT, exe: DEFAULT_APP_EXE, reuseSession: true, timeout: 180000, json: false, stdinJson: false, files: [], formatHint: undefined }

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--prompt': opts.promptArg = argv[++i]; break
    case '--file': opts.files.push(argv[++i]); break
    case '--session': opts.session = argv[++i]; break
    case '--cdp': opts.cdp = Number(argv[++i]); break
    case '--exe': opts.exe = argv[++i]; break
    case '--project': opts.project = argv[++i]; break
    case '--keep-session': opts.reuseSession = false; break
    case '--format-hint': opts.formatHint = argv[++i]; break
    case '--no-format-hint': opts.formatHint = ''; break
    case '--timeout': opts.timeout = Number(argv[++i]); break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help':
      console.log('用法: node tools/chat.mjs "<问题>" [--session 名称或id] [--file 文件] [--json]')
      console.log('     不给 --session 就新开一个会话；给会话名/id 就在那个会话里问')
      console.log('   或: echo \'{"prompt":"...","session":"日报"}\' | node tools/chat.mjs --stdin-json --json')
      process.exit(0)
    default:
      if (a.startsWith('--')) throw new Error('未知参数: ' + a)
      positional.push(a)
  }
}

let req = {
  prompt: opts.promptArg || positional.join(' '),
  files: opts.files,
  session: opts.session,
  timeoutMs: opts.timeout,
  cdpPort: opts.cdp,
  appExe: opts.exe,
  projectName: opts.project,
  reuseSession: opts.reuseSession,
  formatHint: opts.formatHint,
}

if (opts.stdinJson) {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw) {
    const j = JSON.parse(raw)
    req = {
      prompt: j.prompt ?? req.prompt,
      files: j.files ?? j.file ?? req.files,
      session: j.session ?? req.session,
      timeoutMs: j.timeoutMs ?? req.timeoutMs,
      cdpPort: j.cdpPort ?? req.cdpPort,
      appExe: j.appExe ?? req.appExe,
      projectName: j.projectName ?? req.projectName,
      reuseSession: j.reuseSession ?? req.reuseSession,
      formatHint: j.formatHint ?? req.formatHint,
      mode: j.mode ?? req.mode ?? '',
      model: j.model ?? req.model ?? '',
      allowWorkMode: j.allowWorkMode === undefined ? true : Boolean(j.allowWorkMode),
      // 这两个不在上面那批「业务字段」里，但异步提交和只读取结果都要用
      action: j.action,
      wait: j.wait,
    }
  }
}

// read 模式只读已有会话，不需要 prompt
if (req.action !== 'read' && (!req.prompt || !String(req.prompt).trim())) {
  const msg = '缺少问题'
  if (opts.json) console.log(JSON.stringify({ ok: false, error: msg }))
  else console.error(msg + '。用法: node tools/chat.mjs "<问题>"')
  process.exit(2)
}

const bridge = new DoubaoBridge({
  port: Number(req.cdpPort) || DEFAULT_CDP_PORT,
  appExe: req.appExe || DEFAULT_APP_EXE,
  projectName: req.projectName,
  reuseSession: req.reuseSession,
})
const started = Date.now()
try {
  await bridge.connect()
  // read 模式：只打开会话读最后一条回答，不发送任何东西
  if (req.action === 'read') {
    const sid = req.session ? String(req.session) : ''
    if (!sid) throw new Error('read 需要 session（上一次调用返回的 sessionId）')
    const t0 = Date.now()
    const r = await bridge.readSessionAnswer(sid, { timeoutMs: Number(req.timeoutMs) || 120000 })
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, ms: Date.now() - t0, answer: r.answer, sessionId: r.sessionId, pending: Boolean(r.pending) }))
    } else {
      console.log(r.answer)
    }
    process.exitCode = 0
    await bridge.close?.()
    process.exit(0)
  }

  const res = await bridge.chat({
    prompt: String(req.prompt),
    files: Array.isArray(req.files) ? req.files.filter(Boolean) : [],
    session: req.session ? String(req.session) : undefined,
    timeoutMs: Number(req.timeoutMs) || 180000,
    formatHint: req.formatHint,
    mode: req.mode ? String(req.mode) : '',
    model: req.model ? String(req.model) : '',
    allowWorkMode: req.allowWorkMode !== false,
    wait: req.wait !== false,
  })
  const ms = Date.now() - started
  if (opts.json) {
    console.log(JSON.stringify({
      ok: true,
      ms,
      answer: res.answer,
      attached: res.attached || 0,
      sessionId: res.sessionId || null,
      sessionName: res.sessionName || null,
      mode: res.mode || null,
      model: res.model || null,
      modelWarning: res.modelWarning || null,
      renamed: Boolean(res.renamed),
      truncated: Boolean(res.truncated),
      pending: Boolean(res.pending),
    }, null, 2))
  } else {
    if (res.attached) console.error(`[附件] 已挂上 ${res.attached} 个文件`)
    if (res.sessionName) console.error(`[会话] ${res.sessionName}${res.renamed ? '（已重命名）' : '（标题未改成功）'}`)
    console.log(res.answer)
  }
  process.exitCode = 0
} catch (e) {
  if (opts.json) console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2))
  else console.error('❌ ' + (e?.message || e))
  process.exitCode = 1
} finally {
  bridge.close()
}
