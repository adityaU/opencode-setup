import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

export default defineConfig({
  plugins: [solid()],
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: "src/web.tsx",
      formats: ["es"],
      fileName: () => "widget.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith(".css")) return "widget.css"
          return "[name][extname]"
        },
      },
    },
  },
})
