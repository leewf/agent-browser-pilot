/**
 * Agent Browser Pilot — On-demand top-right floating card (Muse-style).
 *
 * Supports two modes in the same Shadow DOM card:
 *   - auth:   Tab control permission prompt
 *   - notice: Connection status notice (reconnecting / paused / connect failed)
 */
(function initPilotAuthCard() {
  if (window.top !== window) return
  const HOST_ID = 'pilot-auth-card-host'
  if (window.__pilotAuthCardInstalled && document.getElementById(HOST_ID)) return
  window.__pilotAuthCardInstalled = true

  const existing = document.getElementById(HOST_ID)
  if (existing) existing.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'all:initial;position:fixed;top:0;right:0;z-index:2147483647;pointer-events:none;'
  const shadow = host.attachShadow({ mode: 'open' })

  const style = document.createElement('style')
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .card {
      position: fixed; top: 14px; right: 16px; width: 304px;
      padding: 20px 20px 16px;
      border-radius: 16px;
      background: #ffffff;
      color: #0f172a;
      border: 1px solid rgba(15, 23, 42, 0.08);
      box-shadow:
        0 20px 44px -16px rgba(15, 23, 42, 0.28),
        0 4px 14px -4px rgba(15, 23, 42, 0.10);
      display: flex; flex-direction: column; align-items: center; text-align: center;
      pointer-events: auto;
      opacity: 0;
      transform: translateY(-10px) scale(0.97);
      transition: opacity 220ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .card[data-visible="true"] {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    .close {
      position: absolute; top: 10px; right: 10px;
      width: 26px; height: 26px; border: none; border-radius: 50%;
      background: transparent; color: #64748b;
      font-size: 16px; line-height: 1; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center;
      transition: background 140ms ease, color 140ms ease;
    }
    .close:hover { background: rgba(15, 23, 42, 0.06); color: #0f172a; }
    .badge {
      width: 48px; height: 48px; border-radius: 50%;
      margin-bottom: 12px;
      background: linear-gradient(135deg, #e0f2fe 0%, #d1fae5 100%);
      display: flex; align-items: center; justify-content: center;
      box-shadow: inset 0 0 0 1px rgba(11, 110, 243, 0.12);
    }
    .badge[data-tone="warning"] {
      background: linear-gradient(135deg, #fef3c7 0%, #fde68a 100%);
      box-shadow: inset 0 0 0 1px rgba(217, 119, 6, 0.18);
    }
    .title {
      font-size: 16px; font-weight: 700; line-height: 1.35;
      color: #0f172a; margin-bottom: 6px;
    }
    .desc {
      font-size: 13px; line-height: 1.5; color: #64748b;
      margin-bottom: 16px; word-break: break-word;
    }
    .desc strong { color: #334155; font-weight: 600; }
    .btn-primary {
      width: 100%; height: 40px; border: none; border-radius: 999px;
      background: #0b6ef3; color: #ffffff;
      font-size: 14px; font-weight: 600; cursor: pointer;
      box-shadow: 0 6px 16px -6px rgba(11, 110, 243, 0.6);
      transition: background 140ms ease, transform 100ms ease;
    }
    .btn-primary:hover { background: #095bd1; }
    .btn-primary:active { transform: scale(0.985); }
    .btn-secondary {
      margin-top: 8px; padding: 6px 16px;
      border: none; border-radius: 999px;
      background: transparent; color: #475569;
      font-size: 13px; font-weight: 500; cursor: pointer;
      transition: background 140ms ease, color 140ms ease;
    }
    .btn-secondary:hover { background: rgba(15, 23, 42, 0.05); color: #0f172a; }
  `

  const AUTH_ICON_SVG =
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0b6ef3" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>' +
    '<path d="m9 12 2 2 4-4"/>' +
    '</svg>'

  const NOTICE_ICON_SVG =
    '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>' +
    '<line x1="12" y1="9" x2="12" y2="13"/>' +
    '<line x1="12" y1="17" x2="12.01" y2="17"/>' +
    '</svg>'

  const card = document.createElement('div')
  card.className = 'card'
  card.dataset.visible = 'false'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'close'
  closeBtn.title = '关闭'
  closeBtn.textContent = '×'

  const badge = document.createElement('div')
  badge.className = 'badge'
  badge.innerHTML = AUTH_ICON_SVG

  const titleEl = document.createElement('div')
  titleEl.className = 'title'

  const descEl = document.createElement('div')
  descEl.className = 'desc'

  const primaryBtn = document.createElement('button')
  primaryBtn.type = 'button'
  primaryBtn.className = 'btn-primary'

  const secondaryBtn = document.createElement('button')
  secondaryBtn.type = 'button'
  secondaryBtn.className = 'btn-secondary'

  card.append(closeBtn, badge, titleEl, descEl, primaryBtn, secondaryBtn)
  shadow.append(style, card)
  ;(document.documentElement || document.body)?.appendChild(host)

  let mode = null
  let activeTargetTabId = null
  let activeNoticeAction = ''
  let destroyed = false
  let hideTimer = null
  let port = null

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    clearHideTimer()
    card.dataset.visible = 'false'
    setTimeout(() => {
      host.remove()
      try { window.__pilotAuthCardInstalled = false } catch { /* noop */ }
    }, 220)
  }

  function reveal() {
    requestAnimationFrame(() => {
      if (!destroyed) card.dataset.visible = 'true'
    })
  }

  function showAuth(targetTabId, hostname, title) {
    if (destroyed) return
    clearHideTimer()
    mode = 'auth'
    activeTargetTabId = targetTabId
    badge.dataset.tone = 'info'
    badge.innerHTML = AUTH_ICON_SVG
    titleEl.textContent = '允许 AI 控制此页面？'
    const displayHost = hostname || title || `标签页 ${targetTabId}`
    descEl.textContent = ''
    const strong = document.createElement('strong')
    strong.textContent = displayHost
    descEl.append(strong, document.createTextNode(' 标签页请求开启 AI 控制，授权后可随时在顶部状态栏一键暂停或断开。'))
    primaryBtn.textContent = '允许控制'
    secondaryBtn.textContent = '暂不允许'
    reveal()
  }

  function showNotice(msg) {
    if (destroyed) return
    clearHideTimer()
    mode = 'notice'
    activeNoticeAction = typeof msg.action === 'string' ? msg.action : ''
    badge.dataset.tone = msg.tone === 'warning' ? 'warning' : 'info'
    badge.innerHTML = msg.tone === 'warning' ? NOTICE_ICON_SVG : AUTH_ICON_SVG
    titleEl.textContent = msg.title || '连接状态提醒'
    descEl.textContent = msg.message || ''
    primaryBtn.textContent = msg.actionLabel || '立即重连'
    secondaryBtn.textContent = msg.dismissLabel || '知道了'
    reveal()
    const autoHideMs = Number(msg.autoHideMs)
    if (Number.isFinite(autoHideMs) && autoHideMs > 0) {
      hideTimer = setTimeout(() => destroy(), autoHideMs)
    }
  }

  function decideAuth(allowed) {
    if (destroyed) return
    const targetTabId = activeTargetTabId
    if (port && targetTabId != null) {
      try { port.postMessage({ type: 'authCard:decision', targetTabId, allowed }) } catch { /* noop */ }
    }
    destroy()
  }

  function triggerNoticeAction() {
    if (destroyed) return
    if (port && activeNoticeAction) {
      try { port.postMessage({ type: 'noticeCard:action', action: activeNoticeAction }) } catch { /* noop */ }
    }
    destroy()
  }

  function dismissNotice() {
    if (destroyed) return
    if (port) {
      try { port.postMessage({ type: 'noticeCard:dismissed' }) } catch { /* noop */ }
    }
    destroy()
  }

  primaryBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (mode === 'auth') decideAuth(true)
    else if (mode === 'notice') triggerNoticeAction()
  })
  secondaryBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (mode === 'auth') decideAuth(false)
    else if (mode === 'notice') dismissNotice()
  })
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (mode === 'auth') decideAuth(false)
    else if (mode === 'notice') dismissNotice()
    else destroy()
  })

  try {
    port = chrome.runtime.connect({ name: 'pilot-auth-card' })
  } catch {
    destroy()
    return
  }

  port.onMessage.addListener((msg) => {
    if (!msg || destroyed) return
    if (msg.type === 'authCard:show') {
      showAuth(msg.targetTabId, msg.hostname, msg.title)
    } else if (msg.type === 'authCard:dismiss') {
      if (mode === 'auth' && (msg.targetTabId == null || msg.targetTabId === activeTargetTabId)) {
        destroy()
      }
    } else if (msg.type === 'noticeCard:show') {
      showNotice(msg)
    } else if (msg.type === 'noticeCard:dismiss') {
      if (mode === 'notice') destroy()
    }
  })

  port.onDisconnect.addListener(() => {
    destroy()
  })
})()
