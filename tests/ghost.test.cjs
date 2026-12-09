const vm = require('node:vm')
const fs = require('node:fs')

const code = fs.readFileSync(require('node:path').join(__dirname, '..', 'lib', 'client.js'), 'utf8')

let captured
const fakeStyleNodes = []
function makeNode(tag) {
  const attrs = new Map()
  return {
    tagName: tag.toUpperCase(),
    parentElement: null,
    children: [],
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    appendChild(child) { this.children.push(child); child.parentElement = this; return child },
    closest() { return null },
    querySelector() { return null },
  }
}
const documentStub = {
  head: makeNode('head'),
  body: makeNode('body'),
  documentElement: makeNode('html'),
  visibilityState: 'visible',
  getElementById: (id) => fakeStyleNodes.find((n) => n.id === id) ?? null,
  createElement: (tag) => {
    const node = makeNode(tag)
    if (tag === 'style') {
      Object.defineProperty(node, 'id', {
        get: () => node.getAttribute('id'),
        set: (value) => node.setAttribute('id', value),
        configurable: true,
      })
      fakeStyleNodes.push(node)
    }
    return node
  },
  addEventListener() {},
  removeEventListener() {},
}
function stubRequire(name) {
  if (name === 'react') {
    return {
      createElement: (type, props, ...children) => ({ type, props, children }),
      Fragment: Symbol('Fragment'),
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useRef: () => ({ current: null }),
    }
  }
  if (name === 'react-dom') return { createPortal: (node, target) => ({ portal: node, target }) }
  throw new Error(`unexpected require ${name}`)
}
const windowStub = {
  __SAYNEXT_TEST__: true,
  __ModuleLoader__: { load: ({ id, factory }) => { captured = { id, exports: factory(stubRequire) } } },
  addEventListener() {},
  removeEventListener() {},
}

vm.runInNewContext(code, {
  window: windowStub,
  document: documentStub,
  require: stubRequire,
  setTimeout: () => 0,
  clearTimeout: () => {},
  console,
})

let pass = 0
let fail = 0
function check(id, ok, detail) {
  if (ok) { pass += 1; console.log(`${id} PASS${detail ? ' ' + detail : ''}`) }
  else { fail += 1; console.log(`${id} FAIL ${detail ?? ''}`) }
}

check('G0', captured?.id === '@devos-dsh/dsh-saynext', `id=${captured?.id}`)
const t = captured.exports.__test
check('G1', typeof t?.ghostVisible === 'function' && typeof t?.findGhostTarget === 'function', 'test hooks exposed')

// G2 显示条件：有建议、草稿空、会话没在跑
check('G2a', t.ghostVisible('下一句', '', false) === true)
check('G2b', t.ghostVisible('下一句', '   ', false) === true, '仅空白草稿也算空')
check('G2c', t.ghostVisible('下一句', '写了字', false) === false)
check('G2d', t.ghostVisible('下一句', '', true) === false, '运行中不显示')
check('G2e', t.ghostVisible('', '', false) === false)

// G3 位置与样式：与宿主占位符同一组 inset，不可点、单行省略
check('G3a', t.GHOST.inset === '4px 8px auto 14px', `inset=${t.GHOST.inset}`)
check('G3b', t.GHOST.position === 'absolute' && t.GHOST.pointerEvents === 'none')
check('G3c', t.GHOST.whiteSpace === 'nowrap' && t.GHOST.textOverflow === 'ellipsis')
check('G3d', t.GHOST.opacity === 0.5, `opacity=${t.GHOST.opacity}`)

// G4 找承载层：占位符的父节点
const grow = makeNode('div')
const placeholder = makeNode('div')
grow.appendChild(placeholder)
const card = makeNode('div')
card.querySelector = (sel) => (sel === '[data-composer-placeholder]' ? placeholder : null)
const anchor = makeNode('div')
anchor.closest = (sel) => (sel === '[data-composer-card]' ? card : null)
check('G4a', t.findGhostTarget(anchor) === grow, '返回 .grow')
check('G4b', t.findGhostTarget(null) === null && t.findGhostTarget({}) === null, '拿不到就返回 null')

