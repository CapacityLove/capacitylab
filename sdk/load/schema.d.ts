// Порождено scripts/build-load-types.ts из landing/site/schemas/load-folder/1/arazzo.json: руками не править.
type EventCondition =
  | EventCondition2
  | EventCondition3
  | EventCondition4
  | EventCondition5
  | EventCondition6
  | EventCondition7
  | EventCondition8
  | EventCondition9
  | EventCondition10
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_
  | EventCondition16
type Objects_ = {
  /** The condition does not hold */
  readonly not: MessageCondition
}
type MessageCondition =
  | {
      /** The text holds this */
      readonly contains: string
    }
  | {
      /** The text is exactly this */
      readonly exactly: string
    }
  | MessageCondition2
  | MessageCondition3
  | MessageCondition4
  | MessageCondition5
  | MessageCondition6
  | MessageCondition7
  | MessageCondition8
  | {
      /** The JSONPath selects something */
      readonly jsonpath: string
    }
  | MessageCondition9
  | MessageCondition10
  | MessageCondition11
  | Objects_
  | MessageCondition12
type Objects_1 = {
  /** The condition does not hold */
  readonly not: MessageCondition
}
type MessageCondition_2 = MessageCondition22
type Objects_2 = {
  /** The condition does not hold */
  readonly not: MessageCondition_2
}
type MessageCondition_1 = MessageCondition22
type Step = {
  /** Name of the step, unique in the workflow; steps of one name are one operation of the report */
  readonly stepId: string
  /** Text for people */
  readonly description?: string
  /** How long to wait */
  readonly timeout?: number
  /** The request: "{$sourceDescriptions.<name>.url}#/paths/~1items/get" */
  readonly operationPath?: string
  /** The request by its operationId in the OpenAPI file */
  readonly operationId?: string
  /** The answer is a stream (sse or ndjson), such as tokens of an LLM */
  readonly "x-capacitylab-stream"?:
    | "sse"
    | {
        /** Format */
        readonly format?: "sse" | "ndjson"
        /** Price per million tokens, for the cost in the report */
        readonly pricing?: {
          /** USD per million input tokens */
          readonly input_per_mtok?: number
          /** USD per million output tokens */
          readonly output_per_mtok?: number
          /** USD per million input tokens read from the prompt cache; the input price without it */
          readonly cache_read_per_mtok?: number
          /** USD per million input tokens written to the prompt cache; the input price without it */
          readonly cache_write_per_mtok?: number
          /** USD per million reasoning tokens; the output price without it */
          readonly reasoning_per_mtok?: number
        }
        /** How long to stay */
        readonly hold?: string
        /** auto, http1 or h2-multiplex */
        readonly transport?: "auto" | "http1" | "h2-multiplex"
        /** Connect again when the stream breaks */
        readonly reconnect?: {
          /** Attempts in a row, 1 to 20; required */
          readonly maxAttempts: number
          /** Pause before the next attempt, up to 60s; default 1s */
          readonly delay?: string
          /** Take the pause the server names */
          readonly respectRetry?: boolean
          /** What counts as a break: broken (default) and eof, the end of the stream by the server */
          readonly on?: readonly ("broken" | "eof")[]
        }
        /** Values taken from events */
        readonly capture?: readonly {
          readonly when?: When
          /** Which value is kept: last (default) or first */
          readonly on?: "last" | "first"
          /** Write these values */
          readonly set: { readonly [name: string]: string }
        }[]
        /** Events that are a failure */
        readonly error?: readonly Error[]
        /** Events that must come */
        readonly expect?: readonly Error[]
        /** Counts of events by name */
        readonly tally?: { readonly [name: string]: Error }
        /** Checks of the whole stream */
        readonly assert?: readonly (EventCondition5 | EventCondition6 | EventCondition7 | EventCondition8)[]
        /** Which parts of events make the text and the reasoning */
        readonly accumulate?: {
          /** Text parts */
          readonly text?: readonly Text[]
          /** Reasoning parts */
          readonly reasoning?: readonly Text[]
        }
        /** Requests sent while the stream is open */
        readonly commands?: readonly (
          | {
              /** What is sent */
              readonly send: {
                /** HTTP method */
                readonly method?: "get" | "post" | "put" | "patch" | "delete"
                /** Path */
                readonly path: string
                /** HTTP headers */
                readonly headers?: { readonly [name: string]: unknown }
                /** Body */
                readonly body?: unknown
              }
              /** Statuses of a good answer */
              readonly statuses?: readonly number[]
              /** The answer that is waited for */
              readonly reply?:
                | EventCondition2
                | EventCondition3
                | EventCondition4
                | EventCondition5
                | EventCondition6
                | EventCondition7
                | EventCondition8
                | EventCondition9
                | EventCondition10
                | EventCondition11
                | EventCondition12
                | EventCondition13
                | EventCondition14
                | EventCondition15
                | Objects_
                | EventCondition16
                | When2
              /** How long to wait */
              readonly timeout?: string | number
              /** Its name */
              readonly name?: string
            }
          | {
              /** The event that is waited for */
              readonly expect:
                | EventCondition2
                | EventCondition3
                | EventCondition4
                | EventCondition5
                | EventCondition6
                | EventCondition7
                | EventCondition8
                | EventCondition9
                | EventCondition10
                | EventCondition11
                | EventCondition12
                | EventCondition13
                | EventCondition14
                | EventCondition15
                | Objects_
                | EventCondition16
                | When2
              /** How long to wait */
              readonly timeout?: string | number
              /** Its name */
              readonly name?: string
            }
          | {
              /** How long to stay */
              readonly hold: string | number
              /** Its name */
              readonly name?: string
            }
        )[]
      }
  /** The step is a call with a voice agent */
  readonly "x-capacitylab-voice"?: {
    /** LiveKit */
    readonly livekit?: {
      /** Where the access token comes from */
      readonly token: string
      /** Address */
      readonly url: string
      /** Host of the media server */
      readonly host: string
    }
    /** SmallWebRTC (Pipecat) */
    readonly smallwebrtc?: {
      /** WebSocket address of the signaling */
      readonly signaling: string
      /** Host of the media server */
      readonly host: string
      /** ICE servers from the service */
      readonly ice?: {
        /** Request that returns it */
        readonly get?: string
        /** true: it may be absent */
        readonly optional?: boolean
        /** STUN and TURN addresses */
        readonly urls?: string
        /** User name */
        readonly username?: string
        /** TURN credential */
        readonly credential?: string
      }
      /** ICE servers */
      readonly iceServers?: readonly {
        /** STUN and TURN addresses */
        readonly urls: string | readonly string[]
        /** User name */
        readonly username?: string
        /** TURN credential */
        readonly credential?: string
      }[]
      /** all, or relay for TURN only */
      readonly iceTransportPolicy?: "all" | "relay"
    }
    /** The conversation: say and listen */
    readonly turns: readonly (
      | {
          /** Audio to play */
          readonly say: string
        }
      | {
          /** Wait for the agent's speech */
          readonly listen?: {
            /** How long to wait */
            readonly timeout?: string | number
            /** Silence that ends the speech */
            readonly silence?: string | number
            /** Loudness of speech, dBFS */
            readonly thresholdDb?: number
          }
        }
      | {
          /** How long to stay */
          readonly hold: string | number
        }
    )[]
  }
  /** The step is a WebSocket session */
  readonly "x-capacitylab-websocket"?: {
    /** Audio and video of the session */
    readonly media?: {
      /** LiveKit */
      readonly livekit: {
        readonly when: When3
        /** Where the access token comes from */
        readonly token: {
          /** Request that returns it */
          readonly get: string
          /** JSON Pointer into the message */
          readonly pointer: string
        }
        /** Address */
        readonly url?: string
        /** JSON Pointer to the address in the answer */
        readonly url_pointer?: string
        /** Host of the media server */
        readonly host: string
        /** What the member sends */
        readonly publish?: {
          /** Audio */
          readonly audio?: "speech" | "tone" | "silence"
          /** Video */
          readonly video?: "none" | "camera"
        }
        /** What the member receives: all, none or server */
        readonly subscribe?: "all" | "none" | "server"
      }
    }
    /** WebSocket subprotocol */
    readonly subprotocol?: string | readonly string[]
    /** How messages are coded */
    readonly codec?: {
      /** Protobuf messages */
      readonly protobuf: {
        /** The data entry with the .proto file */
        readonly schema: string
        /** Type of sent messages */
        readonly send: string
        /** Type of received messages */
        readonly receive: string
      }
    }
    /** A message sent at an interval */
    readonly heartbeat?: {
      /** Interval */
      readonly every: string | number
      /** What is sent */
      readonly send: unknown
    }
    /** Most that a session keeps unsent, e.g. 1MiB */
    readonly sendQueue?: string | number
    /** Pings of the client: the round trip without the application */
    readonly ping?: {
      /** How often to ping, 1s to 10m; the first at a random moment of the first period */
      readonly every: string | number
      /** How long to wait for the pong; `every` when not named */
      readonly timeout?: string | number
      /** count (default) or close: end the session with pong_timeout */
      readonly onTimeout?: "count" | "close"
    }
    /** How the client closes the session and which server codes are a success */
    readonly close?: {
      /** 1000 (default) or 3000 to 4999 */
      readonly code?: number
      /** Text of the close frame, up to 123 bytes */
      readonly reason?: string
      /** How long to wait for the close frame of the server; 0s (default) does not wait */
      readonly timeout?: string | number
      /** Close codes of the server that are a good end of the session */
      readonly expect?: readonly number[]
    }
    /** Events that are a failure */
    readonly error?: readonly Error2[]
    /** Written by CapacityLab itself; use x-capacitylab-load.socketio */
    readonly socketio?: {
      /** websocket (default), or polling: an HTTP handshake first, as browsers do */
      readonly transport?: "websocket" | "polling"
      /** The namespace to join, / by default */
      readonly namespace?: string
      /** What the client presents to the namespace, usually {token} */
      readonly auth?: { readonly [name: string]: unknown }
    }
    /** Fail when the server did not choose one of the subprotocols offered */
    readonly strictSubprotocol?: boolean
    /** deflate: offer permessage-deflate, without memory between messages */
    readonly compression?: "deflate"
    /** Messages shorter than this many bytes go as they are; default 256 */
    readonly compressMin?: number
    /** Come back after a break: {maxAttempts, delay, backoff, maxDelay, jitter, on} */
    readonly reconnect?: {
      /** Attempts in a row, 1 to 20; default 10 */
      readonly maxAttempts?: number
      /** The pause before the first attempt; default 1s */
      readonly delay?: string | number
      /** How many times longer each next pause is; default 2 */
      readonly backoff?: number
      /** The longest pause; default 30s */
      readonly maxDelay?: string | number
      /** The random part of a pause, 0 to 1; 0 brings everybody back at once; default 0.5 */
      readonly jitter?: number
      /** What counts as a break: broken (default) and close codes of the server */
      readonly on?: readonly ("broken" | number)[]
    }
    /** Messages sent after every opening, before messages go on */
    readonly onConnected?: readonly (
      | {
          /** What is sent */
          readonly send: unknown
          /** Wait for the acknowledgement of the event and measure it: {args, timeout} */
          readonly ack?: true
          readonly reply?: Reply
          /** How long to wait */
          readonly timeout?: string | number
          /** Its name */
          readonly name?: string
        }
      | {
          /** The message that is waited for */
          readonly expect:
            | MessageCondition23
            | MessageCondition24
            | EventCondition5
            | MessageCondition25
            | EventCondition7
            | MessageCondition26
            | EventCondition9
            | MessageCondition27
            | EventCondition11
            | EventCondition12
            | EventCondition13
            | EventCondition14
            | EventCondition15
            | Objects_1
            | When4
            | readonly MessageCondition[]
          /** How long to wait */
          readonly timeout?: string | number
        }
      | {
          readonly sendBytes: SendBytes
          readonly reply?: Reply
          /** How long to wait */
          readonly timeout?: string | number
          /** Its name */
          readonly name?: string
        }
    )[]
    /** Counts of events by name */
    readonly tally?: { readonly [name: string]: Error2 }
    /** Values taken from events */
    readonly capture?: readonly {
      readonly when?: When3
      /** Which value is kept: last (default) or first */
      readonly on?: "last" | "first"
      /** Write these values */
      readonly set: { readonly [name: string]: string }
    }[]
    /** Replies to the server's messages */
    readonly answer?: readonly {
      readonly when: When3
      /** What is sent */
      readonly send: unknown
      /** Pause before the reply */
      readonly after?: string | number
      /** Wait for the acknowledgement of the event and measure it: {args, timeout} */
      readonly ack?: true
      readonly reply?: Reply
      /** How long to wait */
      readonly timeout?: string | number
      /** Its name */
      readonly name?: string
    }[]
    /** The messages in order */
    readonly messages?: readonly (
      | Messages
      | Messages2
      | Messages3
      | Messages4
      | {
          /** Series of messages waited for at once, in any order: {match, count, timeout, first, next, checks, stops} */
          readonly collect: readonly {
            /** Which messages belong to the series */
            readonly match: MessageCondition_1 | readonly MessageCondition_2[]
            /** Messages of the series to wait for, 1 by default */
            readonly count?: number
            /** How long to wait */
            readonly timeout?: string | number
            /** Name of the move to the first message of the series */
            readonly first?: string
            /** Name of the moves between the other messages of the series */
            readonly next?: string
            /** What every message of the series must satisfy */
            readonly checks?: MessageCondition_1 | readonly MessageCondition_2[]
            /** A message after which the series has no more: the step fails as closed_early */
            readonly stops?: MessageCondition_1 | readonly MessageCondition_2[]
          }[]
        }
      | {
          /** Messages sent again and again: {count, for or until, max, every, messages} */
          readonly repeat: {
            /** Exactly this many rounds */
            readonly count?: number
            /** No round starts after this time */
            readonly for?: string | number
            /** Rounds until this message comes */
            readonly until?: MessageCondition_1 | readonly MessageCondition_2[]
            /** At most this many rounds */
            readonly max?: number
            /** From the start of a round to the start of the next, e.g. 2s or 2s-5s */
            readonly every?: string | number
            /** The messages of a round */
            readonly messages: readonly (Messages | Messages2 | Messages3 | Messages4)[]
          }
        }
      | {
          /** Wait until every seat of the room is here */
          readonly barrier: string
          /** How long to wait */
          readonly timeout?: string | number
          readonly seats?: Seats
        }
    )[]
  }
  /** Which seats of the room run the step */
  readonly "x-capacitylab-room"?: {
    readonly seats: Seats
  }
  /** Pauses and retries of this step */
  readonly "x-capacitylab-client"?: unknown
  /** Call this workflow of the document as the step */
  readonly workflowId?: string
  /** Steps that must have passed */
  readonly dependsOn?: readonly string[]
  /** What to do when the step passed: end, goto or retry */
  readonly onSuccess?: readonly SuccessActions[]
  /** What to do when the step failed: end, goto or retry */
  readonly onFailure?: readonly SuccessActions[]
  /** Path, query, header and cookie values of the request */
  readonly parameters?: readonly Parameters[]
  /** Body of the request */
  readonly requestBody?: {
    /** Media type */
    readonly contentType?: string
    /** The body: a value, a template with expressions or form fields */
    readonly payload?: unknown
    /** Values put into places of the body */
    readonly replacements?: readonly {
      /** The place: a JSON Pointer or XPath */
      readonly target: string
      /** Kind of the place: a JSON Pointer or XPath */
      readonly targetSelectorType?: "jsonpath" | "jsonpointer" | Type | Type2
      /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
      readonly value?: unknown
      /** replace an existing value (default), add a new one or remove it */
      readonly mode?: "replace" | "add" | "remove"
      /** empty: remove only when the value is null */
      readonly when?: "empty"
    }[]
  }
  /** Conditions of a good answer; all must hold */
  readonly successCriteria?: readonly Criteria[]
  /** Values taken from the response for later steps: `$response.body#/id`, `$response.header.X`, or a selector */
  readonly outputs?: {
    readonly [name: string]:
      | string
      | {
          /** What is read: `$response.body`, `$response.header.X`, `$steps.<id>.outputs.<name>` */
          readonly context: string
          readonly selector?: Selector
          /** Kind */
          readonly type?:
            | "value"
            | "form"
            | "links"
            | "jsonpath"
            | "jsonpointer"
            | "jmespath"
            | "xpath"
            | "regex"
            | "between"
            | "css"
            | Type
            | Type2
            | Type3
          readonly match?: Match
          /** A number 0-99 or a name of (?P<name>...) */
          readonly group?: number | string
          /** Take the named groups of the regular expression, as an object */
          readonly groups?: "object"
          /** Text built from the groups of the regular expression: $1$, $2$ */
          readonly template?: string
          /** Regex flags: i, s, m */
          readonly flags?: string
          /** What of the found element is kept: text, html or xml, or attribute:<name> */
          readonly take?: string
          /** XML prefixes of the query and their addresses */
          readonly namespaces?: { readonly [name: string]: string }
          /** Read the page as html or as xml */
          readonly parse?: "html" | "xml"
          /** What of the form is kept: its fields, action, method, enctype or whole */
          readonly part?: "fields" | "action" | "method" | "enctype" | "whole"
          /** CSS selector of the pressed button of the form */
          readonly submit?: string
          /** Which option of the form is taken where the page marks none: first or random */
          readonly choose?: "first" | "random"
          /** What to do with the value before it is stored */
          readonly transform?: readonly (
            | "trim"
            | "lower"
            | "upper"
            | "number"
            | "integer"
            | "boolean"
            | "string"
            | "parse_json"
            | "url_encode"
            | "url_decode"
            | "base64_encode"
            | "base64_decode"
            | "html_unescape"
            | "first_nonempty"
            | {
                /** From and to, in characters */
                readonly slice: readonly unknown[]
              }
            | {
                /** Join a list with this text */
                readonly join: string
              }
            | {
                /** A regex and its replacement */
                readonly replace: readonly unknown[]
              }
            | {
                /** A part of the address: absolute, path, query, hash or {param: <name>} */
                readonly url:
                  | "absolute"
                  | "path"
                  | "query"
                  | "hash"
                  | {
                      /** Take this query parameter of a URL */
                      readonly param: string
                    }
              }
          )[]
          /** Operation name */
          readonly operation?: string
          /** The value when nothing is found */
          readonly default?: unknown
          /** false: a missing value is not a failure */
          readonly required?: boolean
        }
  }
  /** The load and the settings of CapacityLab */
  readonly "x-capacitylab-load"?: {
    /** When it applies; a step or a block is skipped when the condition does not hold */
    readonly when?: string | readonly string[]
    /** true: check `when` again before every step inside */
    readonly whenEach?: boolean
    /** Measure this block or step as a whole under this name */
    readonly group?: string
    /** The group succeeds when this holds after its last step */
    readonly successWhen?: string | readonly string[]
    /** The group fails when this holds after its last step */
    readonly failWhen?: string | readonly string[]
    /** Repeat the steps of the block beside the steps that follow: {every, after, maxTimes} */
    readonly background?: {
      /** From the start of a pass to the start of the next, 100ms to 1h */
      readonly every: string | number
      /** When the first pass starts; at once by default */
      readonly after?: string | number
      /** Most passes in the background */
      readonly maxTimes?: number
    }
    /** Stops the background with this name */
    readonly stopBackground?: string
    /** Iterations wait here for one another and go on at one moment */
    readonly gather?: {
      /** How many go together, or all users of the closed model */
      readonly users: number | "all"
      /** The longest wait of the first one, 1s to 10m: then those who came go */
      readonly timeout: string | number
    }
    /** continue: go on after a failure */
    readonly onError?: "end" | "continue" | "leave" | "end-user"
    /** false: a failure here does not fail the iteration */
    readonly affectsOutcome?: boolean
    /** random (default), rotate or cycle: how the branch is chosen */
    readonly pick?: "random" | "rotate" | "cycle"
    /** run (default) or user: whose passes are counted */
    readonly scope?: "run" | "user"
    /** listed (default) or random: the order of the steps inside */
    readonly order?: "listed" | "random"
    /** Most passes of this step in the whole run */
    readonly maxTotal?: number
    /** Least time between two passes of this step; the others skip it */
    readonly atMostEvery?: string | number
    /** Spread of atMostEvery, 0-0.5 of it */
    readonly jitter?: number
    /** Values the step computes itself; they join its outputs */
    readonly set?: {}
    /** A step without a request that waits */
    readonly pause?: unknown
    /** In place of a request: wait, give outputs and fail as often as told */
    readonly simulate?: {
      /** How long the simulated step takes */
      readonly duration: unknown
      /** How the simulated step ends */
      readonly outcome?: {
        /** Share of passes that fail, 0-1 */
        readonly fail: number
      }
      /** Values the simulated step gives */
      readonly outputs?: { readonly [name: string]: unknown }
    }
    /** Repeat the whole block when it fails: {times, delay, reset} */
    readonly retry?: {
      /** How many times */
      readonly times: number
      /** Pause before the next attempt */
      readonly delay?: string | number
      /** true: forget the remembered values before the repeat */
      readonly reset?: boolean
      /** Failures that are repeated */
      readonly on?: readonly string[]
    }
    /** Run the steps this many times */
    readonly repeat?:
      | number
      | string
      | {
          /** How many times */
          readonly times: number | string
          /** At most this many rounds */
          readonly max?: number
          /** Name of the loop for $loop.<name>.index */
          readonly as?: string
          /** Outputs kept as lists, one value per pass */
          readonly collect?: readonly string[]
        }
    /** Run once for each value of a list */
    readonly foreach?: {
      /** The list: `$steps.<id>.outputs.<name>` */
      readonly in: string
      /** Name of the loop for $loop.<name>.index */
      readonly as?: string
      /** Most items that are taken */
      readonly max?: number
      /** First item */
      readonly from?: number
      /** The item to stop before */
      readonly to?: number
      /** Items in work at once */
      readonly concurrency?: number
      /** A failed item: end (default) or continue with the others */
      readonly onError?: "end" | "continue"
    }
    /** Run while the condition holds, checked before a pass */
    readonly while?: string | readonly string[]
    /** Run until the condition holds, checked after a pass */
    readonly until?: string | readonly string[]
    /** Run for this long */
    readonly during?: string | number
    /** Most passes of the loop */
    readonly maxTimes?: number
    /** Longest time of the loop */
    readonly maxDuration?: string | number
    /** A loop at its limit: fail (default) or continue; a step at maxTotal: skip (default) or end */
    readonly onLimit?: "fail" | "continue" | "skip" | "end"
    /** Least time from one pass to the next */
    readonly pace?: string | number
    /** true: the end of `during` cuts the pass in flight */
    readonly cut?: boolean
    /** Name of the loop for $loop.<name>.index */
    readonly as?: string
    /** Outputs kept as lists, one value per pass */
    readonly collect?: readonly string[]
    /** Steps in order */
    readonly steps?: readonly Step[]
    /** Steps instead of a skipped one */
    readonly else?: {
      /** Steps in order */
      readonly steps?: readonly Step[]
    }
    /** The value that chooses a case */
    readonly switch?: string
    /** Steps by value of `switch` */
    readonly cases?: {
      readonly [name: string]: {
        /** Steps in order */
        readonly steps?: readonly Step[]
      }
    }
    /** Steps when no case of `switch` fits */
    readonly default?:
      | "skip"
      | {
          /** Steps in order */
          readonly steps?: readonly Step[]
        }
    /** One branch by weight */
    readonly choose?: readonly {
      /** Steps in order */
      readonly steps?: readonly Step[]
      /** Its name */
      readonly name: string
      /** Weight of the branch */
      readonly weight: number
    }[]
    /** Share of passes that run the step, 0-1 */
    readonly probability?: number
    /** Switches the part off; the text says why */
    readonly disabled?: string
    /** The step is messages over TCP or TLS; `target` names an entry of `endpoints` */
    readonly socket?: {
      /** What it goes to, by its name */
      readonly target: string
    }
    /** The step is a Redis command; `target` names an entry of `endpoints` */
    readonly redis?: {
      /** What it goes to, by its name */
      readonly target: string
    }
    /** The step is a datagram and its answer; `target` names an entry of `endpoints` */
    readonly udp?: {
      /** What it goes to, by its name */
      readonly target: string
    }
    /** The step is an MQTT action; `target` names an entry of `endpoints` */
    readonly mqtt?: {
      /** The broker, by its name in `endpoints` */
      readonly target: string
    }
    /** The step is a PostgreSQL query or transaction; `target` names an entry of `endpoints` */
    readonly sql?: {
      /** What it goes to, by its name */
      readonly target: string
    }
    /** The step is a record written to Kafka or waited for; `target` names an entry of `endpoints` */
    readonly kafka?: {
      /** The brokers, by their name in `endpoints` */
      readonly target: string
    }
    readonly defaults?: Defaults
    readonly auth?: Auth
    readonly sign?: Sign
    readonly compression?: Compression
    /** Cookies an iteration starts with, the jar and the changes of a step, or off */
    readonly cookies?:
      | "off"
      | {
          /** Name of another cookie jar for this step, such as admin */
          readonly jar?: string
          /** Forget the cookies before the request: all or session */
          readonly clear?: "all" | "session"
          /** Names of cookies to forget before the request */
          readonly delete?: readonly string[]
          /** Write these values */
          readonly set?: readonly Initial[]
        }
    readonly capture?: Capture
    readonly errorText?: ErrorText
    /** false: a failed check does not show what it received */
    readonly errorValues?: boolean
    /** The virtual host: goes into Host in place of the name of the target */
    readonly host?: string
    /** A line for the log after the step, up to 1024 characters */
    readonly log?: string
    /** Changes of what the user remembers after the step: {set, reset, on}, or a list */
    readonly user?: User | readonly User[]
    /** What the step puts into a store after its last attempt: {store, value}, for a map with a key */
    readonly put?: Put | readonly Put[]
    /** The step sends these deliveries: {<name of deliveries>: <key of the message>} */
    readonly delivers?: { readonly [name: string]: string }
    /** The iteration goes on once this delivery of the step has arrived; lost, it fails */
    readonly await?: string
    /** Writes one row of a file of `captures` after the last attempt of the step: {file, fields} */
    readonly save?: {
      /** After what outcome the row is written: success (default), failure or always */
      readonly on?: "success" | "failure" | "always"
      /** Name of the file in x-capacitylab-load.captures */
      readonly file: string
      /** Columns of the row: {<name>: <value or expression>}, up to 32 */
      readonly fields: { readonly [name: string]: unknown }
    }
    readonly redact?: Redact
    /** The step is a gRPC call: {schema, deadline, ok, refusals} */
    readonly grpc?: {
      /** Name in `data` of the description of the service */
      readonly schema?: string
      /** The message without a .proto file, in place of schema: {contentType, body} */
      readonly codec?: {
        /** Content-Type of the call, e.g. application/grpc+json */
        readonly contentType: string
        /** What the messages are: json, text or bytes */
        readonly body: "json" | "text" | "bytes"
      }
      /** Longest time of the call, e.g. 2s */
      readonly deadline?: string
      /** gRPC codes of a good answer */
      readonly ok?: readonly Ok[]
      /** Value of :authority in place of the target's host */
      readonly authority?: string
      /** Largest message to receive, e.g. 8MiB */
      readonly maxReceive?: string
      /** Largest message to send, e.g. 8MiB */
      readonly maxSend?: string
      /** gzip: the messages of the request are compressed */
      readonly compression?: "gzip"
      /** gRPC codes that are a refusal of the business and not an error */
      readonly refusals?: readonly {
        /** Name of the refusal in the report */
        readonly id: string
        /** gRPC codes of this refusal */
        readonly codes: readonly Ok[]
      }[]
      /** The messages in order */
      readonly messages?: readonly (
        | Messages5
        | Messages6
        | {
            /** How long to stay */
            readonly hold: string | number
          }
        | {
            /** Messages sent again and again: {count, for or until, max, every, messages} */
            readonly repeat: {
              /** Exactly this many rounds */
              readonly count?: number
              /** No round starts after this time */
              readonly for?: string | number
              /** Rounds until this message comes */
              readonly until?:
                | {
                    /** The text holds this */
                    readonly contains: string
                  }
                | {
                    /** The text is exactly this */
                    readonly exactly: string
                  }
                | MessageCondition2
                | MessageCondition3
                | MessageCondition4
                | MessageCondition5
                | MessageCondition6
                | MessageCondition7
                | MessageCondition8
                | {
                    /** The JSONPath selects something */
                    readonly jsonpath: string
                  }
                | MessageCondition9
                | MessageCondition10
                | MessageCondition11
                | Objects_
                | MessageCondition12
                | readonly MessageCondition[]
              /** At most this many rounds */
              readonly max?: number
              /** From the start of a round to the start of the next, e.g. 2s or 2s-5s */
              readonly every?: string | number
              /** The messages of a round */
              readonly messages: readonly (
                | Messages5
                | Messages6
                | {
                    /** How long to stay */
                    readonly hold: string | number
                  }
              )[]
            }
          }
        | {
            /** The client ends its half of the stream; the server may still send */
            readonly halfClose: true
          }
        | {
            /** The client cancels the call here */
            readonly cancel: true
          }
      )[]
      /** Replies to the server's messages */
      readonly answer?: readonly {
        readonly when: When5
        /** What is sent */
        readonly send: unknown
        /** Pause before the reply */
        readonly after?: string | number
        /** Wait for the acknowledgement of the event and measure it: {args, timeout} */
        readonly ack?: true
        readonly reply?: Reply2
        /** How long to wait */
        readonly timeout?: string | number
        /** Its name */
        readonly name?: string
      }[]
      /** A message sent at an interval */
      readonly heartbeat?: {
        /** Interval */
        readonly every: string | number
        /** What is sent */
        readonly send: unknown
      }
      /** Most that a session keeps unsent, e.g. 1MiB */
      readonly sendQueue?: string | number
      /** Values taken from events */
      readonly capture?: readonly {
        readonly when?: When5
        /** Which value is kept: last (default) or first */
        readonly on?: "last" | "first"
        /** Write these values */
        readonly set: { readonly [name: string]: string }
      }[]
      /** Counts of events by name */
      readonly tally?: { readonly [name: string]: Tally }
      /** How long to stay */
      readonly hold?: string
      /** The message after which the call is closed as a success */
      readonly until?:
        | {
            /** The text holds this */
            readonly contains: string
          }
        | {
            /** The text is exactly this */
            readonly exactly: string
          }
        | MessageCondition2
        | MessageCondition3
        | MessageCondition4
        | MessageCondition5
        | MessageCondition6
        | MessageCondition7
        | MessageCondition8
        | {
            /** The JSONPath selects something */
            readonly jsonpath: string
          }
        | MessageCondition9
        | MessageCondition10
        | MessageCondition11
        | Objects_
        | MessageCondition12
        | readonly MessageCondition[]
      /** Events that must come */
      readonly expect?: readonly Tally[]
      /** Events that are a failure */
      readonly error?: readonly Tally[]
      /** Checks of the whole stream */
      readonly assert?: readonly (
        | MessageCondition2
        | {
            /** JSON Pointer into the message */
            readonly pointer: string
            /** Any of these values */
            readonly in: readonly unknown[]
          }
        | MessageCondition4
        | {
            /** JSON Pointer into the message */
            readonly pointer: string
            /** The text holds this */
            readonly contains: string
          }
      )[]
      /** Where the time of a message starts: from the previous message or from the last one sent */
      readonly messageTime?: {
        /** start of the call, the last message sent, or the last one received */
        readonly from: "start" | "sent" | "received"
      }
    }
    /** The step is a GraphQL request: {document, operation, variables, errors}, or subscriptions of one WebSocket: {subscriptions, connectionParams, protocol, errors} */
    readonly graphql?:
      | {
          /** Name of a .graphql file from data, or the text of the query */
          readonly document: string
          /** Which operation of the document to run, when it has several */
          readonly operation?: string
          /** Values of the variables; expressions work */
          readonly variables?: { readonly [name: string]: unknown }
          /** Which errors fail the step: any_error (default), no_data or ignore */
          readonly errors?: "any_error" | "no_data" | "ignore"
          /** Send the SHA-256 of the query instead of its text: automatic sends the text when the server asks for it, only never does */
          readonly persisted?: "automatic" | "only"
          /** GET puts the query into the address, so a CDN can cache it */
          readonly method?: "GET"
        }
      | {
          /** graphql-transport-ws (default) or the older graphql-ws */
          readonly protocol?: "graphql-transport-ws" | "graphql-ws"
          /** What connection_init carries, usually a token */
          readonly connectionParams?: { readonly [name: string]: unknown }
          /** Which errors fail the step: any_error (default), no_data or ignore */
          readonly errors?: "any_error" | "no_data" | "ignore"
          /** Up to 16 subscriptions of one connection: {document, operation, variables, events, timeout, checks, capture} */
          readonly subscriptions: readonly {
            /** Name of a .graphql file from data, or the text of the subscription */
            readonly document: string
            /** Which operation of the document to subscribe to, when it has several */
            readonly operation?: string
            /** Values of the variables; expressions work */
            readonly variables?: { readonly [name: string]: unknown }
            /** Events to wait for, up to 10000. 1 by default, but 0 where the step subscribes on a session that stays open */
            readonly events?: number
            /** How long to wait for all of them, 30s by default */
            readonly timeout?: string | number
            /** What every event must satisfy; pointers start at its payload */
            readonly checks?:
              | {
                  /** The text holds this */
                  readonly contains: string
                }
              | {
                  /** The text is exactly this */
                  readonly exactly: string
                }
              | MessageCondition2
              | MessageCondition3
              | MessageCondition4
              | MessageCondition5
              | MessageCondition6
              | MessageCondition7
              | MessageCondition8
              | {
                  /** The JSONPath selects something */
                  readonly jsonpath: string
                }
              | MessageCondition9
              | MessageCondition10
              | MessageCondition11
              | Objects_
              | MessageCondition12
              | readonly MessageCondition[]
            /** Values to keep: a name to a JSON Pointer in the payload */
            readonly capture?: { readonly [name: string]: string }
          }[]
        }
    /** Bounds of Apdex, the share of fast answers: {satisfied, tolerated, at_least} */
    readonly apdex?: {
      /** A fast answer takes at most this, e.g. 500ms */
      readonly satisfied: string | number
      /** A bearable answer takes at most this; default: four times satisfied */
      readonly tolerated?: string | number
    }
    /** The step is a SOAP request: the envelope and its headers are written for it */
    readonly soap?: {
      /** 1.1 or 1.2: the namespace of the envelope, Content-Type and where the action goes */
      readonly version: "1.1" | "1.2"
      /** SOAPAction of 1.1, the action parameter of Content-Type in 1.2 */
      readonly action?: string
      /** Prefixes the parts use, declared on the envelope */
      readonly namespaces?: { readonly [name: string]: string }
      /** XML inside the Header */
      readonly header?: string
      /** XML inside the Body; values are escaped, {xml: $inputs.part} is put as it is */
      readonly body: string
      /** true: a Fault is the right answer, and one without it fails */
      readonly expectFault?: boolean
    }
    /** The step is a Socket.IO session: {transport, namespace, auth, messages, onConnected, answer, capture, tally, reconnect} */
    readonly socketio?: {
      /** websocket (default), or polling: an HTTP handshake first, as browsers do */
      readonly transport?: "websocket" | "polling"
      /** The namespace to join, / by default */
      readonly namespace?: string
      /** What the client presents to the namespace, usually {token} */
      readonly auth?: { readonly [name: string]: unknown }
      /** Sent after every joining, before messages go on */
      readonly onConnected?: readonly (OnConnected | OnConnected2)[]
      /** In order: {emit, ack, name}, {expect: {event, args}, timeout}, {hold}, {repeat} */
      readonly messages?: readonly (
        | OnConnected
        | OnConnected2
        | {
            /** How long to stay */
            readonly hold: string | number
          }
        | {
            /** Messages sent again and again: {count, for or until, max, every, messages} */
            readonly repeat: {
              /** Exactly this many rounds */
              readonly count?: number
              /** No round starts after this time */
              readonly for?: string | number
              /** Rounds until this message comes */
              readonly until?: {
                /** Name of the event */
                readonly event: string
                readonly args?: Args
              }
              /** At most this many rounds */
              readonly max?: number
              /** From the start of a round to the start of the next, e.g. 2s or 2s-5s */
              readonly every?: string | number
              /** The messages of a round */
              readonly messages: readonly (
                | OnConnected
                | OnConnected2
                | {
                    /** How long to stay */
                    readonly hold: string | number
                  }
              )[]
            }
          }
      )[]
      /** Values kept as $session.<name>: {event, args, on, set}, pointers start at the arguments */
      readonly capture?: readonly {
        /** Name of the event */
        readonly event: string
        readonly args?: Args
        /** Which value is kept: last (default) or first */
        readonly on?: "last" | "first"
        /** Write these values */
        readonly set: { readonly [name: string]: string }
      }[]
      /** Events counted by condition: {<name>: {event, args}} */
      readonly tally?: {
        readonly [name: string]: {
          /** Name of the event */
          readonly event: string
          readonly args?: Args
        }
      }
      /** Events answered whenever they come: {when: {event, args}, emit, after, ack, name} */
      readonly answer?: readonly {
        /** When it applies; a step or a block is skipped when the condition does not hold */
        readonly when: {
          /** Name of the event */
          readonly event: string
          readonly args?: Args
        }
        /** The event: its name and up to 16 arguments */
        readonly emit: readonly unknown[]
        /** Pause before the reply */
        readonly after?: string | number
        readonly ack?: Ack
        /** Its name */
        readonly name?: string
      }[]
      /** Come back after a break: {maxAttempts, delay, backoff, maxDelay, jitter, on} */
      readonly reconnect?: {
        /** Attempts in a row, 1 to 20; default 10 */
        readonly maxAttempts?: number
        /** The pause before the first attempt; default 1s */
        readonly delay?: string | number
        /** How many times longer each next pause is; default 2 */
        readonly backoff?: number
        /** The longest pause; default 30s */
        readonly maxDelay?: string | number
        /** The random part of a pause, 0 to 1; 0 brings everybody back at once; default 0.5 */
        readonly jitter?: number
        /** What counts as a break: broken (default) and close codes of the server */
        readonly on?: readonly ("broken" | number)[]
      }
    }
    /** The step calls one AWS service: the request is written for it, `auth: aws-sigv4` signs it */
    readonly aws?: {
      /** Name of the source with the address of the service; not needed with one source */
      readonly target?: string
      /** Invoke a function */
      readonly lambda?: {
        /** Name or ARN of the function */
        readonly function: string
        /** Version or alias */
        readonly qualifier?: string
        /** RequestResponse (default) waits for the answer, Event only queues the call, DryRun checks the rights */
        readonly invocation?: "RequestResponse" | "Event" | "DryRun"
        /** JSON the function gets */
        readonly event?: unknown
      }
      /** Send 1 to 10 messages with SendMessageBatch */
      readonly sqs?: {
        /** URL of the queue */
        readonly queue: string
        /** The messages; a refused one fails the step as partial_failure */
        readonly messages: readonly {
          /** Text as it is, any other JSON as its text */
          readonly body: unknown
          /** Order holds inside a group; every message of a .fifo queue or topic needs it */
          readonly groupId?: string
          /** The broker drops a repeat within 5 minutes; without it every message has its own */
          readonly deduplicationId?: string
          /** 0 to 900: the queue shows the message later */
          readonly delaySeconds?: number
          /** String attributes of the message */
          readonly attributes?: { readonly [name: string]: string }
        }[]
      }
      /** Publish 1 to 10 messages with PublishBatch */
      readonly sns?: {
        /** ARN of the topic */
        readonly topic: string
        /** The messages; a refused one fails the step as partial_failure */
        readonly messages: readonly {
          /** Text as it is, any other JSON as its text */
          readonly body: unknown
          /** Subject of the notification */
          readonly subject?: string
          /** Order holds inside a group; every message of a .fifo queue or topic needs it */
          readonly groupId?: string
          /** The broker drops a repeat within 5 minutes; without it every message has its own */
          readonly deduplicationId?: string
          /** String attributes of the message */
          readonly attributes?: { readonly [name: string]: string }
        }[]
      }
      /** Put 1 to 500 records with PutRecords */
      readonly kinesis?: {
        /** Name or ARN of the stream */
        readonly stream: string
        /** The records; a refused one fails the step as partial_failure */
        readonly records: readonly {
          /** Text as it is, any other JSON as its text; sent as base64 */
          readonly data: unknown
          /** Picks the shard: a key that repeats loads one shard */
          readonly partitionKey: string
        }[]
      }
      /** Put 1 to 10 events with PutEvents */
      readonly eventbridge?: {
        /** The events; a refused one fails the step as partial_failure */
        readonly events: readonly {
          /** Who sent the event */
          readonly source: string
          /** What happened */
          readonly detailType: string
          /** JSON of the event */
          readonly detail: unknown
          /** Name or ARN of the bus; without it the default one */
          readonly bus?: string
          /** ARNs the event is about */
          readonly resources?: readonly string[]
        }[]
      }
    }
    /** The step calls Google Cloud Pub/Sub: `auth: oauth2` gives the token */
    readonly pubsub?: {
      /** Name of the source with the address of the service; not needed with one source */
      readonly target?: string
      /** Publish messages */
      readonly publish?: {
        /** projects/<project>/topics/<name> */
        readonly topic: string
        /** 1 to 1000 messages */
        readonly messages: readonly {
          /** Text as it is, any other JSON as its text; sent as base64 */
          readonly data: unknown
          /** String attributes of the message */
          readonly attributes?: { readonly [name: string]: string }
          /** Messages of one key arrive in order */
          readonly orderingKey?: string
        }[]
      }
      /** Take messages of a subscription */
      readonly pull?: {
        /** projects/<project>/subscriptions/<name> */
        readonly subscription: string
        /** 1 to 1000, 1 by default */
        readonly maxMessages?: number
      }
      /** Confirm messages taken by pull */
      readonly acknowledge?: {
        /** projects/<project>/subscriptions/<name> */
        readonly subscription: string
        /** A list of ids or one expression that gives it */
        readonly ackIds: string | readonly string[]
      }
    }
    /** The step works with an object store that speaks S3: `auth: aws-sigv4` signs the request */
    readonly s3?: {
      /** Name of the source with the address of the store; not needed with one source */
      readonly target?: string
      /** The bucket goes into the path; without it the bucket is in the host of the source */
      readonly bucket?: string
      /** List objects, 1000 at most */
      readonly list?: {
        /** Only keys that start with it */
        readonly prefix?: string
        /** Groups keys up to this text, usually / */
        readonly delimiter?: string
        /** 1 to 1000 */
        readonly maxKeys?: number
        /** NextContinuationToken of the page before */
        readonly continuationToken?: string
      }
      /** Read an object */
      readonly get?: {
        /** Key of the object */
        readonly key: string
        /** Bytes to read: 0-1023, 1024- or -512; the answer is 206 */
        readonly range?: string
      }
      /** Write an object */
      readonly put?: {
        /** Key of the object */
        readonly key: string
        /** A binary name of `data` in README.md: its bytes are the object */
        readonly file?: string
        /** Size of a generated object, up to 100MiB */
        readonly bytes?: string | number
        /** application/octet-stream by default */
        readonly contentType?: string
      }
      /** Copy an object inside the store */
      readonly copy?: {
        /** Key of the new object */
        readonly key: string
        /** <bucket>/<key> of the old one */
        readonly from: string
      }
      /** Delete an object */
      readonly delete?: {
        /** Key of the object */
        readonly key: string
      }
      /** Upload a generated object in parts; an upload that did not finish is aborted */
      readonly upload?: {
        /** Key of the object */
        readonly key: string
        /** Size of the object, up to 5GiB */
        readonly bytes: string | number
        /** 5MiB to 100MiB, 8MiB by default; an upload has at most 600 parts */
        readonly partSize?: string | number
        /** Parts sent at once: 1 to 16, 4 by default */
        readonly parallel?: number
      }
    }
    /** The step is a message to an MCP server over Streamable HTTP */
    readonly mcp?: {
      /** 2026-07-28 works without a session; an older version opens one session per iteration */
      readonly version: "2026-07-28" | "2025-11-25" | "2025-06-18" | "2025-03-26"
      /** Call a tool: the run really calls it */
      readonly call?: {
        /** Name of the tool */
        readonly tool: string
        /** Arguments of the tool */
        readonly arguments?: { readonly [name: string]: unknown }
      }
      /** URI of a resource to read */
      readonly read?: string
      /** Get a prompt */
      readonly prompt?: {
        /** Name of the prompt */
        readonly name: string
        /** Arguments of the prompt */
        readonly arguments?: { readonly [name: string]: unknown }
      }
      /** tools, resources or prompts: the whole list, up to 100 pages */
      readonly list?: "tools" | "resources" | "prompts"
      /** A name of `data` in README.md: the file of `capacitylab-load mcp describe`, arguments are checked by it */
      readonly tools?: string
      /** Mcp-Param headers of 2026-07-28: name and JSON Pointer in the arguments; the file of `tools` gives them itself */
      readonly headers?: { readonly [name: string]: string }
      /** iteration: a session of an older version lives for one iteration */
      readonly session?: "iteration"
      /** Time for one message, 1s to 10m, 60s by default */
      readonly timeout?: string
    }
    /** full, basic or off: how closely the requests are counted */
    readonly measure?: "full" | "basic" | "off"
    /** Protobuf messages */
    readonly protobuf?: {
      /** The data entry with the .proto file */
      readonly schema: string
      /** The message the body is sent as */
      readonly request?: string
      /** The message the answer is read as */
      readonly response?: string
    }
    /** Unwrap the answer before checks, criteria and outputs read it: rules in order */
    readonly decode?: readonly {
      /** JSON Pointer of the value to unwrap; without it, the whole body */
      readonly at?: string
      /** Transforms in order, up to 8; protobuf names a schema and a message */
      readonly as: readonly (
        | "base64"
        | "base64url"
        | "hex"
        | "gunzip"
        | "inflate"
        | "urlencoded"
        | "json_string"
        | "jwt_payload"
        | {
            /** Protobuf messages */
            readonly protobuf: {
              /** The data entry with the .proto file */
              readonly schema: string
              /** Full name of the message */
              readonly message: string
            }
          }
      )[]
    }[]
    /** A WebSocket session or an SSE stream that lives between steps: {open: <name>}, {use: <name>} or {close: <name>} */
    readonly session?:
      | {
          /** Opens the session under this name */
          readonly open: string
          /** Keeps messages nobody waited for, so that a later expect finds them */
          readonly lookback?: {
            /** How many messages are kept, up to 1000 */
            readonly messages: number
            /** How long a message is kept, e.g. 30s, up to 10m */
            readonly age: string | number
          }
        }
      | {
          /** Works on the open session with this name */
          readonly use: string
        }
      | {
          /** Closes the session with this name */
          readonly close: string
        }
    /** true: keep the Server-Timing of answers by name */
    readonly serverTiming?: boolean
    /** Labels that split the results: {name: value} */
    readonly labels?: { readonly [name: string]: string | number | boolean }
    /** Values kept with request examples only */
    readonly metadata?: { readonly [name: string]: string | number | boolean }
    /** What the step adds to your own metrics */
    readonly record?: readonly {
      /** Name of a metric from x-capacitylab-load.metrics */
      readonly metric: string
      /** Labels of the recorded value */
      readonly labels?: { readonly [name: string]: string | number | boolean }
      /** always: also after a failed step */
      readonly on?: "always"
      /** A number, an expression or a comparison that gives true or false */
      readonly value: string | number | boolean
    }[]
    readonly redirects?: Redirects
    readonly timeouts?: Timeouts
    /** Statuses of a good answer */
    readonly expectedStatuses?: readonly (number | string)[]
    /** Checks and statuses for many steps at once; off on a step */
    readonly defaultChecks?: "off"
    /** HTTP method */
    readonly method?: string
    /** Properties of the parts of a multipart body, by number from 0 */
    readonly parts?: {
      readonly [name: string]: {
        /** Media type */
        readonly contentType?: string
        /** File name sent in an upload */
        readonly filename?: string
        /** Content-ID of the part */
        readonly contentId?: string
        /** form-data, attachment or inline */
        readonly disposition?: "form-data" | "attachment" | "inline"
        /** HTTP headers */
        readonly headers?: { readonly [name: string]: string }
      }
    }
    /** Encoding of the answer's text in place of the one in Content-Type */
    readonly charset?: "utf-8" | "iso-8859-1" | "windows-1251" | "utf-16" | "utf-16le" | "utf-16be"
    /** Compress the body of the request: gzip, deflate or zstd */
    readonly requestCompression?: "gzip" | "deflate" | "zstd"
    /** Break off the request after this time, as a user who leaves the page */
    readonly abort?: {
      /** From the start of the request: 800ms, or {min, max} for a random moment */
      readonly after:
        | string
        | {
            /** Earliest moment */
            readonly min: string
            /** Latest moment */
            readonly max: string
          }
      /** Which share of the requests, 1%…100% */
      readonly share?: string
    }
    readonly network?: Network
    /** Send Expect: 100-continue and hold the body until the server agrees */
    readonly expectContinue?:
      | true
      | {
          /** Send the body anyway after this time, 0s…10s; 1s when not named */
          readonly after: string
        }
    /** Query parameters */
    readonly query?: {
      readonly [name: string]: {
        /** How a list is written: form, spaceDelimited or pipeDelimited */
        readonly style?: "form" | "spaceDelimited" | "pipeDelimited"
        /** true: a list becomes several parameters of one name */
        readonly explode?: boolean
        /** true: it may be absent */
        readonly optional?: boolean
        /** true: characters such as `/` and `?` are sent as they are */
        readonly allowReserved?: boolean
      }
    }
    /** The whole address of the request, a value of an earlier answer: $steps.<id>.outputs.<name> */
    readonly url?: string
    /** Send a form of an earlier page as a browser does: {from, selector, submit, choose, fields} */
    readonly form?: {
      /** The step that loaded the page, $steps.<id>, or an output with its HTML */
      readonly from: string
      /** CSS selector of the form */
      readonly selector: string
      /** CSS selector of the pressed button */
      readonly submit?: string
      /** Which option is taken where the page marks none: first or random */
      readonly choose?: "first" | "random"
      /** Fields to replace or add; null drops one */
      readonly fields?: { readonly [name: string]: null | boolean | number | string }
    }
    /** Browser cache: conditional, browser or off for a workflow; a step passes it by with bypass or empties it with clear */
    readonly cache?: "bypass" | "clear"
    /** Load what the page of this step shows, as a browser does: true, or {include, exclude, failStep, names} */
    readonly resources?:
      | true
      | {
          /** Only paths that match one of these masks; * is any text */
          readonly include?: readonly string[]
          /** Not the paths that match one of these masks */
          readonly exclude?: readonly string[]
          /** true: a failed resource fails the iteration */
          readonly failStep?: boolean
          /** one: one row of the summary for the step; path: a row for every path */
          readonly names?: "one" | "path"
        }
    /** How the target gets the number of the trace: {propagation, baggage, hosts, off}, or off */
    readonly trace?:
      | "off"
      | {
          /** Trace headers to send: w3c, b3, b3multi, jaeger */
          readonly propagation?: readonly ("w3c" | "b3" | "b3multi" | "jaeger")[]
          readonly baggage?: Baggage
          /** Hosts outside the targets that get the trace too */
          readonly hosts?: readonly string[]
        }
    /** Request a link of an earlier page: {from, selector, match, path, exclude} */
    readonly follow?: {
      /** The step that loaded the page, $steps.<id>, or an output with its HTML */
      readonly from: string
      /** CSS selector of the links */
      readonly selector: string
      /** Which of the links: first (default), last, random or a number from 0 */
      readonly match?: "first" | "last" | "random" | number
      /** Only the links whose path matches this mask */
      readonly path?: string
      /** Not the links whose path matches one of these masks */
      readonly exclude?: readonly string[]
    }
    /** Names a defaultChecks rule finds steps by, up to 20 */
    readonly tags?: readonly string[]
  }
}
type SourceDescriptions = {
  /** Its name */
  readonly name: string
  /** Path or URL of the OpenAPI description; it is not fetched */
  readonly url: string
  /** Kind */
  readonly type?: "openapi"
}
type Selector =
  | string
  | {
      /** Text right before the wanted value (type between) */
      readonly left: string
      /** Text right after the wanted value (type between) */
      readonly right: string
    }
