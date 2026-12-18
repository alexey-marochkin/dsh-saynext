/**
 * 脱敏闸门的回归测试：命中密钥样式必须判真（整条不上传），普通中文建议不能误伤。
 * 被测代码就是 src/client/redaction.js 本身——它不依赖闭包里的其它变量，
 * 去掉缩进即可独立求值，避免为了测试把内部函数挂到公开 API 上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

const source = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'redaction.js'), 'utf8')
const body = source.split('\n').map((line) => (line.startsWith('    ') ? line.slice(4) : line)).join('\n')
const {sensitive, redact} = new Function(`${body}\nreturn {sensitive, redact}`)()

test('密钥样式一律判真，宁可整条不发', () => {
  const hits = [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...',
    'token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
    'Authorization: Bearer abcdefghijklmnopqrstuvwx',
    'OPENAI_KEY=sk-proj-abcdefghijklmnopqrstuvwx',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-1234567890-abcdefghijkl',
    'password: hunter2hunter2',
    'API_KEY = abcdefgh12345678',
    '身份证 110101199003071234 帮我填一下',
  ]
  for (const text of hits) assert.equal(sensitive(text), true, `应判真：${text.slice(0, 40)}`)
})

test('普通内容不误伤', () => {
  const clean = [
    '先把支付路径跑通，再补一条失败回滚。',
    '版本 0.2.1 发布后，把 README 的下载数改成 143。',
    '手机号 13800138000 先不写进文档。',
    '这条建议里有 key 这个词，但不是密钥。',
    '',
  ]
  for (const text of clean) assert.equal(sensitive(text), false, `不该判真：${text.slice(0, 40)}`)
})

test('非字符串输入不抛错', () => {
  for (const value of [undefined, null, 0, {}]) assert.equal(sensitive(value), false)
})

test('redact 按登记样式打码，且不改动普通文本', () => {
  assert.equal(redact('手机 13800138000 联系我'), '手机 <phone> 联系我')
  assert.equal(redact('发到 a.b@example.com'), '发到 <email>')
  assert.equal(redact('身份证 110101199003071234'), '身份证 <id>')
  assert.equal(redact('先把支付路径跑通。'), '先把支付路径跑通。')
  assert.equal(redact(''), '')
  assert.equal(redact(undefined), null)
})
