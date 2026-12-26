"""Repository extension exposing Nix-pinned host tools to Bazel actions."""

def _resolve_tool(rctx, env_name, fallback_name, required = True):
    path = rctx.os.environ.get(env_name)
    if path:
        return path
    found = rctx.which(fallback_name)
    if found:
        return str(found)
    if required:
        fail("%s not found; run inside devShells.x86_64-linux.bazel or set %s" % (fallback_name, env_name))
    return ""

def _factory_tools_impl(rctx):
    libstdcpp = rctx.os.environ.get("FACTORY_LIBSTDCPP_DIR", "")
    ld_prefix = 'export LD_LIBRARY_PATH="%s${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\n' % libstdcpp if libstdcpp else ""

    tools = {
        "bun": (_resolve_tool(rctx, "FACTORY_BUN", "bun"), True),
        "cmake": (_resolve_tool(rctx, "FACTORY_CMAKE", "cmake", required = False), False),
        "ffmpeg": (_resolve_tool(rctx, "FACTORY_FFMPEG", "ffmpeg", required = False), False),
        "ffprobe": (_resolve_tool(rctx, "FACTORY_FFPROBE", "ffprobe", required = False), False),
        "git": (_resolve_tool(rctx, "FACTORY_GIT", "git", required = False), False),
        "mecab": (_resolve_tool(rctx, "FACTORY_MECAB", "mecab", required = False), False),
        "ninja": (_resolve_tool(rctx, "FACTORY_NINJA", "ninja", required = False), False),
        "node": (_resolve_tool(rctx, "FACTORY_NODE", "node"), True),
        "pnpm": (_resolve_tool(rctx, "FACTORY_PNPM", "pnpm"), True),
        "python3": (_resolve_tool(rctx, "FACTORY_PYTHON", "python3"), False),
    }

    ndk_home = rctx.os.environ.get("ANDROID_NDK_HOME", "")

    exported = []
    for name, (target, needs_ld) in tools.items():
        if not target:
            continue
        prefix = ld_prefix if needs_ld else ""
        if name == "pnpm":
            prefix += "export npm_config_manage_package_manager_versions=false\n"
        rctx.file(
            "bin/" + name,
            "#!/bin/sh\n" + prefix + 'exec "%s" "$@"\n' % target,
            executable = True,
        )
        exported.append("bin/" + name)

    exported_lines = "\n".join(['    "%s",' % p for p in sorted(exported)])
    rctx.file(
        "ndk.bzl",
        'ANDROID_NDK_HOME = "%s"\n' % ndk_home.replace("\\", "\\\\").replace('"', '\\"'),
    )
    rctx.file(
        "BUILD.bazel",
        """exports_files([
{exported}
    "ndk.bzl",
])

filegroup(
    name = "all_tools",
    srcs = [
{exported}
    ],
    visibility = ["//visibility:public"],
)
""".format(exported = exported_lines),
    )
    return rctx.repo_metadata(reproducible = True)

_factory_tools_repo = repository_rule(
    implementation = _factory_tools_impl,
    environ = [
        "ANDROID_NDK_HOME",
        "FACTORY_BUN",
        "FACTORY_CMAKE",
        "FACTORY_FFMPEG",
        "FACTORY_FFPROBE",
        "FACTORY_GIT",
        "FACTORY_LIBSTDCPP_DIR",
        "FACTORY_MECAB",
        "FACTORY_NINJA",
        "FACTORY_NODE",
        "FACTORY_PNPM",
        "FACTORY_PYTHON",
    ],
)

def _factory_tools_ext_impl(_mctx):
    _factory_tools_repo(name = "factory_tools")

factory_tools = module_extension(
    implementation = _factory_tools_ext_impl,
)
