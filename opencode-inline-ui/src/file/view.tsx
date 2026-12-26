// The page the terminal's preview block opens for a file (`/_inline-ui/file/view?path=…`): the same image,
// 3D and document viewers as in chat, filling the block.

import { render } from "solid-js/web"
import { UniversalFilePreview } from "../filePreview.js"
import { AudioPreview, isAudioFile } from "./audio.js"
import "../filePreview.css"
import "./view.css"

const path = new URLSearchParams(location.search).get("path") ?? ""
const root = document.getElementById("file")
if (root) {
  document.title = path.split("/").at(-1) || "File"
  render(() => (isAudioFile(path) ? <AudioPreview path={path} /> : <UniversalFilePreview path={path} />), root)
}
