// Человек из GitHub. Библиотека взяла бы почту, открытую в профиле: у кого она не основная, тому вместо его счёта
// открылся бы второй, пустой. Берём только основную.
import type { GithubProfile } from "better-auth/social-providers"
import { Schema } from "effect"

const User = Schema.Struct({ id: Schema.Int })
const Emails = Schema.Array(Schema.Struct({ email: Schema.String, primary: Schema.Boolean, verified: Schema.Boolean }))

/** null — GitHub не ответил или не назвал основную почту: входа нет. */
export async function gitHubUserOf({ accessToken }: { readonly accessToken?: string | undefined }) {
  const read = async (path: string): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: { authorization: `Bearer ${accessToken}`, "user-agent": "capacitylab" },
    })
    return response.ok ? response.json() : undefined
  }
  const [user, emails] = await Promise.all([read("user"), read("user/emails")])
  if (!Schema.is(User)(user) || !Schema.is(Emails)(emails)) return null
  const primary = emails.find((one) => one.primary)
  if (primary === undefined) return null
  return {
    user: { name: "", email: primary.email, emailVerified: primary.verified },
    // Из профиля библиотеке нужен только id: по нему она узнаёт привязку.
    data: { id: user.id } as unknown as GithubProfile,
  }
}
