import unittest

from checker import run_checks


class PythonSyntaxParserTests(unittest.TestCase):
    def test_reports_real_python_syntax_error(self):
        errors = run_checks("python", "def broken(:\n    return 1")
        self.assertTrue(errors)
        self.assertEqual(errors[0]["type"], "error")
        self.assertIn("Python syntax error", errors[0]["message"])
        self.assertGreaterEqual(errors[0]["line"], 1)

    def test_accepts_multiline_valid_python(self):
        code = """
def calculate(values):
    total = sum(values)
    return total / len(values)

result = calculate([1, 2, 3])
"""
        errors = run_checks("python", code)
        self.assertEqual(errors, [])

    def test_accepts_valid_nested_and_multiline_expressions(self):
        code = """
async def load(client):
    response = await client.get(
        "/items",
        params={"limit": 10, "active": True},
    )
    return response
"""
        errors = run_checks("python", code)
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main()
