// 校验 previous_assistant 的取值：getTurn 只索引用户节点，助手文本必须自己从 nodes 里找。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function extract(name) {
  const at = source.indexOf(`function ${name}(`)
  assert.ok(at > 0, `lib/client.js 里找不到 ${name}`)
  let depth = 0
  for (let i = source.indexOf('{', at); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(at, i + 1)
    }
  }
  throw new Error('函数体不完整')
}

const assistantBefore = new Function(`${extract('assistantBefore')}; return assistantBefore`)()

const node = (turn, text) => ({
  kind: 'assistant',
  turn,
  blocks: [{ kind: 'text', text }],
})
const chatOf = nodes => ({ nodes: new Map(nodes.map((n, i) => [`k${i}`, n])), timeline: { turns: new Map() } })

test('取本轮之前最近一条助手文本', () => {
  const chat = chatOf([node(1, '第一轮'), node(2, '第二轮'), node(3, '第三轮')])
  assert.equal(assistantBefore(chat, 2), '第二轮')
  assert.equal(assistantBefore(chat, 3), '第三轮')
})

test('没有 turn 字段时，只有唯一一条才敢用', () => {
  const single = chatOf([{ kind: 'assistant', blocks: [{ kind: 'text', text: '唯一一条' }] }])
  assert.equal(assistantBefore(single, 5), '唯一一条')
  const many = chatOf([
    { kind: 'assistant', blocks: [{ kind: 'text', text: 'a' }] },
    { kind: 'assistant', blocks: [{ kind: 'text', text: 'b' }] },
  ])
  assert.equal(assistantBefore(many, 5), null)
})

test('只有用户节点时返回 null，不会抛错', () => {
  const chat = chatOf([{ kind: 'user', turn: 1, blocks: [] }])
  assert.equal(assistantBefore(chat, 1), null)
  assert.equal(assistantBefore({}, 1), null)
})

test('超长文本截到 1200 字', () => {
  const chat = chatOf([node(1, 'x'.repeat(2000))])
  assert.equal(assistantBefore(chat, 1).length, 1200)
})
