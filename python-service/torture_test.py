#!/usr/bin/env python3
"""
Torture test suite for checker.py static analysis engine.

Design: isolated defect cases plus clean regression cases for each language (case counts are derived from the test lists).
Each test case contains exactly ONE deliberate defect and asserts that the
checker detects it (True Positive). Clean cases (expected=None) assert that
NO error is reported.

This enables honest precision/recall metrics:
  - Recall = Detected / 50 (capped at 100%, never >100%)
  - False-positive rate = flagged clean programs / total clean programs
  - PASS threshold: >= 90% recall (45+/50 isolated defects)

Run:  python torture_test.py
"""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from checker import run_checks

# ===========================================================================
# SQL TORTURE TESTS — 50 isolated single-defect cases
# ===========================================================================

SQL_TESTS = [
    # 1-5: Trailing commas
    ("sql_trailing_comma_before_from", "SELECT a, FROM t;", "trailing comma"),
    ("sql_trailing_comma_before_where", "SELECT a, b, FROM t WHERE x=1;", "trailing comma"),
    ("sql_trailing_comma_before_group", "SELECT a, b FROM t GROUP BY a,;", "trailing comma"),
    ("sql_trailing_comma_before_order", "SELECT a FROM t ORDER BY a,;", "trailing comma"),
    ("sql_trailing_comma_before_paren", "SELECT (a, ) FROM t;", "trailing comma"),

    # 6-8: NULL comparison
    ("sql_equals_null", "SELECT * FROM t WHERE a = NULL;", "IS NULL"),
    ("sql_not_equals_null", "SELECT * FROM t WHERE a != NULL;", "IS NOT NULL"),
    ("sql_less_greater_null", "SELECT * FROM t WHERE a <> NULL;", "IS NOT NULL"),

    # 9-10: Unclosed quotes
    ("sql_unclosed_single", "SELECT * FROM t WHERE a = 'hello;", "unclosed single quote"),
    ("sql_unclosed_double", 'SELECT * FROM t WHERE a = "hello', "unclosed double quote"),

    # 11-12: Escaped quotes (clean - should NOT be flagged)
    ("sql_escaped_single_ok", "SELECT * FROM t WHERE a = 'it''s';", None),
    ("sql_escaped_double_ok", 'SELECT * FROM t WHERE a = "he said ""hi""";', None),

    # 13-15: Unmatched parentheses
    ("sql_unmatched_open", "SELECT * FROM t WHERE (a = 1;", "unmatched parentheses"),
    ("sql_unmatched_close", "SELECT * FROM t WHERE a = 1);", "unmatched parentheses"),
    ("sql_nested_paren_mismatch", "SELECT * FROM t WHERE ((a = 1);", "unmatched parentheses"),

    # 16-17: JOIN missing ON/USING
    ("sql_join_missing_on", "SELECT * FROM a JOIN b WHERE a.id=b.id;", "JOIN missing ON or USING"),
    ("sql_join_missing_using", "SELECT * FROM a JOIN b;", "JOIN missing ON or USING"),

    # 18-23: Dangling operators
    ("sql_dangling_and", "SELECT * FROM t WHERE a = 1 AND;", "dangling operator"),
    ("sql_dangling_or", "SELECT * FROM t WHERE a = 1 OR;", "dangling operator"),
    ("sql_dangling_like", "SELECT * FROM t WHERE a LIKE;", "dangling operator"),
    ("sql_dangling_in", "SELECT * FROM t WHERE a IN;", "dangling operator"),
    ("sql_dangling_between", "SELECT * FROM t WHERE a BETWEEN;", "dangling operator"),
    ("sql_dangling_eq", "SELECT * FROM t WHERE a =;", "dangling operator"),

    # 24-27: Empty constructs
    ("sql_empty_in", "SELECT * FROM t WHERE a IN();", "empty IN()"),
    ("sql_empty_values", "INSERT INTO t (a) VALUES();", "empty VALUES()"),
    ("sql_empty_check", "CREATE TABLE t (a INT CHECK());", "empty CHECK()"),

    # 28-29: UNION column count
    ("sql_union_col_mismatch", "SELECT a, b FROM t1 UNION SELECT c FROM t2;", "UNION column count"),
    ("sql_union_all_ok", "SELECT a FROM t1 UNION ALL SELECT b FROM t2;", None),

    # 30-31: CASE missing END
    ("sql_case_missing_end", "SELECT CASE WHEN a=1 THEN 'x' FROM t;", "CASE missing END"),
    ("sql_case_ok", "SELECT CASE WHEN a=1 THEN 'x' ELSE 'y' END FROM t;", None),

    # 32-33: LIMIT/OFFSET negative
    ("sql_limit_negative", "SELECT * FROM t LIMIT -5;", "LIMIT cannot be negative"),
    ("sql_offset_negative", "SELECT * FROM t OFFSET -3;", "OFFSET cannot be negative"),

    # 34-35: SQL tautology
    ("sql_tautology_or_1_eq_1", "SELECT * FROM t WHERE x=1 OR 1=1;", "SQL tautology"),
    ("sql_tautology_ok", "SELECT * FROM t WHERE x=1 OR y=2;", None),

    # 36-37: Division by zero, invalid hex
    ("sql_div_by_zero", "SELECT 1 / 0 FROM t;", "division by zero"),
    ("sql_invalid_hex", "SELECT 0xGG FROM t;", "invalid hexadecimal"),

    # 38-39: Double NOT, invalid number
    ("sql_double_not", "SELECT * FROM t WHERE NOT NOT a=1;", "double NOT"),
    ("sql_invalid_number", "SELECT 1.2.3 FROM t;", "invalid number"),

    # 40-41: Double semicolon, missing trailing semicolon
    ("sql_double_semicolon", "SELECT * FROM t;;", "double semicolon"),
    ("sql_missing_trailing_semicolon", "SELECT * FROM t", "Missing trailing semicolon"),

    # 42-43: Invalid operators
    ("sql_invalid_op_gt_gt", "SELECT * FROM t WHERE a >> 5;", "Invalid operator >>"),
    ("sql_invalid_op_eq_eq_eq", "SELECT * FROM t WHERE a === 5;", "Invalid operator ==="),

    # 44-45: Keyword typos
    ("sql_typo_selct", "SELCT * FROM t;", "keyword typo"),
    ("sql_typo_inser", "INSER INTO t (a) VALUES (1);", "keyword typo"),

    # 46-47: INSERT column/value mismatch
    ("sql_insert_count_mismatch", "INSERT INTO t (a, b) VALUES (1);", "INSERT column/value count mismatch"),

    # 48-49: Window clause errors
    ("sql_window_partition_order", "SELECT * FROM t WINDOW w AS (PARTITION BY ORDER BY a);", "invalid window clause order"),
    ("sql_unbounded_no_dir", "SELECT * FROM t WHERE UNBOUNDED;", "UNBOUNDED must be followed by"),

    # 50: Unclosed block comment
    ("sql_unclosed_block_comment", "SELECT * FROM t /* unclosed comment;", "Unclosed /* ... */ block comment"),
]

