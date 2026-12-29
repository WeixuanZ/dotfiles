#!/usr/bin/env bash
# Checks for the dotfiles, on macOS or Linux. No network. tmux and herdr are
# checked when installed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0

pass() { printf 'ok   %s\n' "$1"; }
flunk() { printf 'FAIL %s\n' "$1" >&2; fail=1; }
check() { local name="$1"; shift; if "$@"; then pass "$name"; else flunk "$name"; fi; }
expect() { if [[ "$3" == "$2" ]]; then pass "$1"; else flunk "$1: got '$3', want '$2'"; fi; }

# --- syntax, configs, and mise tasks ---------------------------------------
for f in "$ROOT"/scripts/*.sh "$ROOT"/misc/.local/bin/*; do
  bash -n "$f" || flunk "syntax ${f#"$ROOT"/}"
done

python3 -I - "$ROOT" <<'PY' || fail=1
import json, plistlib, re, subprocess, sys
from pathlib import Path
try:
    import tomllib
except ModuleNotFoundError:
    import tomli as tomllib

root = Path(sys.argv[1])
files = subprocess.run(["git", "-C", root, "ls-files"], capture_output=True,
                       text=True, check=True).stdout.split()

def jsonc(text):  # Zed's JSON has // comments
    return json.loads(re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*',
                             lambda m: m.group(1) or "", text))

for f in files:
    path = root / f
    if f.endswith(".toml"):
        tomllib.loads(path.read_text())
    elif f.endswith(".json"):
        jsonc(path.read_text())
    elif f.endswith(".plist"):
        plistlib.loads(path.read_bytes())

tasks = tomllib.loads((root / "mise.toml").read_text())["tasks"]
main = (root / "scripts/tasks.sh").read_text().split("\nmain() {")[1]
handlers = {h for label in re.findall(r"^ +([a-z0-9|-]+)\)", main, re.M)
            for h in label.split("|")}
for name, task in tasks.items():
    for dep in task.get("depends", []):
        assert dep in tasks, f"{name} depends on missing task {dep}"
    run = re.fullmatch(r"bash scripts/tasks.sh (\S+)", task.get("run", ""))
    assert not run or run[1] in handlers, f"tasks.sh has no handler for {run[1]}"
print("ok   configs parse and mise tasks resolve")
PY

# --- linker ----------------------------------------------------------------
LINK_HOME="$TMP/home"
HOME="$LINK_HOME" bash "$ROOT/scripts/tasks.sh" link >/dev/null
for path in .gitconfig .zshrc .vimrc .tmux.conf .ssh/config \
  .config/herdr/config.toml .config/alacritty/alacritty.toml \
  .config/systemd/user/tmux.service .config/zed/settings.json .config/mise/config.toml \
  .config/zed/keymap.json .config/worktrunk/config.toml \
  .local/bin/tmux-clipboard .local/bin/wt-sync-deps .pi/agent/settings.json \
  .pi/agent/extensions/claude-bridge.ts; do
  check "link $path" test -L "$LINK_HOME/$path"
done
check "linked scripts stay executable" test -x "$LINK_HOME/.local/bin/tmux-clipboard"

# --- private overlay -------------------------------------------------------
# Same linker, second root. DOTFILES_PRIVATE_DIR keeps this off the network
# and off the sibling path ../dotfiles-private.
PRIV="$TMP/private"
mkdir -p "$PRIV/misc/.pi/agent/skills/secret" "$PRIV/examples/pi-skill" "$PRIV/install"
printf 'secret\n' >"$PRIV/misc/.pi/agent/skills/secret/SKILL.md"
printf 'private tmux\n' >"$PRIV/misc/.tmux.conf"
printf 'not a dotfile\n' >"$PRIV/README.md"
printf 'not linked\n' >"$PRIV/examples/pi-skill/SKILL.md"
printf 'brew "only-private"\n' >"$PRIV/install/Brewfile"
git -C "$PRIV" init -q -b master
git -C "$PRIV" add -A
git -C "$PRIV" -c user.email=dotfiles@example.com -c user.name=dotfiles commit -qm test
HOME="$LINK_HOME" DOTFILES_PRIVATE_DIR="$PRIV" bash "$ROOT/scripts/tasks.sh" link >/dev/null
check "private skill linked" test -L "$LINK_HOME/.pi/agent/skills/secret/SKILL.md"
expect "private skill target" "$PRIV/misc/.pi/agent/skills/secret/SKILL.md" \
  "$(readlink "$LINK_HOME/.pi/agent/skills/secret/SKILL.md")"
expect "private shadows tmux" "$PRIV/misc/.tmux.conf" "$(readlink "$LINK_HOME/.tmux.conf")"
expect "public pi settings kept" "$ROOT/misc/.pi/agent/settings.json" \
  "$(readlink "$LINK_HOME/.pi/agent/settings.json")"
expect "public gitignore kept" "$ROOT/.gitignore" "$(readlink "$LINK_HOME/.gitignore")"
check "private readme not linked" test ! -e "$LINK_HOME/README.md"
check "private example skill not linked" test ! -e "$LINK_HOME/examples/pi-skill/SKILL.md"
# shellcheck disable=SC1091
(
  # shellcheck disable=SC1091
  source "$ROOT/scripts/tasks.sh"
  DOTFILES_PRIVATE_DIR="$PRIV"
  expect "private Brewfile appended" "$ROOT/install/Brewfile"$'\n'"$PRIV/install/Brewfile" \
    "$(bundle_inputs install/Brewfile)"
)
rm "$PRIV/misc/.pi/agent/skills/secret/SKILL.md" "$PRIV/misc/.tmux.conf"
git -C "$PRIV" add -A
git -C "$PRIV" -c user.email=dotfiles@example.com -c user.name=dotfiles commit -qm remove
HOME="$LINK_HOME" DOTFILES_PRIVATE_DIR="$PRIV" bash "$ROOT/scripts/tasks.sh" link >/dev/null
check "removed private skill unlinked" test ! -e "$LINK_HOME/.pi/agent/skills/secret/SKILL.md"
check "removed skill dir unlinked" test ! -d "$LINK_HOME/.pi/agent/skills/secret"
expect "public tmux restored" "$ROOT/misc/.tmux.conf" "$(readlink "$LINK_HOME/.tmux.conf")"

# No checkout and an unreachable URL: do not create the sibling, do not fail.
iso="$TMP/iso"
mkdir -p "$iso"
git clone -q --local "$ROOT" "$iso/dotfiles"
if HOME="$iso/home" DOTFILES_PRIVATE_URL="$TMP/no-such-repo" \
    bash "$iso/dotfiles/scripts/tasks.sh" private >"$iso/out" 2>"$iso/err"; then
  pass "unreachable private repo is not an error"
else
  flunk "unreachable private repo is not an error"
fi
check "unreachable private repo skipped" grep -q "no access" "$iso/out"
check "unreachable private repo not cloned" test ! -e "$iso/dotfiles-private"

if HOME="$TMP/home-missing" DOTFILES_PRIVATE_DIR="$TMP/missing-private" \
    bash "$ROOT/scripts/tasks.sh" private >/dev/null 2>"$TMP/missing.err"; then
  flunk "missing DOTFILES_PRIVATE_DIR should fail"
else
  pass "missing DOTFILES_PRIVATE_DIR fails"
fi
check "missing private dir explains itself" grep -q "not a git checkout" "$TMP/missing.err"

# shellcheck disable=SC1091
source "$ROOT/scripts/lib.sh"
expect "slug ssh" "WeixuanZ/dotfiles-private" \
  "$(repo_slug git@github.com:WeixuanZ/dotfiles-private.git)"
expect "slug https" "WeixuanZ/dotfiles-private" \
  "$(repo_slug https://github.com/WeixuanZ/dotfiles-private.git)"
expect "slug ssh url" "WeixuanZ/dotfiles-private" \
  "$(repo_slug ssh://git@github.com/WeixuanZ/dotfiles-private)"
expect "default urls try ssh then https" \
  $'git@github.com:WeixuanZ/dotfiles-private.git\nhttps://github.com/WeixuanZ/dotfiles-private.git' \
  "$(DOTFILES_PRIVATE_URL= private_candidate_urls)"
expect "url override is the only candidate" "https://example.test/only.git" \
  "$(DOTFILES_PRIVATE_URL=https://example.test/only.git private_candidate_urls)"
foreign="$TMP/slug-tree"
mkdir -p "$foreign/dotfiles" "$foreign/dotfiles-private"
git -C "$foreign/dotfiles-private" init -q
git -C "$foreign/dotfiles-private" remote add origin git@github.com:other/not-dotfiles.git
expect "foreign sibling skipped" "" \
  "$(DOTFILES_DIR="$foreign/dotfiles" private_checkout 2>/dev/null)"
git -C "$foreign/dotfiles-private" remote set-url origin https://github.com/WeixuanZ/dotfiles-private.git
expect "https origin matches ssh default" "$foreign/dotfiles-private" \
  "$(DOTFILES_DIR="$foreign/dotfiles" private_checkout 2>/dev/null)"
# A non-repo sitting on the sibling path must not be deleted or cloned over.
blocked="$TMP/blocked"
mkdir -p "$blocked/dotfiles/scripts" "$blocked/dotfiles-private"
git -C "$blocked/dotfiles" init -q
cp "$ROOT/scripts/tasks.sh" "$ROOT/scripts/lib.sh" "$blocked/dotfiles/scripts/"
if HOME="$blocked/home" DOTFILES_DIR="$blocked/dotfiles" \
    bash "$blocked/dotfiles/scripts/tasks.sh" private >"$blocked/out" 2>"$blocked/err"; then
  pass "non-repo sibling is not an error"
else
  flunk "non-repo sibling is not an error"
fi
check "non-repo sibling explains itself" grep -q "not a git checkout" "$blocked/err"
check "non-repo sibling left in place" test -d "$blocked/dotfiles-private"

# --- clipboard -------------------------------------------------------------
fake="$TMP/fake-bin"
mkdir -p "$fake"
for tool in pbcopy wl-copy xclip; do
  printf '#!/bin/sh\necho %s >>"%s/called"\ncat >"%s/copied"\n' "$tool" "$TMP" "$TMP" >"$fake/$tool"
done
chmod +x "$fake"/*
osc='1b5d35323b63' # ESC ] 5 2 ; c
# clip TEXT [VAR=value...]: hex of what tmux-clipboard printed
clip() {
  local text="$1"
  shift
  rm -f "$TMP/called" "$TMP/copied"
  printf '%s' "$text" \
    | env -u TMUX -u SSH_CONNECTION -u SSH_TTY -u DISPLAY -u WAYLAND_DISPLAY \
      PATH="$fake:$PATH" "$@" "$ROOT/misc/.local/bin/tmux-clipboard" \
    | od -An -tx1 | tr -d ' \n'
}
used() { cat "$TMP/called" "$TMP/copied" 2>/dev/null | tr '\n' ' '; }

out="$(clip hi SSH_CONNECTION=1)"
check "ssh: OSC 52" test "${out#*"$osc"}" != "$out"
expect "ssh: no local tool" "" "$(used)"
if [[ "$(uname -s)" == Darwin ]]; then
  clip hi >/dev/null
  expect "macOS: pbcopy" "pbcopy hi" "$(used)"
else
  clip hi WAYLAND_DISPLAY=wayland-0 >/dev/null
  expect "wayland: wl-copy" "wl-copy hi" "$(used)"
  clip hi DISPLAY=:1 >/dev/null
  expect "x11: xclip" "xclip hi" "$(used)"
  out="$(clip hi)"
  check "no display: OSC 52" test "${out#*"$osc"}" != "$out"
  expect "no display: no local tool" "" "$(used)"
fi

# --- Homebrew lists --------------------------------------------------------
if command -v brew >/dev/null 2>&1; then
  # shellcheck disable=SC2317 # called through check
  parses() { brew bundle list --all --file "$1" >/dev/null; }
  check "Brewfile parses" parses "$ROOT/install/Brewfile"
  if [[ "$(uname -s)" == Darwin ]]; then check "Appfile parses" parses "$ROOT/install/Appfile"; fi
else
  printf 'skip Homebrew lists (brew not installed)\n'
fi

# --- wt-sync-deps ----------------------------------------------------------
sbin="$TMP/sync-bin"
mkdir -p "$sbin"
for tool in wt uv pnpm npm yarn; do
  # `uv sync --frozen` fails, to exercise the fallback.
  printf '#!/bin/sh\necho "%s $*" >>"%s/sync.log"\n[ "$*" != "sync --frozen" ]\n' "$tool" "$TMP" >"$sbin/$tool"
done
chmod +x "$sbin"/*
# sync_case NAME EXPECTED_LOG [FILE...]
sync_case() {
  local name="$1" want="$2" repo="$TMP/repo-$1" f
  shift 2
  git init -q "$repo"
  for f in "$@"; do
    mkdir -p "$repo/$(dirname "$f")"
    : >"$repo/$f"
    chmod +x "$repo/$f"
  done
  : >"$TMP/sync.log"
  (cd "$repo" && PATH="$sbin:$PATH" bash "$ROOT/misc/.local/bin/wt-sync-deps")
  expect "wt-sync-deps $name" "$want" "$(cat "$TMP/sync.log")"
}
copy='wt step copy-ignored'
sync_case empty "$copy"
sync_case pnpm "$copy"$'\npnpm install --frozen-lockfile' package.json pnpm-lock.yaml
sync_case npm-ci "$copy"$'\nnpm ci' package.json package-lock.json
sync_case yarn "$copy"$'\nyarn install --frozen-lockfile' package.json yarn.lock
sync_case yarn-berry "$copy"$'\nyarn install --immutable' package.json yarn.lock .yarnrc.yml
sync_case npm "$copy"$'\nnpm install' package.json
sync_case copied-node "$copy" package.json node_modules/.keep
sync_case copied-venv "$copy" uv.lock .venv/bin/python
sync_case uv-fallback "$copy"$'\nuv sync --frozen\nuv sync' uv.lock

# --- claude-hud ------------------------------------------------------------
ch="$TMP/claude"
mkdir -p "$ch/bin" "$ch/home/.claude/plugins/cache/claude-hud/claude-hud/1.0.0/scripts"
# Fake claude: logs its arguments; `list` prints $ch/listed.
printf '#!/bin/sh\necho "claude $*" >>"%s/log"\ncase "$*" in *list) cat "%s/listed" 2>/dev/null ;; esac\n' \
  "$ch" "$ch" >"$ch/bin/claude"
printf '#!/bin/sh\necho "bun $*" >>"%s/log"\n' "$ch" >"$ch/bin/bun"
chmod +x "$ch/bin"/*
hud() {
  : >"$ch/log"
  HOME="$ch/home" PATH="$ch/bin:$PATH" bash "$ROOT/scripts/tasks.sh" claude >/dev/null
  sed "s|$ch/home/.claude/plugins/cache/claude-hud/claude-hud/1.0.0/|HUD/|" "$ch/log"
}
setup='bun HUD/scripts/setup.mjs install --shell posix'
expect "claude-hud installs" "claude plugin marketplace list
claude plugin marketplace add jarrodwatts/claude-hud
claude plugin list
claude plugin install claude-hud@claude-hud
$setup" "$(hud)"
printf 'claude-hud\nclaude-hud@claude-hud\n' >"$ch/listed"
expect "claude-hud rerun only runs setup" $'claude plugin marketplace list\nclaude plugin list\n'"$setup" "$(hud)"

# --- Claude Code definitions shared with pi --------------------------------
if node --test "$ROOT/scripts/lib/pi-claude-share.test.mjs"; then
  pass "pi shares Claude Code skills, commands, MCP, and instructions"
else
  flunk "pi shares Claude Code skills, commands, MCP, and instructions"
fi

# --- default editor --------------------------------------------------------
python3 -I - "$ROOT/scripts" <<'PY' || fail=1
import importlib, sys
sys.path.insert(0, sys.argv[1])
editor = importlib.import_module("default-editor")
ext = {"LSHandlerContentTagClass": "public.filename-extension"}
browser = {"LSHandlerURLScheme": "https", "LSHandlerRoleAll": "browser"}
prefs = {"LSHandlers": [
    browser,
    {"LSHandlerContentType": "public.python-script", "LSHandlerRoleAll": "old"},
    {**ext, "LSHandlerContentTag": "GO", "LSHandlerRoleAll": "old"},
]}
out = editor.set_default(prefs, "new", ["public.python-script"], ["go"])["LSHandlers"]
assert out[0] == browser and len(out) == 3, out
assert {h["LSHandlerRoleAll"] for h in out[1:]} == {"new"}, out
if sys.platform == "darwin":
    assert "public.python-script" in editor.resolve_types(["py", "toml"])
print("ok   default-editor replaces only its own handlers")
PY

# --- tmux and herdr, when installed ----------------------------------------
if command -v tmux >/dev/null 2>&1; then
  socket="dotfiles-test-$$"
  t() { HOME="$LINK_HOME" tmux -L "$socket" "$@"; }
  check "tmux starts" t -f "$LINK_HOME/.tmux.conf" start-server
  opts="$(t show-options -g; t show-options -s)"
  for want in "prefix C-Space" "set-clipboard on" "@continuum-restore on" "@continuum-save-interval 5"; do
    check "tmux $want" grep -qF "$want" <<<"$opts"
  done
  check "tmux copies via tmux-clipboard" grep -qF tmux-clipboard <<<"$(t list-keys -T copy-mode-vi)"
  # list-keys doubles backslashes: this is send-keys 'C-\' (the key, not text).
  check "tmux C-\\ passes the key to vim" grep -qF "send-keys 'C-\\\\')" <<<"$(t list-keys -T root)"
  t kill-server || true
else
  printf 'skip tmux (not installed)\n'
fi

if command -v herdr >/dev/null 2>&1; then
  HOME="$LINK_HOME" herdr server >/dev/null 2>"$TMP/herdr.err" &
  pid=$!
  sleep 1
  log="$LINK_HOME/.config/herdr/herdr-server.log"
  # shellcheck disable=SC2016
  check "herdr accepts its config" bash -c \
    'grep -q "herdr server started" "$1" && ! grep -Eiq "unknown key|invalid|error parsing" "$1" "$2"' \
    _ "$log" "$TMP/herdr.err"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
else
  printf 'skip herdr (not installed)\n'
fi

exit "$fail"
