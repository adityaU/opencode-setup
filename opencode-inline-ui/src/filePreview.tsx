import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js"
import { buildPreviewEndpointUrl, formatBytes } from "./filePreviewFormats.js"
import { MeshViewer, type MeshPreviewMeta } from "./meshViewer.js"
import { getCapturedAuthHeader } from "./toolStore.js"

interface ImagePreviewMeta {
  readonly format: string
  readonly width: number
  readonly height: number
  readonly file_size: number
  readonly engine: string
}

interface DocPreviewMeta {
  readonly format: string
  readonly file_size: number
  readonly engine: string
}

type LoadedPreview =
  | { readonly kind: "mesh"; readonly vertexData: ArrayBuffer; readonly meta: MeshPreviewMeta }
  | { readonly kind: "image"; readonly blobUrl: string; readonly meta: ImagePreviewMeta }
  | { readonly kind: "pdf"; readonly blobUrl: string; readonly meta: DocPreviewMeta }
  | { readonly kind: "html"; readonly html: string; readonly meta: DocPreviewMeta }

function InteractiveImageStage(props: {
  readonly src: string
  readonly alt: string
  readonly meta: ImagePreviewMeta
  readonly compact?: boolean
}): JSX.Element {
  const [zoom, setZoom] = createSignal<number>(1)
  const [fit, setFit] = createSignal(true)
  const [rotation, setRotation] = createSignal(0)
  const [checker, setChecker] = createSignal(false)
  const [pan, setPan] = createSignal<{ x: number; y: number }>({ x: 0, y: 0 })

  let dragging = false
  let lastX = 0
  let lastY = 0

  const reset = () => {
    setFit(true)
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setRotation(0)
  }

  const stepZoom = (factor: number) => {
    setFit(false)
    setZoom((z) => Math.max(0.15, Math.min(12, Number((z * factor).toFixed(3)))))
  }

  const onWheel = (ev: WheelEvent) => {
    if (!ev.ctrlKey && !ev.metaKey && fit()) return
    ev.preventDefault()
    stepZoom(Math.exp(-ev.deltaY * 0.002))
  }

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0 || fit()) return
    dragging = true
    lastX = ev.clientX
    lastY = ev.clientY
    ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
  }

  const onPointerMove = (ev: PointerEvent) => {
    if (!dragging) return
    const dx = ev.clientX - lastX
    const dy = ev.clientY - lastY
    lastX = ev.clientX
    lastY = ev.clientY
    setPan((p) => ({ x: p.x + dx, y: p.y + dy }))
  }

  const onPointerUp = (ev: PointerEvent) => {
    if (!dragging) return
    dragging = false
    const el = ev.currentTarget as HTMLElement
    if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId)
  }

  const imgStyle = (): JSX.CSSProperties => {
    const rot = rotation()
    if (fit()) {
      return {
        transform: rot ? `rotate(${rot}deg)` : undefined,
      }
    }
    const p = pan()
    return {
      transform: `translate(${p.x}px, ${p.y}px) scale(${zoom()}) rotate(${rot}deg)`,
    }
  }

  return (
    <div class={props.compact ? "ocfp-img-wrap ocfp-img-compact" : "ocfp-img-wrap"}>
      <div
        class="ocfp-img-stage"
        data-checker={checker() ? "true" : undefined}
        data-fit={fit() ? "true" : "false"}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDblClick={() => {
          if (fit()) {
            setFit(false)
            setZoom(1.5)
          } else {
            reset()
          }
        }}
      >
        <img class="ocfp-img" src={props.src} alt={props.alt} style={imgStyle()} draggable={false} />
        <div class="ocfp-3d-controls" role="toolbar" aria-label="Image preview controls">
          <div class="ocfp-seg">
            <button
              type="button"
              class="ocfp-btn"
              data-active={fit() ? "true" : undefined}
              onClick={reset}
            >
              Fit
            </button>
            <button
              type="button"
              class="ocfp-btn"
              data-active={!fit() && Math.abs(zoom() - 1) < 0.02 ? "true" : undefined}
              onClick={() => {
                setFit(false)
                setZoom(1)
                setPan({ x: 0, y: 0 })
              }}
            >
              100%
            </button>
            <button type="button" class="ocfp-btn" onClick={() => stepZoom(0.8)} title="Zoom out">
              −
            </button>
            <button type="button" class="ocfp-btn" onClick={() => stepZoom(1.25)} title="Zoom in">
              +
            </button>
          </div>
          <button
            type="button"
            class="ocfp-btn"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            title="Rotate 90°"
          >
            ↻
          </button>
          <button
            type="button"
            class="ocfp-btn"
            data-active={checker() ? "true" : undefined}
            onClick={() => setChecker((c) => !c)}
            title="Toggle alpha checkerboard"
          >
            Alpha
          </button>
        </div>
      </div>
      <div class="ocfp-hud">
        <span class="ocfp-badge">{props.meta.format}</span>
        <Show when={props.meta.width > 0 && props.meta.height > 0}>
          <span class="ocfp-hud-item">{`${props.meta.width} × ${props.meta.height} px`}</span>
          <span class="ocfp-hud-sep">·</span>
        </Show>
        <span class="ocfp-hud-item">{formatBytes(props.meta.file_size)}</span>
        <Show when={props.meta.engine}>
          <span class="ocfp-hud-sep">·</span>
          <span class="ocfp-hud-item ocfp-hud-muted">{props.meta.engine}</span>
        </Show>
      </div>
    </div>
  )
}

