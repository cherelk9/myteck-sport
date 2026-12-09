import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from import_cricsheet_cricket import compact_match


class CricsheetCompactMatchTests(unittest.TestCase):
    def test_winner_is_encoded_without_inventing_a_home_advantage(self):
        match = {
            "info": {
                "match_type": "T20",
                "teams": ["Zulu", "Alpha"],
                "dates": ["2024-01-02"],
                "event": {"name": "Premier League"},
                "outcome": {"winner": "Zulu", "by": {"runs": 10}},
            }
        }
        row = compact_match("12345.json", match)
        self.assertIsNotNone(row)
        self.assertEqual(row[0], "cricsheet:men:12345")
        self.assertEqual(row[1], "cricket")
        self.assertEqual(row[2], "T20 · Premier League")
        self.assertEqual((row[3], row[4]), ("Alpha", "Zulu"))
        self.assertEqual((row[6], row[7]), ("0", "1"))

    def test_tie_is_kept_but_no_result_is_skipped(self):
        tied = {"info": {"match_type": "ODI", "teams": ["A", "B"], "dates": ["2020-01-01"], "outcome": {"result": "tie"}}}
        no_result = {"info": {"match_type": "ODI", "teams": ["A", "B"], "dates": ["2020-01-01"], "outcome": {"result": "no result"}}}
        self.assertEqual(compact_match("tie.json", tied)[6:8], ("1", "1"))
        self.assertIsNone(compact_match("abandoned.json", no_result))

    def test_excludes_test_matches_and_unknown_winners(self):
        test_match = {"info": {"match_type": "Test", "teams": ["A", "B"], "dates": ["2020-01-01"], "outcome": {"winner": "A"}}}
        unknown_winner = {"info": {"match_type": "T20", "teams": ["A", "B"], "dates": ["2020-01-01"], "outcome": {"winner": "C"}}}
        self.assertIsNone(compact_match("test.json", test_match))
        self.assertIsNone(compact_match("unknown.json", unknown_winner))


if __name__ == "__main__":
    unittest.main()
