/**
 * JSON-file persistence for push subscriptions. V1 storage provider; the seam
 * (`load` / `save` / `add` / `remove`) stays narrow so a SQLite or Redis
 * provider can replace it without touching the plugin.
 * @module @deepseek-ai/dsh-webpush
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { StoredSubscription, SubscriptionId, WebPushSubscription } from './types.ts'
import { Brand } from './brand.ts'

/** Brand a raw UUID string into a {@link SubscriptionId}. */
const asId = (raw: string): SubscriptionId => Brand<SubscriptionId>(raw)

/** The on-disk shape: a versioned array for forward-compatible migrations. */
interface SubscriptionFile {
  version: 1
  subscriptions: StoredSubscription[]
}

/** A file-backed subscription store. One instance owns one path. */
export class SubscriptionStore {
  private readonly cache = new Map<string, StoredSubscription>()
  private loaded = false
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly path: string) {}

  /** Load the file once; subsequent reads serve from the in-memory cache. */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.path, 'utf8')
      const parsed = JSON.parse(raw) as SubscriptionFile
      if (parsed?.version !== 1 || !Array.isArray(parsed.subscriptions)) {
        throw new Error(`webpush: corrupted subscription file at ${this.path} (expected version 1)`)
      }
      for (const sub of parsed.subscriptions) this.cache.set(sub.id, sub)
    } catch (error: unknown) {
      // ENOENT is the first-run path; any other corruption already threw above.
      if (!isNotFound(error)) throw error
    }
  }

  /** Return every persisted subscription. */
  async list(): Promise<StoredSubscription[]> {
    await this.ensureLoaded()
    return [...this.cache.values()]
  }

  /** Persist a fresh browser subscription, deduping by endpoint. */
  async add(subscription: WebPushSubscription, meta: { label?: string; userAgent?: string }): Promise<StoredSubscription> {
    await this.ensureLoaded()
    const existing = this.find(subscription.endpoint)
    if (existing !== undefined) {
      // Update keys in case the browser rotated them; keep the stable id.
      existing.subscription = subscription
      if (meta.label !== undefined) existing.label = meta.label
      if (meta.userAgent !== undefined) existing.userAgent = meta.userAgent
      await this.persist()
      return existing
    }
    const record: StoredSubscription = {
      id: asId(randomUUID()),
      subscription,
      ...(meta.label !== undefined ? { label: meta.label } : {}),
      ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
      createdAt: new Date().toISOString(),
    }
    this.cache.set(record.id, record)
    await this.persist()
    return record
  }

  /** Remove a subscription by id; returns whether one was removed. */
  async remove(id: string): Promise<boolean> {
    await this.ensureLoaded()
    const removed = this.cache.delete(id)
    if (removed) await this.persist()
    return removed
  }

  /** Find a subscription by its push service endpoint. */
  private find(endpoint: string): StoredSubscription | undefined {
    for (const sub of this.cache.values()) {
      if (sub.subscription.endpoint === endpoint) return sub
    }
    return undefined
  }

  /**
   * Serialize to disk. Writes are serialized through a promise chain so two
   * concurrent `add` calls never interleave half-written JSON.
   */
  private persist(): Promise<void> {
    const file: SubscriptionFile = {
      version: 1,
      subscriptions: [...this.cache.values()],
    }
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true })
      await writeFile(this.path, JSON.stringify(file, undefined, 2) + '\n', 'utf8')
    })
    return this.writing
  }
}

/** Type guard for Node's ENOENT-like not-found errors. */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}
