"""Share identical immutable, independently verified campaign journals on the same filesystem."""
import hashlib
import os
import re
import stat
import uuid
from pathlib import Path


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def compact_journals(root, directory, accepted_hashes):
    """The campaign writer lock covers publication. Never remove the only copy of a journal."""
    for name, digest in accepted_hashes.items():
        if not name.endswith(".jsonl.gz"):
            continue
        if Path(name).name != name or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("Invalid verified journal identity")
        source = directory / name
        entries = root / "journal-objects"
        bucket = entries / digest[:2]
        for folder in (entries, bucket):
            try:
                folder.mkdir(mode=0o700)
            except FileExistsError:
                if not stat.S_ISDIR(folder.lstat().st_mode):
                    raise ValueError("Invalid journal object directory")
            else:
                sync_dir(folder.parent)
        obj = bucket / digest
        if not stat.S_ISREG(source.lstat().st_mode):
            raise ValueError("Invalid journal source")
        if obj.exists() and not obj.is_symlink() and source.samefile(obj):
            # checked_run has just authenticated this shared inode.
            continue
        if not os.path.lexists(obj):
            with source.open("rb") as src:
                if hashlib.file_digest(src, "sha256").hexdigest() != digest:
                    raise ValueError("Journal differs from its verified receipt")
                os.fsync(src.fileno())
            os.link(source, obj, follow_symlinks=False)
            sync_dir(bucket)
            continue
        if not stat.S_ISREG(obj.lstat().st_mode):
            raise ValueError("Invalid existing journal object")
        calculated = hashlib.sha256()
        with source.open("rb") as src, obj.open("rb") as existing:
            while True:
                block = src.read(1048576)
                if existing.read(1048576) != block:
                    raise ValueError("Existing object differs from the verified journal")
                if not block:
                    break
                calculated.update(block)
        if calculated.hexdigest() != digest:
            raise ValueError("Journal object digest mismatch")
        temporary = directory / (".link-" + uuid.uuid4().hex)
        os.link(obj, temporary, follow_symlinks=False)
        try:
            os.replace(temporary, source)
            sync_dir(directory)
        finally:
            temporary.unlink(missing_ok=True)
