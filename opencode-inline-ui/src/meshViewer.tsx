import { Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { formatBytes } from "./filePreviewFormats.js"

export interface MeshPreviewMeta {
  readonly format: string
  readonly triangles: number
  readonly rendered_triangles: number
  readonly vertices: number
  readonly parts: number
  readonly unit: string
  readonly bounds: readonly [number, number, number, number, number, number]
  readonly dimensions: readonly [number, number, number]
  readonly file_size: number
  readonly decimated: boolean
}

type ShadingMode = "shaded" | "wireframe" | "xray" | "normals"
type CameraPreset = "iso" | "front" | "top" | "right"

interface CameraState {
  yaw: number
  pitch: number
  distance: number
  panX: number
  panY: number
}

const VERT_SRC = `
attribute vec3 a_pos;
attribute vec3 a_norm;
uniform mat4 u_mvp;
uniform mat4 u_model;
varying vec3 v_norm;
varying vec3 v_worldPos;
void main() {
  vec4 wp = u_model * vec4(a_pos, 1.0);
  v_worldPos = wp.xyz;
  v_norm = normalize(mat3(u_model) * a_norm);
  gl_Position = u_mvp * vec4(a_pos, 1.0);
}
`

const FRAG_SRC = `
precision mediump float;
varying vec3 v_norm;
varying vec3 v_worldPos;
uniform vec3 u_eye;
uniform int u_mode;
uniform float u_lightTheme;
void main() {
  vec3 n = normalize(v_norm);
  if (!gl_FrontFacing) n = -n;
  vec3 v = normalize(u_eye - v_worldPos);

  if (u_mode == 3) {
    gl_FragColor = vec4(n * 0.5 + 0.5, 1.0);
    return;
  }

  vec3 keyDir = normalize(vec3(0.55, 0.85, 0.65));
  vec3 fillDir = normalize(vec3(-0.7, 0.35, -0.45));
  vec3 rimDir = normalize(vec3(0.0, -0.6, -0.8));

  float key = max(dot(n, keyDir), 0.0);
  float fill = max(dot(n, fillDir), 0.0);
  float rim = max(dot(n, rimDir), 0.0);
  vec3 h = normalize(keyDir + v);
  float spec = pow(max(dot(n, h), 0.0), 36.0) * 0.28;
  float fresnel = pow(1.0 - max(dot(n, v), 0.0), 2.2);

  if (u_mode == 2) {
    vec3 xrayCol = mix(vec3(0.24, 0.58, 0.96), vec3(0.72, 0.90, 1.0), fresnel);
    float alpha = clamp(0.16 + fresnel * 0.68, 0.14, 0.86);
    gl_FragColor = vec4(xrayCol, alpha);
    return;
  }

  vec3 baseCol = mix(vec3(0.68, 0.72, 0.78), vec3(0.42, 0.47, 0.54), u_lightTheme);
  float hemi = 0.24 + 0.14 * (n.y * 0.5 + 0.5);
  vec3 lit = baseCol * (hemi + key * 0.72 + fill * 0.24 + rim * 0.12)
           + vec3(0.92, 0.96, 1.0) * spec
           + vec3(0.38, 0.58, 0.88) * (fresnel * 0.14);

  if (u_mode == 1) {
    gl_FragColor = vec4(lit * 0.45, 0.32);
    return;
  }
  gl_FragColor = vec4(lit, 1.0);
}
`

const LINE_VERT_SRC = `
attribute vec3 a_pos;
attribute vec3 a_col;
uniform mat4 u_mvp;
varying vec3 v_col;
void main() {
  v_col = a_col;
  gl_Position = u_mvp * vec4(a_pos, 1.0);
}
`

const LINE_FRAG_SRC = `
precision mediump float;
varying vec3 v_col;
uniform float u_alpha;
void main() {
  gl_FragColor = vec4(v_col, u_alpha);
}
`

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type)
  if (!sh) return null
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh)
    return null
  }
  return sh
}

function linkProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  if (!vs || !fs) return null
  const prog = gl.createProgram()
  if (!prog) return null
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3]
    }
  }
  return out
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = f / aspect
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

