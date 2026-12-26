"""Starlark rules for building Nitro UI Android apps in Bazel without Gradle."""

load("@factory_tools//:ndk.bzl", "ANDROID_NDK_HOME")
load("//tools/bazel:js_rules.bzl", "stage_node_modules_snippet")

_COMMON_STAGE_SCRIPT = """set -euo pipefail
tools_dir="$(cd "$1" && pwd)"
nm_input="$2"
prefix="$3"
workdir="$(mktemp -d "${TMPDIR:-/tmp}/bazel-nitro.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/.home/.cache"
export PATH="$tools_dir:$PATH"
export HOME="$workdir/.home"
export XDG_CACHE_HOME="$workdir/.home/.cache"
export BUN_INSTALL_CACHE_DIR="$workdir/.home/.cache/bun"
export npm_config_cache="$workdir/.home/.cache/npm"
export VITE_CACHE_DIR="$workdir/.home/.cache/vite"
export CI=1
""" + stage_node_modules_snippet()

_COPY_SRCS_SNIPPET = """rels=()
for f in "$@"; do
  rel="${f#"$prefix/"}"
  if [ -n "$prefix" ] && [ "$rel" = "$f" ]; then
    mkdir -p "$workdir/$(dirname "$rel")"
    cp "$f" "$workdir/$rel"
  else
    rels+=("$rel")
  fi
done
if [ "${#rels[@]}" -gt 0 ]; then
  ( cd "${prefix:-.}" && cp --parents -t "$workdir" -- "${rels[@]}" )
fi
"""

