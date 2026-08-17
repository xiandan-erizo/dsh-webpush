/**
 * Standard Web Push (VAPID) bridge for DeepSeek Harness. One server, one
 * Service Worker, one subscription shape — iOS, Android, macOS, and Windows
 * all subscribe through the same `pushManager.subscribe()` flow because Web
 * Push is a cross-browser standard. The server never branches on platform.
 *
 * The plugin is a pure side-effect listener: it observes DSH agent lifecycle
 * events and fans them out to every persisted PushSubscription. It holds no
 * model-visible state and adds no tools; the only surface it owns is the
 * registration HTTP route and the static PWA assets.
 *
 * @module @deepseek-ai/dsh-webpush
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, extname } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
// Side-effect type imports pull the `declare module '@deepseek-ai/cordis'`
// blocks that merge `webServer`, `agents`, and the `approval/request` event
// onto `Context`/`Events`. These empty type imports are what keeps those
// members resolvable at compile; at runtime the approval listener simply never
// fires if no approval service is composed (optional peer).
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-approval'
import { SubscriptionStore } from './storage.ts'
import { loadOrGenerateVapidKeys, type VapidKeyPair } from './vapid.ts'
import { sendNotification, setVapidDetails } from './webpush-send.ts'
import { injectOnboarding } from './onboarding.ts'
import type { NotificationReason, WebPushConfig, WebPushPayload, WebPushSubscription } from './types.ts'

export type { Branded, NotificationReason, StoredSubscription, SubscriptionId, WebPushConfig, WebPushPayload, WebPushSubscription } from './types.ts'

export { SubscriptionStore } from './storage.ts'
export { loadOrGenerateVapidKeys } from './vapid.ts'

const DEFAULT_REASONS: readonly NotificationReason[] = ['completed', 'failed', 'waiting-for-user']

/** Cordis function-plugin name. */
export const name = 'webpush'

/** The plugin waits on the HTTP carrier (which owns the route table) and the agent registry (which emits lifecycle events). */
export const inject = ['webServer', 'agents']

/**
 * Schemastery validation for {@link WebPushConfig}. Every deployment-varying
 * choice is a validated field; no hardcoded tunables inside `apply`. The
 * Cordis loader runs this at mount and hands the validated value to `apply`.
 */
export const Config: z<WebPushConfig> = z.object({
  vapidSubject: z.string().default('mailto:admin@example.com'),
  vapidKeyPath: z.string().default('.data/vapid.json'),
  subscriptionPath: z.string().default('.data/webpush-subscriptions.json'),
  basePath: z.string().default('/webpush'),
  appPath: z.string().default('/'),
  reasons: z.array(z.union(['completed', 'failed', 'waiting-for-user'] as const)).default([...DEFAULT_REASONS]),
  ttlSeconds: z.natural().default(86400),
  urgency: z.union(['very-low', 'low', 'normal', 'high'] as const).default('high'),
})

/**
 * Install the Web Push bridge: load VAPID keys, register the subscription
 * HTTP routes on the webserver, and attach agent-lifecycle listeners that
 * dispatch pushes. Every registration goes through `ctx.effect()` so reload
 * and teardown unwind predictably.
 */
