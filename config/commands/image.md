---
description: Generate or edit an image with your signed-in Google Antigravity plan
---

Generate or edit one image using the official Antigravity CLI and its built-in image generator on the host running this OpenCode session.

- Use this OpenCode session to resolve references such as “the last image” or “the living-room image.” For an edit, use the image the user identifies or the unambiguous image attached to this command. If several images could be the target or the original is unavailable, ask the user to identify or reattach it. For a new image, use earlier images only when the user refers to them or attaches them to this request.
- Use `agy` from `PATH` or `~/.local/bin/agy`. Check `agy login --status` before generating. Use the existing Google sign-in and included quota. If signed out, tell the user to run `agy login` on the same host (`agy login --no-browser` over SSH) and select their personal Google plan. If out of quota, report that. Do not switch to a paid API, other provider, or generated SVG.
- Start in a fresh scratch directory under the OpenCode server's temporary directory (`paths.tmp` in `opencode api get /api/info`). If a selected image already has a readable local path, stage a copy there. If an upload has no readable path, look up only the current session's images with `opencode api get "/api/experimental/session/${OPENCODE_SESSION_ID}/asset?type=image&order=desc"` and select the entry matching the requested message or attachment. Save the selected blob with `opencode api get /api/experimental/blob/<blobID>/content`, redirecting stdout to a temporary file. Confirm the staged file is a readable image and give it an extension that matches its bytes. An earlier image shown in chat may also have a readable path in the previous reply even if it is absent from the asset list.
- Pass only the requested visual brief, relevant details from the conversation, and selected staged image paths to `agy -p` with `--output-format json --print-timeout 4m`. Use one safely quoted shell argument for the prompt. For an edit, tell Antigravity to use the staged image as the actual input, apply the requested changes, and preserve the remaining content. For generation with references, say what each image should guide. Ask for the absolute local path to the newly generated output. Do not send the full transcript, ask Antigravity to write code, or fetch external images.
- Check that the CLI result succeeded and the reported output is a real, readable image file. Copy it into the scratch directory for the preview, or to the requested destination if one was given. Preserve its actual extension and do not overwrite an existing file without authorization.
- Show the verified local image inline with an `image` UI widget using the absolute path. If the CLI fails or no generated file exists, report the actual error rather than claiming success.

Image request:

$ARGUMENTS
