// Which files open in the side panel even when files otherwise open in Neovim.

/** Files that need a viewer rather than a text editor. Also the list until the user changes it. */
export const VIEWER_EXTENSIONS: readonly string[] = (
  "pdf png jpg jpeg gif webp bmp tif tiff heic heif avif ico icns svg psd ai sketch fig " +
  "mp4 mov m4v webm mkv avi mp3 wav flac m4a aac ogg opus " +
  "stl obj 3mf step stp iges igs glb gltf fbx ply usdz 3ds blend dae f3d scad " +
  "doc docx xls xlsx ppt pptx key pages numbers odt ods odp rtf epub " +
  "zip tar gz tgz bz2 xz 7z rar dmg pkg iso ttf otf woff woff2 sqlite db"
).split(" ")

/** `.MD, *.d.ts` as `md`, `d.ts`. What can't end a file name is left out. */
export function parseExtensions(text: string): string[] {
  const all = text.toLowerCase().split(/[\s,;]+/).map((word) => word.replace(/^\*?\.+/, ""))
  return [...new Set(all)].filter((word) => /^[^/\\*?]+$/.test(word))
}

/** Whether a file's name ends in one of them; `d.ts` and `env` (for `.env`) work too. */
export function hasExtension(path: string, extensions: readonly string[]): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase()
  return extensions.some((ext) => name.endsWith(`.${ext}`))
}

export const sameExtensions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((ext) => b.includes(ext))
