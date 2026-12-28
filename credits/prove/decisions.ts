import * as Prove from "@alchemy.run/domain/Prove"
import { AccountClosing } from "../src/Access/AccountClosing.decision.ts"
import { Extending } from "../src/Access/Extending.decision.ts"
import { GuestBinding } from "../src/Access/GuestBinding.decision.ts"
import { Issuing } from "../src/Access/Issuing.decision.ts"
import { Lapsing } from "../src/Access/Lapsing.decision.ts"
import { Opening } from "../src/Access/Opening.decision.ts"
import { Relinking } from "../src/Access/Relinking.decision.ts"
import { Restoring } from "../src/Access/Restoring.decision.ts"
import { Revoking } from "../src/Access/Revoking.decision.ts"
import { Rotating } from "../src/Access/Rotating.decision.ts"
import { Granting } from "../src/Grant/Granting.decision.ts"
import { Returning } from "../src/Grant/Returning.decision.ts"
import { Claiming } from "../src/Invite/Claiming.decision.ts"
import { Closing } from "../src/Run/Closing.decision.ts"
import { Compensating } from "../src/Run/Compensating.decision.ts"
import { Launching } from "../src/Run/Launching.decision.ts"
import { Releasing } from "../src/Run/Releasing.decision.ts"
import { PlanningStep } from "../src/Schedule/PlanningStep.decision.ts"

/** A file of the model, as the prover reads it. */
export const source = (path: string) => new URL(path, import.meta.url)

/** What only old streams hold: the move to the model, and the launch's claim apart from its charge. Nothing records them any more. */
const RETIRED = new Set([
  "BalanceCarriedOver",
  "InviteCarriedOver",
  "CustomerCarriedOver",
  "AccessKeyCarriedOver",
  "ClerkUserCarriedOver",
  "LaunchClaimed",
])

/** `Prove.proved`, for an aggregate that still reads retired events. Any other event nothing records fails it. */
export const proved = (report: Prove.Report): boolean =>
  Prove.proved({ ...report, outside: report.outside.filter((tag) => !RETIRED.has(tag)) })

/** Each decision of the model with its source. */
export const granting = { decision: Granting, source: source("../src/Grant/Granting.decision.ts") }
export const returning = { decision: Returning, source: source("../src/Grant/Returning.decision.ts") }
export const claiming = { decision: Claiming, source: source("../src/Invite/Claiming.decision.ts") }
export const launching = { decision: Launching, source: source("../src/Run/Launching.decision.ts") }
export const closing = { decision: Closing, source: source("../src/Run/Closing.decision.ts") }
export const releasing = { decision: Releasing, source: source("../src/Run/Releasing.decision.ts") }
export const compensating = { decision: Compensating, source: source("../src/Run/Compensating.decision.ts") }

/** The access decisions. */
export const accountClosing = { decision: AccountClosing, source: source("../src/Access/AccountClosing.decision.ts") }
export const extending = { decision: Extending, source: source("../src/Access/Extending.decision.ts") }
export const guestBinding = { decision: GuestBinding, source: source("../src/Access/GuestBinding.decision.ts") }
export const issuing = { decision: Issuing, source: source("../src/Access/Issuing.decision.ts") }
export const lapsing = { decision: Lapsing, source: source("../src/Access/Lapsing.decision.ts") }
export const opening = { decision: Opening, source: source("../src/Access/Opening.decision.ts") }
export const relinking = { decision: Relinking, source: source("../src/Access/Relinking.decision.ts") }
export const restoring = { decision: Restoring, source: source("../src/Access/Restoring.decision.ts") }
export const revoking = { decision: Revoking, source: source("../src/Access/Revoking.decision.ts") }
export const rotating = { decision: Rotating, source: source("../src/Access/Rotating.decision.ts") }

/** The decision about a program's steps. */
export const planningStep = { decision: PlanningStep, source: source("../src/Schedule/PlanningStep.decision.ts") }
