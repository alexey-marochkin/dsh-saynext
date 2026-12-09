/**
 * dsh-saynext · 界面侧（源码入口）
 *
 * 这里只保留外壳与 apply；具体实现按职责拆在 src/client/ 下：
 *   overlay.js       输入框里的灰字、候选切换、按键与几何
 *   stats-db.js      本机 IndexedDB 统计与回合对照
 *   judge.js         建议是否可用的判定
 *   redaction.js     上传前脱敏
 *   sharing.js       可选分享（队列、限额、上传、设置控件）
 *   stats-panel.js   统计面板与复盘卡片
 *
 * `npm run build` 会把它们按顺序拼进 factory 作用域，再交给 esbuild 转译，
 * 产出仍然是单文件 lib/client.js，外壳与导出接口保持原样。
 */
window.__ModuleLoader__.load({
  id: '@devos-dsh/dsh-saynext',
  factory: (require) => {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const module = { exports: {} }
    const exports = module.exports

    /* @saynext-snippets */

    const inject = ['slots', 'remote', 'remote.settings']

    function apply(ctx) {
      if (feedbackTarget && typeof ctx.effect === 'function') ctx.effect(() => {
        if (typeof BroadcastChannel === 'function') {
          feedbackChannel = new BroadcastChannel(sharingChanged)
          feedbackChannel.onmessage = () => { activeUpload?.abort(); announce() }
        }
        const tick = () => { void flushSamples() }
        const timer = setInterval(tick,30000)
        window.addEventListener('online',tick)
        startupChoice = restoreDownloadChoice()
        void startupChoice.then(tick)
        return () => {
          clearInterval(timer);window.removeEventListener('online',tick)
          activeUpload?.abort();feedbackChannel?.close();feedbackChannel = undefined
        }
      })
      const remote = ctx.get('remote')
      const readHint = () => remote?.settings
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view', id: 'saynext-stats', order: 65, label: 'Статистика подсказок',
      }, props => h(StatsPanel, props)))
      ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
        name: 'conversation.input.overlay',
        id: 'saynext-line',
        order: 100,
        label: 'SayNext',
      }, (props) => React.createElement(NextLine, { ...props, readHint })))
    }

    exports.apply = apply
    exports.inject = inject
    // 仅供本地测试注入；宿主不会设置这个开关，正式运行时连属性都不存在。
    if (typeof window !== 'undefined' && window.__SAYNEXT_TEST__ === true) {
      exports.__test = { ghostVisible, findGhostTarget, GHOST, ensureStyle, unwrap, turnState, matchesLatest, redact, candidateList, prefixMatch, hintLabel, caretOffset, lateArrival, summarizeStats, followingMessage, judgePair, decision, preference, setSharing, restoreDownloadChoice, updateRound, flushSamples, nextSample, reconcile }
    }
    return module.exports
  },
})
