/**
 * Runtime brand helper for opaque ids. The brand itself is a type-level fiction
 * (zero runtime cost); this function is the single escape hatch that marks a
 * raw string as a trusted branded id, so all casting lives here instead of
 * scattered across the plugin.
 * @module @deepseek-ai/dsh-webpush
 */

/**
 * Mark a raw string as a branded opaque id. The type argument fixes the return
 * type so callers declare the brand they intend; the runtime value is the
 * unchanged string.
 */
export function Brand<T extends string>(value: string): T {
  return value as unknown as T
}
