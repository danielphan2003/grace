"""Starlark rules for building and testing Bun/Node/Vite+ projects in Bazel."""

def _stage_script(project_dir):
    return """set -euo pipefail
nm_tar="$1"
tools_dir="$(cd "$2" && pwd)"
out_path="$3"
shift 3
workdir="$(mktemp -d "${{TMPDIR:-/tmp}}/bazel-js.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/.home"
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
tar -xf "$nm_tar" -C "$workdir"
export PATH="$tools_dir:$PATH"
export HOME="$workdir/.home"
export XDG_CACHE_HOME="$workdir/.home/.cache"
export CI=1
""".format(prefix = project_dir.rstrip("/"))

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
    nm_tar = ctx.file.node_modules

    src_lines = "\n".join(["  '%s'" % f.short_path.replace("'", "'\\''") for f in srcs])
    script = """#!/usr/bin/env bash
set -euo pipefail
root_dir="$PWD"
nm_tar="$(readlink -f "$root_dir/{nm_tar}")"
tools_dir="$(dirname "$(readlink -f "$root_dir/{first_tool}")")"
workdir="$(mktemp -d "${{TEST_TMPDIR:-/tmp}}/bazel-js-test.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/.home"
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
tar -xf "$nm_tar" -C "$workdir"
export PATH="$tools_dir:$PATH"
export HOME="$workdir/.home"
export XDG_CACHE_HOME="$workdir/.home/.cache"
export CI=1
cd "$workdir"
{test_cmd}
""".format(
        first_tool = tools[0].short_path,
        nm_tar = nm_tar.short_path,
        prefix = ctx.label.package.rstrip("/"),
        src_lines = src_lines,
        test_cmd = ctx.attr.test_cmd,
    )

    ctx.actions.write(
        content = script,
        is_executable = True,
        output = runner,
    )

    runfiles = ctx.runfiles(files = srcs + tools + [nm_tar])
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