type Type = {
  /** Kind */
  readonly type: "jsonpath"
  /** Version, a text */
  readonly version: "rfc9535"
}
type Type2 = {
  /** Kind */
  readonly type: "jsonpointer"
  /** Version, a text */
  readonly version: "rfc6901"
}
type Type3 = {
  /** Kind */
  readonly type: "xpath"
  /** Version, a text */
  readonly version: "xpath-31" | "xpath-30" | "xpath-20" | "xpath-10"
}
type Match =
  | "first"
  | "last"
  | "random"
  | "all"
  | "count"
  | number
  | {
      /** How many different values to take, 1-100 */
      readonly sample: number
      /** The least; fewer count as no value */
      readonly min?: number
    }
type SuccessActions =
  | {
      /** Its name */
      readonly name: string
      /** Kind */
      readonly type: "end" | "goto" | "retry"
      /** Name of the step, unique in the workflow; steps of one name are one operation of the report */
      readonly stepId?: string
      /** Name of the workflow */
      readonly workflowId?: string
      /** Path, query, header and cookie values of the request */
      readonly parameters?: readonly Parameters[]
      /** Conditions the action needs; all must hold */
      readonly criteria?: readonly Criteria[]
      /** How many times to repeat */
      readonly retryLimit?: number
      /** Seconds before the repeat */
      readonly retryAfter?: number
      /** The load and the settings of CapacityLab */
      readonly "x-capacitylab-load"?: {
        /** Leave the loop: true, or the name of an outer loop */
        readonly break?: true | string
        /** Go to the next pass of the loop: true, or the name of an outer loop */
        readonly continue?: true | string
        /** End the user or the whole run */
        readonly stop?: {
          /** How: graceful lets iterations in flight finish, now cuts them, mark only notes it, user ends this user */
          readonly mode: "graceful" | "now" | "mark" | "user"
          /** After this many times or this long */
          readonly after?: number
          /** The outcome of a run stopped here */
          readonly verdict?: "fail" | "inconclusive"
          /** The text shown for it; it may hold `{$...}` values */
          readonly reason?: string
        }
      }
    }
  | Parameters2
