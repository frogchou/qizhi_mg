"""Install the dedicated fcc socket. No existing application service is restarted."""
import argparse
import os
from pathlib import Path
import pwd
import re
import subprocess


def install_file(path, data, mode):
    if path.exists():
        if path.is_symlink() or path.stat().st_uid != 0 or path.read_bytes() != data:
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
    vendor,node=(Path(p).resolve(strict=True) for p in (args.vendor,args.node))
    for p in [vendor/"bin/codex",vendor/"bin/codex-code-mode-host",node,Path("/usr/bin/bwrap")]:
        if not re.fullmatch(r"/[A-Za-z0-9_@./+-]+",str(p)) or not os.access(p,os.X_OK):
            raise SystemExit("expected installed system executable")
        if any(d.stat().st_uid or d.stat().st_mode & 0o022 for d in (p,*p.parents)):
            raise SystemExit("runtime must be controlled by root: "+str(p))
    lib=Path("/usr/local/lib/qizhi-native-fcc")
    root=lib/"root"
    lib.mkdir(mode=0o755,exist_ok=True)
    root.mkdir(mode=0o755,exist_ok=True)
    for folder in ["usr/bin","usr/lib","usr/lib64","usr/local/bin","opt/codex","work","private","etc","tmp","run","proc","dev","home/task"]:
        (root/folder).mkdir(mode=0o755,exist_ok=True,parents=True)
    for n in ["bin","lib","lib64"]:
        p=root/n
        if not p.exists():p.symlink_to("usr/"+n)
        if os.readlink(p)!="usr/"+n:raise SystemExit("unexpected root alias")
    src=Path(__file__).resolve().parent.parent/"src"
    install_file(root/"entry.cjs",(src/"native-task-profile.cjs").read_bytes(),0o444)
    install_file(lib/"launcher.py",(src/"native-managed-launcher.py").read_bytes(),0o444)
    units=Path("/run/systemd/system" if args.runtime else "/etc/systemd/system")
    socket=b"""[Unit]
Description=Fixed fcc Codex sandbox launcher
[Socket]
ListenStream=/run/qizhi-native-fcc/launch.sock
SocketUser=root
SocketGroup=fcc
SocketMode=0660
DirectoryMode=0755
Accept=yes
MaxConnections=32
[Install]
WantedBy=sockets.target
"""
    # systemd owns the listener and peer activation. The per-connection broker never enters task-controlled code as root.
    service=f"""[Unit]
Description=Manage one fcc Codex sandbox
[Service]
Type=exec
ExecStart=/usr/bin/python3 -I -S {lib}/launcher.py serve {vendor} {node}
StandardInput=socket
StandardOutput=inherit
StandardError=journal
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/run/qizhi-native-fcc
RestrictAddressFamilies=AF_UNIX
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_SETUID CAP_SETGID
RuntimeMaxSec=6h
TimeoutStopSec=15s
""".encode()
    install_file(units/"qizhi-native-fcc.socket",socket,0o644)
    install_file(units/"qizhi-native-fcc@.service",service,0o644)
    base=Path("/run/qizhi-native-fcc")
    base.mkdir(mode=0o755,exist_ok=True)
    if base.is_symlink() or base.stat().st_uid or base.stat().st_mode & 0o022:
        raise SystemExit("unexpected socket directory")
    subprocess.run(["systemctl","daemon-reload"],check=True)
    command=["systemctl","start","qizhi-native-fcc.socket"] if args.runtime else ["systemctl","enable","--now","qizhi-native-fcc.socket"]
    subprocess.run(command,check=True)


if __name__=="__main__":
    main()
