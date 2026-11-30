#!/bin/sh
set -eu
umask 077
repo='@RELEASE_REPOSITORY@'
repo="${PIKO_RELEASE_REPOSITORY:-$repo}"
# Replaced in the install.sh attached to each tagged release.
tag=@RELEASE_TAG@
fail() { echo "Piko: $*" >&2; exit 1; }
case "$(uname -s)" in Darwin) platform=darwin;; Linux) platform=linux;; *) fail "Use install.ps1 on Windows.";; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64) arch=x64;; *) fail "Unsupported CPU architecture.";; esac
case "$tag" in @*) fail "Download install.sh from a Piko release.";; esac
offline=
if [ "${1:-}" = "--offline" ]; then
  offline=$(cd "$(dirname "$0")" && pwd)
else
  case "$repo" in ''|@*) fail "Set PIKO_RELEASE_REPOSITORY to the GitHub owner/repository for this release.";; esac
  case "$repo" in *[!A-Za-z0-9_./-]*|*/*/*|/*|*/|*[.][.]*) fail "Invalid GitHub repository.";; */*) ;; *) fail "Expected a GitHub owner/repository.";; esac
fi
asset="piko-$tag-$platform-$arch.tar.gz"
base="$HOME/.local/share/piko-cli"
bin="$HOME/.local/bin"
mkdir -p "$base/releases"
lock="$base/install.lock"
mkdir "$lock" || fail "Another installation is in progress."
stage=$(mktemp -d "$base/install.XXXXXXXX") || { rmdir "$lock"; exit 1; }
cleanup() { /bin/rm -rf "$stage"; rmdir "$lock"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -n "$offline" ]; then
  cp "$offline/$asset" "$offline/$asset.sha256" "$stage/" || fail "Missing offline package for $arch."
else
  url="https://github.com/$repo/releases/download/$tag"
  if command -v gh >/dev/null 2>&1 && gh auth status --hostname github.com >/dev/null 2>&1; then
    gh release download "$tag" --repo "$repo" --pattern "$asset" --pattern "$asset.sha256" --dir "$stage" || fail "Check gh auth status, access to $repo and the release assets for $arch."
  else
    command -v curl >/dev/null 2>&1 || fail "Install curl, or sign in with GitHub CLI."
    for file in "$asset" "$asset.sha256"; do
      curl -fsSL --retry 2 -o "$stage/$file" "$url/$file" || fail "Could not download $file. For a private release, run gh auth login with an account that can read $repo."
    done
  fi
fi
cd "$stage"
hash_file() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi
}
digest=$(awk 'NR==1 {print $1}' "$asset.sha256")
[ "${#digest}" -eq 64 ] && [ "$digest" = "$(hash_file "$asset" | cut -d ' ' -f1)" ] || fail "Checksum mismatch. Existing installation unchanged."
mkdir payload
tar -xzf "$asset" -C payload
for f in node piko native-host; do [ -x "payload/$f" ] || fail "Incomplete package: $f"; done
[ "$(payload/node -p "require('./payload/package.json').version")" = "${tag#v}" ] || fail "Package version mismatch."
[ -f payload/build/extension/manifest.json ] || fail "Missing extension."
mkdir -p "$bin"
if [ -e "$bin/piko" ] || [ -L "$bin/piko" ]; then
  [ "$(readlink "$bin/piko")" = "$base/current/piko" ] || fail "$bin/piko already belongs to another installation."
fi
if [ -e "$base/current" ] && [ "${1:-}" != "--stage" ]; then
  result=$("$base/current/piko" status) || fail "Cannot verify service state."
  [ "$result" = 'Service stopped. Run: piko' ] || fail "Finish live sessions and stop Piko before switching releases."
fi
target="$base/releases/$tag-$arch"
if [ ! -d "$target" ]; then mv payload "$target"; fi
[ "${1:-}" != "--stage" ] || exit 0
ln -s "$target" next
# Generate JSON with the bundled Node so spaces/quotes in HOME remain valid.
case "$platform" in
  darwin) hosts="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts";;
  linux) hosts="${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome/NativeMessagingHosts";;
esac
mkdir -p "$hosts"
manifest="$hosts/local.piko.cli.json"
"$target/node" -e 'process.stdout.write(JSON.stringify({name:"local.piko.cli",description:"Piko CLI",path:process.argv[1],type:"stdio",allowed_origins:["chrome-extension://olpecnmbnegmdboolfnkbmbkkniemgho/"]}))' "$base/current/native-host" > host.json
mv host.json "$manifest"
"$target/node" -e 'require("node:fs").renameSync("next", process.argv[1])' "$base/current"
[ -L "$bin/piko" ] || ln -s "$base/current/piko" "$bin/piko"
echo "Installed $tag. Run: piko"
case ":$PATH:" in *":$bin:"*) ;; *) echo 'First add to PATH: export PATH="$HOME/.local/bin:$PATH"';; esac
echo "Chrome > Extensions > Developer mode > Load unpacked: $base/current/build/extension"