type Parameters =
  | {
      /** Its name */
      readonly name: string
      /** Where the value goes: path, query, header, cookie or querystring */
      readonly in?: "path" | "query" | "querystring" | "header" | "cookie"
      /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
      readonly value: unknown
    }
  | Parameters2
type Parameters2 = {
  /** A part of `components`: "$components.parameters.<name>" */
  readonly reference?: string
  /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
  readonly value?: unknown
}
type Criteria = {
  /** An expression: `$statusCode == 200`, `$response.body#/status == 'ok'` */
  readonly condition: string
  /** What is read: `$response.body`, `$response.header.X`, `$steps.<id>.outputs.<name>` */
  readonly context?: string
  /** Kind */
  readonly type?: "simple" | "jsonpath" | "jmespath" | Type
}
type Defaults = {
  /** HTTP headers */
  readonly headers?: { readonly [name: string]: Headers }
  /** Query parameters */
  readonly query?: { readonly [name: string]: Headers }
  /** How long to wait */
  readonly timeout?: string | null
  /** Largest answer that is read, bytes */
  readonly maxResponseBytes?: number | null
  /** A step without a request that waits */
  readonly pause?: unknown
  /** Repeat the whole block when it fails: {times, delay, reset} */
  readonly retry?: unknown
  /** continue: go on after a failure */
  readonly onError?: string | null
}
type Headers =
  | string
  | number
  | boolean
  | {
      /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
      readonly value: string | number | boolean
      /** The target it is for, by its name */
      readonly source?: string
    }
  | null