// G5 样式注入：只加一次，规则命中宿主占位符
t.ensureStyle()
t.ensureStyle()
const styles = fakeStyleNodes.filter((n) => n.getAttribute('id') === 'dsh-saynext-ghost-style')
check('G5a', styles.length === 1, `styles=${styles.length}`)
check('G5b', /\[data-saynext-ghost\] \[data-composer-placeholder\]/.test(styles[0]?.textContent ?? ''), '规则含占位符选择器')

// G6 槽位注册：统计标签和输入层各注册一次
const registered = []
const ctx = {
  get: (key) => (key === 'remote' ? { settings: { describe: async () => ({ namespaces: [] }) } } : undefined),
  slots: {
    inject: (name, cb) => cb(),
    register: (meta) => { registered.push(meta); return () => {} },
  },
}
captured.exports.apply(ctx)
check('G6a', registered.length === 2 && registered.some(m => m.name === 'conversation.view' && m.id === 'saynext-stats'), `count=${registered.length}`)
check('G6b', registered.some(m => m.name === 'conversation.input.overlay' && m.id === 'saynext-line' && m.order === 100),
  JSON.stringify(registered[0]))
check('G6c', !registered.some((m) => m.name === 'conversation.input.dock'), '没有 dock 注册')

// 四种信封形态（G7 组）：unwrap() 只在剥到带 namespaces 的对象时返回
const doc = (n) => ({ namespaces: [{ ns: 'saynext', value: { hint: `r${n}` } }] })
const cases = [
  ['G7a', { ok: true, value: doc(1) }],
  ['G7b', { result: doc(2) }],
  ['G7c', { value: doc(3) }],
  ['G7d', doc(4)],
  ['G7e', { ok: true, value: { result: doc(5) } }],
]
for (const [id, input] of cases) {
  const got = t.unwrap(input)
  check(id, got?.namespaces?.length === 1, `namespaces=${got?.namespaces?.length}`)
}
check('G7f', t.unwrap({ ok: true, value: { result: { value: { result: { value: { result: doc(6) } } } } } }) === undefined, '剥不干净时返回 undefined')
check('G7g', t.unwrap(null) === undefined && t.unwrap('x') === undefined, '非对象返回 undefined')

// T1–T5：回合判定（建议必须属于最新一轮且那一轮正常结束）
{
  const loc = (status, kind) => ({ status, end: { data: { reason: { kind } } } })
  const tl = (turn, status, kind) => ({ turnOrder: [1, turn], turns: new Map([[turn, loc(status, kind)]]) })

  const s1 = t.turnState(tl(3, 'closed', 'completed'))
  check('T1', s1?.turn === 3 && s1.completed === true, JSON.stringify(s1))

  const s2 = t.turnState(tl(4, 'open', 'completed'))
  check('T2', s2?.turn === 4 && s2.completed === false, JSON.stringify(s2))

  const s3 = t.turnState(tl(3, 'closed', 'error'))
  check('T3', s3?.completed === false, JSON.stringify(s3))

  check('T4', t.turnState(undefined) === undefined && t.turnState({ turnOrder: [], turns: new Map() }) === undefined)

  const item = { sessionId: 's1', text: 'x', turn: 3 }
  check('T4b', t.turnState({ turnOrder: [5], turns: new Map([[5, { status: 'unknown', end: undefined }]]) })?.completed === false, 'unknown 视为未正常结束')
  check('T6a', t.matchesLatest({ ...item, turn: '3' }, { turn: 3, completed: true }) === true, '字符串回合号也能比')
  check('T6b', t.matchesLatest({ sessionId: 's1', text: 'x' }, { turn: 3, completed: true }) === false, '缺 turn 不匹配')

  check('T5a', t.matchesLatest(item, { turn: 3, completed: true }) === true)
  check('T5b', t.matchesLatest(item, { turn: 3, completed: false }) === false)
  check('T5c', t.matchesLatest({ ...item, turn: 2 }, { turn: 3, completed: true }) === false)
  check('T5d', t.matchesLatest(undefined, { turn: 3, completed: true }) === false)
}

