import assert from "node:assert/strict"
import { test } from "node:test"
import { viewUrl } from "../tui/viewer.ts"

const PROXY = "http://127.0.0.1:4096"

test("each kind of file gets the page that shows it best", () => {
  assert.equal(viewUrl("/Users/a/x y.pdf", PROXY), `${PROXY}/_inline-ui/pdf/view?path=%2FUsers%2Fa%2Fx%20y.pdf`)
  assert.equal(viewUrl("/Users/a/part.STEP", PROXY), `${PROXY}/_inline-ui/file/view?path=%2FUsers%2Fa%2Fpart.STEP`)
  assert.equal(viewUrl("/Users/a/song.aiff", PROXY), `${PROXY}/_inline-ui/file/view?path=%2FUsers%2Fa%2Fsong.aiff`)
  assert.equal(viewUrl("/Users/a/x #1.html", PROXY), "file:///Users/a/x%20%231.html")
})

test("files the proxy can't read are shown by Chrome, or not at all", () => {
  assert.equal(viewUrl("/private/var/x/shot.png", PROXY), "file:///private/var/x/shot.png")
  assert.equal(viewUrl("/Users/a/shot.png", null), "file:///Users/a/shot.png")
  assert.equal(viewUrl("/private/var/x/part.stl", PROXY), null)
  assert.equal(viewUrl("/Users/a/old.avi", PROXY), null)
})
