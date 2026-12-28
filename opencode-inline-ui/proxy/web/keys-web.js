// Inline-UI proxy: what the keys of `opencode-keys` move over on OpenCode Web.
//
// That plugin (`opencode-keys/gui/init.ts`) catches the keys and draws the cursor, and asks a helper where
// each key leads. On a Mac the helper is a program that reads the window; here it is this script. It
// answers requests to an address that exists only in this page, with the same lines of JSON as the program
// (`opencode-keys/helper/src/protocol.rs`).
//
// The app draws on one canvas, with see-through elements over it for screen readers: every text near the
// view, where it is drawn. The cursor moves over those. While it scrolls, the app puts them in place only
// now and then, so in between the way scrolled so far is added here.
//
// Nothing runs until the plugin connects, and nothing at all on phones.
;(() => {
  const ADDRESS = "https://opencode-keys.invalid/"

  // ── Moving over lines of text ─────────────────────────────────────────
  // A row has `runs` from left to right, each with its characters' `cells`. A spot is [row, run, cell].
  // `helper/src/grid.rs` has the same rules for the desktop app, and `tui/motions.ts` for the terminal.

  /** White space, and lines, blocks and icons drawn with characters. */
  const BLANK = /^[\s\p{Cc}\p{Cf}\u2500-\u259F\uE000-\uF8FF\u{1FB00}-\u{1FBFF}\u{F0000}-\u{FFFFD}]/u
  const WORD = /^[\p{L}\p{N}_]/u
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

  /** The characters of a text's line that starts at unit `start`. */
  function cellsOf(text, start) {
    const cells = []
    for (const { segment, index } of graphemes.segment(text)) {
      cells.push({ start: start + index, end: start + index + segment.length, kind: BLANK.test(segment) ? 0 : WORD.test(segment) ? 1 : 2 })
    }
    return cells
  }
  const cells = (run) => (run.cells ??= cellsOf(run.text, run.start))

  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const before = (a, b) => compare(a, b) < 0

  /** All characters of a row that aren't blank. */
  function textOf(rows, at) {
    const row = rows[at]
    if (!row) return []
    return (row.spots ??= row.runs.flatMap((run, r) => cells(run).flatMap((cell, c) => (cell.kind ? [[r, c]] : [])))).map(([r, c]) => [at, r, c])
  }
  const start = (rows, at) => textOf(rows, at)[0]
  const end = (rows, at) => textOf(rows, at).at(-1)
  const hasText = (row) => (row.full ??= row.runs.some((run) => cells(run).some((cell) => cell.kind)))

  function textRow(rows, at, step) {
    for (let to = at + step; to >= 0 && to < rows.length; to += step) if (hasText(rows[to])) return to
    return undefined
  }

  /** The first and last character of each word; signs in a row are a word too, as in Vim. */
  function wordsOf(rows, at) {
    const words = []
    let last = null
    rows[at].runs.forEach((run, r) =>
      cells(run).forEach(({ kind }, c) => {
        const spot = [at, r, c]
        if (kind && last?.kind === kind && last.run === r) words.at(-1)[1] = spot
        else if (kind) words.push([spot, spot])
        last = { kind, run: r }
      }),
    )
    return words
  }

  /** There is an empty line above, or more room than between lines. */
  function startsBlock(rows, at) {
    const [row, above] = [rows[at], rows[at - 1]]
    if (!above || !hasText(row)) return false
    return !hasText(above) || row.y - (above.y + above.h) > Math.min(row.h, above.h) * 0.45
  }

  /** The character of a row's text nearest to a horizontal place. `left` measures where one starts. */
  function atX(rows, at, x, left) {
    const [first, last] = [start(rows, at), end(rows, at)]
    if (!first) return undefined
    const away = (run) => Math.max(run.x - x, x - (run.x + run.w), 0)
    let best = 0
    rows[at].runs.forEach((run, r) => {
      if (cells(run).length && away(run) < away(rows[at].runs[best])) best = r
    })
    const run = rows[at].runs[best]
    let [low, high] = [0, cells(run).length]
    while (high - low > 1) {
      const middle = (low + high) >> 1
      if (left(run, cells(run)[middle]) <= x) low = middle
      else high = middle
    }
    const spot = [at, best, low]
    return before(spot, first) ? first : before(last, spot) ? last : spot
  }

  /** Where a key leads, or nothing if that is past the rows given. `x` is the place j and k keep to. */
  function step(rows, at, key, x, left) {
    const row = at[0]
    switch (key) {
      case "h":
      case "l": {
        const run = rows[row].runs
        let [r, c] = [at[1], at[2] + (key === "h" ? -1 : 1)]
        while (r >= 0 && r < run.length && !(c >= 0 && c < cells(run[r]).length)) {
          r += key === "h" ? -1 : 1
          c = key === "h" ? cells(run[r] ?? { text: "", start: 0 }).length - 1 : 0
        }
        const to = r < 0 || r >= run.length ? at : [row, r, c]
        const [first, last] = [start(rows, row), end(rows, row)]
        if (!first) return to
        return before(to, first) ? first : before(last, to) ? last : to
      }
      case "0":
        return start(rows, row)
      case "$":
        return end(rows, row)
      case "j":
      case "k": {
        const to = textRow(rows, row, key === "j" ? 1 : -1)
        return to === undefined ? undefined : atX(rows, to, x, left)
      }
      case "w":
      case "e": {
        const edge = key === "w" ? 0 : 1
        const here = wordsOf(rows, row).find((word) => before(at, word[edge]))
        if (here) return here[edge]
        const to = textRow(rows, row, 1)
        return to === undefined ? undefined : wordsOf(rows, to)[0][edge]
      }
      case "b": {
        const here = wordsOf(rows, row).findLast((word) => before(word[0], at))
        if (here) return here[0]
        const to = textRow(rows, row, -1)
        return to === undefined ? undefined : wordsOf(rows, to).at(-1)[0]
      }
      default: {
        const way = key === "}" ? 1 : -1
        for (let to = row + way; to >= 0 && to < rows.length; to += way) if (startsBlock(rows, to)) return start(rows, to)
        return undefined
      }
    }
  }

  /** What is selected from one spot to another, both included: the units of each run. */
  function between(rows, a, b, lines) {
    const [from, to] = before(b, a) ? [b, a] : [a, b]
    const parts = []
    for (let at = from[0]; at <= to[0]; at++) {
      rows[at]?.runs.forEach((run, r) => {
        let [first, last] = [run.start, run.start + run.text.length]
        if (!lines && at === from[0]) {
          if (r < from[1]) return
          if (r === from[1]) first = cells(run)[from[2]]?.start ?? first
        }
        if (!lines && at === to[0]) {
          if (r > to[1]) return
          if (r === to[1]) last = cells(run)[to[2]]?.end ?? last
        }
        if (last > first) parts.push({ row: rows[at], run, start: first, end: last })
      })
    }
    return parts
  }

  /** The text of such parts. A line that was only wrapped goes on; others start a new one. */
  function textBetween(parts) {
    let out = ""
    let last = null
    for (const { row, run, start: from, end: to } of parts) {
      if (last && last.run.node === run.node && !run.fresh) {
        // White space where it was wrapped may not be drawn
        out += run.whole.slice(last.end, from)
      } else if (last) {
        const beside = last.row === row
        out = beside ? out : out.trimEnd()
        // Parts of one text, such as a link in it, follow each other
        if (!(run.block === last.run.block && !run.fresh)) out += beside ? " " : "\n"
      }
      out += run.text.slice(from - run.start, to - run.start)
      last = { row, run, end: to }
    }
    return out.trimEnd()
  }

  const LETTERS = "asdfghjklqwertyuiopzxcvbnm"
  /** One label each, none the start of another. */
  function labels(count) {
    if (count <= LETTERS.length) return [...LETTERS.slice(0, count)]
    return Array.from({ length: Math.min(count, LETTERS.length ** 2) }, (_, i) => LETTERS[Math.floor(i / LETTERS.length)] + LETTERS[i % LETTERS.length])
  }

  if (typeof window === "undefined") {
    globalThis.ocxKeysRules = { cellsOf, step, between, textBetween, labels }
    return
  }

  // Phones have no keys. The phone layout may have changed what the browser says about touch by now.
  const touch = "ontouchstart" in window || window.matchMedia("(any-pointer: coarse)").matches
  if (window.__ocxKeys || (touch && Math.min(window.screen.width, window.screen.height) < 768)) return
  window.__ocxKeys = true

  // ── The page ──────────────────────────────────────────────────────────

  /** Kept between the cursor and the edge while there is more to scroll to: two lines. */
  const MARGIN = 40
  /** Where there is no text to move to, the page goes on by this much. */
  const STEP = 66
  /** Texts are read this far above and below the view. The app has no more than that ready. */
  const REACH = 1200
  /** The app shows a turn of the wheel by then, or not at all. */
  const TURNED = 300
  /** Holds the whole page. */
  const WHOLE = "rune-focus-container-1"
  const CLICKABLE = 'a, button, input, textarea, [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="option"], [role="checkbox"], [role="switch"], [role="radio"], [role="treeitem"]'

  const canvas = () => document.querySelector("canvas")
  const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high))
  const wait = (ms) => new Promise((done) => setTimeout(done, ms))
  const meet = (a, b) => {
    const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)]
    const [w, h] = [Math.min(a.x + a.w, b.x + b.w) - x, Math.min(a.y + a.h, b.y + b.h) - y]
    return w > 0 && h > 0 ? { x, y, w, h } : null
  }
  const box = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, w: width, h: height }
  }
  const screen_ = () => ({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight })

  /** Whether an element is one that scrolls. All of those hold one thing, without a size of its own. */
  const isPart = (el) => el.tagName === "DIV" && el.style.overflow === "clip" && el.firstElementChild?.getAttribute("role") === "none"
  /** The nearest scrolling part around an element. */
  function partAround(el) {
    for (let at = el.parentElement; at; at = at.parentElement) if (isPart(at) && at.id !== WHOLE) return at
    return null
  }

  /** The largest scrolling part of a column. */
  function partOf(pane) {
    let best = null
    let most = 0
    for (const none of document.querySelectorAll('div > [role="none"]:first-child')) {
      const el = none.parentElement
      if (!isPart(el) || el.id === WHOLE || el.closest("#composer") || partAround(el) || Boolean(el.closest("#side-region")) !== (pane === "side")) continue
      const shown = meet(box(el), screen_())
      if (!shown || shown.h < 120 || shown.w < 200 || shown.w * shown.h <= most) continue
      most = shown.w * shown.h
      best = el
    }
    return best
  }

  /** What shows of a part, without the header drawn over its top. */
  function uncovered(part) {
    const view = box(part)
    let header = 0
    for (const el of document.querySelectorAll("button")) {
      const b = el.getBoundingClientRect()
      if (b.height && b.top < view.y + 40 && b.bottom > view.y && b.bottom < view.y + view.h / 2 && b.left < view.x + view.w && b.right > view.x && !part.contains(el)) {
        header = Math.max(header, b.bottom - view.y)
      }
    }
    return { ...view, y: view.y + header, h: view.h - header }
  }

  const range = document.createRange()
  function rectsOf(node, from, to) {
    range.setStart(node, from)
    range.setEnd(node, to)
    return range.getClientRects()
  }
  /** Around the drawn part of some units; nothing if none of them is drawn. */
  function rectOf(node, from, to) {
    if (!node.isConnected || to > node.length) return null
    let around = null
    for (const { x, y, right, bottom, height } of rectsOf(node, from, to)) {
      if (!height) continue
      around = around
        ? { x: Math.min(around.x, x), y: Math.min(around.y, y), right: Math.max(around.right, right), bottom: Math.max(around.bottom, bottom) }
        : { x, y, right, bottom }
    }
    return around && { x: around.x, y: around.y, w: around.right - around.x, h: around.bottom - around.y }
  }

  /** The drawn lines of one text: its units and places. */
  function linesOf(node, low, high) {
    const lines = []
    let from = 0
    for (const hard of node.data.split("\n")) {
      const to = from + hard.length
      if (hard) {
        const all = rectOf(node, from, to)
        if (all && all.y > high) break
        const one = all && rectOf(node, from, from + 1)
        if (all && all.y + all.h >= low) {
          if (!one || all.h < one.h * 1.7) lines.push({ from, to, rect: all, fresh: true })
          else wrapped(node, from, to, lines)
        }
      }
      from = to + 1
    }
    return lines
  }

  /** Cuts a text without line breaks where it is wrapped. */
  function wrapped(node, from, to, lines) {
    let fresh = true
    while (from < to) {
      const first = rectOf(node, from, from + 1)
      if (!first) {
        from++
        continue
      }
      const middle = first.y + first.h / 2
      let [low, high] = [from + 1, to]
      while (low < high) {
        const at = (low + high + 1) >> 1
        const rect = rectOf(node, at - 1, at)
        if (!rect || rect.y < middle) low = at
        else high = at - 1
      }
      lines.push({ from, to: low, rect: rectOf(node, from, low) ?? first, fresh })
      fresh = false
      from = low
    }
  }

  // ── The cursor ────────────────────────────────────────────────────────
  // Heights of rows are from the start of all there is in the column, so they stay when it scrolls.

  function makeReader(emit) {
    /** The column the keys are in: its part that scrolls, and what that holds. */
    let pane = "main"
    let part = null
    let rows = []
    let boxes = []
    /** The view of the part, without the header over it. */
    let clip = null
    /** How far down the page the start of the column is, as the app last put it, and as it is by now. */
    let told = 0
    let top = 0
    let height = 0
    let turnedAt = -Infinity
    /** The cursor: a spot in `rows`, and what is there to find it again. */
    let at = null
    let mark = null
    let goal = null
    let anchor = null
    let leader = false
    let changed = true
    /** The last turn of the wheel in a box that scrolls by itself. */
    let inBox = null
    let width = 0
    let shown = ""

    const watcher = new MutationObserver(() => {
      changed = true
      soon()
    })

    const content = () => part?.firstElementChild
    const isThere = () => Boolean(part?.isConnected && content())

    /** Notes where the app says the column is now. `false` while it is still on its way. */
    function follow() {
      const all = content().getBoundingClientRect()
      const last = content().lastElementChild?.getBoundingClientRect().bottom ?? all.bottom
      height = Math.max(all.bottom, last) - all.top
      const late = performance.now() - turnedAt <= TURNED
      const near = all.top !== told && Math.abs(all.top - top) < 2
      told = all.top
      if (late && !near) return false
      top = told
      return true
    }

    /** How much further down the texts around the cursor are in rows read later: something above got its real height. */
    function shiftTo(next) {
      if (!at) return 0
      const places = new Map()
      for (const row of next) if (!row.box) for (const run of row.runs) if (run.fresh && !places.has(run.node)) places.set(run.node, run)
      for (let away = 0; away < rows.length; away++) {
        for (const row of [rows[at[0] - away], rows[at[0] + away]]) {
          if (!row || row.box) continue
          for (const run of row.runs) {
            const now = places.get(run.node)
            if (now?.start === run.start) return now.y - run.y
          }
        }
      }
      return 0
    }

    const leftOf = (run, cell) => {
      const rect = rectOf(run.node, cell.start, cell.end)
      return rect ? rect.x : run.x + (run.w * (cell.start - run.start)) / Math.max(1, run.text.length)
    }

    /** Reads the lines of the column as the app has them now. */
    function read() {
      changed = false
      const view = box(part)
      told = content().getBoundingClientRect().top
      const base = told
      clip = uncovered(part)
      boxes = []
      const known = new Map()
      /** The part in the column that a text scrolls in by itself. */
      const boxOf = (el) => {
        const inner = isPart(el) ? el : partAround(el)
        if (!inner || inner === part) return null
        if (!known.has(inner)) {
          const { x, y, w, h } = box(inner)
          known.set(inner, { el: inner, x, y: y - base, w, h })
          boxes.push(known.get(inner))
        }
        return known.get(inner)
      }
      const groups = new Map()
      const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.data.trim()) continue
        const el = node.parentElement
        const area = el.getBoundingClientRect()
        // Texts for screen readers alone have no size
        if (area.width < 4 || area.height < 4 || area.bottom < view.y - REACH || area.top > view.y + view.h + REACH) continue
        const inner = boxOf(el)
        const [low, high] = inner ? [inner.y + base - inner.h, inner.y + base + inner.h * 2] : [-Infinity, Infinity]
        const block = el.closest("p, h1, h2, h3, h4, h5, h6, li, button, pre") ?? el
        // A cell as wide as its text can be a hair too narrow here, and wrap where the app doesn't
        const line = rectOf(node, 0, node.length)
        if (line && line.h > area.height * 1.3 && area.height < 40) el.style.whiteSpace = "pre"
        const runs = groups.get(inner) ?? groups.set(inner, []).get(inner)
        for (const { from, to, rect, fresh } of linesOf(node, Math.max(low, view.y - REACH), Math.min(high, view.y + view.h + REACH))) {
          runs.push({ node, block, whole: node.data, start: from, text: node.data.slice(from, to), fresh, x: rect.x, y: rect.y - base, w: rect.w, h: rect.h })
        }
      }
      // Texts side by side are one row; a part that scrolls by itself keeps its rows together
      const parts = []
      for (const [inner, runs] of groups) {
        const own = []
        runs.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))
        for (const run of runs) {
          const row = own.at(-1)
          if (row && Math.abs(row.y + row.h / 2 - (run.y + run.h / 2)) < Math.min(row.h, run.h) / 2) {
            const bottom = Math.max(row.y + row.h, run.y + run.h)
            row.y = Math.min(row.y, run.y)
            row.h = bottom - row.y
            row.runs.push(run)
          } else own.push({ y: run.y, h: run.h, runs: [run], box: inner })
        }
        for (const row of own) row.runs.sort((a, b) => a.x - b.x)
        if (inner) parts.push({ y: inner.y, rows: own })
        else for (const row of own) parts.push({ y: row.y, rows: [row] })
      }
      parts.sort((a, b) => a.y - b.y)
      return parts.flatMap((one) => one.rows)
    }

    const cellAt = (spot) => {
      const run = rows[spot[0]]?.runs[spot[1]]
      const cell = run && cells(run)[spot[2]]
      return cell && { row: rows[spot[0]], run, cell }
    }

    /** Remembers what is at a spot, to find it in rows read later. */
    function markOf(spot) {
      const found = cellAt(spot)
      if (!found) return null
      const { run, row, cell } = found
      return { node: run.node, whole: run.whole, unit: cell.start, y: row.y, h: row.h, x: leftOf(run, cell) }
    }

    /** Where a mark is in `list`: on its own text, or on one just like it that took its place. */
    function find(list, wanted) {
      if (!wanted) return null
      let best = null
      let least = Infinity
      list.forEach((row, r) =>
        row.runs.forEach((run, i) => {
          const same = run.node === wanted.node
          if ((!same && run.whole !== wanted.whole) || wanted.unit < run.start || wanted.unit > run.start + run.text.length) return
          const away = same ? -1 : Math.abs(row.y - wanted.y)
          if (away >= least) return
          const c = cells(run).findLastIndex((cell) => cell.start <= wanted.unit)
          if (c < 0) return
          least = away
          best = [r, i, c]
        }),
      )
      return best
    }

    /** Reads the rows again, with the cursor where it was. `false` when there are none. */
    function refresh() {
      if (!isThere()) return false
      const there = follow()
      if (rows.length && (!changed || isBoxLate())) return true
      const next = read()
      const by = shiftTo(next)
      if (Math.abs(by) >= 1) {
        // The app keeps what is in view where it is
        if (!there) top -= by
        if (mark) mark.y += by
        if (anchor) anchor.y += by
      }
      if (anchor && rows.length && next.length) {
        // The app keeps only what is near the view, but what is selected must stay known
        const [first, last] = [next[0].y, next.at(-1).y]
        const moved = (row) => ({ ...row, y: row.y + by, runs: row.runs.map((run) => ({ ...run, y: run.y + by })) })
        const above = rows.map(moved).filter((row) => row.y < first - 2)
        const below = rows.map(moved).filter((row) => row.y > last + 2)
        rows = [...above, ...next, ...below]
      } else rows = next
      at = find(rows, mark) ?? (mark ? nearest(mark.y + top, mark.x) : null)
      if (at) mark = markOf(at)
      return rows.length > 0
    }

    const inView = (row) => {
      const y = row.y + top
      if (y < clip.y - 1 || y + row.h > clip.y + clip.h + 1) return false
      return !row.box || (row.y >= row.box.y - 1 && row.y + row.h <= row.box.y + row.box.h + 1)
    }

    /** The nearest text in view to a height on the screen, looking further down first. */
    function nearest(y, x) {
      let found
      rows.forEach((row, r) => {
        if (!hasText(row) || !inView(row)) return
        if (found === undefined || rows[found].y + rows[found].h + top <= y) found = r
      })
      return found === undefined ? null : (atX(rows, found, x, leftOf) ?? null)
    }

    function place(to, x) {
      at = to
      mark = markOf(to)
      goal = x
    }

    // ── Scrolling ──

    /** Turns the wheel over a place, as a mouse would. */
    function wheel(x, y, deltaX, deltaY) {
      // The app scrolls what the pointer was last over, wherever the wheel says it is
      point("pointermove", x, y)
      canvas()?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaMode: 0, deltaX, deltaY, clientX: x, clientY: y }))
      if (mouse) point("pointermove", mouse.x, mouse.y)
    }

    /** A place in the column that no part in it which scrolls by itself is at. */
    function clear() {
      const middle = clip.x + clip.w / 2
      for (const x of [middle, clip.x + clip.w - 24, clip.x + 24]) {
        for (const share of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const y = clip.y + clip.h * share
          if (!boxes.some((one) => x >= one.x - 4 && x <= one.x + one.w + 4 && y >= one.y + top - 4 && y <= one.y + one.h + top + 4)) return [x, y]
        }
      }
      return [clip.x + 24, clip.y + clip.h / 2]
    }

    /** Scrolls the column; how far it went. */
    function scroll(by) {
      const view = box(part)
      const to = clamp(top - by, view.y + view.h - height, view.y)
      const moved = top - to
      if (Math.abs(moved) < 1) return 0
      const [x, y] = clear()
      wheel(x, y, 0, moved)
      turnedAt = performance.now()
      top = to
      return moved
    }

    // The mouse's own turns count too
    window.addEventListener(
      "wheel",
      (ev) => {
        if (!ev.isTrusted || !at || !isThere() || ev.deltaMode !== 0 || ev.ctrlKey) return
        const view = box(part)
        if (!meet(view, { x: ev.clientX, y: ev.clientY, w: 1, h: 1 })) return
        const inner = boxes.find((one) => meet({ ...one, y: one.y + top }, { x: ev.clientX, y: ev.clientY, w: 1, h: 1 }))
        if (inner) return
        top = clamp(top - ev.deltaY, view.y + view.h - height, view.y)
        turnedAt = performance.now()
        soon()
      },
      { capture: true, passive: true },
    )

    /** Waits until the app has put its texts where they are now. */
    async function settled() {
      const from = performance.now()
      while (performance.now() - from < TURNED && isThere()) {
        await wait(16)
        follow()
        if (Math.abs(told - top) < 2) break
      }
      changed = true
    }

    /** Scrolls so that the cursor is in view with two lines to spare, where there are any. */
    function reveal(onward) {
      const row = rows[at[0]]
      if (row.box) revealIn(row)
      const now = rows[at[0]]
      const y = now.y + top
      const over = onward ? Math.max(0, y + now.h - (clip.y + clip.h - MARGIN)) : Math.min(0, y - clip.y - MARGIN)
      if (Math.abs(over) >= 1) scroll(over)
    }

    /** The same in a box that scrolls by itself. */
    function revealIn(row) {
      const { box: inner } = row
      const past = (low, high, from, to) => Math.min(0, low - from) + Math.max(0, high - to)
      const down = past(row.y, row.y + row.h, inner.y, inner.y + inner.h)
      const { run, cell } = cellAt(at)
      const rect = rectOf(run.node, cell.start, cell.end)
      const right = rect ? past(rect.x, rect.x + rect.w, inner.x, inner.x + inner.w) : 0
      if (Math.abs(down) < 1 && Math.abs(right) < 1) return
      const seen = meet({ ...inner, y: inner.y + top }, clip)
      if (!seen) return
      const shift = Math.abs(right) < 1 ? 0 : right + Math.sign(right) * MARGIN
      wheel(seen.x + seen.w / 2, seen.y + seen.h / 2, shift, down)
      // Its lines are where they will be; the app puts its texts there a moment later
      for (const one of rows) {
        if (one.box !== inner) continue
        one.y -= down
        for (const part of one.runs) {
          part.y -= down
          part.x -= shift
        }
      }
      mark = markOf(at)
      inBox = { until: performance.now() + TURNED, node: run.node, unit: cell.start, end: cell.end, y: mark.y }
    }

    /** Whether a box that scrolls by itself is still on its way, so that reading it would give old places. */
    function isBoxLate() {
      if (!inBox) return false
      const rect = performance.now() < inBox.until && rectOf(inBox.node, inBox.unit, inBox.end)
      if (rect && Math.abs(rect.y - told - inBox.y) >= 2) return true
      inBox = null
      return false
    }

    // ── Keys ──

    async function travel(key) {
      const x = goal ?? mark.x
      const onward = !["k", "b", "{"].includes(key)
      const keep = key === "j" || key === "k" ? x : null
      for (let tries = 0; tries < 30; tries++) {
        const to = step(rows, at, key, x, leftOf)
        if (to) {
          place(to, keep)
          return reveal(onward)
        }
        // The next text may not be ready yet, or there is a picture between
        await settled()
        if (!refresh() || !at) return
        const again = step(rows, at, key, x, leftOf)
        if (again) continue
        if (!scroll(onward ? STEP : -STEP)) return
      }
    }

    /** Half a page. The cursor stays at its place on the screen; at an end it goes on by itself. */
    async function page(down) {
      const by = (clip.h / 2) * (down ? 1 : -1)
      const row = rows[at[0]]
      const y = row.y + top + row.h / 2
      const x = goal ?? mark.x
      const moved = scroll(by)
      let to = nearest(moved ? y : clamp(y + by, clip.y, clip.y + clip.h), x)
      if (!to) {
        await settled()
        if (!refresh()) return
        to = nearest(y, x)
      }
      if (to) place(to, x)
    }

    /** To the first or last text. More of it may load on the way. */
    async function toEnd(down) {
      const began = performance.now()
      let moved = began
      while (performance.now() - began < 4000 && performance.now() - moved < 250) {
        if (scroll(down ? 1e7 : -1e7)) moved = performance.now()
        await settled()
        const was = height
        if (!refresh()) return
        if (Math.abs(was - height) > 1) moved = performance.now()
        const to = nearest(down ? clip.y + clip.h : clip.y, clip.x)
        if (to) place(to, null)
        tell()
      }
    }

    // ── Folding ──
    // The plugin folds; here is only what the cursor is on. All that tells steps and turns apart are the
    // names they have for screen readers.

    const CARDS = '[role="group"][aria-label="tool-cards"]'
    const TURN = /^Prompt (\d+) of (\d+)\b/

    /** The steps around an element, inner first. */
    function stepsAround(el) {
      const cards = el.closest(CARDS)
      const steps = []
      for (let one = el.closest('[role="group"]'); cards && one && one !== cards; one = one.parentElement.closest('[role="group"]')) {
        const label = one.getAttribute("aria-label")
        if (label) steps.push(label)
      }
      return steps
    }

    /** The headings of the prompts there are now, as [element, number, of how many]. */
    const prompts = () =>
      [...part.querySelectorAll("h2")].flatMap((el) => {
        const found = TURN.exec(el.textContent)
        return found ? [[el, Number(found[1]), Number(found[2])]] : []
      })

    function fold(how) {
      if (!refresh() || !at) return
      const el = cellAt(at).run.node.parentElement
      const all = prompts()
      const isAfter = (other) => Boolean(other.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
      const own = all.findLast(([heading]) => isAfter(heading))
      // The app keeps only what is near the view, so a long reply's own prompt may be gone
      const next = all.find(([heading]) => !isAfter(heading))
      const turn = own ? own.slice(1) : next ? [next[1] - 1, next[2]] : null
      emit({ ev: "fold", how, steps: stepsAround(el), turn, seen: Boolean(own && own[0].getBoundingClientRect().y >= clip.y) })
    }

    /** What was folded gets the cursor, once the app has drawn it. */
    async function folded({ steps, turn }) {
      const target = () => {
        if (steps.length) return [...part.querySelectorAll('[role="group"]')].find((el) => el.getAttribute("aria-label") === steps[0])
        return prompts().find(([, n]) => n === turn?.[0])?.[0]
      }
      const began = performance.now()
      let last = null
      let still = 0
      changed = false
      while (performance.now() - began < 1500 && still < 3) {
        await wait(50)
        if (!isThere()) return
        // The watcher tells when something in the chat is another
        if (!changed) continue
        const y = target()?.getBoundingClientRect().y
        still = y !== undefined && y === last ? still + 1 : 0
        last = y
      }
      changed = true
      if (!refresh()) return
      const el = target()
      if (!el) return
      const isIn = (node) => (steps.length ? el.contains(node) : Boolean(el.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))
      const mine = (row) => row.runs.findIndex((run) => isIn(run.node) && !(!steps.length && isPrompt(el, run.node)))
      const row = rows.findIndex((one) => hasText(one) && mine(one) >= 0)
      const to = row < 0 ? null : start(rows, row)
      if (!to) return
      place(to, null)
      reveal(false)
      reveal(true)
    }

    /** Whether a text is the prompt's own: it is before the reply's heading. */
    function isPrompt(heading, node) {
      const reply = [...part.querySelectorAll("h3")].find((el) => el.id.startsWith("reply-heading") && heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
      return Boolean(reply && node.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING)
    }

    const tidy = (text) => text.replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "")

    function yank() {
      if (!anchor) {
        const { run } = cellAt(at)
        // All of a tool call's header, whose parts are texts of their own
        const button = run.node.parentElement.closest("button")
        const text = button ? [...button.querySelectorAll("span, p")].map((part) => part.textContent.trim()).filter(Boolean).join(" ") || button.textContent : run.block.textContent
        return emit({ ev: "copy", text: tidy(text) })
      }
      const from = find(rows, anchor)
      const text = from ? textBetween(between(rows, from, at, anchor.lines)) : ""
      anchor = null
      if (text) emit({ ev: "copy", text: tidy(text) })
    }

    async function press(key) {
      const twice = leader
      leader = false
      if (!isThere() && !open(pane)) return
      if (!refresh() || !at) return
      switch (key) {
        case "ArrowLeft":
        case "ArrowRight":
        case "ArrowUp":
        case "ArrowDown":
          return travel({ ArrowLeft: "h", ArrowRight: "l", ArrowUp: "k", ArrowDown: "j" }[key])
        case "Home":
        case "^":
          return travel("0")
        case "End":
          return travel("$")
        case "g":
          if (twice) return toEnd(false)
          leader = true
          return
        case "G":
          return toEnd(true)
        case "d":
        case "u":
          return page(key === "d")
        case "v":
        case "V": {
          const lines = key === "V"
          anchor = anchor?.lines === lines ? null : { ...(anchor ?? mark), lines }
          return
        }
        case "o": {
          const other = anchor && find(rows, anchor)
          if (!other) return
          anchor = { ...mark, lines: anchor.lines }
          place(other, null)
          reveal(true)
          return reveal(false)
        }
        case "Escape":
          anchor = null
          return
        case "y":
          return yank()
        case "Enter":
          if (!anchor) await click()
          return
        default:
          if ("hjklwbe0${}".includes(key)) return travel(key)
      }
    }

    /** Presses the mouse where the cursor is, as in the terminal. */
    async function click() {
      const area = caret()
      if (!area) return
      tap(area.x + area.w / 2, area.y + area.h / 2)
      changed = true
      await wait(60)
      emit({ ev: "clicked" })
      shown = ""
      setTimeout(soon, 250)
    }

    // ── What the plugin draws ──

    const scale = () => (width > 0 ? width / window.innerWidth : 1)
    const area = ({ x, y, w, h }) => [x, y, w, h].map((n) => Math.round(n * scale() * 2) / 2)

    function caret() {
      const found = at && cellAt(at)
      if (!found) return null
      const { row, run, cell } = found
      const rect = rectOf(run.node, cell.start, cell.end)
      const all = { x: rect ? rect.x : leftOf(run, cell), y: run.y + top, w: Math.max(rect?.w ?? 0, 2), h: run.h }
      const seen = meet(all, clip)
      return seen && row.box ? meet(seen, { ...row.box, y: row.box.y + top }) : seen
    }

    function tell() {
      const now = caret()
      let event = { ev: "read", caret: now && area(now) }
      if (anchor) {
        const from = find(rows, anchor)
        const areas = []
        for (const { row, run, start: first, end: last } of from ? between(rows, from, at, anchor.lines) : []) {
          const y = run.y + top
          if (y + run.h < clip.y || y > clip.y + clip.h) continue
          const rect = first === run.start && last === run.start + run.text.length ? run : rectOf(run.node, first, last)
          let seen = rect && meet({ x: rect.x, y, w: rect.w, h: run.h }, clip)
          if (seen && row.box) seen = meet(seen, { ...row.box, y: row.box.y + top })
          if (seen) areas.push(area(seen))
        }
        event = { ev: "select", lines: anchor.lines, areas, caret: event.caret }
      }
      const line = JSON.stringify(event)
      if (line === shown) return
      shown = line
      emit(event)
    }

    /** Puts the cursor in a column, at the last line in view as in the terminal. */
    function open(next, start) {
      const found = partOf(next)
      watcher.disconnect()
      part = found
      at = null
      mark = null
      goal = null
      anchor = null
      rows = []
      if (!found || !content()) return false
      pane = next
      watcher.observe(found, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style"] })
      top = content().getBoundingClientRect().top
      turnedAt = -Infinity
      changed = true
      follow()
      rows = read()
      const to = start ? find(rows, start) : nearest(clip.y + clip.h, clip.x)
      if (to) place(to, null)
      return Boolean(to)
    }

    // ── Following the page between keys ──

    let on = false
    let timer = 0
    let busy = false
    /** The page changed: tells where the cursor is now, once in a while. */
    function soon() {
      if (!on || timer) return
      timer = setTimeout(() => {
        timer = 0
        if (on && !busy) look()
      }, 50)
    }
    function look() {
      if (!isThere() || !part.getClientRects().length) {
        if (!open(pane) && !open("main")) {
          setTimeout(soon, 400)
          return tell()
        }
      }
      if (!refresh()) return tell()
      if (!at) {
        const to = nearest(clip.y + clip.h, clip.x)
        if (to) place(to, null)
      } else if (!anchor && !rows[at[0]].box && !inView(rows[at[0]])) {
        // Scrolled away from the cursor with the mouse: it waits at the edge
        const to = nearest(clamp(mark.y + top, clip.y, clip.y + clip.h), goal ?? mark.x)
        if (to) place(to, goal ?? mark.x)
      }
      tell()
      if (performance.now() - turnedAt < TURNED || inBox) soon()
    }

    return {
      width: (value) => void (value > 0 && (width = value)),
      scale,
      /** Starts, or goes on where the cursor was. */
      enter() {
        on = true
        shown = ""
        if (isThere() && at) look()
        else {
          open(pane) || open("main")
          tell()
          if (!at) setTimeout(soon, 400)
        }
      },
      leave() {
        on = false
        anchor = null
        leader = false
      },
      async press(key) {
        busy = true
        try {
          await press(key)
        } finally {
          busy = false
        }
        tell()
        soon()
      },
      fold: (how) => {
        if (!anchor && (isThere() || open(pane))) fold(how)
      },
      async folded(what) {
        busy = true
        try {
          if (isThere()) await folded(what)
        } finally {
          busy = false
        }
        tell()
        soon()
      },
      /** To the column beside this one. */
      move(toward) {
        if (toward === "right" && pane === "main" && open("side")) return true
        return toward === "left" && pane === "side" && open("main")
      },
      /** Puts the cursor on a text that was picked. */
      jump(node, unit) {
        const next = node.parentElement?.closest("#side-region") ? "side" : "main"
        open(next, { node, whole: node.data, unit, y: 0 })
      },
      stop() {
        on = false
        watcher.disconnect()
      },
    }
  }

  /** Where the mouse really is, once it has moved. */
  let mouse = null
  window.addEventListener("pointermove", (ev) => ev.isTrusted && (mouse = { x: ev.clientX, y: ev.clientY }), { capture: true, passive: true })

  let click = null
  window.addEventListener("pointerdown", (ev) => ev.isTrusted && (click = { x: ev.clientX, y: ev.clientY, at: performance.now(), fresh: true }), { capture: true, passive: true })

  function point(type, x, y) {
    const button = type === "pointermove" ? -1 : 0
    const buttons = type === "pointerdown" ? 1 : 0
    canvas()?.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, button, buttons }))
  }

  /** A click of the mouse at a place of the canvas. */
  function tap(x, y) {
    for (const type of ["pointermove", "pointerdown", "pointerup"]) point(type, x, y)
    if (mouse) point("pointermove", mouse.x, mouse.y)
  }

  const NAMED = { "⏎": "Enter", "⇥": "Tab", "⌫": "Backspace", "⎋": "Escape", "␣": " ", "←": "ArrowLeft", "→": "ArrowRight", "↑": "ArrowUp", "↓": "ArrowDown", space: " ", enter: "Enter", tab: "Tab", esc: "Escape", escape: "Escape", backspace: "Backspace" }
  const SIGNS = { "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", ";": "Semicolon", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", "`": "Backquote", "-": "Minus", "=": "Equal", " ": "Space" }
  /** Presses a shortcut, written as the app does: `⇧⌘F`, or `Ctrl+Shift+F`. */
  function shortcut(text) {
    const held = (glyph, name) => text.includes(glyph) || new RegExp(`\\b(${name})\\s*\\+`, "i").test(text)
    const last = text.replace(/[⌃⌥⇧⌘\s]/g, "").replace(/^(\w+\+)+(?=.)/, "")
    if (!last) return
    const key = NAMED[last] ?? NAMED[last.toLowerCase()] ?? last
    const shiftKey = held("⇧", "shift")
    const letter = key.length === 1
    const init = {
      bubbles: true,
      cancelable: true,
      key: letter ? (shiftKey ? key.toUpperCase() : key.toLowerCase()) : key,
      code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : (SIGNS[key] ?? key),
      shiftKey,
      ctrlKey: held("⌃", "ctrl|control"),
      altKey: held("⌥", "alt|option"),
      metaKey: held("⌘", "cmd|meta|super|win"),
    }
    const to = document.activeElement ?? document.body
    for (const type of ["keydown", "keyup"]) to.dispatchEvent(new KeyboardEvent(type, init))
  }

  /** What can be picked by letters, in reading order: where it is, and what picking it does. */
  function goals(pick, reader, emit) {
    const found = []
    const views = new Map()
    const viewOf = (part) => views.get(part) ?? views.set(part, uncovered(part)).get(part)
    /** The part of an element that shows. */
    const seen = (el) => {
      let area = meet(box(el), screen_())
      for (let around = partAround(el); area && around; around = partAround(around)) area = meet(area, viewOf(around))
      return area && area.w >= 4 && area.h >= 4 ? area : null
    }
    if (pick === "press") {
      for (const el of document.querySelectorAll(CLICKABLE)) {
        if (el.closest("[data-ocx]")) continue
        // The app's own text field is a hidden one that is the size of nothing
        const area = seen(el)
        if (area && !found.some((other) => Math.abs(other.area.x - area.x) < 3 && Math.abs(other.area.y - area.y) < 3)) {
          found.push({ area, run: () => tap(area.x + area.w / 2, area.y + area.h / 2) })
        }
      }
    } else if (pick !== "region") {
      const blocks = new Set()
      for (const pane of ["main", "side"]) {
        const part = partOf(pane)
        if (!part) continue
        const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const block = node.parentElement.closest("p, h1, h2, h3, h4, h5, h6, button, pre") ?? node.parentElement
          if (!node.data.trim() || blocks.has(block)) continue
          const area = seen(block)
          if (!area) continue
          blocks.add(block)
          const text = node
          const parts = block.matches("button") ? [...block.querySelectorAll("span, p")].map((one) => one.textContent.trim()).filter(Boolean).join(" ") : block.textContent
          found.push({
            area,
            run: () => (pick === "copy" ? emit({ ev: "copy", text: parts }) : reader.jump(text, Math.max(0, text.data.search(/\S/)))),
          })
        }
      }
    }
    return found.sort((a, b) => a.area.y - b.area.y || a.area.x - b.area.x)
  }

  // ── What the plugin talks to ─────────────────────────────────────────

  function serve(say) {
    const emit = (event) => say(`${JSON.stringify(event)}\n`)
    const reader = makeReader(emit)
    let mode = "off"
    let hints = null
    let queue = Promise.resolve()

    const showHints = () => {
      const k = reader.scale()
      emit({
        ev: "hints",
        typed: hints.typed,
        hints: hints.all.filter((one) => one.label.startsWith(hints.typed)).map(({ label, area }) => ({ label, x: area.x * k, y: area.y * k })),
      })
    }

    async function letter(key) {
      if (key === "Escape") hints = null
      else if (key === "Backspace") hints.typed = hints.typed.slice(0, -1)
      else if (key.length === 1) hints.typed += key.toLowerCase()
      const chosen = hints?.all.find((one) => one.label === hints.typed)
      if (chosen) {
        hints = null
        // The plugin takes the keyboard back first, so a clicked field keeps it
        emit({ ev: "idle" })
        await wait(30)
        chosen.run()
        await wait(30)
      } else if (hints) {
        // A slip of the finger: take back the letter instead of closing
        if (!hints.all.some((one) => one.label.startsWith(hints.typed))) hints.typed = hints.typed.slice(0, -1)
        return showHints()
      }
      if (mode === "normal") reader.enter()
    }

    const elsewhere = () => {
      const field = document.activeElement
      return field?.matches("input, textarea, [contenteditable]") ?? false
    }

    async function answer(request) {
      if (request.width) reader.width(request.width)
      switch (request.op) {
        case "insert":
          mode = "insert"
          hints = null
          reader.leave()
          return request.asked === false && tellFocus()
        case "blur":
          left = performance.now()
          return
        case "return":
          // Lists of the system, such as a clipboard's, take the keyboard only for a moment
          if (hidden || performance.now() - left > AWAY) tellFocus()
          hidden = false
          return
        case "normal":
          mode = "normal"
          return reader.enter()
        case "hints": {
          const all = goals(request.pick, reader, emit)
          if (!all.length) {
            emit({ ev: "note", message: "Nothing to pick here" })
            return reader.enter()
          }
          hints = { typed: "", all: [] }
          labels(all.length).forEach((label, i) => hints.all.push({ label, ...all[i] }))
          return showHints()
        }
        case "pane":
          // From the message box too; the plugin tells of nothing else then
          mode = "normal"
          if (!reader.move(request.toward)) emit({ ev: "edge", toward: request.toward })
          return reader.enter()
        case "fold":
          return mode === "normal" && !hints ? reader.fold(request.how) : undefined
        case "folded":
          return mode === "normal" ? reader.folded(request) : undefined
        case "press":
          // The plugin first has to let go of the keys
          await wait(60)
          return shortcut(request.keys)
        case "key":
          if (hints) return letter(request.key)
          if (mode === "normal") return reader.press(request.key)
      }
    }

    /** Another app had the keyboard for this long, in milliseconds. */
    const AWAY = 5000
    let left = 0
    let hidden = false
    const cover = () => document.hidden && (hidden = true)
    document.addEventListener("visibilitychange", cover)

    /** Whether a click in the message box gave it the keyboard. */
    function tellFocus() {
      const all = document.querySelector("#composer")
      const clicked = Boolean(click && all && performance.now() - click.at < 600 && meet(box(all), { x: click.x, y: click.y, w: 1, h: 1 }))
      emit({ ev: "focus", clicked })
    }

    const inPart = ({ x, y }) => ["main", "side"].some((pane) => {
      const part = partOf(pane)
      return part !== null && meet(box(part), { x, y, w: 1, h: 1 }) !== null
    })

    /** The message box keeps Escape to itself, and the app Ctrl+L, so the plugin hears of them from here. */
    const overhear = (ev) => {
      if (ev.key === "l" && ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && ev.isTrusted && (mode === "insert" || (mode === "normal" && !elsewhere()))) {
        ev.preventDefault()
        ev.stopImmediatePropagation()
        return emit({ ev: "cross", toward: "right" })
      }
      // After a click in the chat the app has the keyboard, and it gives plugins no plain Space
      const first = click?.fresh
      if (click) click.fresh = false
      if (first && ev.key === " " && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && ev.isTrusted && mode === "normal" && !elsewhere() && inPart(click)) {
        ev.preventDefault()
        ev.stopImmediatePropagation()
        return emit({ ev: "space" })
      }
      if (ev.key === "Escape" && ev.isTrusted && !ev.isComposing && (mode === "insert" || elsewhere())) emit({ ev: "escape" })
    }
    window.addEventListener("keydown", overhear, true)

    // A click or a scroll beside the message box leaves the keyboard in it, so the plugin hears of those too
    /** Null on the message box itself; else whether it was right above, where that lists commands and files. */
    const place = ({ clientX: x, clientY: y }) => {
      const all = mode === "insert" && document.querySelector("#composer")
      if (!all) return null
      const on = box(all)
      const at = { x, y, w: 1, h: 1 }
      return meet(on, at) ? null : { ev: "outside", above: meet({ ...on, y: on.y - LIST, h: LIST }, at) !== null }
    }
    /** How high such a list gets. */
    const LIST = 320
    /** What was clicked may take the keyboard first. */
    const TAKES = 60
    /** A trackpad goes on scrolling by itself. After such a pause it is a new scroll. */
    const PAUSE = 250
    let pressed = null
    let turned = -Infinity
    const down = (ev) => (pressed = ev.isTrusted && ev.button === 0 ? place(ev) : null)
    const up = () => {
      const from = pressed
      pressed = null
      if (from) setTimeout(() => mode === "insert" && emit(from), TAKES)
    }
    const turn = (ev) => {
      const before = turned
      turned = performance.now()
      const at = turned - before > PAUSE && !ev.ctrlKey && place(ev)
      if (at) emit(at)
    }
    const beside = { pointerdown: down, pointerup: up, pointercancel: up, wheel: turn }
    for (const [type, heard] of Object.entries(beside)) window.addEventListener(type, heard, { capture: true, passive: true })

    return {
      hear(line) {
        let request
        try {
          request = JSON.parse(line)
        } catch {
          return
        }
        // One after the other: a key may have to wait for the page
        queue = queue.then(() => answer(request)).catch((err) => console.warn("[ocx] keys:", err))
      },
      stop() {
        window.removeEventListener("keydown", overhear, true)
        for (const [type, heard] of Object.entries(beside)) window.removeEventListener(type, heard, true)
        document.removeEventListener("visibilitychange", cover)
        reader.stop()
      },
    }
  }

  // Plugins have no sockets here, but they can fetch. `send` takes lines, and `next` answers with those
  // that came since, waiting for one if there are none yet.
  const real = window.fetch
  /** Longer than this the plugin would think nobody answers. */
  const LONGEST = 25_000
  const reply = (text = "") => new Response(text, { headers: { "content-type": "text/plain" } })
  let helper = null
  let said = ""
  let waiting = null
  let hearing = Promise.resolve()

  function say(line) {
    said += line
    waiting?.()
  }

  function next() {
    // The plugin started again, and what the last one asked for is of no use
    waiting?.()
    helper ??= serve(say)
    return new Promise((done) => {
      const give = () => {
        clearTimeout(timer)
        waiting = null
        done(reply(said))
        said = ""
      }
      const timer = setTimeout(give, LONGEST)
      waiting = give
      if (said) give()
    })
  }

  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input?.url ?? String(input))
    if (!url.startsWith(ADDRESS)) return real.apply(this, arguments)
    const path = url.slice(ADDRESS.length)
    if (path === "next") return Promise.resolve(next())
    if (path === "start") {
      helper?.stop()
      said = ""
      helper = serve(say)
      return Promise.resolve(reply())
    }
    const body = new Request(input, init).text()
    hearing = hearing.then(async () => {
      for (const line of (await body).split("\n")) if (line) helper?.hear(line)
      return reply()
    })
    return hearing
  }
})()
