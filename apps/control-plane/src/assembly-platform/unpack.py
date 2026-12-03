"""Extract a bounded agent candidate ZIP into a new, private staging directory."""
import io
import re
import stat
import sys
import zipfile
from pathlib import Path

MAX_ARCHIVE = 11 * 1024 * 1024
MAX_CONTENT = 10 * 1024 * 1024 + 256


def unpack(destination):
    payload = sys.stdin.buffer.read(MAX_ARCHIVE + 1)
    if len(payload) > MAX_ARCHIVE:
        raise ValueError("archive exceeds size limit")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        entries = archive.infolist()
        if not 1 <= len(entries) <= 128:
            raise ValueError("invalid entry count")
        names = set()
        total = 0
        for entry in entries:
            path = entry.orig_filename.removesuffix("/")
            parts = path.split("/")
            if len(path) > 240 or any(
                not part or part.startswith((".", " ")) or part.endswith((".", " "))
                or re.search(r'[<>:"/\\|?*\x00-\x1f\x7f]', part) or part.split(".")[0].upper() in
                {"CON", "PRN", "AUX", "NUL", *("COM%d" % i for i in range(1, 10)), *("LPT%d" % i for i in range(1, 10))}
                for part in parts
            ):
                raise ValueError("invalid member name")
            if path.casefold() in names or entry.flag_bits & 1:
                raise ValueError("duplicate or encrypted member")
            names.add(path.casefold())
            mode = stat.S_IFMT(entry.external_attr >> 16)
            expected = stat.S_IFDIR if entry.is_dir() else stat.S_IFREG
            if mode not in (0, expected) or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ValueError("invalid member type")
            target = destination.joinpath(*parts)
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            total += entry.file_size
            if total > MAX_CONTENT:
                raise ValueError("expanded content exceeds size limit")
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with archive.open(entry) as source, target.open("xb") as output:
                remaining = entry.file_size
                while remaining:
                    data = source.read(min(remaining, 65536))
                    if not data:
                        raise ValueError("incomplete member")
                    output.write(data)
                    remaining -= len(data)
                if source.read(1):
                    raise ValueError("invalid member size")


if __name__ == "__main__":
    try:
        unpack(Path(sys.argv[1]))
    except (OSError, ValueError, RuntimeError, EOFError, zipfile.BadZipFile):
        sys.exit(2)