def _nitro_prepare_impl(ctx):
    prepared_tar = ctx.actions.declare_file(ctx.attr.name + "_prepared.tar")
    runtime_srcjar = ctx.actions.declare_file(ctx.attr.name + "_runtime.srcjar")
    runtime_manifest = ctx.actions.declare_file(ctx.attr.name + "_runtime_AndroidManifest.xml")
    runtime_res_dir = ctx.actions.declare_directory(ctx.attr.name + "_runtime_res")
    runtime_consumer_rules = ctx.actions.declare_file(ctx.attr.name + "_runtime_consumer_rules.pro")
    jni_classes = ctx.actions.declare_file(ctx.attr.name + "_jni_classes.txt")

    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    srcs = ctx.files.srcs
    nm_tar = ctx.file.node_modules

    cmd = _COMMON_STAGE_SCRIPT + """app_dir="$4"
out_prepared_tar="$5"
out_srcjar="$6"
out_manifest="$7"
out_res_dir="$8"
out_rules="$9"
out_jni="${10}"
shift 10
""" + _COPY_SRCS_SNIPPET + """
cli_entry="$(echo "$workdir"/node_modules/.pnpm/nitro-ui-cli@*/node_modules/nitro-ui-cli/src/cli.ts)"
mkdir -p "$workdir/$app_dir/android"
bun "$cli_entry" prepare --root "$workdir/$app_dir"

python3 - "$workdir" "$app_dir" "$out_prepared_tar" "$out_srcjar" "$out_manifest" "$out_res_dir" "$out_rules" "$out_jni" <<'PY'
import json
import os
import re
import shutil
import sys
import tarfile
import zipfile
from pathlib import Path

workdir = Path(sys.argv[1]).resolve()
app_dir = workdir / sys.argv[2]
out_prepared_tar = Path(sys.argv[3])
out_srcjar = Path(sys.argv[4])
out_manifest = Path(sys.argv[5])
out_res_dir = Path(sys.argv[6])
out_rules = Path(sys.argv[7])
out_jni = Path(sys.argv[8])

nitro_android = app_dir / ".nitro/android"
pkg_json = nitro_android / "packages.json"
cfg = json.loads(pkg_json.read_text(encoding="utf-8"))

# Rewrite sandbox workdir and TreeArtifact prefixes so downstream actions can relocate cleanly.
placeholder = "__NITRO_WORKDIR__"
nm_tree_prefix = os.environ.get("FACTORY_NM_TREE_DIR", "")
rewrite_prefixes = [str(workdir)]
if nm_tree_prefix:
    rewrite_prefixes.append(nm_tree_prefix)
    rewrite_prefixes.append(str(Path(nm_tree_prefix).resolve()))
# Bazel's linux-sandbox can symlink individual files inside a TreeArtifact rather
# than the root directory itself, so also strip the resolved root of each package path.
for key in ("cliDirectory", "bundlerDirectory", "hermescPath", "shermesPath"):
    val = cfg.get(key, "")
    if "/node_modules/" in val:
        rewrite_prefixes.append(val.split("/node_modules/", 1)[0])
for val in cfg.get("packages", {}).values():
    if "/node_modules/" in val:
        rewrite_prefixes.append(val.split("/node_modules/", 1)[0])
rewrite_prefixes = sorted(set(rewrite_prefixes), key=len, reverse=True)
for rel_name in ("config.cmake", "modules.cmake", "packages.json", "paths.properties"):
    p = nitro_android / rel_name
    if p.exists():
        text = p.read_text(encoding="utf-8")
        for raw_prefix in rewrite_prefixes:
            text = text.replace(raw_prefix, placeholder)
        p.write_text(text, encoding="utf-8")

# Pack generated Nitrogen outputs and .nitro/android deterministically.
pack_roots = [nitro_android]
for mod in cfg["modules"]:
    mod_dir = Path(mod["directory"])
    gen = mod_dir / "nitrogen"
    if gen.exists():
        pack_roots.append(gen)

entries = []
for root in pack_roots:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for fname in sorted(filenames):
            fpath = Path(dirpath) / fname
            if fpath.is_file() or fpath.is_symlink():
                entries.append(fpath)
entries.sort(key=lambda p: p.relative_to(workdir).as_posix())

with tarfile.open(out_prepared_tar, "w") as tf:
    for fpath in entries:
        arcname = fpath.relative_to(workdir).as_posix()
        ti = tarfile.TarInfo(name=arcname)
        ti.mtime = 0
        ti.uid = 0
        ti.gid = 0
        ti.uname = ""
        ti.gname = ""
        data = fpath.read_bytes()
        ti.size = len(data)
        ti.mode = 0o644
        import io
        tf.addfile(ti, io.BytesIO(data))

# Build deterministic srcjar matching nitro-ui-runtime's Gradle sourceSets["main"].java.
packages = cfg["packages"]
runtime_dir = Path(packages["nitro-ui-runtime"])
nitro_core_dir = Path(packages["nitro-core"])
hermes_dir = Path(packages["nitro-hermes"])

src_roots = [
    nitro_android / "kotlin",
    nitro_core_dir / "native/android/src/main/java",
    hermes_dir / "hermes/lib/Platform/Intl/java",
    hermes_dir / "hermes/lib/Platform/Unicode/java",
    runtime_dir / "android/src/main/java",
    runtime_dir / "android/src/release/java",
]
for name in ("nitro-ui-core", "nitro-networking", "nitro-ui-renderer", "nitro-ui-navigation"):
    pkg_dir = Path(packages[name])
    src_roots.append(pkg_dir / "android/src/main/java")
    src_roots.append(pkg_dir / "nitrogen/generated/android/kotlin")
for mod in cfg["modules"]:
    mod_dir = Path(mod["directory"])
    src_roots.append(mod_dir / "android/src/main/java")
    src_roots.append(mod_dir / "nitrogen/generated/android/kotlin")

seen = {}
for root in src_roots:
    if not root.exists():
        continue
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for fname in sorted(filenames):
            if not (fname.endswith(".kt") or fname.endswith(".java")):
                continue
            fpath = Path(dirpath) / fname
            arc = fpath.relative_to(root).as_posix()
            if arc in seen:
                raise SystemExit(f"Duplicate source path {arc} in {seen[arc]} and {fpath}")
            seen[arc] = fpath

with zipfile.ZipFile(out_srcjar, "w", compression=zipfile.ZIP_STORED) as zf:
    for arc in sorted(seen):
        zi = zipfile.ZipInfo(filename=arc, date_time=(1980, 1, 1, 0, 0, 0))
        zi.external_attr = 0o644 << 16
        zf.writestr(zi, seen[arc].read_bytes())

# Copy runtime AndroidManifest.xml, res/, and consumer-rules.pro.
shutil.copy2(runtime_dir / "android/src/main/AndroidManifest.xml", out_manifest)
if os.path.exists(out_manifest):
    os.chmod(out_manifest, os.stat(out_manifest).st_mode | 0o200)
res_src = runtime_dir / "android/src/main/res"
if out_res_dir.exists():
    shutil.rmtree(out_res_dir)
shutil.copytree(res_src, out_res_dir)
# TreeArtifact inputs are read-only; restore owner write bits so Bazel can manage/replace the output dir.
os.chmod(out_res_dir, os.stat(out_res_dir).st_mode | 0o200)
for dirpath, dirnames, filenames in os.walk(out_res_dir):
    for d in dirnames:
        p = os.path.join(dirpath, d)
        os.chmod(p, os.stat(p).st_mode | 0o200)
    for fn in filenames:
        p = os.path.join(dirpath, fn)
        os.chmod(p, os.stat(p).st_mode | 0o200)

rule_chunks = []
for rules_path in (
    nitro_core_dir / "native/android/src/main/consumer-rules.pro",
    runtime_dir / "android/consumer-rules.pro",
):
    if rules_path.exists():
        rule_chunks.append(rules_path.read_text(encoding="utf-8").strip())
out_rules.write_text("\\n\\n".join(rule_chunks) + "\\n", encoding="utf-8")

# Collect JNI-required class descriptors from Nitrogen Kotlin output.
descriptors = {
    "Lcom/margelo/nitroui/runtime/JSRuntime;",
    "Lcom/margelo/nitroui/runtime/RuntimeLibrary;",
}
jni_roots = [
    Path(path) for name, path in packages.items() if name != "nitro-ui-dev"
] + [Path(mod["directory"]) for mod in cfg["modules"]]

pkg_re = re.compile(r"^package\\s+([\\w.]+)", re.MULTILINE)
decl_re = re.compile(
    r"^(?:abstract\\s+|open\\s+|data\\s+|enum\\s+|sealed\\s+)?(?:class|interface|object)\\s+(\\w+)",
    re.MULTILINE,
)
for root in jni_roots:
    kt_dir = root / "nitrogen/generated/android/kotlin"
    if not kt_dir.exists():
        continue
    for fpath in kt_dir.rglob("*.kt"):
        src = fpath.read_text(encoding="utf-8")
        m = pkg_re.search(src)
        if not m:
            continue
        pkg_path = m.group(1).replace(".", "/")
        for decl in decl_re.finditer(src):
            descriptors.add(f"L{pkg_path}/{decl.group(1)};")

out_jni.write_text("\\n".join(sorted(descriptors)) + "\\n", encoding="utf-8")
PY
"""

    args = ctx.actions.args()
    args.add(tools_dir)
    args.add(nm_tar.path)
    args.add(ctx.attr.src_prefix.rstrip("/"))
    args.add(ctx.attr.app_dir.strip("/"))
    args.add(prepared_tar.path)
    args.add(runtime_srcjar.path)
    args.add(runtime_manifest.path)
    args.add(runtime_res_dir.path)
    args.add(runtime_consumer_rules.path)
    args.add(jni_classes.path)
    args.add_all([f.path for f in srcs])

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset(srcs + [nm_tar]),
        mnemonic = "NitroPrepare",
        outputs = [
            prepared_tar,
            runtime_srcjar,
            runtime_manifest,
            runtime_res_dir,
            runtime_consumer_rules,
            jni_classes,
        ],
        progress_message = "Preparing Nitro UI modules for %s" % ctx.label,
        tools = tools,
    )

    return [
        DefaultInfo(files = depset([prepared_tar])),
        OutputGroupInfo(
            jni_classes = depset([jni_classes]),
            prepared = depset([prepared_tar]),
            runtime_consumer_rules = depset([runtime_consumer_rules]),
            runtime_manifest = depset([runtime_manifest]),
            runtime_res = depset([runtime_res_dir]),
            runtime_srcjar = depset([runtime_srcjar]),
        ),
    ]

