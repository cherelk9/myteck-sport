import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from import_nba_history import make_statement


class NBAImportStatementTests(unittest.TestCase):
    def test_statement_keeps_parameters_bound_and_row_count_correct(self):
        rows = [
            ("key-1", "basketball", "NBA", "Celtics", "Lakers", "2024-01-01T12:00:00.000Z", "110", "100", "FiveThirtyEight"),
            ("key-2", "basketball", "NBA", "Lakers", "Celtics", "2024-01-02T12:00:00.000Z", "95", "99", "FiveThirtyEight"),
        ]
        statement = make_statement(rows)
        self.assertEqual(len(statement["params"]), 18)
        self.assertEqual(statement["sql"].count("?"), 18)
        self.assertIn("ON CONFLICT(fixture_key) DO NOTHING", statement["sql"])
        self.assertNotIn("Celtics", statement["sql"])


if __name__ == "__main__":
    unittest.main()
