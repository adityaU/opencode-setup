import { Rpc } from "@opencode/plugin/rpc"

/**
 * Portable RPC contract served by the `opencode-quota-bar` server plugin.
 * Accessible from both OpenCode Desktop (`ctx.client.rpc(QuotaRpc)`) and
 * OpenCode Web (`POST /api/rpc/opencode-quota-bar/get`).
 */
export const QuotaRpc = Rpc.define({
  id: "opencode-quota-bar",
  methods: {
    get: {
      input: {
        type: "object",
        properties: {
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          snapshot: { type: "string" },
        },
        required: ["snapshot"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
