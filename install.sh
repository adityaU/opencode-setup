#!/usr/bin/env bash
# Builds the local plugins and installs the OpenCode config from this repo.
# Safe to re-run: any existing config file that would change is backed up first.
#
# Usage: ./install.sh [--skip-build] [--skip-impeccable]
# Env:   OPENCODE_CONFIG_DIR  config directory (default ~/.config/opencode)
set -euo pipefail

REPO="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
STAMP="$(date +%Y%m%d-%H%M%S)"
BUILD=1
IMPECCABLE=1
for arg in "$@"; do
  case "$arg" in
    --skip-build) BUILD=0 ;;
    --skip-impeccable) IMPECCABLE=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

need() { command -v "$1" >/dev/null 2>&1 || { echo "Missing required command: $1" >&2; exit 1; }; }

# Writes stdin to $1, backing up an existing different file as $1.bak-<timestamp>.
install_stdin() {
  local dest="$1" tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  mkdir -p "$(dirname "$dest")"
  if [[ -f "$dest" ]] && cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
    echo "unchanged  $dest"
    return
  fi
  if [[ -f "$dest" ]]; then
    cp -p "$dest" "$dest.bak-$STAMP"
    echo "backed up  $dest -> $dest.bak-$STAMP"
  fi
  mv "$tmp" "$dest"
  echo "installed  $dest"
}

if [[ "$BUILD" == 1 ]]; then
  need node; need npm; need cargo
  echo "== Building plugins"
  (cd "$REPO/opencode-inline-ui" && npm ci --no-audit --no-fund && npm run build:web)
  (cd "$REPO/opencode-inline-ui/proxy" && cargo build --release)
  # The block that shows files and pages beside OpenCode's terminal app (oc-view).
  (cd "$REPO/opencode-inline-ui/viewer" && cargo build --release)
  # The Desktop GUI parts (gui/plugin.toml folders) load as source; only the server and Web parts need packages.
  (cd "$REPO/opencode-quota-bar" && npm ci --no-audit --no-fund)
  (cd "$REPO/opencode-pty-v2" && npm ci --no-audit --no-fund)
  # The Neovim bridge (oc-nvim) that Neovim and the opencode-nvim plugin talk through.
  (cd "$REPO/opencode-nvim/bridge" && cargo build --release)
  # The MCP server that draws the model's own HTML in the chat.
  (cd "$REPO/opencode-html/mcp" && cargo build --release)
  # Keyboard navigation reads OpenCode Desktop through macOS accessibility, so it is for Macs only.
  if [[ "$(uname)" == Darwin ]]; then (cd "$REPO/opencode-keys/helper" && cargo build --release); fi
fi

echo "== Installing config into $CONFIG_DIR"
sed -e "s#__OPENCODE_SETUP_DIR__#$REPO#g" -e "s#__OPENCODE_CONFIG_DIR__#$CONFIG_DIR#g" \
  "$REPO/config/opencode.json" | install_stdin "$CONFIG_DIR/opencode.json"
install_stdin "$CONFIG_DIR/inline-ui-policy.md" <"$REPO/opencode-inline-ui/policy.md"
install_stdin "$CONFIG_DIR/cli.json" <"$REPO/config/cli.json"
install_stdin "$CONFIG_DIR/commands/image.md" <"$REPO/config/commands/image.md"
# Antigravity drops OpenCode's instructions, so its tool-use rules go where agy reads global rules.
install_stdin "$HOME/.gemini/GEMINI.md" <"$REPO/config/antigravity-GEMINI.md"
if [[ ! -f "$CONFIG_DIR/web-proxy.env" ]]; then
  install_stdin "$CONFIG_DIR/web-proxy.env" <"$REPO/config/web-proxy.env.example"
  chmod 600 "$CONFIG_DIR/web-proxy.env"
fi

if [[ "$IMPECCABLE" == 1 ]]; then
  need git
  echo "== Installing the impeccable skill (pbakaus/impeccable, reference guides only)"
  src="$(mktemp -d)"
  git clone --quiet --depth 1 --filter=blob:none --sparse https://github.com/pbakaus/impeccable.git "$src"
  git -C "$src" sparse-checkout set .opencode/skills/impeccable
  rm -rf "$src/.opencode/skills/impeccable/scripts"
  mkdir -p "$CONFIG_DIR/skills"
  rm -rf "$CONFIG_DIR/skills/impeccable"
  cp -R "$src/.opencode/skills/impeccable" "$CONFIG_DIR/skills/impeccable"
  rm -rf "$src"
  echo "installed  $CONFIG_DIR/skills/impeccable"
fi

mkdir -p "$HOME/.local/bin"
ln -sfn "$REPO/opencode-inline-ui/start-opencode-web.sh" "$HOME/.local/bin/opencode-web"
echo "linked     ~/.local/bin/opencode-web"
if [[ "$(uname)" == Darwin ]]; then
  ln -sfn "$REPO/opencode-keys/helper/target/release/oc-keys" "$HOME/.local/bin/oc-keys"
  echo "linked     ~/.local/bin/oc-keys"
fi

cat <<EOF

Done. Next:
  1. Set the OpenCode service password:  ~/.opencode/bin/opencode service set password "<password>"
  2. Start OpenCode Web with widgets:     opencode-web start   (then open http://127.0.0.1:4096)
  3. Restart OpenCode Desktop so it loads the GUI plugins.
EOF
