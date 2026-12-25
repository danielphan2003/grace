#!/usr/bin/env bash
set -euo pipefail

apk_path="$1"
classes_path="$2"

python3 - "$apk_path" "$classes_path" <<'PY'
import re
import struct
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
native_libs = {}
with zipfile.ZipFile(apk_path, "r") as zf:
    for name in zf.namelist():
        if dex_re.match(name):
            dex_buffers.append(zf.read(name))
        elif name.startswith("lib/") and name.endswith(".so"):
            parts = name.split("/")
            if len(parts) == 3:
                native_libs.setdefault(parts[1], {})[parts[2]] = zf.read(name)

required_libs = (
    "libNitroUIRuntime.so",
    "libhermesvm.so",
    "libjsi.so",
    "libc++_shared.so",
    "libfbjni.so",
)
if not native_libs:
    raise SystemExit(f"APK {apk_path} contains no native libraries under lib/.")

def parse_elf64_dynsym(data: bytes) -> tuple[set[str], set[str]]:
    if len(data) < 64 or data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        return set(), set()
    e_shoff = struct.unpack_from("<Q", data, 40)[0]
    e_shentsize, e_shnum = struct.unpack_from("<HH", data, 58)
    sections = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        sh_type, _, _, sh_offset, sh_size, sh_link = struct.unpack_from(
            "<IQQQQI", data, off + 4
        )
        sections.append((sh_type, sh_offset, sh_size, sh_link))
    defined: set[str] = set()
    undefined: set[str] = set()
    for sh_type, sh_offset, sh_size, sh_link in sections:
        if sh_type != 11:  # SHT_DYNSYM
            continue
        _, str_off, str_size, _ = sections[sh_link]
        strtab = data[str_off : str_off + str_size]
        for pos in range(sh_offset, sh_offset + sh_size, 24):
            st_name, st_info, _, st_shndx = struct.unpack_from("<IBBH", data, pos)
            if st_name == 0:
                continue
            end = strtab.find(b"\x00", st_name)
            sym = strtab[st_name : end if end != -1 else None].decode("utf-8", "ignore")
            bind = st_info >> 4
            if st_shndx != 0 and bind in (1, 2):
                defined.add(sym)
            elif st_shndx == 0 and bind == 1:
                undefined.add(sym)
    return defined, undefined

system_cxx_syms = {"__cxa_atexit", "__cxa_finalize"}
for abi, libs in sorted(native_libs.items()):
    missing_libs = [lib for lib in required_libs if lib not in libs]
    if missing_libs:
        raise SystemExit(
            f"APK {apk_path} ({abi}) is missing required native libraries: {', '.join(missing_libs)}"
        )
    defined_all: set[str] = set()
    undef_by_lib: dict[str, set[str]] = {}
    for lib_name, data in libs.items():
        d, u = parse_elf64_dynsym(data)
        defined_all.update(d)
        undef_by_lib[lib_name] = u
    for lib_name in required_libs:
        unresolved = sorted(
            s
            for s in undef_by_lib[lib_name]
            if (s.startswith("_Z") or s.startswith("__cxa_"))
            and s not in system_cxx_syms
            and s not in defined_all
        )
        if unresolved:
            raise SystemExit(
                f"APK {apk_path} ({abi}) {lib_name} has unresolved C++ symbols "
                f"(likely stale libc++_shared.so): {', '.join(unresolved[:10])}"
            )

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

print(f"Verified {len(expected)} JNI-required Nitro classes and native libs in {apk_path}")
PY
