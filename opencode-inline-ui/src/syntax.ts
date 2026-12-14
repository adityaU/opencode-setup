export type FilePreviewKind =
  | "markdown"
  | "json"
  | "csv"
  | "svg"
  | "html"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "css"
  | "code"
  | "log"
  | "text"

export interface FileTypeInfo {
  readonly ext: string
  readonly badge: string
  readonly accent: string
  readonly language: string
  readonly previewKind: FilePreviewKind
}

const EXT_MAP: Readonly<Record<string, Omit<FileTypeInfo, "ext">>> = {
  ts: { badge: "TS", accent: "#3b82f6", language: "ts", previewKind: "code" },
  tsx: { badge: "TSX", accent: "#60a5fa", language: "tsx", previewKind: "code" },
  js: { badge: "JS", accent: "#facc15", language: "js", previewKind: "code" },
  jsx: { badge: "JSX", accent: "#fde047", language: "jsx", previewKind: "code" },
  mjs: { badge: "MJS", accent: "#facc15", language: "js", previewKind: "code" },
  cjs: { badge: "CJS", accent: "#facc15", language: "js", previewKind: "code" },
  rs: { badge: "RS", accent: "#fb923c", language: "rust", previewKind: "code" },
  py: { badge: "PY", accent: "#38bdf8", language: "python", previewKind: "code" },
  go: { badge: "GO", accent: "#22d3ee", language: "go", previewKind: "code" },
  sh: { badge: "SH", accent: "#4ade80", language: "shell", previewKind: "code" },
  bash: { badge: "BASH", accent: "#4ade80", language: "shell", previewKind: "code" },
  zsh: { badge: "ZSH", accent: "#4ade80", language: "shell", previewKind: "code" },
  md: { badge: "MD", accent: "#a78bfa", language: "markdown", previewKind: "markdown" },
  mdx: { badge: "MDX", accent: "#a78bfa", language: "markdown", previewKind: "markdown" },
  markdown: { badge: "MD", accent: "#a78bfa", language: "markdown", previewKind: "markdown" },
  json: { badge: "JSON", accent: "#fbbf24", language: "json", previewKind: "json" },
  jsonc: { badge: "JSONC", accent: "#fbbf24", language: "json", previewKind: "json" },
  yaml: { badge: "YAML", accent: "#f472b6", language: "yaml", previewKind: "code" },
  yml: { badge: "YML", accent: "#f472b6", language: "yaml", previewKind: "code" },
  toml: { badge: "TOML", accent: "#fb923c", language: "toml", previewKind: "code" },
  css: { badge: "CSS", accent: "#38bdf8", language: "css", previewKind: "css" },
  scss: { badge: "SCSS", accent: "#f472b6", language: "css", previewKind: "css" },
  less: { badge: "LESS", accent: "#60a5fa", language: "css", previewKind: "css" },
  html: { badge: "HTML", accent: "#f97316", language: "html", previewKind: "html" },
  htm: { badge: "HTML", accent: "#f97316", language: "html", previewKind: "html" },
  svg: { badge: "SVG", accent: "#34d399", language: "xml", previewKind: "svg" },
  xml: { badge: "XML", accent: "#94a3b8", language: "xml", previewKind: "code" },
  csv: { badge: "CSV", accent: "#34d399", language: "csv", previewKind: "csv" },
  tsv: { badge: "TSV", accent: "#34d399", language: "csv", previewKind: "csv" },
  sql: { badge: "SQL", accent: "#c084fc", language: "sql", previewKind: "code" },
  c: { badge: "C", accent: "#93c5fd", language: "c", previewKind: "code" },
  h: { badge: "H", accent: "#93c5fd", language: "c", previewKind: "code" },
  cpp: { badge: "C++", accent: "#60a5fa", language: "cpp", previewKind: "code" },
  hpp: { badge: "HPP", accent: "#60a5fa", language: "cpp", previewKind: "code" },
  java: { badge: "JAVA", accent: "#f87171", language: "java", previewKind: "code" },
  swift: { badge: "SWIFT", accent: "#fb923c", language: "swift", previewKind: "code" },
  kt: { badge: "KT", accent: "#a78bfa", language: "kotlin", previewKind: "code" },
  rb: { badge: "RB", accent: "#f87171", language: "ruby", previewKind: "code" },
  png: { badge: "PNG", accent: "#34d399", language: "image", previewKind: "image" },
  jpg: { badge: "JPG", accent: "#34d399", language: "image", previewKind: "image" },
  jpeg: { badge: "JPEG", accent: "#34d399", language: "image", previewKind: "image" },
  gif: { badge: "GIF", accent: "#34d399", language: "image", previewKind: "image" },
  webp: { badge: "WEBP", accent: "#34d399", language: "image", previewKind: "image" },
  bmp: { badge: "BMP", accent: "#34d399", language: "image", previewKind: "image" },
  ico: { badge: "ICO", accent: "#34d399", language: "image", previewKind: "image" },
  mp4: { badge: "MP4", accent: "#38bdf8", language: "video", previewKind: "video" },
  webm: { badge: "WEBM", accent: "#38bdf8", language: "video", previewKind: "video" },
  mov: { badge: "MOV", accent: "#38bdf8", language: "video", previewKind: "video" },
  mp3: { badge: "MP3", accent: "#a78bfa", language: "audio", previewKind: "audio" },
  wav: { badge: "WAV", accent: "#a78bfa", language: "audio", previewKind: "audio" },
  ogg: { badge: "OGG", accent: "#a78bfa", language: "audio", previewKind: "audio" },
  m4a: { badge: "M4A", accent: "#a78bfa", language: "audio", previewKind: "audio" },
  pdf: { badge: "PDF", accent: "#f87171", language: "pdf", previewKind: "pdf" },
  log: { badge: "LOG", accent: "#94a3b8", language: "log", previewKind: "log" },
  txt: { badge: "TXT", accent: "#94a3b8", language: "text", previewKind: "text" },
  env: { badge: "ENV", accent: "#fbbf24", language: "shell", previewKind: "code" },
}

