#!/usr/bin/env node
/**
 * 新建一个命名会话（插件走子进程调它，也可手动用）。
 *
 * 豆包要等第一条消息发出后才会生成 conversation id，所以这里只负责
 * 「开一个空白对话 + 把名字登记为待绑定」，返回的 sessionId 是 null。
 * 第一次用这个名字发消息时，chat.mjs 会绑定真实 id 并改掉豆包界面里的标题。
 *
 * 用法：
 *   node tools/new-chat.mjs 日报
 *   echo '{"name":"日报"}' | node tools/new-chat.mjs --stdin-json --json
 *
 * 参数：
 *   --name <text>    会话名称（也可作为位置参数）
 *   --cdp <port>     CDP 端口（默认 9225）
 *   --exe <path>     豆包主程序路径
 *   --stdin-json     从 stdin 读 JSON 请求
 *   --json           输出 JSON
 */
import { DoubaoBridge, DEFAULT_APP_EXE, DEFAULT_CDP_PORT } from '../lib/bridge.mjs'

const argv = process.argv.slice(2)
const positional = []
const opts = { cdp: DEFAULT_CDP_PORT, exe: DEFAULT_APP_EXE, json: false, stdinJson: false }

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--name': opts.name = argv[++i]; break
    case '--cdp': opts.cdp = Number(argv[++i]); break
    case '--exe': opts.exe = argv[++i]; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help':
      console.log('用法: node tools/new-chat.mjs <会话名称> [--json]')
      console.log('   或: echo \'{"name":"日报"}\' | node tools/new-chat.mjs --stdin-json --json')
      process.exit(0)
    default:
      if (a.startsWith('--')) throw new Error('未知参数: ' + a)
      positional.push(a)
  }
}

let req = {
  name: opts.name || positional.join(' '),
  cdpPort: opts.cdp,
  appExe: opts.exe,
}

if (opts.stdinJson) {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw) {
    const j = JSON.parse(raw)
    req = {
      name: j.name ?? req.name,
      cdpPort: j.cdpPort ?? req.cdpPort,
      appExe: j.appExe ?? req.appExe,
    }
  }
}

if (!req.name || !String(req.name).trim()) {
  const msg = '缺少会话名称'
  if (opts.json) console.log(JSON.stringify({ ok: false, error: msg }))
  else console.error(msg + '。用法: node tools/new-chat.mjs <会话名称>')
  process.exit(2)
}

const bridge = new DoubaoBridge({
  port: Number(req.cdpPort) || DEFAULT_CDP_PORT,
  appExe: req.appExe || DEFAULT_APP_EXE,
})

try {
  await bridge.connect()
  const r = await bridge.newChatNamed(String(req.name))
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, name: r.name, sessionId: r.sessionId }, null, 2))
  } else {
    console.error(`[会话] 已新建「${r.name}」，首次发消息后才会生成 id`)
    console.log(r.name)
  }
  process.exitCode = 0
} catch (e) {
  if (opts.json) console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2))
  else console.error(String(e?.message || e))
  process.exitCode = 1
} finally {
  await bridge.close?.().catch?.(() => {})
}
