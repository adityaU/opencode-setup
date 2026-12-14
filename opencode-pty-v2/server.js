// OpenCode V2 loads a package's "." or "./server" export, and opencode-pty points both at its V1
// plugin. Its V2 plugin is only published at the "./v2" subpath, so re-export that here.
export { default } from "opencode-pty/v2"
