"""Private, append-only opaque artifact references for LOCAL_150GB engineering runs."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

import evidence_codec as codec


MEMBER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
META_LIMIT = 16384
DECODER_LIMIT = 1024 * 1024
IDENTITY = ("artifact_id", "logical_path", "kind", "study_id", "task_id", "attempt_id", "policy_id")
DIRECTORIES = ("objects", "decoders", "manifests", "refs", "intents", "verification-times", "staging")


class StoreError(ValueError):
    pass


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_dir(path, create):
    if create:
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
        else:
            sync_dir(path.parent)
    entry = path.lstat()
    if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise StoreError(f"Store directory must be private and owned by the operator: {path}")


def open_regular(path, *, mutable=False):
    flags = os.O_RDWR | os.O_CREAT if mutable else os.O_RDONLY
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise StoreError(f"Expected a regular file: {path}")
    return os.fdopen(fd, "r+b" if mutable else "rb")


@contextmanager
def writer(root):
    private_dir(root, True)
    with open_regular(root / ".writer.lock", mutable=True) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise StoreError("Another evidence writer is active") from exc
        for directory in DIRECTORIES:
            private_dir(root / directory, True)
        yield


def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=True, separators=(",", ":"),
                      allow_nan=False).encode("ascii") + b"\n"


def small(path, limit=META_LIMIT):
    with open_regular(path) as stream:
        if os.fstat(stream.fileno()).st_size > limit:
            raise StoreError(f"File exceeds its metadata limit: {path}")
        value = stream.read(limit + 1)
    if len(value) > limit:
        raise StoreError("File grew beyond its bound")
    return value


def sha(data):
    return hashlib.sha256(data).hexdigest()


def member(value):
    if not isinstance(value, str) or not MEMBER.fullmatch(value):
        raise StoreError("Invalid identifier")
    return value


def digest_key(value):
    if not isinstance(value, str) or not SHA256.fullmatch(value):
        raise StoreError("Invalid SHA-256")
    return value


def identity_fields(values):
    identity = {key: member(values[key]) for key in IDENTITY if key != "logical_path"}
    path = values["logical_path"]
    if (not isinstance(path, str) or len(path.encode("utf-8")) > 1024 or "\\" in path
            or any(ord(char) < 32 or ord(char) == 127 for char in path)
            or any(part in ("", ".", "..") for part in path.split("/"))):
        raise StoreError("Invalid logical path")
    return {**identity, "logical_path": path}


def hash_stream(stream, limit):
    if os.fstat(stream.fileno()).st_size > limit:
        raise StoreError("File exceeds its byte budget")
    stream.seek(0)
    digest = hashlib.sha256()
    size = 0
    while block := stream.read(min(1024 * 1024, limit - size + 1)):
        size += len(block)
        if size > limit:
            raise StoreError("File grew beyond its byte budget")
        digest.update(block)
    stream.seek(0)
    return digest.hexdigest(), size


def publish_bytes(dest, data):
    """Retry an interrupted short metadata/decoder write without replacing a name."""
    pending = dest.with_name("." + dest.name + ".pending")
    if os.path.lexists(dest):
        if small(dest, len(data)) != data:
            raise StoreError(f"Existing immutable entry differs: {dest}")
    else:
        with open_regular(pending, mutable=True) as stream:
            prefix = stream.read(len(data) + 1)
            if not data.startswith(prefix):
                raise StoreError(f"Pending immutable entry differs: {pending}")
            if len(prefix) < len(data):
                if os.fstat(stream.fileno()).st_nlink != 1:
                    raise StoreError("Pending entry already has another link")
                stream.write(data[len(prefix):])
            stream.flush()
            os.fsync(stream.fileno())
            os.link(pending, dest, follow_symlinks=False)
        sync_dir(dest.parent)
    if os.path.lexists(pending):
        pending.unlink()
        sync_dir(dest.parent)


class ResumeOutput:
    """Compare a candidate's surviving prefix while encoding; append only its suffix."""

    def __init__(self, stream):
        self.stream = stream
        self.prefix = os.fstat(stream.fileno()).st_size
        self.multiple_links = os.fstat(stream.fileno()).st_nlink > 1

    def write(self, data):
        matched = min(len(data), self.prefix)
        if matched and self.stream.read(matched) != data[:matched]:
            raise StoreError("Surviving pack candidate differs from the pinned source encoding")
        self.prefix -= matched
        if matched < len(data):
            if self.multiple_links:
                raise StoreError("Linked pack candidate cannot be extended")
            self.stream.write(data[matched:])
        return len(data)


