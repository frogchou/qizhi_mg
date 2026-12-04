"""Socket-activated launcher for one fcc task. Its privileged interface has no path or command arguments."""
import hmac
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import socket
import struct
import subprocess
import sys
import time
import uuid


BASE = Path("/run/qizhi-native-fcc")
PRIVATE = Path("/run/qizhi-native-private")
ROOT = Path("/usr/local/lib/qizhi-native-fcc/root")
WORKER_UNIT = r"mg-(?:agent|self-check)-[A-Za-z0-9_.-]{1,175}\.service"


def relay():
    with os.fdopen(3,"rb") as pipe:
        claim=json.loads(pipe.read(2048))
    with socket.socket(socket.AF_UNIX) as stream:
        stream.connect(claim["socket"])
        stream.sendall(claim["token"].encode() + b"\n")
        if stream.recv(1)!=b"+":
            raise RuntimeError("task sandbox connection declined")
        stream.sendall(json.dumps(claim["settings"]).encode() + b"\n")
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


def peer(sock):
    pid, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    return uid, Path("/proc",str(pid),"cgroup").read_bytes()


def worker_unit(cgroup):
    match=re.fullmatch(rb"0::/system\.slice/("+WORKER_UNIT.encode()+rb")\n?",cgroup)
    if not match:raise RuntimeError("expected a node-manager system unit")
    return match[1].decode()


def private_root(path, mode):
    info=trusted_path(path).stat()
    if not path.is_dir() or info.st_gid!=0 or info.st_mode&0o777 != mode:
        raise RuntimeError("unexpected private worker directory permissions")
    return path


def make_area(stage, gid):
    # Only root can replace these mount sources. Sticky, root-owned parents allow
    # the controller to create its own files, including transaction-library temporary files.
    for path, mode in [(stage, 0o700), (stage/"work", 0o1770), (stage/"work/inputs", 0o770),
                       (stage/"work/.agents", 0o770), (stage/"private", 0o770)]:
        if path != stage:
            path.mkdir(mode=0o700)
        os.chown(path, 0, gid)
        path.chmod(mode)


def admin(args, **kwargs):
    return subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                          text=True,timeout=15,**kwargs)


def owner_unit():
    owner = Path("/proc/self/cgroup").read_text().strip().rsplit("/", 1)[-1]
    if not re.fullmatch(r"qizhi-native-fcc@[a-zA-Z0-9_.:\\x-]+\.service", owner):
        raise RuntimeError("launcher must run in its fixed socket-activated unit")
    return owner


def control_state():
    path=trusted_path(os.environ["RUNTIME_DIRECTORY"])
    if path.parent!=Path("/run") or not path.name.startswith("qizhi-native-state-") or path.stat().st_mode & 0o077:
        raise RuntimeError("untrusted broker state directory")
    return path/"job"


def mount_identity(stage):
    result=admin(["/usr/bin/findmnt","--noheadings","--raw","--mountpoint",str(stage),"--output","SOURCE,FSTYPE"])
    return result.stdout.strip() if result.returncode==0 else ""


def reap():
    state=control_state()
    if not state.exists():return
    match=re.fullmatch("("+WORKER_UNIT+") ([a-f0-9]{32})",trusted_path(state).read_text())
    if not match:raise RuntimeError("invalid saved worker and job id")
    worker,key=match.groups()
    private_root(PRIVATE,0o700)
    stage=PRIVATE/worker/("job-"+key)
    # Never traverse the task's filesystem. PID 1 removes this one known tmpfs, including unreadable files.
    identity=mount_identity(stage)
    if identity:
        if identity!="qizhi-native-"+key+" tmpfs":raise RuntimeError("unexpected filesystem at task mount")
        admin(["/usr/bin/systemd-mount","--quiet","--umount",str(stage)],check=True)
    if stage.exists():
        if stage.is_symlink() or mount_identity(stage):raise RuntimeError("unexpected task mountpoint")
        stage.rmdir()
    (PRIVATE/"claims"/key).unlink(missing_ok=True)
    state.unlink()


def trusted_path(path):
    resolved = Path(path)
    if not resolved.is_absolute() or resolved.resolve(strict=True)!=resolved or any(
            item.is_symlink() or item.stat().st_uid != 0 or item.stat().st_mode & 0o022 for item in [resolved, *resolved.parents]):
        raise RuntimeError("system runtime path must be controlled by root")
    return resolved


