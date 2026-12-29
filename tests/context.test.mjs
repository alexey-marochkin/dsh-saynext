import assert from 'node:assert/strict'
import {test} from 'node:test'
import {frameTranscript} from '../lib/context.js'

const user = content => ({role: 'user', content})
const assistant = content => ({role: 'assistant', content})
const pair = (u,a) => [user(u),assistant(a)]
const frame = (...messages) => frameTranscript({deriveMessages: () => messages})
const event = (type, data) => ({type, data})
const round = (turn, request, reply) => [
  event('turn/start', {turn}),
  event('user/message', {source:{kind:'user'}, content:request}),
  event('assistant/message', {turn, message:{content:reply}}),
  event('turn/end', {turn, reason:{kind:'completed'}}),
]
const correction = (id, args, kind = 'success') => [
  event('command/run', {name:'saynext-goal', commandId:id, args}),
  event('command/done', {commandId:id, kind}),
]

test('Подсказка не цитирует метки Bili из ответа, но сохраняет ввод и примеры кода', () => {
  const tag = '\x3cacp dir="res" tokens="1.2K" type="text" time="2026-12-28 18:04:05"\x3em02858\x3c/acp\x3e'
  const anchor = '\x3cbili-anchor rid="2858"\x3e\x3c/bili-anchor\x3e'
  const blocks = [{type:'text', text:tag + 'Готово'}, {type:'text', text:anchor}]
  const log = round(1, 'Проверь данные', blocks)
  const saved = structuredClone(log)
  for (const result of [frameTranscript({log}), frame(...pair('Проверь данные', tag + 'Готово' + anchor))]) {
    assert.equal(result.messages.at(-1).content, 'Готово')
    assert.doesNotMatch(result.prompt, /bili-anchor|\x3cacp /)
  }
  assert.deepEqual(log, saved)
  const sample = `Пример: \`${anchor}\` внутри текста`
  const result = frame(...pair(anchor, sample))
  assert.deepEqual(result.messages.map(m => m.content), [anchor, sample])
})

test('三个成对回合按距离分配篇幅，长期目标和带出处的旧约束仍在', () => {
  const x = frame(...pair('我要给新员工上一堂课。只用公开资料。','要不要改成给经理上课？'),
    ...pair('先梳理资料','已整理好目录。'), ...pair('甲'.repeat(1100),'A'.repeat(1600)),
    ...pair('乙'.repeat(1100),'B'.repeat(1600)), ...pair('丙'.repeat(1100),'C'.repeat(1600)))
  assert.match(x.summary,/Общая цель: Ход 1 · запрос пользователя: 我要给新员工/)
  assert.match(x.summary,/Подтверждённые требования: Ход 1 · пользователь: 只用公开资料/)
  assert.doesNotMatch(x.summary,/给经理/)
  assert.equal(x.messages.length,6)
  const lengths = [0,2,4].map(i => x.messages[i].content.length + x.messages[i+1].content.length)
  assert.deepEqual(lengths,[550,900,1440])
})

test('指代可回到三轮以前，明确换题后不沿用旧选项', () => {
  const history = [...pair('我要定活动场地','1. 小剧场\n2. 阶梯教室'),...pair('预算多少','二百元'),
    ...pair('谁来','学生'),...pair('几个人','三十人')]
  assert.match(frame(...history,...pair('我选第二个','可以')).prompt,/Ход 1, ассистент: 1. 小剧场\n2. 阶梯教室/)
  assert.doesNotMatch(frame(...history,...pair('换个话题，帮我看看报告','可以')).prompt,/阶梯教室/)
})

test('从同一会话日志还原已成功的人工更正；清除、失败、其他窗口和预测截止点分别处理', () => {
  const log = [...round(7,'订火车票','哪天出发？'), ...correction('1','只比较直达车'),
    ...correction('2','无效目标','error'), ...round(8,'继续','已列出三个车次')]
  assert.match(frameTranscript({log}).summary,/Ход 7 · уточнение пользователя: 只比较直达车/)
  assert.doesNotMatch(frameTranscript({log},7).prompt,/直达车|车次/)
  assert.doesNotMatch(frameTranscript({log:[...log,...correction('3','clear')]}).summary,/уточнение пользователя/)
  assert.doesNotMatch(frameTranscript({log:round(7,'订机票','去哪里？')}).summary,/直达车/)
  assert.doesNotMatch(frameTranscript({log:[...log,...round(9,'换个话题，看下住宿','稍等')]}).summary,/车票|直达车/)
})

test('摘要仅提取双方可见正文，相同回合的多条回复不占用多个回合', () => {
  const log = [...round(12,'核对账单','已核对三页。还缺四月账单。')]
  log.splice(2,0,event('user/message',{source:{kind:'runtime-context'}, content:'内部串'}))
  log.splice(3,0,event('assistant/message',{turn:12,message:{content:[{type:'reasoning',text:'内部串'},{type:'text',text:'看完第一页。'}]}}))
  const x = frameTranscript({log})
  assert.equal(x.messages.length,2)
  assert.doesNotMatch(x.prompt,/内部串/)
  assert.match(x.summary,/Последний прогресс: Ход 12 · ассистент: 已核对三页/)
  assert.match(x.summary,/Нерешённые вопросы и выбор: Ход 12 · ассистент: 还缺四月账单/)
})

