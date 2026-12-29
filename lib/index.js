/**
 * dsh-saynext · 宿主侧
 *
 * 每当一条会话的一轮正常收尾（turn/end，reason = completed），就用这条会话
 * 最近几轮对话向模型要一句"用户紧接着最可能说的话"，存进内存小本子，再经
 * 插件的配置通道（settings 的 `hint` 字段）递给界面。
 *
 * 界面侧只看这份 JSON，不轮询会话、不读日志，两者唯一的耦合就是这段载荷。
 */

import { appendFileSync, readFileSync, chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { frameTranscript, isDirectUser, textOf } from './context.js'

/** Возвращает каталог локального кэша и логов плагина с учётом DSH_HOME. */
function saynextDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'saynext')
}

// Каталог, для которого уже проверены права на trace.log; при смене DSH_HOME сбрасывается.
let traceDir = ''
let traceWrites = 0

/** 诊断日志：默认写；设 DSH_SAYNEXT_TRACE=0 可关掉。 */
function trace(line) {
  if (process.env.DSH_SAYNEXT_TRACE === '0' || process.env.DSH_SAYNEXT_TEST === '1') return
  try {
    const dir = saynextDir()
    const traceFile = join(dir, 'trace.log')
    if (traceDir !== dir) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      // 既有的旧文件不受 mode 影响，单独收紧一次
      try {
        chmodSync(traceFile, 0o600)
      } catch {
        /* 文件还不存在，下一次 append 会按 0600 建出来 */
      }
      traceDir = dir
    }
    // 每 200 行查一次大小，超过 512KB 就换成一个 .1，避免长期默认开启写满盘
    traceWrites += 1
    if (traceWrites % 200 === 0) {
      try {
        if (statSync(traceFile).size > 512 * 1024) renameSync(traceFile, `${traceFile}.1`)
      } catch {
        /* 文件还不存在，忽略 */
      }
    }
    appendFileSync(traceFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    /* 诊断失败不影响主流程 */
  }
}

trace(`module loaded pid=${process.pid}`)

const NAMESPACE = 'saynext'
const CHANNEL = 'hint'
const MAX_ITEMS = 24
const MAX_OUTPUT_CHARS = 640
const DEFAULT_MAX_SUGGESTION_CHARS = 180
const MIN_SUGGESTION_CHARS = 40
const MAX_SUGGESTION_CHARS = 400
const MAX_TOKENS = 2000
// Версия системного промпта для сопоставления локальной статистики по версиям генерации.
const PROMPT_VERSION = 'p5'
/** Максимальное время ожидания записи в settings; при таймауте запись отменяется, чтобы не блокировать busy. */
const PUBLISH_TIMEOUT_MS = 3000
/** Стратегия уровня рассуждений: default — по умолчанию адаптера, max — максимальный для модели, остальные передаются напрямую. */
const EFFORT_POLICIES = ['default', 'low', 'medium', 'high', 'max']
const wordsZh = new Intl.Segmenter('zh', { granularity: 'word' })
const wordsRu = new Intl.Segmenter('ru', { granularity: 'word' })

/** Выбирает сегментатор слов с учётом языка текста (китайский или русский/латиница). */
function segmentWords(text) {
  return /\p{Script=Han}/u.test(text) ? wordsZh.segment(text) : wordsRu.segment(text)
}

/** Формирует встроенный системный промпт на русском языке с учётом заданного лимита длины подсказки. */
export function buildDefaultSystem(maxSuggestionChars = DEFAULT_MAX_SUGGESTION_CHARS) {
  return [
    'Предскажи следующее сообщение, которое пользователь вероятнее всего отправит после прочтения последнего ответа ассистента. Приоритет у последних явно заданных пользователем цели, ограничений и исполнителя; более ранняя сводка нужна только для сохранения действующих требований и ссылок.',
    'Сначала оцени, что изменилось после последнего ответа: какой новый факт влияет на цель или выбор пользователя? Какая часть запроса ещё не выполнена? Возможно, задача уже завершена. Предложенный ассистентом следующий шаг стоит использовать, только если он соответствует текущей цели пользователя. Если пользователь спрашивал о причине или просил объяснение, не переводи ответ в команду на выполнение действий; не давай разрешений за пользователя, не меняй его цель, не признавай спорные выводы и не перекладывай работу ассистента на пользователя.',
    'С учётом цели пользователя и новых фактов этого хода поставь наиболее обоснованную реакцию первой. Если ассистент впервые назвал цену, код ошибки или идентификатор, и они важны для решения пользователя, их можно использовать. Если несколько направлений равновероятны, требуется новое решение пользователя или результат уже полностью передан без явной необходимости отвечать — выведи только <skip>.',
    'Если действие уже выбрано пользователем, а ассистент лишь уточняет, начинать ли его, достаточно краткого подтверждения. Если ассистент предлагает несколько вариантов, добавляет новые действия или меняет условия, не угадывай выбор пользователя. Уточняй объект или условие только когда нужно их различить.',
    'Для выбора ветки, изменения разрешений или утверждений о том, что есть или чего нет у пользователя, найди решающую цитату из слов самого пользователя. Если она есть, выведи этого кандидата отдельной строкой в виде JSON-массива ["подсказка", "цитата"], где оба элемента — строки, а цитата — непрерывный ключевой фрагмент, общий для подсказки и слов пользователя, доказывающий это решение или факт. Одного совпадения темы недостаточно. Если опоры нет, выводи <skip> — не заполняй ответ общими уточняющими вопросами ради заполнения. Обычные уточнения и следующие шаги выводи простым текстом.',
    'Когда ассистент только что предложил план, оценку или ждёт решения пользователя, наиболее вероятны три реакции: принять с дополнительным ограничением, отклонить метод и предложить альтернативу, либо сменить цель. Сначала выбирай из этих трёх вариантов; общие уточняющие вопросы о деталях обычно не являются тем, что пользователь наберёт следующим.',
    'Все кандидаты в одной выдаче должны выражать одно и то же намерение разными формулировками: не смешивай в одном ответе вопрос о деталях и подтверждение. Если не получается — дай один вариант или выведи <skip>.',
    'Фраза должна звучать строго от лица пользователя: не описывай от первого лица будущие действия самого ассистента («сейчас перезапущу и вернусь с результатом», «я со своей стороны запущу…») и не объявляй за пользователя, что операция уже завершена.',
    'Не выражай согласие связкой «хорошо/давай + пересказ плана ассистента»: сейчас пользователь скорее добавит ограничение, укажет на ошибку или поставит новую задачу. Если ничего из этого не требуется — выводи только <skip>.',
    `Пиши на языке текущего диалога пользователя, конкретно и по делу. Не имитируй лишние эмоции, междометия и стилистические требования к тексту. Выводи только готовые к отправке фразы: по одному варианту в строке, самый обоснованный — первым, максимум три строки, каждая не длиннее ${maxSuggestionChars} символов; если достаточно одного варианта — дай один.`,
  ].join('\n')
}

const SYSTEM = buildDefaultSystem(DEFAULT_MAX_SUGGESTION_CHARS)

export const name = 'dsh-saynext'

/**
 * Схема настроек плагина.
 * - `hint` хранит последний снимок подсказок для интерфейса (volatile, чтобы settings разрешал запись).
 * - Остальные параметры задаются пользователем в настройках плагина DSH.
 */
