import { MemoryCustomerStore } from "../src/Access/CustomerStore.ts"
import { MemoryScheduleStore } from "../src/Schedule/ScheduleStore.ts"
import { memoryVault } from "./memoryVault.ts"
import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { afterAll, describe, expect, it } from "vitest"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { GrantCredits } from "../src/Grant/GrantCredits.command.ts"
import { ReturnPurchase } from "../src/Grant/ReturnPurchase.command.ts"
import { MemoryInviteDirectoryStore } from "../src/Invite/InviteDirectoryStore.ts"
import { MemoryRunStore } from "../src/Run/RunStore.ts"
import { MemoryLedgerStore } from "../src/Ledger/LedgerStore.ts"
import { ClaimInvite } from "../src/Invite/ClaimInvite.command.ts"
import { IssueInvite } from "../src/Invite/IssueInvite.command.ts"
import { RevokeInvite } from "../src/Invite/RevokeInvite.command.ts"
import { ClaimPart } from "../src/Run/ClaimPart.command.ts"
import { CloseRun } from "../src/Run/CloseRun.command.ts"
import { ConfirmMachinesGone } from "../src/Run/ConfirmMachinesGone.command.ts"
import { RequestStop } from "../src/Run/RequestStop.command.ts"
import { StartRun } from "../src/Run/StartRun.command.ts"
import { LaunchRun } from "../src/Run/LaunchRun.command.ts"
import { AbandonLaunch } from "../src/Run/AbandonLaunch.command.ts"
import { EndPart } from "../src/Run/EndPart.command.ts"
import { CancelSchedule } from "../src/Schedule/CancelSchedule.command.ts"
import { ClaimSchedule } from "../src/Schedule/ClaimSchedule.command.ts"
import { MakeSchedule } from "../src/Schedule/MakeSchedule.command.ts"
import { PlanStep } from "../src/Schedule/PlanStep.command.ts"
import { RefuseSchedule } from "../src/Schedule/RefuseSchedule.command.ts"
import { StartSchedule } from "../src/Schedule/StartSchedule.command.ts"
import { StopProgram } from "../src/Schedule/StopProgram.command.ts"
import { failureAnswers, respond } from "../worker/answer.ts"

describe("the model's failures, as the port is told them", () => {
  it("sorts every rejection a command declares", () => {
    const declared = [
      GrantCredits,
      ReturnPurchase,
      IssueInvite,
      RevokeInvite,
      ClaimInvite,
      LaunchRun,
      AbandonLaunch,
      CloseRun,
      ClaimPart,
      StartRun,
      EndPart,
      RequestStop,
      ConfirmMachinesGone,
      MakeSchedule,
      CancelSchedule,
      ClaimSchedule,
      StartSchedule,
      RefuseSchedule,
      StopProgram,
      PlanStep,
    ].flatMap((command) => command.rejects.map((rejection) => rejection.tag))
    // A launch without enough credits, an invite that gives nothing and a run or schedule not in the state a step
    // needs are answers, not failures (answer.ts).
    const answered = [
      "InsufficientCredits",
      "KeyRunBudget",
      "KeyPeriodBudget",
      "LaunchAbandoned",
      "AlreadyLaunched",
      "InviteUnavailable",
      "InviteForAnotherEmail",
      "JobUnavailable",
      "NotReady",
      "ResultNotExpected",
      "NotOverdue",
      "NotClosable",
      "NotClosed",
      "ScheduleUnknown",
      "NotDue",
      "NotClaimant",
      "ProgramOver",
    ]
    expect(declared.filter((tag) => !answered.includes(tag) && !(tag in failureAnswers))).toEqual([])
  })

  const runtime = ManagedRuntime.make(
    CreditsModel.layer(CreditsHandlers).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          MemoryLedgerStore,
          MemoryInviteDirectoryStore,
          MemoryRunStore,
          MemoryCustomerStore,
          MemoryScheduleStore,
        ),
      ),
      Layer.provide(memoryVault),
      Layer.provide(Domain.InMemory),
    ),
  )
  afterAll(() => runtime.dispose())

  it("answers a refusal with 400 and its name", async () => {
    const grant = (amount: number) =>
      runtime.runPromise(respond({ _tag: "Grant", keyId: "k1", ref: "g:1", amount, kind: "grant", note: null }))
    expect(await grant(0)).toEqual({
      status: 400,
      body: { error: "NotPositive" },
    })
    await grant(10)
    expect(
      await runtime.runPromise(
        respond({
          _tag: "Launch",
          keyId: "k1",
          runId: "r1",
          accessKeyId: null,
          price: 51,
          parts: 51,
          minutes: 1,
          rate: 51,
          coordinated: true,
          claimUntil: 1,
          runMs: 60_000,
          at: 1,
        }),
      ),
    ).toEqual({
      status: 400,
      body: { error: "BadPlan" },
    })
  })
})