# ===========================================================================
# PYTHON TORTURE TESTS — 50 isolated single-defect cases
# ===========================================================================

PYTHON_TESTS = [
    # 1-3: Mutable defaults
    ("py_mutable_default_list", "def f(x=[]): pass;", "Mutable default argument"),
    ("py_mutable_default_dict", "def f(x={}): pass;", "Mutable default argument"),
    ("py_mutable_default_kw", "def f(x=[], y={}): pass;", "Mutable default argument"),

    # 4-5: Bare except
    ("py_bare_except", "try:\n    pass\nexcept:\n    pass;", "Bare except:"),
    ("py_bare_except_nested", "try:\n    try:\n        pass\n    except:\n        pass\nexcept:\n    pass;", "Bare except:"),

    # 6-7: == None / != None
    ("py_eq_none", "if x == None: pass;", "is None instead of == None"),
    ("py_ne_none", "if x != None: pass;", "is not None instead of != None"),

    # 8-9: type(x) == Y
    ("py_type_eq_left", "if type(x) == int: pass;", "isinstance(x, Y) instead of type(x) == Y"),
    ("py_type_eq_right", "if int == type(x): pass;", "isinstance(x, Y) instead of type(x) == Y"),

    # 10: Empty f-string
    ("py_empty_fstring", 'x = f"hello"', "Empty f-string"),

    # 11-13: Division/modulo by zero
    ("py_div_zero", "x = 1 / 0;", "division/modulo by zero"),
    ("py_mod_zero", "x = 5 % 0;", "division/modulo by zero"),
    ("py_floordiv_zero", "x = 10 // 0;", "division/modulo by zero"),

    # 14: assert tuple trap
    ("py_assert_tuple", "assert (False, 'msg');", "assert tuple trap"),

    # 15-17: Wrong builtin args
    ("py_list_multi_arg", "x = list(1, 2);", "wrong builtin arguments"),
    ("py_abs_string", 'x = abs("a")', "wrong builtin arguments"),
    ("py_len_number", "x = len(5);", "wrong builtin arguments"),

    # 18-20: Unreachable code
    ("py_unreachable_return", "def f():\n    return 1\n    x = 2;", "Unreachable code"),
    ("py_unreachable_break", "while True:\n    break\n    x = 1;", "Unreachable code"),
    ("py_unreachable_continue", "for x in y:\n    continue\n    x = 1;", "Unreachable code"),

    # 21-22: Undefined variables
    ("py_undefined_var", "print(undefined_var);", "Undefined variable"),
    ("py_undefined_after_use", "x = undefined_var + 1;", "Undefined variable"),

    # 23-24: Syntax errors
    ("py_missing_colon", "if x == 1\n    pass;", "Missing colon"),
    ("py_wrong_raise", 'raise ValueError("msg")', None),

    # 25: print statement
    ("py_print_statement", "print 'hello';", "print statement style"),

    # 26: sys.exit too many args
    ("py_sys_exit_multi", "sys.exit(0, 1);", "sys.exit() takes at most 1 argument"),

    # 27-30: Clean cases (should NOT be flagged)
    ("py_fstring_ok", 'name = "world"\nx = f"hello {name}"', None),
    ("py_assert_ok", "assert False, 'msg'", None),
    ("py_is_none_ok", "x = 1\nif x is not None: pass", None),
    ("py_type_ok", "x = 1\nif isinstance(x, int): pass", None),

    # 31-34: More defects
    ("py_bare_except2", "try:\n    x = 1\nexcept:\n    x = 2;", "Bare except:"),
    ("py_mutable_default2", "def g(data={}): return data;", "Mutable default argument"),
    ("py_div_zero2", "y = 100 / 0;", "division/modulo by zero"),
    ("py_undefined2", "result = foo_bar_baz;", "Undefined variable"),

    # 35: Mutable defaults in kw-only
    ("py_kw_mutable_default", "def f(*, items=[]): pass;", "Mutable default argument"),

    # 36-37: == None variants
    ("py_eq_none2", "if flag == None: pass;", "is None instead of == None"),
    ("py_ne_none2", "if flag != None: pass;", "is not None instead of != None"),

    # 38-39: Division by zero variants
    ("py_div_zero3", "a = 42 / 0;", "division/modulo by zero"),
    ("py_mod_zero2", "b = 7 % 0;", "division/modulo by zero"),

    # 40-41: assert tuple variants
    ("py_assert_tuple2", "assert (x > 0, 'fail');", "assert tuple trap"),

    # 42-43: Wrong builtin clean cases
    ("py_abs_number_ok", "x = abs(-5)", None),
    ("py_len_string_ok", "x = len('hi')", None),

    # 44-45: Unreachable code variants
    ("py_unreachable_continue2", "for i in range(5):\n    continue\n    print(i);", "Unreachable code"),
    ("py_unreachable_return2", "def g():\n    return 'done'\n    print('never');", "Unreachable code"),

    # 46-50: Undefined variable variants
    ("py_undefined3", "z = missing_name;", "Undefined variable"),
    ("py_undefined4", "if ghost_var: pass;", "Undefined variable"),
    # 51-54: Undefined variables in comparison/f-string/isinstance contexts
    ("py_undefined_is_none", "if x is not None: pass", "Undefined variable"),
    ("py_undefined_isinstance", "if isinstance(x, int): pass", "Undefined variable"),
    ("py_undefined_compare", "if x == 5: pass", "Undefined variable"),
    ("py_undefined_fstring", 'x = f"hello {name}"', "Undefined variable"),
]

