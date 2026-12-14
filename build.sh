#!/usr/bin/env bash
# Build the OpenSpace live ISO (Debian trixie + the 3D retro shell).
#
#   ./build.sh            build on a Debian/Ubuntu host with live-build installed
#   ./build.sh --docker   build inside a privileged Debian container (any Linux host)
#
# Output: out/openspace-amd64.hybrid.iso  (boot it, dd it to USB, or feed it to the installer)
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

if [[ "${1:-}" == "--docker" ]]; then
	docker build -t openspace-builder -f build/Dockerfile build
	exec docker run --rm --privileged -v "$PWD":/src -w /src openspace-builder ./build.sh
fi

[[ $EUID -eq 0 ]] || exec sudo "$0" "$@"
command -v lb >/dev/null || { echo "live-build is missing: sudo apt install live-build (or use ./build.sh --docker)"; exit 1; }

INC=build/config/includes.chroot
echo ">> syncing shell + installer into the image"
rm -rf "$INC/usr/lib/openspace/shell" "$INC/usr/lib/openspace/installer" "$INC/usr/share/fonts/openspace"
mkdir -p "$INC/usr/lib/openspace" "$INC/usr/share/fonts/openspace"
cp -a shell "$INC/usr/lib/openspace/shell"
cp -a installer "$INC/usr/lib/openspace/installer"
cp shell/fonts/*.woff2 "$INC/usr/share/fonts/openspace/"

cd build
lb clean --purge >/dev/null 2>&1 || true
lb config
lb build
mkdir -p ../out
mv -f ./*.iso ../out/
echo ">> done: $(ls ../out/*.iso)"