export function classifyFilePath(filePath: string): FileTypeInfo {
  const clean = filePath.trim()
  const base = clean.split("/").pop() ?? clean
  const lowerBase = base.toLowerCase()
  if (lowerBase === "dockerfile" || lowerBase.startsWith("dockerfile.")) {
    return { ext: "dockerfile", badge: "DOCKER", accent: "#38bdf8", language: "shell", previewKind: "code" }
  }
  if (lowerBase === "makefile") {
    return { ext: "makefile", badge: "MAKE", accent: "#fb923c", language: "shell", previewKind: "code" }
  }
  if (lowerBase === "cargo.lock") {
    return { ext: "toml", badge: "LOCK", accent: "#fb923c", language: "toml", previewKind: "code" }
  }
  const dot = lowerBase.lastIndexOf(".")
  const ext = dot > 0 ? lowerBase.slice(dot + 1) : ""
  const hit = EXT_MAP[ext]
  if (hit) return { ext, ...hit }
  return {
    ext,
    badge: ext ? ext.slice(0, 5).toUpperCase() : "FILE",
    accent: "#94a3b8",
    language: ext || "text",
    previewKind: "text",
  }
}

export type SyntaxTokenKind = "plain" | "kw" | "str" | "num" | "cmt" | "type" | "key" | "fn" | "op" | "color"

export interface SyntaxToken {
  readonly text: string
  readonly kind: SyntaxTokenKind
  readonly swatch?: string
}

const KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    "import", "export", "from", "default", "const", "let", "var", "function", "return", "if", "else",
    "for", "while", "do", "switch", "case", "break", "continue", "try", "catch", "finally", "throw",
    "new", "async", "await", "class", "extends", "implements", "interface", "type", "readonly", "enum",
    "public", "private", "protected", "static", "true", "false", "null", "undefined", "void", "typeof",
    "instanceof", "in", "of", "as", "satisfies", "keyof",
  ]),
  rust: new Set([
    "pub", "fn", "let", "mut", "const", "static", "struct", "enum", "trait", "impl", "for", "in",
    "while", "loop", "if", "else", "match", "return", "break", "continue", "use", "mod", "crate",
    "super", "self", "Self", "async", "await", "move", "ref", "where", "type", "unsafe", "extern",
    "true", "false", "Some", "None", "Ok", "Err", "Result", "Option", "Arc", "Box", "Vec", "String",
  ]),
  python: new Set([
    "def", "class", "import", "from", "as", "return", "yield", "if", "elif", "else", "for", "while",
    "break", "continue", "try", "except", "finally", "raise", "with", "async", "await", "lambda",
    "pass", "and", "or", "not", "in", "is", "True", "False", "None", "self",
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac", "function",
    "local", "export", "return", "exit", "set", "unset", "source", "echo", "printf", "cd", "true", "false",
  ]),
  go: new Set([
    "package", "import", "func", "var", "const", "type", "struct", "interface", "map", "chan", "go",
    "defer", "select", "case", "default", "if", "else", "for", "range", "return", "break", "continue",
    "switch", "true", "false", "nil", "err",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER",
    "LIMIT", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "ALTER", "DROP",
    "INDEX", "AS", "AND", "OR", "NOT", "NULL", "IN", "IS", "DISTINCT", "HAVING", "UNION",
    "select", "from", "where", "join", "on", "group", "by", "order", "limit", "insert", "into", "values",
    "update", "set", "delete", "create", "table", "as", "and", "or", "not", "null",
  ]),
}

function resolveLangGroup(language: string): string {
  const l = language.toLowerCase()
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "java", "cpp", "c", "swift", "kotlin"].includes(l)) return "js"
  if (l === "rust" || l === "rs") return "rust"
  if (l === "python" || l === "py") return "python"
  if (["shell", "bash", "sh", "zsh"].includes(l)) return "shell"
  if (l === "go") return "go"
  if (l === "sql") return "sql"
  if (l === "json" || l === "jsonc") return "json"
  if (l === "css" || l === "scss" || l === "less") return "css"
  if (l === "yaml" || l === "yml" || l === "toml") return "config"
  if (l === "html" || l === "xml" || l === "svg") return "xml"
  return "plain"
}