# ===========================================================================
# R TORTURE TESTS — 50 isolated single-defect cases
# ===========================================================================

R_TESTS = [
    # 1-5: Reserved keywords as variables
    ("r_reserved_if", "if <- 5;", "Reserved keyword"),
    ("r_reserved_else", "else <- 5;", "Reserved keyword"),
    ("r_reserved_for", "for <- 5;", "Reserved keyword"),
    ("r_reserved_function", "function <- 5;", "Reserved keyword"),
    ("r_reserved_null", "NULL <- 5;", "Reserved keyword"),

    # 6-8: Assignment operator
    ("r_space_in_assign", "x < - 5;", "space inside <-"),
    ("r_dangling_right_assign", "x ->;", "dangling right-assignment"),
    ("r_standalone_eq_assign", "x = 5;", "standalone = as assignment"),

    # 9-11: Consecutive operators
    ("r_consecutive_ops", "x = 1 + * 2;", "consecutive operators"),
    ("r_triple_and", "x = TRUE &&& FALSE;", "triple &&&"),
    ("r_triple_or", "x = TRUE ||| FALSE;", "triple |||"),

    # 12-14: Dangling operators
    ("r_dangling_mod", "x = 5 %%;", "dangling %%"),
    ("r_incomplete_seq", "x = 1:;", "incomplete sequence"),
    ("r_digit_identifier", "1var <- 5;", "identifier starting with digit"),

    # 15-17: String issues
    ("r_adjacent_strings", 'x = "a" "b"', "adjacent string literals"),
    ("r_bad_escape", 'x = "\\q"', "unrecognized string escape"),
    ("r_trailing_pipe", "x <- mtcars %>%;", "trailing pipe"),

    # 18-21: Indexing issues
    ("r_incomplete_dollar", "df$;", "incomplete $ extraction"),
    ("r_empty_bracket", "x = df[[]];", "empty [[ ]] indexing"),
    ("r_unmatched_paren", "x = mean(c(1, 2;", "unmatched parentheses"),
    ("r_unmatched_brace", "x = {1 + 2;", "unmatched braces"),

    # 22-24: Formula issues
    ("r_formula_invalid_op", "y ~ x + * z;", "invalid formula operator"),
    ("r_dangling_formula", "y ~;", "dangling formula operator"),
    ("r_top_level_else", "if (TRUE) { 1 }\nelse;", "top-level else"),

    # 25-27: break/next/return misuse
    ("r_break_as_func", "break();", "break() called as function"),
    ("r_next_as_func", "next();", "next() called as function"),
    ("r_return_outside", "return(1);", "return() outside function"),

    # 28-30: function and args
    ("r_func_missing_body", "function();", "function missing body"),
    ("r_empty_default", "f(x = , y = 1);", "empty default argument"),
    ("r_empty_trailing_arg", "f(x = 1,);", "empty default argument"),

    # 31: length(scalar)
    ("r_length_scalar", "length(5);", "length(scalar)"),

    # 32-34: mean/sum/c/print issues
    ("r_mean_scalars", "mean(1, 2, 3);", "mean() takes a single vector"),
    ("r_sum_string", 'sum("a")', "sum() called on string"),
    ("r_c_empty", "c();", "c() called with no arguments"),
    ("r_print_empty", "print();", "print() called with no arguments"),

    # 35-38: break/next outside loop
    ("r_break_outside", "if (TRUE) break;", "break outside loop"),
    ("r_next_outside", "if (TRUE) next;", "next outside loop"),
    ("r_pipe_no_rhs", "x <- mtcars |> ;", "trailing pipe"),
    ("r_consecutive_ops2", "x = 1 - + 2;", "consecutive operators"),

    # 39-42: More reserved keywords
    ("r_reserved_true", "TRUE <- 5;", "Reserved keyword"),
    ("r_reserved_false", "FALSE <- 5;", "Reserved keyword"),
    ("r_reserved_while", "while <- 5;", "Reserved keyword"),
    ("r_reserved_repeat", "repeat <- 5;", "Reserved keyword"),

    # 43-44: Invalid formula, unmatched bracket
    ("r_formula_dangling2", "x ~ ;", "dangling formula operator"),
    ("r_unmatched_bracket", "x = df[1,;", "unmatched brackets"),

    # 45-46: Empty brackets, invalid escape
    ("r_empty_bracket2", "x = c[];", "empty brackets"),
    ("r_invalid_escape2", 'x = "\\q\\q"', "unrecognized string escape"),

    # 47-48: Clean cases (should NOT be flagged)
    ("r_valid_assign", "x <- 5", None),
    ("r_valid_function_call", "mean(c(1, 2, 3))", None),
    # 49-52: Valid R code regression tests (must NOT be flagged as assignment)
    ("r_eq_comparison", "x == 5", None),
    ("r_named_arg_single", "f(x = 1)", None),
    ("r_named_arg_multi", "f(x = 1, y = 2)", None),
    ("r_result_comparison", "result <- x == 5", None),

    # 53-55: More defects
    ("r_dangling_mod2", "y = 10 %%;", "dangling %%"),
    ("r_triple_and2", "x = FALSE &&& TRUE;", "triple &&&"),
]


