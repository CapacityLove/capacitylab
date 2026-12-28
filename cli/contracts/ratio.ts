import { Schema } from "effect"

/**
 * A share or ratio in [0, 1]: one branded unit for an error ratio, a delivery share, a
 * generator-limited share and a confidence. There is no second unbranded `[0,1]` schema.
 */
export const ratioSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
