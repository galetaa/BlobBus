"""Delegate coursework campaign commands to the main worktree that owns the runner."""
import os
from pathlib import Path
import subprocess
import sys

repo = Path(__file__).resolve().parents[1]
listing = subprocess.run(["git","worktree","list","--porcelain","-z"], cwd=repo, capture_output=True)
for record in listing.stdout.split(b"\0\0"):
    fields = dict(field.split(b" ",1) for field in record.split(b"\0") if b" " in field)
    if fields.get(b"branch") != b"refs/heads/main":
        continue
    service = Path(os.fsdecode(fields[b"worktree"]))/"scripts/stand/campaign_service.py"
    if service.is_file():
        os.execv(sys.executable,[sys.executable,"-B",str(service),*sys.argv[1:]])
if sys.argv[-1:] == ["pause"]:
    sys.exit(3)
sys.exit("The campaign runner requires a checked-out main worktree. Run git worktree add ../BlobBus-main main.")
