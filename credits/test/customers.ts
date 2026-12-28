// An account carried over into the model, for stories whose commands read it (claims, keys).
import { Story } from "@alchemy.run/domain/Story"
import { AccountId } from "../src/Account/Account.id.ts"
import { AccessKeyId } from "../src/Access/AccessKey.id.ts"
import { ClerkUserKey } from "../src/Access/ClerkUser.id.ts"
import type { AccessTerms } from "../src/Access/AccessTerms.ts"
import { Customer } from "../src/Access/Customer.aggregate.ts"
import { CustomerCarriedOver } from "../src/Access/Customer.events.ts"
import * as Domain from "@alchemy.run/domain"
import { Personal } from "../src/Access/Personal.ts"

export const accessTerms = (over: Partial<AccessTerms> = {}): AccessTerms => ({
  maxRps: 1_000,
  maxDurationS: 3_600,
  maxConcurrentRuns: 5,
  maxRequestBytes: 2_097_152,
  maxWorkflows: 32,
  maxSecrets: 16,
  staticEgress: false,
  privateReports: true,
  ...over,
})

export const customerRef = (id: string) => Customer.ref(AccountId.make(id))

/** An open account with `held` live keys, its main key `ak_<id>`; its limits are above any invite's unless given. */
export const carriedCustomer = (
  id: string,
  over: { terms?: Partial<AccessTerms>; held?: number; revokedAt?: number | null; clerk?: string } = {},
) =>
  Story.given(
    customerRef(id),
    new CustomerCarriedOver({
      terms: accessTerms(over.terms),
      hosts: "[]",
      label: Domain.sealedInTest(Personal, id, `label ${id}`),
      email: null,
      clerk:
        over.clerk === undefined
          ? null
          : { key: ClerkUserKey.make(`sha-${over.clerk}`), id: Domain.sealedInTest(Personal, id, over.clerk) },
      held: over.held ?? 1,
      main: AccessKeyId.make(`ak_${id}`),
      mainHint: "abcd",
      createdAt: 0,
      revokedAt: over.revokedAt ?? null,
    }),
  )
