import { Plugin } from "@opencode/plugin"

// The plugin only changes the interface (see gui.tsx); the server side has nothing to do.
export default Plugin.define({
  id: "opencode-project-colors",
  async setup() {},
})
