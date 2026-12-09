import sys, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
from import_world_football_history import parse, select_tranche

class WorldFootballImportTests(unittest.TestCase):
    def test_valid_match_keeps_source_and_home_away(self):
        row={"match_id":"123","date":"2024-01-02","competition_name":"World Cup","home_team":"Cameroon","away_team":"Brazil","home_goals":"2","away_goals":"1"}
        result=parse(row)
        self.assertEqual(result[0],"wfd:123")
        self.assertEqual(result[1],"football")
        self.assertEqual((result[3],result[4],result[6],result[7]),("Cameroon","Brazil","2","1"))
        self.assertIn("CC BY 4.0",result[8])
    def test_second_tranche_contains_next_oldest_rows_without_overlap(self):
        rows=[("id"+str(i),"football","Cup","A","B",f"2024-01-{i:02d}T12:00:00.000Z","1","0","source") for i in range(1,11)]
        first=select_tranche(rows,1,4)
        second=select_tranche(rows,2,4)
        self.assertEqual(len(first),4)
        self.assertEqual(len(second),4)
        self.assertTrue(set(row[0] for row in first).isdisjoint(row[0] for row in second))
        self.assertGreater(first[0][5],second[0][5])
    def test_incomplete_rows_are_skipped(self):
        self.assertIsNone(parse({"date":"","home_team":"A","away_team":"B","home_goals":"1","away_goals":"0"}))
        self.assertIsNone(parse({"date":"2024-01-01","home_team":"A","away_team":"B","home_goals":"","away_goals":"0"}))
if __name__=="__main__": unittest.main()
