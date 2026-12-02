#!/usr/bin/env python3
"""Stream a stopped browser capture to a portable ZIP and verify its private restoration."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from zipfile import BadZipFile, ZIP_STORED, ZipFile, ZipInfo

CHUNK = 1024 * 1024
SCRIPT_DIR = Path(__file__).resolve().parent


def verify(capture, expected=None):
    command = ["node", str(SCRIPT_DIR / "verify-browser.mjs"), str(capture)]
    if expected:
        command.extend(["--source-sha256", expected])
    result = subprocess.run(command, stdout=subprocess.PIPE, check=True)
    return json.loads(result.stdout)["sourceSha256"]


def safe_parts(name):
    parts = name.split("/")
    if (any(part in ("", ".", "..") for part in parts) or "\\" in name
            or any(ord(c) < 32 or ord(c) == 127 for c in name)):
        raise ValueError("Unsafe member name")
    return parts


def sha256_stream(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(CHUNK), b""):
        digest.update(chunk)
    return digest.hexdigest()


def output_parent(target):
    parent = target.parent.resolve(strict=True)
    state = parent.stat()
    if not stat.S_ISDIR(state.st_mode) or state.st_uid != os.getuid() or state.st_mode & 0o077:
        raise ValueError("Use an owner-only output parent")
    if parent.is_relative_to(SCRIPT_DIR.parent) or os.path.lexists(target):
        raise ValueError("Use a new output outside the checkout or host package")
    return parent


def write_zip(capture, filename):
    records = {}
    with ZipFile(filename, "x", compression=ZIP_STORED, allowZip64=True) as archive:
        def visit(directory, prefix=""):
            for entry in sorted(directory.iterdir(), key=lambda item: item.name):
                name = prefix + entry.name
                safe_parts(name)
                mode = entry.lstat().st_mode
                if stat.S_ISDIR(mode):
                    info = ZipInfo(name + "/")
                    info.external_attr = (stat.S_IFDIR | 0o700) << 16 | 0x10
                    archive.writestr(info, b"")
                    visit(entry, name + "/")
                elif stat.S_ISREG(mode):
                    info = ZipInfo(name)
                    info.external_attr = (stat.S_IFREG | 0o600) << 16
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                    with os.fdopen(os.open(entry, flags), "rb") as source:
                        state = os.fstat(source.fileno())
                        if not stat.S_ISREG(state.st_mode):
                            raise ValueError("Source changed type")
                        info.file_size = state.st_size
                        digest = hashlib.sha256()
                        size = 0
                        with archive.open(info, "w") as out:
                            for chunk in iter(lambda: source.read(CHUNK), b""):
                                out.write(chunk)
                                digest.update(chunk)
                                size += len(chunk)
                        records[name] = [name, size, digest.hexdigest()]
                else:
                    raise ValueError("Source contains a symlink or special file")
        visit(capture)

    # ChatGPTExporter's source identity uses JavaScript's UTF-16 string sort.
    identity = hashlib.sha256()
    for name in sorted(records, key=lambda text: text.encode("utf-16-be")):
        row = json.dumps(records[name], ensure_ascii=False, separators=(",", ":")) + "\n"
        identity.update(row.encode())
    return identity.hexdigest()


def pack(capture, output):
    parent = output_parent(output)
    if capture.is_symlink() or parent.is_relative_to(capture.resolve(strict=True)):
        raise ValueError("Choose separate capture and output locations")
    original = verify(capture)
    with tempfile.TemporaryDirectory(dir=parent) as stage:
        pending = Path(stage) / "capture.zip"
        if write_zip(capture, pending) != original:
            raise ValueError("Capture changed after verification")
        with pending.open("rb") as source:
            blob_digest = sha256_stream(source)
        os.link(pending, output)
    return {"sourceSha256": original, "zipSha256": blob_digest}


def extract_zip(stream, destination):
    seen = set()
    with ZipFile(stream) as archive:
        for item in archive.infolist():
            name = item.orig_filename.removesuffix("/")
            parts = safe_parts(name)
            if name in seen or item.compress_type != ZIP_STORED or item.file_size != item.compress_size:
                raise ValueError("Duplicate or unsupported ZIP entry")
            seen.add(name)
            entry_type = stat.S_IFMT(item.external_attr >> 16)
            target = destination.joinpath(*parts)
            if item.is_dir() and entry_type == stat.S_IFDIR and item.file_size == 0:
                target.mkdir(exist_ok=True)
            elif not item.is_dir() and entry_type == stat.S_IFREG:
                # Only stored regular files are admitted. ZIP permission bits are never applied.
                with archive.open(item) as source, target.open("xb") as out:
                    shutil.copyfileobj(source, out, CHUNK)
            else:
                raise ValueError("Unsupported ZIP member type")


def unpack(blob, output, original, blob_digest):
    parent = output_parent(output)
    with tempfile.TemporaryDirectory(dir=parent) as stage:
        pending = Path(stage) / "capture"
        pending.mkdir()
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(blob, flags), "rb") as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("ZIP input must be a regular file")
            if sha256_stream(source) != blob_digest:
                raise ValueError("ZIP SHA-256 differs from the acquisition receipt")
            source.seek(0)
            extract_zip(source, pending)
            after = os.fstat(source.fileno())
            if (before.st_size, before.st_ctime_ns, before.st_mtime_ns) != (
                    after.st_size, after.st_ctime_ns, after.st_mtime_ns):
                raise ValueError("ZIP changed during verification")
        verify(pending, original)
        # Reserving a new directory atomically also protects an existing empty destination.
        output.mkdir()
        try:
            pending.rename(output / "capture")
        except OSError:
            output.rmdir()
            raise
    return {"sourceSha256": original, "zipSha256": blob_digest, "capture": str(output / "capture")}


def digest_argument(text):
    if not re.fullmatch("[a-f0-9]{64}", text):
        raise argparse.ArgumentTypeError("expected a lowercase SHA-256 digest")
    return text


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="action", required=True)
    pack_parser = modes.add_parser("pack", help="verify a capture and write a reproducible stored ZIP")
    pack_parser.add_argument("capture", type=Path)
    pack_parser.add_argument("output_zip", type=Path)
    restore = modes.add_parser("unpack", help="verify a restored ZIP and publish NEW_OUTPUT/capture")
    restore.add_argument("zip", type=Path)
    restore.add_argument("output", type=Path)
    restore.add_argument("--source-sha256", required=True, type=digest_argument)
    restore.add_argument("--zip-sha256", required=True, type=digest_argument)
    args = parser.parse_args()
    os.umask(0o077)
    if args.action == "pack":
        result = pack(args.capture.absolute(), args.output_zip.absolute())
    else:
        result = unpack(args.zip.absolute(), args.output.absolute(), args.source_sha256, args.zip_sha256)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, BadZipFile, RuntimeError, subprocess.CalledProcessError):
        sys.exit("Browser ZIP transfer failed. Check source evidence, receipt digests and private output paths.")
