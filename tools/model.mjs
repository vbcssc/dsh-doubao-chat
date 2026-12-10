#!/usr/bin/env node
/**
 * 读豆包当前可选的模型，或切换模型／工作模式。
 *
 * 插件走子进程调它，也可手动用：
 *   node tools/model.mjs --json
 *   node tools/model.mjs --json --model "DeepSeek V4.1 Flash"
 *   node tools/model.mjs --json --mode 本地电脑
 *
 * 模型只在「工作任务」模式（本地电脑／云电脑）下才有完整列表；「对话」模式只有快速／专家。
 */
import { DoubaoBridge, DEFAULT_APP_EXE, DEFAULT_CDP_PORT } from '../lib/bridge.mjs'

const argv = process.argv.slice(2)
const opts = { cdp: DEFAULT_CDP_PORT, exe: DEFAULT_APP_EXE, json: false, stdinJson: false, model: '', mode: '', allowWorkMode: true }

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--cdp': opts.cdp = Number(argv[++i]); break
    case '--exe': opts.exe = argv[++i]; break
    case '--model': opts.model = argv[++i] || ''; break
    case '--mode': opts.mode = argv[++i] || ''; break
    case '--json': opts.json = true; break
    case '--stdin-json': opts.stdinJson = true; break
    case '-h': case '--help':
      console.log('用法: node tools/model.mjs [--json] [--mode <模式>] [--model <模型名>]')
      console.log('  不给参数：列出当前可选模型')
      console.log('  --mode   切换工作模式：对话 / 本地电脑 / 云电脑')
      console.log('  --model  切换模型，名称可只给前缀')
      process.exit(0)
    default:
      if (a.startsWith('--')) throw new Error('未知参数: ' + a)
      throw new Error('这个脚本不接受位置参数: ' + a)
  }
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) { console.error('失败: ' + obj.error); return }
  console.log('模式: ' + (obj.mode || '(未知)'))
  console.log('当前模型: ' + (obj.current || '(未知)'))
  if (obj.items?.length) {
    console.log('可选 ' + obj.items.length + ' 个:')
    for (const it of obj.items) console.log('  - ' + it.name + (it.price ? '  ' + it.price : ''))
  }
}

const bridge = new DoubaoBridge({ cdpPort: opts.cdp, appExe: opts.exe })

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    if (j.mode) opts.mode = String(j.mode)
    if (j.model) opts.model = String(j.model)
    if (j.allowWorkMode !== undefined) opts.allowWorkMode = Boolean(j.allowWorkMode)
  }

  await bridge.connect()
  let mode = (await bridge.modeButton())?.current || ''
  let switchedMode = ''

  if (!opts.allowWorkMode && opts.mode && opts.mode !== '对话') {
    throw new Error(`「${opts.mode}」模式已在插件配置里禁用（allowWorkMode: false）`)
  }
  if (opts.mode) {
    switchedMode = await bridge.setMode(opts.mode)
    mode = switchedMode || mode
  }

  let current = ''
  if (opts.model) current = await bridge.setModel(opts.model)
  if (opts.mode || opts.model) {
    // 记住这次的选择：新开对话会重载页面，不记的话下次又掉回默认
    await bridge.writeModelPref({ mode, model: current })
  }

  const list = await bridge.listModels()
  out({
    ok: true,
    mode: mode || '',
    current: current || list?.current || '',
    ...(switchedMode ? { switchedMode } : {}),
    items: list?.items || [],
  })
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge.close()
}