export function tokenizeCodeLine(line: string, language: string): SyntaxToken[] {
  const grp = resolveLangGroup(language)
  if (grp === "plain" || !line) return [{ text: line, kind: "plain" }]

  if (grp === "json") {
    const tokens: SyntaxToken[] = []
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), kind: "plain" })
      if (m[1]) {
        tokens.push({ text: m[1], kind: m[2] ? "key" : "str" })
        if (m[2]) tokens.push({ text: m[2], kind: "plain" })
      } else if (m[3]) {
        tokens.push({ text: m[3], kind: "kw" })
      } else {
        tokens.push({ text: m[0], kind: "num" })
      }
      last = re.lastIndex
    }
    if (last < line.length) tokens.push({ text: line.slice(last), kind: "plain" })
    return tokens
  }

  if (grp === "css") {
    const tokens: SyntaxToken[] = []
    const re = /(\/\*.*?\*\/|\/\/.*$)|(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(--[a-zA-Z0-9_-]+)|([a-zA-Z-]+(?=\s*:))|(\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?\b)/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), kind: "plain" })
      if (m[1]) tokens.push({ text: m[1], kind: "cmt" })
      else if (m[2]) tokens.push({ text: m[2], kind: "color", swatch: m[2] })
      else if (m[3]) tokens.push({ text: m[3], kind: "str" })
      else if (m[4]) tokens.push({ text: m[4], kind: "type" })
      else if (m[5]) tokens.push({ text: m[5], kind: "key" })
      else if (m[6]) tokens.push({ text: m[6], kind: "num" })
      last = re.lastIndex
    }
    if (last < line.length) tokens.push({ text: line.slice(last), kind: "plain" })
    return tokens
  }

  if (grp === "config") {
    const tokens: SyntaxToken[] = []
    const re = /(#.*$)|(\[[^\]]+\])|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|^(\s*[a-zA-Z0-9_.-]+)(\s*[:=])|\b(true|false|null)\b|\b(\d+(?:\.\d+)?)\b/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), kind: "plain" })
      if (m[1]) tokens.push({ text: m[1], kind: "cmt" })
      else if (m[2]) tokens.push({ text: m[2], kind: "type" })
      else if (m[3]) tokens.push({ text: m[3], kind: "str" })
      else if (m[4]) {
        tokens.push({ text: m[4], kind: "key" })
        if (m[5]) tokens.push({ text: m[5], kind: "plain" })
      } else if (m[6]) tokens.push({ text: m[6], kind: "kw" })
      else if (m[7]) tokens.push({ text: m[7], kind: "num" })
      last = re.lastIndex
    }
    if (last < line.length) tokens.push({ text: line.slice(last), kind: "plain" })
    return tokens
  }

  if (grp === "xml") {
    const tokens: SyntaxToken[] = []
    const re = /(<!--[\s\S]*?-->)|(<\/?[a-zA-Z][a-zA-Z0-9:_-]*|\/?>)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b[a-zA-Z_:][a-zA-Z0-9_.:-]*(?==))/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), kind: "plain" })
      if (m[1]) tokens.push({ text: m[1], kind: "cmt" })
      else if (m[2]) tokens.push({ text: m[2], kind: "kw" })
      else if (m[3]) tokens.push({ text: m[3], kind: "str" })
      else if (m[4]) tokens.push({ text: m[4], kind: "key" })
      last = re.lastIndex
    }
    if (last < line.length) tokens.push({ text: line.slice(last), kind: "plain" })
    return tokens
  }

  const kwSet = KEYWORDS[grp] ?? KEYWORDS.js
  const hasHashComment = grp === "python" || grp === "shell"
  const re = hasHashComment
    ? /(#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g
    : /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g

  const tokens: SyntaxToken[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) tokens.push({ text: line.slice(last, m.index), kind: "plain" })
    if (m[1]) {
      tokens.push({ text: m[1], kind: "cmt" })
    } else if (m[2]) {
      tokens.push({ text: m[2], kind: "str" })
    } else if (m[3]) {
      tokens.push({ text: m[3], kind: "num" })
    } else if (m[4]) {
      const word = m[4]
      if (kwSet.has(word)) {
        tokens.push({ text: word, kind: "kw" })
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        tokens.push({ text: word, kind: "type" })
      } else if (line[re.lastIndex] === "(") {
        tokens.push({ text: word, kind: "fn" })
      } else {
        tokens.push({ text: word, kind: "plain" })
      }
    }
    last = re.lastIndex
  }
  if (last < line.length) tokens.push({ text: line.slice(last), kind: "plain" })
  return tokens
}

/** Parse CSV or TSV rows safely (handles quoted fields & escaped double-quotes). */
export function parseDelimited(text: string, delimiter: "," | "\t"): { headers: string[]; rows: string[][] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0)
  if (!lines.length) return { headers: [], rows: [] }

  const parseRow = (line: string): string[] => {
    const out: string[] = []
    let cur = ""
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"'
          i++
        } else if (ch === '"') {
          inQuotes = false
        } else {
          cur += ch
        }
      } else if (ch === '"') {
        inQuotes = true
      } else if (ch === delimiter) {
        out.push(cur.trim())
        cur = ""
      } else {
        cur += ch
      }
    }
    out.push(cur.trim())
    return out
  }

  const headers = parseRow(lines[0])
  const rows = lines.slice(1, 201).map(parseRow)
  return { headers, rows }
}