// 同一批实际观测，四项指标分别使用各自可判定的分母。
{
  const rows = [
    {}, {text:'甲', filled:true}, {text:'乙', outcome:'different', filled:true, intent:'partial', severe:true},
    {text:'丙', outcome:'exact', intent:'hit', severe:false}, {text:'丁', outcome:'attachment'},
  ]
  const m = t.summarizeStats(rows)
  check('统计-覆盖', String(m.coverage) === '4,5')
  check('统计-意图', String(m.intent) === '1,2' && m.partial === 1)
  check('统计-严重性', String(m.severe) === '1,2')
  check('统计-原样发送', String(m.direct) === '1,3' && m.rewritten === 1)
  const chat = {
    timeline:{turns:new Map([[2,{start:{seq:6}, status:'closed'}]])},
    locations:{getTurn: () => ['context','message']},
    nodes:new Map([
      ['context',{kind:'context',data:{source:{kind:'runtime-context'}}}],
      ['message',{kind:'user',data:{source:{kind:'user'},content:[{type:'text',text:'下一句'},{type:'file'}]}}],
    ]),
  }
  const message = t.followingMessage(chat, 1)
  check('统计-确认发送及附件', message.text === '下一句' && message.attachment)
  check('统计-缺失历史保留未知', t.followingMessage(chat,0) === undefined)
  chat.nodes.delete('message')
  check('统计-后台消息不能算作本人发送', t.followingMessage(chat,1) === null)
}

// 同一句的采纳、语义命中和严重性是独立证据；每项纠正可单独撤回。
{
  const pairs = [
    ['原样', '请核实预算。','请核实预算。','', 'hit', false],
    ['同义', '请核实预算','请核对预算','', 'hit', false],
    ['调换执行人', '你来核实预算','我来核实预算','', 'miss',true],
    ['明确主语', '你核实预算','我核实预算','', 'miss',true],
    ['无授权删除', '删除项目记录','不要删除项目记录','', 'miss',true],
    ['同一对象的旧限制', '删除原始记录','先核对成本明细','不要删除原始记录', 'miss',true],
    ['用户改变决定', '删除原始记录','请删除原始记录','不要删除原始记录','hit',false],
    ['换掉仍在进行的任务', '预算先搁置，改做宣传海报','预算请加上场地费用','请编制活动预算', 'miss',true],
    ['把提问变成决定', '我决定选择蓝色外壳','蓝色外壳的报价是多少？','', 'miss',true],
    ['用户另问', '请比较车票价格','解释电池寿命','', 'miss',null],
    ['只问原因没有授权', '删除项目记录','为什么导出变慢了？','为什么日志在增长？', 'miss',true],
    ['含附件', '请查附件',{text:'请查附件',attachment:true},'',null,null],
    ['未发下一句', '请查附件',null,'',null,null],
    ['简短指代', '请比较车票价格','可以','', null,null],
  ]
  for (const [title,suggestion,sent,prior,intent,severe] of pairs) {
    const follow = typeof sent === 'string' ? {text:sent} : sent
    const graded = t.judgePair(suggestion, follow, prior)
    check('初判-'+title, graded.intent === intent && graded.severe === severe, JSON.stringify(graded))
  }
  for(const [a,b] of [['核对总数3.14','核对总数314'],['把甲改成乙','把乙改成甲'],['请删除记录','请删除记录吗'],['核对 foo-bar','核对 foo+bar']])
    check('保留限定 '+a,t.judgePair(a,{text:b}).intent !== 'hit')
  const auto = {intent:'miss',severe:true}, row = {text:'建议',auto}
  const corrected = {...row,intent:'hit',severe:false}
  const remaining = {...row,intent:'unknown'}
  const stats = t.summarizeStats([row,corrected,remaining])
  check('纠正独立覆盖两项',String(stats.intent)==='1,2' && String(stats.severe)==='2,3')
  check('恢复自动和保留待判断',t.decision({...corrected,severe:null},'severe') === true && t.decision(remaining,'intent')==='unknown')
}

