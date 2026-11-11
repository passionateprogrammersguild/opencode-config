#!/usr/bin/env bash
set -euo pipefail

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[info]${NC}  $*"; }
warn()  { echo -e "${YELLOW}[warn]${NC}  $*"; }
error() { echo -e "${RED}[error]${NC} $*"; exit 1; }

# Resolve script directory (works even if called via symlink)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_SRC="$SCRIPT_DIR"
CONFIG_DST="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"

# ---------------------------------------------------------------------------
# 1. Check / install OpenCode and enforce 2.x
# ---------------------------------------------------------------------------
check_or_install_opencode() {
  pattern_version='v?2\.[0-9]+(\.[0-9]+)*$'
  if command -v opencode >/dev/null 2>&1; then
    local version
    version=$(opencode --version 2>/dev/null || true)

    if [[ -z "$version" ]]; then
      error "Found 'opencode' but could not read version. Aborting."
    fi

    info "Found OpenCode: $version"

    # Accept anything that starts with 2. (2.0, 2.0.26, v2.0.1, etc.)
    if [[ "$version" =~ $pattern_version ]]; then
      info "OpenCode 2.x confirmed – good."
    else
      error "OpenCode is installed but is not version 2.x (got: $version).
This config repo requires OpenCode 2.0+.
Please upgrade or uninstall the old version and re-run this script."
    fi
  else
    info "OpenCode not found. Installing OpenCode 2.0..."
    curl -fsSL https://opencode.ai/v2/install | bash

    # Make sure the new binary is on PATH for the rest of this script
    export PATH="$HOME/.opencode/bin:$PATH"
    info "Updated PATH to include OpenCode binary. around $HOME/.opencode/bin"

    if ! command -v opencode >/dev/null 2>&1; then
      error "Installation appeared to succeed but 'opencode' is still not on PATH.
Try opening a new terminal and re-running this script."
    fi

    local new_version
    new_version=$(opencode --version 2>/dev/null || true)
    info "Installed OpenCode: $new_version"

    if [[ ! "$new_version" =~ $pattern_version ]]; then
      error "Installed version is not 2.x (got: $new_version). Something went wrong."
    fi
  fi
}

# ---------------------------------------------------------------------------
# 2. Install / update config
# ---------------------------------------------------------------------------

# Write to a temp sibling and rename, so the opencode watcher never observes a
# half-written file or a directory mid-sync.
atomic_copy_file() {
  local src="$1" dst="$2"
  local tmp="${dst}.tmp.$$"
  mkdir -p "$(dirname "$dst")"
  rm -f "$tmp"
  cp -a "$src" "$tmp"
  mv -f "$tmp" "$dst"
}

atomic_sync_dir() {
  local src="$1" dst="$2"
  local tmp="${dst}.tmp.$$"
  local old="${dst}.old.$$"

  rm -rf "$tmp" "$old"
  mkdir -p "$tmp"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$src/" "$tmp/"
  else
    cp -a "$src/." "$tmp/"
  fi

  if [[ -e "$dst" ]]; then
    mv "$dst" "$old"
  fi
  mv "$tmp" "$dst"
  rm -rf "$old"
}

install_config() {
  info "Installing config into $CONFIG_DST"

  mkdir -p "$CONFIG_DST"
  trap 'rm -rf "$CONFIG_DST"/*.tmp.$$ "$CONFIG_DST"/*.old.$$ 2>/dev/null || true' EXIT

  # Files / dirs we want to copy from the repo
  local items=(
    opencode.json
    opencode.jsonc
    cli.json
    cli.jsonc
    AGENTS.md
    FACTORY-STANDARDS.md
    agents
    commands
    skills
    plugins
    rules
    tools
  )

  for item in "${items[@]}"; do
    local src="$CONFIG_SRC/$item"
    local dst="$CONFIG_DST/$item"

    if [[ -e "$src" ]]; then
      if [[ -d "$src" ]]; then
        atomic_sync_dir "$src" "$dst"
        info "  → $item/ (directory)"
      else
        atomic_copy_file "$src" "$dst"
        info "  → $item"
      fi
    fi
  done

  info "Config installed successfully."
}

check_node_installed() {
    # Define ANSI escape codes for formatting
    local red='\033[0;31m'
    local green='\033[0;32m'
    local bold='\033[1m'
    local reset='\033[0m'

    if ! command -v node &> /dev/null; then
        # Print a bold, red X using the Unicode heavy multiplication X character
        printf "${red}${bold}✘${reset} Node.js is not installed.\n"
        return 0
    else
        printf "${green}${bold}✔${reset} Node.js is installed: %s\n" "$(node -v)"
        return 0
    fi
}

check_graphicle_installed() {
    # Define ANSI escape codes for formatting
    local red='\033[0;31m'
    local green='\033[0;32m'
    local bold='\033[1m'
    local reset='\033[0m'

    if ! command -v graphicle &> /dev/null; then
        # Print a bold, red X using the Unicode heavy multiplication X character
        printf "${red}${bold}✘${reset} Graphicle is not installed.\n"
        return 0
    else
        printf "${green}${bold}✔${reset} Graphicle is installed: %s\n" "$(graphicle -v)"
        return 0
    fi
}

check_llamacpp_installed() {
    # Define ANSI escape codes for formatting
    local red='\033[0;31m'
    local green='\033[0;32m'
    local bold='\033[1m'
    local reset='\033[0m'

    if llama-server --version > /dev/null 2>&1; then
        printf "${green}${bold}✔${reset} llama-server is installed and working.\n"
        return 0
    else
        printf "${red}${bold}✘${reset} llama-server is not installed or not working.\n"
        return 0
    fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  echo
  check_node_installed
  echo
  check_graphicle_installed
  echo
  info "OpenCode Config Installer"
  echo

  check_or_install_opencode
  echo
  install_config

  echo
  info "Checking that configured models resolve..."
  if command -v node >/dev/null 2>&1; then
    node "$CONFIG_SRC/tools/checkModels.mjs" || warn "Model check could not run."
  else
    warn "Node.js is not installed; skipping model check."
  fi

  echo
  info "Done!"
  info "Run 'opencode' in any project to start."
  echo
}

main "$@"