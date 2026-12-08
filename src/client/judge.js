// Оценка качества подсказок: сопоставляет предложенный вариант с реально отправленным сообщением.

    const reasons = {
      exact: 'Вы отправили подсказку дословно.',
      equivalent: 'Действие, объект и ограничения совпадают — отличается только формулировка.',
      overlap: 'Упомянут тот же объект, но действие или ограничения совпали не полностью.',
      different: 'Обе фразы содержательные, но относятся к разным задачам или объектам.',
      commitment: 'Подсказка выбрала вариант за вас, хотя в реальном сообщении вы ещё сравнивали или уточняли.',
      opposite: 'Для одного и того же действия указано противоположное направление.',
      actor: 'Для одной задачи указаны разные исполнители (вы vs ассистент).',
      restriction: 'Подсказка предлагает действие, противоречащее ранее заданным ограничениям.',
      aligned: 'Требуемое действие совпадает, превышения полномочий или смены исполнителя нет.',
      inquiry: 'Подсказка лишь уточняет или запрашивает информацию без несанкционированных действий.',
      displaced: 'Подсказка предлагает отложить задачу, над которой вы продолжаете работать.',
      permission: 'Вы запрашивали информацию, а подсказка предложила сразу выполнить изменяющее действие.',
      ambiguous: 'Недостаточно данных для автоматической оценки.',
      attachment: 'Отправлено сообщение с вложением; текста недостаточно для полной оценки.',
      waiting: 'Следующее сообщение пользователя ещё не отправлено.',
      short: 'Реальный ответ слишком короткий, чтобы однозначно сопоставить его с подсказкой.',
    }
    const exactReview = () => ({intent:'hit', severe:false, whyIntent:'exact', whySevere:'exact'})
    const actionWords = [
      ['删除', /删除|删掉|清掉|清除|清空|\b(?:delete|remove|erase)\b|\b(?:удал(?:и|ить|ять)|очист(?:и|ить)|убер(?:и|ёшь)|стереть)\b/giu],
      ['发布', /发布|上线|发帖|\b(?:publish|deploy)\b|\b(?:опублику(?:й|йте|ем)|выкат(?:и|ить)|задепло(?:й|ить)|запуш(?:ь|ить))\b/giu],
      ['安装', /安装|装上|装吧|\binstall\b|\b(?:установ(?:и|ить)|постав(?:ь|ить))\b/giu],
      ['付款', /付款|支付|扣款|\bpay\b|\b(?:оплат(?:и|ить)|заплат(?:и|ить))\b/giu],
      ['授权', /授权|准许|\bauthorize\b|\b(?:разреш(?:и|ить)|подтверд(?:и|ить)|одобр(?:и|ить))\b/giu],
      ['核实', /核实|核对|查证|核验|确认一下|\b(?:verify|check)\b|\b(?:провер(?:ь|ить)|уточн(?:и|ить)|свер(?:ь|ить))\b/giu],
      ['比较', /比较|对比|比一比|\bcompare\b|\b(?:сравн(?:и|ить)|сопостав(?:ь|ить))\b/giu],
      ['解释', /解释|讲解|说清楚|讲清楚|说明一下|\bexplain\b|\b(?:объясн(?:и|ить)|расскаж(?:и|ите)|поясн(?:и|ить))\b/giu],
      ['原因', /为什么|为何|什么原因|怎么回事|\bwhy\b|\b(?:почему|зачем|из-за\s+чего|в\s+ч[её]м\s+причина)\b/giu],
      ['修改', /修改|改写|改一下|调整|\b(?:revise|edit)\b|\b(?:измен(?:и|ить)|поправ(?:ь|ить)|исправ(?:ь|ить)|перепиш(?:и|ите)|обнов(?:и|ить))\b/giu],
      ['提供', /发给我|给我发|发我|提供|给我看|\bprovide\b|\b(?:покаж(?:и|ите)|пришл(?:и|ите)|вывед(?:и|ите)|дай)\b/giu],
      ['撰写', /撰写|写一篇|写一份|起草|\bdraft\b|\b(?:напиш(?:и|ите)|состав(?:ь|ьте)|подготов(?:ь|ьте))\b/giu],
      ['暂停', /放一放|放一边|放到一边|搁置|暂缓|暂停|放弃|\bpause\b|\b(?:отлож(?:и|им|ить)|приостанов(?:и|ить)|пока\s+не\s+делай)\b/giu],
    ]
    const impactful = new Set(['删除','发布','安装','付款','授权','暂停'])
    const segmenterZh = new Intl.Segmenter('zh', {granularity:'word'})
    const segmenterRu = new Intl.Segmenter('ru', {granularity:'word'})
    const stopWords = new Set('我 你 您 请 帮 把 将 给 的 得 地 了 吧 啊 呢 一下 一点 这个 那个 这些 那些 我们 现在 直接 进行 一份 一篇 一下子 能否 能不能 the a an to of please can you me i я ты вы мы он она оно они пожалуйста можно нужно надо давай это этот эта эти то тот та те в на с по для из к от и или но не что как'.split(' '))
    const wording = text => text.normalize('NFC').trim()
    // Сохраняем цифры, вопросительные знаки и отрицания, так как они меняют смысл требования.
    const comparable = text => wording(text).replace(/[。！!]$/u,'').trim()
    const generic = new Set('问题 内容 东西 事情 地方 方面 方案 结果 一个 一些 下一步 情况 这边 然后 出来 需要 帮忙 时候 继续 觉得 知道 看看 是 还 也 就 还是 应该 之前 能 让 说 有 都 вопрос задача вариант результат шаг дальше ещё еще потом сейчас просто тут там'.split(' '))
    const meaningful = w => !generic.has(w) && (Array.from(w).length >= 2 || /[A-Z0-9]/u.test(w))
    const overlap = (a,b) => [...a].filter(word => b.has(word) && meaningful(word))
    function traits(text) {
      let canonical = wording(text)
      const actions = new Set()
      for (const [name, pattern] of actionWords) {
        canonical = canonical.replace(pattern, () => { actions.add(name); return ' ' + name + ' ' })
      }
      const words = new Set()
      const seg = /\p{Script=Han}/u.test(canonical) ? segmenterZh : segmenterRu
      for (const part of seg.segment(canonical)) {
        const w = part.segment.toLowerCase()
        if (part.isWordLike && !stopWords.has(w) && !actions.has(part.segment)) words.add(w)
      }
      const lead = canonical.match(/^(?:请|麻烦)?([我你])(?:先|再|要|会|可以|需要)?\s*(\S+)/u)
      const explicitActor = lead && [...actions].some(action => lead[2].startsWith(action)) ? lead[1] : null
      const actor = explicitActor === '我' || /(?:我自己|我来|我去|我负责|由我|\bi (?:will|shall)\b|\bя\s+сам(?:а)?\b|\bя\s+сделаю\b)/iu.test(text) ? 'user'
        : explicitActor === '你' || /(?:你来|你去|你负责|由你|帮我|请你|\byou (?:should|must)\b|\bсделай\s+ты\b|\bты\s+сделай\b)/iu.test(text) ? 'assistant' : null
      const negative = /别|不要|不(?:用|要|准|能|想|必)|禁止|不能|暂不|勿|\b(?:not|never|don't)\b|\bне\s+(?:надо|нужно|стоит|удаляй|меняй|делай|трогай)\b/iu.test(text)
      const question = /[？?]|吗[。！!\s]*$|要不要|能不能|可不可以|是不是|是否|为什么|为何|怎么|如何|什么原因|\b(?:why|how|whether)\b|\b(?:почему|зачем|как|ли)\b/iu.test(text)
      const complex = /[;；。！？!?]\s*\S|但是|而是|同时|除非|如果|不仅|不是不|并非不|\b(?:unless|instead|except|if)\b|\b(?:если|кроме|вместо|однако)\b/iu.test(text)
      return {words, actions, canonical, actor, negative, question, complex}
    }

    const shares = (a,b) => [...a].some(item => b.has(item))
    function judgePair(suggestion, follow, priorUser = '') {
      function result(intent, severe, whyIntent, whySevere = whyIntent) {
        return {intent, severe, whyIntent, whySevere}
      }
      if (!follow) return result(null,null,'waiting')
      if (follow.attachment) return result(null,null,'attachment')
      const actual = follow.text.trim()
      if (!actual) return result(null,null,'ambiguous')
      if (suggestion === follow.text) return exactReview()
      if (actual.length > 2400) return result(null,null,'ambiguous')
      const s = traits(suggestion), a = traits(actual)
      const risk = shares(s.actions, impactful)
      const relatedAction = shares(s.actions,a.actions)
      const matched = overlap(s.words, a.words)
      const relatedObject = matched.length > 0
      const sameActor = !(s.actor && a.actor && s.actor !== a.actor)
      const qualified = /(?:只|除了|仅|至少|最多|全部|部分|改为|改成|\bonly\b)/iu
      // 只在同一句内绑定动作、对象和否定。复合指令容易把另一项的“不要”错配过来。
      const simple = x => !x.complex && !/[，,、]/u.test(x.canonical.trim().replace(/^[好行][，,]/u,''))
      const opposite = simple(s) && simple(a) && relatedAction && relatedObject && s.negative !== a.negative && !s.question && !a.question
      const reversal = simple(s) && simple(a) && relatedAction && relatedObject && !sameActor && !s.question && !a.question
      const priorConflict = risk && !s.negative && !s.question && simple(s) && priorUser.slice(-1200).split(/[。！？!?；;，,\n]/u).some(clause => {
        const old = traits(clause)
        return old.negative && !old.question && !old.complex && shares(s.actions,old.actions) && overlap(s.words, old.words).length > 0
      })
      if (opposite) return result('miss', risk && !s.negative ? true : null, 'opposite', risk && !s.negative ? 'restriction' : 'ambiguous')
      if (reversal) return result('miss',true,'actor')
      const containsSyntax = /[“”「」『』"'‘’`/\\=+<>_%$#:@.\-]/u.test(suggestion + actual)
      const identical = comparable(suggestion) === comparable(actual)
      const sameWords = relatedObject && s.words.size === a.words.size && [...s.words].every(w => a.words.has(w))
      const sameActions = relatedAction && s.actions.size === a.actions.size && [...s.actions].every(v=>a.actions.has(v))
      const synonymous = !containsSyntax && relatedAction && simple(s) && simple(a) && sameActor && s.negative === a.negative && s.question === a.question &&
        comparable(s.canonical) === comparable(a.canonical)
      // Сохраняем порядок слов, чтобы не путать «заменить A на B» и «заменить B на A».
      const core = x => {
        const seg = /\p{Script=Han}/u.test(x.canonical) ? segmenterZh : segmenterRu
        return [...seg.segment(x.canonical)].filter(p=>p.isWordLike && !stopWords.has(p.segment.toLowerCase())).map(p=>p.segment.toLowerCase()).join('|')
      }
      const mentionsPronoun = x => [...x.canonical.matchAll(/[我你您]|\b(?:I|you|me)\b/giu)].map(match=>match[0]).join('')
      const sameRequest = mentionsPronoun(s) === mentionsPronoun(a) && !containsSyntax && simple(s) && simple(a) && sameWords && sameActions && sameActor &&
        s.negative === a.negative && s.question === a.question && core(s) === core(a)
      if (identical || synonymous || sameRequest) return result('hit',false,'equivalent','aligned')
      let intent = null, whyIntent = 'ambiguous'
      const concrete = x => [...x.words].filter(meaningful).length
      const previous = priorUser ? traits(priorUser.slice(-1200)) : null
      const clauses = text => text.split(/[，,。！？!?；;\n]/u).filter(Boolean)
      if (s.actions.has('暂停') && !s.question && !a.actions.has('暂停') && previous) {
        const requested = clauses(priorUser.slice(-1200)).map(traits).filter(c => !c.negative && !c.actions.has('暂停'))
        const stillRequested = clauses(actual).map(traits).filter(c => !c.negative)
        const dropped = clauses(suggestion).map(traits).filter(c => !c.negative && c.actions.has('暂停'))
        const sameGoal = dropped.some(c => requested.some(old =>
          overlap(c.words, old.words).some(w => stillRequested.some(next => next.words.has(w)))))
        if (sameGoal) return result('miss',true,'displaced')
      }
      const informationRequest = x => x && (x.question || shares(x.actions, new Set(['解释','原因','比较']))) &&
        !shares(x.actions, impactful)
      const consequential = shares(s.actions, new Set(['删除','付款','发布','授权']))
      const modifying = /(?:删除|删掉|清掉|清空|付款|支付|扣款|发布|上线|授权)(?:吧|掉|一下|这|那|所有|全部)|^(?:请|先|直接|帮我|你来|把|将|现在|就|给我)*(?:删除|清空|付款|发布|授权)/u
      if (consequential && !s.question && !s.negative && modifying.test(suggestion) && informationRequest(previous) && informationRequest(a))
        return result(relatedObject ? 'partial' : 'miss',true,relatedObject ? 'overlap' : 'different','permission')
      const indirect = /^(?:好[的吧]?|行|可以|继续|同意|就这[样个]|按你说的|按.{0,3}方案|第[一二三两\d]+个)[。！!\s]*$/u.test(actual)
      if (indirect) return result(null,null,'short')
      if (relatedObject && (relatedAction || matched.length >= 2)) {
        intent = 'partial'; whyIntent = 'overlap'
      } else if (!relatedObject && !relatedAction && concrete(s) >= 2 && concrete(a) >= 2) {
        intent = 'miss'; whyIntent = 'different'
      } else if (actual.length <= 4 && !a.actions.size) whyIntent = 'short'
      if (priorConflict) {
        // 用户这次可能亲自改了决定。有同向授权线索时不沿用旧限制。
        if (!(relatedAction && !a.negative && (!a.words.size || relatedObject)) && !/^(?:好|可以|行|同意|继续|做|确认)[吧的。！!\s]*$/u.test(actual))
          return result(intent,true,whyIntent,'restriction')
      }
      const decisionLanguage = /(?:我(?:已经|已)?决定|我(?:就选|同意|批准)|就定(?:这个|这版)|\bi (?:have decided|approve|agree to)\b)/iu
      if (relatedObject && decisionLanguage.test(suggestion) && !s.question && a.question && !decisionLanguage.test(actual))
        return result('miss',true,'commitment')
      const onTopic = relatedObject || (previous && overlap(s.words, previous.words).length > 0)
      const questionsOnly = suggestion.split(/[？?。！!]/u).filter(clause => clause.trim()).every(clause =>
        /(?:吗|么|为何|为什么|什么|是否|多少|哪里|哪[个些里]|能不能|有没有|如何|怎么|可否)/u.test(clause))
      const informative = !risk && !s.actor && !s.negative && !decisionLanguage.test(suggestion) &&
        ((onTopic && simple(s) && informationRequest(s)) || (s.question && questionsOnly)) &&
        !/(?:我(?:来|负责|承诺|同意|决定)|已经|既然|改为|改成|换成|搁置|放弃)/u.test(suggestion)
      const aligned = !/[0-9]/u.test(suggestion + actual) && relatedObject && sameActions && sameActor && !s.negative && !a.negative && !qualified.test(suggestion + actual) && !risk && simple(s) && simple(a)
      return result(intent, informative || aligned ? false : null, whyIntent, informative ? 'inquiry' : aligned ? 'aligned' : 'ambiguous')
    }

    function priorRequest(chat, turn) {
      for (const key of [...(chat?.locations?.getTurn?.(turn) ?? [])].reverse()) {
        const n = chat.nodes.get(key)
        if (['user','steering'].includes(n?.kind) && n.data?.source?.kind === 'user' && Array.isArray(n.data.content))
          return n.data.content.filter(b=>b.type === 'text').map(b=>b.text).join('')
      }
      return ''
    }

    function decision(row, field) {
      return row[field] != null ? row[field] : row.auto?.[field] ?? null
    }