def bound_values(max_original_bytes, frame_bytes):
    if type(max_original_bytes) is not int or not 0 <= max_original_bytes <= codec.UINT64_MAX:
        raise StoreError("Invalid original byte budget")
    if type(frame_bytes) is not int or not 1 <= frame_bytes <= codec.MAX_FRAME_BYTES:
        raise StoreError("Invalid frame size")


def frame_count(length, frame_bytes):
    return (length + frame_bytes - 1) // frame_bytes


def wire_bound(length, frame_bytes):
    return 56 + length + 73 * frame_count(length, frame_bytes)


def verify_object(root, manifest, max_original_bytes, target=None, compare=None):
    original = manifest["original_length"]
    frame_bytes = manifest["frame_bytes"]
    bound_values(max_original_bytes, frame_bytes)
    if type(original) is not int or not 0 <= original <= max_original_bytes:
        raise StoreError("Artifact exceeds the original byte budget")
    encoded = manifest["stored_length"]
    if type(encoded) is not int or not 56 <= encoded <= wire_bound(original, frame_bytes):
        raise StoreError("Invalid stored length")
    digest_key(manifest["original_sha256"])
    decoder_sha = digest_key(manifest["decoder_sha256"])
    decoder = small(root/"decoders"/decoder_sha, DECODER_LIMIT)
    if sha(decoder) != decoder_sha or decoder != small(Path(codec.__file__), DECODER_LIMIT):
        raise StoreError("A matching trusted offline decoder is required")
    object_sha = digest_key(manifest["object_sha256"])
    with open_regular(root/"objects"/object_sha) as obj:
        if hash_stream(obj, encoded) != (object_sha, encoded):
            raise StoreError("Encoded object digest or size mismatch")
        if obj.read(len(codec.MAGIC) + 4) != codec.MAGIC + codec.FRAME_LIMIT.pack(frame_bytes):
            raise StoreError("Artifact frame size mismatch")
        obj.seek(0)
        info = codec.decode(obj, target, max_original_bytes=original, compare_with=compare)
    if (info.original_length != original or info.original_sha256 != manifest["original_sha256"]
            or info.frame_count != frame_count(original, frame_bytes)):
        raise StoreError("Original artifact identity mismatch")


def read_reference(root, artifact_id, expected_manifest_sha=None):
    for directory in (root, root/"refs", root/"manifests", root/"objects", root/"decoders"):
        private_dir(directory, False)
    pointer = small(root/"refs"/member(artifact_id), 65)
    if len(pointer) != 65 or pointer[-1:] != b"\n":
        raise StoreError("Invalid artifact reference")
    manifest_sha = digest_key(pointer[:-1].decode("ascii"))
    if expected_manifest_sha is not None and manifest_sha != digest_key(expected_manifest_sha):
        raise StoreError("External manifest pin mismatch")
    data = small(root/"manifests"/manifest_sha)
    if sha(data) != manifest_sha:
        raise StoreError("Manifest digest mismatch")
    manifest = json.loads(data)
    if (not isinstance(manifest, dict) or manifest.get("format") != "bb1-opaque-artifact-v1"
            or manifest.get("representation") != "bb1-opaque-frames-v1"
            or identity_fields(manifest)["artifact_id"] != artifact_id):
        raise StoreError("Unexpected artifact manifest")
    return manifest_sha, manifest


