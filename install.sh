#!/bin/sh
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
for dependency in curl tar xz sha256sum readlink; do
  command -v "$dependency" >/dev/null 2>&1 || fail "Install $dependency and run the installer again."
done
[ "$(uname -s)" = Linux ] || fail "This installer requires Linux."
case "$(uname -m)" in
  x86_64) architecture=x64; digest=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
  aarch64|arm64) architecture=arm64; digest=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
  *) fail "gturackle supports Linux x64 and ARM64." ;;
esac

version=v24.22.3
name="node-$version-linux-$architecture"
root=${GTURACKLE_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/gturackle}
bin=${GTURACKLE_BIN_DIR:-$HOME/.local/bin}
mkdir -p "$root/apps" "$root/runtime" "$bin"
root=$(cd "$root" && pwd -P)
bin=$(cd "$bin" && pwd -P)
stage=$(mktemp -d "$root/.install.XXXXXXXX")
link_stage=
bundle=
cleanup() {
  rm -rf "$stage"
  if [ -n "$link_stage" ]; then rm -rf "$link_stage"; fi
  if [ -n "$bundle" ]; then rm -rf "$bundle"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

download() { curl --proto '=https' --tlsv1.2 -fsSL --retry 2 -o "$2" "$1"; }
if [ ! -x "$root/runtime/$name" ]; then
  download "https://nodejs.org/dist/$version/$name.tar.xz" "$stage/$name.tar.xz"
  (cd "$stage" && printf '%s  %s\n' "$digest" "$name.tar.xz" | sha256sum -c -)
  tar -xJf "$stage/$name.tar.xz" -C "$stage" "$name/bin/node"
  mv -f "$stage/$name/bin/node" "$root/runtime/$name"
fi
"$root/runtime/$name" --version >/dev/null

download "https://codeload.github.com/gtu-advanced-things/gturackle/tar.gz/refs/heads/main" "$stage/app.tar.gz"
bundle=$(mktemp -d "$root/apps/app.XXXXXXXX")
tar -xzf "$stage/app.tar.gz" -C "$bundle" --strip-components=1 gturackle-main/src gturackle-main/package.json gturackle-main/LICENSE
[ -f "$bundle/src/cli.js" ] || fail "The gturackle archive is missing the CLI."

cat >"$bundle/gturackle" <<LAUNCHER
#!/bin/sh
set -eu
export GTURACKLE_LAUNCHER="\$0"
bundle=\$(dirname "\$(readlink -f "\$0")")
exec "\$bundle/../../runtime/$name" "\$bundle/src/cli.js" "\$@"
LAUNCHER
chmod 755 "$bundle/gturackle"
"$bundle/gturackle" --version >/dev/null
link_stage=$(mktemp -d "$bin/.gturackle.XXXXXXXX")
ln -s "$bundle/gturackle" "$link_stage/gturackle"
mv -fT "$link_stage/gturackle" "$bin/gturackle"
bundle=
printf 'Installed gturackle at %s\n' "$bin/gturackle"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) printf 'Add %s to your PATH, or run the CLI by its full path.\n' "$bin" ;;
esac
