// В ответах Bili метка ссылки открывает текст, а якорь завершает его или занимает отдельный блок.
// Снимаем их до сокращения цитаты, не затрагивая примеры в тексте и сообщения пользователя.
function assistantText(text) {
  return text.replace(/^\x3cacp dir="res" tokens="\d+(?:\.\d+)?K?" type="[^"<>\r\n]{1,64}"(?: time="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}")?\x3em\d{5,7}\x3c\/acp\x3e/, '')
    .replace(/\x3cbili-anchor rid="[1-9]\d{0,14}"\x3e\x3c\/bili-anchor\x3e\s*$/, '')
}

/** Извлекает видимый текст, не изменяя исходные блоки журнала. */
export function textOf(message) {
  const project = text => message.role === 'assistant' ? assistantText(text) : text
  if (typeof message?.content === 'string') return project(message.content).trim()
  if (!Array.isArray(message?.content)) return ''
  return message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => project(b.text)).join('\n').trim()
}

/** Проверяет, что сообщение отправлено напрямую пользователем, а не системой или инструментом. */
export function isDirectUser(message) {
  return message?.role === 'user' && (message.source === undefined || message.source?.kind === 'user')
}

/** Сокращает длинную строку до заданного лимита, сохраняя начало и конец. */
function excerpt(text, limit) {
  if (text.length <= limit) return text
  const head = Math.floor((limit - 1) / 2)
  return text.slice(0, head) + '…' + text.slice(-(limit - head - 1))
}