nitro_prepare = rule(
    implementation = _nitro_prepare_impl,
    attrs = {
        "app_dir": attr.string(default = "apps/mobile"),
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "src_prefix": attr.string(mandatory = True),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)

def _nitro_bundle_impl(ctx):
    main_js = ctx.actions.declare_file("assets/main.js")
    framework_c = ctx.actions.declare_file("NitroUIFramework.c")
    sourcemap = ctx.actions.declare_file("main.hbc.map")
    res_dir = ctx.actions.declare_directory(ctx.attr.name + "_res")

    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    srcs = ctx.files.srcs
    nm_tar = ctx.file.node_modules
    prepared_tar = ctx.file.prepared

    cmd = _COMMON_STAGE_SCRIPT + """app_dir="$4"
prepared_tar="$5"
out_main_js="$6"
out_framework_c="$7"
out_sourcemap="$8"
out_res_dir="$9"
shift 9
""" + _COPY_SRCS_SNIPPET + """
tar -xf "$prepared_tar" -C "$workdir"
cli_entry="$(echo "$workdir"/node_modules/.pnpm/nitro-ui-cli@*/node_modules/nitro-ui-cli/src/cli.ts)"
mkdir -p "$workdir/out_assets" "$workdir/out_images" "$workdir/out_framework" "$workdir/out_map"
bun "$cli_entry" bundle \
  --root "$workdir/$app_dir" \
  --output "$workdir/out_assets/main.js" \
  --android-assets-dir "$workdir/out_images" \
  --platform android \
  --release \
  --static-framework-output "$workdir/out_framework/NitroUIFramework.c" \
  --sourcemap-output "$workdir/out_map/main.hbc.map"

mkdir -p "$(dirname "$out_main_js")" "$(dirname "$out_framework_c")" "$(dirname "$out_sourcemap")"
cp "$workdir/out_assets/main.js" "$out_main_js"
cp "$workdir/out_framework/NitroUIFramework.c" "$out_framework_c"
cp "$workdir/out_map/main.hbc.map" "$out_sourcemap"

python3 - "$workdir/out_images" "$out_res_dir" <<'PY'
import shutil
import sys
from pathlib import Path

src = Path(sys.argv[1])
dst = Path(sys.argv[2])
if dst.exists():
    shutil.rmtree(dst)
dst.mkdir(parents=True, exist_ok=True)

for child in src.iterdir() if src.exists() else ():
    if child.is_dir() and (child.name == "font" or child.name.startswith("drawable-")):
        shutil.copytree(child, dst / child.name)

svg_dir = src / "svg"
if svg_dir.exists():
    svgs = sorted(p.name for p in svg_dir.glob("*.svg"))
    if svgs:
        raise SystemExit(
            f"Unsupported SVG assets in nitro_bundle ({', '.join(svgs)}); wire Svg2Vector conversion in tools/bazel/nitro_android.bzl."
        )

raw = dst / "raw"
raw.mkdir(parents=True, exist_ok=True)
(raw / "com_margelo_nitroui_assets.xml").write_text(
    '<resources xmlns:tools="http://schemas.android.com/tools"\\n'
    '    tools:keep="@drawable/nitro_image_*,@drawable/nitro_webp_*,@font/nitro_font_*" />\\n',
    encoding="utf-8",
)
PY
"""

    args = ctx.actions.args()
    args.add(tools_dir)
    args.add(nm_tar.path)
    args.add(ctx.attr.src_prefix.rstrip("/"))
    args.add(ctx.attr.app_dir.strip("/"))
    args.add(prepared_tar.path)
    args.add(main_js.path)
    args.add(framework_c.path)
    args.add(sourcemap.path)
    args.add(res_dir.path)
    args.add_all([f.path for f in srcs])

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset(srcs + [nm_tar, prepared_tar]),
        mnemonic = "NitroBundle",
        outputs = [main_js, framework_c, sourcemap, res_dir],
        progress_message = "Bundling Nitro UI JS/Static Hermes for %s" % ctx.label,
        tools = tools,
    )

    return [
        DefaultInfo(files = depset([main_js])),
        OutputGroupInfo(
            assets = depset([main_js]),
            framework_c = depset([framework_c]),
            res = depset([res_dir]),
            sourcemap = depset([sourcemap]),
        ),
    ]

