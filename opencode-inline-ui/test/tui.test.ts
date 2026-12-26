import assert from "node:assert/strict"
import { test } from "node:test"
import { bindWidgetData } from "../gui/livebind.ts"
import { parsePatch } from "diff"
import { parseSource, scanPartial } from "../gui/parse.ts"
import { isMeshPreviewFile, isPreviewableFile, isProxyPreviewableFile, isRasterImageFile } from "../tui/files.ts"
import { buildValidUnifiedDiff, resolveHighlightFiletype } from "../tui/theme.ts"
import {
  barString,
  compareCells,
  fmtNum,
  formatCountdown,
  initialFieldValue,
  looksLikeFilePath,
  normalizeLevel,
  parseAnsiLines,
  parseDelimited,
  parseFields,
  parseInlineRich,
  readLogLines,
  replyFieldValue,
  resolveImageSource,
  sampleSeries,
  sparkString,
  stripFilePosition,
  trendSymbol,
  validateField,
} from "../tui/format.ts"

test("barString renders exact width and boundary values", () => {
  assert.equal(barString(0, 10), "░░░░░░░░░░")
  assert.equal(barString(1, 10), "██████████")
  assert.equal(barString(0.5, 10), "█████░░░░░")
  assert.equal([...barString(0.37, 12)].length, 12)
  assert.equal(barString(-2, 4), "░░░░")
  assert.equal(barString(5, 4), "████")
})

test("sparkString scales values and handles flat or long series", () => {
  assert.equal(sparkString([]), "")
  assert.equal(sparkString([5, 5, 5]), "▄▄▄")
  assert.equal(sparkString([0, 50, 100]), "▁▅█")
  assert.deepEqual(sampleSeries([1, 2, 3, 4, 5, 6], 3), [1, 4, 6])
  assert.equal([...sparkString(Array.from({ length: 100 }, (_, i) => i), 20)].length, 20)
})

test("normalizeLevel and trendSymbol map widget semantics", () => {
  assert.equal(normalizeLevel("tip"), "success")
  assert.equal(normalizeLevel("danger"), "error")
  assert.equal(normalizeLevel("note"), "info")
  assert.equal(normalizeLevel("unknown"), "neutral")
  assert.deepEqual(trendSymbol("up"), { symbol: "▲", label: "", level: "success" })
  assert.deepEqual(trendSymbol("-3%"), { symbol: "▼", label: "-3%", level: "error" })
  assert.deepEqual(trendSymbol("+18%"), { symbol: "▲", label: "+18%", level: "success" })
  assert.deepEqual(trendSymbol("flat"), { symbol: "▸", label: "", level: "neutral" })
})

test("formatCountdown handles ISO targets, seconds, and expiry", () => {
  const now = Date.parse("2026-12-26T12:00:00Z")
  assert.equal(formatCountdown("2026-12-26T13:05:10Z", undefined, now, "Ready"), "1h 5m 10s")
  assert.equal(formatCountdown("2026-12-26T11:59:00Z", undefined, now, "Expired"), "Expired")
  assert.equal(formatCountdown("", 90, now, "Done"), "1m 30s")
})

test("resolveImageSource and file path helpers handle local paths, line numbers, and URLs", () => {
  assert.equal(resolveImageSource("/tmp/chart.png"), "/tmp/chart.png")
  assert.equal(resolveImageSource("file:///tmp/my%20chart.png"), "/tmp/my chart.png")
  assert.equal(resolveImageSource("https://example.com/a.png"), "https://example.com/a.png")
  assert.equal(resolveImageSource("javascript:alert(1)"), undefined)
  assert.equal(looksLikeFilePath("/Users/me/app.ts:42"), true)
  assert.equal(looksLikeFilePath("src/index.ts"), true)
  assert.equal(looksLikeFilePath("https://example.com/a.ts"), false)
  assert.deepEqual(stripFilePosition("file:///tmp/a.rs#L12-L20"), { path: "/tmp/a.rs", line: 12 })
  assert.deepEqual(stripFilePosition("src/main.rs:88:4"), { path: "src/main.rs", line: 88 })
})

test("parseInlineRich tokenizes bold, italic, code, web links, and file links", () => {
  const tokens = parseInlineRich("See **docs** in `src/index.ts` or [OpenCode](https://opencode.ai) and /tmp/foo.rs:10")
  assert.ok(tokens.some((t) => t.bold && t.text === "docs"))
  assert.ok(tokens.some((t) => t.code && t.filePath === "src/index.ts"))
  assert.ok(tokens.some((t) => t.url === "https://opencode.ai" && t.text === "OpenCode"))
  assert.ok(tokens.some((t) => t.filePath === "/tmp/foo.rs:10"))
})