def ingest(root, source_path, identity, max_original_bytes, frame_bytes=codec.DEFAULT_FRAME_BYTES):
    if source_path.resolve().is_relative_to(root.resolve()):
        raise StoreError("Original source must be outside the store")
    identity = identity_fields(identity)
    bound_values(max_original_bytes, frame_bytes)
    artifact = identity["artifact_id"]
    candidate = root/"staging"/(artifact + ".frames")
    with writer(root), open_regular(source_path) as source:
        original_sha, length = hash_stream(source, max_original_bytes)
        decoder = small(Path(codec.__file__), DECODER_LIMIT)
        intent = {**identity, "representation": "bb1-opaque-frames-v1", "frame_bytes": frame_bytes,
                  "original_sha256": original_sha, "original_length": length, "decoder_sha256": sha(decoder)}
        ref = root/"refs"/artifact
        if os.path.lexists(ref):
            manifest_sha, manifest = read_reference(root, artifact)
            if any(manifest.get(k) != v for k, v in intent.items()):
                raise StoreError("Artifact identifier already belongs to a different source or encoding intent")
            verify_object(root, manifest, max_original_bytes, compare=source)
            sync_dir(ref.parent)
            if os.path.lexists(candidate):
                with open_regular(candidate) as pending:
                    if hash_stream(pending, manifest["stored_length"]) != (manifest["object_sha256"], manifest["stored_length"]):
                        raise StoreError("Existing staging candidate requires reconciliation")
                candidate.unlink()
                sync_dir(candidate.parent)
            return manifest_sha
        if any(p != candidate for p in candidate.parent.iterdir()):
            raise StoreError("Resume the pending pack before starting another candidate")
        publish_bytes(root/"intents"/artifact, canonical(intent))
        publish_bytes(root/"decoders"/intent["decoder_sha256"], decoder)
        with open_regular(candidate, mutable=True) as pack:
            sync_dir(candidate.parent)
            output = ResumeOutput(pack)
            encoded = codec.encode(source, output, frame_bytes=frame_bytes, max_original_bytes=length)
            if output.prefix or encoded.original_sha256 != original_sha or encoded.original_length != length:
                raise StoreError("Candidate or original source changed during encoding")
            pack.flush()
            os.fsync(pack.fileno())
            pack_sha, stored_length = hash_stream(pack, wire_bound(length, frame_bytes))
            obj = root/"objects"/pack_sha
            if not os.path.lexists(obj):
                os.link(candidate, obj, follow_symlinks=False)
            sync_dir(obj.parent)
        # Compare the actual published object, including an existing deduplicated object.
        source.seek(0)
        manifest = {**intent, "format": "bb1-opaque-artifact-v1", "stored_length": stored_length,
                    "object_sha256": pack_sha, "verification": "full-original-byte-comparison"}
        verify_object(root, manifest, max_original_bytes, compare=source)
        # Save the first verification time in the pending metadata so retries keep the same receipt.
        stamp = root/"verification-times"/artifact
        if not os.path.lexists(stamp):
            stamp_pending = stamp.with_name("." + stamp.name + ".pending")
            if os.path.lexists(stamp_pending):
                # Timestamp is audit metadata. A torn timestamp has no durability before publication.
                stamp_pending.unlink()
            publish_bytes(stamp, datetime.now(timezone.utc).isoformat().encode("ascii"))
        manifest["verified_at"] = small(stamp, 64).decode("ascii")
        data = canonical(manifest)
        manifest_sha = sha(data)
        publish_bytes(root/"manifests"/manifest_sha, data)
        publish_bytes(ref, (manifest_sha+"\n").encode("ascii"))
        candidate.unlink()
        sync_dir(candidate.parent)
        return manifest_sha


def extract(root, destination, manifest, max_original_bytes):
    if destination.resolve().is_relative_to(root.resolve()):
        raise StoreError("Extraction destination must be outside the store")
    if os.path.lexists(destination):
        raise StoreError("Destination already exists")
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".extract-", delete=False) as out:
        path = Path(out.name)
        try:
            verify_object(root, manifest, max_original_bytes, target=out)
            out.flush()
            os.fsync(out.fileno())
            os.link(path, destination)
            sync_dir(destination.parent)
        finally:
            path.unlink()
            sync_dir(destination.parent)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("ingest", "extract", "verify"):
        command = commands.add_parser(name)
        command.add_argument("store", type=Path)
        command.add_argument("--artifact-id", required=True)
        command.add_argument("--max-original-bytes", type=int, required=True)
        if name == "ingest":
            command.add_argument("source", type=Path)
            command.add_argument("--frame-bytes", type=int, default=codec.DEFAULT_FRAME_BYTES)
            for key in IDENTITY:
                if key != "artifact_id":
                    command.add_argument("--" + key.replace("_", "-"), required=True)
        else:
            command.add_argument("--expected-manifest-sha256")
        if name == "extract":
            command.add_argument("destination", type=Path)
    args = parser.parse_args()
    if args.command == "ingest":
        digest = ingest(args.store, args.source, vars(args), args.max_original_bytes, args.frame_bytes)
    else:
        digest, manifest = read_reference(args.store, args.artifact_id, args.expected_manifest_sha256)
        if args.command == "extract":
            extract(args.store, args.destination, manifest, args.max_original_bytes)
        else:
            verify_object(args.store, manifest, args.max_original_bytes)
    print(json.dumps({"artifact_id": args.artifact_id, "manifest_sha256": digest, "operation": args.command}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
