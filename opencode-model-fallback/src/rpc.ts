import { Rpc } from "@opencode/plugin"

const str = { type: "string" } as const
const any = { type: "object", additionalProperties: true } as const

/** The settings page and the toasts talk to the server part through this. */
export const ModelFallback = Rpc.define({
  id: "modelfallback",
  methods: {
    /** The settings, and the models they can name. */
    get: { input: any, output: any },
    set: { input: any, output: any },
  },
  events: {
    /** A session moved to another model. */
    switched: {
      schema: {
        type: "object",
        properties: { sessionID: str, from: str, to: str, reason: str, closing: { type: "boolean" } },
        required: ["sessionID", "from", "to", "reason", "closing"],
        additionalProperties: false,
      } as const,
    },
    changed: { schema: any },
  },
})