export const Config = z.object({
  hint: z.string().default('').volatile(),
  enabled: z.boolean().default(true).description('Включить генерацию подсказок следующего промпта после ответа модели'),
  provider: z.string().default('').description('Провайдер модели (оставьте пустым, чтобы использовать модель текущего диалога)'),
  model: z.string().default('').description('Модель для подсказок (указывается вместе с провайдером; пусто — модель текущего диалога)'),
  reasoningEffort: z.string().default('default').description('Уровень рассуждений модели: default, low, medium, high или max'),
  maxSuggestionChars: z.number().min(MIN_SUGGESTION_CHARS).max(MAX_SUGGESTION_CHARS).default(DEFAULT_MAX_SUGGESTION_CHARS).description('Максимальная длина одной подсказки в символах (от 40 до 400, по умолчанию 180)'),
  customPrompt: z.string().default('').role('textarea').description('Свой системный промпт (оставьте пустым, чтобы использовать встроенный русский промпт по умолчанию)'),
  cooldownMs: z.number().default(0).description('Минимальный интервал между запросами в одном чате, мс (0 — без ограничения)'),
  minTranscriptChars: z.number().default(40).description('Минимальная длина контекста в символах для запуска генерации'),
  timeoutMs: z.number().default(20000).description('Таймаут ожидания ответа модели, мс'),
})
export const inject = ['llm', 'sessions', 'settings']

// Символ корневого контекста Cordis: прямое чтение ctx.root падает без inject('root').
const ROOT_CONTEXT_KEY = Symbol.for('cordis.root')

/**
 * Точка входа серверной части плагина: подписывается на завершение ходов и публикует подсказки.
 * @param {any} ctx Корневой контекст Cordis
 * @param {any} config Конфигурация плагина
 */
// Проверяет доступность механизмов контекста DSH для генерации подсказок и публикует статус в __DEVOS_API_HEALTH__.
function reportSaynextApiHealth(ctx) {
  const handles = [
    { id: 'ctx.on', kind: 'critical', ok: typeof ctx?.on === 'function' },
    { id: 'ctx.inject', kind: 'optional', ok: typeof ctx?.inject === 'function' },
  ]
  const missing = handles.filter((h) => !h.ok && h.kind === 'critical').map((h) => h.id)
  const degraded = handles.filter((h) => !h.ok && h.kind !== 'critical').map((h) => h.id)
  const store = globalThis.__DEVOS_API_HEALTH__ || (globalThis.__DEVOS_API_HEALTH__ = Object.create(null))
  store['@devos-dsh/dsh-saynext'] = {
    ...(store['@devos-dsh/dsh-saynext'] || {}),
    host: { version: '0.3.3', ok: missing.length === 0, handles, missing, degraded, checkedAt: Date.now() },
  }
}

