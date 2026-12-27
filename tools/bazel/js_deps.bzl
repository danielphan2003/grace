"""Repository extension that materializes locked Bun and pnpm dependencies."""

def _resolve_tool(rctx, env_name, fallback_name):
    path = rctx.os.environ.get(env_name)
    if path:
        return path
    found = rctx.which(fallback_name)
    if found:
        return str(found)
    fail("%s not found; run inside devShells.x86_64-linux.bazel or set %s" % (fallback_name, env_name))

def _stage_manifests(rctx):
    prefix = rctx.attr.root_prefix.rstrip("/")
    pairs = []
    for label in rctx.attr.manifests:
        src = rctx.path(label)
        rctx.watch(src)
        rel = label.package + "/" + label.name if label.package else label.name
        if prefix and rel.startswith(prefix + "/"):
            rel = rel[len(prefix) + 1:]
        pairs.append((str(src), rel))
    return pairs

def _shell_quote(value):
    return "'" + value.replace("'", "'\"'\"'") + "'"

def _manifest_stage_lines(pairs):
    """Return POSIX sh lines that stage manifests by batching shared source roots."""
    parent_dirs = ["work/.home", "work/.store"]
    seen_dirs = {
        "work/.home": True,
        "work/.store": True,
    }
    root_groups = {}
    root_order = []
    unmatched = []

    for src, rel in pairs:
        if "/" in rel:
            parent = "work/" + rel.rsplit("/", 1)[0]
            if parent not in seen_dirs:
                seen_dirs[parent] = True
                parent_dirs.append(parent)
        suffix = "/" + rel
        if rel and not rel.startswith("/") and ".." not in rel.split("/") and src.endswith(suffix):
            root = src[:-len(suffix)] or "/"
            if root not in root_groups:
                root_groups[root] = []
                root_order.append(root)
            root_groups[root].append(rel)
        else:
            unmatched.append((src, rel))

    lines = [
        "set -eu",
        "mkdir -p -- " + " ".join([_shell_quote(d) for d in parent_dirs]),
    ]

    batched = []
    fallbacks = []
    for root in root_order:
        rels = root_groups[root]
        if len(rels) >= 2:
            batched.append((root, rels))
        else:
            rel = rels[0]
            src = ("" if root == "/" else root) + "/" + rel
            fallbacks.append((src, rel))
    fallbacks.extend(unmatched)

    if batched:
        lines.append('work_dir="$PWD/work"')
        for root, rels in batched:
            quoted_rels = " ".join([_shell_quote(r) for r in rels])
            lines.append('(cd -- %s && cp --parents -t "$work_dir" -- %s)' % (_shell_quote(root), quoted_rels))

    for src, rel in fallbacks:
        lines.append("cp -- %s %s" % (_shell_quote(src), _shell_quote("work/" + rel)))

    return lines

def _js_deps_impl(rctx):
    manager = rctx.attr.manager
    libstdcpp = rctx.os.environ.get("FACTORY_LIBSTDCPP_DIR", "")
    node_bin = _resolve_tool(rctx, "FACTORY_NODE", "node")

    if manager == "bun":
        tool_bin = _resolve_tool(rctx, "FACTORY_BUN", "bun")
    elif manager == "pnpm":
        tool_bin = _resolve_tool(rctx, "FACTORY_PNPM", "pnpm")
    else:
        fail("unsupported JS package manager: " + manager)

    cache_subdir = "bun-cache" if manager == "bun" else "pnpm-store"
    stage_lines = _manifest_stage_lines(_stage_manifests(rctx))
    stage_lines.extend([
        'cache_dir="$PWD/work/.store"',
        'case "${HOME:-}" in',
        "  /*)",
        '    if mkdir -p "$HOME/.cache/bazel/%s" 2>/dev/null && [ -w "$HOME/.cache/bazel/%s" ]; then' % (cache_subdir, cache_subdir),
        '      cache_dir="$HOME/.cache/bazel/%s"' % cache_subdir,
        "    fi",
        "    ;;",
        "esac",
    ])

    node_dir = node_bin.rsplit("/", 1)[0]
    env_exports = [
        'export HOME="$PWD/work/.home"',
        'export XDG_CACHE_HOME="$PWD/work/.home/.cache"',
        'export PATH="%s:$PATH"' % node_dir,
        "export npm_config_manage_package_manager_versions=false",
    ]
    if libstdcpp:
        env_exports.append('export LD_LIBRARY_PATH="%s${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"' % libstdcpp)

    if manager == "bun":
        install_cmd = '"%s" install --frozen-lockfile --cache-dir "$cache_dir" --cwd "$PWD/work"' % tool_bin
    else:
        install_cmd = '(cd work && "%s" install --frozen-lockfile --store-dir "$cache_dir")' % tool_bin

    pack_cmd = """(
  cd work
  find . -name node_modules -prune -print0 | LC_ALL=C sort -z | tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --null -T - -cf "$OLDPWD/node_modules.tar"
)
rm -rf work
"""

    script = "\n".join(stage_lines + env_exports + [install_cmd, pack_cmd])
    res = rctx.execute(["/bin/sh", "-c", script])
    if res.return_code != 0:
        fail("%s install failed for %s:\n%s\n%s" % (manager, rctx.name, res.stdout, res.stderr))

    rctx.file(
        "BUILD.bazel",
        """exports_files([
    "node_modules.tar",
])
""",
    )
    return rctx.repo_metadata(reproducible = True)

_js_deps_repo = repository_rule(
    implementation = _js_deps_impl,
    attrs = {
        "manager": attr.string(mandatory = True, values = ["bun", "pnpm"]),
        "manifests": attr.label_list(allow_files = True, mandatory = True),
        "root_prefix": attr.string(default = ""),
    },
    environ = [
        "FACTORY_BUN",
        "FACTORY_LIBSTDCPP_DIR",
        "FACTORY_NODE",
        "FACTORY_PNPM",
    ],
)

_install_tag = tag_class(
    attrs = {
        "manifests": attr.label_list(allow_files = True, mandatory = True),
        "name": attr.string(mandatory = True),
        "root_prefix": attr.string(default = ""),
    },
)

def _js_deps_ext_impl(mctx):
    for mod in mctx.modules:
        for tag in mod.tags.bun_install:
            _js_deps_repo(
                name = tag.name,
                manager = "bun",
                manifests = tag.manifests,
                root_prefix = tag.root_prefix,
            )
        for tag in mod.tags.pnpm_install:
            _js_deps_repo(
                name = tag.name,
                manager = "pnpm",
                manifests = tag.manifests,
                root_prefix = tag.root_prefix,
            )

js_deps = module_extension(
    implementation = _js_deps_ext_impl,
    tag_classes = {
        "bun_install": _install_tag,
        "pnpm_install": _install_tag,
    },
)
