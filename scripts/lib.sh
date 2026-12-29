#!/usr/bin/env bash
# Shared helpers for mise tasks. Mirrors the colour and symlink behaviour
# the Makefile used to provide.
set -euo pipefail

if [[ -z "${DOTFILES_DIR:-}" ]]; then
  DOTFILES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
export PATH="$DOTFILES_DIR/bin:$PATH"

COM_COLOR=$'\033[0;34m'
OK_COLOR=$'\033[0;32m'
ERROR_COLOR=$'\033[0;31m'
WARN_COLOR=$'\033[0;33m'
RESET=$'\033[m'

colorize() { printf '%s%s%s' "$1" "$2" "$RESET"; }
info() { printf '%s\n' "$(colorize "$COM_COLOR" "$*")"; }
ok() { printf '%s\n' "$(colorize "$OK_COLOR" "$*")"; }
warn() { printf '%s\n' "$(colorize "$WARN_COLOR" "$*")" >&2; }
die() { printf '%s\n' "$(colorize "$ERROR_COLOR" "$*")" >&2; exit 1; }

create_symlink() {
  local src="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  if [[ -e "$dest" && ! -L "$dest" ]]; then
    warn "$dest already exists: renaming it to $dest.orig"
    mv "$dest" "$dest.orig"
  fi
  ln -vsf "$src" "$dest"
}

enable_user_unit() {
  local unit="$1"
  if is-macos; then
    return 0
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    warn "systemctl not found; enable $unit by hand after installing systemd"
    return 0
  fi
  systemctl --user daemon-reload || warn "systemctl --user daemon-reload failed"
  systemctl --user enable --now "$unit" || warn "could not enable $unit (no user session?)"
  loginctl enable-linger "${USER:-}" 2>/dev/null || true
}

# Private dotfiles are a sibling checkout, never a submodule. A submodule
# would record the private URL and commit ids in this public history.
private_url() {
  printf '%s\n' "${DOTFILES_PRIVATE_URL:-git@github.com:WeixuanZ/dotfiles-private.git}"
}

# SSH first. HTTPS second, so a machine that only has gh credentials still
# works. An explicit DOTFILES_PRIVATE_URL is the only URL tried.
private_candidate_urls() {
  if [[ -n "${DOTFILES_PRIVATE_URL:-}" ]]; then
    printf '%s\n' "$DOTFILES_PRIVATE_URL"
    return
  fi
  printf '%s\n' "git@github.com:WeixuanZ/dotfiles-private.git"
  printf '%s\n' "https://github.com/WeixuanZ/dotfiles-private.git"
}

# git@github.com:Owner/name.git, https://github.com/Owner/name,
# ssh://git@host/Owner/name
repo_slug() {
  local u="$1"
  u="${u%.git}"
  u="${u%/}"
  if [[ "$u" == *://* ]]; then
    u="${u#*://}"
    u="${u#*@}"
    u="${u#*/}"
  elif [[ "$u" == *:* ]]; then
    u="${u#*:}"
  fi
  printf '%s\n' "$u"
}

private_default_dest() {
  local parent
  parent="$(cd "$DOTFILES_DIR/.." && pwd)"
  printf '%s\n' "$parent/dotfiles-private"
}

# Print the private checkout to use, or nothing.
# With "strict", a set DOTFILES_PRIVATE_DIR that is not a checkout is an error.
private_checkout() {
  local strict="${1:-}" dir origin url
  if [[ -n "${DOTFILES_PRIVATE_DIR:-}" ]]; then
    dir="${DOTFILES_PRIVATE_DIR%/}"
    if [[ -d "$dir/.git" || -f "$dir/.git" ]]; then
      (cd "$dir" && pwd)
      return 0
    fi
    if [[ "$strict" == strict ]]; then
      die "DOTFILES_PRIVATE_DIR=$dir is not a git checkout"
    fi
    warn "DOTFILES_PRIVATE_DIR=$dir is not a git checkout; skipping private dotfiles"
    return 0
  fi
  dir="$(private_default_dest)"
  [[ -d "$dir/.git" || -f "$dir/.git" ]] || return 0
  url="$(private_url)"
  origin="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
  if [[ -n "$origin" && "$(repo_slug "$origin")" != "$(repo_slug "$url")" ]]; then
    warn "private dotfiles: $dir origin is $origin, not $url; skipping"
    return 0
  fi
  printf '%s\n' "$dir"
}

# No password prompt and no hang when this machine has no GitHub key.
with_git_ssh() {
  GIT_TERMINAL_PROMPT=0 \
  GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=3 -o StrictHostKeyChecking=accept-new" \
    "$@"
}


install_launch_agent() {
  local src="$1" label="$2"
  local dest="$HOME/Library/LaunchAgents/${label}.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cp "$src" "$dest"
  if command -v launchctl >/dev/null 2>&1; then
    local domain
    domain="gui/$(id -u)"
    launchctl bootout "$domain" "$dest" >/dev/null 2>&1 || true
    launchctl bootstrap "$domain" "$dest" || warn "launchctl bootstrap failed for $label"
  fi
}