nitro_bundle = rule(
    implementation = _nitro_bundle_impl,
    attrs = {
        "app_dir": attr.string(default = "apps/mobile"),
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "prepared": attr.label(allow_single_file = True, mandatory = True),
        "src_prefix": attr.string(mandatory = True),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)

def _nitro_cmake_native_impl(ctx):
    out_so = ctx.actions.declare_file("libNitroUIRuntime.so")
    out_hermes = ctx.actions.declare_file("libhermesvm.so")
    out_jsi = ctx.actions.declare_file("libjsi.so")
    out_cxx = ctx.actions.declare_file("libc++_shared.so")

    ndk_home = ANDROID_NDK_HOME
    if not ndk_home:
        fail("ANDROID_NDK_HOME is empty; run inside devShells.x86_64-linux.bazel.")

    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    srcs = ctx.files.srcs
    nm_tar = ctx.file.node_modules
    prepared_tar = ctx.file.prepared
    framework_c = ctx.file.framework_c
    fbjni_aar = ctx.file.fbjni_aar

    abi = ctx.attr.abi
    triple = {
        "arm64-v8a": "aarch64-linux-android",
        "x86_64": "x86_64-linux-android",
        "armeabi-v7a": "arm-linux-androideabi",
        "x86": "i686-linux-android",
    }.get(abi)
    if not triple:
        fail("Unsupported Android ABI: " + abi)

    cmd = _COMMON_STAGE_SCRIPT + """app_dir="$4"
prepared_tar="$5"
framework_c="$6"
fbjni_aar="$7"
abi="$8"
api_level="$9"
ndk_home="${10}"
triple="${11}"
out_so="${12}"
out_hermes="${13}"
out_jsi="${14}"
out_cxx="${15}"
shift 15
""" + _COPY_SRCS_SNIPPET + """
tar -xf "$prepared_tar" -C "$workdir"
framework_abs="$workdir/NitroUIFramework.c"
cp "$framework_c" "$framework_abs"

fbjni_dir="$workdir/fbjni-prefab"
nitro_version="$(python3 - "$workdir" "$app_dir" "$fbjni_aar" "$fbjni_dir" "$abi" <<'PY'
import json
import sys
import zipfile
from pathlib import Path

workdir = Path(sys.argv[1]).resolve()
app_dir = workdir / sys.argv[2]
fbjni_aar = Path(sys.argv[3])
fbjni_dir = Path(sys.argv[4])
abi = sys.argv[5]

# Relocate __NITRO_WORKDIR__ placeholders to this sandbox path.
nitro_android = app_dir / ".nitro/android"
for rel_name in ("config.cmake", "modules.cmake", "packages.json", "paths.properties"):
    p = nitro_android / rel_name
    if p.exists():
        text = p.read_text(encoding="utf-8")
        p.write_text(text.replace("__NITRO_WORKDIR__", str(workdir)), encoding="utf-8")

cfg = json.loads((nitro_android / "packages.json").read_text(encoding="utf-8"))

# Extract fbjni prefab headers and shared library for CMake find_package(fbjni).
inc_prefix = "prefab/modules/fbjni/include/"
so_entry = f"prefab/modules/fbjni/libs/android.{abi}/libfbjni.so"
fbjni_dir.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(fbjni_aar, "r") as zf:
    for name in zf.namelist():
        if name.startswith(inc_prefix) and not name.endswith("/"):
            rel = name[len(inc_prefix):]
            dest = fbjni_dir / "include" / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(zf.read(name))
    so_dest = fbjni_dir / "lib" / "libfbjni.so"
    so_dest.parent.mkdir(parents=True, exist_ok=True)
    so_dest.write_bytes(zf.read(so_entry))

(fbjni_dir / "fbjniConfig.cmake").write_text(
    "if(NOT TARGET fbjni::fbjni)\\n"
    "  add_library(fbjni::fbjni SHARED IMPORTED)\\n"
    f'  set_target_properties(fbjni::fbjni PROPERTIES IMPORTED_LOCATION "{(fbjni_dir / "lib/libfbjni.so").as_posix()}" '
    f'INTERFACE_INCLUDE_DIRECTORIES "{(fbjni_dir / "include").as_posix()}")\\n'
    "endif()\\n",
    encoding="utf-8",
)
print(cfg["nitroVersion"])
PY
)"

runtime_android="$(echo "$workdir"/node_modules/.pnpm/nitro-ui-runtime@*/node_modules/nitro-ui-runtime/android)"
build_dir="$workdir/cmake-build"
cmake_bin="$(command -v cmake)"
ninja_bin="$(command -v ninja)"

"$cmake_bin" -S "$runtime_android" -B "$build_dir" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$ndk_home/build/cmake/android.toolchain.cmake" \
  -DCMAKE_MAKE_PROGRAM="$ninja_bin" \
  -DCMAKE_BUILD_TYPE=Release \
  -DANDROID_ABI="$abi" \
  -DANDROID_PLATFORM="android-$api_level" \
  -DANDROID_STL=c++_shared \
  -DNITRO_UI_CORE_VERSION="$nitro_version" \
  -DNITRO_UI_CONFIG_DIRECTORY="$workdir/$app_dir/.nitro/android" \
  -DNITRO_UI_FRAMEWORK_SOURCE="$framework_abs" \
  -Dfbjni_DIR="$fbjni_dir"

cpu_count="$(nproc 2>/dev/null || echo 4)"
default_jobs=$(( cpu_count > 8 ? 8 : cpu_count ))
if [ "$default_jobs" -lt 1 ]; then
  default_jobs=1
fi
ninja_jobs="${FACTORY_NINJA_JOBS:-$default_jobs}"
"$cmake_bin" --build "$build_dir" --target NitroUIRuntime --parallel "$ninja_jobs"

hermes_so="$(find "$build_dir" -name 'libhermesvm.so' -type f | head -n 1)"
jsi_so="$(find "$build_dir" -name 'libjsi.so' -type f | head -n 1)"
if [ -z "$hermes_so" ] || [ -z "$jsi_so" ]; then
  echo "Missing built Hermes/JSI shared library (hermes='$hermes_so', jsi='$jsi_so')" >&2
  exit 1
fi

strip_bin="$ndk_home/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
cp "$build_dir/libNitroUIRuntime.so" "$out_so"
cp "$hermes_so" "$out_hermes"
cp "$jsi_so" "$out_jsi"
cp "$ndk_home/toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib/$triple/libc++_shared.so" "$out_cxx"
chmod u+w "$out_cxx"
# Keep --strip-unneeded (not --strip-all) so .dynsym and C++ ABI symbols stay intact.
"$strip_bin" --strip-unneeded "$out_so" "$out_hermes" "$out_jsi" "$out_cxx"
"""

    args = ctx.actions.args()
    args.add(tools_dir)
    args.add(nm_tar.path)
    args.add(ctx.attr.src_prefix.rstrip("/"))
    args.add(ctx.attr.app_dir.strip("/"))
    args.add(prepared_tar.path)
    args.add(framework_c.path)
    args.add(fbjni_aar.path)
    args.add(abi)
    args.add(str(ctx.attr.api_level))
    args.add(ndk_home)
    args.add(triple)
    args.add(out_so.path)
    args.add(out_hermes.path)
    args.add(out_jsi.path)
    args.add(out_cxx.path)
    args.add_all([f.path for f in srcs])

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset(srcs + [nm_tar, prepared_tar, framework_c, fbjni_aar]),
        mnemonic = "NitroCmakeNative",
        outputs = [out_so, out_hermes, out_jsi, out_cxx],
        progress_message = "Compiling libNitroUIRuntime.so (%s) for %s" % (abi, ctx.label),
        tools = tools,
    )

    return [
        DefaultInfo(files = depset([out_so, out_hermes, out_jsi, out_cxx])),
        OutputGroupInfo(
            cxx_shared = depset([out_cxx]),
            hermesvm_so = depset([out_hermes]),
            jsi_so = depset([out_jsi]),
            runtime_so = depset([out_so]),
        ),
    ]

