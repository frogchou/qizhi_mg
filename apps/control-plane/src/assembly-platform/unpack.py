"""Validate portable archive paths and unpack bounded sealed candidates in private staging."""
import io
import re
import stat
import sys
import unicodedata
import zipfile
from pathlib import Path

MIB = 1024 * 1024
MAX_ARCHIVE = 145 * MIB
MAX_CONTENT = 144 * MIB
MAX_FILES = 600

_RESERVED = re.compile(r"(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", re.I)
_SHORT_NAME = re.compile(r"[^ .~]{1,6}~[1-9]\d*(?:\.[^ .]{1,3})?$")


class ArchiveLimit(ValueError):
    pass


class PathTree:
    """Check explicit members and implicit parents using portable filename equivalence."""

    def __init__(self):
        self.nodes = {}
        self.explicit = set()

    def add(self, path, directory=False):
        parts = path.split("/")
        if (not path or len(path) > 550 or len(parts) > 20 or
                any(not part or part in (".", "..") or part.strip() != part or part.endswith(".")
                    or len(part.encode("utf8")) > 200 or re.search(r'[<>:"\\|?*\x00-\x1f\x7f]', part)
                    or _RESERVED.match(part) or _SHORT_NAME.fullmatch(part) for part in parts)):
            raise ValueError("文件路径无效或包含保留名称")
        for i in range(1, len(parts) + 1):
            name = "/".join(parts[:i])
            key = unicodedata.normalize("NFC", name).casefold()
            node = (name, directory or i != len(parts))
            if self.nodes.setdefault(key, node) != node:
                raise ValueError("文件路径重名或同时用作文件和目录")
        if key in self.explicit:
            raise ValueError("ZIP 包含重复路径")
        self.explicit.add(key)


class _LimitedEntries(list):
    def __init__(self, limit):
        super().__init__()
        self.limit = limit

    def append(self, item):
        if len(self) >= self.limit:
            raise ArchiveLimit("ZIP 条目数超过限制")
        super().append(item)


class BoundedZip(zipfile.ZipFile):
    # Enforce the count while zipfile reads the central directory (its declared count is untrusted).
    def __init__(self, payload, limit):
        self.entry_limit = limit
        super().__init__(io.BytesIO(payload))

    def _RealGetContents(self):
        self.filelist = _LimitedEntries(self.entry_limit)
        super()._RealGetContents()


def checked_members(archive, byte_limit):
    tree = PathTree()
    members = []
    total = 0
    for entry in archive.infolist():
        path = entry.orig_filename.removesuffix("/")
        tree.add(path, entry.is_dir())
        mode = stat.S_IFMT(entry.external_attr >> 16)
        expected = stat.S_IFDIR if entry.is_dir() else stat.S_IFREG
        if (entry.flag_bits & (1 | 0x20 | 0x40) or mode not in (0, expected)
                or entry.external_attr & 0x400 or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or entry.is_dir() and entry.file_size):
            raise ValueError("ZIP 含有链接、加密条目或不支持的文件类型")
        total += entry.file_size
        if total > byte_limit:
            raise ArchiveLimit("ZIP 展开内容超过容量限制")
        members.append((entry, path))
    if not any(not entry.is_dir() for entry, _ in members):
        raise ValueError("ZIP 内没有文件")
    return members


def unpack_bytes(payload, destination):
    if len(payload) > MAX_ARCHIVE:
        raise ArchiveLimit("候选 ZIP 超过容量限制")
    with BoundedZip(payload, MAX_FILES) as archive:
        asset_files = asset_bytes = 0
        for entry, path in checked_members(archive, MAX_CONTENT):
            if path.startswith("skill-assets/") and not entry.is_dir():
                asset_files += 1
                asset_bytes += entry.file_size
                if asset_files > 512 or asset_bytes > 128 * MIB:
                    raise ArchiveLimit("随包资源超过容量限制")
            if not path.startswith("skill-assets/") and any(p.startswith(".") for p in path.split("/")):
                raise ValueError("无效的候选文件名")
            target = destination.joinpath(*path.split("/"))
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with archive.open(entry) as source, target.open("xb") as output:
                size = 0
                while chunk := source.read(65536):
                    size += len(chunk)
                    output.write(chunk)
                if size != entry.file_size:
                    raise ValueError("ZIP 条目不完整")


if __name__ == "__main__":
    try:
        unpack_bytes(sys.stdin.buffer.read(MAX_ARCHIVE + 1), Path(sys.argv[1]))
    except (OSError, ValueError, RuntimeError, EOFError, zipfile.BadZipFile):
        sys.exit(2)
