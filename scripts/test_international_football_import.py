import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from import_international_football_history import parse


class InternationalFootballImportTests(unittest.TestCase):
    def test_valid_match_is_compact_and_attributed(self):
        row = {
            "date": "2024-01-02", "home_team": "Cameroon", "away_team": "Brazil",
            "home_score": "2", "away_score": "1", "tournament": "Friendly",
            "neutral": "FALSE"
        }
        result = parse(row)
        self.assertIsNotNone(result)
        self.assertEqual(result[1], "football")
        self.assertEqual((result[3], result[4], result[6], result[7]), ("Cameroon", "Brazil", "2", "1"))
        self.assertTrue(result[0].startswith("intl-men:"))
        self.assertIn("CC0 1.0", result[8])

    def test_neutral_venue_is_preserved_in_competition_metadata(self):
        row = {
            "date": "2024-01-02", "home_team": "Cameroon", "away_team": "Brazil",
            "home_score": "2", "away_score": "1", "tournament": "Friendly",
            "neutral": "TRUE"
        }
        self.assertIn("neutral", parse(row)[2])

    def test_invalid_rows_are_skipped(self):
        self.assertIsNone(parse({"date": "", "home_team": "A", "away_team": "B", "home_score": "1", "away_score": "0"}))
        self.assertIsNone(parse({"date": "2024-01-02", "home_team": "A", "away_team": "B", "home_score": "-1", "away_score": "0"}))
        self.assertIsNone(parse({"date": "2024-01-02", "home_team": "A", "away_team": "A", "home_score": "1", "away_score": "0"}))


if __name__ == "__main__":
    unittest.main()
