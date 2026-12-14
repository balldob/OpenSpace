#!/usr/bin/env python3
"""
OpenSpace shell server.

Serves the 3D desktop (HTML/JS) and a tiny local API the desktop uses to talk
to the real system: system stats, files, a command runner for the in-space
terminal, native app launching (from .desktop files) and power actions.

Only binds to 127.0.0.1. Every /api request must carry the `X-OpenSpace`
header (which a cross-origin page cannot send without a CORS preflight that
we never approve) and a Host header of localhost, so random websites and
DNS-rebinding tricks can't drive it.
"""

import argparse
import configparser
import glob
import json
import mimetypes
import os
import platform
import pwd
import shlex
import shutil
import socket
import subprocess
import sys
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

VERSION = "1.0.0"
SHELL_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
HOME = os.path.expanduser("~")
MAX_READ = 512 * 1024
EXEC_TIMEOUT = 30

mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")


# --------------------------------------------------------------------------- #
# system info
# --------------------------------------------------------------------------- #
_last_cpu = None


def _read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def cpu_percent():
    global _last_cpu
    line = _read("/proc/stat").splitlines()[0:1]
    if not line:
        return 0.0
    vals = [int(v) for v in line[0].split()[1:]]
    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
    total = sum(vals)
    prev, _last_cpu = _last_cpu, (idle, total)
    if not prev:
        return 0.0
    didle, dtotal = idle - prev[0], total - prev[1]
    return round(100.0 * (1 - didle / dtotal), 1) if dtotal else 0.0


def meminfo():
    info = {}
    for line in _read("/proc/meminfo").splitlines():
        k, _, v = line.partition(":")
        info[k] = int(v.split()[0]) * 1024 if v.strip() else 0
    total = info.get("MemTotal", 0)
    avail = info.get("MemAvailable", info.get("MemFree", 0))
    return {"total": total, "used": total - avail}


def os_name():
    for line in _read("/etc/os-release").splitlines():
        if line.startswith("PRETTY_NAME="):
            return line.split("=", 1)[1].strip('"')
    return platform.system()


