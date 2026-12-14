#!/usr/bin/env python3
"""
OpenSpace Installer — install OpenSpace next to your current OS for dual boot,
straight from your running Linux system. No live USB, no rebooting first.

  sudo ./openspace-installer.py                 # retro GUI wizard
  sudo ./openspace-installer.py --cli           # interactive text mode
  ./openspace-installer.py --dry-run ...        # print every step, touch nothing

What it does
  1. Target: an existing spare partition (gets formatted), or unallocated free
     space on a disk (a new partition is created there). Your other partitions
     are never resized or touched.
  2. Source: an OpenSpace ISO (fast, offline: its root filesystem is unpacked
     onto the target), or a network install (debootstrap Debian + OpenSpace).
  3. Sets up fstab, hostname, your user account and the kernel/initramfs.
  4. Boot: either adds an "OpenSpace" entry to your existing GRUB menu (your
     current bootloader keeps control), or installs OpenSpace's own GRUB on the
     EFI partition as a separate firmware boot entry — your current OS stays the
     default boot option either way.
"""

import argparse
import getpass
import json
import os
import queue
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback

VERSION = "1.0.0"
MIN_SIZE = 10 * 1024 ** 3          # 10 GiB minimum for the root partition
ESP_GUID = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"
LINUX_FS_GUID = "0FC63DAF-8483-4772-8E79-3D69D8477DE4"
LIVE_MEDIUM = "/run/live/medium"   # when running inside the OpenSpace live session
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEBIAN_SUITE = "trixie"
DEBIAN_MIRROR = "http://deb.debian.org/debian"
GRUB_SNIPPET = "/etc/grub.d/42_openspace"


def human(n):
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(n) < 1024 or unit == "TiB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024


class InstallError(Exception):
    pass


# =========================================================================== #
# command runner (real or dry-run)
# =========================================================================== #
class Runner:
    def __init__(self, dry=False, log=print):
        self.dry = dry
        self.log = log

    def run(self, cmd, input=None, check=True, capture=False, env=None, dry_result=""):
        self.log("$ " + " ".join(shlex.quote(c) for c in cmd))
        if self.dry:
            return dry_result
        try:
            p = subprocess.run(
                cmd, input=input.encode() if isinstance(input, str) else input,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                env=dict(os.environ, **(env or {})),
            )
        except FileNotFoundError:
            if check:
                raise InstallError(f"'{cmd[0]}' is not installed on this system")
            self.log(f"  ({cmd[0]} not installed, skipped)")
            return ""
        out = p.stdout.decode("utf-8", "replace")
        if not capture and out.strip():
            for line in out.strip().splitlines()[-15:]:
                self.log("  " + line)
        if check and p.returncode != 0:
            raise InstallError(f"command failed ({p.returncode}): {cmd[0]}\n{out[-2000:]}")
        return out

    def write(self, path, content, mode=0o644):
        self.log(f"# write {path}")
        if self.dry:
            for line in content.rstrip().splitlines():
                self.log("  | " + line)
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(content)
        os.chmod(path, mode)

    def mkdir(self, path):
        if not self.dry:
            os.makedirs(path, exist_ok=True)


def out(cmd):
    """Read-only query, always really executed."""
    try:
        return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False).stdout.decode()
    except FileNotFoundError:
        return ""


REQUIRED_TOOLS = ["lsblk", "parted", "wipefs", "mkfs.ext4", "blkid", "mount", "umount", "chroot", "partprobe"]


def missing_tools():
    return [t for t in REQUIRED_TOOLS if not shutil.which(t)]


# =========================================================================== #
# probing the host
# =========================================================================== #
def lsblk():
    cols = "NAME,PATH,SIZE,TYPE,FSTYPE,MOUNTPOINTS,LABEL,PARTTYPE,PARTTYPENAME,MODEL,RM,RO,PKNAME"
    raw = out(["lsblk", "-J", "-b", "-o", cols])
    if not raw.strip():  # old util-linux: no MOUNTPOINTS / PARTTYPENAME
        raw = out(["lsblk", "-J", "-b", "-o", cols.replace("MOUNTPOINTS", "MOUNTPOINT").replace(",PARTTYPENAME", "")])
    try:
        return json.loads(raw).get("blockdevices", [])
    except json.JSONDecodeError:
        return []


def mountpoints(dev):
    mps = dev.get("mountpoints")
    if mps is None:
        mps = [dev.get("mountpoint")]
    return [m for m in mps if m]


def _walk(dev):
    yield dev
    for c in dev.get("children", []) or []:
        yield from _walk(c)


def host_info():
    efi = os.path.isdir("/sys/firmware/efi")
    grub_mkconfig = shutil.which("update-grub") or shutil.which("grub-mkconfig") or shutil.which("grub2-mkconfig")
    grub_cfg = next((p for p in ("/boot/grub/grub.cfg", "/boot/grub2/grub.cfg") if os.path.exists(p)), None)
    osname = "Linux"
    try:
        for line in open("/etc/os-release"):
            if line.startswith("PRETTY_NAME="):
                osname = line.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return {
        "os": osname, "efi": efi, "grub_mkconfig": grub_mkconfig, "grub_cfg": grub_cfg,
        "has_host_grub": bool(grub_mkconfig and grub_cfg and os.path.isdir("/etc/grub.d")),
        "root": os.geteuid() == 0,
    }


