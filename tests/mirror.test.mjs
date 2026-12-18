import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync, readFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// 落盘镜像：两次写入必须是覆盖，不能拼接出非法 JSON（appendFileSync 的旧写法会）。
test('连续两次发布会覆盖同一份镜像，内容始终是合法 JSON', async () => {
  const home = mkdtempSync(join(tmpdir(), 'saynext-mirror-'))
  const saved = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    dshHome: process.env.DSH_HOME,
    test: process.env.DSH_SAYNEXT_TEST,
  }
  const handlers = []
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.DSH_HOME
  delete process.env.DSH_SAYNEXT_TEST
  try {
    const mod = await import(new URL('../lib/index.js', import.meta.url).href + '?mirror=1')
    const messages = [
      {role: 'user', content: [{type: 'text', text: '把 README 的中英两版对齐一下，顺手把安装三步补齐，别只改中文那份。'}]},
      {role: 'assistant', content: [{type: 'text', text: '已经改完中文那份，还差英文里的软链目标检查。要我继续吗？'}]},
    ]
    const session = {
      id: 'session-mirror',
      provider: 'prov',
      model: 'model-x',
      requestHeader: () => ({config: {provider: 'prov', model: 'model-x'}}),
      deriveMessages: () => messages,
    }
    const ctx = {
      on: (name, fn) => { handlers.push({name, fn}) },
      sessions: {list: () => [session], get: () => session},
      settings: {update: async () => {}},
      llm: {stream: () => (async function* () {
        yield {type: 'text-delta', text: '跑一遍 npm test，确认镜像两次写入不重复'}
        yield {type: 'finish', reason: {kind: 'stop'}}
      })()},
    }
    mod.apply(ctx, {})
    const fire = turn => handlers.forEach(h => h.name === 'session/event' && h.fn(session, {
      type: 'turn/end', data: {turn, reason: {kind: 'completed'}},
    }))

    fire(1)
    await new Promise(r => setTimeout(r, 150))
    fire(2)
    await new Promise(r => setTimeout(r, 150))

    const cache = join(home, '.dsh', 'saynext', 'cache.json')
    assert.equal(existsSync(cache), true, '镜像文件应已写出')
    const parsed = JSON.parse(readFileSync(cache, 'utf8'))
    assert.equal(Array.isArray(parsed.items), true)
    assert.equal(parsed.items.some(i => i.sessionId === 'session-mirror'), true)
  } finally {
    // 清掉插件挂的轮询定时器，避免测试进程悬挂
    for (const h of handlers) if (h.name === 'dispose') h.fn()
    if (saved.home === undefined) delete process.env.HOME
    else process.env.HOME = saved.home
    if (saved.userProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = saved.userProfile
    if (saved.dshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.dshHome
    if (saved.test === undefined) delete process.env.DSH_SAYNEXT_TEST
    else process.env.DSH_SAYNEXT_TEST = saved.test
  }
})
