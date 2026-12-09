#!/usr/bin/env python3
"""Import Jeff Sackmann ATP/WTA match outcomes under CC BY-NC-SA 4.0."""
import csv, hashlib, io, json, os, re, sys, time, urllib.error, urllib.request
from datetime import datetime, timezone
DATABASE_ID="6530b19f-fa12-436e-a081-c8d7ed42d15e"
BASE="https://raw.githubusercontent.com/Aneeshers/tennis-sackmann-archive/main"
SOURCE="Jeff Sackmann ATP/WTA · CC BY-NC-SA 4.0 · non-commercial use only"
PREFIX="INSERT INTO m_sports_training_fixtures (fixture_key,sport,competition,home_team,away_team,starts_at,home_score,away_score,source) VALUES "
def d1(account,token,statements):
    url=f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{DATABASE_ID}/query"
    req=urllib.request.Request(url,data=json.dumps({"batch":statements},separators=(",",":")).encode(),headers={"Authorization":f"Bearer {token}","Content-Type":"application/json"},method="POST")
    error=None
    for n in range(4):
        try:
            with urllib.request.urlopen(req,timeout=90) as r: data=json.loads(r.read())
            if not data.get("success"): raise RuntimeError(str(data.get("errors",data))[:2000])
            if any(not x.get("success",False) for x in data.get("result",[])): raise RuntimeError(str(data["result"][:2])[:2000])
            return data
        except Exception as e:
            error=e
            if n<3: time.sleep(2**n)
    raise RuntimeError(f"D1 batch failed: {error}")
def compact(tour,row):
    winner=(row.get("winner_name") or "").strip(); loser=(row.get("loser_name") or "").strip()
    score=(row.get("score") or "").strip()
    if not winner or not loser or winner.casefold()==loser.casefold(): return None
    # Exclude retirements, walkovers, defaults, byes and incomplete score strings.
    tokens=score.split()
    if len(tokens)<2 or not all(re.fullmatch(r"\d{1,2}-\d{1,2}(?:\(\d{1,2}\))?",t) for t in tokens): return None
    try: played=datetime.strptime((row.get("tourney_date") or "").strip(),"%Y%m%d").replace(tzinfo=timezone.utc)
    except ValueError: return None
    tid=(row.get("tourney_id") or "").strip(); num=(row.get("match_num") or "").strip()
    if not tid or not num: return None
    key=f"sackmann:{tour}:{tid}:{num}"
    # Deterministic random side assignment prevents winner-always-home leakage.
    winner_home=hashlib.sha256(key.encode()).digest()[0]%2==0
    home,away=(winner,loser) if winner_home else (loser,winner)
    hs,aws=("1","0") if winner_home else ("0","1")
    surface=(row.get("surface") or "Unknown").strip()
    event=(row.get("tourney_name") or "Tournament").strip()
    best=(row.get("best_of") or "?").strip()
    return (key,"tennis",f"{tour} · {event} · {surface} · BO{best}",home,away,played.isoformat(),hs,aws,SOURCE)
def make(rows):
    return {"sql":PREFIX+",".join(["("+",".join(["?"]*9)+")"]*len(rows))+" ON CONFLICT(fixture_key) DO NOTHING","params":[v for row in rows for v in row]}
def main():
    account=os.environ.get("CLOUDFLARE_ACCOUNT_ID","").strip(); token=os.environ.get("CLOUDFLARE_API_TOKEN","").strip()
    if not account or not token: print("Missing Cloudflare credentials",file=sys.stderr); return 2
    state=d1(account,token,[{"sql":"SELECT state_value FROM m_sports_model_state WHERE state_key = ?","params":["priority_import_done_tennis"]}])
    if state["result"][0].get("results"):
        print("Sackmann tennis import is already marked complete; skipping.")
        return 0
    valid=[]; skipped=0
    for tour,folder,prefix in (("ATP","atp","atp_matches_"),("WTA","wta","wta_matches_")):
        for year in range(2010,2027):
            url=f"{BASE}/{folder}/{prefix}{year}.csv"
            try:
                req=urllib.request.Request(url,headers={"User-Agent":"MYTECK-SPORT tennis history importer"})
                with urllib.request.urlopen(req,timeout=60) as response:
                    reader=csv.DictReader(io.TextIOWrapper(response,encoding="utf-8-sig",newline=""))
                    for row in reader:
                        item=compact(tour,row)
                        if item is None: skipped+=1; continue
                        valid.append(item)
            except urllib.error.HTTPError as e:
                if e.code!=404: raise
            print(f"Processed {tour} {year}.")
    valid.sort(key=lambda item:item[5],reverse=True)
    selected=valid[:40000]
    rows=[]; batch=[]; imported=0
    for item in selected:
        rows.append(item)
        if len(rows)==10: batch.append(make(rows)); rows=[]
        if len(batch)==100:
            d1(account,token,batch); imported+=sum(len(x["params"])//9 for x in batch); batch=[]
            print(f"Imported {imported:,} tennis matches.")
    if rows: batch.append(make(rows))
    if batch: d1(account,token,batch); imported+=sum(len(x["params"])//9 for x in batch)
    d1(account,token,[
        {"sql":"INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP","params":["priority_import_done_tennis","1"]},
        {"sql":"INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP","params":["training_requested_tennis","tennis"]}
    ])
    print(f"Imported {imported:,} of {len(valid):,} valid ATP/WTA matches (2010-2026, newest 40,000 cap); skipped {skipped:,}. M Tennis retraining requested.")
    print("Attribution: Jeff Sackmann, ATP/WTA data, CC BY-NC-SA 4.0. Non-commercial use only; share-alike obligations apply.")
    return 0
if __name__=="__main__": raise SystemExit(main())
