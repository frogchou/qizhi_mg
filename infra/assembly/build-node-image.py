"""Build the offline assembly runner from the approved Node installation on this host."""
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def main():
    node = Path(shutil.which("node") or "/usr/local/bin/node").resolve(strict=True)
    libraries = output("ldd", str(node))
    if "not found" in libraries:
        raise RuntimeError("The installed Node executable has unresolved libraries")
    paths = set(re.findall(r"(?:=>\s+|^\s*)(/[^\s]+)", libraries, re.MULTILINE))
    with tempfile.TemporaryDirectory() as work:
        rootfs = os.path.join(work, "runner.tar")
        with tarfile.open(rootfs, "w", dereference=True) as archive:
            archive.add(node, arcname="usr/local/bin/node")
            for lib in sorted(paths):
                archive.add(lib, arcname=lib.lstrip("/"))
        image = output("docker", "import", "--change", "ENV PATH=/usr/local/bin:/usr/bin:/bin",
                       "--change", "USER 65534:65534", "--change", 'CMD ["node","--version"]',
                       rootfs, "middleground-assembly-node:local")
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
            raise RuntimeError("Docker did not return an immutable image ID")
        output("docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
               image, "node", "-e", "if(process.getuid()!==65534) process.exit(1)")
        print(image)


if __name__ == "__main__":
    main()