def service_args(stage, instance, user, vendor, node):
    owner = owner_unit()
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
             "TemporaryFileSystem=/tmp:rw,nodev,nosuid,mode=1777,size=128M,nr_inodes=8192", "BindReadOnlyPaths=" + " ".join(readonly),
             "BindPaths=" + str(stage/"work") + ":/work " + str(stage/"private") + ":/private",
             "MemoryMax=1G","TasksMax=192","CPUQuota=200%","RuntimeMaxSec=6h", "TimeoutStopSec=3s"]
    args = ["/usr/bin/systemd-run", "--quiet", "--collect", "--pipe", "--wait", "--service-type=exec", "--unit=" + instance]
    for prop in props:
        args.extend(["-p", prop])
    return args + ["--", "/usr/local/bin/node", "/entry.cjs"]


def serve(control, vendor_path, node_path):
    user = pwd.getpwnam("fcc")
    caller = peer(control)
    if os.getuid() != 0 or caller[0] != user.pw_uid:
        raise RuntimeError("unexpected peer")
    vendor, node = trusted_path(vendor_path), trusted_path(node_path)
    trusted_path(ROOT/"entry.cjs")
    if trusted_path(BASE).stat().st_mode & 0o077 != 0o011:
        raise RuntimeError("socket directory must be root-owned and search-only for peers")
    key = uuid.uuid4().hex
    token = secrets.token_hex(32)
    worker=worker_unit(caller[1])
    private_root(PRIVATE,0o700)
    unit_root=private_root(PRIVATE/worker,0o711)
    claims=private_root(PRIVATE/"claims",0o700)
    stage, unit = unit_root/("job-" + key), "qizhi-codex-" + key + ".service"
    state=control_state()
    # Count retained mountpoints as well as connected peers. A busy stale mount must
    # never allow a fifth filesystem to be allocated after a disconnect.
    with (PRIVATE/"slots.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if sum(1 for _ in claims.iterdir())>=4:raise RuntimeError("all task storage slots are in use")
        with state.open("x") as info:info.write(worker+" "+key)
        with (claims/key).open("x"):pass
        stage.mkdir(mode=0o700)
    owner=owner_unit()
    view="qizhi-native-view@"+worker.removesuffix(".service")+".service"
    admin(["/usr/bin/systemd-mount","--quiet","--collect","--tmpfs","--options=mode=0700,nosuid,nodev,size=256M,nr_inodes=16384",
           "--property=BindsTo="+owner,"--property=After="+owner,"--property=Requires="+view,
           "--property=After="+view,"qizhi-native-"+key,str(stage)],check=True)
    if mount_identity(stage)!="qizhi-native-"+key+" tmpfs":raise RuntimeError("private task tmpfs missing")
    make_area(stage, user.pw_gid)
    process = None
    def stop():
        nonlocal process
        if process is not None:
            for _ in range(5):
                if process.poll() is not None or admin(["/usr/bin/systemctl", "stop", unit]).returncode==0:
                    break
                # A disconnect can race registration with PID 1.
                time.sleep(0.1)
            process.wait(timeout=10)
            process = None
    with socket.socket(socket.AF_UNIX) as listener:
        try:
            # A normal UUID service name makes the physical path too long for sockaddr_un.
            # Bind through a pinned directory descriptor and close it before unmount.
            fd=os.open(stage,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_PATH)
            try:
                listener.bind("/proc/self/fd/"+str(fd)+"/app.sock")
                os.chown("app.sock",0,user.pw_gid,dir_fd=fd,follow_symlinks=False)
                os.chmod("app.sock",0o660,dir_fd=fd)
            finally:os.close(fd)
            listener.listen(1)
            stage.chmod(0o1770)
            control.sendall((stage.name+" "+token+"\n").encode())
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
                        if peer(client) != caller:
                            continue
                        client.settimeout(2)
                        try:presented=client.recv(65,socket.MSG_WAITALL)
                        except TimeoutError:continue
                        if not hmac.compare_digest(presented,token.encode()+b"\n"):
                            continue
                        client.settimeout(None)
                        client.sendall(b"+")
                        process = subprocess.Popen(service_args(stage, unit, user, vendor, node), stdin=client, stdout=client,
                                                   stderr=subprocess.DEVNULL, env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"})
                    readers = [control]
        finally:
            listener.close()
            stop()
            reap()
    control.sendall(b"released\n")


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "relay":
        relay()
    elif len(sys.argv) == 2 and sys.argv[1] == "reap" and os.getuid()==0:
        reap()
    elif len(sys.argv) == 4 and sys.argv[1] == "serve":
        with socket.socket(fileno=0) as control_socket:
            serve(control_socket, sys.argv[2], sys.argv[3])
    else:
        raise SystemExit(2)
