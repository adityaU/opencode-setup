import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

// The page the terminal's preview block opens for a file. Runs after the widget build, which empties dist/web.
export default defineConfig({
  plugins: [solid()],
  build: {
    outDir: "dist/web/file",
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: { entry: "src/file/view.tsx", formats: ["es"], fileName: () => "view.js", cssFileName: "view" },
  },
})
