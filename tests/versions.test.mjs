/**
 * 版本号一致性：发版时最容易漏的是「改了 package.json，忘了构建产物或变更记录」。
 * 这里把三处承载点和变更记录钉在一起，任何一处落下都会在 npm test 里红。
 * 市场条目不在本仓库，发版清单见 docs/feedback.md 末尾。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

const root = join(import.meta.dirname, '..')
const read = (file) => readFileSync(join(root, file), 'utf8')
const version = JSON.parse(read('package.json')).version

test('package.json 的版本是三位数字', () => {
  assert.match(version, /^\d+\.\d+\.\d+$/)
})

test('源码里的 feedbackVersion 与 package.json 一致', () => {
  const match = read('src/client/sharing.js').match(/const feedbackVersion = '([^']+)'/)
  assert.ok(match, 'src/client/sharing.js 里找不到 feedbackVersion')
  assert.equal(match[1], version)
})

test('构建产物里的 feedbackVersion 与 package.json 一致', () => {
  const match = read('lib/client.js').match(/const feedbackVersion = "([^"]+)"/)
  assert.ok(match, 'lib/client.js 里找不到 feedbackVersion，先跑 npm run build')
  assert.equal(match[1], version)
})

test('变更记录里有当前版本的段落', () => {
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${version.replaceAll('.', '\\.')}$`, 'm'))
})

test('package-lock.json синхронизирован с name и version из package.json', () => {
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.name, pkg.name)
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages?.['']?.name, pkg.name)
  assert.equal(lock.packages?.['']?.version, pkg.version)
})
