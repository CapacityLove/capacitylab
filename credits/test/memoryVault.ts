import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"

/** The Vault a model in memory seals with: keys in memory, not wrapped. */
export const memoryVault = Domain.VaultLive.pipe(Layer.provide(Layer.mergeAll(Domain.MemoryKeyStore, Domain.NoKeyWrap)))