type Auth =
  | {
      /** Kind */
      readonly type: "basic"
      /** User name */
      readonly username: string
      readonly password: Password
    }
  | {
      /** Kind */
      readonly type: "digest"
      /** User name */
      readonly username: string
      readonly password: Password
    }
  | {
      /** Kind */
      readonly type: "jwt"
      /** HS256, HS384, HS512, RS256, PS256, ES256 or EdDSA */
      readonly alg: "HS256" | "HS384" | "HS512" | "RS256" | "PS256" | "ES256" | "EdDSA"
      readonly key: Key
      /** How the key is written */
      readonly keyEncoding?: "utf8" | "base64" | "hex"
      /** Key id in the header of the token */
      readonly kid?: string
      /** Claims of the token */
      readonly claims?: { readonly [name: string]: unknown }
      /** Header that carries the token */
      readonly header?: string
      /** Text before the token, "Bearer " by default */
      readonly prefix?: string
      /** How long one token serves several requests */
      readonly reuse?: "iteration" | "expiry"
      /** How long the token is valid */
      readonly ttl?: string
    }
  | {
      /** Kind */
      readonly type: "oauth2"
      /** Address that gives the token */
      readonly tokenUrl: string
      /** client_credentials, password or refresh_token */
      readonly grant: "client_credentials" | "password" | "refresh_token"
      /** Id of the client */
      readonly clientId: string
      /** Secret of the client: {secret: NAME} */
      readonly clientSecret?:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | string
      /** How the client proves itself: basic, body or jwt */
      readonly clientAuth?: "basic" | "body" | "jwt"
      /** User name */
      readonly username?: string
      readonly password?: Password
      /** The refresh token: {secret: NAME} or an expression */
      readonly refreshToken?:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | string
      /** Scopes of the token, separated by spaces */
      readonly scope?: string
      /** The service the token is for */
      readonly audience?: string
      /** Extra fields of the token request, up to 8 */
      readonly params?: { readonly [name: string]: string }
      /** One token for the run, or one for each user */
      readonly share?: "run" | "user"
      /** The signed JWT of `clientAuth: jwt` */
      readonly assertion?: {
        /** HS256, HS384, HS512, RS256, PS256, ES256 or EdDSA */
        readonly alg: "HS256" | "HS384" | "HS512" | "RS256" | "PS256" | "ES256" | "EdDSA"
        readonly key: Key
        /** How the key is written */
        readonly keyEncoding?: "utf8" | "base64" | "hex"
        /** Key id in the header of the token */
        readonly kid?: string
        /** How long the token is valid */
        readonly ttl?: string
      }
    }
  | {
      /** Kind */
      readonly type: "aws-sigv4"
      /** AWS service in the signature: s3, execute-api, ... */
      readonly service: string
      /** AWS region in the signature */
      readonly region: string
      /** AWS access key id */
      readonly accessKeyId:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | string
      /** AWS secret key: {secret: NAME} */
      readonly secretAccessKey:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | string
      /** Token of temporary AWS credentials: {secret: NAME} */
      readonly sessionToken?:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | string
      /** signed or unsigned: whether the body is part of the signature */
      readonly payload?: "signed" | "unsigned"
      /** Sign the address instead of a header; how long the link lives */
      readonly presign?: string
    }
  | "none"
