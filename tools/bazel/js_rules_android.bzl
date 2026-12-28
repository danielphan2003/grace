"""Android-pinned variants of rules from tools/bazel/js_rules.bzl.

Keep rules_android references in this file so generic consumers can load
js_rules.bzl without depending on rules_android.
"""

load("//tools/bazel:js_rules.bzl", "js_node_modules_tree_impl")

# Single rules_android option reference shared by Android-pinned transitions.
ANDROID_PLATFORMS_FLAG = "@rules_android//flags:android_platforms"

def _js_node_modules_tree_android_transition_impl(settings, _attr):
    # node_modules unpacking is configuration-independent. Pin the options that
    # rules_android split/platform transitions vary so Android consumers share
    # one TreeArtifact instead of unpacking it per configuration.
    return {
        "//command_line_option:platforms": [Label("@bazel_tools//tools:host_platform")],
        "//command_line_option:dynamic_mode": "default",
        ANDROID_PLATFORMS_FLAG: [],
    }

_js_node_modules_tree_android_transition = transition(
    implementation = _js_node_modules_tree_android_transition_impl,
    inputs = [
        "//command_line_option:platforms",
        "//command_line_option:dynamic_mode",
        ANDROID_PLATFORMS_FLAG,
    ],
    outputs = [
        "//command_line_option:platforms",
        "//command_line_option:dynamic_mode",
        ANDROID_PLATFORMS_FLAG,
    ],
)

js_node_modules_tree_android = rule(
    implementation = js_node_modules_tree_impl,
    cfg = _js_node_modules_tree_android_transition,
    attrs = {
        "src": attr.label(allow_single_file = True, mandatory = True),
        "_tools": attr.label(default = Label("@factory_tools//:all_tools")),
    },
)