export function apply(ctx, config) {
  reportSaynextApiHealth(ctx)
  const maxSuggestionChars = Number.isFinite(config?.maxSuggestionChars)
    ? Math.min(MAX_SUGGESTION_CHARS, Math.max(MIN_SUGGESTION_CHARS, Math.round(config.maxSuggestionChars)))
    : DEFAULT_MAX_SUGGESTION_CHARS
  const customPrompt = typeof config?.customPrompt === 'string' ? config.customPrompt.trim() : ''
  const systemPrompt = customPrompt !== '' ? customPrompt : buildDefaultSystem(maxSuggestionChars)
  const maxOutputChars = Math.max(MAX_OUTPUT_CHARS, maxSuggestionChars * 4)

  /** Пользовательские параметры работы плагина. */
  const options = {
    enabled: config?.enabled !== false,
    cooldownMs: Number.isFinite(config?.cooldownMs) ? Math.max(0, config.cooldownMs) : 0,
    minTranscriptChars: Number.isFinite(config?.minTranscriptChars)
      ? Math.max(0, config.minTranscriptChars)
      : 40,
    timeoutMs: Number.isFinite(config?.timeoutMs) ? Math.max(1000, config.timeoutMs) : 20000,
    provider: typeof config?.provider === 'string' ? config.provider.trim() : '',
    model: typeof config?.model === 'string' ? config.model.trim() : '',
    reasoningEffort: EFFORT_POLICIES.includes(config?.reasoningEffort) ? config.reasoningEffort : 'default',
    maxSuggestionChars,
    customPrompt,
  }

  /** @type {Map<string, {sessionId: string, text: string, turn: number, rev: number, at: number}>} */
  const bank = new Map()
  /** @type {Set<string>} 正在为哪些会话要句子 */
  const busy = new Set()
  /** @type {Map<string, number>} 每条会话上一次问模型的时间，用于冷却 */
  const lastAskAt = new Map()
  /** @type {Map<string, number>} 每条会话最近结束的回合号：迟到的生成据此丢弃 */
  const latestTurn = new Map()
  /** @type {Map<string, string>} 每条会话上一句建议：旧条目会被下线，这里留底用于查重 */
  const lastText = new Map()
  /** 落盘镜像：配置值经 YAML 往返会被折行，字符串里出现换行时 JSON.parse 必失败，
   * 所以另存一份原样 JSON，重启时谁的 rev 新就用谁。 */
  const CACHE = join(saynextDir(), 'cache.json')
  /** 先按原样解析；失败就把折行还原成空格再试一次。 */
  function parseHint(raw) {
    if (typeof raw !== 'string' || raw === '') return undefined
    try {
      return JSON.parse(raw)
    } catch {
      // 继续尝试折叠还原
    }
    try {
      return JSON.parse(raw.replace(/\s*\r?\n\s*/g, ' '))
    } catch {
      return undefined
    }
  }
  function readMirror() {
    // 测试进程不碰真实镜像：否则用例之间会互相污染回合号。
    if (process.env.DSH_SAYNEXT_TEST === '1') return undefined
    try {
      return parseHint(readFileSync(CACHE, 'utf8'))
    } catch {
      return undefined
    }
  }
  function writeMirror(payload) {
    if (process.env.DSH_SAYNEXT_TEST === '1') return
    try {
      mkdirSync(saynextDir(), { recursive: true, mode: 0o700 })
      writeFileSync(`${CACHE}.tmp`, payload, { mode: 0o600 })
      renameSync(`${CACHE}.tmp`, CACHE)
    } catch (error) {
      trace(`mirror FAILED ${describe(error)}`)
    }
  }
  let rev = 0
  const fromConfig = parseHint(config?.hint)
  const fromMirror = readMirror()
  const cached = (fromMirror?.rev ?? -1) > (fromConfig?.rev ?? -1) ? fromMirror : fromConfig
  if (config?.hint && fromConfig === undefined && fromMirror === undefined) trace('skip invalid cached hint')
    if (Array.isArray(cached?.items)) {
      for (const entry of cached.items.slice(-MAX_ITEMS)) {
        if (typeof entry?.sessionId !== 'string' || !entry.sessionId || typeof entry.text !== 'string'
          || !entry.text || !Number.isSafeInteger(entry.turn) || entry.turn < 0) continue
        bank.set(entry.sessionId, entry)
        lastText.set(entry.sessionId, entry.text)
        latestTurn.set(entry.sessionId, entry.turn)
      }
      if (Number.isSafeInteger(cached.rev) && cached.rev >= 0 && cached.rev < Number.MAX_SAFE_INTEGER - 1) rev = cached.rev
  }

  ctx.inject?.(['commands'], scope => {
    scope?.commands?.register({
      name: 'saynext-goal',
      description: 'Показать сводку текущего диалога для подсказок или задать общую цель',
      input: { hint: '[новая цель или clear]' },
      handler: ({agent, rawInput}) => {
        const value = (rawInput ?? '').trim()
        if (!value) return {kind: 'success', text: frameTranscript(agent.session).summary}
        if (value.length > 240) return {kind: 'error', text: 'Сократите формулировку цели до 240 символов.'}
        return {kind: 'success', text: value === 'clear' ? 'Восстановлено автоматическое извлечение цели из диалога.' : 'Обновлена цель текущего диалога: ' + value}
      },
    })
  })

  trace(`apply pid=${process.pid} enabled=${options.enabled} cooldownMs=${options.cooldownMs} minTranscriptChars=${options.minTranscriptChars} timeoutMs=${options.timeoutMs} maxSuggestionChars=${options.maxSuggestionChars} customPrompt=${customPrompt !== ''}`)

  trace(`services sessions.list=${typeof ctx.sessions?.list} sessions.get=${typeof ctx.sessions?.get} llm=${typeof ctx.llm?.stream} settings=${typeof ctx.settings?.update}`)

  /** 前几次事件不论是否感兴趣都记一行：先确认「事件到底来没来、参数顺序是什么」。 */
  let seen = 0

  function onTurnEnd(session, event, via) {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return
    const turn = Number(event?.data?.turn ?? 0)
    if (latestTurn.get(sessionId) === turn) {
      trace(`skip handled session=${sessionId} turn=${turn} via=${via}`)
      return
    }
    trace(`turn/end session=${sessionId} turn=${turn} via=${via}`)

    latestTurn.set(sessionId, turn)

    if (!options.enabled) {
      trace(`skip disabled session=${sessionId}`)
      return
    }
    if (busy.has(sessionId)) {
      trace(`skip busy session=${sessionId}`)
      return
    }
    const last = lastAskAt.get(sessionId) ?? 0
    if (options.cooldownMs > 0 && Date.now() - last < options.cooldownMs) {
      trace(`skip cooldown session=${sessionId} since=${Date.now() - last}ms`)
      return
    }
    busy.add(sessionId)
    lastAskAt.set(sessionId, Date.now())
    void ask(session, sessionId, turn)
      .catch((error) => {
        trace(`ask FAILED ${describe(error)}`)
      })
      .finally(() => { busy.delete(sessionId) })
  }

  function handleEvent(a, b, label) {
    // 参数顺序不能想当然：谁长得像事件就以谁为准（老版本是 (session, event)）。
    const event = b && typeof b.type === 'string' ? b : a && typeof a.type === 'string' ? a : null
    const session = b && typeof b.id === 'string' ? b : a && typeof a.id === 'string' ? a : null
    if (seen < 5) {
      seen += 1
      trace(`event #${seen} bus=${label} a=${a === null ? 'null' : typeof a} b=${b === null ? 'null' : typeof b} type=${event?.type ?? '?'} sid=${session?.id ?? '?'}`)
    }
    if (event?.type !== 'turn/end') return
    if (event?.data?.reason?.kind !== 'completed') return
    onTurnEnd(session, event, `event:${label}`)
  }

  // 事件不是全局广播：dsh-session 派发时用 entry.emitCtx（进入会话时的那个 ctx）
  // 调 ctx.events.dispatch，能被派到的只有它的祖先和同源的子树。插件若被挂在这条
  // 链路之外的旁支上，自己这个 ctx 就一条都收不到——启动时正是这个样子。
  // root 既是所有 ctx 的祖先、又是派发起点，挂上去无论方向都收得到。
  const buses = new WeakSet()
  let attached = 0
  function attachBus(target, label) {
    if (target === null || target === undefined) return false
    if (typeof target.on !== 'function') return false
    if (buses.has(target)) return false
    buses.add(target)
    attached += 1
    target.on('session/event', (a, b) => handleEvent(a, b, label))
    trace(`bus attach ${label}`)
    return true
  }

  const rootCtx = (ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx[ROOT_CONTEXT_KEY] : undefined) ?? ctx
  attachBus(ctx, 'ctx')
  if (rootCtx !== null && rootCtx !== undefined && rootCtx !== ctx) attachBus(rootCtx, 'root')

  // 启动时序兜底：开机瞬间插件可能比会话早接好，先静一会儿；若一直没事件而
  // 会话已经存在，就在 root 与 store 上再挂一次（重复挂由 latestTurn 去重）。
  const watchdogs = []
  for (const delayMs of [8000, 30000]) {
    const timer = setTimeout(() => {
      if (seen > 0) return
      let hasSessions = false
      try {
        hasSessions = (ctx.sessions?.list?.() ?? []).length > 0
      } catch {
        hasSessions = false
      }
      trace(`bus silent ${delayMs}ms events=0 sessions=${hasSessions} attached=${attached}`)
      if (!hasSessions) return
      if (rootCtx !== undefined && rootCtx !== null && rootCtx !== ctx) attachBus(rootCtx, 'root-retry')
      attachBus(ctx.sessions, 'store')
    }, delayMs)
    timer.unref?.()
    watchdogs.push(timer)
  }

  // 兜底：事件总线若因内核版本变化不再派发，就直接看会话日志。log 是内核的私有
  // 字段，这里只在它确实是数组时才用；拿不到就安静地只靠事件。
  const scanned = new Map()
  // 会话表可能有多个来源（作用域化的 ctx、根上下文、直接解析服务）；取并集而不是只信一个，
  // 免得某个会话在某个入口下不可见就永远等不到建议。
  const sessionSources = () => {
    const out = []
    for (const holder of [ctx, rootCtx, ctx.get?.('sessions'), rootCtx?.get?.('sessions')]) {
      if (holder === undefined || holder === null) continue
      const store = typeof holder.list === 'function' ? holder : holder.sessions
      if (store === undefined || store === null) continue
      try {
        const list = store.list?.()
        if (Array.isArray(list)) out.push(...list)
      } catch {
        // 这一处不可用就跳过
      }
    }
    const seen = new Set()
    return out.filter((session) => {
      const id = String(session?.id ?? '')
      if (id === '' || seen.has(id)) return false
      seen.add(id)
      return true
    })
  }
  const timer = setInterval(() => {
    let list = []
    try {
      list = sessionSources()
    } catch {
      return
    }
    if (list.length === 0) {
      trace('poll sees no sessions')
      return
    }
    for (const session of list) {
      const log = session?.log
      if (!Array.isArray(log)) continue
      // 第一次见到这条会话只记位置，不补算历史回合，免得重启瞬间对所有会话各发一次请求。
      if (!scanned.has(session.id)) {
        scanned.set(session.id, log.length)
        continue
      }
      const from = scanned.get(session.id)
      scanned.set(session.id, log.length)
      for (let i = from; i < log.length; i += 1) {
        const e = log[i]
        if (e?.type === 'turn/end' && e?.data?.reason?.kind === 'completed') onTurnEnd(session, e, 'poll')
      }
    }
  }, 3000)
  if (typeof timer?.unref === 'function') timer.unref()

  ctx.on('dispose', () => {
    for (const watchdog of watchdogs) clearTimeout(watchdog)
    clearInterval(timer)
  })


  /**
   * @param {any} session
   * @param {string} sessionId
   * @param {number} turn
   */
  async function ask(session, sessionId, turn) {
    const turnEndAt = Date.now()
    const resolved = resolveModel(session)
    trace(`ask session=${sessionId} provider=${resolved.provider} model=${resolved.model} source=${resolved.source}`)
    if (resolved.provider === undefined || resolved.model === undefined) {
      // 这一轮没有可用的模型信息：不猜、不硬编码默认值，只留下可诊断的痕迹。
      trace(`skip no provider/model session=${sessionId}（会话未声明模型时可能发生）`)
      return
    }

    const framed = frameTranscript(session, turn)
    if (framed.prompt === '') {
      trace(`skip transcript session=${sessionId} reason=${framed.reason ?? 'unknown'}`)
      return
    }
    if (framed.chars < options.minTranscriptChars) {
      trace(`skip transcript session=${sessionId} reason=too-short chars=${framed.chars} < ${options.minTranscriptChars}`)
      return
    }

    // 上一句还挂在界面上时，模型很容易原样再给一遍，用户看到的就是
    // 「答完了建议却没变」。把上一句当作要避开的内容，重复就再要一次。
    const previous = lastText.get(sessionId) ?? ''
    const rankSession = {deriveMessages: () => framed.messages}
    const first = await complete(resolved.provider, resolved.model, framed.prompt, sessionId, previous)
    let result = first
    let text
    // 干净候选（过了全部闸门）按排序取前三条，一起下发，供界面上 Tab 切换
    let clean = []
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      if (result.text.trim() === '') {
        trace(`skip marker session=${sessionId} reason=empty-output`)
        return
      }
      if (result.text.trimStart().split('\n', 1)[0].trim() === '<skip>') {
        trace(`skip marker session=${sessionId} reason=skip-token`)
        return
      }
      const ranked = rankCandidates(result.text, rankSession, previous, result.complete, framed.requests)
      const best = ranked[0]
      if (best?.reason === null) {
        text = best.text
        clean = ranked.filter((item) => item.reason === null).map((item) => item.text).slice(0, 3)
        break
      }
      // 不因为单条候选的 unsupported 就放弃整轮：排序已把干净候选排在前面，
      // 走到这里说明所有候选都有毛病，交给重问与降级采纳处理。
      if ((!best && !result.complete) || attempt === 2) return
      trace(`retry candidates reason=${best?.reason ?? 'format'}`)
      result = await complete(resolved.provider, resolved.model,
        retryPrompt(framed.prompt, best?.reason), sessionId, previous)
    }
    if (!text) return
    // 生成期间又结束了一轮：这条已经过期，别再放回去
    if (latestTurn.get(sessionId) !== turn) {
      trace(`discard stale result session=${sessionId} turn=${turn} now=${latestTurn.get(sessionId)}`)
      return
    }

    // LRU：更新已有会话时先摘掉再放回，让它排到队尾，不被当成最旧的一条淘汰
    lastText.set(sessionId, text)
    bank.delete(sessionId)
    const finishedAt = Date.now()
    const latencyMs = finishedAt - turnEndAt
    // 候选按「选中的那条在前」排：老客户端只读 text，新客户端可以 Tab 切
    const candidates = clean.length === 0 || clean[0] !== text
      ? [text, ...clean.filter((item) => item !== text)].slice(0, 3)
      : clean
    bank.set(sessionId, {
      sessionId, text, candidates, turn, rev: ++rev, at: finishedAt, turnEndAt, latencyMs,
      model: resolved.provider && resolved.model ? `${resolved.provider}/${resolved.model}` : null,
      promptVersion: PROMPT_VERSION,
      nCandidates: candidates.length,
    })
    trace(`generate ok session=${sessionId} turn=${turn} latency=${latencyMs}ms`)
    while (bank.size > MAX_ITEMS) {
      const oldest = bank.keys().next()
      if (oldest.done) break
      bank.delete(oldest.value)
      // 顺带把这条会话的旁路状态清掉，避免长期运行时无界增长
      lastAskAt.delete(oldest.value)
      latestTurn.delete(oldest.value)
      lastText.delete(oldest.value)
    }
    await publish()
  }

  /**
   * 这一轮用的是哪个模型。
   * 首选会话请求头里解析出来的 provider/model；请求头没有时退到会话自身的
   * 两个字段（同样要求是字符串）。都拿不到就返回 undefined，由调用方跳过。
   * @returns {{provider?: string, model?: string, source: string}}
   */
  /** 取还活着的 llm 服务：优先当前 ctx，其次 root，最后退回闭包里的 ctx。 */
  function llmService() {
    for (const candidate of [ctx, rootCtx]) {
      try {
        const service = candidate?.get?.('llm')
        if (service !== null && typeof service?.stream === 'function') return service
      } catch (error) {
        trace(`llm lookup failed ${describe(error)}`)
      }
    }
    return ctx.llm
  }

  function resolveModel(session) {
    // 显式配置优先：多会话混用同一模型时，用户可能想固定一个更便宜的。
    if (options.provider !== '' && options.model !== '') {
      return { provider: options.provider, model: options.model, source: 'config' }
    }
    const header = safe(() => session?.requestHeader?.()?.config)
    if (isText(header?.provider) && isText(header?.model)) {
      return { provider: header.provider, model: header.model, source: 'header' }
    }
    const provider = safe(() => session?.provider)
    const model = safe(() => session?.model)
    if (isText(provider) && isText(model)) {
      return { provider, model, source: 'session' }
    }
    return { provider: undefined, model: undefined, source: 'none' }
  }

  /**
   * 向模型要一句话。
   * @returns {Promise<{text: string, complete: boolean}>}
   */
  const effortCache = new Map()
  /** 取该模型可选档位里最高的一档；拿不到就返回 undefined（交给适配器默认）。 */
  /** 按配置决定思考档：default 不指定，max 才去问模型要最高档，低/中/高直接透传。 */
  async function effortFor(provider, model, signal) {
    if (options.reasoningEffort === 'max') return highestEffort(provider, model, signal)
    if (options.reasoningEffort === 'default') return undefined
    return options.reasoningEffort
  }

  async function highestEffort(provider, model, signal) {
    const key = `${provider}/${model}`
    if (effortCache.has(key)) return effortCache.get(key)
    let top
    try {
      const info = await llmService().resolveModelInfo?.(provider, model, signal)
      const list = info?.reasoning?.efforts
      if (Array.isArray(list) && list.length > 0) {
        const last = list[list.length - 1]
        top = typeof last?.id === 'string' ? last.id : undefined
      }
    } catch (error) {
      trace(`resolveModelInfo failed ${describe(error)}`)
    }
    effortCache.set(key, top)
    trace(`effort ${key} = ${top ?? 'default'}`)
    return top
  }

  async function complete(provider, model, prompt, sessionId, avoid = '') {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs)
    let raw = ''
    let normalStop = false
    /** 硬超时定时器：上游若不理 abort，靠它把 busy 放掉。 */
    let deadline
    try {
      const ask = avoid === ''
        ? prompt
        : `${prompt}\n\nВ прошлом ходе ты уже предлагал «${avoid}» — не повторяй эту формулировку, предложи другой вариант.`
      const messages = [await userMessage(ask)]
      // Сбор потока вынесен в отдельный Promise: даже если провайдер игнорирует abort,
      // гонка ниже завершится по timeoutMs и освободит busy для сессии.
      const collected = (async () => {
        const effort = await effortFor(provider, model, controller.signal)
        const request = {
          provider,
          model,
          messages,
          system: systemPrompt,
          maxTokens: MAX_TOKENS,
          purpose: 'saynext',
          sessionId,
          signal: controller.signal,
        }
        if (effort !== undefined) request.reasoningEffort = effort
        const stream = llmService().stream(request)
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            const remaining = maxOutputChars - raw.length
            raw += chunk.text.slice(0, remaining)
            if (chunk.text.length > remaining) {
              // Данных уже достаточно — прерываем поток, чтобы не тратить лишние токены.
              controller.abort()
              break
            }
          } else if (chunk?.type === 'error') {
            trace(`stream error ${describe(chunk?.reason ?? chunk)}`)
            break
          } else if (chunk?.type === 'finish') {
            normalStop = chunk.reason?.kind === 'stop'
            if (chunk?.reason?.kind === 'error') {
              trace(`stream finish error ${describe(chunk.reason)}`)
            }
            break
          }
        }
      })().catch((error) => {
        normalStop = false
        trace(`stream aborted ${describe(error)}`)
      })

      const outcome = await Promise.race([
        collected.then(() => 'settled'),
        new Promise((resolve) => { deadline = setTimeout(() => resolve('timeout'), options.timeoutMs) }),
      ])
      if (outcome === 'timeout') {
        controller.abort()
        // 已收到的完整行照样可用，末尾半句交给 parseCandidates 判断
        trace(`hard timeout ${options.timeoutMs}ms session=${sessionId} kept=${raw.length}`)
      }
    } catch (error) {
      normalStop = false
      trace(`stream aborted ${describe(error)}`)
    } finally {
      clearTimeout(timer)
      clearTimeout(deadline)
    }
    return { text: raw, complete: normalStop && !controller.signal.aborted }
  }

  /** Убирает нумерацию, маркеры списка, кавычки; отбрасывает слишком длинные и служебные строки. */
  function cleanCandidate(line) {
    let one = String(line ?? '').trim()
    // Снимаем остатки markdown (кодовые блоки, жирный шрифт, инлайн-код).
    one = one.replace(/```[a-zA-Z]*/g, '').replace(/\*\*/g, '').replace(/`/g, '')
    one = one.replace(/^[-*•·]\s*/, '').replace(/^\d+[.、)）]\s*/, '')
    one = one.replace(/^[「『"'«（(]+/, '').replace(/[」』"'»）)]+$/, '')
    one = one.replace(/\s+/g, ' ').trim()
    if (one === '' || /^[-*_=]{3,}$/.test(one)) return ''
    const cjk = (one.match(/[\u4e00-\u9fff]/g) ?? []).length
    const maxCjk = Math.max(72, Math.round(options.maxSuggestionChars / 2))
    if (cjk > maxCjk || one.length > options.maxSuggestionChars) return ''
    if (/^(?:例|说明|注意|备注|пример|пояснение|примечание|заметка|note|example)[：:]/iu.test(one)) return ''
    return one
  }

  /**
   * 把一次输出拆成最多三条候选（去重、去掉不合格行）。
   * complete=false 表示输出被截断：末尾没有换行的那一段可能只是半句，直接丢掉。
   */
  function parseCandidates(raw, complete = true) {
    const out = []
    const text = String(raw ?? '')
    const lines = text.split('\n')
    if (!complete && !text.endsWith('\n')) lines.pop()
    for (const line of lines) {
      let value = line.trim().replace(/^(?:[-*•·]|\d+[.、)）])\s*/u, ''), support = ''
      if (!value || value.startsWith('```')) continue
      if (value === '<skip>') break
      if (/^[{[]/u.test(value)) {
        let pair
        try { pair = JSON.parse(value) } catch { continue }
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(item => typeof item === 'string')) continue
        value = pair[0]
        support = pair[1]
        if (!support.trim() || /[\r\n]/u.test(value)) continue
      }
      const candidate = cleanCandidate(value)
      if (!candidate || /^[{[]/u.test(candidate) || candidate === '<skip>' || out.some(item => item.text === candidate)) continue
      out.push({text:candidate, support:support.trim()})
      if (out.length === 3) break
    }
    return out
  }

  function rankCandidates(raw, session, previous, complete = true, requests = frameTranscript(session).requests ?? []) {
    // 同一次生成已结合整个上下文排好序，筛选只跳过不可用的候选。
    return parseCandidates(raw, complete)
      .map(({text,support}) => ({text, reason: judgeSuggestion(text, session, previous, requests, support)}))
      .sort((a, b) => Number(a.reason !== null) - Number(b.reason !== null))
  }

  // Экспорт внутренних функций для тестов и офлайн-оценки при DSH_SAYNEXT_TEST=1.
  if (process.env.DSH_SAYNEXT_TEST === '1') {
    globalThis.__saynextTest = { system: systemPrompt, buildDefaultSystem, maxSuggestionChars: options.maxSuggestionChars, frameTranscript, judgeSuggestion, rankCandidates, parseCandidates, tidy }
  }

  /** 这条会话里 AI 最后一条说了什么（用来判断建议是不是在复述它）。 */
  function lastAssistantText(session) {
    const all = session?.deriveMessages?.() ?? []
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]?.role !== 'assistant') continue
      const text = textOf(all[index])
      if (text !== '') return text
    }
    return ''
  }

  /** 用户在本会话里最后说的那句话（用来拦住「把用户的原话再当建议」）。 */
  function lastUserText(session) {
    let all
    try {
      all = session?.deriveMessages?.()
    } catch {
      all = undefined
    }
    if (!Array.isArray(all)) return ''
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (!isDirectUser(all[index])) continue
      const text = textOf(all[index])
      if (text !== '') return text
    }
    return ''
  }

  function echoes(text, source) {
    const target = String(text ?? '').replace(/\s+/g, '')
    if (target.length < 10) return false
    const body = String(source ?? '').replace(/\s+/g, '')
    if (body === '') return false
    return body.includes(target)
  }

  function shortReplyCore(text) {
    return text.toLowerCase().trim().replace(/[。.!！…]+$/gu, '')
      .replace(/^(?:那就|现在|确认|直接|就|先)(?=.+)/u, '').replace(/吧$/u, '')
      .replace(/^(?:тогда|сейчас|просто|сразу|давай)\s+(?=.+)/u, '')
  }

  // Короткое согласие допускается, только если ассистент уточняет запуск уже выбранного пользователем действия.
  function confirmsRequest(text, session) {
    const reply = shortReplyCore(text)
    const user = lastUserText(session).trim().toLowerCase()
    const answer = lastAssistantText(session).trim().toLowerCase()
    const questions = answer.match(/[？?]/gu) ?? []
    if (questions.length !== 1 || /还是|或者|或是|\bor\b|\bили\b/u.test(answer)) return false
    const tail = answer.split(/[。！!；;\n]|\.(?=\s|$)/u).at(-1).trim()
    const zh = /^(?:是否|要不要|需要我|要我|可以|需要|我来|我|现在|直接|开始|先)*([^，,、？?]+?)(?:吗|么)?[？?]$/u.exec(tail)
    const en = /^(?:shall i|should i|do you want me to) (.+?)\?$/u.exec(tail)
    const ru = /^(?:(?:нужно|надо|стоит)\s+ли\s+(?:сейчас\s+)?|можно\s+(?:сейчас\s+)?|хотите\s+)?(запустить|начать|выполнить|сделать|продолжить|применить|установить|обновить|перезапустить|удалить|сохранить|отправить|запушить|проверить)(?:\s+([^,.;?]+))?\?$/u.exec(tail)
    const action = (en ? en[1] : ru ? [ru[1], ru[2]].filter(Boolean).join(' ') : zh?.[1])?.trim()
    if (!action || /还是|或者|并且|顺便|然后|以及|\band\b|\bили\b|\bи\s+заодно\b|继续$|^continue$|^продолжить$/u.test(action)) return false
    if (/别|暂缓|不要|不(?:要|能|用|准|必)|禁止|如果|是否|还是|或者|或是|我来|我自己|[？?]|\b(?:not|never|unless|if)\b|don't|\b(?:не\s+(?:надо|нужно|стоит|делай)|если|или|я\s+сам)\b/u.test(user)) return false
    const verb = [...segmentWords(action)].find(part => part.isWordLike)?.segment
    if (!verb) return false
    const requested = user.split(/[。！!；;，,\n]|\.(?=\s|$)/u).some(part => {
      const task = part.trim().replace(/^(?:(?:请|帮我|给我|麻烦|直接|你来|先|现在|我决定|我要你)|(?:please|could you|i want you to|пожалуйста|сделай|можешь|нужно|надо|давай)\s+)*/u, '')
      if (task === action) return true
      if (action !== verb || !task.startsWith(en || ru ? action + ' ' : action)) return false
      // Если спросили только глагол, исходная фраза пользователя может быть длиннее; простое описание или вопрос не считается заказом действия.
      return task !== part.trim()
    })
    if (!requested) return false
    if (/^(?:好[的呀]?|可以|行|做|继续|ok(?:ay)?|yes|sure|go ahead|да|давай|делай|начинай|хорошо|подтверждаю|согласен|ок|окей|продолжай)$/u.test(reply)) return true
    return reply === action || verb === reply || (reply.length === 1 && verb.length === 2 && verb.endsWith(reply))
  }

  function blandReason(text) {
    if (text === '') return 'empty'
    const flat = text.replace(/\s+/g, '').replace(/[。.!！?？…]+$/gu, '')
    // Якорем считаем латиницу/цифры, китайские глаголы действия или русские глаголы/конкретные объекты.
    const anchorOrVerb = /[0-9A-Za-z]|(跑|改|删|加|装|查|写|建|拆|测|验|对比|回滚|合并|提交|确认|打开|读|打印|抓|导出|压测|调|修|替换|冻结|发布|截图|重跑|核对|补|停|看|找|搜|启动|清理|画|列|比|算|对齐|重构|定位|排查|复现|梳理|迁移|升级|回退|推送)|(запуст|провер|сдела|добав|удал|исправ|перевед|собер|установ|обнов|откро|покаж|объясн|сравн|откат|запуш|закоммит|настро|созда|перепиш|убер|включ|выключ|найд|поправ|прогон|подготов|протест|вынес|перенес|посмотр|прочита|разбер)/iu
    const lead = /^(好的?|好呀|可以|行|嗯+|对|是|没错|收到|明白了?|了解了?|谢谢|多谢|ok|okay|sure|да|ок|окей|хорошо|ладно|понял|понятно|ясно|спасибо|супер|отлично|согласен)[，,、:：\s]+/iu
    if (/^(好的?|好呀|可以|行|嗯+|对|是|没错|收到|明白了?|了解了?|谢谢|多谢)[。！!….]*$/i.test(flat)) return 'agreement'
    const stripped = flat.replace(lead, '')
    if (stripped !== flat && (stripped === '' || !anchorOrVerb.test(stripped))) return 'agreement'
    if (/^(继续|接着|往下)(吧|啊|干|搞|来)?$/.test(flat)) return 'agreement'
    // Пустые подтверждения на английском и русском без конкретного действия.
    const latin = flat.toLowerCase().replace(/[^a-z]/g, '')
    if (latin !== '' && /^[a-z]+$/.test(flat.toLowerCase().replace(/[^a-z0-9\p{Script=Han}\p{Script=Cyrillic}]/gu, '')) &&
        /^(ok|okay|okey|sure|yes|yeah|yep|goahead|goon|continue|soundsgood|gotit|alright|allright|agree|agreed|correct|right|nice|cool|great|perfect|thanks|thx)$/.test(latin)) {
      return 'agreement'
    }
    const cyr = flat.toLowerCase().replace(/[^а-яё]/gu, '')
    if (cyr !== '' && !/[0-9A-Za-z\p{Script=Han}]/u.test(flat) &&
        /^(да|ага|угу|ок|окей|хорошо|ладно|понял|поняла|понятно|ясно|принято|спасибо|благодарю|супер|отлично|круто|здорово|класс|согласен|согласна|верно|точно|давай|дальше|продолжай|продолжим|поехали|погнали|вперед|вперёд|делай|начинай|готово|идет|идёт)$/.test(cyr)) {
      return 'agreement'
    }
    if (stripped !== flat && /^(ok|okay|sure|yes|goahead|goon|continue|soundsgood|gotit|alright|да|ок|окей|хорошо|ладно|давай|дальше|продолжай|делай|начинай)$/u.test(stripped.toLowerCase().replace(/[^a-zа-яё]/gu, ''))) {
      return 'agreement'
    }
    const core = shortReplyCore(flat)
    if (!/[\p{L}\p{N}]/u.test(core)) return 'fragment'
    if ([...core].length < 3 && !(/(?:何|谁|哪|几|多久|多大)/u.test(core) && /[？?]$/u.test(text))) return 'short'
    if (/(?:闭环|赋能|抓手|打法|颗粒度|拉齐).*(?:闭环|赋能|抓手|打法|颗粒度|拉齐)/u.test(flat)) return 'jargon'
    if (/^(?:再|先)?(?:看看|检查|处理|优化|推进|验证)(?:一下|一下吧)?[。！!]?$/u.test(flat)) return 'vague'
    if (/^[\w./:\\-]+$/u.test(text) && /[./_]/u.test(text)) return 'fragment'
    return null
  }

  /** Проверяет, не говорит ли подсказка о самом плагине, когда пользователь его не обсуждал. */
  function selfTalk(text, context) {
    const flat = String(text ?? '')
    if (!/(插件|灰字|胶囊|saynext|say-next|dsh-saynext)/i.test(flat)) return false
    const recent = context.join('\n')
    return !/(插件|灰字|胶囊|saynext|say-next)/i.test(recent)
  }

  // Решающие формулировки должны опираться на явные слова пользователя, а не на варианты, предложенные ассистентом.
  function unsupportedCommitment(text, session, requests, support) {
    const branches = /或者|要么|还是.{1,60}[?？]|\beither\b|\bor\b.{0,90}\?|\bили\b.{0,90}\?/iu.test(lastAssistantText(session))
    const claim = /我(?:手[上里]|这边|目前|现在|已经|暂时)?(?:没有|没[有拿]|只有|已经选|决定|同意)|\bi (?:do not have|don't have|have no|chose|agreed)\b|у\s+меня\s+(?:нет|только|есть|уже)|я\s+(?:уже\s+)?(?:выбрал|решил|согласен|подтверждаю)/iu
    const change = /清掉|清空|清除|删掉|删除|卸载|覆盖|付款|扣款|支付|投放|发布|重启|改成|改为|切换到|替换为|\b(?:delete|uninstall|overwrite|pay|publish|restart|switch to|replace with)\b|\b(?:удал(?:и|ить)|очист(?:и|ить)|перезапиш(?:и|ите)|оплат(?:и|ить)|опублику(?:й|йте)|перезапуст(?:и|ить)|замен(?:и|ить)\s+на|переключ(?:и|ись)\s+на)\b/iu
    const clauses = text.match(/[^，,；;。！？!?\n]+[？?]?/gu) ?? []
    const question = /[?？]$|(?:吗|么)[。！!]*$/u.test(text)
    const positive = clauses.filter(c => !/[？?]$|[吗么]$/u.test(c) && !/别|不(?:要|用|再|必|能)|暂不|无需|停止|\b(?:not|never)\b|don't|\bне\s+(?:надо|нужно|удаляй|меняй|перезаписывай|очищай)\b/iu.test(c))
    const operations = positive.map(clause => {
      const match = change.exec(clause)
      if (!match) return null
      const after = clause.slice(match.index + match[0].length)
      if (/^(?:前|后|时|记录|状态|日志|失败|次数|费用)/u.test(after)) return null
      const before = clause.slice(0, match.index).trim()
      if (/(?:查明|检查|核实|比较|解释|说明|列出|看看|确认是否|了解)(?:一下)?$|\b(?:explain|compare|investigate)\s*$|(?:объясн(?:и|ите)|сравн(?:и|ите)|провер(?:ь|ьте)|покаж(?:и|ите))\s*$/iu.test(before)) return null
      return match[0]
    }).filter(Boolean)
    const personal = clauses.find(c => claim.test(c))
    if (!support && !personal && !operations.length) {
      return branches && !question && !confirmsRequest(text, session)
    }
    if (support.length < 2 || !text.includes(support)) return true
    if (operations.some(action => !support.includes(action) || support === action)) return true
    if (personal && (!personal.includes(support) || !claim.test(support) || !support.replace(claim, '').trim())) return true
    return !requests.some(request => request.split(/[，,。；;！!\n]/u).some(clause => {
      if (!clause.includes(support) || /[？?]|是否|能否|为什么|怎么|如果|假如|\b(?:if|whether|why)\b|\b(?:если|почему|зачем|можно\s+ли|стоит\s+ли)\b/iu.test(clause)) return false
      if (operations.length && /不要|先别|禁止|不能|别再|暂不|\b(?:not|never)\b|don't|\bне\s+(?:надо|нужно|удаляй|меняй)\b/iu.test(clause)) return false
      if (branches && !personal && !question) {
        const choice = clause.trim().replace(/^(?:请你?|帮我|我选(?:择)?|我决定|就用|就按|先|выбираю|я\s+решил|давай|бер[её]м|\s)+/iu, '')
        return clause.trim() === support || choice.startsWith(support)
      }
      return true
    }))
  }

  function judgeSuggestion(text, session, previous, requests = [lastUserText(session)], support = '') {
    if (text === '') return 'empty'
    if (previous && text === previous) return 'duplicate'
    if (requests.some(request => defersRequest(text, request))) return 'defers-request'
    const bland = blandReason(text)
    if (bland !== null && !(['agreement', 'short'].includes(bland) && confirmsRequest(text, session))) return bland
    if (echoes(text, lastAssistantText(session))) return 'echo'
    if (echoes(text, lastUserText(session))) return 'repeat-user'
    if (aiVoice(text)) return 'address'
    if (assistantVoice(text)) return 'assistant-voice'
    if (selfTalk(text, [...requests, lastAssistantText(session)])) return 'selftalk'
    if (unsupportedCommitment(text, session, requests, support)) return 'unsupported'
    return null
  }

  /** Повторный запрос с конкретным пояснением, почему первый вариант был отклонён. */
  function retryPrompt(prompt, reason) {
    const feedback = {
      'defers-request': 'Этот вариант самовольно откладывает задачу пользователя. Предложи конкретный шаг по текущей цели или выведи <skip>.',
      short: 'Слишком короткая и неоднозначная фраза. Если пользователь ещё должен сделать выбор — выведи <skip>, не растягивай пустое согласие.',
      agreement: 'Предыдущий вариант был пустым согласием. Не подтверждай действие, если пользователь его ещё не выбирал; предложи содержательный следующий шаг или выведи <skip>.',
      echo: 'Предыдущий вариант повторял слова ассистента. Вернись к задаче пользователя: что ещё осталось сделать или уточнить?',
      'repeat-user': 'Предыдущий вариант повторял уже сказанное пользователем. С учётом новых результатов, что пользователю нужно дальше?',
      address: 'Предыдущий вариант звучал как реплика ассистента, а не пользователя. Сформулируй сообщение от лица пользователя.',
      'assistant-voice': 'Предыдущий вариант описывал дальнейшие действия самого ассистента от первого лица. Сформулируй фразу, которую пользователь сейчас скажет ассистенту.',
      duplicate: 'Этот вариант уже предлагался в прошлом ходе. Проверь, есть ли новый осмысленный шаг.',
      selftalk: 'Пользователь не обсуждает этот плагин. Вернись к основной теме диалога.',
      fragment: 'Предыдущий вариант содержал только имя или путь. Сформулируй законченную фразу.',
      jargon: 'Слишком общие слова. Укажи конкретный объект, проверку или правку.',
    }[reason] ?? 'Сформулируй конкретное и понятное сообщение от лица пользователя.'
    return `${prompt}\n${feedback} Если подходящего варианта нет, выведи только <skip>.`
  }

  function aiVoice(text) {
    if (/[?？]$/u.test(text)) return /^(?:要我帮你|需要我帮你|нужно\s+ли\s+мне|хотите,\s*я|могу\s+ли\s+я)/iu.test(text)
    return /^(?:你|您)(?:可以先|需要先|不妨|最好先)|^(?:我可以帮你|要我帮你|需要我帮你)|^(?:вы\s+можете\s+сначала|вам\s+стоит\s+сначала|я\s+могу\s+помочь)/iu.test(text)
  }

  /** Отсекает подсказки, сформулированные как самоотчёт ассистента о его будущих действиях. */
  function assistantVoice(text) {
    if (/(?:结果|回头|稍后|等(?:一下|会儿))[^，。！？\n]{0,8}(?:再)?(?:回|发|告诉|同步)你/u.test(text)) return true
    if (/我这边(?:先|已经|会|在)?\s*(?:启动|跑|试|看|查|改|写|装|发|连|重启|处理)/u.test(text)) return true
    if (/我(?:先|这就|马上|立刻)[^，。！？\n]{0,10}(?:弄好|跑完|搞定|做完)[^，。！？\n]{0,6}(?:再)?(?:回|告诉|同步)你/u.test(text)) return true
    if (/(?:результат(?:ы)?|итог(?:и)?)\s+(?:позже\s+|потом\s+|сразу\s+)?(?:верну|передам|пришлю|сообщу)\s+(?:тебе|вам)/iu.test(text)) return true
    if (/(?:^|[^\p{L}\p{N}_])я\s+со\s+своей\s+стороны\s+(?:сначала\s+|уже\s+|сейчас\s+)?(?:запущ|прогон|попроб|провер|исправ|напиш|установ|отправ|подключ|перезапущ|обработа)/iu.test(text)) return true
    return /(?:^|[^\p{L}\p{N}_])я\s+(?:сейчас|сначала)\s+(?:полностью\s+)?(?:перезапущ|выполн|прогон|провер|собер|починю)[^.!?\n]{0,80}(?:и\s+(?:вернусь|пришл|сообщ|отчита)|с\s+результатом)/iu.test(text)
  }

  function tidy(raw) {
    let text = String(raw ?? '').replace(/\r/g, '')
    text = text.replace(/\s+/g, ' ').trim()
    text = text.replace(/^["'“”‘’«»`]+|["'“”‘’«»`]+$/g, '')
    text = text.replace(/^[（(【\[]?\s*(建议|下一句|用户|next|подсказка|предложение|пользователь|следующее сообщение)[:：]\s*/iu, '')
    text = text.replace(/\s+/g, ' ').trim()
    const limit = options.maxSuggestionChars
    const sentences = text.split(/(?<=[。！？!?])\s*/).filter((part) => part !== '')
    // Если текст превышает лимит и состоит из нескольких предложений — оставляем первое законченное предложение.
    if (text.length > limit && sentences.length > 1 && sentences[0].length >= 6) text = sentences[0]
    return text.length > limit ? text.slice(0, limit) : text
  }

  /**
   * 把最新小本子写到插件配置的 `hint` 字段，界面侧轮询这一格。
   *
   * 同时管住三件事：
   * - 顺序：多条会话可能同时收尾，写入必须按快照顺序落盘，后算出的不能被旧值打回；
   * - 幂等：快照 rev 不大于已写 rev 的直接跳过；
   * - 不卡死：settings 不可用或写入悬挂时超时放弃，绝不把 busy 永久占住。
   */
  let writeChain = Promise.resolve()
  let writtenRev = -1

  function publish() {
    const snapshotRev = rev
    const payload = JSON.stringify({
      rev: snapshotRev,
      items: [...bank.values()].map((entry) => ({
        sessionId: entry.sessionId,
        text: entry.text,
        candidates: entry.candidates,
        turn: entry.turn,
        rev: entry.rev,
        at: entry.at,
        latencyMs: entry.latencyMs,
        turnEndAt: entry.turnEndAt,
        model: entry.model,
        promptVersion: entry.promptVersion,
        nCandidates: entry.nCandidates,
      })),
    })
    trace(`publish try rev=${snapshotRev} written=${writtenRev}`)
    if (snapshotRev <= writtenRev) return writeChain
    writeChain = writeChain
      .then(async () => {
        if (snapshotRev <= writtenRev) return
        await writeHint(payload)
        writtenRev = snapshotRev
        writeMirror(payload)
        trace(`publish ok rev=${snapshotRev} bytes=${payload.length}`)
      })
      .catch((error) => {
        trace(`publish FAILED ${describe(error)}`)
      })
    return writeChain
  }

  /** 真正写一次；服务就绪得快就直连，否则走 inject 并带超时。 */
  async function writeHint(payload) {
    const direct = ctx.settings
    if (direct !== undefined && direct !== null && typeof direct.update === 'function') {
      trace('writeHint via direct ctx.settings')
      // 插件热重载期间，宿主正处在一个 HMR 事务里，此时改配置会抛
      // "HMR transactions cannot be nested"。等事务结束再写，别把这一轮丢掉。
      let lastError
      for (const delayMs of [0, 600, 1800]) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
        try {
          await direct.update(NAMESPACE, { [CHANNEL]: payload })
          return
        } catch (error) {
          lastError = error
          const message = String(error?.message ?? error)
          if (!message.includes('HMR')) throw error
          trace(`settings update deferred by HMR ${message}`)
        }
      }
      throw lastError
    }
    trace('writeHint via inject fallback')
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error === undefined) resolve(undefined)
        else reject(error)
      }
      let settled = false
      const timer = setTimeout(() => {
        trace('publish timeout: settings service not ready')
        // 必须按失败上报：否则 publish 会把「没写进去」记成 ok 并推进
        // writtenRev，同一份快照就再也重试不了。
        finish(new Error(`settings service not ready after ${PUBLISH_TIMEOUT_MS}ms`))
      }, PUBLISH_TIMEOUT_MS)
      ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx?.settings
        if (settings === undefined || settings === null || typeof settings.update !== 'function') {
          trace('publish skipped: no settings service')
          finish(new Error('no settings service'))
          return
        }
        Promise.resolve(settings.update(NAMESPACE, { [CHANNEL]: payload })).then(
          () => finish(),
          (error) => finish(error),
        )
      })
    })
  }
}

