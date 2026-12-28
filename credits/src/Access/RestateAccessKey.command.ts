import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AccessKeyRestated } from "./AccessKey.events.ts"
import { AccessKeyId } from "./AccessKey.id.ts"
import { By } from "./Customer.events.ts"
import { NotCarried } from "./NotCarried.rejection.ts"

/** The operator's repair of a key's row: the projection writes it again from the model. */
export class RestateAccessKey extends Domain.Command("RestateAccessKey", {
  input: { keyId: AccessKeyId, at: Schema.Int, by: By },
  events: [AccessKeyRestated],
  rejects: [NotCarried],
}) {}
