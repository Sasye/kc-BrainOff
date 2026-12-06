'use strict'

// 向 POI 内嵌游戏 <webview> 及全部子 iframe（如 /kcs2）广播执行脚本的轻量工具。
// 纯客户端界面层辅助：不发任何网络请求，也不触发任何游戏 API。

function getAllGameWebviews() {
  const result = []
  try {
    if (typeof document !== 'undefined') {
      document.querySelectorAll('webview').forEach((wv) => {
        if (wv && !result.includes(wv)) result.push(wv)
      })
    }
    if (typeof window !== 'undefined' && typeof window.getStore === 'function') {
      const wvRef = window.getStore('layout.webview.ref')
      if (wvRef && !result.includes(wvRef)) result.push(wvRef)
    }
  } catch (_) {}
  return result
}

function collectExecutionTasks(js) {
  const tasks = []
  if (typeof window === 'undefined' || typeof document === 'undefined' || !js) return tasks
  const seenTargets = new Set()
  const run = (target) => {
    try {
      if (target && typeof target.executeJavaScript === 'function' && !seenTargets.has(target)) {
        seenTargets.add(target)
        tasks.push(target.executeJavaScript(js).catch(() => null))
      }
    } catch (_) {}
  }
  const collectFrames = (wc) => {
    try {
      const frames = wc && wc.mainFrame && wc.mainFrame.framesInSubtree
        ? wc.mainFrame.framesInSubtree
        : (wc && wc.mainFrame ? [wc.mainFrame] : [])
      frames.forEach(run)
    } catch (_) {}
  }

  document.querySelectorAll('webview').forEach((wv) => {
    run(wv)
    try {
      if (typeof wv.getWebContents === 'function') collectFrames(wv.getWebContents())
    } catch (_) {}
  })

  try {
    const wvRef = window.getStore && window.getStore('layout.webview.ref')
    run(wvRef)
    if (wvRef && typeof wvRef.getWebContents === 'function') collectFrames(wvRef.getWebContents())
  } catch (_) {}

  try {
    const remote = window.remote ||
      (typeof require !== 'undefined' && (require('@electron/remote') || require('electron').remote))
    if (remote && remote.webContents && typeof remote.webContents.getAllWebContents === 'function') {
      remote.webContents.getAllWebContents().forEach((wc) => {
        try {
          const url = typeof wc.getURL === 'function' ? wc.getURL() : ''
          if (url && (url.includes('kancolle') || url.includes('/kcs2') || url.includes('dmm.com'))) {
            collectFrames(wc)
          }
        } catch (_) {}
      })
    }
  } catch (_) {}

  return tasks
}

function executeInAllGameFrames(js) {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !js) return false
    return collectExecutionTasks(js).length > 0
  } catch (_) {
    return false
  }
}

async function queryAllGameFrames(js) {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !js) return []
    const tasks = collectExecutionTasks(js)
    if (tasks.length === 0) return []
    const results = await Promise.all(tasks)
    return results.filter((r) => r !== null && r !== undefined)
  } catch (_) {
    return []
  }
}

module.exports = {
  getAllGameWebviews,
  executeInAllGameFrames,
  queryAllGameFrames,
}
