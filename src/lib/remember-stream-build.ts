/**
 * A bounded index for the last render of concurrent streams. Plain LRU
 * evicts the very next stream on *every* update when nine or more streams
 * are visited round-robin. On overflow, retire the oldest and the most
 * recently visited (furthest from its next visit) together. The next miss
 * then has a free slot. No extra index, history or change in the limit.
 */
export function rememberStreamBuild<V>(
  index: Map<string, V>,
  key: string,
  value: V
) {
  if (!index.delete(key) && index.size >= 8) {
    const keys = index.keys()
    index.delete(keys.next().value!)
    let newest: string | undefined
    for (const candidate of keys) newest = candidate
    if (newest !== undefined) index.delete(newest)
  }
  index.set(key, value)
}
