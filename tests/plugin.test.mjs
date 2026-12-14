/**
 * 插件壳的离线测试：不启动豆包、不连 CDP，只验证
 *   1. 配置归一化
 *   2. apply() 能注册 doubao_paint / doubao_status
 *   3. 注册的工具定义符合 DSH 工具注册表的硬性形状
 *      （output.schema 是 object 根、output.render 是函数、parameters 是 object 根）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, resolveConfig, inject, name } from '../lib/index.js'
import { DoubaoBridge } from '../lib/bridge.mjs'

function fakeCtx() {
  const registered = []
  const ctx = {
    tools: {
      register(def) { registered.push(def); return () => {} },
    },
    workingDirectory: {
      async ensure() { return process.cwd() },
      async set() { return process.cwd() },
    },
  }
  return { ctx, registered }
}

test('包名与 inject 声明', () => {
  assert.equal(name, 'dsh-doubao-painter')
  assert.ok(inject.includes('tools'))
  assert.ok(inject.includes('workingDirectory'))
})

test('resolveConfig 给出稳定默认值', () => {
  const c = resolveConfig(undefined)
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, 9225)
  assert.equal(c.newChatPerTask, true)
  assert.equal(c.outSubdir, 'doubao-images')
  assert.equal(c.timeoutMs, 180000)
  assert.match(c.appExe, /Doubao\.exe$/i)

  const c2 = resolveConfig({ enabled: false, cdpPort: 9333, appExe: 'X:\\a.exe', timeoutMs: 1000, newChatPerTask: false, outSubdir: 'pics' })
  assert.equal(c2.enabled, false)
  assert.equal(c2.cdpPort, 9333)
  assert.equal(c2.appExe, 'X:\\a.exe')
  assert.equal(c2.timeoutMs, 1000)
  assert.equal(c2.newChatPerTask, false)
  assert.equal(c2.outSubdir, 'pics')
})

test('非法配置回落到默认值', () => {
  const c = resolveConfig({ cdpPort: 0, timeoutMs: -5, appExe: '   ' })
  assert.equal(c.cdpPort, 9225)
  assert.equal(c.timeoutMs, 180000)
  assert.match(c.appExe, /Doubao\.exe$/i)
})

test('disabled 时不注册任何工具', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(registered.length, 0)
})

test('apply 注册五个工具且形状合法', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const names = registered.map((d) => d.name)
  assert.deepEqual(names, ['doubao_paint', 'doubao_chat', 'doubao_model', 'doubao_sessions', 'doubao_status'])

  for (const def of registered) {
    assert.equal(typeof def.description, 'string')
    assert.ok(def.description.length > 10)
    assert.equal(def.parameters.type, 'object')
    assert.equal(def.parameters.additionalProperties, false)
    assert.equal(def.output.schema.type, 'object')
    assert.equal(typeof def.output.render, 'function')
    assert.equal(typeof def.execute, 'function')
  }

  const paint = registered.find((d) => d.name === 'doubao_paint')
  const paintBlocks = paint.output.render({}, { files: ['C:\\a.png'], urls: [], seconds: 1.2 })
  assert.ok(Array.isArray(paintBlocks))
  assert.equal(paintBlocks[0].type, 'text')
  assert.equal(typeof paintBlocks[0].text, 'string')

  const chat = registered.find((d) => d.name === 'doubao_chat')
  const chatBlocks = chat.output.render({}, { text: '水循环是……', seconds: 9.2, truncated: false })
  assert.ok(Array.isArray(chatBlocks))
  assert.equal(chatBlocks[0].type, 'text')
  assert.match(chatBlocks[0].text, /水循环/)
  // 截断时要能看出来
  const cut = chat.output.render({}, { text: '半截', seconds: 180, truncated: true })
  assert.match(cut[0].text, /截断/)
  // 带附件时在标题里报出数量
  const withFile = chat.output.render({}, { text: '读完了', seconds: 12, attached: 2 })
  assert.match(withFile[0].text, /2 个附件/)
})

test('doubao_chat 参数：可选 session/files/timeout_ms/wait/read', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const chat = registered.find((d) => d.name === 'doubao_chat')
  // prompt 不再是硬必需：read: true 只读会话、不发送任何东西
  assert.deepEqual(chat.parameters.required ?? [], [])
  assert.equal(chat.parameters.properties.prompt.type, 'string')
  assert.equal(chat.parameters.properties.timeout_ms.type, 'number')
  assert.equal(chat.parameters.properties.files.type, 'array')
  assert.equal(chat.parameters.properties.files.items.type, 'string')
  assert.equal(chat.parameters.properties.wait.type, 'boolean')
  assert.equal(chat.parameters.properties.read.type, 'boolean')
})

test('doubao_chat 拒绝空 prompt', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const chat = registered.find((d) => d.name === 'doubao_chat')
  const exec = { agent: {}, signal: new AbortController().signal }
  await assert.rejects(() => chat.execute({ prompt: '   ' }, exec), /prompt 不能为空/)
  await assert.rejects(() => chat.execute({}, exec), /prompt 不能为空/)
})

test('doubao_chat 拒绝相对路径与不存在的文件', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const chat = registered.find((d) => d.name === 'doubao_chat')
  const exec = { agent: {}, signal: new AbortController().signal }
  await assert.rejects(
    () => chat.execute({ prompt: 'x', files: ['relative.pdf'] }, exec),
    /绝对路径/,
  )
  await assert.rejects(
    () => chat.execute({ prompt: 'x', files: ['C:\\definitely-not-here\\nope.pdf'] }, exec),
    /文件不存在/,
  )
})

test('doubao_paint 参数必填 prompt', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const paint = registered.find((d) => d.name === 'doubao_paint')
  assert.ok(paint.parameters.properties.prompt, '要有 prompt 参数')
  assert.ok(paint.parameters.properties.prompts, '要有批量 prompts 参数')
  assert.equal(paint.parameters.properties.prompt.type, 'string')
  assert.equal(paint.parameters.properties.ref_images.type, 'array')
  assert.equal(paint.parameters.properties.ref_images.items.type, 'string')
})

test('doubao_paint 拒绝空 prompt 与相对路径参考图', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const paint = registered.find((d) => d.name === 'doubao_paint')
  const exec = { agent: {}, signal: new AbortController().signal }

  await assert.rejects(() => paint.execute({ prompt: '   ' }, exec), /prompt \/ prompts 至少要给一个/)
  await assert.rejects(
    () => paint.execute({ prompt: 'x', ref_images: ['relative.png'] }, exec),
    /绝对路径/,
  )
  await assert.rejects(
    () => paint.execute({ prompt: 'x', ref_images: ['C:\\definitely-not-here\\nope.png'] }, exec),
    /参考图不存在/,
  )
})

test('doubao_status 返回结构化状态且不抛错', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, { cdpPort: 65530, appExe: 'C:\\nope\\not-there.exe' })
  const status = registered.find((d) => d.name === 'doubao_status')
  const r = await status.execute({}, { agent: {}, signal: new AbortController().signal })
  assert.equal(typeof r.cdpAlive, 'boolean')
  assert.equal(r.cdpAlive, false)
  assert.equal(r.appExeExists, false)
  assert.equal(typeof r.hint, 'string')
  assert.ok(r.hint.length > 0)
})

test('doubao_chat 只有 session 一个会话入口，没有 new_chat 参数', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const chat = registered.find((d) => d.name === 'doubao_chat')
  assert.equal(chat.parameters.properties.session.type, 'string')
  assert.equal(chat.parameters.properties.new_chat, undefined, 'new_chat 参数应已移除')
  assert.equal(registered.find((d) => d.name === 'doubao_new_chat'), undefined, 'doubao_new_chat 工具应已移除')
})

test('doubao_chat render 报告会话名与重命名结果', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const chat = registered.find((d) => d.name === 'doubao_chat')

  const ok = chat.output.render({}, { text: '答', seconds: 3.1, session_name: '日报', session_id: '123456789012345', renamed: true })
  assert.match(ok[0].text, /会话「日报」/)
  assert.doesNotMatch(ok[0].text, /标题未改成功/)

  const bad = chat.output.render({}, { text: '答', seconds: 3.1, session_name: '日报', renamed: false })
  assert.match(bad[0].text, /标题未改成功/)

  const byId = chat.output.render({}, { text: '答', seconds: 3.1, session_id: '123456789012345' })
  assert.match(byId[0].text, /会话 123456789012345/)
})

test('会话映射表：数字当 id、未登记名字待绑定、绑定后可解析', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-map-'))
  const oldProfile = process.env.USERPROFILE
  process.env.USERPROFILE = tmp
  try {
    const b = new DoubaoBridge({ port: 9225, appExe: 'C:\nope\Doubao.exe' })

    // 纯数字 → 当成豆包原生 conversation id
    assert.deepEqual(b.resolveSessionRef('38459318052612866'), { name: null, id: '38459318052612866' })
    // 没登记过的名字 → 待绑定
    assert.deepEqual(b.resolveSessionRef('日报'), { name: '日报', id: null })
    // 空 → null
    assert.equal(b.resolveSessionRef('   '), null)

    // 绑定后按名字能解析到 id
    assert.equal(b.bindSessionName('日报', '38459318052612866'), true)
    assert.deepEqual(b.resolveSessionRef('日报'), { name: '日报', id: '38459318052612866' })
    // 名称优先于「长得像数字」的规则
    b.bindSessionName('123456789', '999888777666')
    assert.deepEqual(b.resolveSessionRef('123456789'), { name: '123456789', id: '999888777666' })
  } finally {
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('doubao_sessions 无参数，render 同时给出 id 和标题', () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, {})
  const tool = registered.find((d) => d.name === 'doubao_sessions')
  assert.ok(tool, '应注册 doubao_sessions')
  assert.deepEqual(tool.parameters.properties, {})
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.output.schema.properties.sessions.type, 'array')

  const blocks = tool.output.render({}, {
    count: 2,
    sessions: [
      { id: '38415856216538370', title: 'RK3566 VOP与VP关系', active: false },
      { id: '38459328637586946', title: '好的', active: true, name: '日报' },
    ],
  })
  assert.match(blocks[0].text, /38415856216538370/)
  assert.match(blocks[0].text, /RK3566 VOP与VP关系/)
  // 当前会话带 * 标记，映射表里的名字也要出现
  assert.match(blocks[0].text, /\* 38459328637586946/)
  assert.match(blocks[0].text, /\[日报\]/)

  // 空列表给可读提示，不抛错
  const empty = tool.output.render({}, { count: 0, sessions: [] })
  assert.match(empty[0].text, /没找到会话/)
})

test('formatHint 默认开启，设为空串可关闭', () => {
  const on = resolveConfig({})
  assert.equal(typeof on.formatHint, 'string')
  // 关键约定都在：标题层级、表格分隔行、不要用文字代替表格
  assert.match(on.formatHint, /##/)
  assert.match(on.formatHint, /\|---\|/)
  assert.match(on.formatHint, /段落之间空一行/)

  // 空串要能真正关掉，而不是被默认值兜回去
  assert.equal(resolveConfig({ formatHint: '' }).formatHint, '')
  assert.equal(resolveConfig({ formatHint: '自定义' }).formatHint, '自定义')
})

test('doubao_chat 的工具描述里能看到格式约定，关闭后降级', () => {
  // 默认：必须把插件要附加的那段原样展示给调用方，否则模型会自己再写一套
  const on = fakeCtx()
  apply(on.ctx, {})
  const desc = on.registered.find((d) => d.name === 'doubao_chat').description
  assert.match(desc, /输出格式（插件自动附加，不要再要求一遍）/)
  assert.match(desc, /不要在.*重复|不要重复写格式要求/)
  assert.match(desc, /Markdown 代码块/)

  // 关掉之后不应再声称有约定
  const off = fakeCtx()
  apply(off.ctx, { formatHint: '' })
  const d2 = off.registered.find((d) => d.name === 'doubao_chat').description
  assert.match(d2, /当前没有配置格式约定/)
  assert.doesNotMatch(d2, /插件自动附加/)
})
