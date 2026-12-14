export type UniversalPreviewCategory =
  | "mesh3d"
  | "quicklook3d"
  | "appleImage"
  | "vectorDoc"

export interface UniversalPreviewSpec {
  readonly ext: string
  readonly category: UniversalPreviewCategory
  readonly label: string
  readonly textSourceCapable: boolean
}

const MESH_3D_EXTS = new Set(["stl", "3mf", "obj", "ply", "glb", "gltf"])

const QUICKLOOK_3D_EXTS = new Set([
  "usdz",
  "usd",
  "usda",
  "usdc",
  "dae",
  "abc",
  "scn",
  "fbx",
  "vdb",
  "mtlx",
])

/**
 * All Apple Preview.app image, HDR, GPU texture, legacy bitmap, and Camera RAW formats
 * that Chromium/Electron cannot natively display in `<img>` (or displays inconsistently).
 */
const APPLE_IMAGE_EXTS = new Set([
  // Apple HEIF / AVCI
  "heic",
  "heif",
  "heics",
  "heifs",
  "hif",
  "avci",
  "avcs",
  // TIFF & Fax
  "tiff",
  "tif",
  "fax",
  "g3",
  // Adobe / Apple / Pro raster
  "psd",
  "icns",
  "cur",
  "jp2",
  "j2k",
  "j2c",
  "jpf",
  "jpx",
  "jxl",
  "exr",
  "hdr",
  "pic",
  "tga",
  "sgi",
  "rgb",
  "pict",
  "pct",
  "pntg",
  "fpx",
  "mpo",
  "dib",
  // Netpbm & X11 Bitmap
  "pbm",
  "pgm",
  "ppm",
  "pnm",
  "pfm",
  "xbm",
  // GPU texture formats (Apple Preview.app Info.plist)
  "dds",
  "ktx",
  "ktx2",
  "astc",
  "pvr",
  // Apple Camera RAW (`public.camera-raw-image`)
  "dng",
  "cr2",
  "cr3",
  "crw",
  "nef",
  "nrw",
  "arw",
  "srf",
  "sr2",
  "raf",
  "orf",
  "rw2",
  "pef",
  "srw",
  "raw",
  "3fr",
  "iiq",
  "kdc",
  "dcr",
  "mrw",
  "erf",
  "gpr",
])

const VECTOR_DOC_EXTS = new Set([
  "ai",
  "eps",
  "ps",
  "lpdf",
  "ofd",
  "pset",
  "rtf",
  "rtfd",
  "doc",
  "odt",
  "pages",
  "numbers",
  "key",
  "webarchive",
])

const TEXT_SOURCE_EXTS = new Set([
  "stl",
  "obj",
  "ply",
  "gltf",
  "usda",
  "dae",
  "mtlx",
  "eps",
  "ps",
  "pbm",
  "pgm",
  "ppm",
  "pnm",
  "xbm",
  "rtf",
])

export function extractFileExtension(filePath: string): string {
  const clean = filePath.trim().replace(/[\\/]+$/, "")
  const base = clean.split(/[\\/]/).pop() ?? clean
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return ""
  return base.slice(dot + 1).toLowerCase()
}

export function getUniversalPreviewSpec(filePath: string): UniversalPreviewSpec | undefined {
  const ext = extractFileExtension(filePath)
  if (!ext) return undefined

  if (MESH_3D_EXTS.has(ext)) {
    return {
      ext,
      category: "mesh3d",
      label: ext.toUpperCase(),
      textSourceCapable: TEXT_SOURCE_EXTS.has(ext),
    }
  }
  if (QUICKLOOK_3D_EXTS.has(ext)) {
    return {
      ext,
      category: "quicklook3d",
      label: ext.toUpperCase(),
      textSourceCapable: TEXT_SOURCE_EXTS.has(ext),
    }
  }
  if (APPLE_IMAGE_EXTS.has(ext)) {
    return {
      ext,
      category: "appleImage",
      label: ext.toUpperCase(),
      textSourceCapable: TEXT_SOURCE_EXTS.has(ext),
    }
  }
  if (VECTOR_DOC_EXTS.has(ext)) {
    return {
      ext,
      category: "vectorDoc",
      label: ext.toUpperCase(),
      textSourceCapable: TEXT_SOURCE_EXTS.has(ext),
    }
  }
  return undefined
}

export function buildPreviewEndpointUrl(filePath: string, directory?: string): string {
  const params = new URLSearchParams()
  params.set("path", filePath)
  if (directory && directory.trim()) {
    params.set("dir", directory.trim())
  }
  const qs = params.toString()

  // In OpenCode Web (served via proxy on :4096), use same-origin relative URL.
  // In OpenCode Desktop (Electron oc:// or direct :49374), reach the local proxy on 127.0.0.1:4096.
  if (typeof window !== "undefined") {
    const loc = window.location
    if (
      (loc.protocol === "http:" || loc.protocol === "https:") &&
      loc.port !== "49374" &&
      !loc.href.startsWith("app://")
    ) {
      return `/_inline-ui/preview?${qs}`
    }
  }
  return `http://127.0.0.1:4096/_inline-ui/preview?${qs}`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
