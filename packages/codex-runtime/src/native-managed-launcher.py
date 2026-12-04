"""Socket-activated launcher for one fcc task. Its privileged interface has no path or command arguments."""
import errno
import os
from pathlib import Path
import pwd
import re
import select
import socket
import struct
import subprocess
import sys
import uuid


BASE = Path("/run/qizhi-native-fcc")
ROOT = Path("/usr/local/lib/qizhi-native-fcc/root")


def relay(path, header):
    with socket.socket(socket.AF_UNIX) as stream:
        stream.connect(path)
        stream.sendall(header.encode() + b"\n")
        readers = [stream, 0]
        while True:
            for source in select.select(readers, [], [])[0]:
                if source == 0:
                    data = os.read(0, 65536)
                    if data:
                        stream.sendall(data)
                    else:
                        readers.remove(0)
                        stream.shutdown(socket.SHUT_WR)
                else:
                    data = stream.recv(65536)
                    if not data:
                        return
                    sys.stdout.buffer.write(data)
                    sys.stdout.buffer.flush()


def peer_uid(sock):
    return struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]


def make_area(stage, gid):
    # Only root can replace these mount sources. Sticky, root-owned parents allow
    # the controller to create its own files, including transaction-library temporary files.
    for path, mode in [(stage, 0o700), (stage/"work", 0o1770), (stage/"work/inputs", 0o770),
                       (stage/"work/.agents", 0o770), (stage/"private", 0o770)]:
        path.mkdir(mode=0o700)
        os.chown(path, 0, gid)
        path.chmod(mode)


def mount_id(fd):
    for line in Path("/proc/self/fdinfo/" + str(fd)).read_text().splitlines():
        if line.startswith("mnt_id:"):
            return int(line.split()[1])
    raise RuntimeError("mount identity unavailable")


def empty(fd, keep=()):
    for name in os.listdir(fd):
        if name in keep:
            continue
        try:
            child = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
        except OSError as exc:
            if exc.errno not in (errno.ENOTDIR, errno.ELOOP):
                raise
            os.unlink(name, dir_fd=fd)
            continue
        try:
            if mount_id(fd) != mount_id(child):
                raise RuntimeError("unexpected nested mount")
            empty(child)
        finally:
            os.close(child)
        os.rmdir(name, dir_fd=fd)


def clean_area(stage, user):
    # Never traverse job-created files as root. The privileged parent removes only
    # the five fixed empty directories which the unprivileged worker cannot replace.
    folders = [(stage/"work/inputs", ()), (stage/"work/.agents", ()), (stage/"private", ()),
               (stage/"work", ("inputs", ".agents")), (stage, ("work", "private"))]
    child = os.fork()
    if child == 0:
        try:
            os.setgroups([])
            os.setgid(user.pw_gid)
            os.setuid(user.pw_uid)
            for path, keep in folders:
                fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    empty(fd, keep)
                finally:
                    os.close(fd)
        except Exception:
            os._exit(1)
        os._exit(0)
    if os.waitpid(child, 0)[1]:
        raise RuntimeError("private task cleanup failed")
    for path, _ in folders:
        path.rmdir()


def trusted_path(path):
    resolved = Path(path).resolve(strict=True)
    if any(item.stat().st_uid != 0 or item.stat().st_mode & 0o022 for item in [resolved, *resolved.parents]):
        raise RuntimeError("system runtime path must be controlled by root")
    return resolved


