#!/usr/bin/env python3
"""Import CC0 men's full-international football results into compact D1 training rows.

The source CSV is streamed; no raw source file is committed or retained in D1.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import sys
import time
import urllib.request
from datetime import date

DATABASE_ID = "6530b19f-fa12-436e-a081-c8d7ed42d15e"
URL = "https://raw.githubusercontent.com/martj42/international_results/master/results.csv"
SOURCE = "Mart Jürisoo · International football results 1872–2026 · CC0 1.0 · retrieved 2026-12-09 · github.com/martj42/international_results"
PREFIX = (
    "INSERT INTO m_sports_training_fixtures "
    "(fixture_key,sport,competition,home_team,away_team,starts_at,home_score,away_score,source) VALUES "
)
ROWS_PER_STATEMENT = 10
STATEMENTS_PER_REQUEST = 100


def d1(account: str, token: str, statements: list[dict]) -> None:
    endpoint = f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{DATABASE_ID}/query"
    request = urllib.request.Request(
        endpoint,
        data=json.dumps({"batch": statements}, separators=(",", ":")).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    last_error = None
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                payload = json.loads(response.read())
            if not payload.get("success") or any(not item.get("success", False) for item in payload.get("result", [])):
                raise RuntimeError(str(payload.get("errors", payload.get("result", payload)))[:2000])
            return payload
        except Exception as error:
            last_error = error
            if attempt < 3:
                time.sleep(2 ** attempt)
    raise RuntimeError(f"D1 batch failed: {last_error}")


def parse(row: dict[str, str]) -> tuple[str, ...] | None:
    try:
        played = date.fromisoformat((row.get("date") or "").strip()[:10])
        home_score = int(row["home_score"])
        away_score = int(row["away_score"])
    except (ValueError, TypeError, KeyError):
        return None
    home = (row.get("home_team") or "").strip()
    away = (row.get("away_team") or "").strip()
    if not home or not away or home.casefold() == away.casefold() or min(home_score, away_score) < 0:
        return None
    tournament = (row.get("tournament") or "International").strip() or "International"
    neutral = (row.get("neutral") or "").strip().upper() == "TRUE"
    # National-team rows are explicitly labelled; neutral venues are retained in the competition
    # metadata so provenance and venue context are not silently discarded.
    competition = "Men's international · " + tournament + (" · neutral" if neutral else "")
    identity = "|".join((played.isoformat(), home.casefold(), away.casefold(), str(home_score), str(away_score)))
    key = "intl-men:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32]
    return (
        key, "football", competition, home, away,
        played.isoformat() + "T12:00:00.000Z", str(home_score), str(away_score), SOURCE
    )


def make_statement(rows: list[tuple[str, ...]]) -> dict:
    placeholders = ",".join(["(" + ",".join(["?"] * 9) + ")"] * len(rows))
    return {"sql": PREFIX + placeholders + " ON CONFLICT(fixture_key) DO NOTHING",
            "params": [value for row in rows for value in row]}


def main() -> int:
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not account or not token:
        print("Missing Cloudflare credentials", file=sys.stderr)
        return 2

    marker = d1(account, token, [{
        "sql": "SELECT state_value FROM m_sports_model_state WHERE state_key = ?",
        "params": ["priority_import_done_international_men"]
    }])
    if marker["result"][0].get("results"):
        print("International men's results already imported; skipping.")
        output = os.environ.get("GITHUB_OUTPUT")
        if output:
            with open(output, "a", encoding="utf-8") as handle:
                handle.write("already_imported=true\n")
        return 0

    request = urllib.request.Request(URL, headers={"User-Agent": "MYTECK-SPORT training data importer", "Accept": "text/csv"})
    rows: list[tuple[str, ...]] = []
    statements: list[dict] = []
    valid = skipped = uploaded = 0
    with urllib.request.urlopen(request, timeout=180) as response:
        stream = io.TextIOWrapper(response, encoding="utf-8-sig", newline="")
        reader = csv.DictReader(stream)
        required = {"date", "home_team", "away_team", "home_score", "away_score"}
        if not required.issubset(set(reader.fieldnames or [])):
            raise RuntimeError("Unexpected international results CSV columns: " + str(reader.fieldnames))
        for raw in reader:
            item = parse(raw)
            if item is None:
                skipped += 1
                continue
            valid += 1
            rows.append(item)
            if len(rows) == ROWS_PER_STATEMENT:
                statements.append(make_statement(rows))
                rows = []
            if len(statements) >= STATEMENTS_PER_REQUEST:
                d1(account, token, statements)
                uploaded += sum(len(statement["params"]) // 9 for statement in statements)
                print(f"Uploaded {uploaded:,} international football matches.")
                statements = []

    if rows:
        statements.append(make_statement(rows))
    if statements:
        d1(account, token, statements)
        uploaded += sum(len(statement["params"]) // 9 for statement in statements)

    d1(account, token, [
        {"sql": "INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP",
         "params": ["priority_import_done_international_men", "1"]},
        {"sql": "INSERT INTO m_sports_model_state(state_key,state_value) VALUES (?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP",
         "params": ["training_requested_football", "football"]}
    ])
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("already_imported=false\n")
    print(f"International import complete: {uploaded:,} rows submitted from {valid:,} valid matches; {skipped:,} skipped.")
    print("Source: Mart Jürisoo, international_results, CC0 1.0.")
    print("M Football retraining requested.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