/**
 * 造一条"用户说了这句话"的消息。内核的 LLM 服务只认自家消息形状，
 * 所以优先用 @deepseek-ai/dsh-llm 的构造器，拿不到时退回最小形状。
 */
let userMessageFactory

async function userMessage(prompt) {
  if (userMessageFactory === undefined) {
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      userMessageFactory = typeof mod.createUserMessage === 'function' ? mod.createUserMessage : null
    } catch {
      userMessageFactory = null
    }
  }
  const content = [{ type: 'text', text: prompt }]
  if (userMessageFactory !== null) return userMessageFactory({ content, source: { kind: 'user' } })
  return { role: 'user', content, source: { kind: 'user' } }
}

function defersRequest(candidate, request) {
  const pause = /(?:放一放|放放|放在?一边|放到一边|放到以后|搁置|暂缓|推迟|暂停|(?:先|暂时)(?:不|别)(?:写|做|弄|处理)|(?:回头|改天|以后)再(?:写|做)|不用再(?:写|做))/u
  const normalize = value => value.replace(/长贴[子]?|长帖子/gu, '长帖')
  const goal = normalize(request)
  const clauses = normalize(candidate).split(/[，,。；;！？!?\n]/u)
  for (const clause of clauses) {
    const match = pause.exec(clause)
    if (!match || /(?:别|不要|不能|不用|不必|无需)(?:先|再)?$/u.test(clause.slice(0, match.index))) continue
    const target = (clause.slice(0, match.index) + ' ' + clause.slice(match.index + match[0].length))
      .replace(/^(?:我们|我)?(?:还是|那就)?(?:暂时|先)?(?:把|将)?/u, '').replace(/(?:暂时|可以|就|先|了|吧|一下|的话)/gu, '').trim()
    if (target && !goal.includes(target)) continue
    const authorized = goal.split(/[，,。；;！？!?\n]/u).some(part => {
      const requestedPause = pause.exec(part)
      return requestedPause && (!target || part.includes(target)) && !/(?:别|不要|不能|不用|不必|无需)(?:先|再)?$/u.test(part.slice(0, requestedPause.index))
    })
    if (!authorized) return true
  }
  return false
}

/** 取一个可能抛错的值，出错就当没有。 */
function safe(read) {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** 非空字符串才算拿到了模型信息。 */
function isText(value) {
  return typeof value === 'string' && value !== ''
}

function describe(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
