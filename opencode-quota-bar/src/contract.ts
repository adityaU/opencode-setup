import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

/**
 * IPC contract between the Electron main process (which reads local credentials
 * and fetches provider quota APIs without CORS restrictions) and every OpenCode
 * Desktop window.
 *
 * State is transported as a JSON-encoded QuotaSnapshot string for rock-solid
 * schema compatibility across Effect versions.
 */
export const QuotaIpc = Ipc.define({
  id: "opencode-quota-bar",
  state: Schema.String,
  methods: {
    refresh: {
      input: Schema.Boolean,
      output: Schema.String,
    },
  },
})
