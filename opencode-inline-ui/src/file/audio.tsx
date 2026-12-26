// A sound file in the terminal's preview block: its waveform, to click or drag through, and a player.

import { createResource, createSignal, For, Show, type JSX } from "solid-js"
import { extractFileExtension, formatBytes } from "../filePreviewFormats.js"

const AUDIO_EXTS = new Set([
  "mp3", "mp2", "wav", "wave", "aif", "aiff", "aifc", "caf", "m4a", "m4b", "m4r", "aac",
  "adts", "flac", "ogg", "oga", "opus", "amr", "au", "snd", "ac3",
])
const BINS = 240

interface AudioInfo {
  readonly format: string
  readonly duration: number
  readonly sample_rate: number
  readonly channels: number
  readonly file_size: number
  readonly title: string | null
  readonly artist: string | null
  /** The lowest and highest sample of each slice, from -1 to 1. */
  readonly peaks: readonly (readonly [number, number])[]
}

export function isAudioFile(path: string): boolean {
  return AUDIO_EXTS.has(extractFileExtension(path))
}

export function AudioPreview(props: { readonly path: string }): JSX.Element {
  const query = () => `path=${encodeURIComponent(props.path)}`
  const [wav, setWav] = createSignal(false)
  const [at, setAt] = createSignal(0)
  const [failed, setFailed] = createSignal(false)
  const [info] = createResource(query, async (q): Promise<AudioInfo | null> => {
    const res = await fetch(`/_inline-ui/audio/info?${q}&bins=${BINS}`)
    return res.ok ? ((await res.json()) as AudioInfo) : null
  })
  let player: HTMLAudioElement | undefined

  const loudest = () => Math.max(0.01, ...(info()?.peaks ?? []).map(([low, high]) => Math.max(-low, high)))
  const seek = (ev: PointerEvent & { currentTarget: SVGSVGElement }) => {
    if (!player || !(ev.buttons & 1) || !Number.isFinite(player.duration)) return
    const box = ev.currentTarget.getBoundingClientRect()
    player.currentTime = Math.min(1, Math.max(0, (ev.clientX - box.left) / box.width)) * player.duration
  }
  // Chrome doesn't know every format the proxy does, and then takes it as WAV
  const onError = () => (wav() ? setFailed(true) : setWav(true))

  return (
    <div class="audio">
      <Show when={info()}>
        {(meta) => (
          <>
            <div class="audio-title">{[meta().title, meta().artist].filter(Boolean).join(" · ") || props.path.split("/").at(-1)}</div>
            <svg class="audio-wave" viewBox={`0 0 ${BINS} 2`} preserveAspectRatio="none" onPointerDown={seek} onPointerMove={seek}>
              <For each={meta().peaks}>
                {([low, high], i) => {
                  const height = () => Math.max(0.02, (high - low) / loudest())
                  return <rect x={i() + 0.15} width={0.7} y={1 - height() / 2} height={height()} data-played={(i() + 0.5) / BINS <= at() ? "" : undefined} />
                }}
              </For>
            </svg>
          </>
        )}
      </Show>
      <audio
        ref={(el) => { player = el }}
        controls
        src={`/_inline-ui/audio/stream?${query()}${wav() ? "&format=wav" : ""}`}
        onError={onError}
        onTimeUpdate={(ev) => setAt(ev.currentTarget.currentTime / (ev.currentTarget.duration || 1))}
      />
      <Show when={failed()}><div class="audio-meta">This file can't be played here.</div></Show>
      <Show when={info()}>
        {(meta) => <div class="audio-meta">{`${meta().format} · ${(meta().sample_rate / 1000).toFixed(1)} kHz · ${meta().channels === 1 ? "mono" : meta().channels === 2 ? "stereo" : `${meta().channels} channels`} · ${formatBytes(meta().file_size)}`}</div>}
      </Show>
    </div>
  )
}
