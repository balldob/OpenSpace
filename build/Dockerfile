FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends \
      live-build debootstrap squashfs-tools xorriso isolinux syslinux-common \
      grub-pc-bin grub-efi-amd64-bin grub-common mtools dosfstools ca-certificates \
    && rm -rf /var/lib/apt/lists/*
