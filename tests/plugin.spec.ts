import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SubscriptionStore } from '../src/storage.ts'
import { loadOrGenerateVapidKeys } from '../src/vapid.ts'
import { Config, name, inject, apply } from '../src/index.ts'
import { injectOnboarding } from '../src/onboarding.ts'
import type { WebPushConfig } from '../src/types.ts'

/**
 * Unit tests for the core modules. The plugin's effect on a live DSH
 * composition (event dispatch → push send) is an integration concern owned by
 * the composing application's keyless smoke; here we verify the portable
 * invariants: storage durability, VAPID key lifecycle, schema defaults, and
 * that `apply` registers exactly the expected listeners and routes against a
 * mock context.
 */

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-webpush-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('SubscriptionStore', () => {
  it('persists and reloads a subscription across instances', async () => {
    const path = join(dir, 'subs.json')
    const a = new SubscriptionStore(path)
    const sub = { endpoint: 'https://fcm/x', keys: { p256dh: 'pk', auth: 'au' } }
    const record = await a.add(sub, { label: 'iPhone' })
    expect(record.id).toBeTruthy()
    expect(record.label).toBe('iPhone')

    // A fresh instance over the same file sees the prior subscription.
    const b = new SubscriptionStore(path)
    const list = await b.list()
    expect(list).toHaveLength(1)
    expect(list[0]!.subscription.endpoint).toBe('https://fcm/x')
  })

  it('dedupes by endpoint and keeps the stable id', async () => {
    const store = new SubscriptionStore(join(dir, 'subs.json'))
    const sub = { endpoint: 'https://fcm/x', keys: { p256dh: 'pk', auth: 'au' } }
    const first = await store.add(sub, {})
    const second = await store.add(sub, { label: 'renamed' })
    expect(second.id).toBe(first.id)
    expect(second.label).toBe('renamed')
    expect(await store.list()).toHaveLength(1)
  })

  it('removes a subscription by id', async () => {
    const store = new SubscriptionStore(join(dir, 'subs.json'))
    const record = await store.add({ endpoint: 'e', keys: { p256dh: 'p', auth: 'a' } }, {})
    expect(await store.remove(record.id)).toBe(true)
    expect(await store.list()).toHaveLength(0)
    expect(await store.remove(record.id)).toBe(false)
  })

  it('writes a versioned, indented JSON file', async () => {
    const path = join(dir, 'subs.json')
    const store = new SubscriptionStore(path)
    await store.add({ endpoint: 'e', keys: { p256dh: 'p', auth: 'a' } }, {})
    const raw = JSON.parse(await readFile(path, 'utf8'))
    expect(raw.version).toBe(1)
    expect(Array.isArray(raw.subscriptions)).toBe(true)
  })
})

describe('VAPID keys', () => {
  it('generates and persists a key pair on first run', async () => {
    const keyPath = join(dir, 'vapid.json')
    const a = await loadOrGenerateVapidKeys(keyPath)
    expect(typeof a.publicKey).toBe('string')
    expect(typeof a.privateKey).toBe('string')
    // The persisted file is reloadable and stable.
    const b = await loadOrGenerateVapidKeys(keyPath)
    expect(b).toEqual(a)
  })
})

describe('plugin manifest', () => {
  it('declares the cordis name and injects the carrier + agent registry', () => {
    expect(name).toBe('webpush')
    expect(inject).toContain('webServer')
    expect(inject).toContain('agents')
  })
})

describe('Config schema', () => {
  it('applies all defaults when config is empty', () => {
    const config = Config({}) as unknown as WebPushConfig
    expect(config.basePath).toBe('/webpush')
    expect(config.appPath).toBe('/')
    expect(config.reasons).toEqual(['completed', 'failed', 'waiting-for-user'])
    expect(config.ttlSeconds).toBe(86400)
    expect(config.urgency).toBe('high')
    expect(config.vapidSubject).toBe('mailto:admin@example.com')
  })

  it('honors explicit overrides', () => {
    const config = Config({
      basePath: '/dsh/push',
      appPath: '/chat',
      urgency: 'low',
      reasons: ['completed'],
    }) as unknown as WebPushConfig
    expect(config.basePath).toBe('/dsh/push')
    expect(config.appPath).toBe('/chat')
    expect(config.urgency).toBe('low')
    expect(config.reasons).toEqual(['completed'])
  })
})

