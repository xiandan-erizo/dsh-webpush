/**
 * VAPID key pair lifecycle: load from disk, or generate and persist a fresh
 * pair on first run. The public key is served to browsers; the private key
 * signs every push. One pair per deployment — rotating it invalidates every
 * existing subscription.
 * @module @deepseek-ai/dsh-webpush
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
// `web-push` is CommonJS. Import its namespace through the default binding so
// Node's native ESM loader can resolve it when DSH loads this plugin.
import webpush from 'web-push'

/** The persisted key pair, as `web-push` expects (base64url strings). */
export interface VapidKeyPair {
  publicKey: string
  privateKey: string
}

/** Load the key pair at `keyPath`, generating and saving a fresh one if absent. */
export async function loadOrGenerateVapidKeys(keyPath: string): Promise<VapidKeyPair> {
  try {
    const raw = await readFile(keyPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<VapidKeyPair>
    if (typeof parsed.publicKey !== 'string' || typeof parsed.privateKey !== 'string') {
      throw new Error(`webpush: invalid VAPID key file at ${keyPath} (expected { publicKey, privateKey })`)
    }
    return { publicKey: parsed.publicKey, privateKey: parsed.privateKey }
  } catch (error: unknown) {
    if (!isNotFound(error)) throw error
    // First run: generate, persist with restrictive perms, return.
    const pair = webpush.generateVAPIDKeys() as VapidKeyPair
    await mkdir(dirname(keyPath), { recursive: true })
    await writeFile(keyPath, JSON.stringify(pair, undefined, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    return pair
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}
