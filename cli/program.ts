// The public CLI: every command and the flags all of them take. cli/cli.ts runs it; `docs`, `completion` and the
// tests read the same tree.
import { Command, Flag, GlobalFlag } from "effect/cli"
import { help, outputFlags } from "./run-options.js"
import { docs } from "./commands/docs.js"
import { schema } from "./commands/schema.js"
import { completionOf } from "./commands/completion.js"
import { regions } from "./commands/regions.js"
import { mcp } from "./commands/mcp.js"
import { grpc } from "./commands/grpc.js"
import { generate } from "./commands/generate.js"
import { egress } from "./commands/egress.js"
import { init, check, compile } from "./commands/folder.js"
import { agent } from "./commands/agent.js"
import { describe } from "./commands/describe.js"
import { echo } from "./commands/echo.js"
import { features } from "./commands/features.js"
import { importCommand } from "./commands/import.js"
import { ping } from "./commands/ping.js"
import { correlateCommand } from "./commands/correlate.js"
import { importStatusCommand } from "./commands/import-status.js"
import { profileFromLog } from "./commands/profile-from-log.js"
import { quick } from "./commands/quick.js"
import { run } from "./commands/run.js"
import { local } from "./commands/local.js"
import { start, status, stop, runs, trends } from "./commands/status.js"
import { report } from "./commands/report.js"
import { control } from "./commands/control.js"
import { note } from "./commands/note.js"
import { share } from "./commands/share.js"
import { upload } from "./commands/upload.js"
import { captures } from "./commands/captures.js"
import { failures } from "./commands/failures.js"
import { extract } from "./commands/extract.js"
import { printVersion, me, window, baseline, compare, feedback, feedbackStatus, version } from "./commands/account.js"
import { samples } from "./commands/samples.js"
import { keys } from "./commands/keys.js"
import { update } from "./commands/update.js"
import { webhook } from "./commands/webhook.js"
import { notify } from "./commands/notify.js"
import { suite } from "./commands/suite.js"
import { login, logout, whoami } from "./commands/login.js"

export const cli = Command.make("capacitylab-load").pipe(
  Command.withDescription(
    "Load tests from a LOAD/ folder: `local run` from this machine, `run` in CapacityLab Cloud. Run `capacitylab-load <command> --help` for the flags of a command; the program: https://capacitylab.dev/llms.txt",
  ),
  Command.withSubcommands([
    init,
    generate,
    check,
    compile,
    describe,
    echo,
    features,
    agent,
    importCommand,
    correlateCommand,
    ping,
    grpc,
    mcp,
    importStatusCommand,
    profileFromLog,
    login,
    logout,
    whoami,
    local,
    run,
    quick,
    status,
    start,
    stop,
    control,
    runs,
    report,
    note,
    share,
    upload,
    failures,
    captures,
    samples,
    extract,
    me,
    window,
    baseline,
    compare,
    trends,
    keys,
    regions,
    egress,
    webhook,
    notify,
    suite,
    feedback,
    docs,
    schema,
    completionOf((): Command.Command.Any => cli),
    version,
    update,
    feedbackStatus,
    help,
  ]),
  Command.withGlobalFlags([
    ...outputFlags,
    GlobalFlag.Action({
      flag: Flag.Boolean("version").pipe(
        Flag.withDescription("Print this CLI's version and the latest one"),
        Flag.withDefault(false),
      ),
      run: () => printVersion(undefined),
    }),
  ]),
)
