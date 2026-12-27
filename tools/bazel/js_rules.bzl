"""Starlark rules for building and testing Bun/Node/Vite+ projects in Bazel."""

# When the input is a js_node_modules_tree TreeArtifact, builds a lightweight
# overlay of real writable node_modules dirs + symlinks into the read-only tree
# while preserving relative pnpm workspace symlinks verbatim.
def stage_node_modules_function_snippet():
    return """stage_node_modules() {
  local nm_input="$1"
  local workdir="$2"
  export FACTORY_NM_TREE_DIR=""
  if [ -d "$nm_input" ]; then
    local nm_abs nm_overlay
    nm_abs="$(readlink -f "$nm_input")"
    # Bazel's sandbox can expand a TreeArtifact into per-file symlinks, leaving
    # the directory under the sandbox while files resolve to the output base.
    # Resolve a file in the artifact so staging and path rewrites share one root.
    nm_overlay="$(readlink -f "$nm_input/overlay.json" 2>/dev/null || true)"
    if [ -n "$nm_overlay" ]; then
      nm_abs="$(dirname "$nm_overlay")"
    fi
    export FACTORY_NM_TREE_DIR="$nm_abs/tree"
    python3 - "$nm_abs" "$workdir" <<'PY'
import json
import os
import sys

nm_dir = sys.argv[1]
workdir = sys.argv[2]
tree_dir = os.path.join(nm_dir, "tree")
with open(os.path.join(nm_dir, "overlay.json"), "r", encoding="utf-8") as f:
    plan = json.load(f)

for rel in plan["dirs"]:
    os.makedirs(os.path.join(workdir, rel), exist_ok=True)
for entry in plan["links"]:
    dst = os.path.join(workdir, entry[1])
    if entry[0] == "verbatim":
        os.symlink(entry[2], dst)
    else:
        os.symlink(os.path.join(tree_dir, entry[1]), dst)
PY
  else
    tar -xf "$nm_input" -C "$workdir"
  fi
}
"""

# Expects `nm_input`, `workdir`, and `python3` (on PATH) to be set.
def stage_node_modules_snippet():
    return stage_node_modules_function_snippet() + """stage_node_modules "$nm_input" "$workdir"
"""

def _js_node_modules_tree_impl(ctx):
    out_dir = ctx.actions.declare_directory(ctx.attr.name)
    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    src_tar = ctx.file.src

    cmd = """set -euo pipefail
tools_dir="$(cd "$1" && pwd)"
src_tar="$2"
out_dir="$3"
export PATH="$tools_dir:$PATH"
mkdir -p "$out_dir/tree"
tar -xf "$src_tar" -C "$out_dir/tree"
python3 - "$out_dir" <<'PY'
import json
import os
import sys

out_dir = sys.argv[1]
tree_dir = os.path.join(out_dir, "tree")

nm_roots = set()
stack = [("", tree_dir)]
while stack:
    rel_dir, abs_dir = stack.pop()
    try:
        it = os.scandir(abs_dir)
    except OSError:
        continue
    with it:
        for entry in it:
            if not entry.is_dir(follow_symlinks=False):
                continue
            rel = os.path.join(rel_dir, entry.name) if rel_dir else entry.name
            if entry.name == "node_modules":
                nm_roots.add(rel)
            else:
                stack.append((rel, entry.path))

# Materialize each node_modules root as a real writable directory so tools that
# create .vite/.cache inside node_modules never mutate the read-only TreeArtifact.
materialize = set(nm_roots)

def inside_nm_root(rel_path):
    return any(rel_path == r or rel_path.startswith(r + "/") for r in nm_roots)

# Materialize ancestors of any symlink whose target escapes node_modules roots
# (for example pnpm workspace links pointing at ../../packages/*).
stack = [("", tree_dir)]
while stack:
    rel_dir, abs_dir = stack.pop()
    try:
        it = os.scandir(abs_dir)
    except OSError:
        continue
    with it:
        for entry in it:
            if entry.is_symlink():
                linkname = os.readlink(entry.path)
                rel = os.path.join(rel_dir, entry.name) if rel_dir else entry.name
                if os.path.isabs(linkname):
                    target_outside = True
                else:
                    norm = os.path.normpath(os.path.join(os.path.dirname(rel), linkname))
                    target_outside = not inside_nm_root(norm)
                if target_outside:
                    cur = os.path.dirname(rel)
                    while cur and inside_nm_root(cur):
                        materialize.add(cur)
                        cur = os.path.dirname(cur)
            elif entry.is_dir(follow_symlinks=False):
                rel = os.path.join(rel_dir, entry.name) if rel_dir else entry.name
                stack.append((rel, entry.path))

dirs_out = sorted(materialize)
links_out = []
for rel_dir in dirs_out:
    abs_dir = os.path.join(tree_dir, rel_dir)
    if not os.path.isdir(abs_dir):
        continue
    with os.scandir(abs_dir) as it:
        entries = sorted(it, key=lambda e: e.name)
    for entry in entries:
        rel = os.path.join(rel_dir, entry.name)
        if entry.is_symlink():
            links_out.append(["verbatim", rel, os.readlink(entry.path)])
        elif entry.is_dir(follow_symlinks=False) and rel in materialize:
            continue
        else:
            links_out.append(["tree", rel])

with open(os.path.join(out_dir, "overlay.json"), "w", encoding="utf-8") as f:
    json.dump({"dirs": dirs_out, "links": links_out}, f, separators=(",", ":"))
PY
"""

    args = ctx.actions.args()
    args.add(tools_dir)
    args.add(src_tar.path)
    args.add(out_dir.path)

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset([src_tar]),
        mnemonic = "JsNodeModulesTree",
        outputs = [out_dir],
        progress_message = "Unpacking node_modules TreeArtifact %s" % ctx.label,
        tools = tools,
    )

    return [DefaultInfo(files = depset([out_dir]))]