function mat4LookAt(
  eye: readonly [number, number, number],
  center: readonly [number, number, number],
  up: readonly [number, number, number],
): Float32Array {
  let zx = eye[0] - center[0]
  let zy = eye[1] - center[1]
  let zz = eye[2] - center[2]
  const zLen = Math.hypot(zx, zy, zz) || 1
  zx /= zLen
  zy /= zLen
  zz /= zLen

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  const xLen = Math.hypot(xx, xy, xz) || 1
  xx /= xLen
  xy /= xLen
  xz /= xLen

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  const out = new Float32Array(16)
  out[0] = xx
  out[1] = yx
  out[2] = zx
  out[4] = xy
  out[5] = yy
  out[6] = zy
  out[8] = xz
  out[9] = yz
  out[10] = zz
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
  out[15] = 1
  return out
}

function mat4ModelNormalize(
  cx: number,
  cy: number,
  cz: number,
  scale: number,
  zUpToYUp: boolean,
): Float32Array {
  // Translates model center to origin, scales to unit sphere, optionally maps Z-up CAD (STL/3MF) -> Y-up viewer
  const out = new Float32Array(16)
  if (zUpToYUp) {
    // Rotate -90 deg around X: (x, y, z) -> (x, z, -y)
    out[0] = scale
    out[6] = -scale
    out[9] = scale
    out[12] = -cx * scale
    out[13] = -cz * scale
    out[14] = cy * scale
    out[15] = 1
  } else {
    out[0] = scale
    out[5] = scale
    out[10] = scale
    out[12] = -cx * scale
    out[13] = -cy * scale
    out[14] = -cz * scale
    out[15] = 1
  }
  return out
}

function buildGridLines(groundY: number, isLight: boolean): Float32Array {
  const half = 1.6
  const steps = 12
  const step = (half * 2) / steps
  const verts: number[] = []
  const cMain = isLight ? [0.68, 0.7, 0.74] : [0.24, 0.26, 0.3]
  const cSub = isLight ? [0.8, 0.82, 0.85] : [0.17, 0.18, 0.21]

  for (let i = 0; i <= steps; i++) {
    const t = -half + i * step
    const col = i === steps / 2 ? cMain : cSub
    verts.push(-half, groundY, t, col[0], col[1], col[2], half, groundY, t, col[0], col[1], col[2])
    verts.push(t, groundY, -half, col[0], col[1], col[2], t, groundY, half, col[0], col[1], col[2])
  }
  // Subtle X (red) and Z (blue) origin axes on ground plane
  verts.push(0, groundY + 0.002, 0, 0.86, 0.34, 0.34, 0.55, groundY + 0.002, 0, 0.86, 0.34, 0.34)
  verts.push(0, groundY + 0.002, 0, 0.35, 0.62, 0.94, 0, groundY + 0.002, 0.55, 0.35, 0.62, 0.94)
  verts.push(0, groundY + 0.002, 0, 0.32, 0.78, 0.48, 0, groundY + 0.42, 0, 0.32, 0.78, 0.48)
  return new Float32Array(verts)
}

function buildWireframeLines(interleaved: Float32Array, model: Float32Array): Float32Array {
  const triCount = Math.floor(interleaved.length / 18)
  // Cap wireframe lines at 45k triangles so dense STLs stay silky 60fps
  const stride = triCount > 45_000 ? Math.ceil(triCount / 45_000) : 1
  const outCount = Math.ceil(triCount / stride)
  const out = new Float32Array(outCount * 6 * 6)
  let o = 0
  const m0 = model[0], m4 = model[4], m8 = model[8], m12 = model[12]
  const m1 = model[1], m5 = model[5], m9 = model[9], m13 = model[13]
  const m2 = model[2], m6 = model[6], m10 = model[10], m14 = model[14]

  const xform = (x: number, y: number, z: number): [number, number, number] => [
    m0 * x + m4 * y + m8 * z + m12,
    m1 * x + m5 * y + m9 * z + m13,
    m2 * x + m6 * y + m10 * z + m14,
  ]

  for (let t = 0; t < triCount; t += stride) {
    const base = t * 18
    const p0 = xform(interleaved[base], interleaved[base + 1], interleaved[base + 2])
    const p1 = xform(interleaved[base + 6], interleaved[base + 7], interleaved[base + 8])
    const p2 = xform(interleaved[base + 12], interleaved[base + 13], interleaved[base + 14])
    const edges: ReadonlyArray<readonly [number, number, number]> = [p0, p1, p1, p2, p2, p0]
    for (const p of edges) {
      out[o++] = p[0]
      out[o++] = p[1]
      out[o++] = p[2]
      out[o++] = 0.46
      out[o++] = 0.74
      out[o++] = 0.98
    }
  }
  return out.subarray(0, o)
}