nitro_cmake_native = rule(
    implementation = _nitro_cmake_native_impl,
    attrs = {
        "abi": attr.string(default = "arm64-v8a", values = ["arm64-v8a", "x86_64", "armeabi-v7a", "x86"]),
        "api_level": attr.int(default = 28),
        "app_dir": attr.string(default = "apps/mobile"),
        "fbjni_aar": attr.label(allow_single_file = True, mandatory = True),
        "framework_c": attr.label(allow_single_file = True, mandatory = True),
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "prepared": attr.label(allow_single_file = True, mandatory = True),
        "src_prefix": attr.string(mandatory = True),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)

def _nitro_strip_aar_libs_impl(ctx):
    out_aar = ctx.actions.declare_file(ctx.attr.name + ".aar")
    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    in_aar = ctx.file.aar

    cmd = r"""set -euo pipefail
tools_dir="$(cd "$1" && pwd)"
in_aar="$2"
out_aar="$3"
shift 3
export PATH="$tools_dir:$PATH"
python3 - "$in_aar" "$out_aar" "$@" <<'PY'
import os
import struct
import sys
import zipfile
from pathlib import Path

ZIP32_LIMIT = 0xFFFFFFFF
ZIP32_ENTRY_LIMIT = 0xFFFF
DOS_TIME_1980 = 0
DOS_DATE_1980 = 0x0021  # 1980-01-01 00:00:00
CHUNK_SIZE = 1024 * 1024
SIG_LFH = b"PK" + bytes((3, 4))
SIG_CD = b"PK" + bytes((1, 2))
SIG_EOCD = b"PK" + bytes((5, 6))

LFH_READ = struct.Struct("<4sHHHHHIIIHH")
LFH_WRITE = struct.Struct("<4sBBHHHHIIIHH")
CD_WRITE = struct.Struct("<4sBBBBHHHHIIIHHHHHII")
EOCD_WRITE = struct.Struct("<4sHHHHIIH")

in_aar = Path(sys.argv[1])
out_aar = Path(sys.argv[2])
excluded = set(sys.argv[3:])


def can_raw_copy(entries):
    if len(entries) >= ZIP32_ENTRY_LIMIT:
        return False
    for info in entries:
        if info.flag_bits & 0x1:
            return False
        if (
            info.compress_size >= ZIP32_LIMIT
            or info.file_size >= ZIP32_LIMIT
            or info.header_offset >= ZIP32_LIMIT
        ):
            return False
        if (
            info.create_version > 0xFF
            or info.create_system > 0xFF
            or info.extract_version > 0xFF
            or info.compress_type > 0xFFFF
            or info.internal_attr > 0xFFFF
            or info.external_attr > ZIP32_LIMIT
            or info.CRC > ZIP32_LIMIT
        ):
            return False
    return True


def copy_raw_zip32(in_path, out_path, entries):
    # Pre-buffer central directory records and copy compressed payloads verbatim.
    cd_records = []
    out_offset = 0
    buf = bytearray(CHUNK_SIZE)
    mv = memoryview(buf)

    with open(in_path, "rb") as fin, open(out_path, "wb") as fout:
        for info in entries:
            fin.seek(info.header_offset)
            lfh = fin.read(LFH_READ.size)
            if len(lfh) != LFH_READ.size:
                raise zipfile.BadZipFile(f"Truncated local file header for {info.filename!r}")
            sig, _ver, _flags, _method, _mtime, _mdate, _crc, _csize, _fsize, lfh_name_len, lfh_extra_len = LFH_READ.unpack(lfh)
            if sig != SIG_LFH:
                raise zipfile.BadZipFile(f"Bad local file header signature for {info.filename!r}")
            if lfh_name_len > 0xFFFF:
                return False

            name_bytes = fin.read(lfh_name_len)
            if len(name_bytes) != lfh_name_len:
                raise zipfile.BadZipFile(f"Truncated filename in local file header for {info.filename!r}")
            if lfh_extra_len:
                fin.seek(lfh_extra_len, os.SEEK_CUR)

            entry_bytes = LFH_WRITE.size + lfh_name_len + info.compress_size
            if out_offset >= ZIP32_LIMIT or out_offset + entry_bytes >= ZIP32_LIMIT:
                return False

            local_header_offset = out_offset
            # Clear data-descriptor bit (0x8) while preserving UTF-8 bit (0x800) and other flags.
            flag_bits = info.flag_bits & ~0x8
            create_version = 20 if info.create_version == 45 else info.create_version
            extract_version = 20 if info.extract_version == 45 else info.extract_version

            fout.write(
                LFH_WRITE.pack(
                    SIG_LFH,
                    extract_version,
                    0,
                    flag_bits,
                    info.compress_type,
                    DOS_TIME_1980,
                    DOS_DATE_1980,
                    info.CRC,
                    info.compress_size,
                    info.file_size,
                    lfh_name_len,
                    0,
                )
            )
            fout.write(name_bytes)

            remaining = info.compress_size
            while remaining:
                want = CHUNK_SIZE if remaining > CHUNK_SIZE else remaining
                n = fin.readinto(mv[:want])
                if not n:
                    raise zipfile.BadZipFile(f"Truncated compressed data for {info.filename!r}")
                fout.write(mv[:n])
                remaining -= n

            out_offset += entry_bytes
            cd_records.append(
                CD_WRITE.pack(
                    SIG_CD,
                    create_version,
                    info.create_system,
                    extract_version,
                    0,
                    flag_bits,
                    info.compress_type,
                    DOS_TIME_1980,
                    DOS_DATE_1980,
                    info.CRC,
                    info.compress_size,
                    info.file_size,
                    lfh_name_len,
                    0,
                    0,
                    0,
                    info.internal_attr,
                    info.external_attr,
                    local_header_offset,
                )
                + name_bytes
            )

        cd_offset = out_offset
        cd_size = sum(len(rec) for rec in cd_records)
        if cd_offset >= ZIP32_LIMIT or cd_size >= ZIP32_LIMIT or cd_offset + cd_size >= ZIP32_LIMIT:
            return False

        for rec in cd_records:
            fout.write(rec)
        fout.write(
            EOCD_WRITE.pack(
                SIG_EOCD,
                0,
                0,
                len(cd_records),
                len(cd_records),
                cd_size,
                cd_offset,
                0,
            )
        )
    return True


def copy_with_zipfile(in_path, out_path, entries):
    with zipfile.ZipFile(in_path, "r") as zin, zipfile.ZipFile(
        out_path, "w", compression=zipfile.ZIP_DEFLATED
    ) as zout:
        for info in entries:
            zi = zipfile.ZipInfo(filename=info.filename, date_time=(1980, 1, 1, 0, 0, 0))
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            zout.writestr(zi, zin.read(info.filename))


with zipfile.ZipFile(in_aar, "r") as zin:
    kept = []
    for info in zin.infolist():
        parts = info.filename.split("/")
        if len(parts) == 3 and parts[0] == "jni" and parts[2] in excluded:
            continue
        kept.append(info)

if not (can_raw_copy(kept) and copy_raw_zip32(in_aar, out_aar, kept)):
    copy_with_zipfile(in_aar, out_aar, kept)
PY
"""

    args = ctx.actions.args()
    args.add(tools_dir)
    args.add(in_aar.path)
    args.add(out_aar.path)
    args.add_all(ctx.attr.exclude_libs)

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset([in_aar]),
        mnemonic = "NitroStripAarLibs",
        outputs = [out_aar],
        progress_message = "Stripping duplicate native libs from %s" % in_aar.basename,
        tools = tools,
    )

    return [DefaultInfo(files = depset([out_aar]))]

nitro_strip_aar_libs = rule(
    implementation = _nitro_strip_aar_libs_impl,
    attrs = {
        "aar": attr.label(allow_single_file = True, mandatory = True),
        "exclude_libs": attr.string_list(mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)