const newTask = /^(?:(?:现在|接下来|这次|今天)[，,\s]*)?(?:我(?:想要|想|要|需要)|请(?:帮我)?|帮我)\s*(?:先|重新|直接)?(?:写|做|整理|起草|生成|制作|准备)(?:一|两)[篇份个封本张段套]|^(?:(?:теперь|давай|сейчас|сегодня)[,\s]*)?(?:напиши|подготовь|создай|сделай|составь)\s+(?:нов(?:ую|ый|ое)\s+)?(?:статью|документ|план|отчёт|отчет|письмо|скрипт|черновик)/iu
const switchTask = /^(?:换个(?:话题|任务)|我改主意了|改一下目标|换个目标|现在改为|switch topics?\b|new task\b|смени(?:ть|м)?\s+(?:тему|задачу)|новая\s+задача|давай\s+о\s+другом|поменяем\s+(?:тему|цель)|я\s+передумал)/iu
const continuation = /^(?:继续|接着|好的?|可以|就这样|按这个来|continue|go ahead|продолж(?:ай|и|им|ить)?|дальше|давай|ок|окей|хорошо|ладно|погнали|впер[её]д)[。！!.\s]*$/iu
const pointer = /第[一二三四五六七八九十\d]+[个条项种套版]|(?:前面|之前|刚才|上面)(?:说的|提到的|的)?(?:方案|建议|选项|版本)|(?:the )?(?:first|second|third) option|(?:перв|втор|трет|четв[её]рт|пят)[а-яё]{1,4}\s+(?:вариант|пункт|способ|подход)|(?:выше|ранее|до\s+этого)\s+(?:упомянут|предложен|описан)/iu
const numbered = /(?:^|[\n；;。\s])(?:[-*•]|(?:方案|选项|第)?[一二三四五六七八九十\d]+[、.．)）项种：:]|(?:вариант|пункт|шаг)\s*\d+[.:)）]?)/mu
const requirement = /必须|只要|只用|只做|只看|不要|不用|先别|保留|保持|限定|限于|至少|最多|我选|我决定|就用|采用|按.{1,24}(?:来|做)|只写|只需要|要用|\bmust\b|\bonly\b|\bkeep\b|\bdo not\b|обязательно|только|не\s+(?:надо|нужно|используй|удаляй|меняй|трогай)|оставь|сохрани|минимум|максимум|выбираю|я\s+решил|используй/iu
const reported = /^已(?=\p{Script=Han})|已(?:经|完成|写|改|做|生成|更新|整理|添加|发布|提交)|完成了|写好了|改好了|做好了|这里是|如下|I(?:’ve|'ve| have)\b|completed\b|готово|выполнено|сделано|добавлено|обновлено|исправлено|создано|завершено/iu
const openIssue = /还(?:没|差|缺|需)|尚(?:未|需)|未(?:定|决|完成|确认|解决)|待(?:确认|决定|补充)|要不要|是否需要|需要我|would you like|still (?:need|missing)|осталось|не\s+(?:хватает|решено|завершено|подтверждено)|нужно\s+ли|хотите\s+ли|уточните|какой\s+вариант|выберите/iu

// Регулярные выражения для выделения пользовательских поручений и подтверждений их выполнения (zh/en/ru).
const directive = /(?:发布|发版|推|提交|合并|修|改|补|加|删|去掉|跑|测|检查|核对|对齐|写|整理|起草|升级|回滚|验证|清理|替换|实现|接上|别|不要|先别|停止|暂停|重写|重做|换掉|装|部署|同步|调整|梳理|排查|定位|拆分|重命名|接|迁移|标注|补全|改成|换成)|\b(?:publish|release|push|commit|merge|fix|update|change|add|remove|delete|run|test|check|verify|write|upgrade|rollback|clean|replace|implement|stop|pause|rewrite|install|deploy|sync|refactor|rename|migrate)\b|(?:опублику|выпуст|запуш|закоммит|слей|влей|исправ|измен|обнов|добав|удал|убер|запуст|прогон|протест|провер|свер|напиш|подготов|откат|очист|замен|реализу|подключ|не\s+(?:надо|нужно|трогай|меняй|удаляй)|останов|приостанов|перепиш|передела|установ|разверн|синхрониз|настро|разбер|найд|раздел|переимену|перенес)/iu
const completion = /(?:已完成|已经?完成|已发布|已推送|已提交|已修复|已经?改|跑通|通过了|成功了|搞定了|发上去了)|\b(?:completed|published|pushed|committed|fixed|updated|passed|succeeded|done)\b|(?:выполнен|завершен|опубликован|отправлен|запушен|исправлен|обновлен|добавлен|удален|прошл[аио]|успешно|готово|сделано)/iu

/** Разбивает очищенную от пунктуации строку на пересекающиеся n-граммы заданной длины size. */
function grams(text, size = 3) {
  const clean = text.replace(/[^\p{Script=Han}\p{Script=Cyrillic}\w]/gu, '').toLowerCase()
  const set = new Set()
  for (let i = 0; i + size <= clean.length; i += 1) set.add(clean.slice(i, i + size))
  return set
}

/** Проверяет тематическую близость строк left и right по общим n-граммам длины size. */
function related(left, right, size = 3) {
  const a = grams(left, size)
  for (const gram of grams(right, size)) if (a.has(gram)) return true
  return false
}

/**
 * Возвращает недавние требования пользователя (в пределах window ходов, не более limit),
 * по которым не найдено подтверждение выполнения, но которые связаны с текущим контекстом.
 */
export function openRequests(turns, limit = 4, window = 8) {
  const pending = []
  // Берём только недавнее окно и требуем пересечения с текущим ходом, чтобы старые задачи не уводили модель в сторону.
  const from = Math.max(0, turns.length - window)
  const last = turns.at(-1)
  const anchor = (last?.user ?? '') + '\n' + (last?.assistant ?? '')
  for (let index = from; index < turns.length; index += 1) {
    const turn = turns[index]
    const later = (turn.assistant || '') + '\n' + (turns[index + 1]?.assistant || '')
    for (const clause of clauses(turn.user)) {
      const text = clause.trim()
      if (text.length < 4 || text.length > 140) continue
      if (/[?？]$/u.test(text) || /^(?:要不要|是否|如果|假如|能不能|有没有|为什么|怎么|如何|should|would|could|can|if|why|how|если|нужно\s+ли|стоит\s+ли|можно\s+ли|почему|как|зачем)/iu.test(text)) continue
      if (continuation.test(text)) continue
      if (!directive.test(text)) continue
      if (!related(text, anchor, 2)) continue
      if (completion.test(later) && related(text, later)) continue
      pending.push({ number: turn.number, text: excerpt(text, 90) })
    }
  }
  const seen = new Set()
  return pending.filter(item => (seen.has(item.text) ? false : seen.add(item.text))).slice(-limit)
}

/** Определяет, начинает ли сообщение пользователя новую независимую задачу. */
function startsTask(text) {
  return switchTask.test(text) || (newTask.test(text) && !/(?:上述|前面|之前|上面|基于此|刚才|提到的|说的那个|выше|ранее|на\s+основе\s+этого|из\s+этого)/iu.test(text))
}

/** Собирает историю ходов диалога и ручные уточнения цели из журнала сессии. */
function collect(session, until) {
  const turns = []
  let current
  let manual
  function add(role, text, number) {
    if (!text) return
    // Сохраняем ход даже без реплики пользователя (очередь, команда), чтобы не терять финальный ответ ассистента.
    if (!current && role !== 'user' && !(number > 0)) return
    if (!current || current.number !== number) {
      current = { number, user: '', assistant: '' }
      turns.push(current)
    }
    current[role] += (current[role] ? '\n' : '') + text
  }
  const log = session?.log
  if (Array.isArray(log) && log.some(e => e.type === 'user/message' || e.type === 'command/run' || e.type === 'turn/start')) {
    let number = 0
    const commands = new Map()
    for (const {type, data} of log) {
      if (type === 'turn/start') {
        number = data.turn
        if (until !== undefined && number > until) break
      }
      if (type === 'turn/end') {
        if (current?.number === data.turn) current.closed = data.reason?.kind
        if (data.turn === until) break
      }
      if (type === 'user/message' && data.source?.kind === 'user') add('user', textOf(data), number)
      if (type === 'assistant/message') add('assistant', textOf({...data.message, role: 'assistant'}), data.turn ?? number)
      if (type === 'command/run' && data.name === 'saynext-goal' && data.args?.trim()) commands.set(data.commandId, data.args.trim())
      if (type === 'command/done' && commands.has(data.commandId) && data.kind === 'success') {
        const value = commands.get(data.commandId)
        manual = value === 'clear' ? undefined : {number, text: value}
      }
    }
  } else {
    let number = 0
    const messages = session?.deriveMessages?.() ?? []
    for (const msg of messages) {
      if (isDirectUser(msg)) {
        const text = textOf(msg)
        if (text) add('user', text, ++number)
      } else if (msg?.role === 'assistant') add('assistant', textOf(msg), number)
    }
  }
  const start = turns.findLastIndex(t => startsTask(t.user))
  const scoped = turns.slice(Math.max(0, start))
  if (start >= 0 && manual && turns[start].number > manual.number) manual = undefined
  const previousReply = start > 0 && switchTask.test(turns[start].user) ? turns[start - 1] : undefined
  return {turns: scoped, manual, previousReply}
}

/** Разбивает текст на предложения и строки для выделения требований и прогресса. */
function clauses(text) {
  return text.match(/[^。！？!?\n]+[。！？!?]?/gu)?.map(s => s.trim()).filter(Boolean) ?? []
}

/** Выделяет из ходов общую цель, подтверждённые требования, прогресс и открытые вопросы. */
function summarize(turns, manual) {
  const lines = []
  const goalTurn = turns.find(t => t.user && !continuation.test(t.user))
  const goal = manual ?? (goalTurn && {number: goalTurn.number, text: goalTurn.user})
  if (goal) lines.push(['Общая цель', goal.number, manual ? 'уточнение пользователя' : 'запрос пользователя', excerpt(goal.text, 160)])
  const requirements = []
  let preceding
  for (const turn of turns) {
    for (const clause of clauses(turn.user)) {
      // Вопрос о выборе варианта ещё не означает, что пользователь его утвердил.
      if (/[?？]$/u.test(clause) || /^(?:要不要|是否|如果|假如|if |should we |если |нужно ли |стоит ли |можно ли )/iu.test(clause)) continue
      const accepts = /(?:就这么做|就这样定|按你说的|按这个方案|go ahead with|давай\s+так|делаем\s+так|согласен\s+с\s+этим|бер[её]м\s+этот\s+вариант|делай\s+по\s+плану)/iu.test(clause)
      if (requirement.test(clause) || accepts) {
        const source = accepts && preceding?.assistant
          ? excerpt(clause, 60) + ` (в ответ на ход ${preceding.number}, ассистент: ${excerpt(preceding.assistant, 100)})`
          : excerpt(clause, 100)
        requirements.push(['Подтверждённые требования', turn.number, 'пользователь', source])
      }
    }
    preceding = turn
  }
  lines.push(...requirements.slice(-3))
  const latest = turns.at(-1)
  const progress = turns.findLast(t => t.assistant && clauses(t.assistant).some(c => reported.test(c)))
  if (progress) {
    const source = clauses(progress.assistant).findLast(c => reported.test(c))
    lines.push(['Последний прогресс', progress.number, 'ассистент', excerpt(source, 120)])
  }
  const open = clauses(latest?.assistant ?? '').findLast(c => openIssue.test(c))
  if (open) lines.push(['Нерешённые вопросы и выбор', latest.number, 'ассистент', excerpt(open, 120)])
  return lines
}

/** Форматирует извлечённую сводку в текстовый блок с дедупликацией недавних ходов. */
function renderSummary(lines, recent = []) {
  return ['Общая цель', 'Подтверждённые требования', 'Последний прогресс', 'Нерешённые вопросы и выбор'].map(field => {
    const entries = lines.filter(row => row[0] === field).map(([,number,source,quote]) => {
      const duplicate = recent.some(r => r.number === number && quote.split('…').every(piece => r[source === 'ассистент' ? 'assistant' : 'user'].includes(piece)))
      return `Ход ${number} · ${source}${duplicate ? ' (см. ниже)' : ': ' + quote}`
    })
    return field + ': ' + (entries.join(' / ') || 'нет явных записей')
  }).join('\n')
}

/** Ограничивает длину одного недавнего хода бюджетом символов (1440 / 900 / 550), отдавая остаток другой стороне. */
function recentTurn(turn, budget) {
  const reserved = Math.min(turn.user.length, Math.ceil(budget / 2))
  const assistant = excerpt(turn.assistant, budget - reserved)
  return {number: turn.number, user: excerpt(turn.user, budget - assistant.length), assistant}
}

/** Формирует компактный промпт из сводки и последних трёх ходов для модели подсказок. */
export function frameTranscript(session, until) {
  const {turns, manual, previousReply} = collect(session, until)
  const lines = summarize(turns, manual)
  const summary = renderSummary(lines)
  // Если в последнем ходе отвечал только ассистент (очередь/команда), опираемся на последний запрос пользователя и добавляем итоговый ответ.
  const index = turns.findLastIndex(t => t.user)
  const last = index >= 0 ? turns[index] : undefined
  if (!last) {
    return {prompt: '', chars: 0, summary, requests: [], messages: [], reason: turns.length === 0 ? 'empty-log' : 'no-user'}
  }
  const trailing = turns.slice(index + 1).filter(t => t.assistant).map(t => t.assistant).join('\n')
  const eligible = turns.filter(t => t.user && (t === last || (t.assistant && (!t.closed || t.closed === 'completed'))))
  const recent = eligible.slice(-3).reverse().map((turn, index) => recentTurn(turn, [1440, 900, 550][index])).reverse()
  const parts = ['Сводка диалога (фрагменты реплик; приоритет у последних явных требований пользователя)', renderSummary(lines, recent)]
  const pending = openRequests(turns)
  if (pending.length) {
    parts.push([
      'Запросы пользователя без явного подтверждения выполнения (от старых к новым):',
      ...pending.map(item => `- Ход ${item.number}: ${item.text}`),
    ].join('\n'))
  }
  let referenced = ''
  if (previousReply?.assistant && turns.length <= 2) {
    referenced = excerpt(previousReply.assistant, 140)
    parts.push(`Ответ ассистента до смены темы · Ход ${previousReply.number}: ${referenced}`)
  }
  if (pointer.test(last.user)) {
    const source = turns.slice(0, -1).findLast(t => numbered.test(t.assistant))
    if (source) {
      const choices = source.assistant.split(/\n/u).filter(line => numbered.test(line))
      const quote = excerpt(choices.join('\n') || source.assistant, 320)
      if (!recent.some(r => r.number === source.number && r.assistant.includes(quote))) {
        referenced += quote
        parts.push(`Источник вариантов по ссылке пользователя · Ход ${source.number}, ассистент: ${quote}`)
      }
    }
  }
  if (continuation.test(last.user) || /^(?:你确定吗|真的吗|are you sure|ты\s+уверен|точно|правда)[？?。!！]*$/iu.test(last.user)) {
    const source = turns.slice(0, -1).findLast(t => t.user && !continuation.test(t.user) && !/^(?:你确定吗|真的吗|are you sure|ты\s+уверен|точно|правда)[？?。!！]*$/iu.test(t.user))
    if (source && !recent.some(r => r.number === source.number)) {
      const quote = excerpt(source.user, 100) + ' / ' + excerpt(source.assistant, 180)
      referenced += quote
      parts.push(`Предыдущий содержательный ход · Ход ${source.number} (пользователь / ассистент): ${quote}`)
    }
  }
  for (const turn of recent) {
    const current = turn.number === last.number
    parts.push(`Ход ${turn.number} · ${current ? 'текущее сообщение пользователя' : 'предыдущее сообщение пользователя'}: ${turn.user}`)
    if (turn.assistant) parts.push(`Ход ${turn.number} · ассистент: ${turn.assistant}`)
  }
  if (trailing) parts.push(`Итоговый ответ ассистента после запроса пользователя: ${excerpt(trailing, 600)}`)
  const goal = lines.find(row => row[0] === 'Общая цель')?.[3]
  const requests = [last.user]
  if (goal && continuation.test(last.user) && goal !== last.user) requests.push(goal)
  const chars = recent.reduce((n, r) => n + r.user.length + r.assistant.length, 0) + referenced.length + trailing.length
  const messages = recent.flatMap(t => [{role: 'user', content: t.user}, {role: 'assistant', content: t.assistant}])
  if (trailing) messages.push({role: 'assistant', content: trailing})
  return {prompt: parts.join('\n'), chars, requests, summary, messages, reason: 'ok'}
}