type Password =
  | {
      /** Name of a secret */
      readonly secret: string
    }
  | string
type Key = {
  /** Name of a secret */
  readonly secret: string
}
type Sign = Sign2 | "none"
type Sign2 = {
  /** hmac-sha256, hmac-sha512 or hmac-sha1 */
  readonly algorithm: "hmac-sha256" | "hmac-sha512" | "hmac-sha1"
  readonly key: Key
  /** How the key is written */
  readonly keyEncoding?: "utf8" | "hex" | "base64"
  /** What is signed: text with $request.* and $sign.* in it */
  readonly message: string
  /** How the signature is written: hex, base64 or base64url */
  readonly encoding: "hex" | "base64" | "base64url"
  /** Where the signature and other values go: header, query or body */
  readonly into: readonly (
    | {
        /** Header the value goes to */
        readonly header: string
        /** What is written, with $request.* and $sign.*; $sign.signature by default */
        readonly value?: string
      }
    | {
        /** Query parameter the value goes to */
        readonly query: string
        /** What is written, with $request.* and $sign.*; $sign.signature by default */
        readonly value?: string
      }
    | {
        /** JSON Pointer in the body the value goes to */
        readonly body: string
        /** What is written, with $request.* and $sign.*; $sign.signature by default */
        readonly value?: string
      }
  )[]
  /** Sign the body as sent or before compression */
  readonly bodyBytes?: "sent" | "uncompressed"
  /** A retry signs again (resign) or sends the same bytes (reuse) */
  readonly onRetry?: "resign" | "reuse"
}
type Compression =
  | "off"
  | {
      /** gzip, deflate, br, zstd */
      readonly accept?: readonly ("gzip" | "deflate" | "br" | "zstd")[]
      /** true: keep what came out of a body that cannot be decompressed */
      readonly lenient?: boolean
    }
type MaxPerHost = "browser" | number
type ProxyProtocol = {
  /** 1 is the text header, 2 the binary one */
  readonly version: 1 | 2
  /** Address of the client the balancer sees: an IP address or $inputs.<name> */
  readonly source: string
}
type Initial = {
  /** Its name */
  readonly name: string
  /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
  readonly value:
    | {
        /** Name of a secret */
        readonly secret: string
      }
    | string
  /** Domain of the cookie; without it only the target's host gets it */
  readonly domain?: string
}
type Capture =
  | "off"
  | {
      /** Which value is kept: last (default) or first */
      readonly on: "failure"
      /** Requests kept per step and cause, 1-20 */
      readonly perStep?: number
      /** Largest part of each body that is kept */
      readonly maxBytes?: number
    }
type ErrorText = "off" | "graphql" | string
type Redirects =
  | "off"
  | {
      /** Redirects in a row, 1-20 */
      readonly max?: number
      /** true: a POST stays a POST after 301 and 302 */
      readonly keepMethodOn302?: boolean
      /** true: follow from https to http */
      readonly allowDowngrade?: boolean
    }
type Timeouts = {
  /** Name lookup */
  readonly dns?: string
  /** TCP connection */
  readonly connect?: string
  /** TLS handshake */
  readonly tls?: string
  /** From the last byte sent to the first byte of the answer */
  readonly firstByte?: string
  /** Pause between parts of the answer */
  readonly idle?: string
}
type Network =
  | "3g"
  | "4g"
  | "dsl"
  | {
      /** Bits a second towards the user: 1.6Mbps */
      readonly down: string
      /** Bits a second from the user: 750kbps */
      readonly up: string
      /** A round trip added to every request and to opening a connection: 150ms */
      readonly rtt: string
    }
  | readonly (
      | {
          /** A ready line: 3g, 4g or dsl */
          readonly profile: "3g" | "4g" | "dsl"
          /** The share of iterations on this line, against the other weights */
          readonly weight: number
        }
      | {
          /** Bits a second towards the user: 1.6Mbps */
          readonly down: string
          /** Bits a second from the user: 750kbps */
          readonly up: string
          /** A round trip added to every request and to opening a connection: 150ms */
          readonly rtt: string
          /** The share of iterations on this line, against the other weights */
          readonly weight: number
        }
    )[]
type Trace =
  | "off"
  | {
      /** Trace headers to send: w3c, b3, b3multi, jaeger */
      readonly propagation?: readonly ("w3c" | "b3" | "b3multi" | "jaeger")[]
      readonly baggage?: Baggage
      /** Hosts outside the targets that get the trace too */
      readonly hosts?: readonly string[]
      /** Operations whose steps send no trace */
      readonly off?: readonly string[]
    }
type Baggage = { readonly [name: string]: string }
type Command = readonly string[]
type Url = {
  /** Data files by name: a CSV, a JSON or a file to upload */
  readonly data: string
}
type Client = {
  /** PEM file of the folder with the client certificate */
  readonly cert: string
  /** Its private key: {secret: NAME} */
  readonly key: {
    /** Name of a secret */
    readonly secret: string
  }
  /** Password of an encrypted key: {secret: NAME} */
  readonly password?: {
    /** Name of a secret */
    readonly secret: string
  }
}
type Redact = readonly string[]
type EventCondition2 = {
  /** Name of the event */
  readonly event: string
}
type EventCondition3 = {
  /** The text holds this */
  readonly contains: string
}
type EventCondition4 = {
  /** The text is exactly this */
  readonly exactly: string
}
type EventCondition5 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The value equals this */
  readonly equals: unknown
}
type EventCondition6 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type EventCondition7 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The value is there */
  readonly present: boolean
}
type EventCondition8 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The text holds this */
  readonly contains: string
}
type EventCondition9 = {
  /** A value captured in this session */
  readonly session: string
  /** The value equals this */
  readonly equals: unknown
}
type EventCondition10 = {
  /** A value captured in this session */
  readonly session: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type EventCondition11 = {
  /** A regular expression (RE2) is found in the text */
  readonly matches: string
}
type EventCondition12 = {
  /** The JSONPath selects something */
  readonly jsonpath: string
}
type EventCondition13 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The length of a list or a text: {min, max} */
  readonly length: {
    /** At least this many */
    readonly min?: number
    /** At most this many */
    readonly max?: number
  }
}
type EventCondition14 = {
  /** The bytes of a message */
  readonly bytes: {
    /** Exactly these bytes, in hex */
    readonly equals?: string
    /** Starts with these bytes, in hex */
    readonly prefix?: string
    /** Exactly this many bytes */
    readonly length?: number
    /** At least this many bytes */
    readonly minLength?: number
    /** At most this many bytes */
    readonly maxLength?: number
    /** These bytes at a place: {offset, hex} */
    readonly at?: {
      /** Bytes from the start */
      readonly offset: number
      /** Two hex digits a byte */
      readonly hex: string
    }
  }
}
type EventCondition15 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The number is greater than this */
  readonly gt?: number
  /** The number is this or greater */
  readonly gte?: number
  /** The number is less than this */
  readonly lt?: number
  /** The number is this or less */
  readonly lte?: number
}
type EventCondition16 = {
  /** At least one of the conditions holds */
  readonly any: readonly EventCondition[]
}
type MessageCondition2 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The value equals this */
  readonly equals: unknown
}
type MessageCondition3 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type MessageCondition4 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The value is there */
  readonly present: boolean
}
type MessageCondition5 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The text holds this */
  readonly contains: string
}
type MessageCondition6 = {
  /** A value captured in this session */
  readonly session: string
  /** The value equals this */
  readonly equals: unknown
}
type MessageCondition7 = {
  /** A value captured in this session */
  readonly session: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type MessageCondition8 = {
  /** A regular expression (RE2) is found in the text */
  readonly matches: string
}
type MessageCondition9 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The length of a list or a text: {min, max} */
  readonly length: {
    /** At least this many */
    readonly min?: number
    /** At most this many */
    readonly max?: number
  }
}
type MessageCondition10 = {
  /** The bytes of a message */
  readonly bytes: {
    /** Exactly these bytes, in hex */
    readonly equals?: string
    /** Starts with these bytes, in hex */
    readonly prefix?: string
    /** Exactly this many bytes */
    readonly length?: number
    /** At least this many bytes */
    readonly minLength?: number
    /** At most this many bytes */
    readonly maxLength?: number
    /** These bytes at a place: {offset, hex} */
    readonly at?: {
      /** Bytes from the start */
      readonly offset: number
      /** Two hex digits a byte */
      readonly hex: string
    }
  }
}
type MessageCondition11 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The number is greater than this */
  readonly gt?: number
  /** The number is this or greater */
  readonly gte?: number
  /** The number is less than this */
  readonly lt?: number
  /** The number is this or less */
  readonly lte?: number
}
type MessageCondition12 = {
  /** At least one of the conditions holds */
  readonly any: readonly MessageCondition[]
}
type MessageCondition22 =
  | MessageCondition23
  | MessageCondition24
  | EventCondition5
  | MessageCondition25
  | EventCondition7
  | MessageCondition26
  | EventCondition9
  | MessageCondition27
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_2
  | {
      /** At least one of the conditions holds */
      readonly any: readonly MessageCondition_2[]
    }