export function apply(ctx: Context, config: WebPushConfig): void {
  const store = new SubscriptionStore(config.subscriptionPath)
  const reasons = new Set(config.reasons)

  // Load (or generate) the VAPID key pair exactly once; the promise is shared
  // by the send path and the public-key route so there is one source of truth.
  // `setVapidDetails` configures web-push's global signer alongside the load.
  let vapidPromise: Promise<VapidKeyPair> | undefined
  const ensureVapid = (): Promise<VapidKeyPair> => {
    if (vapidPromise === undefined) {
      vapidPromise = (async () => {
        const keys = await loadOrGenerateVapidKeys(config.vapidKeyPath)
        setVapidDetails(config.vapidSubject, keys.publicKey, keys.privateKey)
        return keys
      })()
    }
    return vapidPromise
  }

  const push = new PushDispatcher(ctx, store, config, ensureVapid)

  // Track which agents have entered `running` so a transition back to `idle`
  // is recognized as a finished round. An agent that publishes `idle` without
  // ever running (first-turn startup) is not completion. WeakSet so disposed
  // agents are reclaimed without explicit cleanup.
  const running = new WeakSet<Agent>()

  ctx.effect(() => {
    const stopRoutes = registerRoutes(ctx, config, store, ensureVapid)
    const stopOnboarding = ctx.webServer.tapIndex((html) => injectOnboarding(html, config))
    const stopCompleted = ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'running') {
        running.add(agent)
        return
      }
      // status === 'idle': only fire if this agent had actually run.
      if (!reasons.has('completed') || !running.has(agent)) return
      running.delete(agent)
      void push.dispatch({
        reason: 'completed',
        payload: {
          title: 'DSH 任务完成',
          body: '会话已执行完毕',
          url: routeFor(config),
          reason: 'completed',
          tag: `completed:${agent.id}`,
        },
      })
    })
    const stopFailed = ctx.on('agent/error', ({ agent, error }) => {
      if (!reasons.has('failed')) return
      void push.dispatch({
        reason: 'failed',
        payload: {
          title: 'DSH 任务失败',
          body: messageOf(error),
          url: routeFor(config),
          reason: 'failed',
          tag: `failed:${agent.id}`,
        },
      })
    })
    // approval/request is a waterfall: webpush is a bystander, never a
    // decision-maker. It MUST call next() to hand the outcome back; only the
    // side-effect (a push) fires beforehand. Returning without next() would
    // veto the approval chain and break the session.
    const stopWaiting = ctx.on('approval/request', async (req, next) => {
      if (!reasons.has('waiting-for-user')) return next()
      void push.dispatch({
        reason: 'waiting-for-user',
        payload: {
          title: 'DSH 等待确认',
          body: req.reason ?? `需要授权:${req.toolName}`,
          url: routeFor(config),
          reason: 'waiting-for-user',
          tag: `approval:${req.agent.id}`,
        },
      })
      return next()
    })
    return () => {
      stopRoutes()
      stopOnboarding()
      stopCompleted()
      stopFailed()
      stopWaiting()
    }
  }, 'webpush.lifecycle()')
}

/**
 * Return to the DSH app rather than the isolated subscription page. Session
 * restoration remains owned by DSH's own client state and persistence.
 */
function routeFor(config: WebPushConfig): string {
  return config.appPath.startsWith('/') ? config.appPath : `/${config.appPath}`
}

/** Reduce an unknown error to a single-line human sentence. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Fan-out + send, with per-subscription failure containment. A 404/410 from a
 * push service means the subscription is gone forever; the dispatcher prunes
 * it so a stale device does not poison every future send. All other failures
 * are logged and swallowed — push is a side-effect, never a session error.
 */
class PushDispatcher {
  private sending = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    private readonly store: SubscriptionStore,
    private readonly config: WebPushConfig,
    private readonly ensureVapid: () => Promise<VapidKeyPair>,
  ) {}

  /** Serialize dispatches through one promise chain to avoid interleaved sends. */
  dispatch(job: { reason: NotificationReason; payload: WebPushPayload }): Promise<void> {
    this.sending = this.sending.then(() => this.run(job)).catch((error: unknown) => {
      this.ctx.logger('webpush').warn(`dispatch chain rejected: ${messageOf(error)}`)
    })
    return this.sending
  }

  private async run(job: { reason: NotificationReason; payload: WebPushPayload }): Promise<void> {
    await this.ensureVapid()
    const subs = await this.store.list()
    if (subs.length === 0) return
    const body = JSON.stringify(job.payload)
    const options = { TTL: this.config.ttlSeconds, urgency: this.config.urgency }
    const results = await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await sendNotification(sub.subscription, body, options)
        } catch (error: unknown) {
          if (isGone(error)) {
            await this.store.remove(sub.id)
            this.ctx.logger('webpush').info(`pruned expired subscription ${sub.id} (${sub.subscription.endpoint})`)
            return
          }
          throw error
        }
      }),
    )
    for (const r of results) {
      if (r.status === 'rejected') {
        this.ctx.logger('webpush').warn(`send failed for one subscription: ${messageOf(r.reason)}`)
      }
    }
  }
}

/** A push service returns 404/410 when the subscription was revoked or expired. */
function isGone(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { statusCode?: number }).statusCode
  return code === 404 || code === 410
}

/**
 * Register the HTTP routes the PWA and registration API mount on. One prefix
 * route owns the static assets (index.html, sw.js, manifest.json, icon) and
 * three exact routes own the JSON API. Each returns a disposer; the plugin's
 * `ctx.effect` disposer closes them all.
 */
function registerRoutes(
  ctx: Context,
  config: WebPushConfig,
  store: SubscriptionStore,
  ensureVapid: () => Promise<VapidKeyPair>,
): () => void {
  const base = config.basePath
  const assets = new AssetServer(base)

  const staticRoute: WebRoute = {
    kind: 'prefix',
    path: base,
    handler: (req, res) => assets.serve(req, res),
  }
  const publicKeyRoute: WebRoute = { kind: 'exact', path: `${base}/api/vapid-public-key`, handler: vapidPublicKeyHandler(ensureVapid) }
  const subscribeRoute: WebRoute = { kind: 'exact', path: `${base}/api/subscribe`, handler: subscribeHandler(store) }
  const unsubscribeRoute: WebRoute = { kind: 'exact', path: `${base}/api/unsubscribe`, handler: unsubscribeHandler(store) }

  const disposer = ctx.webServer.register(staticRoute)
  const disposeKey = ctx.webServer.register(publicKeyRoute)
  const disposeSub = ctx.webServer.register(subscribeRoute)
  const disposeUnsub = ctx.webServer.register(unsubscribeRoute)
  return () => {
    disposer()
    disposeKey()
    disposeSub()
    disposeUnsub()
  }
}