def _js_node_modules_tree_transition_impl(settings, _attr):
    # node_modules unpacking is configuration-independent. Pin the options that
    # Android split/platform transitions vary so every consumer shares one
    # TreeArtifact instead of unpacking it per configuration.
    return {
        "//command_line_option:platforms": [Label("@bazel_tools//tools:host_platform")],
        "//command_line_option:dynamic_mode": "default",
        "@rules_android//flags:android_platforms": [],
    }

_js_node_modules_tree_transition = transition(
    implementation = _js_node_modules_tree_transition_impl,
    inputs = [
        "//command_line_option:platforms",
        "//command_line_option:dynamic_mode",
        "@rules_android//flags:android_platforms",
    ],
    outputs = [
        "//command_line_option:platforms",
        "//command_line_option:dynamic_mode",
        "@rules_android//flags:android_platforms",
    ],
)

js_node_modules_tree = rule(
    implementation = _js_node_modules_tree_impl,
    cfg = _js_node_modules_tree_transition,
    attrs = {
        "src": attr.label(allow_single_file = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)

def _stage_script(project_dir):
    return """set -euo pipefail
nm_input="$1"
tools_dir="$(cd "$2" && pwd)"
out_path="$3"
shift 3
workdir="$(mktemp -d "${{TMPDIR:-/tmp}}/bazel-js.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/.home/.cache"
export PATH="$tools_dir:$PATH"
export HOME="$workdir/.home"
export XDG_CACHE_HOME="$workdir/.home/.cache"
export BUN_INSTALL_CACHE_DIR="$workdir/.home/.cache/bun"
export npm_config_cache="$workdir/.home/.cache/npm"
export VITE_CACHE_DIR="$workdir/.home/.cache/vite"
export CI=1
prefix="{prefix}"
rels=()
for f in "$@"; do
  rel="${{f#"$prefix/"}}"
  if [ -n "$prefix" ] && [ "$rel" = "$f" ]; then
    mkdir -p "$workdir/$(dirname "$rel")"
    cp "$f" "$workdir/$rel"
  else
    rels+=("$rel")
  fi
done
if [ "${{#rels[@]}}" -gt 0 ]; then
  ( cd "${{prefix:-.}}" && cp --parents -t "$workdir" -- "${{rels[@]}}" )
fi
""".format(prefix = project_dir.rstrip("/")) + stage_node_modules_snippet()

def _js_binary_impl(ctx):
    out = ctx.actions.declare_file(ctx.attr.out or ctx.label.name)
    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    srcs = ctx.files.srcs
    nm_tar = ctx.file.node_modules

    cmd = _stage_script(ctx.label.package) + """(
  cd "$workdir"
  {build_cmd}
)
cp "$workdir/{artifact_path}" "$out_path"
chmod 0755 "$out_path"
""".format(
        artifact_path = ctx.attr.artifact_path,
        build_cmd = ctx.attr.build_cmd,
    )

    args = ctx.actions.args()
    args.add(nm_tar.path)
    args.add(tools_dir)
    args.add(out.path)
    args.add_all([f.path for f in srcs])

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset(srcs + [nm_tar]),
        mnemonic = "JsBinaryBuild",
        outputs = [out],
        progress_message = "Building %s" % ctx.label,
        tools = tools,
    )

    return [DefaultInfo(executable = out, files = depset([out]))]

js_binary = rule(
    implementation = _js_binary_impl,
    attrs = {
        "artifact_path": attr.string(mandatory = True),
        "build_cmd": attr.string(mandatory = True),
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "out": attr.string(default = ""),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
    executable = True,
)

def _js_dist_dir_impl(ctx):
    out_dir = ctx.actions.declare_directory(ctx.attr.out_dir or ctx.label.name)
    tools = ctx.files._tools
    tools_dir = tools[0].dirname
    srcs = ctx.files.srcs
    nm_tar = ctx.file.node_modules

    cmd = _stage_script(ctx.label.package) + """(
  cd "$workdir"
  {build_cmd}
)
mkdir -p "$out_path"
cp -a "$workdir/{dist_path}/." "$out_path/"
""".format(
        build_cmd = ctx.attr.build_cmd,
        dist_path = ctx.attr.dist_path.rstrip("/"),
    )

    args = ctx.actions.args()
    args.add(nm_tar.path)
    args.add(tools_dir)
    args.add(out_dir.path)
    args.add_all([f.path for f in srcs])

    ctx.actions.run_shell(
        arguments = [args],
        command = cmd,
        inputs = depset(srcs + [nm_tar]),
        mnemonic = "JsDistBuild",
        outputs = [out_dir],
        progress_message = "Building %s" % ctx.label,
        tools = tools,
    )

    return [DefaultInfo(files = depset([out_dir]))]

js_dist_dir = rule(
    implementation = _js_dist_dir_impl,
    attrs = {
        "build_cmd": attr.string(mandatory = True),
        "dist_path": attr.string(mandatory = True),
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "out_dir": attr.string(default = ""),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)

def _js_test_impl(ctx):
    runner = ctx.actions.declare_file(ctx.label.name + "_runner.sh")
    tools = ctx.files._tools
    srcs = ctx.files.srcs
    nm_input = ctx.file.node_modules

    src_lines = "\n".join(["  '%s'" % f.short_path.replace("'", "'\\''") for f in srcs])
    script = """#!/usr/bin/env bash
set -euo pipefail
root_dir="$PWD"
nm_input="$(readlink -f "$root_dir/{nm_input}")"
tools_dir="$(dirname "$(readlink -f "$root_dir/{first_tool}")")"
workdir="$(mktemp -d "${{TEST_TMPDIR:-/tmp}}/bazel-js-test.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/.home/.cache"
export PATH="$tools_dir:$PATH"
export HOME="$workdir/.home"
export XDG_CACHE_HOME="$workdir/.home/.cache"
export BUN_INSTALL_CACHE_DIR="$workdir/.home/.cache/bun"
export npm_config_cache="$workdir/.home/.cache/npm"
export VITE_CACHE_DIR="$workdir/.home/.cache/vite"
export CI=1
prefix="{prefix}"
srcs=(
{src_lines}
)
rels=()
for f in "${{srcs[@]}}"; do
  rel="${{f#"$prefix/"}}"
  if [ -n "$prefix" ] && [ "$rel" = "$f" ]; then
    mkdir -p "$workdir/$(dirname "$rel")"
    cp "$root_dir/$f" "$workdir/$rel"
  else
    rels+=("$rel")
  fi
done
if [ "${{#rels[@]}}" -gt 0 ]; then
  ( cd "$root_dir/${{prefix:-.}}" && cp --parents -t "$workdir" -- "${{rels[@]}}" )
fi
""".format(
        first_tool = tools[0].short_path,
        nm_input = nm_input.short_path,
        prefix = ctx.label.package.rstrip("/"),
        src_lines = src_lines,
    ) + stage_node_modules_snippet() + """cd "$workdir"
{test_cmd}
""".format(
        test_cmd = ctx.attr.test_cmd,
    )

    ctx.actions.write(
        content = script,
        is_executable = True,
        output = runner,
    )

    runfiles = ctx.runfiles(files = srcs + tools + [nm_input])
    return [DefaultInfo(executable = runner, runfiles = runfiles)]

js_test = rule(
    implementation = _js_test_impl,
    attrs = {
        "node_modules": attr.label(allow_single_file = True, mandatory = True),
        "srcs": attr.label_list(allow_files = True, mandatory = True),
        "test_cmd": attr.string(mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
    test = True,
)
