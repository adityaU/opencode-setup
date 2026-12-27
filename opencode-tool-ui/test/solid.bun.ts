// OpenCode gives plugins its own solid-js and @opentui/core; tests take opencode-inline-ui's.
// @ts-nocheck
import { plugin } from "bun"

const dist = "../../opencode-inline-ui/node_modules/solid-js"
const solid = await import(`${dist}/dist/solid.js`)
// Its store has to use that same copy, not the server build Bun would pick
plugin({ name: "solid-js", setup: (build) => void build.module("solid-js", () => ({ exports: solid, loader: "object" })) })
const store = await import(`${dist}/store/dist/store.js`)
plugin({ name: "solid-js/store", setup: (build) => void build.module("solid-js/store", () => ({ exports: store, loader: "object" })) })
const opentui = await import("../../opencode-inline-ui/node_modules/@opentui/core")
plugin({ name: "opentui", setup: (build) => void build.module("@opentui/core", () => ({ exports: opentui, loader: "object" })) })
