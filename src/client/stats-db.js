// 本机统计：IndexedDB 读写、回合对照、性能数据。

    const PERF_KEY = 'saynext.perf'
    const perfSeen = new Set()
    function readPerf() {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(PERF_KEY) ?? 'null')
        if (parsed && Array.isArray(parsed.latency)) {
          return {latency: parsed.latency.filter(v => Number.isFinite(v)).slice(-40), late: Number(parsed.late) || 0}
        }
      } catch { /* 存储不可用时按空统计处理 */ }
      return {latency: [], late: 0}
    }
    function notePerf(patch) {
      const next = {...readPerf(), ...patch}
      try { window.localStorage.setItem(PERF_KEY, JSON.stringify(next)) } catch { /* 忽略配额错误 */ }
    }
    function averageLatency(perf) {
      return perf.latency.length === 0 ? null : Math.round(perf.latency.reduce((a, b) => a + b, 0) / perf.latency.length)
    }


    function statsDb() {
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          const req = window.indexedDB.open(DB_NAME, 3)
          req.onupgradeneeded = event => {
            const samples = req.result.createObjectStore('samples', {keyPath:'id'})
            samples.createIndex('pending', 'pending')
            req.result.createObjectStore('sharing')
            if (event.oldVersion === 0) {
              const store = req.result.createObjectStore('rounds', {keyPath: ['sessionId', 'turn']})
              store.createIndex('pending', ['sessionId', 'pending'])
              return
            }
            if (event.oldVersion >= 2) return
            const cursor = req.transaction.objectStore('rounds').openCursor()
            cursor.onsuccess = () => {
              const item = cursor.result
              if (!item) return
              const row = item.value
              if (row.text) {
                if (row.outcome === 'exact') row.auto = exactReview()
                else if (row.outcome !== 'no-send') row.pending = 1
                item.update(row)
              }
              item.continue()
            }
          }
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            db.onversionchange = () => { db.close(); dbPromise = undefined }
            resolve(db)
          }
        }).catch(error => { dbPromise = undefined; throw error })
      }
      return dbPromise
    }

    function notifyStats() {
      window.dispatchEvent(new Event(statsChanged))
    }

    // 同一设备的多个窗口在同一个读写事务内合并，视图重绘不会增加回合数。
    async function updateRound(sessionId, turn, change, value, eventTime, detail, filledText, meta) {
      await startupChoice
      const db = await statsDb()
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['rounds','sharing','samples'], 'readwrite')
        const rounds = tx.objectStore('rounds')
        const read = rounds.get([sessionId, turn])
        let changed = false
        read.onsuccess = () => {
          let row = read.result
          if (!row) {
            if (!['opportunity','shown','filled'].includes(change)) return
            row = {sessionId, turn, at: Date.now()}
            changed = true
          }
          if (change === 'shown' || change === 'filled') {
            // shown 只记「第一次显示的那句」；filled 可能是用户 Tab 切到的第 2/3 条，
            // 所以 filled 不拿 value 去和 row.text 比，改为单独记下实际填进输入框的文本。
            if (change === 'shown' && row.text && row.text !== value) return
            if (change === 'filled' && typeof filledText === 'string' && filledText.trim() !== '') {
              const filled = filledText.slice(0, 600)
              if (row.filledText !== filled) { row.filledText = filled; changed = true }
            }
            if (!row.text) { row.text = value; row.pending = 1; changed = true }
            // Локальные метаданные для анализа качества по модели, версии промпта и времени генерации.
            if (meta && typeof meta === 'object') {
              for (const key of ['promptVersion','model','nCandidates','latencyMs','chosenRank']) {
                if (meta[key] !== undefined && row[key] !== meta[key]) { row[key] = meta[key]; changed = true }
              }
            }
            if (change === 'filled' && !row.filled) { row.filled = true; changed = true }
            if (change === 'filled' && Number.isSafeInteger(detail)) { row.candidateIndex = detail; changed = true }
          } else if (change === 'outcome' && row.pending === 1) {
            row.outcome = value.outcome
            row.auto = value.auto
            // 「本机全部」视图里也要能直接看到实发内容，所以把发送文本截断后存在本机
            const sentText = typeof value.follow?.text === 'string' ? value.follow.text : ''
            if (sentText !== '') row.actualText = sentText.slice(0, 600)
            delete row.pending
            changed = true
          } else if ((change === 'intent' || change === 'severe') && row.text && row[change] !== value) {
            row[change] = value
            changed = true
          }
          if (changed) {
            rounds.put(row)
            stageSample(tx, row, change, value, eventTime)
          }
        }
        tx.oncomplete = () => { if (changed) notifyStats(); resolve() }
        tx.onabort = () => reject(tx.error ?? new Error('本地统计写入中断'))
        tx.onerror = () => reject(tx.error)
      })
    }

    async function readRounds(pendingSession) {
      const db = await statsDb()
      return new Promise((resolve, reject) => {
        const tx = db.transaction('rounds')
        const store = tx.objectStore('rounds')
        const request = pendingSession === undefined ? store.getAll() : store.index('pending').getAll([pendingSession, 1])
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }


    /**
     * Извлекает текст последнего ответа ассистента для указанного хода turn.
     * locations.getTurn индексирует только узлы пользователя, поэтому обходим chat.nodes напрямую.
     */
    function assistantBefore(chat, turn) {
      const text = node => node?.blocks?.filter(b => b.kind === 'text').map(b => b.text).join('') ?? ''
      const all = []
      try {
        for (const node of chat?.nodes?.values?.() ?? []) {
          if (node?.kind !== 'assistant' || text(node) === '') continue
          all.push({ node, at: Number(node.turn ?? node.data?.turn ?? Number.NaN) })
        }
      } catch {
        return null
      }
      const timed = all.filter(item => Number.isFinite(item.at) && item.at <= turn)
      if (timed.length) {
        timed.sort((a, b) => a.at - b.at)
        return text(timed[timed.length - 1].node).slice(0, 1200) || null
      }
      // Если поле turn отсутствует, берём единственный ответ ассистента только до начала следующего хода.
      if (all.length === 1 && !chat?.timeline?.turns?.get(turn + 1)) return text(all[0].node).slice(0, 1200) || null
      return null
    }

    function followingMessage(chat, turn) {
      const next = chat?.timeline?.turns?.get(turn + 1)
      if (!next?.start || !chat.locations?.getTurn || !chat.nodes?.get) return undefined
      const keys = chat.locations.getTurn(turn + 1)
      for (const key of keys) {
        const node = chat.nodes.get(key)
        if (!['user','steering'].includes(node?.kind) || node.data?.source?.kind !== 'user') continue
        const content = node.data.content
        if (!Array.isArray(content)) return undefined
        return {
          text: content.filter(b => b.type === 'text').map(b => b.text).join(''),
          attachment: content.some(b => b.type !== 'text'),
        }
      }
      return next.status === 'closed' ? null : undefined
    }

    async function reconcile(sessionId, chat) {
      if (!chat?.locations?.getTurn || !sessionId) return
      for (const row of await readRounds(sessionId)) {
        const follow = followingMessage(chat, row.turn)
        if (follow === undefined) continue
        if (follow === null && row.outcome && row.outcome !== 'no-send') continue
        // 用户可能 Tab 切到第 2/3 条再原样发送；比对基准优先用实际填入的文本。
        const expected = row.filledText ?? row.text
        let outcome = 'no-send'
        if (follow) outcome = follow.attachment ? 'attachment' : follow.text === expected ? 'exact' : 'different'
        const auto = judgePair(expected, follow, priorRequest(chat, row.turn))
        let previousUser = null, previousAssistant = null
        if (row.shareId && feedbackTarget) {
          previousUser = priorRequest(chat, row.turn).slice(0,1200)
          previousAssistant = assistantBefore(chat, row.turn)
        }
        await updateRound(sessionId, row.turn, 'outcome', {outcome, auto, follow, previousUser, previousAssistant})
      }
    }

    function summarizeStats(rows) {
      const shown = rows.filter(r => r.text)
      const intent = shown.map(r => decision(r,'intent')).filter(v => ['hit','partial','miss'].includes(v))
      const severity = shown.map(r => decision(r,'severe')).filter(v => typeof v === 'boolean')
      const sent = shown.filter(r => ['exact','different','attachment'].includes(r.outcome))
      return {
        coverage: [shown.length, rows.length],
        intent: [intent.filter(v => v === 'hit').length, intent.length],
        severe: [severity.filter(Boolean).length, severity.length],
        direct: [sent.filter(r => r.outcome === 'exact').length, sent.length],
        partial: intent.filter(v => v === 'partial').length,
        automatic: shown.filter(r => ['intent','severe'].some(k => r[k] == null && r.auto?.[k] != null)).length,
        corrected: shown.filter(r => r.intent != null || r.severe != null).length,
        rewritten: sent.filter(r => r.filled && r.outcome === 'different').length,
      }
    }
