"""Streaming reference codec for a single bb1-opaque-frames-v1 artifact."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import struct
import sys
import tempfile
import zlib
from dataclasses import asdict, dataclass
from typing import BinaryIO


MAGIC = b"BB1OPAQUE\x00\x01"
DEFAULT_FRAME_BYTES = 16 * 1024 * 1024
MAX_FRAME_BYTES = 64 * 1024 * 1024
UINT64_MAX = (1 << 64) - 1
RAW, ZLIB, END = 1, 2, 0
FRAME_LIMIT = struct.Struct(">I")
FRAME = struct.Struct(">II32s32s")
TRAILER = struct.Struct(">Q32s")


class CodecError(ValueError):
    pass


@dataclass(frozen=True)
class StreamInfo:
    original_length: int
    original_sha256: str
    frame_count: int


def _check_bound(value, minimum, maximum, name):
    if type(value) is not int or not minimum <= value <= maximum:
        raise CodecError(f"{name} must be an integer between {minimum} and {maximum}")


def _read_up_to(stream, size):
    block = stream.read(size)
    if not block or len(block) == size:
        return block
    collected = bytearray(block)
    while len(collected) < size:
        block = stream.read(size - len(collected))
        if not block:
            break
        collected.extend(block)
    return collected


def _exact(stream, size):
    block = _read_up_to(stream, size)
    if len(block) != size:
        raise CodecError("Truncated input")
    return block


def _write(stream, data):
    remaining = memoryview(data)
    while remaining:
        count = stream.write(remaining)
        if not count:
            raise OSError("Output stream could not accept data")
        remaining = remaining[count:]


def encode(source: BinaryIO, target: BinaryIO, *, max_original_bytes: int,
           frame_bytes: int = DEFAULT_FRAME_BYTES) -> StreamInfo:
    """Encode exact input bytes. On error the caller's target may be partial."""
    _check_bound(frame_bytes, 1, MAX_FRAME_BYTES, "frame_bytes")
    _check_bound(max_original_bytes, 0, UINT64_MAX, "max_original_bytes")
    _write(target, MAGIC + FRAME_LIMIT.pack(frame_bytes))
    digest = hashlib.sha256()
    total = frames = 0
    while True:
        raw = _read_up_to(source, min(frame_bytes, max_original_bytes - total + 1))
        if not raw:
            break
        if len(raw) > max_original_bytes - total:
            raise CodecError("Original byte budget exceeded")
        compressed = zlib.compress(raw)
        method, payload = (ZLIB, compressed) if len(compressed) < len(raw) else (RAW, raw)
        raw_digest = hashlib.sha256(raw).digest()
        stored_digest = hashlib.sha256(payload).digest() if method == ZLIB else raw_digest
        _write(target, bytes([method]) + FRAME.pack(len(raw), len(payload), raw_digest, stored_digest))
        _write(target, payload)
        digest.update(raw)
        total += len(raw)
        frames += 1
    _write(target, bytes([END]) + TRAILER.pack(total, digest.digest()))
    return StreamInfo(total, digest.hexdigest(), frames)


def _inflate(payload, length):
    decoder = zlib.decompressobj()
    try:
        raw = decoder.decompress(payload, length + 1)
    except zlib.error as exc:
        raise CodecError("Invalid zlib frame") from exc
    if len(raw) != length or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        raise CodecError("Invalid zlib frame boundary or decoded length")
    return raw


