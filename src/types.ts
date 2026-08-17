/**
 * Type definitions for the Web Push bridge.
 * @module @deepseek-ai/dsh-webpush
 */

/**
 * Nominal brand: an opaque cross-boundary id is never a bare `string`. Zero
 * runtime cost. Inlined here to keep the package's dependency surface to the
 * three services it actually composes (cordis, agent, webserver).
 */
export type Branded<B extends string, T extends string> = B & { readonly __brand: T }

/**
 * A device's Web Push subscription, verbatim from `pushManager.subscribe()`.
 * The server is platform-agnostic: iOS, Android, macOS, and Windows all
 * produce the same shape because Web Push is a cross-browser standard.
 */
export interface WebPushSubscription {
  /** The push service endpoint URL owned by the browser's push platform. */
  endpoint: string
  /** The ECDH + auth keying material the server encrypts the payload with. */
  keys: {
    p256dh: string
    auth: string
  }
}

/**
 * One persisted subscription record. The standard {@link WebPushSubscription}
 * carries no identity, so the registration endpoint stamps a branded id and
 * optional display metadata for the UI.
 */
export interface StoredSubscription {
  /** Stable, opaque identifier (never reused). */
  id: SubscriptionId
  /** The verbatim browser subscription the server pushes to. */
  subscription: WebPushSubscription
  /** Free-form label the client supplied for the UI (e.g. "iPhone"). */
  label?: string
  /** User-agent at registration time, for the device list. */
  userAgent?: string
  /** ISO-8601 registration timestamp. */
  createdAt: string
}

/** Branded subscription id so opaque cross-boundary ids never appear as bare strings. */
export type SubscriptionId = Branded<string, 'SubscriptionId'>

/** The set of DSH lifecycle events this plugin surfaces as notifications. */
export type NotificationReason = 'completed' | 'failed' | 'waiting-for-user'

/** The payload shape the Service Worker renders in `push` event handlers. */
export interface WebPushPayload {
  title: string
  body: string
  /** Deep-link URL the notification opens when tapped. */
  url?: string
  /** Which DSH event triggered this push (for client routing / triage). */
  reason?: NotificationReason
  /** Coalescence key: same `tag` replaces a prior notification instead of stacking. */
  tag?: string
}

/** Plugin configuration. All optional; `static Config` supplies the defaults. */
export interface WebPushConfig {
  /**
   * VAPID subject (a `mailto:` or `https:` URL). Required to send pushes once a
   * subscription exists; the plugin loads keys from `vapidKeyPath`.
   */
  vapidSubject: string
  /**
   * Path to a JSON file holding `{ publicKey, privateKey }` (uncompressed P-256,
   * base64url). The registration route serves `publicKey` to the browser. If the
   * file is absent at load, the plugin generates and persists a fresh pair.
   */
  vapidKeyPath: string
  /** Path to the JSON file persisting subscriptions. */
  subscriptionPath: string
  /** URL path the PWA + registration API mount under on the webserver. */
  basePath: string
  /** Main DSH path opened when a user taps a delivered system notification. */
  appPath: string
  /**
   * Which lifecycle events fire a push. Default surfaces all three so a freshly
   * composed deployment needs no tuning to be useful.
   */
  reasons: NotificationReason[]
  /** Push time-to-live in seconds; a low value suits ephemeral status pings. */
  ttlSeconds: number
  /** Web Push urgency hint: `high` attempts immediate delivery. */
  urgency: 'very-low' | 'low' | 'normal' | 'high'
}

export {}
