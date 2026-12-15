# shellcheck shell=bash
# Shared by mise-tasks/*. Sourced, not executed.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# One folder per mod, each laid out like the app home (mods/<name>/, layouts/).
ITEMS_DIR="$REPO_ROOT/src/mods"
MARKER=".herdr-mods"
# Files herdr-app writes into each loaded mod folder; never copied, never deleted.
GENERATED=(jsconfig.json gpui-kit.d.ts node_modules)

is_wsl() {
  [[ -n ${WSL_DISTRO_NAME:-} || -e /proc/sys/fs/binfmt_misc/WSLInterop ]] && command -v cmd.exe >/dev/null 2>&1
}

windows_profile() {
  local win
  # cmd.exe complains when started from a WSL (UNC) folder, so leave it first.
  win="$(cd /mnt/c && cmd.exe /d /c 'echo %USERPROFILE%' 2>/dev/null | tr -d '\r')"
  [[ -n $win && $win != "%USERPROFILE%" ]] || { echo "error: cannot read %USERPROFILE% from Windows" >&2; return 1; }
  wslpath -u "$win"
}

# Under WSL the Herdr app runs on Windows, so its home is the Windows profile's.
# Windows can't watch changes behind a link into WSL, hence copies there.
if [[ -n ${HERDR_APP_HOME:-} ]]; then
  APP_HOME="$HERDR_APP_HOME"
  DEPLOY_MODE="${HERDR_MODS_MODE:-link}"
elif is_wsl; then
  APP_HOME="$(windows_profile)/.config/herdr-app"
  DEPLOY_MODE="${HERDR_MODS_MODE:-copy}"
else
  # Same lookup as herdr-app (src/mods.rs: app_dir).
  APP_HOME="${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app"
  DEPLOY_MODE="${HERDR_MODS_MODE:-link}"
fi
MODS_DIR="$APP_HOME/mods"
case "$DEPLOY_MODE" in
  link | copy) ;;
  *) echo "error: HERDR_MODS_MODE must be link or copy, not '$DEPLOY_MODE'" >&2; exit 1 ;;
esac

# Fills MOD_NAMES / MOD_SRCS from src/mods/<item>/mods/<name>/ folders.
# Each item folder is laid out like the app home, which is what herdr.dev expects when sharing.
collect_mods() {
  MOD_NAMES=()
  MOD_SRCS=()
  local dir name i
  shopt -s nullglob
  for dir in "$ITEMS_DIR"/*/mods/*/; do
    dir="${dir%/}"
    name="$(basename "$dir")"
    [[ $name == .* || $name == _* ]] && continue
    [[ -f $dir/main.js || -f $dir/link.js || -f $dir/main.ts || -f $dir/link.ts ]] || continue
    for i in "${!MOD_NAMES[@]}"; do
      if [[ ${MOD_NAMES[$i]} == "$name" ]]; then
        echo "error: mod '$name' is defined twice: ${MOD_SRCS[$i]} and $dir" >&2
        return 1
      fi
    done
    MOD_NAMES+=("$name")
    MOD_SRCS+=("$dir")
  done
  shopt -u nullglob
}

# Where an installed mod came from, if this repo installed it; empty otherwise.
installed_from() {
  local dest="$1"
  if [[ -L $dest ]]; then
    readlink "$dest"
  elif [[ -f $dest/$MARKER ]]; then
    cat "$dest/$MARKER"
  fi
}

rsync_mod() {
  local src="$1" dest="$2" excludes=() g
  for g in "$MARKER" "${GENERATED[@]}"; do excludes+=("--exclude=$g"); done
  # --checksum: rewriting unchanged files would make Herdr reload every mod.
  rsync -r --checksum --delete "${excludes[@]}" "${@:3}" "$src/" "$dest/"
}

# Prints: installed | stale | missing | foreign:<source> | occupied
install_state() {
  local src="$1" dest from
  dest="$MODS_DIR/$(basename "$1")"
  from="$(installed_from "$dest")"
  if [[ $from == "$src" && ! -d $src ]]; then
    echo stale
  elif [[ -z $from ]]; then
    if [[ -e $dest || -L $dest ]]; then echo occupied; else echo missing; fi
  elif [[ $from != "$src" ]]; then
    echo "foreign:$from"
  elif [[ $DEPLOY_MODE == link && -L $dest ]]; then
    echo installed
  elif [[ $DEPLOY_MODE == copy && ! -L $dest ]]; then
    if [[ -n $(rsync_mod "$src" "$dest" --dry-run --itemize-changes) ]]; then echo stale; else echo installed; fi
  else
    echo stale
  fi
}

install_mod() {
  local src="$1" dest
  dest="$MODS_DIR/$(basename "$1")"
  if [[ $DEPLOY_MODE == link ]]; then
    [[ -d $dest && ! -L $dest ]] && remove_installed "$dest"
    ln -sfn "$src" "$dest"
  else
    [[ -L $dest ]] && rm -- "$dest"
    mkdir -p "$dest"
    rsync_mod "$src" "$dest"
    printf '%s' "$src" >"$dest/$MARKER"
  fi
}

remove_installed() {
  local dest="$1"
  if [[ -L $dest ]]; then
    rm -- "$dest"
  elif [[ -f $dest/$MARKER ]]; then
    rm -rf -- "$dest"
  fi
}
