import { Plugin } from "@opencode/plugin"
import { sanitizeToolCardsInMessages, wrapLanguageModel } from "./stream.js"

const PLUGIN_ID = "opencode-tool-ui"
const ACP_PROVIDER_ID = "antigravity-acp"

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // OpenCode's AISDK.language caches LanguageModelV3 instances by model settings
    // and never evicts on plugin reload. Stamping an inert per-load marker on
    // antigravity-acp models forces a cache miss so turns resolve through our
    // aisdk.hook("language") wrapper.
    const generation = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    await ctx.provider.transform((editor) => {
      const record = editor.get(ACP_PROVIDER_ID)
      if (!record) return
      for (const [modelID] of record.models) {
        editor.models.update(ACP_PROVIDER_ID, modelID, (model) => {
          model.settings = {
            ...(model.settings ?? {}),
            opencodeToolUiGen: generation,
          }
        })
      }
    })

    await ctx.aisdk.hook("language", (input) => {
      let base = input.language
      if (!base && input.sdk && typeof input.sdk.languageModel === "function") {
        try {
          const modelId = String(input.model.modelID ?? input.model.id)
          base = input.sdk.languageModel(modelId)
        } catch {
          return
        }
      }
      if (!base || typeof base.doStream !== "function") return
      input.language = wrapLanguageModel(base, String(input.model.providerID ?? ""))
    })

    // Strip raw ```tool-cards NDJSON fences across ALL session request kinds:
    // - Non-ACP models & compaction: replace with concise 1-line tool summary (zero NDJSON bloat)
    // - ACP handoff & title: drop raw NDJSON cleanly while preserving antigravity-acp providerMetadata
    const sanitizeHook = (input: { readonly model: { readonly providerID: string }; messages: any[] }) => {
      const isAcp = input.model.providerID === ACP_PROVIDER_ID
      sanitizeToolCardsInMessages(input.messages, { dropSummary: isAcp })
    }
    await ctx.session.hook("context", sanitizeHook)
    await ctx.session.hook("compaction", sanitizeHook)
    await ctx.session.hook("generate", sanitizeHook)
    await ctx.session.hook("title", (input) => {
      sanitizeToolCardsInMessages(input.messages as any[], { dropSummary: true })
    })
  },
})