/**
 * Resolve the bundled `public/` directory at runtime. From source it sits
 * beside `src/`; from the published bundle it ships as a sibling of `lib/`
 * (declared in `package.json#files`). One resolution point, no guessing.
 */
function resolvePublicDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // `src/index.ts` → public is `../public`; `lib/index.js` → `../public`.
  return join(here, '..', 'public')
}

/** Serve the bundled PWA assets from `public/` under the configured base path. */
class AssetServer {
  private readonly root: string
  constructor(private readonly basePath: string) {
    this.root = resolvePublicDir()
  }

  async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The webserver dispatches a prefix route with `req.url` set to the full
    // path beginning at the prefix; strip it to map to a file under `public/`.
    const url = new URL(req.url ?? '/', 'http://localhost')
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    // Drop the prefix segment so `/webpush/sw.js` → `sw.js`.
    const under = rel.startsWith(this.basePath.replace(/^\/+/, ''))
      ? rel.slice(this.basePath.replace(/^\/+/, '').length).replace(/^\/+/, '')
      : rel
    const path = under === '' ? 'index.html' : under
    try {
      const buf = await readFile(join(this.root, path))
      res.setHeader('content-type', mimeOf(path))
      res.end(buf)
    } catch (error: unknown) {
      if (isNotFound(error)) {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      res.statusCode = 500
      res.end('Internal error')
    }
  }
}

/** GET the VAPID public key the browser subscribes with. */
function vapidPublicKeyHandler(ensureVapid: () => Promise<VapidKeyPair>): WebRoute['handler'] {
  return async (_req, res) => {
    try {
      const keys = await ensureVapid()
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ publicKey: keys.publicKey }))
    } catch (error: unknown) {
      res.statusCode = 503
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: 'vapid-key-unavailable', detail: messageOf(error) }))
    }
  }
}

/** POST a PushSubscription; persists it and returns the stored record id. */
function subscribeHandler(store: SubscriptionStore): WebRoute['handler'] {
  return async (req, res) => {
    const body = await readJsonBody(req)
    if (!isSubscriptionLike(body.subscription)) {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: 'invalid-subscription' }))
      return
    }
    const meta: { label?: string; userAgent?: string } = {}
    if (typeof body.label === 'string') meta.label = body.label
    const ua = req.headers['user-agent']
    if (typeof ua === 'string') meta.userAgent = ua
    const record = await store.add(body.subscription as WebPushSubscription, meta)
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ id: record.id, createdAt: record.createdAt }))
  }
}

/** DELETE/POST a subscription id; removes it. */
function unsubscribeHandler(store: SubscriptionStore): WebRoute['handler'] {
  return async (req, res) => {
    const body = await readJsonBody(req)
    if (typeof body.id !== 'string') {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: 'missing-id' }))
      return
    }
    const removed = await store.remove(body.id)
    res.statusCode = removed ? 204 : 404
    res.end()
  }
}

/** Read and parse a JSON request body, with a size cap to bound memory. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req, 1 << 20) // 1 MiB cap.
  if (text === '') return {}
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error('invalid JSON body')
  }
}

/** Concatenate the request stream up to `maxBytes`; throws over the cap. */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Structural check for a browser PushSubscription's wire shape. */
function isSubscriptionLike(value: unknown): value is { endpoint: string; keys: { p256dh: string; auth: string } } {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { endpoint?: unknown; keys?: unknown }
  if (typeof v.endpoint !== 'string') return false
  if (typeof v.keys !== 'object' || v.keys === null) return false
  const k = v.keys as { p256dh?: unknown; auth?: unknown }
  return typeof k.p256dh === 'string' && typeof k.auth === 'string'
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/** Minimal content-type map for the bundled PWA assets. */
function mimeOf(path: string): string {
  switch (extname(path)) {
    case '.html': return 'text/html; charset=utf-8'
    case '.js': return 'text/javascript; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.png': return 'image/png'
    case '.svg': return 'image/svg+xml'
    case '.webmanifest': return 'application/manifest+json; charset=utf-8'
    default: return 'application/octet-stream'
  }
}
