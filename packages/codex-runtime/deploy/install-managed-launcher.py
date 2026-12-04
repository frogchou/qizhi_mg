"""Install the dedicated fcc socket. No existing application service is restarted."""
import argparse
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess


def trusted(path):
    if not path.is_absolute() or path.resolve(strict=True)!=path or any(
            item.is_symlink() or item.lstat().st_uid!=0 or item.lstat().st_mode&0o022 for item in (path,*path.parents)):
        raise SystemExit("untrusted installation path: "+str(path))
    return path


def directory(path):
    trusted(path.parent)
    path.mkdir(mode=0o755,exist_ok=True)
    if not trusted(path).is_dir():raise SystemExit("expected directory")


def install_file(path, data, mode):
    trusted(path.parent)
    if path.exists() or path.is_symlink():
        info=trusted(path).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or path.read_bytes() != data:
            raise SystemExit("existing installation differs: " + str(path))
        return
    with path.open("xb") as stream:
        stream.write(data)
    path.chmod(mode)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--vendor", required=True)
    parser.add_argument("--node", required=True)
    parser.add_argument("--runtime", action="store_true", help="install units only until reboot for acceptance")
    args=parser.parse_args()
    if os.getuid()!=0:
        raise SystemExit("requires administrative installation")
    pwd.getpwnam("fcc")
    os.umask(0o022)
    trusted(Path(__file__).absolute())
    vendor,node=(Path(p).resolve(strict=True) for p in (args.vendor,args.node))
    for p in [vendor/"bin/codex",vendor/"bin/codex-code-mode-host",node,Path("/usr/bin/bwrap")]:
        if not re.fullmatch(r"/[A-Za-z0-9_@./+-]+",str(p)) or not os.access(p,os.X_OK):
            raise SystemExit("expected installed system executable")
        trusted(p)
    lib=Path("/usr/local/lib/qizhi-native-fcc")
    root=lib/"root"
    directory(lib)
    directory(root)
    for folder in ["usr/bin","usr/lib","usr/lib64","usr/local/bin","opt/codex","work","private","etc","tmp","run","proc","dev","home/task"]:
        prefix=root
        for part in folder.split("/"):
            prefix=prefix/part
            directory(prefix)
    for n in ["bin","lib","lib64"]:
        p=root/n
        if not p.exists() and not p.is_symlink():p.symlink_to("usr/"+n)
        if os.readlink(p)!="usr/"+n:raise SystemExit("unexpected root alias")
    src=Path(__file__).resolve().parent.parent/"src"
    install_file(root/"entry.cjs",trusted(src/"native-task-profile.cjs").read_bytes(),0o444)
    install_file(lib/"launcher.py",trusted(src/"native-managed-launcher.py").read_bytes(),0o444)
    units=Path("/run/systemd/system" if args.runtime else "/etc/systemd/system")
    socket=b"""[Unit]
Description=Fixed fcc Codex sandbox launcher
[Socket]
ListenStream=/run/qizhi-native-fcc/launch.sock
SocketUser=root
SocketGroup=fcc
SocketMode=0660
DirectoryMode=0711
Accept=yes
MaxConnections=4
[Install]
WantedBy=sockets.target
"""
    # systemd owns the listener and peer activation. The per-connection broker never enters task-controlled code as root.
    service=f"""[Unit]
Description=Manage one fcc Codex sandbox
[Service]
Type=exec
ExecStart=/usr/bin/python3 -I -S {lib}/launcher.py serve {vendor} {node}
ExecStopPost=/usr/bin/python3 -I -S {lib}/launcher.py reap
RuntimeDirectory=qizhi-native-state-%i
RuntimeDirectoryMode=0700
UMask=0077
StandardInput=socket
StandardOutput=inherit
StandardError=journal
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectHome=yes
RestrictAddressFamilies=AF_UNIX
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_SETUID CAP_SETGID
RuntimeMaxSec=6h
TimeoutStopSec=15s
""".encode()
    install_file(units/"qizhi-native-fcc.socket",socket,0o644)
    install_file(units/"qizhi-native-fcc@.service",service,0o644)
    template=trusted(Path(__file__).resolve().parent/"qizhi-native-view@.service")
    install_file(units/template.name,template.read_bytes(),0o644)
    tmpfiles=Path("/run/tmpfiles.d" if args.runtime else "/etc/tmpfiles.d")
    directory(tmpfiles)
    dirs={"/run/qizhi-native-fcc":0o711,"/run/qizhi-native-private":0o700,"/run/qizhi-native-private/claims":0o700}
    rules="".join(f"d {name} {mode:04o} root root -\n" for name,mode in dirs.items())
    install_file(tmpfiles/"qizhi-native-fcc.conf",rules.encode(),0o644)
    for name,mode in dirs.items():
        base=Path(name)
        trusted(base.parent)
        base.mkdir(mode=mode,exist_ok=True)
        info=trusted(base).lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o777 != mode or info.st_gid!=0:
            raise SystemExit("unexpected native runtime directory")
    subprocess.run(["systemctl","daemon-reload"],check=True)
    command=["systemctl","start","qizhi-native-fcc.socket"] if args.runtime else ["systemctl","enable","--now","qizhi-native-fcc.socket"]
    subprocess.run(command,check=True)


if __name__=="__main__":
    main()
