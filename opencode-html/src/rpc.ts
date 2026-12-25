import { Rpc } from "@opencode/plugin"

const any = { type: "object", additionalProperties: true } as const

/** Desktop tells the server part which theme is on. */
export const Html = Rpc.define({
  id: "ochtml",
  methods: { theme: { input: any, output: any } },
  events: {},
})