test("parseInlineRich links real paths and leaves slashes in prose alone", () => {
  const links = (text: string) => parseInlineRich(text).flatMap((t) => t.filePath ?? t.url ?? [])
  for (const prose of [
    "Stripped/synthetic/truncated hunks", "the ---/+++ headers", "Code/Diff", "read/write/edit/code/diff/json", "and/or, w/e.g. this",
    "run /popout or `/ui-demo`", "GET /_inline-ui/mesh/frame", "24/7 at 1.5/2.5", "package.json/tsconfig.json", "`npm run src/a.ts`",
  ]) assert.deepEqual(links(prose), [], prose)
  for (const [text, target] of [
    ["see /Users/me/app/render.ts.", "/Users/me/app/render.ts"], ["(~/opencode-tools/README.md)", "~/opencode-tools/README.md"],
    ["at ./tui/format.ts:12:3, then", "./tui/format.ts:12:3"], ["in tui/render.ts:470", "tui/render.ts:470"], ["**/tmp/a/b**", "/tmp/a/b"],
    ["`/Users/me/Application Support/x.log`", "/Users/me/Application Support/x.log"], ["https://a.dev/x.", "https://a.dev/x"],
    ["`https://a.dev`", "https://a.dev"], ["[the file](/tmp/a.ts:4)", "/tmp/a.ts:4"], ["file=/etc/hosts.d/x", "/etc/hosts.d/x"],
  ] as const) assert.deepEqual(links(text), [target], text)
  const source = "a/b/c and tui/x.ts: done. See https://a.dev, ok"
  assert.equal(parseInlineRich(source).map((t) => t.text).join(""), source)
})

test("parseAnsiLines preserves 16-color, 24-bit RGB, and carriage-return overwrites", () => {
  const lines = parseAnsiLines("\x1b[32mPASS\x1b[0m \x1b[38;2;255;0;128mRGB\x1b[0m\nold\rnew")
  assert.equal(lines.length, 2)
  assert.equal(lines[0][0].text, "PASS")
  assert.deepEqual(lines[0][0].fg, { kind: "semantic", name: "success" })
  assert.equal(lines[0][2].text, "RGB")
  assert.deepEqual(lines[0][2].fg, { kind: "hex", hex: "#ff0080" })
  assert.equal(lines[1][0].text, "new")
})

test("compareCells sorts numbers, durations, sizes, and strings properly", () => {
  assert.ok(compareCells("14ms", "1.2s") < 0)
  assert.ok(compareCells("512 KB", "2 GB") < 0)
  assert.ok(compareCells("9", "100") < 0)
  assert.ok(compareCells("alpha", "beta") < 0)
})

test("readLogLines parses raw multi-line logs and structured arrays", () => {
  const parsed = readLogLines({
    content: "2026-12-23T10:00:01Z INFO server started\n2026-12-23T10:00:02Z WARN slow query\n2026-12-23T10:00:03Z ERROR boom",
  })
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].level, "info")
  assert.equal(parsed[1].level, "warn")
  assert.equal(parsed[2].level, "error")
  assert.equal(parsed[2].message, "boom")
})

test("parseFields, validateField, and replyFieldValue match gui/inputs.ts rules", () => {
  const fields = parseFields([
    { name: "brightness", type: "slider", min: 0, max: 100, default: 60, unit: "%" },
    { name: "room", type: "dropdown", options: ["Porch", "Garage"], required: true },
    { name: "start_date", type: "date", required: true },
  ])
  assert.equal(fields[0].type, "range")
  assert.equal(initialFieldValue(fields[0]), "60")
  assert.equal(replyFieldValue(fields[0], "60"), "60 %")
  assert.equal(validateField(fields[0], "150"), "Must be at most 100 %.")
  assert.equal(fields[1].type, "select")
  assert.equal(validateField(fields[2], "bad"), "Use the format YYYY-MM-DD.")
  assert.equal(validateField(fields[2], "2026-12-26"), undefined)
})

test("parseDelimited handles quoted CSV and TSV cleanly", () => {
  const csv = parseDelimited('Name,Notes\n"Alice","hello, ""world"""\nBob,ok', ",")
  assert.deepEqual(csv.headers, ["Name", "Notes"])
  assert.deepEqual(csv.rows[0], ["Alice", 'hello, "world"'])
})