def free_regions(disk_path):
    """Unallocated regions on a disk, via parted."""
    regs = []
    txt = out(["parted", "-m", "-s", disk_path, "unit", "B", "print", "free"])
    for line in txt.splitlines():
        f = line.rstrip(";").split(":")
        if len(f) >= 5 and f[4] == "free":
            start, end = int(f[1].rstrip("B")), int(f[2].rstrip("B"))
            # align to 1 MiB
            mib = 1024 * 1024
            a_start = -(-start // mib) * mib
            a_end = ((end + 1) // mib) * mib - 1
            if a_end - a_start + 1 >= mib * 64:
                regs.append((a_start, a_end))
    return regs


def partition_table(disk_path):
    for line in out(["parted", "-m", "-s", disk_path, "print"]).splitlines():
        f = line.split(":")
        if line.startswith(disk_path + ":") and len(f) > 5:
            return f[5]
    return "unknown"


def candidates():
    """Everything the user could install onto, with reasons why not where relevant."""
    host_root = os.stat("/").st_dev
    items = []
    for disk in lsblk():
        allow_loop = os.environ.get("OPENSPACE_ALLOW_LOOP") == "1"  # install into disk images / testing
        if disk.get("type") not in (("disk", "loop") if allow_loop else ("disk",)):
            continue
        if str(disk.get("ro")) in ("1", "True", "true") or disk.get("name", "").startswith(("zram", "ram", "sr")):
            continue
        if disk.get("type") == "loop" and not disk.get("children") and not free_regions(disk["path"]):
            continue
        dpath = disk["path"]
        model = (disk.get("model") or "").strip() or "disk"
        for part in _walk(disk):
            if part is disk or part.get("type") != "part":
                continue
            mps = [m for p in _walk(part) for m in mountpoints(p)]
            fs = part.get("fstype") or ""
            ptype = (part.get("parttype") or "").lower()
            ptn = part.get("parttypename") or ""
            size = int(part.get("size") or 0)
            problems, warn = [], []
            if mps:
                problems.append("mounted at " + ", ".join(mps))
            if any(p.get("type") in ("crypt", "lvm") for p in _walk(part) if p is not part):
                problems.append("in use (LVM/encrypted)")
            if ptype == ESP_GUID or fs == "vfat" and size < 1024 ** 3:
                problems.append("EFI system partition")
            if size < MIN_SIZE:
                problems.append(f"too small (need {human(MIN_SIZE)})")
            if fs == "swap":
                problems.append("swap")
            if fs in ("ntfs", "BitLocker") or "Microsoft" in ptn or "Windows" in ptn:
                warn.append("looks like a WINDOWS partition — all its data will be erased")
            elif fs:
                warn.append(f"contains a {fs} filesystem — it will be erased")
            items.append({
                "kind": "partition", "path": part["path"], "disk": dpath, "size": size,
                "label": f"{part['path']}  {human(size)}  {fs or 'no filesystem'}"
                         f"{'  “' + part['label'] + '”' if part.get('label') else ''}  ({model})",
                "ok": not problems, "why": "; ".join(problems), "warn": "; ".join(warn),
            })
        if mountpoints(disk):  # filesystem directly on the whole disk: no partition table to add to
            continue
        for start, end in free_regions(dpath):
            size = end - start + 1
            items.append({
                "kind": "free", "path": dpath, "disk": dpath, "start": start, "end": end, "size": size,
                "label": f"{dpath}  {human(size)} UNALLOCATED free space  ({model})",
                "ok": size >= MIN_SIZE, "why": "" if size >= MIN_SIZE else f"too small (need {human(MIN_SIZE)})",
                "warn": "",
            })
    return items


# =========================================================================== #
# the installation itself
# =========================================================================== #
class Installer:
    def __init__(self, opts, runner, progress=lambda pct, msg: None):
        self.o = opts
        self.r = runner
        self.progress = progress
        self.mounts = []
        self.tmp = None

    # ---- helpers ----------------------------------------------------------
    def step(self, pct, msg):
        self.r.log(f"\n== {msg}")
        self.progress(pct, msg)

    def mount(self, *args):
        self.r.run(["mount", *args])
        self.mounts.append(args[-1])

    def chroot(self, *cmd, check=True, input=None):
        return self.r.run(["chroot", self.target, *cmd], check=check, input=input,
                          env={"DEBIAN_FRONTEND": "noninteractive", "LC_ALL": "C.UTF-8",
                               "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"})

    def cleanup(self):
        for m in reversed(self.mounts):
            self.r.run(["umount", "-lf", m], check=False)
        self.mounts.clear()
        if self.tmp and not self.r.dry:
            shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- main -------------------------------------------------------------
    def install(self):
        o = self.o
        self.tmp = tempfile.mkdtemp(prefix="openspace-install-") if not self.r.dry else "/tmp/openspace-install-DRYRUN"
        self.target = os.path.join(self.tmp, "target")
        self.r.mkdir(self.target)
        try:
            self.prepare_partition()
            self.step(10, f"Formatting {self.part} as ext4")
            self.r.run(["wipefs", "-a", self.part])
            self.r.run(["mkfs.ext4", "-F", "-L", "OpenSpace", self.part])
            self.uuid = self.r.run(["blkid", "-s", "UUID", "-o", "value", self.part], capture=True,
                                   dry_result="0000-DRY-RUN-UUID").strip()
            self.mount(self.part, self.target)

            if o["source"] == "iso":
                self.from_iso()
            else:
                self.from_network()

            self.step(70, "Configuring the new system")
            for d in ("dev", "dev/pts", "proc", "sys", "run"):
                self.mount("--bind", "/" + d, os.path.join(self.target, d))
            if os.path.isdir("/sys/firmware/efi/efivars"):
                self.mount("--bind", "/sys/firmware/efi/efivars", os.path.join(self.target, "sys/firmware/efi/efivars"))
            self.configure()

            self.step(85, "Setting up boot")
            self.bootloader()

            self.step(98, "Unmounting")
        finally:
            self.cleanup()
        self.step(100, "Done! OpenSpace is installed.")

    def prepare_partition(self):
        o = self.o
        if o["target"]["kind"] == "partition":
            self.part = o["target"]["path"]
            self.step(5, f"Using existing partition {self.part}")
            if o.get("set_linux_type"):
                self.mark_linux_partition(self.part)
            return
        disk, start, end = o["target"]["disk"], o["target"]["start"], o["target"]["end"]
        self.step(5, f"Creating a new partition in free space on {disk}")
        before = set(out(["lsblk", "-lnpo", "NAME", disk]).split())
        table = partition_table(disk)
        name = "OpenSpace" if table == "gpt" else "primary"
        self.r.run(["parted", "-s", "-a", "optimal", disk, "unit", "B", "mkpart", name, "ext4", f"{start}B", f"{end}B"])
        self.r.run(["partprobe", disk], check=False)
        self.r.run(["udevadm", "settle"], check=False)
        if self.r.dry:
            self.part = f"{disk}<new>"
            return
        time.sleep(1)
        new = sorted(set(out(["lsblk", "-lnpo", "NAME", disk]).split()) - before)
        if len(new) != 1:
            raise InstallError(f"could not identify the new partition on {disk} (found {new})")
        self.part = new[0]

    def mark_linux_partition(self, part):
        """Set GPT type 'Linux filesystem' + name 'OpenSpace' so Windows leaves it alone."""
        name = os.path.basename(os.path.realpath(part))
        try:
            num = open(f"/sys/class/block/{name}/partition").read().strip()
        except OSError:
            num = "N" if self.r.dry else None
        disk = out(["lsblk", "-ndo", "PKNAME", part]).strip() or ("DISK" if self.r.dry else "")
        if not num or not disk:
            self.r.log("  (could not determine partition number; leaving GPT type unchanged)")
            return
        self.r.run(["sfdisk", "--no-reread", "--part-type", f"/dev/{disk}", num, LINUX_FS_GUID], check=False)
        self.r.run(["sfdisk", "--no-reread", "--part-label", f"/dev/{disk}", num, "OpenSpace"], check=False)
        # the table may have been re-read: wait for the partition's device node to come back
        if not self.r.dry:
            for i in range(50):
                if os.path.exists(part):
                    break
                if i % 10 == 0:
                    self.r.run(["partprobe", f"/dev/{disk}"], check=False)
                    self.r.run(["udevadm", "settle"], check=False)
                time.sleep(0.2)
            if not os.path.exists(part):
                raise InstallError(f"{part} disappeared after updating the partition table")

    def from_iso(self):
        iso = self.o["iso"]
        self.step(15, f"Reading {os.path.basename(iso)}")
        isomnt = os.path.join(self.tmp, "iso")
        self.r.mkdir(isomnt)
        if os.path.isdir(iso):  # an already-mounted medium, e.g. /run/live/medium in the live session
            isomnt = iso
        else:
            self._mount_iso(iso, isomnt)
        self._unpack(isomnt)

    def _mount_iso(self, iso, isomnt):
        try:
            self.mount("-o", "loop,ro", iso, isomnt)
        except InstallError:
            # kernel can't mount ISO9660 (or no loop support): pull out /live instead
            self.r.log("  could not mount the ISO, extracting /live from it instead")
            if shutil.which("xorriso"):
                self.r.run(["xorriso", "-osirrox", "on", "-indev", iso, "-extract", "/live", os.path.join(isomnt, "live")])
            elif shutil.which("bsdtar"):
                self.r.run(["bsdtar", "-xf", iso, "-C", isomnt, "live"])
            else:
                raise InstallError("can't read the ISO: mounting failed and neither xorriso nor bsdtar is installed")

    def _unpack(self, isomnt):
        sq = os.path.join(isomnt, "live", "filesystem.squashfs")
        if not self.r.dry and not os.path.exists(sq):
            raise InstallError("this ISO has no live/filesystem.squashfs — is it an OpenSpace ISO?")
        self.step(20, "Unpacking the OpenSpace system (this takes a few minutes)")
        if shutil.which("unsquashfs"):
            self.r.run(["unsquashfs", "-f", "-n", "-d", self.target, sq])
        else:
            sqmnt = os.path.join(self.tmp, "squash")
            self.r.mkdir(sqmnt)
            self.mount("-t", "squashfs", "-o", "loop,ro", sq, sqmnt)
            self.r.run(["cp", "-a", sqmnt + "/.", self.target + "/"])
        # live-build keeps the kernel next to the squashfs; make sure /boot has it
        T, I = shlex.quote(self.target), shlex.quote(isomnt)
        self.r.run(["sh", "-c", f'ls {T}/boot/vmlinuz-* >/dev/null 2>&1 || {{ v=$(ls {T}/lib/modules | head -n1); '
                    f'k=$(ls {I}/live/vmlinuz* | head -n1); cp "$k" {T}/boot/vmlinuz-$v; }}'])

    def from_network(self):
        if not shutil.which("debootstrap"):
            msg = "debootstrap is not installed (apt install debootstrap / dnf install debootstrap)"
            if not self.r.dry:
                raise InstallError(msg)
            self.r.log(f"  (note: {msg})")
        self.step(15, f"Downloading Debian {DEBIAN_SUITE} base system (this takes a while)")
        self.r.run(["debootstrap", "--arch=amd64", "--components=main,contrib,non-free-firmware",
                    DEBIAN_SUITE, self.target, DEBIAN_MIRROR])
        self.step(40, "Installing OpenSpace packages")
        pkgs = []
        lst = os.path.join(REPO_ROOT, "build/config/package-lists/openspace.list.chroot")
        for line in open(lst):
            line = line.split("#")[0].strip()
            if line and not line.startswith("live-"):
                pkgs += line.split()
        for d in ("dev", "dev/pts", "proc", "sys"):
            self.mount("--bind", "/" + d, os.path.join(self.target, d))
        self.chroot("apt-get", "update")
        self.chroot("apt-get", "install", "-y", "--no-install-recommends", "linux-image-amd64", *pkgs)
        for m in ("sys", "proc", "dev/pts", "dev"):
            self.r.run(["umount", "-lf", os.path.join(self.target, m)], check=False)
            self.mounts.remove(os.path.join(self.target, m))
        self.step(60, "Adding the OpenSpace desktop")
        overlay = os.path.join(REPO_ROOT, "build/config/includes.chroot")
        self.r.run(["cp", "-a", overlay + "/.", self.target + "/"])
        shell = os.path.join(self.target, "usr/lib/openspace/shell")
        self.r.mkdir(shell)
        self.r.run(["cp", "-a", os.path.join(REPO_ROOT, "shell") + "/.", shell + "/"])
        fonts = os.path.join(self.target, "usr/share/fonts/openspace")
        self.r.mkdir(fonts)
        self.r.run(["sh", "-c", f"cp {shlex.quote(REPO_ROOT)}/shell/fonts/*.woff2 {shlex.quote(fonts)}/"])
        inst = os.path.join(self.target, "usr/lib/openspace/installer")
        self.r.mkdir(inst)
        self.r.run(["cp", "-a", os.path.join(REPO_ROOT, "installer") + "/.", inst + "/"])
        hook = os.path.join(REPO_ROOT, "build/config/hooks/live/0100-openspace.hook.chroot")
        self.r.run(["cp", hook, os.path.join(self.target, "tmp/openspace-hook")])
        for d in ("dev", "proc", "sys"):
            self.mount("--bind", "/" + d, os.path.join(self.target, d))
        self.chroot("sh", "/tmp/openspace-hook")
        for m in ("sys", "proc", "dev"):
            self.r.run(["umount", "-lf", os.path.join(self.target, m)], check=False)
            self.mounts.remove(os.path.join(self.target, m))

    def configure(self):
        o, t = self.o, self.target
        fstab = f"# OpenSpace\nUUID={self.uuid}  /  ext4  errors=remount-ro  0  1\n"
        if o["boot"] == "efi":
            esp = self.o["esp"]
            esp_uuid = self.r.run(["blkid", "-s", "UUID", "-o", "value", esp], capture=True, dry_result="DRY-ESP").strip()
            fstab += f"UUID={esp_uuid}  /boot/efi  vfat  umask=0077  0  1\n"
        self.r.write(os.path.join(t, "etc/fstab"), fstab)
        host = o["hostname"]
        self.r.write(os.path.join(t, "etc/hostname"), host + "\n")
        self.r.write(os.path.join(t, "etc/hosts"), f"127.0.0.1\tlocalhost\n127.0.1.1\t{host}\n::1\tlocalhost ip6-localhost ip6-loopback\n")
        self.r.write(os.path.join(t, "etc/machine-id"), "")

        # the live session's helpers aren't wanted on an installed system
        self.chroot("sh", "-c", "pk=$(dpkg-query -W -f='${db:Status-Abbrev} ${Package}\\n' live-boot live-boot-initramfs-tools "
                                "live-config live-config-systemd live-tools 2>/dev/null | awk '/^ii/{print $2}'); "
                                "[ -z \"$pk\" ] || apt-get purge -y $pk", check=False)

        user = o["user"]
        groups = "sudo,video,audio,input,netdev,plugdev,render"
        self.chroot("sh", "-c", f"G=; for g in $(echo {groups} | tr , ' '); do getent group $g >/dev/null && G=$G,$g; done; "
                                f"useradd -m -s /bin/bash -c {shlex.quote(o.get('fullname') or user)} -G ${{G#,}} {shlex.quote(user)}")
        self.chroot("chpasswd", input=f"{user}:{o['password']}\n")
        self.r.log("  (password set)")

        self.step(78, "Building the initramfs")
        self.chroot("sh", "-c", "for d in /lib/modules/*; do v=${d##*/}; "
                                "[ -e /boot/vmlinuz-$v ] && update-initramfs -c -k $v || true; done; "
                                "cd / && for f in /boot/vmlinuz-*; do ln -sf boot/${f##*/} vmlinuz; done; "
                                "for f in /boot/initrd.img-*; do ln -sf boot/${f##*/} initrd.img; done")

    def bootloader(self):
        o = self.o
        if o["boot"] == "host-grub":
            entry = (
                "#!/bin/sh\n"
                "# Added by the OpenSpace installer. Delete this file and run update-grub to remove.\n"
                "exec tail -n +4 $0\n"
                "menuentry 'OpenSpace' --class openspace --class gnu-linux --class os {\n"
                "\tinsmod part_gpt\n\tinsmod part_msdos\n\tinsmod ext2\n"
                f"\tsearch --no-floppy --fs-uuid --set=root {self.uuid}\n"
                f"\tlinux /vmlinuz root=UUID={self.uuid} ro quiet splash\n"
                "\tinitrd /initrd.img\n"
                "}\n"
            )
            self.r.write(GRUB_SNIPPET, entry, mode=0o755)
            if o.get("show_menu"):
                self.r.run(["sh", "-c",
                            "f=/etc/default/grub; [ -f $f ] || exit 0; cp -n $f $f.before-openspace; "
                            "sed -i -e 's/^GRUB_TIMEOUT_STYLE=hidden/GRUB_TIMEOUT_STYLE=menu/' "
                            "-e 's/^GRUB_TIMEOUT=0$/GRUB_TIMEOUT=10/' $f"])
            info = host_info()
            mk = info["grub_mkconfig"]
            if mk and mk.endswith("update-grub"):
                self.r.run([mk])
            elif mk:
                self.r.run([mk, "-o", info["grub_cfg"] or "/boot/grub/grub.cfg"])
            elif self.r.dry:
                self.r.run(["update-grub"])
            else:
                raise InstallError("no grub-mkconfig found on this system")
        elif o["boot"] == "efi":
            esp, t = o["esp"], self.target
            self.r.mkdir(os.path.join(t, "boot/efi"))
            self.mount(esp, os.path.join(t, "boot/efi"))
            order = out(["efibootmgr"]) if shutil.which("efibootmgr") else ""
            old = re.search(r"BootOrder:\s*(\S+)", order)
            self.chroot("sh", "-c", "command -v grub-install >/dev/null || apt-get install -y grub-efi-amd64 efibootmgr os-prober")
            nvram = os.path.isdir("/sys/firmware/efi/efivars")
            self.chroot("grub-install", "--target=x86_64-efi", "--efi-directory=/boot/efi",
                        "--bootloader-id=OpenSpace", "--recheck", *([] if nvram else ["--no-nvram"]))
            self.chroot("sh", "-c", "f=/etc/default/grub; touch $f; "
                                    "grep -q '^GRUB_DISABLE_OS_PROBER' $f || echo 'GRUB_DISABLE_OS_PROBER=false' >> $f; "
                                    "grep -q '^GRUB_DISTRIBUTOR' $f || echo 'GRUB_DISTRIBUTOR=OpenSpace' >> $f; "
                                    "grep -q '^GRUB_TIMEOUT=' $f || echo 'GRUB_TIMEOUT=8' >> $f")
            self.chroot("grub-mkconfig", "-o", "/boot/grub/grub.cfg")
            # keep the current OS first in the firmware boot order, unless asked to make OpenSpace's
            # GRUB menu (which also lists Windows / other systems) the default
            if old and shutil.which("efibootmgr") and not o.get("efi_default"):
                new = re.search(r"BootOrder:\s*(\S+)", out(["efibootmgr"]))
                if new:
                    added = [b for b in new.group(1).split(",") if b not in old.group(1).split(",")]
                    self.r.run(["efibootmgr", "-o", ",".join(old.group(1).split(",") + added)], check=False)
        else:
            self.r.log("Skipping bootloader. Add this to your boot manager:\n"
                       f"  root=UUID={self.uuid}  kernel=/vmlinuz  initrd=/initrd.img")


def find_esp(prefer_disk=None):
    found = []
    for disk in lsblk():
        for p in _walk(disk):
            ptype = (p.get("parttype") or "").lower()
            if not ptype and p.get("type") == "part":  # no udev info: probe directly
                ptype = out(["blkid", "-p", "-o", "value", "-s", "PART_ENTRY_TYPE", p["path"]]).strip().lower()
            if ptype == ESP_GUID:
                found.append((disk.get("path"), p["path"]))
    for d, p in found:
        if d == prefer_disk:
            return p
    return found[0][1] if found else None


def validate(o):
    errs = []
    if missing_tools():
        errs.append("missing tools: " + ", ".join(missing_tools()) + " (install parted, e2fsprogs, util-linux)")
    if o["source"] == "iso" and not shutil.which("unsquashfs"):
        pass  # falls back to mounting the squashfs and copying
    if o["source"] == "iso" and not (o.get("iso") and (os.path.isfile(o["iso"]) or os.path.isdir(o["iso"]))):
        errs.append("choose an OpenSpace .iso file")
    t = o.get("target")
    if not t:
        errs.append("choose where to install")
    elif not t["ok"]:
        errs.append(f"{t['path']} can't be used: {t['why']}")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", o.get("user") or ""):
        errs.append("username: lowercase letters, digits, - and _ only")
    if o.get("user") in ("root", "space"):
        errs.append("pick a different username")
    if len(o.get("password") or "") < 4:
        errs.append("password must be at least 4 characters")
    if not re.fullmatch(r"[a-zA-Z0-9-]{1,63}", o.get("hostname") or ""):
        errs.append("hostname: letters, digits and - only")
    if o["boot"] == "efi" and not o.get("esp"):
        errs.append("no EFI system partition found (is this a UEFI machine?)")
    if o["boot"] == "host-grub" and not host_info()["has_host_grub"]:
        errs.append("this system has no GRUB to add an entry to — use 'own EFI bootloader'")
    return errs


# =========================================================================== #
# GUI (Tk, retro)
# =========================================================================== #
def gui(args):
    import tkinter as tk
    from tkinter import filedialog, ttk, font as tkfont

    BG, PANEL, PINK, CYAN, TXT, DIM, RED = "#0b0221", "#160733", "#ff3ec8", "#00f0ff", "#f3e9ff", "#8a7bb0", "#ff5c7a"
    root = tk.Tk()
    root.title("OpenSpace Installer")
    root.configure(bg=BG)
    root.geometry("900x640")
    root.minsize(820, 600)
    fams = set(tkfont.families())
    mono = next((f for f in ("VT323", "Terminus", "DejaVu Sans Mono", "Monospace", "Courier") if f in fams), "Courier")
    big = 22 if mono == "VT323" else 14
    F = (mono, big)
    FS = (mono, big - 4 if mono == "VT323" else 11)
    FH = (mono, big + 14 if mono == "VT323" else 24, "bold")

    st = ttk.Style()
    st.theme_use("clam")
    st.configure("Retro.Horizontal.TProgressbar", troughcolor=PANEL, background=PINK, bordercolor="#000",
                 lightcolor=PINK, darkcolor=PINK, thickness=22)

    info = host_info()
    state = {
        "source": "iso", "iso": args.iso or (LIVE_MEDIUM if os.path.isfile(LIVE_MEDIUM + "/live/filesystem.squashfs") else ""), "target": None, "boot": "host-grub" if info["has_host_grub"] else "efi",
        "esp": find_esp(), "user": "", "fullname": "", "password": "", "hostname": "openspace", "show_menu": True,
    }

    # --- frame chrome ------------------------------------------------------
    header = tk.Frame(root, bg=BG)
    header.pack(fill="x", padx=24, pady=(18, 0))
    tk.Label(header, text="◎ OPENSPACE", fg=PINK, bg=BG, font=FH).pack(side="left")
    tk.Label(header, text=f"INSTALLER v{VERSION}{'  [DRY RUN]' if args.dry_run else ''}", fg=CYAN, bg=BG, font=F).pack(side="left", padx=14, pady=(10, 0))
    stripes = tk.Canvas(root, height=14, bg=BG, highlightthickness=0)
    stripes.pack(fill="x", padx=24, pady=(6, 10))
    for i, c in enumerate((PINK, "#ff6c11", "#ffd319", CYAN)):
        stripes.create_rectangle(0, i * 3.5, 4000, i * 3.5 + 2, fill=c, width=0)

    body = tk.Frame(root, bg=BG)
    body.pack(fill="both", expand=True, padx=24)
    nav = tk.Frame(root, bg=BG)
    nav.pack(fill="x", padx=24, pady=16)

    def button(parent, text, cmd, primary=True):
        b = tk.Button(parent, text=text, command=cmd, font=F, relief="raised", bd=4, cursor="hand2",
                      bg=PINK if primary else PANEL, fg="#000" if primary else TXT,
                      activebackground=CYAN, activeforeground="#000", highlightthickness=0, padx=16, pady=2)
        return b

    def label(parent, text, fg=TXT, font=None, **kw):
        return tk.Label(parent, text=text, fg=fg, bg=parent["bg"], font=font or F, justify="left", anchor="w", **kw)

    def radio(parent, text, var, value, cmd=None, state_="normal"):
        return tk.Radiobutton(parent, text=text, variable=var, value=value, command=cmd, font=F, fg=TXT, bg=parent["bg"],
                              selectcolor=BG, activebackground=parent["bg"], activeforeground=CYAN, anchor="w",
                              highlightthickness=0, state=state_, disabledforeground=DIM, justify="left")

    def entry(parent, show=None, width=28):
        return tk.Entry(parent, font=F, bg=PANEL, fg=TXT, insertbackground=PINK, relief="flat",
                        highlightthickness=2, highlightbackground="#3a1f66", highlightcolor=CYAN, show=show, width=width)

    pages, cur = [], [0]
    btn_back = button(nav, "◀ BACK", lambda: go(-1), primary=False)
    btn_next = button(nav, "NEXT ▶", lambda: go(1))
    btn_back.pack(side="left")
    btn_next.pack(side="right")
    err = label(nav, "", fg=RED, font=FS)
    err.pack(side="left", padx=16)

    def go(d):
        err.config(text="")
        if d > 0 and pages[cur[0]].get("check"):
            msg = pages[cur[0]]["check"]()
            if msg:
                err.config(text=msg)
                return
        show(cur[0] + d)

    def show(i):
        for p in pages:
            p["frame"].pack_forget()
        cur[0] = i
        p = pages[i]
        p.get("enter", lambda: None)()
        p["frame"].pack(fill="both", expand=True)
        btn_back.config(state="normal" if 0 < i < len(pages) - 1 else "disabled")
        btn_next.config(text=p.get("next", "NEXT ▶"), state="normal" if p.get("next") != "" else "disabled")
        btn_next.pack_forget() if p.get("next") == "" else btn_next.pack(side="right")

    def page(**kw):
        f = tk.Frame(body, bg=BG)
        kw["frame"] = f
        pages.append(kw)
        return f

    # --- 1 welcome --------------------------------------------------------
    f = page()
    label(f, "WELCOME, ASTRONAUT.", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 8))
    label(f, "This installs OpenSpace NEXT TO your current system, so you can\n"
             "pick which one to boot. You don't need a USB stick and you don't\n"
             "have to reboot first.", wraplength=820).pack(anchor="w")
    box = tk.Frame(f, bg=PANEL, highlightbackground=PINK, highlightthickness=2)
    box.pack(fill="x", pady=18)
    for k, v in (("Running on", info["os"]), ("Firmware", "UEFI" if info["efi"] else "Legacy BIOS"),
                 ("Bootloader", "GRUB found" if info["has_host_grub"] else "no GRUB found"),
                 ("Privileges", "root ✓" if info["root"] else "NOT ROOT — restart with sudo / pkexec"),
                 ("Tools", "all present ✓" if not missing_tools() else "MISSING: " + " ".join(missing_tools()))):
        row = tk.Frame(box, bg=PANEL)
        row.pack(fill="x", padx=14, pady=2)
        label(row, f"{k:<12}", fg=DIM).pack(side="left")
        label(row, v, fg=RED if ("NOT ROOT" in v or "MISSING" in v) else TXT).pack(side="left")
    label(f, "⚠ Back up anything important first. Partitioning is never zero-risk.", fg="#ffd319", font=FS).pack(anchor="w")
    pages[-1]["check"] = lambda: None if (info["root"] or args.dry_run) else "Run this installer as root (sudo)."

    # --- 2 source ---------------------------------------------------------
    f = page()
    label(f, "WHERE DOES OPENSPACE COME FROM?", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 12))
    src = tk.StringVar(value=state["source"])
    radio(f, "From an OpenSpace ISO file  (fast, works offline)", src, "iso").pack(anchor="w")
    row = tk.Frame(f, bg=BG)
    row.pack(fill="x", padx=34, pady=6)
    iso_e = entry(row, width=48)
    iso_e.insert(0, state["iso"])
    iso_e.pack(side="left")

    def pick():
        p = filedialog.askopenfilename(title="Choose OpenSpace ISO", filetypes=[("ISO images", "*.iso"), ("All", "*")])
        if p:
            iso_e.delete(0, "end"); iso_e.insert(0, p); src.set("iso")
    button(row, "BROWSE", pick, primary=False).pack(side="left", padx=8)
    radio(f, f"Download over the network  (debootstrap Debian {DEBIAN_SUITE} + OpenSpace, slower)", src, "network",
          state_="normal" if shutil.which("debootstrap") else "disabled").pack(anchor="w", pady=(14, 0))
    if not shutil.which("debootstrap"):
        label(f, "      needs 'debootstrap' installed on this system", fg=DIM, font=FS).pack(anchor="w")

    def chk_src():
        state["source"], state["iso"] = src.get(), iso_e.get().strip()
        if state["source"] == "iso" and not (os.path.isfile(state["iso"]) or os.path.isdir(state["iso"])):
            return "Pick an existing .iso file (build one with ./build.sh)."
    pages[-1]["check"] = chk_src

    # --- 3 target ---------------------------------------------------------
    f = page()
    label(f, "WHERE SHOULD IT LIVE?", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 4))
    label(f, f"Pick unallocated free space (safest) or a spare partition (it will be ERASED). Needs {human(MIN_SIZE)}+.\n"
             "Tip: shrink a partition with GParted or Windows Disk Management first to make free space.",
          fg=DIM, font=FS, wraplength=840).pack(anchor="w", pady=(0, 8))
    lst = tk.Frame(f, bg=PANEL, highlightbackground="#3a1f66", highlightthickness=2)
    lst.pack(fill="both", expand=True)
    tgt = tk.IntVar(value=-1)
    cands = []
    warn_l = label(f, "", fg="#ffd319", font=FS)
    warn_l.pack(anchor="w", pady=4)

    def refresh():
        for w in lst.winfo_children():
            w.destroy()
        cands[:] = candidates()
        if not cands:
            label(lst, "  No disks found (is lsblk/parted installed? are you root?)", fg=DIM).pack(anchor="w", pady=8)
        for i, c in enumerate(cands):
            r = radio(lst, ("◆ " if c["kind"] == "free" else "▪ ") + c["label"], tgt, i,
                      cmd=lambda c=c: warn_l.config(text=("⚠ " + c["warn"]) if c["warn"] else ""),
                      state_="normal" if c["ok"] else "disabled")
            r.pack(anchor="w", padx=8, pady=1)
            if not c["ok"]:
                label(lst, f"      ✗ {c['why']}", fg=DIM, font=FS).pack(anchor="w", padx=8)
    btnrow = tk.Frame(f, bg=BG)
    btnrow.pack(fill="x")
    button(btnrow, "↻ RESCAN", refresh, primary=False).pack(side="left")

    def chk_tgt():
        i = tgt.get()
        if i < 0 or i >= len(cands) or not cands[i]["ok"]:
            return "Select a target."
        state["target"] = cands[i]
    pages[-1].update(check=chk_tgt, enter=lambda: refresh() if not cands else None)

    # --- 4 boot -----------------------------------------------------------
    f = page()
    label(f, "HOW DO YOU WANT TO BOOT IT?", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 12))
    boot = tk.StringVar(value=state["boot"])
    radio(f, "Add OpenSpace to my current GRUB menu  (recommended if you have Linux with GRUB)", boot, "host-grub",
          state_="normal" if info["has_host_grub"] else "disabled").pack(anchor="w")
    show_menu = tk.BooleanVar(value=True)
    tk.Checkbutton(f, text="Make sure the GRUB menu is visible at startup", variable=show_menu, font=FS, fg=TXT, bg=BG,
                   selectcolor=BG, activebackground=BG, highlightthickness=0).pack(anchor="w", padx=34)
    radio(f, "Install OpenSpace's own bootloader on the EFI partition\n(separate firmware boot entry; your current OS stays the default —\n pick OpenSpace from the boot menu key, usually F12 / F8 / Esc)",
          boot, "efi", state_="normal" if info["efi"] and state["esp"] else "disabled").pack(anchor="w", pady=(14, 0))
    if state["esp"]:
        label(f, f"      EFI partition: {state['esp']}", fg=DIM, font=FS).pack(anchor="w")
    radio(f, "Don't touch any bootloader (I'll set it up myself)", boot, "none").pack(anchor="w", pady=(14, 0))
    pages[-1]["check"] = lambda: state.update(boot=boot.get(), show_menu=show_menu.get()) or None

    # --- 5 user -----------------------------------------------------------
    f = page()
    label(f, "WHO'S FLYING?", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 12))
    grid = tk.Frame(f, bg=BG)
    grid.pack(anchor="w")
    fields = {}
    for i, (k, lab, show_) in enumerate((("fullname", "Your name", None), ("user", "Username", None),
                                         ("password", "Password", "•"), ("password2", "Repeat", "•"),
                                         ("hostname", "Computer name", None))):
        label(grid, lab).grid(row=i, column=0, sticky="w", pady=5, padx=(0, 18))
        e = entry(grid, show=show_)
        e.grid(row=i, column=1, sticky="w")
        fields[k] = e
    fields["hostname"].insert(0, "openspace")

    def chk_user():
        for k in ("fullname", "user", "password", "hostname"):
            state[k] = fields[k].get().strip() if k != "password" else fields[k].get()
        if not state["user"] and state["fullname"]:
            state["user"] = re.sub(r"[^a-z0-9]", "", state["fullname"].split()[0].lower())
            fields["user"].insert(0, state["user"])
        if fields["password"].get() != fields["password2"].get():
            return "Passwords don't match."
        errs = [e for e in validate(state) if any(w in e for w in ("username", "password", "hostname"))]
        return errs[0] if errs else None
    pages[-1]["check"] = chk_user

    # --- 6 summary --------------------------------------------------------
    f = page(next="INSTALL ▶")
    label(f, "READY FOR LAUNCH", fg=CYAN, font=FH).pack(anchor="w", pady=(10, 12))
    summ = label(f, "", wraplength=840)
    summ.pack(anchor="w")
    label(f, "\nType ERASE to confirm the target may be overwritten:", fg="#ffd319").pack(anchor="w")
    confirm = entry(f, width=12)
    confirm.pack(anchor="w", pady=4)

    def enter_summary():
        t = state["target"]
        what = (f"Create a NEW partition in {human(t['size'])} of free space on {t['disk']}" if t["kind"] == "free"
                else f"ERASE {t['path']} ({human(t['size'])}) and install there")
        boot_txt = {"host-grub": "Add an 'OpenSpace' entry to this system's GRUB menu",
                    "efi": f"Install OpenSpace GRUB to {state['esp']} (current OS stays default)",
                    "none": "Leave bootloaders alone"}[state["boot"]]
        summ.config(text=f"▸ {what}\n▸ Source: {state['iso'] if state['source'] == 'iso' else 'network (debootstrap)'}\n"
                         f"▸ {boot_txt}\n▸ User '{state['user']}' on computer '{state['hostname']}'")
        confirm.delete(0, "end")

    def chk_summary():
        if confirm.get().strip() != "ERASE":
            return "Type ERASE (in capitals) to continue."
        errs = validate(state)
        return errs[0] if errs else None
    pages[-1].update(enter=enter_summary, check=chk_summary)

    # --- 7 progress -------------------------------------------------------
    f = page(next="")
    plabel = label(f, "LAUNCHING…", fg=CYAN, font=FH)
    plabel.pack(anchor="w", pady=(10, 8))
    pbar = ttk.Progressbar(f, style="Retro.Horizontal.TProgressbar", maximum=100)
    pbar.pack(fill="x", pady=(0, 10))
    logw = tk.Text(f, bg="#05010f", fg="#7dff9a", insertbackground=PINK, font=FS, relief="flat", height=14,
                   highlightthickness=2, highlightbackground="#3a1f66")
    logw.pack(fill="both", expand=True)
    q = queue.Queue()

    def pump():
        try:
            while True:
                kind, a, b = q.get_nowait()
                if kind == "log":
                    logw.insert("end", a + "\n"); logw.see("end")
                elif kind == "pct":
                    pbar["value"] = a; plabel.config(text=b.upper())
                elif kind == "done":
                    show(len(pages) - 1) if a else plabel.config(text="INSTALL FAILED — see log", fg=RED)
                    if not a:
                        btn_back.config(state="normal")
        except queue.Empty:
            pass
        root.after(80, pump)

    def worker():
        runner = Runner(dry=args.dry_run, log=lambda m: q.put(("log", m, None)))
        try:
            Installer(state, runner, progress=lambda p, m: q.put(("pct", p, m))).install()
            q.put(("done", True, None))
        except Exception as e:  # noqa: BLE001 - shown to the user
            q.put(("log", f"\n!! {e}\n" + traceback.format_exc(), None))
            q.put(("done", False, None))

    def start():
        threading.Thread(target=worker, daemon=True).start()
    pages[-1]["enter"] = lambda: root.after(300, start)

    # --- 8 done -----------------------------------------------------------
    f = page(next="")
    label(f, "INSTALL COMPLETE ★", fg=PINK, font=FH).pack(anchor="w", pady=(10, 12))
    label(f, "Reboot and choose OpenSpace from the boot menu.\n\n"
             "• GRUB entry mode: pick 'OpenSpace' in the GRUB menu.\n"
             "• EFI mode: press your firmware boot-menu key (F12 / F8 / F11 / Esc)\n"
             "  and choose 'OpenSpace'.\n\n"
             "To uninstall later: delete the partition, and remove /etc/grub.d/42_openspace\n"
             "(then run update-grub) or the OpenSpace EFI entry (efibootmgr).", wraplength=840).pack(anchor="w")
    row = tk.Frame(f, bg=BG)
    row.pack(anchor="w", pady=20)
    button(row, "REBOOT NOW", lambda: subprocess.Popen(["systemctl", "reboot"]) if not args.dry_run else None).pack(side="left")
    button(row, "QUIT", root.destroy, primary=False).pack(side="left", padx=12)

    show(0)
    pump()
    root.mainloop()


