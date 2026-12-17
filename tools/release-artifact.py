#!/usr/bin/env python3
"""Legacy entry path; all archive and settings operations use the same Node helper."""
import os
from pathlib import Path
import shutil
import sys

node = os.environ.get("STUDIO_RELEASE_NODE") or shutil.which("node")
if not node:
    print("Studio release operations require Node 22 or later.", file=sys.stderr)
    sys.exit(1)
os.execv(node, [node, str(Path(__file__).with_suffix(".mjs")), *sys.argv[1:]])
