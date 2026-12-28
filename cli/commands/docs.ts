// The docs command: the guides of this version, without the network.
import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { findSection, searchDocs, sectionsOf } from "../docs.js"
import { addData } from "../output.js"
import { text, usage } from "../run-options.js"
import { UsageError } from "../errors.js"

export const docs = Command.make(
  "docs",
  {
    doc: Argument.String("guide").pipe(
      Argument.withDescription("A guide, e.g. load-format; none lists them"),
      Argument.optional,
      Argument.map(Option.getOrUndefined),
    ),
    section: Argument.String("section").pipe(
      Argument.withDescription("Its section: a number (3.6) or the heading's anchor"),
      Argument.optional,
      Argument.map(Option.getOrUndefined),
    ),
    search: text("search", "<words>", "Sections that hold all these words, up to 20"),
  },
  Effect.fnUntraced(function* ({ doc, section, search }) {
    const { DOCS } = yield* Effect.promise(() => import("../docs-text.js"))
    if (search !== undefined) {
      if (doc !== undefined) return yield* new UsageError({ message: "Give a guide or --search, not both." })
      const found = searchDocs(DOCS, search)
      addData({ found })
      for (const row of found) console.log(`${row.doc} ${row.section}  ${row.title}\n    ${row.line}`)
      if (found.length === 0) return yield* new UsageError({ message: `No section holds "${search}".` })
      return
    }
    if (doc === undefined) {
      const guides = Object.entries(DOCS).map(([name, body]) => ({
        doc: name,
        title: sectionsOf(name, body)[0]!.title,
      }))
      addData({ guides })
      for (const row of guides) console.log(`${row.doc.padEnd(24)}${row.title}`)
      return
    }
    const found = yield* usage(findSection(DOCS, doc, section))
    addData(found)
    console.log(`${found.url}\n`)
    console.log(found.markdown.replace(/\n$/u, ""))
  }),
).pipe(Command.withDescription("Print a guide of this version or one section of it: docs load-format 3.6"))
