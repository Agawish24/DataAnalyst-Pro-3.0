"""Unit tests for torture_test.py benchmark accounting."""

import unittest
from unittest.mock import patch

import torture_test


class BenchmarkMetricTests(unittest.TestCase):
    def test_defect_recall_and_clean_false_positives_use_separate_denominators(self):
        cases = [
            ("detected_defect", "code1", "needle"),
            ("missed_defect", "code2", "missing"),
            ("clean_pass", "code3", None),
            ("clean_false_positive", "code4", None),
            ("crashed_defect", "code5", "expected"),
        ]
        outputs = [
            [{"message": "needle found"}],
            [{"message": "different diagnostic"}],
            [],
            [{"message": "unexpected warning"}],
            RuntimeError("simulated checker crash"),
        ]

        with patch.object(torture_test, "run_checks", side_effect=outputs):
            tp, positives, clean_passes, clean_total, details = (
                torture_test.run_language_suite("test", cases, "python")
            )

        self.assertEqual((tp, positives), (1, 3))
        self.assertEqual((clean_passes, clean_total), (1, 2))
        self.assertEqual(
            [case["detected"] for case in details],
            [True, False, True, False, False],
        )
        self.assertEqual(len(details), len(cases))


if __name__ == "__main__":
    unittest.main()