# =========================================================================== #
# CLI
# =========================================================================== #
def cli(args):
    info = host_info()
    print(f"\033[95m◎ OPENSPACE INSTALLER {VERSION}\033[0m{'  [DRY RUN]' if args.dry_run else ''}")
    print(f"  host: {info['os']}  firmware: {'UEFI' if info['efi'] else 'BIOS'}  grub: {'yes' if info['has_host_grub'] else 'no'}\n")
    if not info["root"] and not args.dry_run:
        sys.exit("Run as root (sudo), or add --dry-run to just see what would happen.")

    o = {"source": "network" if args.network else "iso", "iso": args.iso, "hostname": args.hostname,
         "user": args.user, "fullname": args.user, "password": None, "show_menu": not args.keep_grub_menu,
         "esp": args.esp or find_esp(), "boot": args.boot or ("host-grub" if info["has_host_grub"] else "efi")}

    cands = candidates()
    if args.target:
        m = re.fullmatch(r"(/dev/\S+?):free(?::(\d+))?", args.target)
        if m:
            frees = [c for c in cands if c["kind"] == "free" and c["disk"] == m.group(1)]
            o["target"] = frees[int(m.group(2) or 0)] if len(frees) > int(m.group(2) or 0) else None
        else:
            o["target"] = next((c for c in cands if c["kind"] == "partition" and c["path"] == args.target), None)
        if not o["target"] and args.dry_run:  # let people preview the plan on any machine
            o["target"] = {"kind": "partition", "path": args.target, "disk": args.target, "size": MIN_SIZE, "ok": True, "why": "", "warn": ""}
        if not o["target"]:
            sys.exit(f"target {args.target} not found or not usable. Candidates:\n" +
                     "\n".join(f"  {'✓' if c['ok'] else '✗'} {c['label']} {c['why']}" for c in cands))
    else:
        print("Where should OpenSpace go?")
        for i, c in enumerate(cands):
            print(f"  [{i}] {'✓' if c['ok'] else '✗'} {c['label']}" + (f"  — {c['why']}" if c["why"] else ""))
        if not any(c["ok"] for c in cands):
            sys.exit("\nNo usable target. Make ≥10 GiB of free space (e.g. shrink a partition with GParted) and retry.")
        o["target"] = cands[int(input("> number: "))]
    if o["source"] == "iso" and not o["iso"] and os.path.isfile(LIVE_MEDIUM + "/live/filesystem.squashfs"):
        o["iso"] = LIVE_MEDIUM
    if o["source"] == "iso" and not o["iso"] and not args.dry_run:
        o["iso"] = input("Path to OpenSpace ISO: ").strip()
    if not o["user"]:
        o["user"] = input("Username: ").strip()
        o["fullname"] = o["user"]
    pw = os.environ.get("OPENSPACE_PASSWORD")
    if not pw and args.dry_run:
        pw = "dry-run"
    while not pw:
        a, b = getpass.getpass("Password: "), getpass.getpass("Repeat: ")
        pw = a if a == b else print("Passwords don't match.")
    o["password"] = pw

    errs = validate(o)
    if args.dry_run:
        # allow previewing the plan on any machine (no ISO, no GRUB, no ESP needed)
        errs = [e for e in errs if not any(w in e for w in ("iso", "GRUB", "EFI", "missing tools"))]
        o["esp"] = o["esp"] or "/dev/ESP"
        o["iso"] = o["iso"] or "/path/to/openspace.iso"
    if errs:
        sys.exit("✗ " + "\n✗ ".join(errs))
    t = o["target"]
    print(f"\nTarget: {t['label'] if 'label' in t else t['path']}")
    if t.get("warn"):
        print(f"\033[93m⚠ {t['warn']}\033[0m")
    if not args.yes and not args.dry_run:
        if input('Type ERASE to continue: ').strip() != "ERASE":
            sys.exit("Aborted.")
    runner = Runner(dry=args.dry_run, log=print)
    try:
        Installer(o, runner, progress=lambda p, m: None).install()
    except InstallError as e:
        sys.exit(f"\n\033[91m✗ Install failed:\033[0m {e}")
    print("\n\033[95m★ Done.\033[0m Reboot and pick OpenSpace from the boot menu.")