export function UniversalFilePreview(props: {
  readonly path: string
  readonly directory?: string
  readonly compact?: boolean
}): JSX.Element {
  const [state, setState] = createSignal<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly data: LoadedPreview }
    | { readonly status: "error"; readonly message: string }
  >({ status: "loading" })
  const [retrySeq, setRetrySeq] = createSignal(0)

  createEffect(() => {
    const filePath = props.path
    const dir = props.directory
    const _seq = retrySeq()
    if (!filePath) return

    let cancelled = false
    let ownedBlobUrl: string | undefined
    const controller = new AbortController()
    setState({ status: "loading" })

    const url = buildPreviewEndpointUrl(filePath, dir)
    const headers: Record<string, string> = {}
    const auth = getCapturedAuthHeader()
    if (auth) headers.Authorization = auth

    void fetch(url, { signal: controller.signal, credentials: "same-origin", headers })
      .then(async (res) => {
        if (!res.ok) {
          const msg = (await res.text().catch(() => "")).trim()
          throw new Error(msg || `HTTP ${res.status}`)
        }
        const kind = (res.headers.get("X-Ocui-Preview-Kind") ?? "").toLowerCase()
        const rawMeta = res.headers.get("X-Ocui-Preview-Meta") ?? "{}"
        let parsedMeta: Record<string, unknown> = {}
        try {
          parsedMeta = JSON.parse(rawMeta) as Record<string, unknown>
        } catch {
          parsedMeta = {}
        }

        if (kind === "mesh") {
          const buf = await res.arrayBuffer()
          if (cancelled) return
          setState({
            status: "ready",
            data: {
              kind: "mesh",
              vertexData: buf,
              meta: parsedMeta as unknown as MeshPreviewMeta,
            },
          })
          return
        }

        if (kind === "html") {
          const html = await res.text()
          if (cancelled) return
          setState({
            status: "ready",
            data: {
              kind: "html",
              html,
              meta: parsedMeta as unknown as DocPreviewMeta,
            },
          })
          return
        }

        const blob = await res.blob()
        if (cancelled) return
        const typedBlob =
          kind === "pdf"
            ? new Blob([blob], { type: "application/pdf" })
            : new Blob([blob], { type: "image/png" })
        const blobUrl = URL.createObjectURL(typedBlob)
        ownedBlobUrl = blobUrl

        if (kind === "pdf") {
          setState({
            status: "ready",
            data: {
              kind: "pdf",
              blobUrl,
              meta: parsedMeta as unknown as DocPreviewMeta,
            },
          })
        } else {
          setState({
            status: "ready",
            data: {
              kind: "image",
              blobUrl,
              meta: parsedMeta as unknown as ImagePreviewMeta,
            },
          })
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        const msg = err instanceof Error ? err.message : "Unable to generate preview"
        setState({ status: "error", message: msg })
      })

    onCleanup(() => {
      cancelled = true
      controller.abort()
      if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl)
    })
  })

  return (
    <div class={props.compact ? "ocfp-stage ocfp-stage-compact" : "ocfp-stage"}>
      <Show when={state().status === "loading"}>
        <div class="ocfp-center">
          <span class="ocfp-spinner" aria-hidden="true" />
          <span class="ocfp-status-text">Rendering preview…</span>
        </div>
      </Show>

      <Show when={state().status === "error"}>
        <div class="ocfp-center">
          <div class="ocfp-err-title">Preview unavailable</div>
          <div class="ocfp-err-detail">
            {(() => {
              const s = state()
              return s.status === "error" ? s.message : ""
            })()}
          </div>
          <button
            type="button"
            class="ocfp-btn"
            onClick={() => setRetrySeq((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      </Show>

      <Show when={state().status === "ready"}>
        {(() => {
          const s = state()
          if (s.status !== "ready") return <></>
          const d = s.data
          if (d.kind === "mesh") {
            return <MeshViewer vertexData={d.vertexData} meta={d.meta} compact={props.compact} />
          }
          if (d.kind === "image") {
            return (
              <InteractiveImageStage
                src={d.blobUrl}
                alt={props.path}
                meta={d.meta}
                compact={props.compact}
              />
            )
          }
          if (d.kind === "pdf") {
            return (
              <div class="ocfp-doc-wrap">
                <iframe class="ocfp-pdf-frame" src={d.blobUrl} title={props.path} />
                <div class="ocfp-hud">
                  <span class="ocfp-badge">{d.meta.format || "PDF"}</span>
                  <span class="ocfp-hud-item">{formatBytes(d.meta.file_size)}</span>
                  <span class="ocfp-hud-sep">·</span>
                  <a class="ocfp-hud-link" href={d.blobUrl} target="_blank" rel="noopener noreferrer">
                    Open in new tab
                  </a>
                </div>
              </div>
            )
          }
          return (
            <div class="ocfp-doc-wrap">
              <iframe class="ocfp-html-frame" sandbox="" srcdoc={d.html} title={props.path} />
              <div class="ocfp-hud">
                <span class="ocfp-badge">{d.meta.format || "DOC"}</span>
                <span class="ocfp-hud-item">{formatBytes(d.meta.file_size)}</span>
                <span class="ocfp-hud-sep">·</span>
                <span class="ocfp-hud-item ocfp-hud-muted">{d.meta.engine}</span>
              </div>
            </div>
          )
        })()}
      </Show>
    </div>
  )
}
