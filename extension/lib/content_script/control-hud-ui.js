/**
 * Agent Browser Pilot — On-demand Control HUD (injected only into controlled tabs).
 *
 * Provides:
 *   1. Persistent rounded viewport glow frame (emerald active / soft emerald standby / amber paused)
 *   2. Persistent top-fused seamless notch with concave ears, live action sheen, 900ms anti-flicker
 *      debounce, click-to-pause body, and inline 2-step revoke confirmation
 *   3. Top-right Muse-style takeover card ("将控制权交还给 AI？") shown when paused
 *   4. Smooth GPU-composited virtual cursor + click ripple animation
 */
(function initPilotControlHud() {
  if (window.top !== window) return
  const HOST_ID = 'pilot-control-hud-host'
  if (window.__pilotHudInstalled && document.getElementById(HOST_ID)) return
  window.__pilotHudInstalled = true

  const existing = document.getElementById(HOST_ID)
  if (existing) existing.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
  const shadow = host.attachShadow({ mode: 'open' })

  const style = document.createElement('style')
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .frame {
      position: fixed; inset: 0; pointer-events: none;
      border-radius: 10px;
      border: 3px solid rgba(16, 185, 129, 0.88);
      box-shadow: none;
      opacity: 0;
      transition: opacity 260ms ease, border-color 220ms ease, border-width 220ms ease, box-shadow 260ms ease;
    }
    .frame[data-mode="active"] {
      opacity: 1;
      border-width: 4px;
      border-color: rgba(16, 185, 129, 1);
      box-shadow:
        inset 0 0 0 1px rgba(110, 231, 183, 0.72),
        inset 0 0 36px 9px rgba(16, 185, 129, 0.58),
        inset 0 0 16px 1px rgba(52, 211, 153, 0.42);
      animation: pilot-aura 1.6s ease-in-out infinite;
    }
    .frame[data-mode="standby"] {
      opacity: 0.9;
      border: 3px solid rgba(16, 185, 129, 0.88);
      box-shadow: none;
      animation: none;
    }
    .frame[data-mode="paused"] {
      opacity: 1;
      border: 3px solid rgba(245, 158, 11, 0.94);
      box-shadow: none;
      animation: none;
    }
    .notch {
      position: fixed; top: 0; left: 50%;
      transform: translateX(-50%) translateY(-100%);
      height: 30px; padding: 0 10px 0 12px;
      display: inline-flex; align-items: center; gap: 8px;
      border-radius: 0 0 14px 14px;
      background: #0b0b0c;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
      color: #f8fafc; font-size: 12px; line-height: 1;
      white-space: nowrap; max-width: 90vw;
      pointer-events: auto; opacity: 0; cursor: pointer;
      transition: opacity 220ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .notch::before, .notch::after {
      content: ''; position: absolute; top: 0; width: 12px; height: 12px;
      pointer-events: none;
    }
    .notch::before {
      left: -12px;
      background: radial-gradient(circle at 0 100%, transparent 12px, #0b0b0c 12.5px);
    }
    .notch::after {
      right: -12px;
      background: radial-gradient(circle at 100% 100%, transparent 12px, #0b0b0c 12.5px);
    }
    .notch[data-visible="true"] {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    .dot {
      width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
      background: #10b981;
      box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.65);
    }
    .notch[data-mode="active"] .dot { animation: pilot-pulse 1.6s ease-out infinite; }
    .notch[data-mode="standby"] .dot { background: #10b981; opacity: 0.88; }
    .notch[data-mode="paused"] .dot { background: #f59e0b; box-shadow: 0 0 6px rgba(245, 158, 11, 0.7); }
    .label {
      overflow: hidden; text-overflow: ellipsis; max-width: 320px;
      color: #e2e8f0;
    }
    .notch[data-mode="active"] .label {
      background: linear-gradient(90deg, #e2e8f0 0%, #6ee7b7 45%, #e2e8f0 80%);
      background-size: 220% 100%;
      -webkit-background-clip: text; background-clip: text;
      color: transparent;
      animation: pilot-sheen 2.2s linear infinite;
    }
    .meta { font-size: 11px; color: #94a3b8; font-variant-numeric: tabular-nums; }
    .sep { width: 1px; height: 12px; background: rgba(255, 255, 255, 0.16); flex-shrink: 0; }
    .btn {
      height: 20px; padding: 0 7px; border-radius: 999px; border: none;
      font-size: 11px; font-weight: 500; cursor: pointer;
      transition: opacity 120ms ease, background 120ms ease;
    }
    .btn:hover { opacity: 0.9; }
    .btn-pause { background: rgba(255, 255, 255, 0.12); color: #e2e8f0; }
    .btn-resume { background: #10b981; color: #052e16; font-weight: 600; }
    .btn-close {
      width: 18px; height: 18px; padding: 0; border-radius: 50%; border: none;
      background: transparent; color: rgba(255, 255, 255, 0.6);
      font-size: 14px; line-height: 1; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .btn-close:hover { background: rgba(255, 255, 255, 0.14); color: #fff; }
    .btn-confirm-revoke { background: rgba(239, 68, 68, 0.85); color: #fff; font-weight: 600; }
    .btn-cancel-revoke { background: rgba(255, 255, 255, 0.14); color: #e2e8f0; }
    .confirm-group { display: none; align-items: center; gap: 6px; }
    .notch[data-confirm="true"] .normal-controls { display: none; }
    .notch[data-confirm="true"] .confirm-group { display: inline-flex; }
    .normal-controls { display: inline-flex; align-items: center; gap: 6px; }
    .confirm-text { font-size: 11px; color: #fca5a5; }
    .cursor {
      position: fixed; top: 0; left: 0; width: 22px; height: 22px;
      pointer-events: none; opacity: 0;
      transform: translate3d(-40px, -40px, 0);
      transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
      filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.38));
    }
    .cursor[data-shown="true"] { opacity: 1; }
    .cursor-arrow {
      transform-origin: 2px 2px;
      transition: transform 110ms cubic-bezier(0.33, 1, 0.68, 1);
    }
    .cursor[data-clicking="true"] .cursor-arrow { transform: scale(0.8); }
    .ripple {
      position: fixed; width: 28px; height: 28px; margin: -14px 0 0 -14px;
      border-radius: 50%; pointer-events: none;
      border: 2px solid rgba(16, 185, 129, 0.92);
      background: rgba(16, 185, 129, 0.22);
      animation: pilot-ripple 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    .takeover {
      position: fixed; top: 14px; right: 16px; width: 304px;
      padding: 20px 20px 16px; border-radius: 16px;
      background: #ffffff; color: #0f172a;
      border: 1px solid rgba(15, 23, 42, 0.08);
      box-shadow:
        0 20px 44px -16px rgba(15, 23, 42, 0.28),
        0 4px 14px -4px rgba(15, 23, 42, 0.10);
      display: flex; flex-direction: column; align-items: center; text-align: center;
      pointer-events: none; opacity: 0;
      transform: translateY(-10px) scale(0.97);
      transition: opacity 220ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .takeover[data-visible="true"] {
      pointer-events: auto; opacity: 1;
      transform: translateY(0) scale(1);
    }
    .takeover-badge {
      width: 48px; height: 48px; border-radius: 50%; margin-bottom: 12px;
      background: #fef3c7; color: #d97706;
      display: flex; align-items: center; justify-content: center;
      font-size: 20px; font-weight: 700;
    }
    .takeover-title {
      font-size: 16px; font-weight: 700; line-height: 1.35;
      color: #0f172a; margin-bottom: 6px;
    }
    .takeover-desc {
      font-size: 13px; line-height: 1.5; color: #64748b;
      margin-bottom: 16px; word-break: break-word;
    }
    .takeover-desc strong { color: #334155; font-weight: 600; }
    .takeover-resume {
      width: 100%; height: 40px; border: none; border-radius: 999px;
      background: #0b6ef3; color: #ffffff;
      font-size: 14px; font-weight: 600; cursor: pointer;
      box-shadow: 0 6px 16px -6px rgba(11, 110, 243, 0.6);
      transition: background 140ms ease, transform 100ms ease;
    }
    .takeover-resume:hover { background: #095bd1; }
    .takeover-resume:active { transform: scale(0.985); }
    .takeover-keep {
      margin-top: 8px; padding: 6px 16px;
      border: none; border-radius: 999px;
      background: transparent; color: #475569;
      font-size: 13px; font-weight: 500; cursor: pointer;
      transition: background 140ms ease, color 140ms ease;
    }
    .takeover-keep:hover { background: rgba(15, 23, 42, 0.05); color: #0f172a; }
    @keyframes pilot-aura {
      0%, 100% {
        box-shadow:
          inset 0 0 0 1px rgba(110, 231, 183, 0.62),
          inset 0 0 28px 5px rgba(16, 185, 129, 0.42),
          inset 0 0 14px 1px rgba(52, 211, 153, 0.30);
      }
      50% {
        box-shadow:
          inset 0 0 0 2px rgba(110, 231, 183, 0.88),
          inset 0 0 42px 12px rgba(16, 185, 129, 0.72),
          inset 0 0 18px 2px rgba(52, 211, 153, 0.50);
      }
    }
    @keyframes pilot-pulse {
      0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.65); }
      70% { box-shadow: 0 0 0 6px rgba(16, 185, 129, 0); }
      100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
    }
    @keyframes pilot-sheen {
      0% { background-position: 120% 0; }
      100% { background-position: -100% 0; }
    }
    @keyframes pilot-ripple {
      0% { transform: scale(0.35); opacity: 0.95; }
      100% { transform: scale(2.2); opacity: 0; }
    }
  `
  shadow.appendChild(style)

  const frame = document.createElement('div')
  frame.className = 'frame'
  frame.dataset.mode = 'standby'

  const notch = document.createElement('div')
  notch.className = 'notch'
  notch.dataset.mode = 'standby'
  notch.dataset.visible = 'true'
  notch.dataset.confirm = 'false'
  notch.title = '点击可暂停接管'

  const dot = document.createElement('span')
  dot.className = 'dot'

  const label = document.createElement('span')
  label.className = 'label'
  label.textContent = 'AI 控制中'

  const meta = document.createElement('span')
  meta.className = 'meta'

  const normalControls = document.createElement('span')
  normalControls.className = 'normal-controls'

  const sep = document.createElement('span')
  sep.className = 'sep'

  const pauseBtn = document.createElement('button')
  pauseBtn.type = 'button'
  pauseBtn.className = 'btn btn-pause'
  pauseBtn.textContent = '暂停'

  const resumeBtn = document.createElement('button')
  resumeBtn.type = 'button'
  resumeBtn.className = 'btn btn-resume'
  resumeBtn.textContent = '交还控制权'
  resumeBtn.style.display = 'none'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'btn-close'
  closeBtn.title = '取消授权'
  closeBtn.textContent = '×'

  normalControls.append(sep, pauseBtn, resumeBtn, closeBtn)

  const confirmGroup = document.createElement('span')
  confirmGroup.className = 'confirm-group'

  const confirmText = document.createElement('span')
  confirmText.className = 'confirm-text'
  confirmText.textContent = '断开授权？'

  const confirmRevokeBtn = document.createElement('button')
  confirmRevokeBtn.type = 'button'
  confirmRevokeBtn.className = 'btn btn-confirm-revoke'
  confirmRevokeBtn.textContent = '确认'

  const cancelRevokeBtn = document.createElement('button')
  cancelRevokeBtn.type = 'button'
  cancelRevokeBtn.className = 'btn btn-cancel-revoke'
  cancelRevokeBtn.textContent = '取消'

  confirmGroup.append(confirmText, confirmRevokeBtn, cancelRevokeBtn)
  notch.append(dot, label, meta, normalControls, confirmGroup)

  const takeover = document.createElement('div')
  takeover.className = 'takeover'
  takeover.dataset.visible = 'false'

  const takeoverBadge = document.createElement('div')
  takeoverBadge.className = 'takeover-badge'
  takeoverBadge.textContent = '⏸'

  const takeoverTitle = document.createElement('div')
  takeoverTitle.className = 'takeover-title'
  takeoverTitle.textContent = '将控制权交还给 AI？'

  const takeoverDesc = document.createElement('div')
  takeoverDesc.className = 'takeover-desc'

  const takeoverResumeBtn = document.createElement('button')
  takeoverResumeBtn.type = 'button'
  takeoverResumeBtn.className = 'takeover-resume'
  takeoverResumeBtn.textContent = '交还控制权'

  const takeoverKeepBtn = document.createElement('button')
  takeoverKeepBtn.type = 'button'
  takeoverKeepBtn.className = 'takeover-keep'
  takeoverKeepBtn.textContent = '继续掌控'

  takeover.append(takeoverBadge, takeoverTitle, takeoverDesc, takeoverResumeBtn, takeoverKeepBtn)

  const cursor = document.createElement('div')
  cursor.className = 'cursor'
  cursor.dataset.shown = 'false'
  cursor.innerHTML =
    '<svg class="cursor-arrow" width="22" height="22" viewBox="0 0 24 24" fill="none">' +
    '<path d="M4 3L19.5 11.2L12.6 13.4L9.8 20.5L4 3Z" fill="#10b981" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>' +
    '</svg>'

  shadow.append(frame, notch, takeover, cursor)
  const mount = () => (document.documentElement || document.body)?.appendChild(host)
  mount()

  const ACTIVE_HOLD_MS = 900
  const STANDBY_LABEL_RESET_MS = 4000
  const CURSOR_HIDE_MS = 3000

  let holdTimer = null
  let resetLabelTimer = null
  let cursorTimer = null
  let clickTimer = null
  let destroyed = false
  let currentMode = 'standby'

  function getPageHost() {
    return location.hostname || document.title || '当前'
  }

  function updateTakeoverDesc() {
    takeoverDesc.textContent = ''
    const strong = document.createElement('strong')
    strong.textContent = getPageHost()
    takeoverDesc.append(strong, document.createTextNode(' 标签页中的 AI 已暂停，因为现在是你在控制。'))
  }

  function showTakeoverCard() {
    updateTakeoverDesc()
    takeover.dataset.visible = 'true'
  }

  function hideTakeoverCard() {
    takeover.dataset.visible = 'false'
  }

  function clearVisualTimers() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
    if (resetLabelTimer) { clearTimeout(resetLabelTimer); resetLabelTimer = null }
  }

  function clearAllTimers() {
    clearVisualTimers()
    if (cursorTimer) { clearTimeout(cursorTimer); cursorTimer = null }
    if (clickTimer) { clearTimeout(clickTimer); clickTimer = null }
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    clearAllTimers()
    host.remove()
    try { window.__pilotHudInstalled = false } catch { /* noop */ }
  }

  function setButtonsForMode(mode) {
    const isPaused = mode === 'paused'
    pauseBtn.style.display = isPaused ? 'none' : ''
    resumeBtn.style.display = isPaused ? '' : 'none'
    notch.title = isPaused ? '点击可展开交还控制权卡片' : '点击可暂停接管'
  }

  function applyState(mode, actionText, metaText, opts = {}) {
    const normalized = mode === 'idle' ? 'standby' : (mode || 'standby')
    if (actionText) label.textContent = actionText
    if (metaText !== undefined) meta.textContent = metaText || ''
    notch.dataset.visible = 'true'

    if (normalized === 'paused') {
      clearVisualTimers()
      currentMode = 'paused'
      frame.dataset.mode = 'paused'
      notch.dataset.mode = 'paused'
      setButtonsForMode('paused')
      if (opts.showTakeoverCard !== false) showTakeoverCard()
      return
    }

    if (normalized === 'active') {
      clearVisualTimers()
      hideTakeoverCard()
      currentMode = 'active'
      frame.dataset.mode = 'active'
      notch.dataset.mode = 'active'
      setButtonsForMode('active')
      return
    }

    // standby（受控待命）：900ms 防抖后降为柔和绿框 + 顶部常驻，绝不隐藏
    hideTakeoverCard()
    if (holdTimer) clearTimeout(holdTimer)
    const enterStandby = () => {
      holdTimer = null
      if (currentMode === 'paused' || notch.dataset.confirm === 'true') return
      currentMode = 'standby'
      frame.dataset.mode = 'standby'
      notch.dataset.mode = 'standby'
      notch.dataset.visible = 'true'
      setButtonsForMode('standby')
      if (resetLabelTimer) clearTimeout(resetLabelTimer)
      resetLabelTimer = setTimeout(() => {
        if (currentMode === 'standby' && notch.dataset.confirm !== 'true') {
          label.textContent = 'AI 控制中'
        }
      }, STANDBY_LABEL_RESET_MS)
    }
    if (currentMode === 'active') {
      holdTimer = setTimeout(enterStandby, ACTIVE_HOLD_MS)
    } else {
      enterStandby()
    }
  }

  function moveCursor(x, y, click, actionText) {
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 720
    const cx = Math.max(0, Math.min(vw - 2, Number(x) || 0))
    const cy = Math.max(0, Math.min(vh - 2, Number(y) || 0))

    cursor.style.transform = `translate3d(${cx}px, ${cy}px, 0)`
    cursor.dataset.shown = 'true'

    if (actionText) applyState('active', actionText, '')

    if (click) {
      cursor.dataset.clicking = 'true'
      if (clickTimer) clearTimeout(clickTimer)
      clickTimer = setTimeout(() => { cursor.dataset.clicking = 'false' }, 150)

      const ripple = document.createElement('div')
      ripple.className = 'ripple'
      ripple.style.left = `${cx}px`
      ripple.style.top = `${cy}px`
      shadow.appendChild(ripple)
      ripple.addEventListener('animationend', () => ripple.remove(), { once: true })
    }

    if (cursorTimer) clearTimeout(cursorTimer)
    cursorTimer = setTimeout(() => { cursor.dataset.shown = 'false' }, CURSOR_HIDE_MS)
  }

  let port = null
  try {
    port = chrome.runtime.connect({ name: 'pilot-hud' })
  } catch {
    destroy()
    return
  }

  function send(msg) {
    if (!port || destroyed) return
    try { port.postMessage(msg) } catch { destroy() }
  }

  function triggerPause() {
    notch.dataset.confirm = 'false'
    applyState('paused', '已暂停 · 你正在接管', '', { showTakeoverCard: true })
    send({ type: 'hudPause' })
  }

  function triggerResume() {
    notch.dataset.confirm = 'false'
    hideTakeoverCard()
    applyState('active', '已恢复控制', '')
    send({ type: 'hudResume' })
  }

  notch.addEventListener('click', (e) => {
    if (e.target.closest('button')) return
    if (notch.dataset.confirm === 'true') return
    if (currentMode === 'paused') {
      showTakeoverCard()
    } else {
      triggerPause()
    }
  })

  pauseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    triggerPause()
  })

  resumeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    triggerResume()
  })

  takeoverResumeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    triggerResume()
  })

  takeoverKeepBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    hideTakeoverCard()
  })

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    clearVisualTimers()
    notch.dataset.visible = 'true'
    notch.dataset.confirm = 'true'
  })

  cancelRevokeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    notch.dataset.confirm = 'false'
    applyState(currentMode, '', meta.textContent, { showTakeoverCard: false })
  })

  confirmRevokeBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    send({ type: 'hudRevoke' })
    destroy()
  })

  port.onMessage.addListener((msg) => {
    if (!msg || destroyed) return
    if (msg.type === 'hud:state') {
      applyState(msg.mode, msg.action, msg.meta, { showTakeoverCard: msg.showTakeoverCard })
    } else if (msg.type === 'hud:cursor') {
      moveCursor(msg.x, msg.y, msg.click === true, msg.action)
    } else if (msg.type === 'hud:destroy') {
      destroy()
    }
  })

  port.onDisconnect.addListener(() => {
    destroy()
  })
})()