def sysinfo():
    up = float((_read("/proc/uptime") or "0").split()[0])
    du = shutil.disk_usage("/")
    load = (_read("/proc/loadavg") or "0 0 0").split()[:3]
    return {
        "hostname": socket.gethostname(),
        "user": pwd.getpwuid(os.getuid()).pw_name,
        "os": os_name(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "cpu": cpu_percent(),
        "cpus": os.cpu_count(),
        "load": [float(x) for x in load],
        "mem": meminfo(),
        "disk": {"total": du.total, "used": du.used},
        "uptime": up,
        "time": time.time(),
    }


# --------------------------------------------------------------------------- #
# native apps (freedesktop .desktop files)
# --------------------------------------------------------------------------- #
APP_DIRS = [
    "/usr/share/applications",
    "/usr/local/share/applications",
    os.path.join(HOME, ".local/share/applications"),
]


def list_native_apps():
    apps = {}
    for d in APP_DIRS:
        for path in sorted(glob.glob(os.path.join(d, "*.desktop"))):
            cp = configparser.ConfigParser(interpolation=None, strict=False)
            try:
                cp.read(path, encoding="utf-8")
            except (configparser.Error, UnicodeDecodeError):
                continue
            if "Desktop Entry" not in cp:
                continue
            e = cp["Desktop Entry"]
            if e.get("Type", "Application") != "Application":
                continue
            if e.get("NoDisplay", "false").lower() == "true":
                continue
            if e.get("Hidden", "false").lower() == "true":
                continue
            if not e.get("Exec"):
                continue
            app_id = os.path.basename(path)
            apps[app_id] = {
                "id": app_id,
                "name": e.get("Name", app_id),
                "comment": e.get("Comment", ""),
                "exec": e.get("Exec"),
                "terminal": e.get("Terminal", "false").lower() == "true",
                "categories": [c for c in e.get("Categories", "").split(";") if c],
            }
    return sorted(apps.values(), key=lambda a: a["name"].lower())


def launch_native(app_id):
    for app in list_native_apps():
        if app["id"] == app_id:
            args = [a for a in shlex.split(app["exec"]) if not (len(a) == 2 and a[0] == "%")]
            if app["terminal"]:
                term = shutil.which("foot") or shutil.which("x-terminal-emulator")
                if term:
                    args = [term, "-e"] + args
            subprocess.Popen(
                args, cwd=HOME, start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            return True
    return False


# --------------------------------------------------------------------------- #
# terminal command runner
# --------------------------------------------------------------------------- #
CWD_MARK = "\x00__OPENSPACE_CWD__:"


def run_command(cmd, cwd):
    if not os.path.isdir(cwd):
        cwd = HOME
    script = f'{cmd}\n__rc=$?\nprintf "{CWD_MARK.encode("unicode_escape").decode()}%s" "$PWD"\nexit $__rc\n'
    env = dict(os.environ, TERM="dumb", COLUMNS="100", PAGER="cat", GIT_PAGER="cat")
    try:
        p = subprocess.run(
            ["bash", "-c", script], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=EXEC_TIMEOUT,
        )
        out = p.stdout.decode("utf-8", "replace")
        err = p.stderr.decode("utf-8", "replace")
        code = p.returncode
    except subprocess.TimeoutExpired as e:
        out = (e.stdout or b"").decode("utf-8", "replace")
        err = f"openspace: command timed out after {EXEC_TIMEOUT}s\n"
        code = 124
    new_cwd = cwd
    if CWD_MARK in out:
        out, _, new_cwd = out.rpartition(CWD_MARK)
    return {"stdout": out, "stderr": err, "code": code, "cwd": new_cwd}


# --------------------------------------------------------------------------- #
# files
# --------------------------------------------------------------------------- #
def list_dir(path):
    path = os.path.abspath(os.path.expanduser(path or HOME))
    entries = []
    with os.scandir(path) as it:
        for e in it:
            try:
                st = e.stat()
                is_dir = e.is_dir()
            except OSError:
                continue
            entries.append({
                "name": e.name,
                "dir": is_dir,
                "size": 0 if is_dir else st.st_size,
                "mtime": st.st_mtime,
                "hidden": e.name.startswith("."),
            })
    entries.sort(key=lambda x: (not x["dir"], x["name"].lower()))
    return {"path": path, "parent": os.path.dirname(path) if path != "/" else None, "entries": entries}


def read_file(path):
    path = os.path.abspath(os.path.expanduser(path))
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        data = f.read(MAX_READ)
    if b"\x00" in data[:4096]:
        return {"path": path, "binary": True, "size": size, "content": ""}
    return {"path": path, "binary": False, "size": size, "truncated": size > MAX_READ,
            "content": data.decode("utf-8", "replace")}


def write_file(path, content):
    path = os.path.abspath(os.path.expanduser(path))
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return {"path": path, "size": os.path.getsize(path)}


# --------------------------------------------------------------------------- #
# Wi-Fi (NetworkManager via nmcli)
# --------------------------------------------------------------------------- #
def _nmcli_split(line):
    """Split nmcli -t output on ':' while honouring '\\:' escapes."""
    out, cur, esc = [], "", False
    for ch in line:
        if esc:
            cur += ch
            esc = False
        elif ch == "\\":
            esc = True
        elif ch == ":":
            out.append(cur)
            cur = ""
        else:
            cur += ch
    out.append(cur)
    return out


def wifi_list():
    if not shutil.which("nmcli"):
        raise OSError("NetworkManager (nmcli) is not installed")
    radio = subprocess.run(["nmcli", "-t", "radio", "wifi"], capture_output=True, text=True).stdout.strip()
    p = subprocess.run(["nmcli", "-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "device", "wifi", "list", "--rescan", "auto"],
                       capture_output=True, text=True, timeout=20)
    nets = {}
    for line in p.stdout.splitlines():
        f = _nmcli_split(line)
        if len(f) < 4 or not f[1]:
            continue
        ssid, sig = f[1], int(f[2] or 0)
        n = {"ssid": ssid, "signal": sig, "secure": f[3] not in ("", "--"), "active": f[0] == "*"}
        if ssid not in nets or n["active"] or sig > nets[ssid]["signal"]:
            nets[ssid] = n
    return {"radio": radio == "enabled", "networks": sorted(nets.values(), key=lambda n: (not n["active"], -n["signal"]))}


def wifi_connect(ssid, password):
    args = ["nmcli", "--wait", "40", "device", "wifi", "connect", ssid]
    if password:
        args += ["password", password]
    p = subprocess.run(args, capture_output=True, text=True, timeout=50)
    if p.returncode != 0:
        raise OSError((p.stderr or p.stdout).strip().replace("Error: ", "") or "connection failed")
    return {"ok": True}


# --------------------------------------------------------------------------- #
# power
# --------------------------------------------------------------------------- #
POWER = {
    "poweroff": ["systemctl", "poweroff"],
    "reboot": ["systemctl", "reboot"],
    "suspend": ["systemctl", "suspend"],
    "logout": ["swaymsg", "exit"],
}


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
class Handler(SimpleHTTPRequestHandler):
    server_version = f"OpenSpace/{VERSION}"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=SHELL_ROOT, **kw)

    def log_message(self, fmt, *args):
        if self.server.verbose:
            super().log_message(fmt, *args)

    # -- helpers ------------------------------------------------------------
    def _json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _allowed(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost"):
            return False
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).hostname not in ("127.0.0.1", "localhost"):
            return False
        return self.headers.get("X-OpenSpace") == "1"

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 4 * 1024 * 1024:
            raise ValueError("body too large")
        return json.loads(self.rfile.read(n) or b"{}")

    # -- routing ------------------------------------------------------------
    def do_GET(self):
        url = urlparse(self.path)
        if not url.path.startswith("/api/"):
            if url.path.startswith("/server/"):
                return self.send_error(HTTPStatus.NOT_FOUND)
            return super().do_GET()
        if not self._allowed():
            return self._json({"error": "forbidden"}, 403)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        try:
            if url.path == "/api/ping":
                return self._json({"ok": True, "version": VERSION, "home": HOME})
            if url.path == "/api/sys":
                return self._json(sysinfo())
            if url.path == "/api/apps":
                return self._json(list_native_apps())
            if url.path == "/api/fs":
                return self._json(list_dir(q.get("path")))
            if url.path == "/api/read":
                return self._json(read_file(q["path"]))
            if url.path == "/api/wifi":
                return self._json(wifi_list())
        except (OSError, KeyError, ValueError, subprocess.TimeoutExpired) as e:
            return self._json({"error": str(e)}, 400)
        self._json({"error": "not found"}, 404)

    def do_POST(self):
        url = urlparse(self.path)
        if not self._allowed():
            return self._json({"error": "forbidden"}, 403)
        try:
            body = self._body()
            if url.path == "/api/exec":
                return self._json(run_command(str(body.get("cmd", "")), str(body.get("cwd") or HOME)))
            if url.path == "/api/write":
                return self._json(write_file(body["path"], body.get("content", "")))
            if url.path == "/api/launch":
                ok = launch_native(str(body.get("id", "")))
                return self._json({"ok": ok}, 200 if ok else 404)
            if url.path == "/api/wifi/connect":
                return self._json(wifi_connect(str(body.get("ssid", "")), str(body.get("password", ""))))
            if url.path == "/api/wifi/radio":
                subprocess.run(["nmcli", "radio", "wifi", "on" if body.get("on") else "off"], timeout=10)
                return self._json({"ok": True})
            if url.path == "/api/power":
                cmd = POWER.get(body.get("action"))
                if not cmd:
                    return self._json({"error": "unknown action"}, 400)
                subprocess.Popen(cmd, start_new_session=True)
                return self._json({"ok": True})
        except (OSError, KeyError, ValueError, subprocess.TimeoutExpired) as e:
            return self._json({"error": str(e)}, 400)
        self._json({"error": "not found"}, 404)


def main():
    ap = argparse.ArgumentParser(description="OpenSpace 3D shell server")
    ap.add_argument("--port", type=int, default=int(os.environ.get("OPENSPACE_PORT", 7777)))
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    srv.daemon_threads = True
    srv.verbose = args.verbose
    print(f"OpenSpace shell on http://127.0.0.1:{args.port}/", file=sys.stderr, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
