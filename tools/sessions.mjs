#!/usr/bin/env node
/**
 * 列出豆包侧边栏里的会话（id / 标题 / 映射表里的名字）。
 *
 * 插件走子进程调它，也可手动用：
 *   node tools/sessions.mjs
 *   node tools/sessions.mjs --json
 *
 * 只覆盖豆包界面当前渲染出来的会话：折叠的分组、需要滚动才加载的更早会话不在里面。
 */
import { DoubaoBridge, DEFAULT_APP_EXE, DEFAULT_CDP_PORT } from '../lib/bridge.mjs'

const argv = process.argv.slice(2)
const opts = { cdp: DEFAULT_CDP_PORT, exe: DEFAULT_APP_EXE, json: false }

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--cdp': opts.cdp = Number(argv[++i]); break
    case '--exe': opts.exe = argv[++i]; break
    case '--json': opts.json = true; break
    // 插件统一用 `--stdin-json --json` 调脚本；这个工具没有参数，读了就够
    case '--stdin-json': opts.stdinJson = true; break
    case '-h': case '--help':
      console.log('用法: node tools/sessions.mjs [--json]')
      console.log('  列出豆包侧边栏里的会话 id、标题，以及映射表里登记过的名字')
      process.exit(0)
    default:
      if (a.startsWith('--')) throw new Error('未知参数: ' + a)
      throw new Error('这个脚本不接受位置参数: ' + a)
  }
}

const bridge = new DoubaoBridge({
  port: Number(opts.cdp) || DEFAULT_CDP_PORT,
  appExe: opts.exe || DEFAULT_APP_EXE,
})

try {
  await bridge.connect()
  const sessions = bridge.annotateSessionNames(await bridge.listSessions())
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, count: sessions.length, sessions }, null, 2))
  } else if (!sessions.length) {
    console.error('侧边栏里没找到会话（豆包可能没打开聊天页，或列表还没加载）')
  } else {
    for (const s of sessions) {
      const mark = s.active ? '*' : ' '
      const alias = s.name ? `  [${s.name}]` : ''
      console.log(`${mark} ${s.id}  ${s.title}${alias}`)
    }
    console.log(`\n共 ${sessions.length} 个（* 为当前会话）`)
  }
  process.exitCode = 0
} catch (e) {
  if (opts.json) console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2))
  else console.error(String(e?.message || e))
  process.exitCode = 1
} finally {
  bridge.close()
}
