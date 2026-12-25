#!/usr/bin/env bash
set -euo pipefail

apk_path="$1"
classes_path="$2"

python3 - "$apk_path" "$classes_path" <<'PY'
import re
import sys
import zipfile
from pathlib import Path

apk_path = Path(sys.argv[1])
classes_path = Path(sys.argv[2])

expected = [
    line.strip()
    for line in classes_path.read_text(encoding="utf-8").splitlines()
    if line.strip()
]

dex_re = re.compile(r"^classes\d*\.dex$")
dex_buffers = []
with zipfile.ZipFile(apk_path, "r") as zf:
    for name in zf.namelist():
        if dex_re.match(name):
            dex_buffers.append(zf.read(name))

if not dex_buffers:
    raise SystemExit(f"APK {apk_path} contains no classes*.dex entries.")

missing = [
    desc
    for desc in expected
    if not any(desc.encode("utf-8") in buf for buf in dex_buffers)
]
if missing:
    raise SystemExit(
        f"APK {apk_path} is missing {len(missing)} JNI-required Nitro classes:\n"
        + "\n".join(missing)
    )

print(f"Verified {len(expected)} JNI-required Nitro classes in {apk_path}")
PY