def check_contains_any(errors, keywords):
    if keywords is None:
        return True
    import re as _re
    text = " ".join(e.get("message", "") for e in errors).lower()
    key_words = [w.strip().lower() for w in keywords.replace("|", " ").split() if w.strip()]
    for w in key_words:
        # Use word-boundary matching for operator keywords so "=" does not
        # falsely match inside "==" or ">=" etc.
        if w in ('=', '==', '!=', '<=', '>=', '->', '<-', '<<-', '->>'):
            if not _re.search(r'(?<!\w)' + _re.escape(w) + r'(?!\w)', text):
                return False
        else:
            if w not in text:
                return False
    return True


def run_language_suite(name, tests, language):
    """Run a language suite and report positive recall separately from clean-case specificity."""
    true_positives = 0
    positive_total = 0
    clean_passes = 0
    clean_total = 0
    details = []

    for test_id, code, expected in tests:
        try:
            errors = run_checks(language, code)
        except Exception as ex:
            print(f"    CRASH at {test_id}: {ex}")
            errors = []
            crashed = True
        else:
            crashed = False

        if expected is None:
            clean_total += 1
            found = not crashed and len(errors) == 0
            if found:
                clean_passes += 1
        else:
            positive_total += 1
            found = not crashed and check_contains_any(errors, expected)
            if found:
                true_positives += 1

        details.append({
            "test_id": test_id,
            "expected": expected,
            "detected": found,
            "error_count": len(errors),
            "messages": [e.get("message", "") for e in errors[:3]],
        })

    return true_positives, positive_total, clean_passes, clean_total, details


