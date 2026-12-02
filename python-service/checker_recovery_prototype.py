"""Experimental Tree-sitter syntax diagnostics for Python.

This module is a comparison prototype only. It does not replace checker.py,
and its ERROR/missing nodes are parser-recovery signals, not guaranteed
one-to-one user diagnostics.
"""

from tree_sitter import Language, Parser
import tree_sitter_python

MAX_SOURCE_BYTES = 100 * 1024
MAX_DIAGNOSTICS = 100

_PYTHON_LANGUAGE = Language(tree_sitter_python.language())


def inspect_python_syntax(source):
    """Return Tree-sitter syntax-recovery nodes with 1-based line positions."""
    if not isinstance(source, str):
        raise TypeError("source must be str")

    source_bytes = source.encode("utf-8")
    if len(source_bytes) > MAX_SOURCE_BYTES:
        raise ValueError("source exceeds 100 KB limit")

    parser = Parser(_PYTHON_LANGUAGE)
    tree = parser.parse(source_bytes)
    diagnostics = []
    stack = [tree.root_node]

    while stack and len(diagnostics) < MAX_DIAGNOSTICS:
        node = stack.pop()
        if node.is_error or node.is_missing:
            start_row, start_column = node.start_point
            end_row, end_column = node.end_point
            raw_excerpt = source_bytes[node.start_byte:node.end_byte]
            diagnostics.append({
                "kind": "missing" if node.is_missing else "error",
                "node_type": node.type,
                "line": start_row + 1,
                "column": start_column + 1,
                "end_line": end_row + 1,
                "end_column": end_column + 1,
                "excerpt": raw_excerpt.decode("utf-8", errors="replace")[:160],
            })
        stack.extend(reversed(node.children))

    diagnostics.sort(key=lambda item: (
        item["line"], item["column"], item["end_line"], item["end_column"],
        item["kind"], item["node_type"],
    ))
    return {
        "has_error": tree.root_node.has_error,
        "diagnostics": diagnostics,
        "truncated": bool(stack),
    }