type MessageCondition23 = {
  /** The text holds this */
  readonly contains: string
}
type MessageCondition24 = {
  /** The text is exactly this */
  readonly exactly: string
}
type MessageCondition25 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type MessageCondition26 = {
  /** JSON Pointer into the message */
  readonly pointer: string
  /** The text holds this */
  readonly contains: string
}
type MessageCondition27 = {
  /** A value captured in this session */
  readonly session: string
  /** Any of these values */
  readonly in: readonly unknown[]
}
type When =
  | EventCondition2
  | EventCondition3
  | EventCondition4
  | EventCondition5
  | EventCondition6
  | EventCondition7
  | EventCondition8
  | EventCondition9
  | EventCondition10
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_
  | EventCondition16
  | When2
type When2 = {
  /** All of these hold */
  readonly all: readonly EventCondition[]
}
type Error =
  | EventCondition2
  | EventCondition3
  | EventCondition4
  | EventCondition5
  | EventCondition6
  | EventCondition7
  | EventCondition8
  | EventCondition9
  | EventCondition10
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_
  | EventCondition16
  | When2
type Text = {
  readonly when?: When
  /** JSON Pointer into the message */
  readonly pointer: string
}
type When3 =
  | MessageCondition23
  | MessageCondition24
  | EventCondition5
  | MessageCondition25
  | EventCondition7
  | MessageCondition26
  | EventCondition9
  | MessageCondition27
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_1
  | When4
  | readonly MessageCondition[]
type When4 = {
  /** At least one of the conditions holds */
  readonly any: readonly MessageCondition[]
}
type Error2 =
  | MessageCondition23
  | MessageCondition24
  | EventCondition5
  | MessageCondition25
  | EventCondition7
  | MessageCondition26
  | EventCondition9
  | MessageCondition27
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_1
  | When4
  | readonly MessageCondition[]
type Reply =
  | MessageCondition23
  | MessageCondition24
  | EventCondition5
  | MessageCondition25
  | EventCondition7
  | MessageCondition26
  | EventCondition9
  | MessageCondition27
  | EventCondition11
  | EventCondition12
  | EventCondition13
  | EventCondition14
  | EventCondition15
  | Objects_1
  | When4
  | readonly MessageCondition[]
type SendBytes =
  | {
      /** Two hex digits a byte */
      readonly hex: string
    }
  | {
      /** The bytes in base64 */
      readonly base64: string
    }
  | {
      /** Name of a binary file of data */
      readonly file: string
    }
type Messages = {
  /** What is sent */
  readonly send: unknown
  /** Wait for the acknowledgement of the event and measure it: {args, timeout} */
  readonly ack?: true
  /** The answer that is waited for */
  readonly reply?: MessageCondition_1 | readonly MessageCondition_2[]
  /** How long to wait */
  readonly timeout?: string | number
  readonly seats?: Seats
  /** Its name */
  readonly name?: string
}
type Seats = readonly (number | string)[]
type Messages2 = {
  /** The message that is waited for */
  readonly expect: MessageCondition_1 | readonly MessageCondition_2[]
  /** How long to wait */
  readonly timeout?: string | number
  readonly seats?: Seats
  /** warn: a message that did not come is counted by name and fails nothing */
  readonly severity?: "fail" | "warn"
  /** Its name */
  readonly name?: string
}
type Messages3 = {
  readonly sendBytes: SendBytes
  /** The answer that is waited for */
  readonly reply?: MessageCondition_1 | readonly MessageCondition_2[]
  /** How long to wait */
  readonly timeout?: string | number
  readonly seats?: Seats
  /** Its name */
  readonly name?: string
}
type Messages4 = {
  /** How long to stay */
  readonly hold: string | number
  readonly seats?: Seats
  /** Its name */
  readonly name?: string
}
type User = {
  /** After what outcome the memory changes: success (default), failure or always */
  readonly on?: "success" | "failure" | "always"
  /** Write these values */
  readonly set?: { readonly [name: string]: unknown }
  /** Forget the remembered values */
  readonly reset?: true | readonly string[]
}
type Put = {
  /** After what outcome it is written: success (default), failure or always */
  readonly on?: "success" | "failure" | "always"
  /** Name of the store in x-capacitylab-load.stores */
  readonly store: string
  /** Key of the object */
  readonly key?: string
  /** A constant or an expression: `$inputs.x`, `{$steps.login.outputs.token}` */
  readonly value?: unknown
  /** A map: adds this number to the value of the key */
  readonly add?: number | string
  /** A map: true removes the key */
  readonly delete?: true
  /** Name of the loop for $loop.<name>.index */
  readonly as?: string
}
type Ok =
  | "OK"
  | "CANCELLED"
  | "UNKNOWN"
  | "INVALID_ARGUMENT"
  | "DEADLINE_EXCEEDED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "PERMISSION_DENIED"
  | "RESOURCE_EXHAUSTED"
  | "FAILED_PRECONDITION"
  | "ABORTED"
  | "OUT_OF_RANGE"
  | "UNIMPLEMENTED"
  | "INTERNAL"
  | "UNAVAILABLE"
  | "DATA_LOSS"
  | "UNAUTHENTICATED"
type Messages5 = {
  /** What is sent */
  readonly send: unknown
  readonly reply?: Reply2
  /** How long to wait */
  readonly timeout?: string | number
  /** Its name */
  readonly name?: string
}
type Reply2 =
  | {
      /** The text holds this */
      readonly contains: string
    }
  | {
      /** The text is exactly this */
      readonly exactly: string
    }
  | MessageCondition2
  | MessageCondition3
  | MessageCondition4
  | MessageCondition5
  | MessageCondition6
  | MessageCondition7
  | MessageCondition8
  | {
      /** The JSONPath selects something */
      readonly jsonpath: string
    }
  | MessageCondition9
  | MessageCondition10
  | MessageCondition11
  | Objects_
  | MessageCondition12
  | readonly MessageCondition[]
type Messages6 = {
  /** The message that is waited for */
  readonly expect:
    | {
        /** The text holds this */
        readonly contains: string
      }
    | {
        /** The text is exactly this */
        readonly exactly: string
      }
    | MessageCondition2
    | MessageCondition3
    | MessageCondition4
    | MessageCondition5
    | MessageCondition6
    | MessageCondition7
    | MessageCondition8
    | {
        /** The JSONPath selects something */
        readonly jsonpath: string
      }
    | MessageCondition9
    | MessageCondition10
    | MessageCondition11
    | Objects_
    | MessageCondition12
    | readonly MessageCondition[]
  /** How long to wait */
  readonly timeout?: string | number
  /** warn: a message that did not come is counted by name and fails nothing */
  readonly severity?: "fail" | "warn"
  /** Its name */
  readonly name?: string
}
type When5 =
  | {
      /** The text holds this */
      readonly contains: string
    }
  | {
      /** The text is exactly this */
      readonly exactly: string
    }
  | MessageCondition2
  | MessageCondition3
  | MessageCondition4
  | MessageCondition5
  | MessageCondition6
  | MessageCondition7
  | MessageCondition8
  | {
      /** The JSONPath selects something */
      readonly jsonpath: string
    }
  | MessageCondition9
  | MessageCondition10
  | MessageCondition11
  | Objects_
  | MessageCondition12
  | readonly MessageCondition[]
type Tally =
  | {
      /** The text holds this */
      readonly contains: string
    }
  | {
      /** The text is exactly this */
      readonly exactly: string
    }
  | MessageCondition2
  | MessageCondition3
  | MessageCondition4
  | MessageCondition5
  | MessageCondition6
  | MessageCondition7
  | MessageCondition8
  | {
      /** The JSONPath selects something */
      readonly jsonpath: string
    }
  | MessageCondition9
  | MessageCondition10
  | MessageCondition11
  | Objects_
  | MessageCondition12
  | readonly MessageCondition[]
type OnConnected = {
  /** The event: its name and up to 16 arguments */
  readonly emit: readonly unknown[]
  readonly ack?: Ack
  /** Its name */
  readonly name?: string
}
type Ack = {
  /** What the arguments of the acknowledgement must satisfy; /0 is the first one */
  readonly args?:
    | {
        /** The text holds this */
        readonly contains: string
      }
    | {
        /** The text is exactly this */
        readonly exactly: string
      }
    | MessageCondition2
    | MessageCondition3
    | MessageCondition4
    | MessageCondition5
    | MessageCondition6
    | MessageCondition7
    | MessageCondition8
    | {
        /** The JSONPath selects something */
        readonly jsonpath: string
      }
    | MessageCondition9
    | MessageCondition10
    | MessageCondition11
    | Objects_
    | MessageCondition12
    | readonly MessageCondition[]
  /** How long to wait for it, 10s by default */
  readonly timeout?: string | number
}
type OnConnected2 = {
  /** The message that is waited for */
  readonly expect: {
    /** Name of the event */
    readonly event: string
    readonly args?: Args
  }
  /** How long to wait */
  readonly timeout?: string | number
}
type Args =
  | {
      /** The text holds this */
      readonly contains: string
    }
  | {
      /** The text is exactly this */
      readonly exactly: string
    }
  | MessageCondition2
  | MessageCondition3
  | MessageCondition4
  | MessageCondition5
  | MessageCondition6
  | MessageCondition7
  | MessageCondition8
  | {
      /** The JSONPath selects something */
      readonly jsonpath: string
    }
  | MessageCondition9
  | MessageCondition10
  | MessageCondition11
  | Objects_
  | MessageCondition12
  | readonly MessageCondition[]
