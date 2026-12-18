// 输入框里的灰字：候选、按键、承载层与几何。
// 由 build.mjs 拼接进 factory 作用域，因此这里直接声明函数、不写 import。

    const NAMESPACE = 'saynext'
    const CHANNEL = 'hint'
    const POLL_MS = 1000
    const STYLE_ID = 'dsh-saynext-ghost-style'

    /** settings.describe() 的返回可能被 RPC 信封裹过一层，逐层剥到 namespaces。 */
    function unwrap(response) {
      let node = response
      for (let depth = 0; depth < 4; depth += 1) {
        if (typeof node !== 'object' || node === null) return undefined
        if (Array.isArray(node.namespaces)) return node
        if (node.ok === true) { node = node.value; continue }
        // 注意：{result} 信封要取 node.result，不能顺手写 value。
        if ('result' in node) { node = node.result; continue }
        if ('value' in node) { node = node.value; continue }
        return undefined
      }
      return undefined
    }

    /** 从配置的 hint 字段读取各会话的建议。 */
    // 生成耗时与「晚到」计数：只在本机保存最近若干条，供统计面板显示。

    function readItems(raw) {
      try {
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed?.items) ? parsed.items : []
      } catch {
        return []
      }
    }

    /**
     * 灰字的位置就是宿主占位符的位置：编辑区那一层（.grow）是 position:relative，
     * 占位符用 inset: 4px 8px auto 14px 贴在第一行上。我们不猜卡片里工具栏有多高，
     * 直接把节点 portal 进同一层容器、用同一组 inset，行高字体都由它继承。
     */
    const GHOST = {
      position: 'absolute',
      inset: '4px 8px auto 14px',
      color: 'var(--dsw-alias-label-caption, #9aa0a6)',
      opacity: 0.5,
      font: 'inherit',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      pointerEvents: 'none',
      userSelect: 'none',
    }

    /**
     * 灰字显示期间把宿主自带的占位符藏起来，否则两行字叠在一起。
     * 这条规则按「卡片属性」生效，与有几个实例无关，所以整页只注入一次、常驻；
     * 属性没了规则就自然失效，不需要在某个实例卸载时拆掉（拆掉会误伤同页别的会话）。
     */
    function ensureStyle() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = '[data-saynext-ghost] [data-composer-placeholder] { visibility: hidden !important; }'
      document.head.appendChild(style)
    }

    /**
     * 给卡片打/摘「这里有灰字」的标记；宿主自带的占位符靠这个属性被隐藏。
     * 就地打而不是等下一个渲染周期：属性必须在同一帧里生效。
     */
    function markCard(node, on) {
      const card = typeof node?.closest === 'function' ? node.closest('[data-composer-card]') : null
      if (card === null) return
      if (on) card.setAttribute('data-saynext-ghost', '')
      else card.removeAttribute('data-saynext-ghost')
    }

    /** 承载层是否还挂在文档上；拿不到 isConnected（测试桩）就当它还在。 */
    function stillConnected(node) {
      if (typeof node?.isConnected === 'boolean') return node.isConnected
      return true
    }

    /**
     * 找到可以承载灰字的那一层：占位符的父节点（宿主自己就是这么定位的）。
     * 拿不到就返回 null，界面宁可不画，也不往别处乱塞。
     */
    function findGhostTarget(anchor) {
      if (!anchor || typeof anchor.closest !== 'function') return null
      const card = anchor.closest('[data-composer-card]')
      if (!card || typeof card.querySelector !== 'function') return null
      const placeholder = card.querySelector('[data-composer-placeholder]')
      const target = placeholder?.parentElement ?? null
      // 用 typeof 而不是 instanceof：插件跑在 iframe/沙箱里时，跨 realm 的
      // instanceof Object 会一律为 false，把好端端的容器判成拿不到。
      return typeof target === 'object' && target !== null ? target : null
    }

    /**
     * 只有当焦点真的在这条会话的输入框里时，才允许接管 Enter。
     * 判据：焦点元素必须是可编辑区，且它和锚点之间存在 body 以下的共同祖先
     * （也就是同一个输入区容器）。只要共同祖先退到 body，就当作「别处的输入框」，
     * 一律放行，让 Enter 保持原来的行为。
     */
    function focusInComposer(host, active) {
      if (!host || !active || active.nodeType !== 1) return false
      if (active.isContentEditable !== true) return false
      let node = active.parentElement
      while (node && node !== document.body && node !== document.documentElement) {
        if (typeof node.contains === 'function' && node.contains(host)) return true
        node = node.parentElement
      }
      return false
    }

    /** 输下去的那句话要不要显示：有建议、输入框为空、这条会话没在跑。 */
    /**
     * 从会话视图里读出「最新一轮」及其是否正常收尾。
     * 数据来自 conversation timeline（宿主已算好，事件驱动），不靠 settings 轮询。
     * @param {any} timeline
     * @returns {{ turn: number, completed: boolean } | undefined}
     */
    function turnState(timeline) {
      if (timeline === undefined || timeline === null) return undefined
      const order = Array.isArray(timeline.turnOrder) ? timeline.turnOrder : []
      if (order.length === 0) return undefined
      const turn = order[order.length - 1]
      const location = typeof timeline.turns?.get === 'function' ? timeline.turns.get(turn) : undefined
      const completed = location?.status === 'closed' && location?.end?.data?.reason?.kind === 'completed'
      return { turn, completed: completed === true }
    }

    /**
     * 建议必须属于「当前会话最新一轮」，且那一轮正常结束，才算有效。
     * @param {any} item
     * @param {{ turn: number, completed: boolean } | undefined} state
     */
    function matchesLatest(item, state) {
      if (item === undefined || item === null || state === undefined) return false
      if (item.turn === undefined || item.turn === null) return false
      return Number(item.turn) === Number(state.turn) && state.completed === true
    }

    function ghostVisible(text, draft, running) {
      if (typeof text !== 'string' || text === '') return false
      if (running === true) return false
      const blank = typeof draft === 'string' ? draft.trim() === '' : true
      return blank
    }

    // 载荷里的候选：老载荷只有 text，新载荷带 candidates（最多三条）。
    function candidateList(item, text) {
      const raw = Array.isArray(item?.candidates) ? item.candidates : []
      const list = raw.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      if (list.length === 0) return typeof text === 'string' && text !== '' ? [text] : []
      return list.slice(0, 3)
    }

    // 草稿严格是某条候选的前缀时，返回那条候选和要补的后缀。
    function prefixMatch(candidates, draft) {
      const typed = typeof draft === 'string' ? draft : ''
      if (typed.trim() === '') return null
      for (let index = 0; index < candidates.length; index += 1) {
        const full = candidates[index]
        if (typeof full !== 'string') continue
        if (full.length > typed.length && full.startsWith(typed)) return {index, full, suffix: full.slice(typed.length)}
      }
      return null
    }

    // Подсказка клавиш в конце серого текста: для одного варианта — Enter, для нескольких — Tab.
    function hintLabel(count, index, mode) {
      if (count <= 1) return mode === 'prefix' ? 'Tab' : '↵'
      if (mode === 'prefix') return 'Tab дополнить'
      return `Tab ${index + 1}/${count} · ↵`
    }

    // 晚到 = 这一轮灰字一次都没画出来过，而建议到手时用户已经打上了字。
    // 正常看到再按 Enter、或自己接着打，都算准时，不记晚到。
    function lateArrival(enabled, fresh, text, running, shown, draft) {
      return enabled === true && fresh === true && typeof text === 'string' && text !== '' &&
        running !== true && shown !== true && typeof draft === 'string' && draft.trim() !== ''
    }

    // 草稿非空时，灰字要接在光标后面，不能压在已经打出来的字上。
    function caretOffset(target) {
      try {
        const selection = document.getSelection?.()
        if (!selection || selection.rangeCount === 0) return null
        const range = selection.getRangeAt(0).cloneRange()
        range.collapse(false)
        const rect = range.getBoundingClientRect?.()
        const box = target.getBoundingClientRect?.()
        if (!rect || !box) return null
        if (rect.width === 0 && rect.height === 0) return null
        return {left: Math.max(0, rect.left - box.left), top: Math.max(0, rect.top - box.top)}
      } catch {
        return null
      }
    }

    const HINT_STYLE = {
      marginLeft: '8px',
      padding: '0 4px',
      border: '1px solid currentColor',
      borderRadius: '4px',
      fontSize: '11px',
      opacity: 0.75,
      whiteSpace: 'nowrap',
    }


    function visible(element) {
      if (!element?.isConnected || document.visibilityState !== 'visible' || !element.getBoundingClientRect) return false
      if (element.checkVisibility && !element.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false
      const r = element.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth
    }

    // 只采用紧接所评回合的下一轮、由本人发送的已落入时间线的消息。

    function NextLine(props) {
      const { useInput, inputActions, sessionId, useSession, useConversation, readHint } = props
      const draft = typeof useInput === 'function' ? useInput((state) => state?.draft) : ''
      const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot?.running === true) : false
      // 宿主给的会话视图：timeline 里带着每一轮的状态，事件驱动、不是轮询。
      // Hook 必须无条件调用：这里只在「入口本身不存在」时跳过，入口一旦存在就每次都调。
      const chat = useConversation === undefined
        ? undefined
        : useConversation((snapshot) => snapshot?.views?.get?.('chat'))
      const timeline = chat?.timeline
      const state = turnState(timeline)
      const [payload, setPayload] = React.useState({ raw: '', items: [], enabled: undefined })
      const [target, setTarget] = React.useState(null)
      const hostRef = React.useRef(null)

      React.useEffect(() => {
        let alive = true
        let reading = false
        let timer
        const tick = async () => {
          if (!alive || reading) return
          reading = true
          try {
            const remote = readHint?.()
            if (remote !== undefined) {
              const doc = unwrap(await remote.describe())
              if (alive && doc !== undefined) {
                const row = doc.namespaces.find((entry) => entry?.ns === NAMESPACE)
                const hint = row?.value?.[CHANNEL]
                const raw = typeof hint === 'string' ? hint : ''
                const enabled = row ? row.value?.enabled !== false : undefined
                setPayload(prev => prev.raw === raw && prev.enabled === enabled ? prev : {raw, items: readItems(raw), enabled})
              }
            }
          } catch {
            // 读不到就保持上一条，不闪
          }
          reading = false
          if (alive) {
            // 后台标签页没必要一秒一问；切回来时立刻补一次
            const interval = document.visibilityState === 'hidden' ? POLL_MS * 5 : POLL_MS
            timer = setTimeout(tick, interval)
          }
        }
        const onVisible = () => {
          if (document.visibilityState === 'hidden') return
          if (timer !== undefined) clearTimeout(timer)
          void tick()
        }
        document.addEventListener('visibilitychange', onVisible)
        void tick()
        return () => {
          alive = false
          document.removeEventListener('visibilitychange', onVisible)
          if (timer !== undefined) clearTimeout(timer)
        }
      }, [])

      const mine = payload.items.find((entry) => entry?.sessionId === sessionId)
      const text = typeof mine?.text === 'string' ? mine.text : ''
      // 一次生成最多三条候选，Tab 可以在这几条之间换；老载荷只有 text，就是单条。
      const candidates = candidateList(mine, text)
      // 选中项跟着「回合 + 建议文本」走：换了一轮或换了一句就回到第一条，
      // 不靠 effect 重置，避免和 Tab 的切换互相打架。
      const pickKey = `${state?.turn ?? ''}:${text}`
      const [picked, setPicked] = React.useState({key: '', index: 0})
      const pick = picked.key === pickKey ? picked.index : 0
      const setPick = (next) => setPicked({key: pickKey, index: typeof next === 'function' ? next(pick) : next})
      const chosen = candidates[pick] ?? text
      const prefix = prefixMatch(candidates, draft)
      const latencyMs = Number.isFinite(mine?.latencyMs) ? mine.latencyMs : null
      // 填不进去就别画：画了却按 Enter 没反应，比不画更糟。
      const canFill = typeof inputActions?.setDraft === 'function'
      // 只认「属于最新一轮、且那一轮正常结束」的建议；新一轮一开始就立刻失效。
      // 有 useConversation 就严格判定；宿主没给这个入口时直接不显示（fail closed），不退回旧判断。
      // 拿不到会话时间线就宁可不显示（fail closed）：显示一条无法验证是否过期的建议，
      // 比什么都不显示更糟——它会被 Enter 原样填进输入框。
      const fresh = useConversation === undefined ? false : matchesLatest(mine, state)
      // 前缀补全与候选灰字共用同一套闸门：插件关掉、生成中、或回合已过期都不能出字。
      const prefixActive = payload.enabled === true && canFill && fresh && !running && prefix !== null
      const show = payload.enabled === true && canFill && fresh && !prefixActive && ghostVisible(chosen, draft, running)
      const turn = state?.turn
      React.useEffect(() => {
        if (text === '' || !fresh || turn === undefined) return
        const seen = `${sessionId}:${turn}`
        if (perfSeen.has(seen)) return
        perfSeen.add(seen)
        if (latencyMs !== null) notePerf({latency: [...readPerf().latency, latencyMs].slice(-40)})
      }, [text, fresh, turn, sessionId, latencyMs])
      const eligible = payload.enabled === true && state?.completed && canFill && typeof ReactDOM?.createPortal === 'function' &&
        !running && (typeof draft !== 'string' || draft.trim() === '')
      const ghostRef = React.useRef(null)
      const observed = React.useRef(null)
      if (!observed.current || observed.current.sessionId !== sessionId || observed.current.turn !== turn) {
        observed.current = {sessionId, turn, seen: new Set()}
      }
      const observation = observed.current
      const late = lateArrival(payload.enabled, fresh, text, running, observation.seen.has('shown'), draft)
      React.useEffect(() => {
        if (!late || turn === undefined) return
        const seen = `${sessionId}:${turn}:late`
        if (perfSeen.has(seen)) return
        perfSeen.add(seen)
        notePerf({late: readPerf().late + 1})
      }, [late, turn, sessionId])
      // Метаданные генерации для локальной статистики (модель, версия промпта, число вариантов, задержка, выбранный индекс).
      const meta = {
        model: typeof mine?.model === 'string' ? mine.model : null,
        promptVersion: typeof mine?.promptVersion === 'string' ? mine.promptVersion : null,
        nCandidates: candidates.length,
        latencyMs,
        chosenRank: Number.isSafeInteger(pick) && pick >= 0 && pick < candidates.length ? pick : null,
      }
      function record(change, index, filledText) {
        const {seen} = observation
        if (!sessionId || !Number.isSafeInteger(turn) || seen.has(change)) return
        seen.add(change)
        updateRound(sessionId, turn, change, text, timeline?.turns?.get(turn)?.start?.time, index, filledText, meta).catch(() => {
          seen.delete(change)
          if (!captureError) { captureError = true; notifyStats() }
        })
      }
      React.useEffect(() => {
        if (!eligible || !window.requestAnimationFrame) return
        let frame
        function sample() {
          const target = findGhostTarget(hostRef.current)
          if (visible(target) && target.closest('[data-composer-card]')?.querySelector('[contenteditable="true"]')) {
            record('opportunity')
            if (show && visible(ghostRef.current)) record('shown')
          }
        }
        function schedule() {
          window.cancelAnimationFrame(frame)
          frame = window.requestAnimationFrame(sample)
        }
        schedule()
        document.addEventListener('visibilitychange', schedule)
        window.addEventListener('scroll', schedule, true)
        window.addEventListener('resize', schedule)
        // 输入卡片可能在同一次布局后才变为可见，也可能在侧栏切换时重新挂载。
        const timer = setInterval(sample, POLL_MS)
        return () => {
          window.cancelAnimationFrame(frame)
          clearInterval(timer)
          document.removeEventListener('visibilitychange', schedule)
          window.removeEventListener('scroll', schedule, true)
          window.removeEventListener('resize', schedule)
        }
      }, [eligible, sessionId, turn, show, target, text])
      React.useEffect(() => {
        reconcile(sessionId, chat).catch(() => {
          if (!captureError) { captureError = true; notifyStats() }
        })
      }, [sessionId, chat?.order, turn, state?.completed])
      const freshRef = React.useRef(fresh)
      freshRef.current = fresh

      /**
       * 承载层会被宿主重建（hero ↔ 靠底、切换会话都可能换掉那一层），
       * 所以不能「找到一次就收工」：每秒复查一次，掉出文档就重新找。
       */
      const targetRef = React.useRef(null)
      React.useEffect(() => {
        if (!show && !prefixActive) return undefined
        ensureStyle()
        let alive = true
        const look = () => {
          if (!alive) return
          const found = findGhostTarget(hostRef.current)
          if (found === null) return
          // 卡片标记就地打上：不等下一次渲染，避免先露一帧两行叠字。
          markCard(found, true)
          targetRef.current = found
          setTarget(found)
        }
        look()
        const timer = setInterval(() => {
          if (!alive) return
          if (targetRef.current !== null && stillConnected(targetRef.current)) return
          markCard(targetRef.current, false)
          look()
        }, POLL_MS)
        return () => { alive = false; clearInterval(timer); markCard(targetRef.current, false) }
      }, [show, prefixActive])

      React.useEffect(() => {
        if (show || prefixActive) return
        markCard(targetRef.current, false)
        targetRef.current = null
        setTarget(null)
      }, [show, prefixActive])

      React.useEffect(() => {
        if (!show && !prefixActive) return undefined
        // 先确认真的能把话填进去，再决定要不要吃掉这个键；
        // 否则槽位没给 setDraft 时，用户的按键会被吞掉却什么都不发生。
        const setDraft = typeof inputActions?.setDraft === 'function' ? inputActions.setDraft : null
        if (setDraft === null) return undefined
        const onKeyDown = (event) => {
          if (event.isComposing) return
          if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
          if (!focusInComposer(hostRef.current, document.activeElement)) return
          if (freshRef.current !== true) return
          if (event.key === 'Tab') {
            // 打了半句时，Tab 把整句补齐；空输入框时，Tab 在候选之间循环。
            if (prefixActive && prefix !== null) {
              setDraft(prefix.full)
              if (visible(ghostRef.current)) record('filled', prefix.index, prefix.full)
              event.preventDefault()
              event.stopPropagation()
              return
            }
            if (!show || candidates.length < 2) return
            setPick((current) => (current + 1) % candidates.length)
            event.preventDefault()
            event.stopPropagation()
            return
          }
          // 草稿非空时 Enter 归宿主：那是发送，不该被抓来补全。
          if (event.key !== 'Enter' || !show) return
          const displayed = visible(ghostRef.current)
          setDraft(chosen)
          if (displayed) record('filled', pick, chosen)
          event.preventDefault()
          event.stopPropagation()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [show, prefixActive, prefix, chosen, pick, candidates.length, sessionId, turn])

      // 前缀模式要把后缀接在光标后面，光标一动就重画一次。
      const [caretTick, setCaretTick] = React.useState(0)
      React.useEffect(() => {
        if (!prefixActive) return undefined
        const bump = () => setCaretTick((value) => value + 1)
        document.addEventListener('keyup', bump, true)
        document.addEventListener('selectionchange', bump)
        return () => {
          document.removeEventListener('keyup', bump, true)
          document.removeEventListener('selectionchange', bump)
        }
      }, [prefixActive])

      const anchor = React.createElement('div', {
        ref: hostRef,
        style: { position: 'absolute', width: 0, height: 0, pointerEvents: 'none' },
        'aria-hidden': 'true',
        'data-saynext': 'anchor',
        'data-saynext-session': sessionId,
        'data-saynext-turn': state?.turn == null ? undefined : String(state.turn),
        'data-saynext-opportunity': eligible ? 'eligible' : undefined,
      })

      const mode = show ? 'candidate' : prefixActive ? 'prefix' : null
      if (mode === null || target === null || typeof ReactDOM?.createPortal !== 'function') return anchor
      const suffix = prefixActive && prefix !== null ? prefix.suffix : ''
      const label = hintLabel(candidates.length, pick, mode === 'prefix' ? 'prefix' : 'candidate')
      const offset = mode === 'prefix' && caretTick >= 0 ? caretOffset(target) : null
      // 草稿非空时后缀必须贴着光标；量不到光标就整条不画——
      // 退回占位符位置会正好压在已输入的草稿上，比不显示更糟。
      if (mode === 'prefix' && offset === null) return anchor
      const style = mode === 'prefix'
        ? {...GHOST, inset: 'auto', left: `${offset.left}px`, top: `${offset.top}px`, right: 'auto', bottom: 'auto'}
        : GHOST
      const hint = React.createElement('span', {style: HINT_STYLE}, label)
      const ghost = React.createElement('div', {
        ref: ghostRef, style, 'aria-hidden': 'true', 'data-saynext': 'ghost',
        'data-saynext-session': sessionId, 'data-saynext-turn': String(state.turn),
        'data-saynext-mode': mode, 'data-saynext-candidates': String(candidates.length),
        'data-saynext-index': String(pick),
      }, mode === 'prefix' ? suffix : chosen, hint)
      // 屏幕阅读器读不到 aria-hidden 的灰字，单独播报一次。
      const live = React.createElement('div', {
        role: 'status', 'aria-live': 'polite', 'data-saynext': 'live',
        style: {position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap'},
      }, mode === 'prefix' ? `Дополнение: ${suffix}` : `Подсказка: ${chosen}`)
      return React.createElement(React.Fragment, null, anchor, ReactDOM.createPortal(ghost, target), ReactDOM.createPortal(live, target))
    }
