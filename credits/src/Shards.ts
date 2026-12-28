/** How many instances a sharded projection writes from: few, so a new row's first write meets one already listed. */
const SHARDS = 16

/** The shard of an id, by its hash. */
export const shardNumber = (id: string): number =>
  [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % SHARDS