test("livebind binds live API data with paths and $text templates", () => {
  const bound = bindWidgetData(
    { label: "Temp", value: "—" },
    { value: "$.current.temp", description: { $text: "Wind {$.current.wind} km/h" } },
    { current: { temp: 24, wind: 11 } },
  )
  assert.equal(bound.value, 24)
  assert.equal(bound.description, "Wind 11 km/h")
})

test("fmtNum, parseSource, and scanPartial work cleanly", () => {
  assert.equal(fmtNum(42), "42")
  assert.equal(fmtNum(1500), "1.5K")
  assert.equal(fmtNum(2_500_000), "2.5M")
  const full = parseSource('{"type":"table","data":{"columns":["A"],"rows":[["1"]]}}')
  assert.equal(full.kind, "ok")
  const partial = scanPartial('{"title":"Dash","blocks":[{"type":"status","data":{"label":"OK","level":"success"}},{"type":"chart","data":')
  assert.ok(partial)
  assert.equal(partial.items.length, 2)
  assert.equal(partial.items[0].block?.type, "status")
  assert.equal(partial.items[1].type, "chart")
})

test("file preview classification separates text files, raster images, 3D meshes, and rich previews", () => {
  assert.equal(isPreviewableFile("/tmp/app.ts:42"), false)
  assert.equal(isPreviewableFile("/tmp/README.md"), false)
  assert.equal(isPreviewableFile("/tmp/config.json"), false)
  assert.equal(isPreviewableFile("/tmp/report.pdf"), true)
  assert.equal(isPreviewableFile("/tmp/shot.png"), true)
  assert.equal(isPreviewableFile("/tmp/clip.mp4"), true)
  assert.equal(isPreviewableFile("/tmp/part.step"), true)
  assert.equal(isRasterImageFile("/tmp/shot.png"), true)
  assert.equal(isRasterImageFile("/tmp/icon.svg"), false)
  assert.equal(isProxyPreviewableFile("/tmp/icon.svg"), true)
  assert.equal(isProxyPreviewableFile("/tmp/photo.heic"), true)
  assert.equal(isMeshPreviewFile("/tmp/bracket.3mf"), true)
  assert.equal(isMeshPreviewFile("/tmp/bracket.stl"), true)
  assert.equal(isMeshPreviewFile("/tmp/report.pdf"), false)
})

test("resolveHighlightFiletype maps short extensions and aliases to canonical tree-sitter filetypes", () => {
  assert.equal(resolveHighlightFiletype("/src/render.ts", "ts"), "typescript")
  assert.equal(resolveHighlightFiletype("/src/App.tsx", "tsx"), "typescriptreact")
  assert.equal(resolveHighlightFiletype("/src/index.mjs", "js"), "javascript")
  assert.equal(resolveHighlightFiletype("/src/Button.jsx", "jsx"), "javascriptreact")
  assert.equal(resolveHighlightFiletype("/src/main.rs", "rust"), "rust")
  assert.equal(resolveHighlightFiletype("/scripts/run.zsh", "shell"), "bash")
  assert.equal(resolveHighlightFiletype("/cfg/tsconfig.jsonc", "jsonc"), "json")
  assert.equal(resolveHighlightFiletype("/repo/Makefile", "shell"), "make")
  assert.equal(resolveHighlightFiletype(undefined, "ts"), "typescript")
  assert.equal(resolveHighlightFiletype(undefined, "py"), "python")
  assert.equal(resolveHighlightFiletype(undefined, "text"), undefined)
})

test("buildValidUnifiedDiff normalizes stripped headers, synthetic hunks, and truncated patches for DiffRenderable", () => {
  const synthetic = buildValidUnifiedDiff(["@@ edit 1 @@", "-const a = 1", "+const a = 2", "+const b = 3"], "tui/render.ts")
  const p1 = parsePatch(synthetic)
  assert.equal(p1.length, 1)
  assert.equal(p1[0].hunks.length, 1)
  assert.equal(p1[0].hunks[0].oldLines, 1)
  assert.equal(p1[0].hunks[0].newLines, 2)

  const truncated = buildValidUnifiedDiff(["@@ -10,50 +10,55 @@", " const x = 1", "-const y = 2", "+const y = 3"], "/Users/test/app.ts")
  const p2 = parsePatch(truncated)
  assert.equal(p2.length, 1)
  assert.equal(p2[0].hunks.length, 1)
  assert.equal(p2[0].hunks[0].oldStart, 10)
  assert.equal(p2[0].hunks[0].oldLines, 2)
  assert.equal(p2[0].hunks[0].newLines, 2)
})
