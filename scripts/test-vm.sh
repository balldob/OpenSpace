#!/bin/sh
# Boot the built ISO in QEMU. Add --uefi to boot with OVMF (apt install ovmf).
ISO=$(ls "$(dirname "$0")"/../out/*.iso | head -n1)
EXTRA=""
[ "$1" = "--uefi" ] && EXTRA="-bios /usr/share/ovmf/OVMF.fd"
exec qemu-system-x86_64 -enable-kvm -m 4G -smp 4 -cdrom "$ISO" \
	-device virtio-vga-gl -display gtk,gl=on -device virtio-tablet $EXTRA