def main():
    print("=" * 70)
    print("TORTURE TEST SUITE — Isolated Single-Defect Benchmark")
    print("=" * 70)
    print()

    results = {}
    suites = [("SQL", SQL_TESTS), ("Python", PYTHON_TESTS), ("R", R_TESTS)]
    for lang_name, tests in suites:
        tp, positives, clean_passes, clean_total, details = run_language_suite(
            lang_name, tests, lang_name.lower()
        )
        recall = (tp / positives * 100) if positives else 0.0
        clean_rate = (clean_passes / clean_total * 100) if clean_total else 0.0
        false_positives = clean_total - clean_passes
        status = "PASS" if recall >= 90 and false_positives == 0 else "BELOW TARGET"
        results[lang_name] = (tp, positives, clean_passes, clean_total, details)
        print(f"--- {lang_name} ---")
        print(f"  True-positive recall: {tp}/{positives} ({recall:.1f}%)")
        print(f"  Clean-case pass rate: {clean_passes}/{clean_total} ({clean_rate:.1f}%)")
        print(f"  False positives: {false_positives}/{clean_total}")
        print(f"  Status: {status}")
        missed = [d for d in details if d["expected"] is not None and not d["detected"]]
        false_positive_cases = [d for d in details if d["expected"] is None and not d["detected"]]
        if missed:
            print(f"  MISSED DEFECTS ({len(missed)}):")
            for d in missed:
                print(f"    - {d['test_id']}: expected '{d['expected']}', "
                      f"got {d['error_count']} error(s): {d['messages']}")
        if false_positive_cases:
            print(f"  FALSE POSITIVES ({len(false_positive_cases)}):")
            for d in false_positive_cases:
                print(f"    - {d['test_id']}: got {d['error_count']} error(s): {d['messages']}")
        print()

    print("=" * 70)
    print("BASELINE SCORECARD")
    print("=" * 70)
    total_tp = sum(v[0] for v in results.values())
    total_positives = sum(v[1] for v in results.values())
    total_clean_passes = sum(v[2] for v in results.values())
    total_clean = sum(v[3] for v in results.values())
    overall_recall = (total_tp / total_positives * 100) if total_positives else 0.0
    overall_clean_rate = (total_clean_passes / total_clean * 100) if total_clean else 0.0
    print(f"  True-positive recall: {total_tp}/{total_positives} ({overall_recall:.1f}%)")
    print(f"  Clean-case pass rate: {total_clean_passes}/{total_clean} ({overall_clean_rate:.1f}%)")
    print(f"  False positives: {total_clean - total_clean_passes}/{total_clean}")
    print("  Target: >= 90% positive-case recall and zero false positives.")


if __name__ == "__main__":
    main()
