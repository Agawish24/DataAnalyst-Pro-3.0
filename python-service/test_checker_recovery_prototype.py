"""Tests for the isolated Tree-sitter Python recovery prototype."""

import unittest

from checker_recovery_prototype import inspect_python_syntax


class TreeSitterRecoveryPrototypeTests(unittest.TestCase):
    def test_valid_python_with_delimiters_inside_strings_and_comments(self):
        source = (
            'payload = "([)] } ]"\n'
            "pattern = r'[(]{2,3}'\n"
            "# unmatched-looking delimiters: ((( ]]] }}}\n"
            "def valid(value):\n"
            "    return value\n"
        )
        result = inspect_python_syntax(source)
        self.assertFalse(result["has_error"])
        self.assertEqual(result["diagnostics"], [])
        self.assertFalse(result["truncated"])

    def test_reports_syntax_error_with_one_based_line_and_column(self):
        result = inspect_python_syntax("first = 1\nif True\n    second = 2\n")
        self.assertTrue(result["has_error"])
        self.assertTrue(result["diagnostics"])
        self.assertTrue(all(item["line"] >= 1 for item in result["diagnostics"]))
        self.assertTrue(all(item["column"] >= 1 for item in result["diagnostics"]))

    def test_reports_recovery_nodes_for_invalid_source_without_assuming_full_recovery(self):
        # Tree-sitter may recover into one broad ERROR region. Do not assume
        # every independent syntax defect becomes a separate diagnostic.
        source = "if True\n    first = 1\n\nwhile True\n    second = 2\n"
        result = inspect_python_syntax(source)
        self.assertTrue(result["has_error"])
        self.assertTrue(result["diagnostics"])

    def test_rejects_non_string_input(self):
        with self.assertRaises(TypeError):
            inspect_python_syntax(b"x = 1")

    def test_enforces_source_size_limit(self):
        with self.assertRaises(ValueError):
            inspect_python_syntax("x" * (100 * 1024 + 1))


if __name__ == "__main__":
    unittest.main()
