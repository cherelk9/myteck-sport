import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
from import_tennis_sackmann import compact

class TennisImportTests(unittest.TestCase):
    def test_match_has_balanced_deterministic_sides(self):
        row={"winner_name":"Player A","loser_name":"Player B","score":"6-4 6-3","tourney_date":"20240102","tourney_id":"2024-001","match_num":"1","surface":"Hard","tourney_name":"Open","best_of":"3"}
        one=compact("ATP",row); two=compact("ATP",row)
        self.assertEqual(one,two)
        self.assertEqual(one[1],"tennis")
        self.assertEqual(sorted((one[3],one[4])),["Player A","Player B"])
        self.assertEqual(sorted((one[6],one[7])),["0","1"])
        self.assertIn("CC BY-NC-SA 4.0",one[8])
    def test_retirements_walkovers_and_missing_players_are_skipped(self):
        base={"winner_name":"A","loser_name":"B","tourney_date":"20240102","tourney_id":"2024-001","match_num":"1"}
        self.assertIsNone(compact("ATP",{**base,"score":"6-4 3-2 RET"}))
        self.assertIsNone(compact("ATP",{**base,"score":"W/O"}))
        self.assertIsNone(compact("ATP",{**base,"winner_name":"","score":"6-4 6-3"}))
if __name__=="__main__": unittest.main()