function formatDim(v: number): string {
  if (!Number.isFinite(v)) return "0"
  if (v >= 100) return v.toFixed(1)
  if (v >= 10) return v.toFixed(2)
  return v.toFixed(3)
}

export function MeshViewer(props: {
  readonly vertexData: ArrayBuffer
  readonly meta: MeshPreviewMeta
  readonly compact?: boolean
}): JSX.Element {
  const [mode, setMode] = createSignal<ShadingMode>("shaded")
  const [showGrid, setShowGrid] = createSignal(true)
  const [webglFallback, setWebglFallback] = createSignal(false)

  let canvasRef: HTMLCanvasElement | undefined
  let stageRef: HTMLDivElement | undefined

  const cam: CameraState = {
    yaw: Math.PI * 0.25,
    pitch: 0.42,
    distance: 3.45,
    panX: 0,
    panY: 0,
  }

  let requestRedraw: () => void = () => {}

  const applyPreset = (preset: CameraPreset) => {
    cam.panX = 0
    cam.panY = 0
    cam.distance = 3.45
    if (preset === "iso") {
      cam.yaw = Math.PI * 0.25
      cam.pitch = 0.42
    } else if (preset === "front") {
      cam.yaw = 0
      cam.pitch = 0.04
    } else if (preset === "top") {
      cam.yaw = 0
      cam.pitch = 1.48
    } else if (preset === "right") {
      cam.yaw = Math.PI * 0.5
      cam.pitch = 0.04
    }
    requestRedraw()
  }

  onMount(() => {
    const canvas = canvasRef
    const stage = stageRef
    if (!canvas || !stage) return

    const floats = new Float32Array(props.vertexData)
    const vertexCount = Math.floor(floats.length / 6)
    const [minX, minY, minZ, maxX, maxY, maxZ] = props.meta.bounds
    const cx = (minX + maxX) * 0.5
    const cy = (minY + maxY) * 0.5
    const cz = (minZ + maxZ) * 0.5
    const maxDim = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-5)
    const scale = 1.8 / maxDim
    // STL & 3MF are Z-up CAD formats; OBJ/GLB/GLTF/PLY are typically Y-up
    const zUp = props.meta.format === "STL" || props.meta.format === "3MF"
    const modelMat = mat4ModelNormalize(cx, cy, cz, scale, zUp)
    const halfH = ((zUp ? maxZ - minZ : maxY - minY) * 0.5) * scale
    const groundY = -halfH - 0.01

    const gl = canvas.getContext("webgl", { antialias: true, alpha: true, preserveDrawingBuffer: true })
    if (!gl) {
      setWebglFallback(true)
      render2DFallback(canvas, stage, floats, modelMat)
      return
    }

    const meshProg = linkProgram(gl, VERT_SRC, FRAG_SRC)
    const lineProg = linkProgram(gl, LINE_VERT_SRC, LINE_FRAG_SRC)
    if (!meshProg || !lineProg) {
      setWebglFallback(true)
      return
    }

    const meshBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf)
    gl.bufferData(gl.ARRAY_BUFFER, floats, gl.STATIC_DRAW)

    const gridBuf = gl.createBuffer()
    let gridVertCount = 0
    let lastGridLight = -1

    let wireBuf: WebGLBuffer | null = null
    let wireVertCount = 0

    const ensureWireframe = () => {
      if (wireBuf) return
      const lines = buildWireframeLines(floats, modelMat)
      wireVertCount = Math.floor(lines.length / 6)
      wireBuf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
      gl.bufferData(gl.ARRAY_BUFFER, lines, gl.STATIC_DRAW)
    }

    const aPos = gl.getAttribLocation(meshProg, "a_pos")
    const aNorm = gl.getAttribLocation(meshProg, "a_norm")
    const uMvp = gl.getUniformLocation(meshProg, "u_mvp")
    const uModel = gl.getUniformLocation(meshProg, "u_model")
    const uEye = gl.getUniformLocation(meshProg, "u_eye")
    const uMode = gl.getUniformLocation(meshProg, "u_mode")
    const uLightTheme = gl.getUniformLocation(meshProg, "u_lightTheme")

    const lPos = gl.getAttribLocation(lineProg, "a_pos")
    const lCol = gl.getAttribLocation(lineProg, "a_col")
    const lMvp = gl.getUniformLocation(lineProg, "u_mvp")
    const lAlpha = gl.getUniformLocation(lineProg, "u_alpha")

    let rafId = 0
    let disposed = false

    const draw = () => {
      rafId = 0
      if (disposed || !canvas || !stage) return
      const rect = stage.getBoundingClientRect()
      const w = Math.max(1, Math.floor(rect.width))
      const h = Math.max(1, Math.floor(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const pw = Math.floor(w * dpr)
      const ph = Math.floor(h * dpr)
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }
      gl.viewport(0, 0, pw, ph)

      const isLight = document.documentElement.getAttribute("data-color-scheme") === "light"
      if (isLight) {
        gl.clearColor(0.965, 0.968, 0.975, 1)
      } else {
        gl.clearColor(0.082, 0.086, 0.095, 1)
      }
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.enable(gl.DEPTH_TEST)

      const cosP = Math.cos(cam.pitch)
      const eyeX = Math.sin(cam.yaw) * cosP * cam.distance + cam.panX
      const eyeY = Math.sin(cam.pitch) * cam.distance + cam.panY
      const eyeZ = Math.cos(cam.yaw) * cosP * cam.distance
      const target: [number, number, number] = [cam.panX, cam.panY, 0]

      const proj = mat4Perspective(Math.PI / 4, w / h, 0.05, 80)
      const view = mat4LookAt([eyeX, eyeY, eyeZ], target, [0, 1, 0])
      const vp = mat4Mul(proj, view)
      const mvp = mat4Mul(vp, modelMat)

      // 1. Optional build-plate grid
      if (showGrid()) {
        const lightFlag = isLight ? 1 : 0
        if (lastGridLight !== lightFlag) {
          lastGridLight = lightFlag
          const gVerts = buildGridLines(groundY, isLight)
          gridVertCount = Math.floor(gVerts.length / 6)
          gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf)
          gl.bufferData(gl.ARRAY_BUFFER, gVerts, gl.STATIC_DRAW)
        }
        gl.useProgram(lineProg)
        gl.uniformMatrix4fv(lMvp, false, vp)
        gl.uniform1f(lAlpha, 0.85)
        gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf)
        gl.enableVertexAttribArray(lPos)
        gl.vertexAttribPointer(lPos, 3, gl.FLOAT, false, 24, 0)
        gl.enableVertexAttribArray(lCol)
        gl.vertexAttribPointer(lCol, 3, gl.FLOAT, false, 24, 12)
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.drawArrays(gl.LINES, 0, gridVertCount)
      }

      // 2. Mesh surface pass
      const curMode = mode()
      const modeInt = curMode === "wireframe" ? 1 : curMode === "xray" ? 2 : curMode === "normals" ? 3 : 0
      gl.useProgram(meshProg)
      gl.uniformMatrix4fv(uMvp, false, mvp)
      gl.uniformMatrix4fv(uModel, false, modelMat)
      gl.uniform3f(uEye, eyeX, eyeY, eyeZ)
      gl.uniform1i(uMode, modeInt)
      gl.uniform1f(uLightTheme, isLight ? 1.0 : 0.0)

      gl.bindBuffer(gl.ARRAY_BUFFER, meshBuf)
      gl.enableVertexAttribArray(aPos)
      gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 24, 0)
      gl.enableVertexAttribArray(aNorm)
      gl.vertexAttribPointer(aNorm, 3, gl.FLOAT, false, 24, 12)

      if (curMode === "xray" || curMode === "wireframe") {
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
        gl.depthMask(false)
        gl.drawArrays(gl.TRIANGLES, 0, vertexCount)
        gl.depthMask(true)
      } else {
        gl.disable(gl.BLEND)
        gl.drawArrays(gl.TRIANGLES, 0, vertexCount)
      }

      // 3. Wireframe overlay pass
      if (curMode === "wireframe") {
        ensureWireframe()
        if (wireBuf && wireVertCount > 0) {
          gl.useProgram(lineProg)
          gl.uniformMatrix4fv(lMvp, false, vp)
          gl.uniform1f(lAlpha, isLight ? 0.72 : 0.8)
          gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
          gl.enableVertexAttribArray(lPos)
          gl.vertexAttribPointer(lPos, 3, gl.FLOAT, false, 24, 0)
          gl.enableVertexAttribArray(lCol)
          gl.vertexAttribPointer(lCol, 3, gl.FLOAT, false, 24, 12)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
          gl.drawArrays(gl.LINES, 0, wireVertCount)
        }
      }
    }

    requestRedraw = () => {
      if (!rafId && !disposed) {
        rafId = window.requestAnimationFrame(draw)
      }
    }

    // Pointer interaction (orbit + pan + wheel zoom)
    let dragging = false
    let panMode = false
    let lastX = 0
    let lastY = 0

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0 && ev.button !== 2) return
      dragging = true
      panMode = ev.button === 2 || ev.shiftKey
      lastX = ev.clientX
      lastY = ev.clientY
      canvas.setPointerCapture(ev.pointerId)
    }

    const onPointerMove = (ev: PointerEvent) => {
      if (!dragging) return
      const dx = ev.clientX - lastX
      const dy = ev.clientY - lastY
      lastX = ev.clientX
      lastY = ev.clientY
      if (panMode) {
        const panScale = cam.distance * 0.0018
        cam.panX -= dx * panScale
        cam.panY += dy * panScale
      } else {
        cam.yaw -= dx * 0.0085
        cam.pitch = Math.max(-1.52, Math.min(1.52, cam.pitch + dy * 0.0085))
      }
      requestRedraw()
    }

    const onPointerUp = (ev: PointerEvent) => {
      if (!dragging) return
      dragging = false
      if (canvas.hasPointerCapture(ev.pointerId)) {
        canvas.releasePointerCapture(ev.pointerId)
      }
    }

    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault()
      const factor = Math.exp(ev.deltaY * 0.0014)
      cam.distance = Math.max(0.75, Math.min(18, cam.distance * factor))
      requestRedraw()
    }

    const onContextMenu = (ev: MouseEvent) => ev.preventDefault()
    const onDblClick = () => applyPreset("iso")

    canvas.addEventListener("pointerdown", onPointerDown)
    canvas.addEventListener("pointermove", onPointerMove)
    canvas.addEventListener("pointerup", onPointerUp)
    canvas.addEventListener("pointercancel", onPointerUp)
    canvas.addEventListener("wheel", onWheel, { passive: false })
    canvas.addEventListener("contextmenu", onContextMenu)
    canvas.addEventListener("dblclick", onDblClick)

    const ro = new ResizeObserver(() => requestRedraw())
    ro.observe(stage)

    const themeObs = new MutationObserver(() => requestRedraw())
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] })

    requestRedraw()

    onCleanup(() => {
      disposed = true
      if (rafId) window.cancelAnimationFrame(rafId)
      ro.disconnect()
      themeObs.disconnect()
      canvas.removeEventListener("pointerdown", onPointerDown)
      canvas.removeEventListener("pointermove", onPointerMove)
      canvas.removeEventListener("pointerup", onPointerUp)
      canvas.removeEventListener("pointercancel", onPointerUp)
      canvas.removeEventListener("wheel", onWheel)
      canvas.removeEventListener("contextmenu", onContextMenu)
      canvas.removeEventListener("dblclick", onDblClick)
      gl.deleteBuffer(meshBuf)
      gl.deleteBuffer(gridBuf)
      if (wireBuf) gl.deleteBuffer(wireBuf)
      gl.deleteProgram(meshProg)
      gl.deleteProgram(lineProg)
    })
  })

  createEffect(() => {
    mode()
    showGrid()
    requestRedraw()
  })

  const dimText = () => {
    const [dx, dy, dz] = props.meta.dimensions
    return `${formatDim(dx)} × ${formatDim(dy)} × ${formatDim(dz)} ${props.meta.unit}`
  }

  return (
    <div class={props.compact ? "ocfp-3d ocfp-3d-compact" : "ocfp-3d"}>
      <div class="ocfp-3d-stage" ref={(el) => { stageRef = el }}>
        <canvas class="ocfp-3d-canvas" ref={(el) => { canvasRef = el }} />
        <Show when={!webglFallback()}>
          <div class="ocfp-3d-controls" role="toolbar" aria-label="3D viewer controls">
            <div class="ocfp-seg">
              <button
                type="button"
                class="ocfp-btn"
                data-active={mode() === "shaded" ? "true" : undefined}
                onClick={() => setMode("shaded")}
              >
                Shaded
              </button>
              <button
                type="button"
                class="ocfp-btn"
                data-active={mode() === "wireframe" ? "true" : undefined}
                onClick={() => setMode("wireframe")}
              >
                Wire
              </button>
              <button
                type="button"
                class="ocfp-btn"
                data-active={mode() === "xray" ? "true" : undefined}
                onClick={() => setMode("xray")}
              >
                X-Ray
              </button>
              <button
                type="button"
                class="ocfp-btn"
                data-active={mode() === "normals" ? "true" : undefined}
                onClick={() => setMode("normals")}
              >
                Normals
              </button>
            </div>
            <div class="ocfp-seg">
              <button type="button" class="ocfp-btn" onClick={() => applyPreset("iso")}>Iso</button>
              <button type="button" class="ocfp-btn" onClick={() => applyPreset("front")}>Front</button>
              <button type="button" class="ocfp-btn" onClick={() => applyPreset("top")}>Top</button>
              <button type="button" class="ocfp-btn" onClick={() => applyPreset("right")}>Right</button>
            </div>
            <button
              type="button"
              class="ocfp-btn"
              data-active={showGrid() ? "true" : undefined}
              onClick={() => setShowGrid((g) => !g)}
            >
              Grid
            </button>
          </div>
        </Show>
        <div class="ocfp-3d-hint">Drag to orbit · Shift+drag to pan · Scroll to zoom</div>
      </div>
      <div class="ocfp-hud">
        <span class="ocfp-badge">{props.meta.format}</span>
        <span class="ocfp-hud-item">{dimText()}</span>
        <span class="ocfp-hud-sep">·</span>
        <span class="ocfp-hud-item">
          {`${props.meta.triangles.toLocaleString()} tris`}
          {props.meta.decimated ? ` (${props.meta.rendered_triangles.toLocaleString()} shown)` : ""}
        </span>
        <Show when={props.meta.parts > 1}>
          <span class="ocfp-hud-sep">·</span>
          <span class="ocfp-hud-item">{`${props.meta.parts} parts`}</span>
        </Show>
        <span class="ocfp-hud-sep">·</span>
        <span class="ocfp-hud-item">{formatBytes(props.meta.file_size)}</span>
      </div>
    </div>
  )
}

