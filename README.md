# ◎ OpenSpace

**A retro 3D Linux distro.** No desktop, no walls: your windows are panels floating over an endless neon grid under a striped synthwave sun. You fly between them.

![OpenSpace desktop](docs/desktop.png)

OpenSpace is Debian 13 (trixie) with its own desktop shell. The shell is a WebGL world (sky, infinite grid plane, wireframe mountains, ringed planet, drifting translucent planes). App windows are real, interactive HTML panels placed in 3D with CSS3D. A small local service connects the shell to the actual system: your files, a real terminal, live CPU and memory, installed apps, and power.

| | |
|---|---|
| ![terminal](docs/terminal.png) | ![sector 2](docs/sector2.png) |
| ![installer](docs/installer-welcome.png) | ![installer target](docs/installer-target.png) |

## What's in it

- **3D shell** (`shell/`). Windows live in four *sectors* (Orbit, Nebula, Horizon, Deep) spread across the open plane.
  - Apps: Terminal, Files, Text Editor, System Monitor, Notes, Wi-Fi, Native Apps launcher, Settings, Welcome, About.
  - Includes firmware for the common laptop WiFi chips (Intel, Realtek, Qualcomm/Atheros, Broadcom) and for Intel laptop sound.
  - Five retro themes: Synthwave, Outrun, Vapor, Phosphor (green CRT) and Amber. CRT scanlines can be toggled.
  - Window layout is saved between sessions.
