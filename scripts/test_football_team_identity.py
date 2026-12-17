import unittest

from football_team_identity import team_identity


class FootballTeamIdentityTests(unittest.TestCase):
    def test_provider_aliases_share_the_same_key(self):
        pairs = [
            ("Manchester City FC", "Man City (ENG)"),
            ("Manchester United", "Man Utd"),
            ("FC Barcelona", "Barça"),
            ("Paris Saint-Germain", "PSG"),
            ("Bayern Munich", "Bayern"),
            ("AFC Ajax", "Ajax"),
            ("Sporting CP", "Sporting Lisbon"),
        ]
        for left, right in pairs:
            with self.subTest(left=left, right=right):
                self.assertEqual(team_identity(left), team_identity(right))

    def test_country_suffix_and_accents_are_removed(self):
        self.assertEqual(team_identity("Atlético de Madrid (ESP)"), "atletico madrid")
        self.assertEqual(team_identity("Olympique Lyonnais (FRA)"), "lyon")

    def test_distinct_clubs_are_not_collapsed(self):
        self.assertNotEqual(team_identity("Barcelona SC"), team_identity("FC Barcelona"))
        self.assertNotEqual(team_identity("Manchester City"), team_identity("Manchester United"))


if __name__ == "__main__":
    unittest.main()