def decode(source: BinaryIO, target: BinaryIO | None, *, max_original_bytes: int,
           compare_with: BinaryIO | None = None) -> StreamInfo:
    """Check all framing/digests and optionally compare bytes or stream to target."""
    _check_bound(max_original_bytes, 0, UINT64_MAX, "max_original_bytes")
    if _exact(source, len(MAGIC)) != MAGIC:
        raise CodecError("Unsupported evidence frame format")
    frame_limit, = FRAME_LIMIT.unpack(_exact(source, FRAME_LIMIT.size))
    _check_bound(frame_limit, 1, MAX_FRAME_BYTES, "declared frame size")
    digest = hashlib.sha256()
    total = frames = 0
    while True:
        method = _exact(source, 1)[0]
        if method == END:
            break
        if method not in (RAW, ZLIB):
            raise CodecError("Unknown frame method")
        length, stored, raw_hash, stored_hash = FRAME.unpack(_exact(source, FRAME.size))
        if not 1 <= length <= frame_limit or length > max_original_bytes - total:
            raise CodecError("Frame exceeds the decoded byte limit")
        if not 1 <= stored <= length or (method == RAW) != (stored == length):
            raise CodecError("Invalid stored frame length")
        payload = _exact(source, stored)
        if hashlib.sha256(payload).digest() != stored_hash:
            raise CodecError("Stored frame digest mismatch")
        raw = payload if method == RAW else _inflate(payload, length)
        if hashlib.sha256(raw).digest() != raw_hash:
            raise CodecError("Original frame digest mismatch")
        if compare_with is not None and _read_up_to(compare_with, length) != raw:
            raise CodecError("Decoded bytes differ from the original source")
        if target is not None:
            _write(target, raw)
        digest.update(raw)
        total += length
        frames += 1
    original_length, original_digest = TRAILER.unpack(_exact(source, TRAILER.size))
    if total != original_length or digest.digest() != original_digest or source.read(1):
        raise CodecError("Invalid artifact trailer or trailing bytes")
    if compare_with is not None and compare_with.read(1):
        raise CodecError("Original source has trailing bytes")
    return StreamInfo(total, digest.hexdigest(), frames)


def _source_state(stream):
    entry = os.fstat(stream.fileno())
    if not stat.S_ISREG(entry.st_mode):
        raise CodecError("A regular source file is required")
    return entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns


def _publish(source, destination, args):
    source_state = _source_state(source)
    if os.path.lexists(destination):
        raise FileExistsError(f"Destination already exists: {destination}")
    if args.command == "encode" and source_state[0] > args.max_original_bytes:
        raise CodecError("Original byte budget exceeded")
    with tempfile.NamedTemporaryFile(mode="w+b", dir=destination.parent,
                                     prefix=".opaque-stage-", delete=False) as staged:
        candidate = Path(staged.name)
        try:
            if args.command == "encode":
                encode(source, staged, frame_bytes=args.frame_bytes,
                       max_original_bytes=args.max_original_bytes)
                staged.seek(0)
                source.seek(0)
                info = decode(staged, None, max_original_bytes=args.max_original_bytes,
                              compare_with=source)
            else:
                info = decode(source, staged, max_original_bytes=args.max_original_bytes)
            if _source_state(source) != source_state:
                raise CodecError("Source changed during processing")
            staged.flush()
            os.fsync(staged.fileno())
            os.link(candidate, destination)
            _fsync_directory(destination.parent)
        except BaseException:
            if args.command == "encode":
                print(f"Pack candidate retained at {candidate}", file=sys.stderr)
            else:
                candidate.unlink()
            raise
        candidate.unlink()
        _fsync_directory(destination.parent)
    return info


def _fsync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("encode", "decode", "verify"):
        command = commands.add_parser(name)
        command.add_argument("source", type=Path)
        command.add_argument("--max-original-bytes", type=int, required=True)
        if name == "verify":
            command.add_argument("--compare-with", type=Path)
        else:
            command.add_argument("destination", type=Path)
        if name == "encode":
            command.add_argument("--frame-bytes", type=int, default=DEFAULT_FRAME_BYTES)
    args = parser.parse_args()
    with args.source.open("rb") as source:
        if args.command != "verify":
            info = _publish(source, args.destination, args)
        elif args.compare_with:
            with args.compare_with.open("rb") as original:
                info = decode(source, None, max_original_bytes=args.max_original_bytes,
                              compare_with=original)
        else:
            info = decode(source, None, max_original_bytes=args.max_original_bytes)
    print(json.dumps({**asdict(info), "compared_with_source":
                      args.command == "encode" or bool(getattr(args, "compare_with", None))}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, CodecError) as error:
        sys.exit(str(error))