- **Shell service** (`shell/server/openspace-shell.py`). Python stdlib only and bound to localhost. It serves the shell plus a small API: system stats, files, command runner, `.desktop` app launching and power actions.
- **Dual-boot installers**, no USB stick needed:
  - **From Windows** (`windows/`): double-click, pick the ISO and a size, restart. [Details](#install-from-windows).
  - **From Linux** (`installer/`): installs straight from your running system. [Details](#dual-boot-installer-linux).
- **Distro build** (`build/`). A live-build config that produces a bootable hybrid ISO (BIOS + UEFI). It boots straight into the 3D desktop. Under the hood, sway runs the shell full screen, and native Linux apps (Firefox, foot, …) float above it.

## Controls

| Input | Action |
|---|---|
| drag empty space | look around |
| `W A S D` · `Q`/`E` · `Shift` | fly · down/up · boost |
| scroll | glide forward/back |
| double-click title bar | fly to window |
| drag title · `Shift`+drag title | slide window · push/pull and swivel it |
| drag corner | resize |
| `Esc` | back to sector overview |
| `1`–`4` | jump to sector |
| `Ctrl+Shift+1–4` | send window to sector |
| `Ctrl+Space` | launcher (apps, sectors, windows, native apps) |
| `Ctrl+[` / `Ctrl+]` | cycle windows |
| `Super+Enter` | native terminal (foot) |

The terminal also has built-in commands: `neofetch`, `open <app>`, `fly <1-4>`, `theme <name>`.

## Try it right now (no install)

```sh
./scripts/run-shell.sh          # real shell on your real system, in your browser
```

Or just serve `shell/` as static files. With no backend it runs in **demo mode** against a simulated system.

## Download

Grab the newest build from **[Releases](https://github.com/balldob/OpenSpace/releases)**:
- `openspace-amd64.iso` is the system itself.
- `OpenSpace-Setup-windows.zip` is the Windows installer.

GitHub Actions builds both automatically (`.github/workflows/build-iso.yml`). Pushing OS changes updates the `latest` pre-release, and pushing a tag like `v1.0.0` makes a proper release. You can also build by hand from the Actions tab: *Build ISO → Run workflow*.

## Build the ISO yourself

```sh
./build.sh            # on Debian/Ubuntu with live-build installed (sudo apt install live-build)
./build.sh --docker   # on any Linux with Docker
./scripts/test-vm.sh  # boot it in QEMU (add --uefi for UEFI)
```

The ISO ends up in `out/`. Write it to a USB stick with `dd` or Ventoy, or give it to the installer.

## Install from Windows

![setup boot menu](docs/windows-setup-bootmenu.png)

Download `openspace-amd64.iso` and `OpenSpace-Setup-windows.zip` from [Releases](https://github.com/balldob/OpenSpace/releases). Unzip it, put the ISO in the same folder, and double-click **`OpenSpace-Setup.cmd`**. It asks for admin rights and opens a retro setup window:

1. **Checks** that the PC uses UEFI with a GPT disk, that Secure Boot is off, and how much space C: can spare. It also handles BitLocker: it can pause it for the install restarts, so you aren't asked for the recovery key.
2. **You pick** the ISO, how much space OpenSpace gets, your username and computer name.
3. **It prepares the PC:**
   - shrinks C: (your files aren't touched)
   - creates an empty partition for OpenSpace, plus a small FAT32 `OSPACE-BOOT` partition holding the live system
   - copies a small bootloader to the EFI partition
   - adds a **one-time** "OpenSpace Setup" boot entry, so Windows stays the default
4. **You restart.** OpenSpace boots once from `OSPACE-BOOT` and asks you to **choose a password on screen**, so the password is never stored on disk. Then it installs into the prepared partition, sets up a GRUB menu that lists **OpenSpace and Windows**, and restarts into OpenSpace.

If anything fails while Windows is preparing the PC, the changes made so far are rolled back. If the install on restart fails, restarting just goes back to Windows. To remove OpenSpace, run the setup again and click **Uninstall**. It deletes the OpenSpace partitions and boot entries and gives the space back to C:.

```powershell
.\OpenSpace-Setup.ps1 -NoGui -Iso D:\openspace.iso -SizeGB 60 -User astro      # text mode
.\OpenSpace-Setup.ps1 -DryRun -NoGui -Iso D:\openspace.iso -User astro         # show every step, change nothing
.\OpenSpace-Setup.ps1 -Uninstall
.\OpenSpace-Setup.ps1 -SelfTest                                                # logic tests (also runs in pwsh on Linux/macOS)
```

Requirements: Windows 10 or 11, UEFI, GPT disk, Secure Boot off, and roughly 15 GB+ that C: can give up. The ISO must be built from this repo, because it contains `openspace/grubx64.efi`, which is made by a live-build binary hook.

## Dual-boot installer (Linux)

```sh
sudo ./installer/openspace-installer.py                       # retro GUI wizard
sudo ./installer/openspace-installer.py --cli                 # text mode
./installer/openspace-installer.py --list                     # show possible targets
./installer/openspace-installer.py --dry-run --cli --target /dev/sdb:free --user me
                                                              # print every command, change nothing
```

How it works:

1. **Where:** unallocated free space (a new partition is created there; safest), or a spare partition you choose to erase. It needs at least 10 GiB. Your other partitions are never resized or modified. To make room, shrink one first with GParted, or with Windows Disk Management.
2. **What:** it unpacks the root filesystem from an OpenSpace ISO (fast, offline). Alternatively it can do a network install with `debootstrap`. Inside the live session it installs from the boot medium itself (*Install OpenSpace* in Native Apps).
3. **Setup:** fstab, hostname, your user (in `sudo`), live-only packages removed, initramfs built.
4. **Boot**, one of:
   - **Add to your existing GRUB.** Writes `/etc/grub.d/42_openspace` and runs `update-grub`. If your GRUB menu was hidden, it un-hides it (a backup goes to `/etc/default/grub.before-openspace`).
   - **Own EFI bootloader.** Installs OpenSpace's GRUB to the EFI partition as a separate firmware entry and restores your boot order so your current OS stays the default. Choose OpenSpace from the firmware boot menu (F12/F8/Esc). Its GRUB menu also lists your other OSes (os-prober).
   - **None.** Prints the kernel and root details so you can set up your boot manager yourself.

To uninstall, delete the partition. Then remove `/etc/grub.d/42_openspace` and run `update-grub`, or remove the EFI entry with `efibootmgr -b XXXX -B`.

Limitations, honestly:

- On **macOS**, or on Windows PCs that still boot in legacy BIOS mode, boot the ISO from USB and run the installer from the live session.
- **Secure Boot** isn't supported yet: another distro's GRUB may refuse the Debian kernel, and the EFI mode installs an unsigned GRUB. Turn Secure Boot off in your firmware settings for now.
- Partitioning is never zero-risk: **back up first.**

## Layout

```
shell/        3D desktop (HTML/JS, three.js r169 vendored) + server/openspace-shell.py
installer/    openspace-installer.py (Tk GUI + CLI + dry-run; also the boot-time half of the Windows install)
windows/      OpenSpace-Setup.cmd + OpenSpace-Setup.ps1 (WPF GUI + CLI + dry-run + self-test)
build/        live-build config: auto/, package-lists, hooks (branding), includes.chroot (session, sway config)
scripts/      run-shell.sh, test-vm.sh
```

Fonts: VT323 and Press Start 2P (SIL OFL). three.js is MIT.