# =========================================================================== #
# autoinstall: second half of an install started from Windows
# =========================================================================== #
SETUP_LABEL = "OpenSpace Setup"


def _efi_entries():
    """{label: bootnum} from efibootmgr."""
    ents = {}
    for line in out(["efibootmgr"]).splitlines():
        m = re.match(r"Boot([0-9A-Fa-f]{4})\*?\s+(.+?)(\t|\s{2,}|$)", line)
        if m:
            ents[m.group(2).strip()] = m.group(1)
    return ents


def find_by_partuuid(guid):
    """Fallback when udev hasn't made /dev/disk/by-partuuid: probe the GPT entries directly."""
    for d in lsblk():
        for p in _walk(d):
            if p.get("type") == "part":
                u = out(["blkid", "-p", "-o", "value", "-s", "PART_ENTRY_UUID", p["path"]]).strip().lower()
                if u == guid:
                    return p["path"]
    return None


def autoinstall(cfg_path, medium, dry=False):
    """
    Run at boot (openspace-autoinstall.service, on tty1) when the machine was
    prepared by OpenSpace-Setup on Windows. Windows already shrank C: and made
    two partitions: a FAT32 staging partition (this live system) and an empty
    one for OpenSpace, whose GPT partition GUID is in install.json.
    """
    P, C, Y, R, Z = "\033[95m", "\033[96m", "\033[93m", "\033[91m", "\033[0m"
    print("\033[2J\033[H" + P + r"""
     ___                   ___
    / _ \ _ __  ___ _ _   / __|_ __  __ _ __ ___
   | (_) | '_ \/ -_) ' \  \__ \ '_ \/ _` / _/ -_)
    \___/| .__/\___|_||_| |___/ .__/\__,_\__\___|
         |_|                  |_|""" + Z + C + "   finishing your install\n" + Z)
    try:
        cfg = json.load(open(cfg_path))
    except (OSError, ValueError) as e:
        print(f"{R}Can't read {cfg_path}: {e}{Z}")
        return 1

    # the partition Windows prepared, by its unique GPT GUID
    guid = cfg["partuuid"].strip("{}").lower()
    link = f"/dev/disk/by-partuuid/{guid}"
    for _ in range(50):
        if os.path.exists(link) or dry:
            break
        time.sleep(0.2)
    part = os.path.realpath(link) if os.path.exists(link) else find_by_partuuid(guid) or (link if dry else None)
    if not part:
        print(f"{R}The partition prepared by Windows ({guid}) was not found.{Z}")
        return 1
    info = next((p for d in lsblk() for p in _walk(d) if p.get("path") == part), {})
    if mountpoints(info):
        print(f"{R}{part} is mounted — refusing to touch it.{Z}")
        return 1
    if info.get("fstype") and info.get("fstype") != "ext4":
        print(f"{R}{part} unexpectedly contains a {info.get('fstype')} filesystem — refusing to erase it.{Z}")
        return 1
    disk = "/dev/" + (info.get("pkname") or out(["lsblk", "-ndo", "PKNAME", part]).strip())
    size = int(info.get("size") or MIN_SIZE)
    print(f"  Installing to {C}{part}{Z} ({human(size)}), prepared by Windows.")
    print(f"  User {C}{cfg['user']}{Z} on computer {C}{cfg.get('hostname', 'openspace')}{Z}\n")

    pw = os.environ.get("OPENSPACE_PASSWORD")
    while not pw:
        a = getpass.getpass(f"  Choose a password for {cfg['user']}: ")
        b = getpass.getpass("  Type it again: ")
        if a != b:
            print(f"  {Y}They don't match, try again.{Z}")
        elif len(a) < 4:
            print(f"  {Y}At least 4 characters please.{Z}")
        else:
            pw = a

    o = {
        "source": "iso", "iso": medium,
        "target": {"kind": "partition", "path": part, "disk": disk, "size": size, "ok": True, "why": "", "warn": ""},
        "boot": "efi", "esp": find_esp(prefer_disk=disk),
        "efi_default": bool(cfg.get("openspace_default", True)),
        "set_linux_type": True,
        "user": cfg["user"], "fullname": cfg.get("fullname") or cfg["user"],
        "hostname": cfg.get("hostname", "openspace"), "password": pw,
    }
    errs = [e for e in validate(o) if not (dry and ("missing tools" in e or "EFI" in e))]
    if errs:
        print(R + "\n".join("  ✗ " + e for e in errs) + Z)
        return 1

    def bar(pct, msg):
        n = int(pct / 100 * 40)
        print(f"\n{P}[{'█' * n}{'·' * (40 - n)}]{Z} {pct:3d}%  {C}{msg}{Z}")

    runner = Runner(dry=dry, log=lambda m: print("  " + m if not m.startswith("\n") else m))
    try:
        Installer(o, runner, progress=bar).install()
    except InstallError as e:
        print(f"\n{R}✗ Install failed: {e}{Z}\n")
        print("  Nothing on your Windows partition was changed. Restarting goes back to Windows;")
        print("  from there OpenSpace-Setup can remove the prepared partitions.")
        return 1

    # tidy up the one-shot setup boot entry, then boot straight into the new system
    ents = _efi_entries()
    if SETUP_LABEL in ents:
        runner.run(["efibootmgr", "-b", ents[SETUP_LABEL], "-B"], check=False)
    esp = o["esp"]
    if esp:
        mnt = tempfile.mkdtemp(prefix="openspace-esp-") if not dry else "/tmp/esp"
        runner.run(["mount", esp, mnt], check=False)
        runner.run(["rm", "-rf", os.path.join(mnt, "EFI", "OpenSpaceSetup")], check=False)
        runner.run(["umount", mnt], check=False)
    if "OpenSpace" in ents or "OpenSpace" in _efi_entries():
        runner.run(["efibootmgr", "-n", _efi_entries().get("OpenSpace", "0000")], check=False)
    print(f"\n{P}★ OpenSpace is installed.{Z} Rebooting into it in 10 seconds…")
    print("  (Next time, pick Windows or OpenSpace from the boot menu.)")
    if not dry:
        time.sleep(10)
        subprocess.run(["systemctl", "reboot"])
    return 0