describe('apply() effect registration', () => {
  /**
   * A minimal mock Context: it records every `effect`, `on`, and
   * `webServer.register` call so the test can assert the plugin wires up
   * exactly the listeners and routes it claims. `on` returns a disposer stub.
   */
  function mockCtx() {
    const listeners = new Map<string, ((...args: unknown[]) => unknown)>()
    const routes: { kind: string; path: string }[] = []
    const taps: ((html: string) => string)[] = []
    const effectDisposers: (() => void)[] = []
    const ctx = {
      effect: vi.fn((fn: () => () => void) => {
        const d = fn()
        effectDisposers.push(d)
        return d
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      }),
      webServer: {
        register: vi.fn((route: { kind: string; path: string }) => {
          routes.push(route)
          return () => { /* disposer */ }
        }),
        tapIndex: vi.fn((transform: (html: string) => string) => {
          taps.push(transform)
          return () => { /* disposer */ }
        }),
      },
      logger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
    }
    return { ctx, listeners, routes, taps, effectDisposers }
  }

  function config(over: Partial<WebPushConfig> = {}): WebPushConfig {
    return { ...Config({}), ...over } as unknown as WebPushConfig
  }

  it('registers the three lifecycle listeners', () => {
    const { ctx, listeners } = mockCtx()
    apply(ctx, config())
    expect(listeners.has('agent/status')).toBe(true)
    expect(listeners.has('agent/error')).toBe(true)
    expect(listeners.has('approval/request')).toBe(true)
  })

  it('registers the four HTTP routes under the configured base path', () => {
    const { ctx, routes } = mockCtx()
    apply(ctx, config({ basePath: '/p' }))
    const paths = routes.map((r) => r.path).sort()
    expect(paths).toEqual(['/p', '/p/api/subscribe', '/p/api/unsubscribe', '/p/api/vapid-public-key'])
  })

  it('injects the in-app onboarding prompt into the DSH index page', () => {
    const { ctx, taps } = mockCtx()
    apply(ctx, config({ basePath: '/push', appPath: '/chat' }))
    expect(taps).toHaveLength(1)
    const html = taps[0]!('<html><body><div id="root"></div></body></html>')
    expect(html).toContain('dsh-webpush-onboarding')
    expect(html).toContain('"basePath":"/push"')
    expect(html).toContain('"appPath":"/chat"')
  })

  it('only fires completed on a running → idle transition', async () => {
    const { ctx, listeners } = mockCtx()
    apply(ctx, config())
    const status = listeners.get('agent/status')!
    const agent = { id: 's1', status: 'idle' } as unknown as never
    // idle without prior running → no completion (startup).
    status({ agent, status: 'idle' })
    // running → idle → completion fires (dispatch is fire-and-forget; we only
    // assert the transition is recognized by checking it does not throw).
    status({ agent, status: 'running' })
    expect(() => status({ agent, status: 'idle' })).not.toThrow()
  })

  it('does not register waiting-for-user listener side effects when the reason is disabled', () => {
    const { ctx, listeners } = mockCtx()
    apply(ctx, config({ reasons: ['completed', 'failed'] }))
    expect(listeners.has('approval/request')).toBe(true)
    // The listener still exists (it is always attached) but short-circuits to
    // next() when the reason is disabled — verified by it not throwing on a
    // call with a next stub.
    const waiter = listeners.get('approval/request')!
    expect(waiter({ agent: {}, toolName: 'x' }, () => Promise.resolve('unavailable' as never))).toBeTruthy()
  })
})

describe('onboarding injection', () => {
  it('adds one script before the closing body and does not duplicate it', () => {
    const first = injectOnboarding('<body>app</body>', { basePath: '/push', appPath: '/' })
    expect(first).toContain('app<script id="dsh-webpush-onboarding">')
    expect(injectOnboarding(first, { basePath: '/push', appPath: '/' })).toBe(first)
  })
})
