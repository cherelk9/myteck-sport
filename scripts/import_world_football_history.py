#!/usr/bin/env python3
"""Import World Football Database's CC BY 4.0 historical match results."""
import csv, hashlib, io, json, os, sys, time, urllib.request, zipfile
from datetime import date
DATABASE_ID="6530b19f-fa12-436e-a081-c8d7ed42d15e"
URL="https://huggingface.co/datasets/mattcrawford/world-football-match-results/resolve/main/wfd-match-results-v1.0.0.zip"
EXPECTED_SHA256="cdaa881c3e5816bc729d7e0f2050644899f4092f007099f55aa418ec11eaddb8"
SOURCE="World Football Database · Matt Crawford · CC BY 4.0 · DOI 10.5281/zenodo.24420784"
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
def parse(row):
    try:
        played=date.fromisoformat((row.get("date") or "").strip()[:10])
        hg=int(row["home_goals"]); ag=int(row["away_goals"])
    except (ValueError,TypeError,KeyError): return None
    home=(row.get("home_team") or "").strip(); away=(row.get("away_team") or "").strip()
    if not home or not away or home.casefold()==away.casefold() or min(hg,ag)<0: return None
    comp=(row.get("competition_name") or row.get("competition_id") or "Football").strip()
    mid=(row.get("match_id") or "").strip() or hashlib.sha256("|".join((played.isoformat(),comp,home,away)).encode()).hexdigest()[:24]
    return ("wfd:"+mid,"football",comp,home,away,played.isoformat()+"T12:00:00.000Z",str(hg),str(ag),SOURCE)
def select_tranche(rows, tranche, size=40000):
    if tranche < 1 or size < 1: raise ValueError("tranche and size must be positive")
    ordered=sorted(rows,key=lambda item:item[5],reverse=True)
    start=(tranche-1)*size
    return ordered[start:start+size]

def make(rows):
    return {"sql":PREFIX+",".join(["("+",".join(["?"]*9)+")"]*len(rows))+" ON CONFLICT(fixture_key) DO NOTHING","params":[v for row in rows for v in row]}
def main():
    account=os.environ.get("CLOUDFLARE_ACCOUNT_ID","").strip(); token=os.environ.get("CLOUDFLARE_API_TOKEN","").strip()
    if not account or not token: print("Missing Cloudflare credentials",file=sys.stderr); return 2
    state=d1(account,token,[{"sql":"SELECT state_value FROM m_sports_model_state WHERE state_key = ?","params":["priority_import_done_world_football_tranche_2"]}])
    if state["result"][0].get("results"):
        print("World Football Database import is already marked complete; skipping.")
        output=os.environ.get("GITHUB_OUTPUT")
        if output:
            with open(output,"a",encoding="utf-8") as handle: handle.write("already_imported=true\n")
        return 0
    req=urllib.request.Request(URL,headers={"User-Agent":"MYTECK-SPORT historical football importer","Accept":"text/csv"})
    with urllib.request.urlopen(req,timeout=180) as response: archive_bytes=response.read()
    digest=hashlib.sha256(archive_bytes).hexdigest()
    if digest != EXPECTED_SHA256: raise RuntimeError("World Football Database archive SHA-256 mismatch: "+digest)
    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
        csv_names=[name for name in archive.namelist() if name.lower().endswith("matches.csv")]
        if not csv_names: raise RuntimeError("No matches.csv found in World Football Database archive")
        raw=archive.read(csv_names[0]).decode("utf-8-sig")
    try: dialect=csv.Sniffer().sniff(raw[:8192],delimiters=",;\t")
    except csv.Error: dialect=csv.excel
    reader=csv.DictReader(io.StringIO(raw,newline=""),dialect=dialect)
    required={"date","home_team","away_team","home_goals","away_goals"}
    if not required.issubset(set(reader.fieldnames or [])): raise RuntimeError("Unexpected WFD CSV columns: "+str(reader.fieldnames))
    valid=[]; skipped=0
    for row in reader:
        item=parse(row)
        if item is None: skipped+=1; continue
        valid.append(item)
    # The first 40,000 newest rows were imported in tranche 1. Import the next
    # 40,000 older rows in tranche 2; deterministic fixture keys + conflict
    # handling keep this operation safe if upstream rows overlap.
    selected=select_tranche(valid,2,40000)
    rows=[]; batch=[]; imported=0
    for item in selected:
        rows.append(item)
        if len(rows)==10: batch.append(make(rows)); rows=[]
        if len(batch)==100:
            d1(account,token,batch); imported+=sum(len(x["params"])//9 for x in batch); batch=[]
            print(f"Imported {imported:,} football matches.")
    if rows: batch.append(make(rows))
    if batch: d1(account,token,batch); imported+=sum(len(x["params"])//9 for x in batch)
    d1(account,token,[
        {"sql":"INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP","params":["priority_import_done_world_football","1"]},
        {"sql":"INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP","params":["training_requested_football","football"]}
    ])
    output=os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output,"a",encoding="utf-8") as handle: handle.write("already_imported=false\n")
    print(f"Imported {imported:,} of {len(valid):,} valid WFD matches (second 40,000 tranche (older than tranche 1)); skipped {skipped:,}. M Football retraining requested.")
    print("Attribution: Matt Crawford, World Football Database, CC BY 4.0, DOI 10.5281/zenodo.24420784.")
    return 0
if __name__=="__main__": raise SystemExit(main())
