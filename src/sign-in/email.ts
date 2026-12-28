// Почта входа. Одна функция до счётчика, кода, письма и проверки: иначе `A@x.com` и `a@x.com` — два счётчика.
import { Option, Schema } from "effect"

/** Один ASCII-адрес до 254 символов в нижнем регистре: без запятых, переводов строк, имён и угловых скобок. */
export const SignInEmail = Schema.String.pipe(
  Schema.check(
    Schema.isMaxLength(254),
    Schema.isPattern(
      /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/,
    ),
  ),
  Schema.brand("SignInEmail"),
)
export type SignInEmail = typeof SignInEmail.Type

const decode = Schema.decodeUnknownOption(SignInEmail)

/** Почта в том виде, в каком её хранит вход; undefined — это не один адрес. */
export const signInEmailOf = (raw: string): SignInEmail | undefined =>
  Option.getOrUndefined(decode(raw.trim().toLowerCase()))
