/**
 * Thin, mockable adapter over the `web-push` npm package. Isolating the
 * third-party CJS interop here keeps the rest of the plugin ESM-clean and
 * lets tests stub `sendNotification` without touching the network.
 * @module @deepseek-ai/dsh-webpush
 */

// `web-push` ships a CommonJS namespace object; under `verbatimModuleSyntax`
// with `esModuleInterop`, the default import binds the whole namespace so
// `webpush.sendNotification` / `webpush.setVapidDetails` resolve.
import webpush from 'web-push'
import type { PushSubscription as WebPushPushSubscription } from 'web-push'

export type { WebPushPushSubscription }

/** Options forwarded to `web-push`'s `sendNotification`. */
export interface SendNotificationOptions {
  TTL: number
  urgency: 'very-low' | 'low' | 'normal' | 'high'
}

/** Configure the global VAPID signer used by subsequent sends. */
export function setVapidDetails(subject: string, publicKey: string, privateKey: string): void {
  webpush.setVapidDetails(subject, publicKey, privateKey)
}

/**
 * Send one encrypted push to one subscription. Rejects with a `{ statusCode }`
 * error when the push service returns 404/410 (subscription revoked) so the
 * dispatcher can prune it.
 */
export async function sendNotification(
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: SendNotificationOptions,
): Promise<void> {
  await webpush.sendNotification(subscription as WebPushPushSubscription, payload, options)
}