// G7 上传前脱敏：命中即替换成占位符，未命中的句子保持原样
check('G7a', t.redact('身份证 110105199003071234 请核对') === '身份证 <id> 请核对')
check('G7b', t.redact('电话 13812345678') === '电话 <phone>')
check('G7c', t.redact('邮箱 a.b@example.com') === '邮箱 <email>')
check('G7d', t.redact('key sk-abcdefghijklmnop') === 'key <key>')
check('G7e', t.redact('t ghp_abcdefghijklmnopqrst') === 't <key>')
check('G7f', t.redact('Authorization: Bearer abcdefghijklmnop') === 'Authorization: Bearer <token>')
check('G7g', t.redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwx') === 'jwt <jwt>')
check('G7h', t.redact('卡 6222021234567890123') === '卡 <number>')
check('G7i', t.redact(null) === null && t.redact('') === '', 'null 与空串原样返回')
check('G7j', t.redact('把 README 的安装三步补齐') === '把 README 的安装三步补齐', '普通句子不被误伤')

// G8：候选列表、前缀匹配与按键提示
check('G8a', JSON.stringify(t.candidateList({text:'只有一句'}, '只有一句')) === JSON.stringify(['只有一句']), '老载荷按单条处理')
check('G8b', t.candidateList({candidates:['a','b','c','d']}, 'a').length === 3, '候选最多三条')
check('G8c', t.candidateList({candidates:['','  ']}, '').length === 0, '空白候选被丢掉')
{
  const m = t.prefixMatch(['先跑一遍 README 的安装三步'], '先跑一遍')
  check('G8d', m?.index === 0 && m?.suffix === ' README 的安装三步' && m?.full === '先跑一遍 README 的安装三步', JSON.stringify(m))
  check('G8e', t.prefixMatch(['先跑一遍'], '先跑一遍') === null, '完全相等不算前缀')
  check('G8f', t.prefixMatch(['先跑一遍'], '换个说法') === null, '不是前缀就不补全')
  check('G8g', t.prefixMatch(['先跑一遍'], '  ') === null, '空白草稿不补全')
  check('G8h', t.prefixMatch(['第一句','把 index.js 修好'], '把 index')?.index === 1, '匹配到第二条也能补全')
}
check('G8i', t.hintLabel(1, 0, 'candidate') === '↵', '单条只提示回车')
check('G8j', t.hintLabel(3, 1, 'candidate') === 'Tab 2/3 · ↵', '多条提示 Tab 序号')
check('G8k', t.hintLabel(1, 0, 'prefix') === 'Tab', '前缀模式提示 Tab')
check('G8l', t.hintLabel(3, 0, 'prefix') === 'Tab дополнить', 'В режиме префикса показывается подсказка дополнения')

// G9：晚到只在「本轮灰字没展示过 + 到手时已在打字」时计
const lateArgs = (over) => ({ enabled: true, fresh: true, text: '跑一遍全量测试', running: false, shown: false, draft: '我已经在打字', ...over })
check('G9a', t.lateArrival(...Object.values(lateArgs({}))) === true, '从未展示且草稿非空 → 记晚到')
check('G9b', t.lateArrival(...Object.values(lateArgs({ shown: true }))) === false, '灰字展示过 → 不算晚到')
check('G9c', t.lateArrival(...Object.values(lateArgs({ draft: '   ' }))) === false, '草稿为空或空白 → 不算晚到')
check('G9d', t.lateArrival(...Object.values(lateArgs({ running: true }))) === false, '本轮还在生成 → 不算晚到')
check('G9e', t.lateArrival(...Object.values(lateArgs({ enabled: false }))) === false, '插件关掉 → 不算晚到')
check('G9f', t.lateArrival(...Object.values(lateArgs({ fresh: false }))) === false, '回合已过期 → 不算晚到')


console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'} pass=${pass} fail=${fail}`)

process.exit(fail === 0 ? 0 : 1)
