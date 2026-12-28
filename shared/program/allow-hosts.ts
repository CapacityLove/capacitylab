import { Schema } from "effect"

/** `host` или `host:port` без схемы, пути, данных входа и масок. */
const ALLOWED_HOST = /^(?!.*[/?#@*\\\s,"[\]])[^:]{1,253}(:\d{1,5})?$/u
/** Чужие цели и хосты, куда запросам прогона можно ходить кроме `targets`. */
export const allowHostsSchema = Schema.Array(
  Schema.String.check(
    Schema.makeFilter(
      (text: string) =>
        (ALLOWED_HOST.test(text) && URL.canParse(`https://${text}`)) ||
        "an entry is `host` or `host:port`, without a scheme, a path or `*`, e.g. login.example.com",
    ),
  ),
).check(Schema.isMinLength(1), Schema.isMaxLength(16))
