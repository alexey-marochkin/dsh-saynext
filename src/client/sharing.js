// 可选分享：队列、限额、上传，以及设置页里的分享控件。

    const DB_NAME = 'dsh-saynext-local-stats'
    const statsChanged = 'saynext-stats-changed'
    let dbPromise
    let captureError = false
    // 官方接收方；本地专用包可在打包时将此值设为空。
    // 具体接收方在 feedback-target.json 里；build.mjs 会把它写成带标记的单行常量，
    // 打包脚本 scripts/package-feedback.mjs 依赖这对标记做替换。
    const feedbackTarget = null
    const feedbackVersion = '0.3.0'
    const policy = 'paired-text-v1'
    const sharingChanged = 'saynext-sharing-changed'
    const targetKey = feedbackTarget && JSON.stringify([policy, feedbackTarget.url, feedbackTarget.owner])
    let sending = false
    let activeUpload
    let feedbackChannel
    let uploadMessage = ''
    let sharingPaused = false
    let startupChoice
    const announce = () => window.dispatchEvent(new Event(sharingChanged))

    async function preference() {
      const db = await statsDb()
      return new Promise((resolve, reject) => {
        const r = db.transaction('sharing').objectStore('sharing').get('choice')
        r.onsuccess = () => resolve(r.result?.target === targetKey ? r.result : null)
        r.onerror = () => reject(r.error)
      })
    }

    async function setSharing(enabled, downloadedAt) {
      if (enabled && !feedbackTarget) throw Error('В этой сборке внешняя отправка обратной связи отключена')
      activeUpload?.abort()
      const db = await statsDb()
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['sharing','samples'], 'readwrite')
        const choices = tx.objectStore('sharing')
        const r = choices.get('choice')
        r.onsuccess = () => {
          const old = r.result?.target === targetKey ? r.result : null
          const at = downloadedAt ?? Date.now()
          const priorTime = old?.decisionAt ?? old?.since
          if (downloadedAt !== undefined && old && (priorTime > at || (priorTime === at && (!old.enabled || old.enabled === enabled)))) return
          if (old?.enabled === enabled) {
            choices.put({...old,decisionAt:at},'choice')
            return
          }
          tx.objectStore('samples').clear()
          choices.put({target:targetKey,enabled,since:Date.now(),decisionAt:at,epoch:crypto.randomUUID()},'choice')
        }
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
      sharingPaused = false
      uploadMessage = ''
      feedbackChannel?.postMessage('changed')
      announce()
    }

    const downloadKey = 'saynext.download.choice.v1'
    function validReceipt(record) {
      return record?.format === 'saynext-download-v1' && record.policy === policy &&
        !!feedbackTarget && record.target?.url === feedbackTarget.url &&
        record.target?.owner === feedbackTarget.owner && typeof record.enabled === 'boolean'
    }
    async function restoreDownloadChoice() {
      try {
        if (window.location?.protocol === 'dsh-app:' && window.location.hostname === 'app') {
          const installed = window.__saynextDesktopChoice
          if (validReceipt(installed) && Number.isSafeInteger(installed.chosenAt) &&
              installed.chosenAt > 0 && installed.chosenAt <= Date.now()) {
            try { await setSharing(installed.enabled,installed.chosenAt) }
            catch {
              sharingPaused = true
              uploadMessage = '未能保存桌面安装选择，已暂停同步。'
              announce()
            }
            return
          }
        }
        const raw = window.localStorage?.getItem(downloadKey)
        if (!raw) return
        const record = JSON.parse(raw), age = Date.now() - record.chosenAt
        if (!validReceipt(record) || !Number.isFinite(age) || age < 0 || age > 7*86400000) return
        await setSharing(record.enabled,record.chosenAt)
        if (window.localStorage.getItem(downloadKey) === raw) window.localStorage.removeItem(downloadKey)
      } catch { /* 浏览器存储不可用时，可从建议统计导入下载选择。 */ }
    }

    // 上传前脱敏：只替换成占位符，保留句子结构与长度感，不影响统计口径。

    function stageSample(tx, row, change, value, eventTime) {
      if (!feedbackTarget || sharingPaused) return
      const pref = tx.objectStore('sharing').get('choice')
      pref.onsuccess = () => {
        const choice = pref.result
        if (!choice?.enabled || choice.target !== targetKey) return
        if (!row.shareId) {
          if (!['opportunity','shown','filled'].includes(change) ||
              !Number.isFinite(eventTime) || eventTime < choice.since || row.at < choice.since) return
          row.shareId = crypto.randomUUID()
          row.shareEpoch = choice.epoch
          tx.objectStore('rounds').put(row)
        }
        if (row.shareEpoch !== choice.epoch) return
        const samples = tx.objectStore('samples')
        const prior = samples.get(row.shareId)
        prior.onsuccess = () => {
          const prev = prior.result
          const sample = {id:row.shareId, revision:(prev?.sample.revision ?? 0) + 1,
            policy, version:prev?.sample.version ?? feedbackVersion,
            day:prev?.sample.day ?? new Date(row.at).toISOString().slice(0,10),
            suggestion:redact(row.text), actual:prev?.sample.actual ?? null,
            previousUser:prev?.sample.previousUser ?? null, previousAssistant:prev?.sample.previousAssistant ?? null,
            filled:row.filled === true, outcome:row.outcome ?? null,
            autoIntent:row.auto?.intent ?? null, autoSevere:row.auto?.severe ?? null,
            manualIntent:row.intent ?? null, manualSevere:row.severe ?? null}
          if (change === 'outcome') {
            sample.actual = redact(value.follow?.text)
            sample.previousUser = redact(value.previousUser)
            sample.previousAssistant = redact(value.previousAssistant)
          }
          samples.put({id:row.shareId, epoch:choice.epoch, pending:1, sample})
        }
      }
    }

    async function nextSample() {
      const db = await statsDb()
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['samples','sharing'])
        const pref = tx.objectStore('sharing').get('choice')
        let sample
        pref.onsuccess = () => {
          const choice = pref.result
          if (!choice?.enabled || choice.target !== targetKey) return
          const req = tx.objectStore('samples').index('pending').openCursor(1)
          req.onsuccess = () => {
            if (req.result?.value.epoch === choice.epoch) sample = req.result.value
          }
        }
        tx.oncomplete = () => resolve(sample)
        tx.onabort = () => reject(tx.error)
      })
    }

    async function markUpload(record, pending) {
      const db = await statsDb()
      return new Promise((resolve, reject) => {
        const tx = db.transaction('samples','readwrite')
        const store = tx.objectStore('samples'), req = store.get(record.id)
        req.onsuccess = () => {
          if (req.result?.sample.revision === record.sample.revision && req.result.epoch === record.epoch)
            store.put({...req.result,pending})
        }
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
    }

    async function queueStatus() {
      const db = await statsDb()
      return new Promise((resolve,reject) => {
        const tx = db.transaction('samples'), index = tx.objectStore('samples').index('pending')
        const queued = index.count(1), rejected = index.count(2)
        tx.oncomplete = () => resolve('待同步 '+queued.result+' 条 · 超限或格式不符 '+rejected.result+' 条')
        tx.onabort = () => reject(tx.error)
      })
    }

    async function flushSamples() {
      await startupChoice
      if (sending || !feedbackTarget || sharingPaused) return
      sending = true
      try {
        for (let i = 0; i < 20; i++) {
          const record = await nextSample()
          if (!record) break
          const controller = new AbortController()
          activeUpload = controller
          const choice = await preference()
          if (!choice?.enabled || choice.epoch !== record.epoch || controller.signal.aborted) break
          const timer = setTimeout(() => controller.abort(), 15000)
          try {
            const reply = await fetch(feedbackTarget.url, {method:'POST', mode:'cors', credentials:'omit',
              referrerPolicy:'no-referrer', redirect:'error', signal:controller.signal,
              headers:{'Content-Type':'application/json'},body:JSON.stringify(record.sample)})
            if ([413,422].includes(reply.status)) {
              await markUpload(record,2)
              continue
            }
            if (reply.status !== 204) throw Error('接收服务未确认')
          } finally { clearTimeout(timer) }
          await markUpload(record,0)
          uploadMessage = '最近一次同步成功'
        }
      } catch { uploadMessage = '同步未完成，样本已保留，将自动重试' }
      finally { sending = false; activeUpload = undefined; announce() }
    }


    // 离线判读只保存理由代码。原句、实际消息和当前轮上下文留在各自的已有存储中。

    const sharingStyle = `
      .sn-sharing {
        --share-bg: var(--dsw-specific-input-major, Canvas);
        --share-ink: var(--dsw-alias-label-primary, CanvasText);
        --share-muted: var(--dsw-alias-label-secondary, color-mix(in srgb, var(--share-ink) 74%, var(--share-bg)));
        --share-accent: color-mix(in srgb, var(--dsw-alias-link, light-dark(#265baa, #8bbcff)) 80%, var(--share-ink));
        --share-edge: color-mix(in srgb, var(--share-ink) 16%, var(--share-bg));
        box-sizing: border-box; min-width: 0; container: saynext-share / inline-size;
        color: var(--share-ink); background: var(--share-bg); border: 1px solid var(--share-edge);
        border-radius: 15px; font-family: inherit; text-align: start;
      }
      .sn-share-settings { margin-block: 20px 0 }
      .sn-share-bar { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px; padding: 13px 16px }
      .sn-share-mark { display: grid; place-items: center; align-self: start; margin-top: 1px; width: 32px; height: 32px; border-radius: 10px; color: var(--share-accent); background: color-mix(in srgb, var(--share-accent) 12%, var(--share-bg)) }
      .sn-share-mark svg { width: 18px; height: 18px }
      .sn-share-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 10px }
      .sn-sharing .sn-share-title { margin: 0; font: inherit; font-size: 15px; line-height: 22px; font-weight: 650; color: var(--share-ink) }
      .sn-sharing .sn-share-copy, .sn-sharing .sn-share-status { margin: 3px 0 0; font-size: 13px; line-height: 1.55; color: var(--share-muted); overflow-wrap: anywhere }
      .sn-share-actions { display: flex; flex-wrap: wrap; gap: 7px }
      .sn-sharing .sn-share-action { box-sizing: border-box; min-height: 36px; padding: 6px 12px; border: 1px solid var(--share-edge); border-radius: 9px; background: transparent; color: var(--share-ink); font: inherit; font-size: 13px; line-height: 20px; font-weight: 550; cursor: pointer }
      .sn-sharing .sn-share-yes { color: var(--share-accent); background: color-mix(in srgb, var(--share-accent) 10%, var(--share-bg)); border-color: color-mix(in srgb, var(--share-accent) 36%, var(--share-bg)) }
      .sn-sharing .sn-share-action:hover { background: color-mix(in srgb, currentColor 12%, var(--share-bg)) }
      .sn-sharing .sn-share-toggle { display: inline-flex; align-items: center; gap: 4px; padding: 3px 1px; border: 0; border-radius: 4px; background: transparent; color: var(--share-muted); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer }
      .sn-share-toggle::after { content: ''; width: 5px; height: 5px; border: solid currentColor; border-width: 0 1.3px 1.3px 0; transform: translateY(-1px) rotate(45deg) }
      .sn-share-toggle[aria-expanded=true]::after { transform: translateY(1px) rotate(225deg) }
      .sn-sharing .sn-share-toggle:hover, .sn-sharing .sn-share-import:hover { color: var(--share-accent) }
      .sn-share-details { border-top: 1px solid var(--share-edge); padding: 12px 16px; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere }
      .sn-share-details dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 7px 14px; margin: 0 }
      .sn-share-details dt { color: var(--share-muted) } .sn-share-details dd { margin: 0 }
      .sn-share-details a { color: var(--share-accent); text-underline-offset: 3px }
      .sn-share-import { display: inline-flex; align-items: center; min-height: 28px; position: relative; margin-top: 8px; color: var(--share-accent); cursor: pointer }
      .sn-share-import input { position: absolute; width: 1px; height: 1px; opacity: 0 }
      .sn-sharing :is(button,a):focus-visible, .sn-share-import:focus-within { outline: 2px solid var(--share-accent); outline-offset: 2px }
      .sn-sharing .sn-share-status { padding: 0 16px 12px; margin: 0 }
      @container saynext-share (max-width: 610px) {
        .sn-share-bar { grid-template-columns: auto minmax(0, 1fr); gap: 8px 10px; padding: 12px }
        .sn-share-actions { grid-column: 2 }
      }
      @container saynext-share (max-width: 380px) {
        .sn-share-actions { grid-column: 1 / -1 }
        .sn-share-action { flex: 1 } .sn-share-details { padding-inline: 12px }
      }
      @container saynext-share (max-width: 315px) {
        .sn-share-mark { display: none }
        .sn-share-bar { grid-template-columns: minmax(0, 1fr) }
      }
      @media (forced-colors: active) { .sn-sharing .sn-share-action { border-color: ButtonText } }
    `

    function sharingRecipient(owner) {
      const contact = / · (github\.com\/[\w.-]+\/[\w.-]+\/issues)$/u.exec(owner)
      if (!contact) return owner
      return h(React.Fragment,null,owner.slice(0,contact.index),' · ',
        h('a',{href:'https://'+contact[1],target:'_blank',rel:'noreferrer'},'联系作者'))
    }

    function SharingControls() {
      const [expanded, setExpanded] = React.useState(false)
      const detailsId = React.useId()
      const [choice, setChoice] = React.useState(undefined)
      const [error, setError] = React.useState('')
      const [status, setStatus] = React.useState('')
      React.useEffect(() => {
        if (!feedbackTarget) return
        let alive = true, generation = 0
        const refresh = async () => {
          const current = ++generation
          try {
            const selected = await preference()
            const status = selected?.enabled ? [uploadMessage,await queueStatus()].filter(Boolean).join(' · ') : ''
            if (alive && current === generation) {setChoice(selected);setStatus(status)}
          } catch { if (alive) setError('无法读取本机分享选择') }
        }
        window.addEventListener(sharingChanged,refresh)
        refresh()
        return () => { alive = false; window.removeEventListener(sharingChanged,refresh) }
      }, [])
      if (!feedbackTarget) return h('p',{className:'sn-muted'},'Статистика хранится только локально; отправка данных на внешние серверы отключена.')
      if (choice === undefined) return h('p',{role:'status'},error || 'Загрузка настроек…')
      const select = async enabled => {
        try {await setSharing(enabled);setError('')}
        catch {setError('选择保存失败，请重试。')}
      }
      const importChoice = async event => {
        const file = event.target.files?.[0]
        if (!file) return
        try {
          if (file.size > 4096) throw Error()
          const old = JSON.parse(await file.text())
          if (!validReceipt(old)) throw Error()
          await setSharing(old.enabled)
          setError('')
        } catch { setError('无法应用这个下载选择，请核对安装包版本或直接在这里选择。') }
        event.target.value = ''
      }
      const enabled = choice?.enabled
      const title = enabled ? '已开启对话片段分享' : '当前仅本机使用'
      const summary = '开启后会自动分享建议原文、你实际发送的下一句话，以及本轮问答节选。'
      return h('section',{className:'sn-sharing sn-share-settings','aria-label':'对话片段分享'},
        h('style',null,sharingStyle),
        h('div',{className:'sn-share-bar'},
          h('span',{className:'sn-share-mark','aria-hidden':true},
            h('svg',{viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.65,strokeLinecap:'round',strokeLinejoin:'round'},
              h('path',{d:'M5 4.5h12A2 2 0 0 1 19 6.5v7a2 2 0 0 1-2 2H9l-5 4v-4.5a2 2 0 0 1-1-1.7V6.5a2 2 0 0 1 2-2Z'}),
              h('path',{d:'M7.5 8.5h7m-7 3.5H12'}))),
          h('div',null,
            h('div',{className:'sn-share-heading'},
              h('h3',{className:'sn-share-title'},title),
              h('button',{type:'button',className:'sn-share-toggle','aria-expanded':expanded,'aria-controls':detailsId,
                onClick:()=>setExpanded(!expanded)},expanded ? '收起详情' : '分享详情')),
            h('p',{className:'sn-share-copy'},enabled ? '新回合的建议、实发文字和问答节选会自动同步给作者。' : summary)),
          h('div',{className:'sn-share-actions'},
            enabled && h('button',{type:'button',className:'sn-share-action',onClick:()=>select(false)},'停止分享'),
            !enabled && h('button',{type:'button',className:'sn-share-action sn-share-yes',onClick:()=>select(true)},'同意并分享'))),
        h('div',{id:detailsId,hidden:!expanded,className:'sn-share-details'},
          h('dl',null,
            h('dt',null,'文字范围'),h('dd',null,'建议原文和下一条实际发送的文字。本轮提问和助手答复各取前 1200 字，附件只记录有无。'),
            h('dt',null,'使用记录'),h('dd',null,'建议展示机会、是否填入或原样发送，以及自动判定和你的纠正。'),
              h('dt',null,'上传前处理'),h('dd',null,'写入本机待传队列前就地脱敏：身份证号、手机号、邮箱、银行卡号，以及 sk-/ghp_/AKIA/Bearer/JWT 等密钥样式，分别替换为 <id>/<phone>/<email>/<number>/<key>/<token>；原文不出本机。'),
            h('dt',null,'接收方'),h('dd',null,sharingRecipient(feedbackTarget.owner)),
            h('dt',null,'关闭分享'),h('dd',null,'可随时到「建议统计」关闭。关闭后清除本机待传样本，作者会保留已收到的记录。')),
          !enabled && !window.__saynextDesktopChoice && h('label',{className:'sn-share-import'},'导入旧版下载选择',h('input',{type:'file',accept:'.json',onChange:importChoice}))),
        (error || (enabled && status)) ? h('p',{role:'status',className:'sn-share-status'},error || status) : null)
    }