def service_args(stage, instance, user, vendor, node):
    owner = Path("/proc/self/cgroup").read_text().strip().rsplit("/", 1)[-1]
    if not re.fullmatch(r"qizhi-native-fcc@[a-zA-Z0-9_.:\\x-]+\.service", owner):
        raise RuntimeError("launcher must run in its fixed socket-activated unit")
    readonly = ["/usr/bin", "/usr/lib", "/usr/lib64", str(vendor) + ":/opt/codex",
                str(node) + ":/usr/local/bin/node", str(Path("/etc/resolv.conf").resolve()) + ":/etc/resolv.conf",
                str(stage/"work/inputs") + ":/work/inputs", str(stage/"work/.agents") + ":/work/.agents"]
    for path in ["/etc/ssl/certs", "/etc/fonts", "/usr/share/fonts", "/usr/share/fontconfig",
                 "/usr/share/ca-certificates", "/usr/share/mime", "/usr/share/zoneinfo", "/usr/share/locale", "/usr/share/git-core"]:
        if Path(path).is_dir():
            readonly.append(path)
    props = ["User=" + str(user.pw_uid), "Group=" + str(user.pw_gid), "RootDirectory=" + str(ROOT),
             "BindsTo=" + owner, "After=" + owner, "PrivateUsers=yes", "PrivatePIDs=yes", "PrivateMounts=yes",
             "PrivateDevices=yes", "ProtectKernelTunables=yes", "ProtectKernelLogs=yes", "ProtectKernelModules=yes",
             "ProtectControlGroups=yes", "ProtectProc=invisible", "ProtectSystem=strict", "NoNewPrivileges=yes",
             "CapabilityBoundingSet=", "UMask=0077", "WorkingDirectory=/work", "ExitType=cgroup", "KillMode=control-group",
             "TemporaryFileSystem=/tmp:rw,nodev,nosuid,mode=1777", "BindReadOnlyPaths=" + " ".join(readonly),
             "BindPaths=" + str(stage/"work") + ":/work " + str(stage/"private") + ":/private",
             "RuntimeMaxSec=6h", "TimeoutStopSec=3s"]
    args = ["/usr/bin/systemd-run", "--quiet", "--collect", "--pipe", "--wait", "--service-type=exec", "--unit=" + instance]
    for prop in props:
        args.extend(["-p", prop])
    return args + ["--", "/usr/local/bin/node", "/entry.cjs"]


def serve(control, vendor_path, node_path):
    user = pwd.getpwnam("fcc")
    if os.getuid() != 0 or peer_uid(control) != user.pw_uid:
        raise RuntimeError("unexpected peer")
    vendor, node = trusted_path(vendor_path), trusted_path(node_path)
    trusted_path(ROOT/"entry.cjs")
    trusted_path(BASE)
    key = uuid.uuid4().hex
    stage, unit = BASE/("job-" + key), "qizhi-codex-" + key + ".service"
    make_area(stage, user.pw_gid)
    path = stage/"app.sock"
    process = None
    def stop():
        nonlocal process
        if process is not None:
            if process.poll() is None:
                action = subprocess.run(["/usr/bin/systemctl", "stop", unit], stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, timeout=12)
                if action.returncode and process.poll() is None:
                    # The client may have connected immediately before PID 1 registered the new unit.
                    process.wait(timeout=5)
            process.wait(timeout=10)
            process = None
    with socket.socket(socket.AF_UNIX) as listener:
        try:
            listener.bind(str(path))
            os.chown(path, 0, user.pw_gid)
            path.chmod(0o660)
            listener.listen(1)
            stage.chmod(0o1770)
            control.sendall(stage.name.encode() + b"\n")
            readers = [control, listener]
            while True:
                ready = select.select(readers, [], [], 6*3600 if process else 120)[0]
                if not ready:
                    break
                if control in ready:
                    control.settimeout(5)
                    line = bytearray()
                    while len(line) < 16 and not line.endswith(b"\n"):
                        part = control.recv(1)
                        if not part:
                            break
                        line.extend(part)
                    if line == b"stop\n":
                        stop()
                        readers = [control]
                        control.sendall(b"stopped\n")
                    elif line == b"release\n":
                        break
                    else:
                        return
                elif listener in ready:
                    client, _ = listener.accept()
                    with client:
                        if peer_uid(client) != user.pw_uid:
                            continue
                        process = subprocess.Popen(service_args(stage, unit, user, vendor, node), stdin=client, stdout=client,
                                                   stderr=subprocess.DEVNULL, env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"})
                    readers = [control]
        finally:
            stop()
            path.unlink(missing_ok=True)
            clean_area(stage, user)
    control.sendall(b"released\n")


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "relay":
        relay(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 4 and sys.argv[1] == "serve":
        with socket.socket(fileno=0) as control_socket:
            serve(control_socket, sys.argv[2], sys.argv[3])
    else:
        raise SystemExit(2)