export type StepDocument = Step
export type LoadBlock = {
  /** The format of this block: "capacitylab.workload-arazzo/1" */
  readonly schema: "capacitylab.workload-arazzo/1"
  /** How users arrive: open (a rate) or closed (a number of users) */
  readonly model:
    | {
        /** Which form */
        readonly kind: "open"
        /** Iterations per second when a run names no rate of its own */
        readonly nominalRate: number
        /** uniform, or poisson for random moments */
        readonly arrivals?: "uniform" | "poisson"
      }
    | {
        /** Which form */
        readonly kind: "closed"
        /** How many users */
        readonly users: number
        /** Ceiling, iterations per second */
        readonly maxRate: number
        /** Pause of a user after each iteration: 2s, 1s-5s or a distribution */
        readonly think?: string | { readonly [name: string]: unknown }
        /** Least time from the start of an iteration of a user to the next */
        readonly pace?: string
        /** Time over which the users start */
        readonly rampUp?: number | string
        /** uniform, or poisson for random moments */
        readonly arrivals?: unknown
      }
  /** Weight of every workflow */
  readonly mix: { readonly [name: string]: unknown }
  /** {kind: none}; a preset is accepted and ignored */
  readonly objective:
    | {
        /** Which form */
        readonly kind: "none"
      }
    | {
        /** Which form */
        readonly kind: "preset"
        /** Ignored by the CLI */
        readonly preset: unknown
        /** Ignored by the CLI */
        readonly knobs?: unknown
        /** Ignored by the CLI */
        readonly additions?: unknown
        /** Ignored by the CLI */
        readonly intent?: unknown
      }
  /** Desired latency and errors; --stop-when slo and searches judge by it */
  readonly slo?: {
    /** The objective of every workflow without its own */
    readonly default?: {
      /** A percentile and its limit */
      readonly latency?: {
        /** p50, p90, p95 or p99 */
        readonly percentile: "p50" | "p90" | "p95" | "p99"
        /** Limit, milliseconds */
        readonly maxMs: number
      }
      /** Largest share of errors, 0-1 */
      readonly errorRatio?: number
    }
    /** An objective per workflow */
    readonly workflows?: {
      readonly [name: string]: {
        /** A percentile and its limit */
        readonly latency?: {
          /** p50, p90, p95 or p99 */
          readonly percentile: "p50" | "p90" | "p95" | "p99"
          /** Limit, milliseconds */
          readonly maxMs: number
        }
        /** Largest share of errors, 0-1 */
        readonly errorRatio?: number
      }
    }
    /** All workflows together */
    readonly aggregate?: {
      /** A percentile and its limit */
      readonly latency?: {
        /** p50, p90, p95 or p99 */
        readonly percentile: "p50" | "p90" | "p95" | "p99"
        /** Limit, milliseconds */
        readonly maxMs: number
      }
      /** Largest share of errors, 0-1 */
      readonly errorRatio?: number
    }
  }
  /** What one iteration is called: {one: order, many: orders} */
  readonly units: { readonly [name: string]: unknown }
  /** Where the inputs come from, by workflow and name: {kind: row, data: products}, {kind: secret, name: X} */
  readonly inputs?: { readonly [name: string]: { readonly [name: string]: unknown } }
  /** Names of the secrets; their values are given at run time */
  readonly secrets?: readonly string[]
  /** How the load marks its requests; copy it from `init` */
  readonly correlation: unknown
  /** Not supported: describe flows as workflows */
  readonly journey?: unknown
  /** Written by the service; leave it out */
  readonly sloSuggestion?: unknown
  /** When to stop the run: {when: [{p95: 800ms, errors: 5%}]}, or none */
  readonly stop?: unknown
  /** Named profiles for `run --profile <name>` */
  readonly runs?: {
    readonly [name: string]: {
      /** Constant rate, iterations per second */
      readonly rps?: number
      /** How long: 30s, 20m */
      readonly duration?: number | string
      /** A staircase: "5:10s,10:60s" or a list */
      readonly stages?: unknown
      /** A ready curve: spike, bell or smooth */
      readonly shape?: unknown
      /** Exactly this many iterations over the time in `over` */
      readonly iterations?: number
      /** The time the iterations are spread over */
      readonly over?: number | string
      /** Rate at the start of the first stage */
      readonly start?: number
      /** Iterations in flight at once, at most */
      readonly maxVUs?: number
      /** How many users */
      readonly users?: unknown
      /** Users at the start of the first stage */
      readonly startUsers?: number
      /** How long a user that leaves may finish the iteration */
      readonly rampDownGrace?: number | string
      /** Exactly this many iterations of each user */
      readonly iterationsPerUser?: number
      /** Longest time of the run */
      readonly maxDuration?: number | string
      /** Ceiling, iterations per second */
      readonly maxRate?: number
      /** Time over which the users start */
      readonly rampUp?: number | string
      /** Cut the iterations still running this long after the schedule; 0s cuts at once */
      readonly drain?: number | string
      /** No free slot at a start: wait for one (default) or skip the start */
      readonly onBusy?: "wait" | "skip"
      /** Constant rate in requests per second, in place of rps */
      readonly requestsPerSecond?: number
      /** requests: the rates of `stages` are requests a second, not iterations */
      readonly unit?: "requests"
      /** Requests an iteration sends on average, by workflow, where the scenario does not tell it */
      readonly requestsPerIteration?: { readonly [name: string]: number }
      /** Workflows of the mix with a schedule of their own: {<name in mix>: {stages: [...], startAfter: 5m}} or {after: <name>, maxWait: 3m, ...} */
      readonly schedules?: { readonly [name: string]: unknown }
      /** A warm-up before the schedule; it is not in the numbers */
      readonly warmup?: number | string
      /** How the pauses of the scenario are used */
      readonly pauses?: string
      /** Every random choice of the run comes from it; default: the run id */
      readonly seed?: number | string
      /** Machines of one region that share the load, 1-8; default: as many as it needs. Not with regions */
      readonly machines?: number
      /** When to stop the run: {when: [{p95: 800ms, errors: 5%}]}, or none */
      readonly stop?: unknown
      /** Fail the run (exit 3) by errors and p95 against the baseline; true takes 1% and 20% */
      readonly gate?:
        | true
        | {
            /** Largest share of errors */
            readonly errors?: number | string
            /** How much slower the p95 may be than the baseline */
            readonly p95?: number | string
            /** Rules against the baseline */
            readonly regression?: readonly {
              /** What is compared */
              readonly metric:
                | "latency"
                | "iteration"
                | "first_event"
                | "first_text"
                | "tpot"
                | "reply"
                | "turn"
                | "errors"
                | "requests"
                | "iterations"
              /** Which number of it, e.g. p95 */
              readonly stat: string
              /** How much worse it may be, e.g. 10% */
              readonly max: string
              /** Only these operations */
              readonly operations?: readonly string[]
              /** Only these workflows */
              readonly workflows?: readonly string[]
            }[]
          }
      /** Tags of the profile's cloud runs, up to 10 */
      readonly tags?: readonly string[]
      /** Values of the run variables */
      readonly vars?: { readonly [name: string]: number | string | boolean }
      /** A program started before the run; needs --allow-commands or a yes in the terminal */
      readonly before?: {
        readonly command: Command
        /** How long to wait */
        readonly timeout?: string
        /** true: the program prints {"vars": {…}}, values of the run variables */
        readonly vars?: boolean
      }
      /** A program started when the run ends, also a failed one */
      readonly after?: {
        readonly command: Command
        /** How long to wait */
        readonly timeout?: string
      }
      /** What the results show */
      readonly view?: {
        /** Percentiles to show */
        readonly percentiles?: readonly (number | string)[]
        /** Unit of times: auto, ms or s */
        readonly unit?: "auto" | "s" | "ms" | "us"
        /** Columns */
        readonly columns?: readonly ("requests" | "errors" | "latency")[]
      }
      /** Find the limit between two rates */
      readonly search?: {
        /** Lower rate of the search */
        readonly from: number
        /** Upper rate of the search */
        readonly to: number
        /** How exact the limit is, 10% by default */
        readonly precision?: number | string
        /** How long a stage lasts: {min, max} */
        readonly hold?: {
          /** The least time of a stage */
          readonly min?: number | string
          /** The longest time of a stage */
          readonly max?: number | string
        }
      }
    }
  }
  /** Where the load comes from, e.g. fra; `capacitylab-load regions` lists them */
  readonly region?: string
  /** Several regions with weights instead of one */
  readonly regions?: { readonly [name: string]: number }
  /** Machines of one region that share the load, 1-8; default: as many as it needs. Not with regions */
  readonly machines?: unknown
  /** CPUs of a generator machine: 1, 2 or 4; default: the smallest that carries the load */
  readonly machineSize?: unknown
  /** Where the scenario runs, by name for --env: targets, region, profile, data, vars, secrets, confirm */
  readonly environments?: unknown
  /** Capabilities in preview the scenario agrees to use, by id: their format may still change; `features` lists them */
  readonly preview?: unknown
  /** Let the run go beside another one against the same host */
  readonly allowOverlap?: boolean
  /** Write a file with every second of every step beside the summary; local runs */
  readonly detail?: boolean
  /** Write every request to a file, a row each, without bodies, headers or query strings: true or {format, share, only, steps, fields, maxBytes, split}; local runs */
  readonly samples?:
    | true
    | {
        /** jsonl or csv, when --samples does not name the file */
        readonly format?: "jsonl" | "csv"
        /** Share of the iterations, 0.0001 to 1, each whole; with only, added to the picked rows */
        readonly share?: number
        /** all, errors or {slowerThanMs}; the last line still counts every request */
        readonly only?:
          | "all"
          | "errors"
          | {
              /** Only answers slower than this, ms */
              readonly slowerThanMs: number
            }
        /** Only these steps */
        readonly steps?: readonly string[]
        /** Only these fields */
        readonly fields?: readonly string[]
        /** Most bytes of the run's files, 1 MiB to 50 GiB (1 GiB); then the writing stops, not the load */
        readonly maxBytes?: number
        /** A new file every so many bytes (256 MiB) or seconds: {bytes, seconds} */
        readonly split?: {
          /** Bytes on the disk before the next file */
          readonly bytes?: number
          /** Seconds before the next file, 10 to 86400 */
          readonly seconds?: number
        }
      }
  /** Advice of `check` and notes of the report turned off: the rule and the reason */
  readonly lint?: unknown
  /** Links of the report: `trace` and `logs`, https templates with {trace_id}, {run_id}, {step}, {stage}, {from} and {to} */
  readonly links?: unknown
  /** Live export of the run to your OTLP receiver */
  readonly telemetry?: unknown
  /** Queries to your Prometheus over the time of the run, shown next to the load */
  readonly serverMetrics?: unknown
  /** Pauses and retries of the client for every step */
  readonly client?: unknown
  /** Workflow that runs once before the load, or a list of them */
  readonly setup?:
    | string
    | readonly (
        | string
        | {
            /** The workflow that prepares */
            readonly workflow: string
            /** How long to wait */
            readonly timeout?: string
            /** Setups to wait for */
            readonly dependsOn?: readonly string[]
            /** Workflows that need this setup; when it is optional and fails, only they are dropped */
            readonly for?: readonly string[]
            /** false: a failure drops the workflows that need it and not the whole run */
            readonly required?: boolean
          }
      )[]
  /** Workflow that runs once after the load */
  readonly teardown?:
    | string
    | readonly (
        | string
        | {
            /** The workflow that cleans up */
            readonly workflow: string
            /** How long to wait */
            readonly timeout?: string
            /** Teardowns to wait for */
            readonly dependsOn?: readonly string[]
          }
      )[]
  /** Workflows beside the mix, each at its own rate */
  readonly background?: { readonly [name: string]: unknown }
  /** Written by CapacityLab itself; use userSetup and userTeardown of the workflow */
  readonly userSteps?: {
    readonly [name: string]: {
      /** The workflow made of userSetup */
      readonly userSetup?: string
      /** The workflow made of userTeardown */
      readonly userTeardown?: string
    }
  }
  /** Workflows whose iteration is a room of several members */
  readonly rooms?: { readonly [name: string]: unknown }
  /** Operation name of a step, by workflow and step */
  readonly stepOperations?: { readonly [name: string]: { readonly [name: string]: string } }
  /** Checks of response bodies, by workflow and step */
  readonly checks?: { readonly [name: string]: { readonly [name: string]: unknown } }
  /** Answers that are a refusal of the business and not an error, by workflow and step */
  readonly businessRefusals?: { readonly [name: string]: { readonly [name: string]: unknown } }
  /** Limits of time and in-flight iterations */
  readonly limits?: { readonly [name: string]: { readonly [name: string]: unknown } }
  /** How iterations run: limits and settings of steps */
  readonly execution?: {
    /** Limits of time and in-flight iterations */
    readonly limits?: { readonly [name: string]: unknown }
    /** Settings by workflow and step */
    readonly steps?: { readonly [name: string]: { readonly [name: string]: unknown } }
  }
  /** Settings of one target, by its name in sourceDescriptions */
  readonly sources?: {
    readonly [name: string]: {
      readonly auth?: Auth
      /** Signs every request to this target right before it is sent, or none */
      readonly sign?: Sign2 | "none"
      readonly compression?: Compression
      /** How connections are kept */
      readonly connections?: {
        /** Close a connection nobody uses after this long, 1s to 10m; 90s by default */
        readonly idleTimeout?: string
        /** Oldest age of a connection, 10s to 24h; 0 is no limit */
        readonly maxAge?: 0 | string
        /** Most connections to one target in the whole run; 0 is no limit */
        readonly maxPerTarget?: 0 | number
        /** How often the system probes an idle connection, 10s to 1h; 0 is never */
        readonly keepAlive?: 0 | string
        /** How many HTTP/2 connections the whole run shares, 1 to 1024: each call takes the one with the fewest open streams */
        readonly channels?: number
        /** No free stream on any channel: dial opens one more connection, wait waits for a stream */
        readonly onStreamLimit?: "dial" | "wait"
      }
      /** Go to this target through a proxy of your own, or none */
      readonly proxy?:
        | "none"
        | {
            /** http://, https://, socks5:// or socks5h:// address of the proxy, or {data: <table>.<column>} */
            readonly url?: string | Url
            /** Up to 256 proxies: an iteration takes one by its number, in turn */
            readonly urls?: readonly string[]
            /** Names, *.domain and networks to reach directly, up to 64 */
            readonly bypass?: readonly string[]
            /** Name and password for the proxy: {username, password: {secret: NAME}} */
            readonly auth?: {
              /** User name */
              readonly username: string | Url
              /** Password; {secret: NAME} takes it from the run's secrets */
              readonly password:
                | {
                    /** Name of a secret */
                    readonly secret: string
                  }
                | Url
            }
            /** Up to 8 headers for the proxy; on http:// targets most proxies pass them on */
            readonly headers?: { readonly [name: string]: string }
          }
      /** TLS to this target, in place of the whole `tls` of the document */
      readonly tls?: {
        /** Server name in the TLS handshake, or false for none */
        readonly serverName?: false | string
        /** true: trust only the roots of `ca` */
        readonly caOnly?: boolean
        readonly client?: Client
        /** PEM file of the folder with roots to trust beside the system ones */
        readonly ca?: string
      }
      /** HTTP version of this target: auto, "1.1" or "2" */
      readonly httpVersion?: "auto" | "1.1" | "2"
      /** Several addresses of this target: an iteration picks one by weight and stays on it, a user with kept state for good */
      readonly balance?: readonly {
        /** Address without a path: https://a.example.com */
        readonly url: string
        /** Share of iterations against the other addresses, 1 to 1000 (1 by default) */
        readonly weight?: number
      }[]
      readonly redirects?: Redirects
      readonly timeouts?: Timeouts
    }
  }
  /** Targets of other protocols than HTTP, by name: {url: "tls://host:7443", ...}; kafka lists `brokers` */
  readonly endpoints?: { readonly [name: string]: { readonly [name: string]: unknown } }
  readonly defaults?: Defaults
  /** A lost machine of the run ends it (stop) or the others go on (continue) */
  readonly onPartLost?: "stop" | "continue"
  /** What the run does when the generator itself is short of CPU, memory, files or ports for several seconds in a row */
  readonly overload?: {
    /** Bad seconds in a row before the action: 5s to 300s, 15s by default */
    readonly after?: string
    /** warn (by default) writes a line, stop (by default with a search) ends the run */
    readonly action?: "warn" | "stop"
  }
  /** Hosts beside the targets that a redirect may reach */
  readonly allowHosts?: readonly string[]
  /** Requests per second that the run, a workflow or a host may get; the rest wait for their turn */
  readonly requestCap?: readonly {
    /** Requests per second, every attempt and redirect counted */
    readonly rps?: number
    /** The cap by stages, as the schedule is written: =100:5m, 200:1m; the last rate stays */
    readonly stages?: readonly string[]
    /** Only requests to this host */
    readonly host?: string
    /** Only requests of this workflow */
    readonly workflow?: string
    /** How many requests may wait (1000 by default); one more fails as throttled and is not sent */
    readonly queue?: number
  }[]
  readonly compression?: Compression
  /** How connections are kept */
  readonly connections?: {
    /** Repeat a safe request that met a connection just closed by the server: on or off */
    readonly staleRetry?: "on" | "off"
    /** HTTP/2 to the targets: {streamWindow, connectionWindow, maxConcurrentStreams, prior} */
    readonly http2?: {
      /** Bytes of one answer the target may send before it is confirmed */
      readonly streamWindow?: number
      /** The same for all answers of a connection */
      readonly connectionWindow?: number
      /** Most requests at once on one connection, 1-1000 */
      readonly maxConcurrentStreams?: number
      /** true: wait for the first HTTP/2 connection of a target instead of opening several */
      readonly prior?: boolean
    }
    /** Close a connection nobody uses after this long, 1s to 10m; 90s by default */
    readonly idleTimeout?: string
    /** Oldest age of a connection, 10s to 24h; 0 is no limit */
    readonly maxAge?: 0 | string
    /** Most connections to one target in the whole run; 0 is no limit */
    readonly maxPerTarget?: 0 | number
    /** How often the system probes an idle connection, 10s to 1h; 0 is never */
    readonly keepAlive?: 0 | string
    /** How many HTTP/2 connections the whole run shares, 1 to 1024: each call takes the one with the fewest open streams */
    readonly channels?: number
    /** No free stream on any channel: dial opens one more connection, wait waits for a stream */
    readonly onStreamLimit?: "dial" | "wait"
    /** shared (default) keeps connections between iterations; per-iteration and per-request open new ones */
    readonly mode?: "shared" | "per-iteration" | "per-request"
    /** How a connection is closed: fin or reset */
    readonly close?: "fin" | "reset"
    readonly maxPerHost?: MaxPerHost
    readonly proxyProtocol?: ProxyProtocol
    /** The input with a row of a secretData table whose columns cert and key are the client certificate of the iteration */
    readonly clientCertificate?: string
  }
  readonly capture?: Capture
  readonly errorText?: ErrorText
  /** false: a failed check does not show what it received */
  readonly errorValues?: boolean
  /** Name lookup of the targets: {servers, select, family, ttl, warmup} */
  readonly dns?: {
    /** Up to 4 DNS servers for the names of the targets, in order: IP addresses with an optional port */
    readonly servers?: readonly string[]
    /** random, roundRobin or first address */
    readonly select?: "random" | "roundRobin" | "first"
    /** IPv4 or IPv6: auto, prefer4, prefer6, only4 or only6 */
    readonly family?: "auto" | "prefer4" | "prefer6" | "only4" | "only6"
    /** Connections opened before the load: {connections} */
    readonly warmup?: {
      /** To every target from each machine, 0 to 1000 */
      readonly connections: number
    }
    /** How long an answer is used for new connections: 0, 1s to 1h, inf, or record; 30s by default */
    readonly ttl?: 0 | string
  }
  /** Connect to other addresses in place of a name: {<host[:port]>: <address or list>} */
  readonly hosts?: { readonly [name: string]: string | readonly string[] }
  /** Go to the targets through a proxy of your own; `none` in a source goes directly */
  readonly proxy?: {
    /** http://, https://, socks5:// or socks5h:// address of the proxy, or {data: <table>.<column>} */
    readonly url?: string | Url
    /** Up to 256 proxies: an iteration takes one by its number, in turn */
    readonly urls?: readonly string[]
    /** Names, *.domain and networks to reach directly, up to 64 */
    readonly bypass?: readonly string[]
    /** Name and password for the proxy: {username, password: {secret: NAME}} */
    readonly auth?: {
      /** User name */
      readonly username: string | Url
      /** Password; {secret: NAME} takes it from the run's secrets */
      readonly password:
        | {
            /** Name of a secret */
            readonly secret: string
          }
        | Url
    }
    /** Up to 8 headers for the proxy; on http:// targets most proxies pass them on */
    readonly headers?: { readonly [name: string]: string }
  }
  /** TLS to the targets: versions, ciphers, server name, roots and the client certificate */
  readonly tls?: {
    /** Oldest TLS version offered: "1.2" or "1.3" */
    readonly min?: "1.2" | "1.3"
    /** Newest TLS version offered: "1.2" or "1.3" */
    readonly max?: "1.2" | "1.3"
    /** Cipher suites to offer, IANA names of both versions in one list */
    readonly ciphers?: readonly (
      | "TLS_AES_128_GCM_SHA256"
      | "TLS_AES_256_GCM_SHA384"
      | "TLS_CHACHA20_POLY1305_SHA256"
      | "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"
      | "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256"
      | "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384"
      | "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384"
      | "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256"
      | "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256"
      | "TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA"
      | "TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA"
      | "TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA"
      | "TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA"
    )[]
    /** true: new connections resume an earlier TLS session */
    readonly resume?: boolean
    /** Key exchange groups to offer, or browser */
    readonly groups?: "browser" | readonly ("X25519MLKEM768" | "X25519" | "P-256" | "P-384" | "P-521")[]
    /** Server name in the TLS handshake, or false for none */
    readonly serverName?: false | string
    /** true: trust only the roots of `ca` */
    readonly caOnly?: boolean
    readonly client?: Client
    /** PEM file of the folder with roots to trust beside the system ones */
    readonly ca?: string
  }
  /** HTTP version of the targets: auto, "1.1" or "2" */
  readonly httpVersion?: "auto" | "1.1" | "2"
  /** Queues and maps the workflows of a machine share: {<name>: {kind: queue, capacity, onFull, seed}} or {kind: map, capacity, ttl, seed} */
  readonly stores?: {
    readonly [name: string]:
      | {
          /** queue: every value is taken once; map: values by key */
          readonly kind: "queue"
          /** Most values the store keeps, 1 to 10000 (1000) */
          readonly capacity?: number
          /** A full queue: drop-oldest (default), drop-new, or wait up to 5s */
          readonly onFull?: "drop-oldest" | "drop-new" | "wait"
          /** What is in the store before the load: rows of a table or outputs of the setup */
          readonly seed?:
            | {
                /** Name of the table in `data` whose rows fill the queue */
                readonly data: string
              }
            | {
                /** Output of the setup: $steps.<id>.outputs.<name>; a list fills a queue */
                readonly from: string
                /** Which of several setups has the output */
                readonly workflow?: string
              }
        }
      | {
          /** queue: every value is taken once; map: values by key */
          readonly kind: "map"
          /** Most values the store keeps, 1 to 10000 (1000) */
          readonly capacity?: number
          /** How long a value of the map lives after it was written, 1s to 24h */
          readonly ttl?: string
          /** What is in the store before the load: rows of a table or outputs of the setup */
          readonly seed?: {
            /** Key of the map the value goes to */
            readonly key: string
            /** Output of the setup: $steps.<id>.outputs.<name>; a list fills a queue */
            readonly from: string
            /** Which of several setups has the output */
            readonly workflow?: string
          }
        }
  }
  /** What is sent and must arrive: {<name>: {key, receive: {mqtt or kafka: {target, topic}}, timeout}}, up to 8 */
  readonly deliveries?: {
    readonly [name: string]: {
      /** Where the received message has the key: {pointer}, {header}, {property} or {messageKey: true} */
      readonly key:
        | {
            /** JSON Pointer into the message */
            readonly pointer: string
          }
        | {
            /** A header of the Kafka record */
            readonly header: string
          }
        | {
            /** A user property of the MQTT 5 message, or one of its own properties */
            readonly property: string
          }
        | {
            /** true: the key of the Kafka record itself */
            readonly messageKey: true
          }
      /** Where the message arrives: {mqtt or kafka: {target, topic}}, the target is a name of `endpoints` */
      readonly receive:
        | {
            /** The receiver subscribes to an MQTT broker */
            readonly mqtt: {
              /** The broker, by its name in `endpoints` */
              readonly target: string
              /** Topic or filter, with + and # */
              readonly topic: string
              /** Quality of the subscription: 0 (default), 1 or 2 */
              readonly qos?: 0 | 1 | 2
              /** 3.1.1 (default) or 5 */
              readonly version?: "3.1.1" | "5"
            }
          }
        | {
            /** The receiver reads a Kafka topic from its end */
            readonly kafka: {
              /** The brokers, by their name in `endpoints` */
              readonly target: string
              /** Topic, a literal name */
              readonly topic: string
            }
          }
      /** After this the message is lost: 1ms to 600s, 60s when not named */
      readonly timeout?: string
    }
  }
  /** Services of your own that the workflow asks, out of the result of the target: {<sourceDescription name>: {concurrency}} */
  readonly helpers?: {
    readonly [name: string]: {
      /** Requests at once from one machine, 1 to 1000 (32); the rest wait */
      readonly concurrency?: number
    }
  }
  /** gRPC services to wait for before setup and the load, up to 8: [{grpc: {source, service}, timeout}] */
  readonly ready?: readonly {
    /** The service whose grpc.health.v1.Health/Check has to answer SERVING; asked once a second */
    readonly grpc: {
      /** Name of the source of sourceDescriptions the service runs on */
      readonly source: string
      /** Full name of the service, e.g. shop.v1.Cart; an empty one is the whole server */
      readonly service: string
    }
    /** How long to wait, 1s to 2m (30s), all probes together at most 2m */
    readonly timeout?: string
  }[]
  /** Files the run writes from the answers: {<name>: {format: jsonl or csv, maxRows, maxBytes}} */
  readonly captures?: {
    readonly [name: string]: {
      /** jsonl or csv: the next run reads the file as a table of `data` */
      readonly format: "jsonl" | "csv"
      /** Most rows of the file; the rest are counted, not written */
      readonly maxRows?: number
      /** Most bytes of the file, up to 16 MiB */
      readonly maxBytes?: number
    }
  }
  readonly redact?: Redact
  /** Bounds of Apdex, the share of fast answers: {satisfied, tolerated, at_least} */
  readonly apdex?: {
    /** A fast answer takes at most this, e.g. 500ms */
    readonly satisfied: string | number
    /** A bearable answer takes at most this; default: four times satisfied */
    readonly tolerated?: string | number
    /** The run fails its verdict when the index is lower, 0 to 1 */
    readonly at_least?: number
  }
  /** true: keep the Server-Timing of answers by name */
  readonly serverTiming?: boolean
  /** Values of a label that always keep their own row */
  readonly labelValues?: { readonly [name: string]: readonly string[] }
  /** Your own metrics: {name: {kind, unit}} */
  readonly metrics?: {
    readonly [name: string]: {
      /** counter adds up, gauge keeps the last value, rate is a share of true, histogram has percentiles */
      readonly kind: "counter" | "gauge" | "rate" | "histogram"
      /** What the numbers are, up to 16 characters: ms, By, 1 */
      readonly unit?: string
    }
  }
  readonly redirects?: Redirects
  readonly timeouts?: Timeouts
  /** Checks and statuses for many steps at once; off on a step */
  readonly defaultChecks?: readonly {
    /** The steps of the rule: all, {tag}, {path} or {operation} */
    readonly for:
      | "all"
      | {
          /** Steps with this tag */
          readonly tag: string
        }
      | {
          /** Steps whose path matches */
          readonly path: string
        }
      | {
          /** Steps of this operation */
          readonly operation: string
        }
    /** Checks of the steps the rule finds */
    readonly checks?: readonly unknown[]
    /** Statuses of a good answer */
    readonly expectedStatuses?: readonly (number | string)[]
  }[]
  /** Requests as a script of a page sends them: {headers: on} for Referer and Origin, {cors: {origin, credentials}} for the CORS preflight; off for a workflow */
  readonly browser?: {
    /** on: send Referer and Origin */
    readonly headers?: "on" | "off" | boolean
    /** The page is on this origin: requests to other origins ask for permission first */
    readonly cors?: {
      /** Origin of the page, such as https://shop.example.com */
      readonly origin: string
      /** Cookies as in fetch: omit, same-origin (default) or include */
      readonly credentials?: "omit" | "same-origin" | "include"
    }
  }
  readonly trace?: Trace
}
