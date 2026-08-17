import type { WebPushConfig } from './types.ts'

/** Render the one-time, in-app subscription prompt injected into the DSH SPA. */
export function renderOnboardingScript(config: Pick<WebPushConfig, 'basePath' | 'appPath'>): string {
  const settings = JSON.stringify({
    basePath: trimTrailingSlash(config.basePath),
    appPath: normalizeAppPath(config.appPath),
  }).replaceAll('<', '\\u003c')

  return `<script id="dsh-webpush-onboarding">(() => {
  const settings = ${settings}
  const base = settings.basePath
  const supportsPush = () => 'serviceWorker' in navigator && 'PushManager' in window
  const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  if (window.top !== window || location.pathname === base || location.pathname.startsWith(base + '/')) return

  function addStyle() {
    if (document.getElementById('dsh-webpush-onboarding-style')) return
    const style = document.createElement('style')
    style.id = 'dsh-webpush-onboarding-style'
    style.textContent = '#dsh-webpush-onboarding{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.46);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif}#dsh-webpush-onboarding .dsh-webpush-card{max-width:360px;padding:24px;border:1px solid #3a3f4b;border-radius:12px;background:#17191f;color:#f2f4f8;box-shadow:0 20px 60px rgba(0,0,0,.4)}#dsh-webpush-onboarding h2{margin:0 0 10px;font-size:18px}#dsh-webpush-onboarding p{margin:0;color:#b6bdca;line-height:1.55;font-size:14px}#dsh-webpush-onboarding .dsh-webpush-actions{display:flex;justify-content:flex-end;gap:12px;margin-top:22px}#dsh-webpush-onboarding button{border:0;border-radius:7px;padding:9px 14px;font:inherit;cursor:pointer}#dsh-webpush-onboarding [data-later]{color:#b6bdca;background:transparent}#dsh-webpush-onboarding [data-enable]{background:#4f8cff;color:white}#dsh-webpush-onboarding [data-enable][disabled]{opacity:.6;cursor:wait}#dsh-webpush-onboarding .dsh-webpush-error{display:none;margin-top:12px;color:#ff8c8c;font-size:13px}'
    document.head.append(style)
  }

  function close() { document.getElementById('dsh-webpush-onboarding')?.remove() }

  function show(title, body, enable) {
    if (document.getElementById('dsh-webpush-onboarding')) return
    addStyle()
    const modal = document.createElement('div')
    modal.id = 'dsh-webpush-onboarding'
    modal.innerHTML = '<div class="dsh-webpush-card" role="dialog" aria-modal="true"><h2></h2><p></p><div class="dsh-webpush-error"></div><div class="dsh-webpush-actions"><button type="button" data-later>稍后</button>' + (enable ? '<button type="button" data-enable>开启通知</button>' : '') + '</div></div>'
    modal.querySelector('h2').textContent = title
    modal.querySelector('p').textContent = body
    modal.querySelector('[data-later]').addEventListener('click', close)
    if (enable) modal.querySelector('[data-enable]').addEventListener('click', enablePush)
    document.body.append(modal)
  }

  async function registerWorker() {
    const registration = await navigator.serviceWorker.register(base + '/sw.js', { scope: base + '/' })
    if (registration.active) return registration
    const worker = registration.installing || registration.waiting
    if (!worker) throw new Error('通知服务初始化失败，请重试')
    await new Promise((resolve, reject) => {
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') resolve()
        if (worker.state === 'redundant') reject(new Error('通知服务启动失败，请重试'))
      })
    })
    return registration
  }

  async function enablePush(event) {
    const button = event.currentTarget
    const error = document.querySelector('#dsh-webpush-onboarding .dsh-webpush-error')
    button.disabled = true
    button.textContent = '开启中…'
    try {
      const registration = await registerWorker()
      let subscription = await registration.pushManager.getSubscription()
      if (!subscription) {
        const response = await fetch(base + '/api/vapid-public-key')
        if (!response.ok) throw new Error('通知服务暂不可用，请稍后重试')
        const { publicKey } = await response.json()
        const padded = publicKey.replace(/-/g, '+').replace(/_/g, '/')
        const binary = atob(padded)
        const key = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index += 1) key[index] = binary.charCodeAt(index)
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      }
      const saved = await fetch(base + '/api/subscribe', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscription, label: isIOS() ? 'iPhone' : 'Device' }),
      })
      if (!saved.ok) throw new Error('设备注册失败，请重试')
      close()
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : '开启失败，请重试'
      error.style.display = 'block'
      button.disabled = false
      button.textContent = '开启通知'
    }
  }

  async function boot() {
    if (!supportsPush()) return
    if (isIOS() && !isStandalone()) {
      show('在主屏幕开启通知', '请先将 DSH 添加到主屏幕，再从主屏幕图标打开。iPhone 仅允许 Home Screen Web App 接收任务通知。', false)
      return
    }
    try {
      const registration = await registerWorker()
      if (await registration.pushManager.getSubscription()) return
    } catch { return }
    show('开启任务通知', '任务完成、失败或等待确认时，DSH 会提醒你。', true)
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true })
  else void boot()
})()</script>`
}

/** Add the prompt before the closing body tag without altering the SPA shell. */
export function injectOnboarding(html: string, config: Pick<WebPushConfig, 'basePath' | 'appPath'>): string {
  if (html.includes('id="dsh-webpush-onboarding"')) return html
  const script = renderOnboardingScript(config)
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : `${html}${script}`
}

function trimTrailingSlash(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function normalizeAppPath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`
}
