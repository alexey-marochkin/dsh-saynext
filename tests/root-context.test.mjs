import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// Регрессия: в Cordis чтение ctx.root без 'root' в inject бросает ошибку и роняет apply.
test('apply не обращается к ctx.root и подписывается на шину корневого контекста', async () => {
  const home = mkdtempSync(join(tmpdir(), 'saynext-root-'))
  const saved = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    dshHome: process.env.DSH_HOME,
    test: process.env.DSH_SAYNEXT_TEST,
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_HOME = join(home, '.dsh')
  delete process.env.DSH_SAYNEXT_TEST

  const rootListeners = []
  const disposeHandlers = []
  const updates = []
  const session = {
    id: 'session-root-guard',
    provider: 'prov',
    model: 'model-x',
    log: [],
    requestHeader: () => ({config: {provider: 'prov', model: 'model-x'}}),
    deriveMessages: () => [
      {role: 'user', content: [{type: 'text', text: 'Почини плагин saynext и проверь его установку из каталога плагинов в DeepSeek Harness.'}]},
      {role: 'assistant', content: [{type: 'text', text: 'Плагин исправлен и установлен из каталога, тесты проходят успешно.'}]},
    ],
  }

  const strictProxy = (target) => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'root') throw new Error('cannot get property "root" without inject')
      return Reflect.get(obj, prop, receiver)
    },
  })

  const rootProxy = strictProxy({
    on(name, fn) { rootListeners.push({name, fn}) },
    sessions: {list: () => [session], get: () => session},
  })

  const ctxProxy = strictProxy({
    [Symbol.for('cordis.root')]: rootProxy,
    on(name, fn) { disposeHandlers.push({name, fn}) },
    inject() {},
    get(name) { return this[name] },
    sessions: {list: () => [session], get: () => session},
    settings: {update: async (ns, patch) => { updates.push({ns, patch}) }},
    llm: {stream: () => (async function* () {
      yield {type: 'text-delta', text: 'Проверить подсказку в поле ввода нового чата'}
      yield {type: 'finish', reason: {kind: 'stop'}}
    })()},
  })

  try {
    const mod = await import(new URL('../lib/index.js', import.meta.url).href + '?root-guard=1')
    assert.doesNotThrow(() => mod.apply(ctxProxy, {}))
    const sub = rootListeners.find(l => l.name === 'session/event')
    assert.ok(sub, 'слушатель session/event должен быть подписан на корневой контекст')

    sub.fn(session, {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}})
    await new Promise(r => setTimeout(r, 300))

    assert.equal(updates.length > 0, true, 'подсказка должна быть опубликована через settings.update')
    assert.equal(updates[0].ns, 'saynext')
    const hint = JSON.parse(updates[0].patch.hint)
    assert.equal(hint.items.some(i => i.sessionId === session.id), true)
  } finally {
    for (const h of disposeHandlers) if (h.name === 'dispose') h.fn()
    process.env.HOME = saved.home
    process.env.USERPROFILE = saved.userProfile
    if (saved.dshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.dshHome
    if (saved.test === undefined) delete process.env.DSH_SAYNEXT_TEST
    else process.env.DSH_SAYNEXT_TEST = saved.test
  }
})