test('将确认指回用户回应的原话，不把询问是否采用记成决定', () => {
  const x=frame(...pair('需要采用线上方案吗？','我建议选周五下午。'),...pair('可以，就这么做。','我来安排。'))
  assert.match(x.summary,/Подтверждённые требования: Ход 2 · пользователь: 可以，就这么做。 \(в ответ на ход 1, ассистент: 我建议选周五下午。/)
  assert.doesNotMatch(x.summary,/Подтверждённые требования: Ход 1/)
})

test('最后一轮只有助手消息时回退到最近一条用户原话，并把本轮助手回答带进上下文', () => {
  const x = frameTranscript({ log: [
    event('turn/start', { turn: 1 }),
    event('user/message', { source: { kind: 'user' }, content: '把 README 的安装三步补齐' }),
    event('assistant/message', { turn: 1, message: { content: '已改完中文那份。' } }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    event('turn/start', { turn: 2 }),
    event('user/message', { source: { kind: 'queue' }, content: '继续' }),
    event('assistant/message', { turn: 2, message: { content: '英文那份也补齐了。' } }),
    event('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ] }, 2)
  assert.equal(x.reason, 'ok')
  assert.equal(x.prompt === '', false)
  assert.deepEqual(x.requests, ['把 README 的安装三步补齐'])
  assert.match(x.prompt, /英文那份也补齐了/)
  assert.equal(x.messages.at(-1).role, 'assistant')
  assert.match(x.messages.at(-1).content, /英文那份也补齐了/)
})

test('没有用户原话时区分空日志与只有助手的日志', () => {
  assert.equal(frameTranscript({ log: [] }, 1).reason, 'empty-log')
  const onlyAssistant = frameTranscript({ log: [
    event('turn/start', { turn: 1 }),
    event('assistant/message', { turn: 1, message: { content: '任务已完成。' } }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ] }, 1)
  assert.equal(onlyAssistant.reason, 'no-user')
  assert.equal(onlyAssistant.prompt, '')
})

test('未完成清单：只留和当前话题沾边、且没被完成确认兑现的要求', () => {
  const x = frame(...pair('把 0.2.0 发到 npm，然后同步 README 的安装说明。','先跑测试。'),
    ...pair('README 的安装说明已经改好了吗？','已改好。'),
    ...pair('把 CHANGELOG 补上 0.2.0 一节','已完成 CHANGELOG 补写。'),
    ...pair('别动版本号，README 里的截图先换掉','收到。'))
  assert.match(x.prompt, /Запросы пользователя без явного подтверждения выполнения/)
  const listed = x.prompt.split('\n').filter(line => line.startsWith('- Ход '))
  assert.ok(listed.some(line => /README/.test(line)), listed.join(' | '))
  assert.ok(!listed.some(line => /已经改好了吗/.test(line)), listed.join(' | '))
  assert.ok(!listed.some(line => /把 CHANGELOG 补上/.test(line)), listed.join(' | '))
})

test('未完成清单不捞出与当前话题无关的旧要求', () => {
  const x = frame(...pair('第十三章 单元测验','已交。'), ...pair('帮我看看这个插件的安装日志','日志在这。'))
  const listed = x.prompt.split('\n').filter(line => line.startsWith('- Ход '))
  assert.ok(!listed.some(line => /单元测验/.test(line)), listed.join(' | '))
})

test('未完成清单只取最近八轮，最靠后的优先，重复的只留一条', () => {
  const topics = ['报错文案','报错文案','报错文案','报错文案','报错文案','报错文案','报错文案','报错文案','报错文案']
  const rounds = topics.map((topic, i) => pair(`调整 ${String.fromCharCode(65 + i)} 模块的${topic}`, '好。'))
  const x = frame(...rounds.flat())
  const listed = x.prompt.split('\n').filter(line => line.startsWith('- Ход '))
  assert.ok(listed.length <= 4, listed.join(' | '))
  assert.ok(!listed.some(line => /调整 A 模块/.test(line)), listed.join(' | '))
  assert.ok(listed.some(line => /调整 I 模块/.test(line)), listed.join(' | '))
})

test('openRequests поддерживает русскоязычные поручения без подтверждения выполнения', () => {
  const x = frame(
    ...pair('Обнови README.md после сборки пакета.', 'Сделаю позже.'),
    ...pair('Добавь тест в tests/context.test.mjs', 'Выполнено добавление в tests/context.test.mjs.'),
    ...pair('Проверь раздел установки в README.md перед релизом', 'Принято.'),
  )
  const listed = x.prompt.split('\n').filter(line => line.startsWith('- Ход '))
  assert.ok(listed.some(line => /Обнови README\.md/.test(line)), listed.join(' | '))
  assert.ok(!listed.some(line => /Добавь тест/.test(line)), listed.join(' | '))
})
