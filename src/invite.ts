// Invite for acquaintances and their AI agents: Markdown for agents and the page view types; the HTML is src/ui/invite.tsx.
import type { InviteCard } from "../shared/credits"
import type { Lang } from "./ui/i18n"
import type { DomainListProblem } from "./guest"
import type { ProofResult } from "./proof"

/** The one source of agent instructions; the invite speaks only of itself and the key. */
const DOCS_LLMS = "https://capacitylab.dev/llms.txt"
/** How an agent sets a project up the first time. */
const DOCS_ONBOARD = "https://capacitylab.dev/docs/onboard.md"

export function renderInviteMarkdown(invite: InviteCard, token: string, origin: string): string {
  const remaining = Math.max(0, invite.maxUses - invite.used)
  const expiresLine = invite.expiresAt === null ? "" : `\n- Expires: \`${new Date(invite.expiresAt).toISOString()}\``
  const pageUrl = `${origin}/i/${token}`
  // Инвайт с почтой берут только входом с этой почтой: гостевого счёта у него нет.
  const firstStep =
    invite.emailKey !== null
      ? `1. This invite is for one person. Ask the user to open ${pageUrl} in a browser and press **Sign in and get a key**, signing in with the email the invite was sent to: another email gets no key from it.`
      : `1. Ask the user to open ${pageUrl} in a browser. Without signing in they can list their site's domains there, see which hosts are proven, set production test windows, read their hosting's load-testing rule with a draft notice, and check a page with a smoke run (one request) on the invite's credits; **Sign in and get a key** there gives the key and the invite's credits right after sign-in.`

  return `# CapacityLab — Early Access Invite

> A private invite to **CapacityLab** (${origin}), an HTTP load-testing service. This page only says what the invite grants and how the user claims a key. Next, set the project up by following **${DOCS_ONBOARD}**; ${DOCS_LLMS} is the map of everything else.

## What this invite grants
- Per account: up to **${invite.maxRps} iterations/s** (workflow runs per second), up to **${invite.maxDurationS}s** per run, **${invite.credits} credits**.
- Remaining claims on this link: **${remaining}** of ${invite.maxUses}.${expiresLine}

## Claim a key
Keys belong to a signed-in person's account, so the user claims the invite, not you (an existing account gets the invite's credits added):
${firstStep}
2. The account page then shows a prompt with the key for you. When the user pastes it, save the key into \`.client.env\` in the project root right away as \`CAPACITYLAB_KEY=cl_...\`, add \`.client.env\` to \`.gitignore\`, and from then on read the key only from that file (\`--secrets-file .client.env\`). Never print, repeat or commit it.
3. The key, its balance and runs are at ${origin}/account after the same sign-in. If the user already had an account, the invite only adds credits there: get a key with \`capacitylab-load login\`.

Once \`.client.env\` is in place, set the project up yourself by following ${DOCS_ONBOARD}: read the project, ask your user once, show one summary, and do the rest.
`
}

/** Итог последнего smoke гостя. */
export type SmokeView =
  | { readonly kind: "running" }
  | { readonly kind: "done"; readonly passed: boolean; readonly codes: string; readonly medianMs: number }
  | { readonly kind: "failed"; readonly message: string }

/** Окна хоста в виде API: `{days: "mon,tue", from: "01:00", to: "05:00"}`. */
export type HostWindowsView = {
  readonly tz: string
  readonly windows: ReadonlyArray<{ readonly days: string; readonly from: string; readonly to: string }>
}

/** Строка хоста: адрес для smoke, итог проверки строки (если проверяли) и сохранённые окна. */
export type HostView = {
  readonly origin: string
  readonly url: string
  readonly proof?: ProofResult
  readonly windows?: HostWindowsView
}

/** Что показывает страница инвайта (`/i/:token`). Без `guestKeyId` — только адреса и «Продолжить». */
export type InvitePage = {
  readonly invite: InviteCard
  readonly token: string
  readonly lang: Lang
  /** Гость этого браузера: id его ключа — в строке подтверждения. */
  readonly guestKeyId: string | null
  /** Строки доменов, как их ввели (пустая строка — новая строка «+»). */
  readonly domains: ReadonlyArray<string>
  readonly hosts: ReadonlyArray<HostView>
  readonly problem?: DomainListProblem
  /** Отказ сервиса: его текст как есть. */
  readonly refusal?: string
  readonly smoke?: { readonly host: string; readonly view: SmokeView }
}