def main():
    ap = argparse.ArgumentParser(description="Install OpenSpace alongside your current OS (dual boot).")
    ap.add_argument("--cli", action="store_true", help="text mode instead of the GUI")
    ap.add_argument("--dry-run", action="store_true", help="print every step without changing anything")
    ap.add_argument("--iso", help="OpenSpace ISO to install from")
    ap.add_argument("--network", action="store_true", help="install via debootstrap instead of an ISO")
    ap.add_argument("--target", help="partition (/dev/sdb3) or free space (/dev/sdb:free[:N]) — CLI mode")
    ap.add_argument("--boot", choices=["host-grub", "efi", "none"], help="bootloader mode")
    ap.add_argument("--esp", help="EFI system partition (auto-detected)")
    ap.add_argument("--user", help="username to create")
    ap.add_argument("--hostname", default="openspace")
    ap.add_argument("--keep-grub-menu", action="store_true", help="don't un-hide a hidden GRUB menu")
    ap.add_argument("--yes", action="store_true", help="don't ask for ERASE confirmation (CLI)")
    ap.add_argument("--list", action="store_true", help="list install targets and exit")
    ap.add_argument("--autoinstall", metavar="JSON", help="finish an install prepared by OpenSpace-Setup on Windows")
    ap.add_argument("--medium", default=LIVE_MEDIUM, help="live medium holding live/filesystem.squashfs (autoinstall)")
    ap.add_argument("--version", action="version", version=VERSION)
    args = ap.parse_args()

    if sys.platform != "linux":
        sys.exit("The OpenSpace installer runs on Linux. On Windows/macOS, write the ISO to a USB stick instead.")
    if args.autoinstall:
        sys.exit(autoinstall(args.autoinstall, args.medium, dry=args.dry_run))
    if args.list:
        for c in candidates():
            print(f"{'✓' if c['ok'] else '✗'} {c['label']}" + (f"  — {c['why']}" if c["why"] else ""))
        return
    if args.cli or args.target or not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        return cli(args)
    if os.geteuid() != 0 and not args.dry_run and shutil.which("pkexec"):
        env = [f"{k}={os.environ[k]}" for k in ("DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR") if k in os.environ]
        os.execvp("pkexec", ["pkexec", "env", *env, sys.executable, os.path.abspath(__file__), *sys.argv[1:]])
    try:
        gui(args)
    except ImportError:
        print("Tkinter not available (apt install python3-tk) — falling back to text mode.\n")
        cli(args)


if __name__ == "__main__":
    main()
