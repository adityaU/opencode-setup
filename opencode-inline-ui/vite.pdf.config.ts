import { cpSync, copyFileSync } from "node:fs"
import { defineConfig } from "vite"

// The PDF page for the file panel. Runs after the widget build, which empties dist/web.
const PDFJS = "node_modules/pdfjs-dist"
const OUT = "dist/web/pdf"

export default defineConfig({
  plugins: [{
    name: "pdfjs-files",
    closeBundle() {
      copyFileSync(`${PDFJS}/build/pdf.worker.min.mjs`, `${OUT}/worker.js`)
      for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) cpSync(`${PDFJS}/${dir}`, `${OUT}/${dir}`, { recursive: true })
    },
  }],
  build: {
    outDir: OUT,
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: { entry: "src/pdf/view.ts", formats: ["es"], fileName: () => "view.js", cssFileName: "view" },
  },
})
