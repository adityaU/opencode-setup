// OpenCode gives plugins its own solid-js and @opentui/core. What runs outside it, the details pane and the
// tests, takes opencode-inline-ui's: bun run --preload ./tui/pane/modules.ts
// @ts-nocheck
import { plugin } from "bun"

const modules = "../../../opencode-inline-ui/node_modules"
const use = (name, exports) => plugin({ name, setup: (build) => void build.module(name, () => ({ exports, loader: "object" })) })
const solid = await import(`${modules}/solid-js/dist/solid.js`)
// Its store has to use that same copy, not the server build Bun would pick
use("solid-js", solid)
use("solid-js/store", await import(`${modules}/solid-js/store/dist/store.js`))
use("@opentui/core", await import(`${modules}/@opentui/core`))
