// The widget gallery the `ui-demo` command opens: one or more of most widget types.

import { type UIPayload } from "./parse"

export const DEMO_PAYLOAD: UIPayload = {
  title: "Inline UI widget gallery",
  blocks: [
    { type: "alert", data: { level: "success", title: "Inline UI active", message: "Widgets render with **native** OpenCode nodes: no DOM, no CSS." } },
    {
      type: "stat-group",
      data: {
        stats: [
          { label: "Widgets", value: "53", trend: "up", description: "All policy types" },
          { label: "Renderer", value: "Native", trend: "flat", description: "ui.* nodes" },
          { label: "Latency", value: "4", unit: "ms", trend: "-12%", description: "Memoized builds" },
          { label: "Errors", value: "0", trend: "down" },
        ],
      },
    },
    {
      type: "tabs",
      data: {
        tabs: [
          {
            label: "Status",
            blocks: [
              { type: "status", data: { label: "Home Assistant", level: "success", detail: "Connected · 35 controllers online" } },
              { type: "status", data: { label: "Frigate NVR", level: "warning", detail: "Camera 4 dropped frames" } },
              { type: "progress", data: { label: "Build pipeline", percent: 78, level: "info" } },
              { type: "badge", data: { badges: [{ label: "stable", variant: "success" }, { label: "beta", variant: "warning" }, { label: "deprecated", variant: "error" }, { label: "docs" }] } },
              { type: "callout", data: { variant: "tip", title: "Tip", body: "Callouts can nest **blocks** too." } },
              { type: "steps", data: { title: "Deploy", items: [{ label: "Build", status: "done" }, { label: "Test", status: "done", detail: "412 passed" }, { label: "Release", status: "active" }, { label: "Announce", status: "pending" }] } },
              { type: "timeline", data: { items: [{ label: "Incident opened", date: "09:12", status: "error" }, { label: "Mitigated", date: "09:40", status: "warning", description: "Rolled back to `v2.3.1`" }, { label: "Resolved", date: "10:05", status: "success" }] } },
            ],
          },
          {
            label: "Charts",
            blocks: [
              {
                type: "grid",
                data: {
                  columns: 2,
                  blocks: [
                    { type: "chart", data: { chart_type: "bar", title: "Alerts per day", labels: ["Mon", "Tue", "Wed", "Thu", "Fri"], datasets: [{ label: "Person", data: [12, 19, 8, 15, 11] }, { label: "Vehicle", data: [7, 11, 5, 9, 6] }] } },
                    { type: "chart", data: { chart_type: "line", title: "Latency", labels: ["1", "2", "3", "4", "5", "6"], datasets: [{ label: "p50", data: [120, 132, 101, 134, 90, 110] }, { label: "p95", data: [220, 282, 191, 234, 190, 250] }] } },
                    { type: "chart", data: { chart_type: "donut", title: "Disk", values: [{ label: "Media", value: 620 }, { label: "Backups", value: 240 }, { label: "Free", value: 140 }], unit: "GB" } },
                    { type: "chart", data: { chart_type: "area", title: "Traffic", stacked: true, labels: ["Jan", "Feb", "Mar", "Apr", "May"], datasets: [{ label: "In", data: [3, 5, 4, 7, 6] }, { label: "Out", data: [2, 3, 3, 4, 5] }] } },
                    { type: "gauge", data: { label: "CPU", value: 72, unit: "%", thresholds: [{ value: 0, level: "success" }, { value: 60, level: "warning" }, { value: 85, level: "error" }] } },
                    { type: "sparkline", data: { label: "Requests/s", data: [4, 6, 5, 9, 7, 11, 10, 14], trend: "+18%" } },
                  ],
                },
              },
              { type: "chart", data: { chart_type: "pie", title: "Languages", values: [{ label: "Rust", value: 61 }, { label: "Python", value: 22 }, { label: "TypeScript", value: 17 }] } },
              { type: "chart", data: { chart_type: "scatter", title: "Size vs time", x_label: "KB", y_label: "ms", datasets: [{ label: "Runs", points: [{ x: 10, y: 4 }, { x: 40, y: 9 }, { x: 80, y: 15 }, { x: 120, y: 26 }, { x: 160, y: 30 }] }] } },
              { type: "chart", data: { chart_type: "histogram", title: "Response times", values: [12, 15, 18, 22, 25, 25, 27, 30, 31, 35, 38, 42, 45, 51, 60], unit: "ms" } },
              { type: "heatmap", data: { title: "Motion by hour", x_labels: ["00", "04", "08", "12", "16", "20"], y_labels: ["Mon", "Tue", "Wed"], values: [[0, 1, 5, 7, 9, 3], [1, 0, 4, 8, 6, 2], [0, 2, 6, 9, 10, 4]] } },
              { type: "sankey", data: { title: "Energy flow", unit: "kWh", links: [{ source: "Solar", target: "House", value: 12 }, { source: "Solar", target: "Battery", value: 6 }, { source: "Grid", target: "House", value: 4 }] } },
              { type: "gantt", data: { title: "Roadmap", tasks: [{ label: "Design", start: "2026-01-01", end: "2026-01-20", status: "done" }, { label: "Build", start: "2026-01-15", end: "2026-02-25", status: "active" }, { label: "Launch", start: "2026-02-25", end: "2026-03-05" }] } },
            ],
          },
          {
            label: "Data",
            blocks: [
              { type: "table", data: { title: "Services", columns: ["Service", "Status", "Latency"], rows: [["Frigate NVR", "Online", "14ms"], ["Jarvis STT", "Online", "482ms"], ["OpenCode ACP", "Connected", "120ms"]] } },
              { type: "kv", data: { items: [{ key: "Host", value: "adityau-server" }, { key: "Uptime", value: "4d 6h" }, { key: "Kernel", value: "`6.8.0-45`" }] } },
              { type: "list", data: { items: [{ text: "Top level", items: [{ text: "Nested **item**" }] }, { text: "Another", description: "With a description" }] } },
              { type: "json", data: { title: "Config", data: { mode: "auto", retries: 3, targets: ["a", "b"] } } },
              { type: "log", data: { content: "2026-12-23T10:00:01Z INFO server started\n2026-12-23T10:00:02Z WARN slow query 812ms\n2026-12-23T10:00:03Z ERROR connection reset" } },
              { type: "comparison", data: { title: "Pick a database", options: [{ name: "SQLite" }, { name: "Postgres" }], criteria: [{ label: "Setup", values: ["None", "Server"] }, { label: "Concurrency", values: [2, 9], better: "higher" }], recommended: "Postgres", callback_id: "db_choice" } },
              { type: "kanban", data: { title: "Sprint", callback_id: "kanban_move", columns: [{ title: "Todo", cards: [{ title: "Write docs", tags: ["docs"] }] }, { title: "Doing", cards: [{ title: "Port GUI" }] }, { title: "Done", cards: [] }] } },
              { type: "countdown", data: { label: "Release", seconds: 5400 } },
            ],
          },
          {
            label: "Code",
            blocks: [
              { type: "code", data: { title: "main.rs", language: "rust", code: "fn main() {\n    println!(\"hello\");\n}" } },
              { type: "diff", data: { title: "Fix", content: "--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3\n const c = 4" } },
              { type: "terminal", data: { title: "cargo", content: "$ cargo test\n   Compiling app v0.1.0\n    Finished test in 2.1s\ntest result: ok. 42 passed" } },
              { type: "file-tree", data: { title: "Changes", items: [{ name: "gui", type: "dir", items: [{ name: "init.ts", status: "added" }, { name: "render.ts", status: "modified" }] }, { name: "dist/gui-experimental.cjs", status: "deleted" }] } },
              { type: "mermaid", data: { content: "graph LR\n  A[Model] --> B[```ui block]\n  B --> C[Native widgets]" } },
              { type: "command", data: { label: "Restart the add-on", command: "ha addons restart jarvis", callback_id: "run_cmd" } },
            ],
          },
          {
            label: "Interactive",
            blocks: [
              { type: "button", data: { label: "Run demo callback", callback_id: "demo_button", variant: "primary" } },
              { type: "toggle", data: { label: "Pause TV person alerts", checked: false, callback_id: "demo_toggle", description: "Sends a reply to the session" } },
              { type: "tag-group", data: { callback_id: "demo_tags", tags: [{ label: "kitchen", selected: true }, { label: "garage" }, { label: "porch", variant: "warning" }] } },
              { type: "form", data: { title: "New automation", callback_id: "demo_form", submit_label: "Create", fields: [{ name: "name", label: "Name", required: true, placeholder: "Porch light at dusk" }, { name: "room", type: "select", options: ["Porch", "Garage", "Kitchen"] }, { name: "brightness", type: "range", min: 0, max: 100, default: 60, unit: "%" }, { name: "notify", type: "checkbox", label: "Notify me" }] } },
              { type: "slider", data: { label: "Thermostat", min: 16, max: 28, step: 0.5, value: 21, unit: "°C", callback_id: "demo_slider" } },
              { type: "checklist", data: { title: "Before leaving", callback_id: "demo_checklist", items: ["Lock doors", { label: "Arm alarm", checked: true }, "Lights off"] } },
              { type: "rating", data: { label: "How was this answer?", callback_id: "demo_rating" } },
              { type: "rating", data: { label: "Was this helpful?", style: "thumbs", callback_id: "demo_thumbs" } },
              { type: "datetime", data: { label: "Vacation", mode: "range", callback_id: "demo_dates" } },
              { type: "wizard", data: { title: "Add a camera", callback_id: "demo_wizard", steps: [{ title: "Source", fields: [{ name: "url", label: "Stream URL", required: true }] }, { title: "Detection", fields: [{ name: "objects", type: "select", options: ["person", "car", "dog"] }] }] } },
            ],
          },
          {
            label: "Media & layout",
            blocks: [
              { type: "flex", data: { direction: "row", gap: "12px", blocks: [{ type: "metric", data: { label: "Power", value: "1.2", unit: "kW", trend: "up" } }, { type: "metric", data: { label: "Solar", value: "3.4", unit: "kW", trend: "+8%" } }] } },
              { type: "accordion", data: { title: "More details", content: "Accordions keep their open state while you read." } },
              { type: "card", data: { title: "Card", icon: "cube", body: "Cards hold text and **nested blocks**.", blocks: [{ type: "divider", data: { label: "or" } }, { type: "separator", data: { style: "dashed", label: "section" } }] } },
              { type: "blockquote", data: { content: "Simplicity is prerequisite for reliability.", attribution: "Edsger Dijkstra" } },
              { type: "link", data: { url: "https://opencode.ai/docs/build/plugins/gui/", label: "GUI plugin docs", description: "Native plugin API" } },
              { type: "avatar", data: { avatars: [{ name: "Ada Lovelace" }, { name: "Alan Turing" }, { name: "Grace Hopper" }], size: "md" } },
              { type: "image", data: { url: "https://opencode.ai/favicon.svg", alt: "OpenCode", width: 64, height: 64, caption: "Remote image" } },
              { type: "pdf", data: { url: "https://example.com/manual.pdf", title: "Manual" } },
              { type: "audio", data: { url: "https://example.com/chime.mp3", title: "Doorbell chime" } },
              { type: "markdown", data: { content: "Plain **markdown** with `code` and a [link](https://opencode.ai)." } },
            ],
          },
          {
            label: "Live data",
            blocks: [
              { type: "callout", data: { variant: "info", title: "Live widgets", body: "Any widget can load its data through the local web proxy with `data.source` and map it with `data.bind`. Connections live in `~/.config/opencode/ui-sources.json`." } },
              { type: "metric", data: { label: "Bengaluru now", value: "—", unit: "°C", source: { connection: "open_meteo", operation: "bengaluru", refresh: 300 }, bind: { value: "$.current.temperature_2m", description: { $text: "Humidity {$.current.relative_humidity_2m}% · wind {$.current.wind_speed_10m} km/h" } } } },
              { type: "chart", data: { chart_type: "bar", title: "Bengaluru: daily max/min °C", source: { connection: "open_meteo", operation: "bengaluru", refresh: 600 }, bind: { labels: "$.daily.time", datasets: [{ label: "Max", data: "$.daily.temperature_2m_max" }, { label: "Min", data: "$.daily.temperature_2m_min" }] } } },
              { type: "table", data: { title: "Top Rust repos on GitHub", columns: ["Repo", "Stars", "Forks"], source: { connection: "github", operation: "rust_repos" }, bind: { rows: { $each: "$.items", $limit: 8, $map: ["$.full_name", { $fmt: "$.stargazers_count", as: "number" }, { $fmt: "$.forks_count", as: "number" }] } } } },
              { type: "log", data: { title: "Recent earthquakes (USGS)", source: { connection: "usgs", operation: "recent", refresh: 120 }, bind: { lines: { $each: "$.features", $limit: 8, $map: { level: { $if: ["$.properties.mag", "gte", 4.5], then: "warn", else: "info" }, time: { $fmt: "$.properties.time", as: "time" }, message: "$.properties.title" } } } } },
            ],
          },
        ],
      },
    },
  ],
}