/** Software 2D isometric fallback if WebGL is unavailable. */
function render2DFallback(
  canvas: HTMLCanvasElement,
  stage: HTMLDivElement,
  floats: Float32Array,
  model: Float32Array,
): void {
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  const rect = stage.getBoundingClientRect()
  const w = Math.max(320, Math.floor(rect.width))
  const h = Math.max(240, Math.floor(rect.height))
  canvas.width = w
  canvas.height = h
  ctx.fillStyle = "#151618"
  ctx.fillRect(0, 0, w, h)
  const scale = Math.min(w, h) * 0.32
  const cx = w / 2
  const cy = h / 2
  const triCount = Math.floor(floats.length / 18)
  const stride = Math.max(1, Math.floor(triCount / 8000))
  ctx.strokeStyle = "rgba(116, 178, 250, 0.45)"
  ctx.lineWidth = 0.75
  ctx.beginPath()
  const proj = (x: number, y: number, z: number): [number, number] => {
    const mx = model[0] * x + model[4] * y + model[8] * z + model[12]
    const my = model[1] * x + model[5] * y + model[9] * z + model[13]
    const mz = model[2] * x + model[6] * y + model[10] * z + model[14]
    return [cx + (mx - mz) * 0.72 * scale, cy - (my * 0.85 - (mx + mz) * 0.35) * scale]
  }
  for (let t = 0; t < triCount; t += stride) {
    const b = t * 18
    const p0 = proj(floats[b], floats[b + 1], floats[b + 2])
    const p1 = proj(floats[b + 6], floats[b + 7], floats[b + 8])
    const p2 = proj(floats[b + 12], floats[b + 13], floats[b + 14])
    ctx.moveTo(p0[0], p0[1])
    ctx.lineTo(p1[0], p1[1])
    ctx.lineTo(p2[0], p2[1])
    ctx.closePath()
  }
  ctx.stroke()
}
