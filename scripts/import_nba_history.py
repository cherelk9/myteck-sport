#!/usr/bin/env python3
"""Stream FiveThirtyEight's CC BY 4.0 NBA Elo results into the compact D1 training table.

No raw dataset is committed to this repository. The CSV is streamed, reduced to
one final-score row per game, and uploaded in small D1 batches.
"""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Iterable

SOURCE_URL = "https://raw.githubusercontent.com/fivethirtyeight/data/master/nba-elo/nbaallelo.csv"
DATABASE_ID = "6530b19f-fa12-436e-a081-c8d7ed42d15e"
SOURCE_LABEL = "FiveThirtyEight NBA Elo · CC BY 4.0 · source Basketball-Reference"
INSERT_PREFIX = (
    "INSERT INTO m_sports_training_fixtures "
    "(fixture_key, sport, competition, home_team, away_team, starts_at, home_score, away_score, source) VALUES "
)
ROWS_PER_STATEMENT = 10
STATEMENTS_PER_REQUEST = 100


def d1_request(account_id: str, token: str, statements: list[dict]) -> None:
    endpoint = (
        f"https://api.cloudflare.com/client/v4/accounts/{account_id}"
        f"/d1/database/{DATABASE_ID}/query"
    )
    body = json.dumps({"batch": statements}, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        endpoint,
        data=body,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    last_error: Exception | None = None
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if not payload.get("success"):
                raise RuntimeError(json.dumps(payload.get("errors", payload), ensure_ascii=False)[:2000])
            failures = [item for item in payload.get("result", []) if not item.get("success", False)]
            if failures:
                raise RuntimeError(json.dumps(failures[:2], ensure_ascii=False)[:2000])
            return
        except Exception as error:  # retry transient API and network errors
            last_error = error
            if attempt == 3:
                break
            time.sleep(2 ** attempt)
    raise RuntimeError(f"D1 batch failed after retries: {last_error}")


def make_statement(rows: list[tuple[str, ...]]) -> dict:
    values = ",".join(["(" + ",".join(["?"] * 9) + ")"] * len(rows))
    params = [value for row in rows for value in row]
    sql = INSERT_PREFIX + values + " ON CONFLICT(fixture_key) DO NOTHING"
    return {"sql": sql, "params": params}


def main() -> int:
    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not account_id or not token:
        print("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN.", file=sys.stderr)
        return 2

    request = urllib.request.Request(
        SOURCE_URL,
        headers={"User-Agent": "MYTECK-SPORT historical data importer", "Accept": "text/csv"},
    )
    statements: list[dict] = []
    rows: list[tuple[str, ...]] = []
    imported = 0
    skipped = 0
    uploaded_requests = 0

    print("Streaming FiveThirtyEight NBA Elo CSV; raw file is not stored in the repository.")
    with urllib.request.urlopen(request, timeout=120) as response:
        text_stream = io.TextIOWrapper(response, encoding="utf-8", newline="")
        reader = csv.DictReader(text_stream)
        required = {"_iscopy", "lg_id", "game_id", "date_game", "team_id", "fran_id",
                    "pts", "opp_fran", "opp_pts", "game_location"}
        if not required.issubset(set(reader.fieldnames or [])):
            raise RuntimeError("Unexpected NBA Elo CSV schema.")

        for record in reader:
            if record.get("_iscopy") != "0" or record.get("lg_id") != "NBA":
                skipped += 1
                continue
            location = (record.get("game_location") or "").strip().upper()
            if location not in {"H", "A"}:
                skipped += 1
                continue
            try:
                played = datetime.strptime(record["date_game"], "%m/%d/%Y").replace(tzinfo=timezone.utc)
                points = int(float(record["pts"]))
                opponent_points = int(float(record["opp_pts"]))
            except (KeyError, TypeError, ValueError):
                skipped += 1
                continue

            team = (record.get("fran_id") or record.get("team_id") or "").strip()
            opponent = (record.get("opp_fran") or record.get("opp_id") or "").strip()
            if not team or not opponent or team.casefold() == opponent.casefold():
                skipped += 1
                continue

            if location == "H":
                home, away = team, opponent
                home_score, away_score = points, opponent_points
            else:
                home, away = opponent, team
                home_score, away_score = opponent_points, points

            game_id = (record.get("game_id") or "").strip()
            if not game_id:
                skipped += 1
                continue
            starts_at = played.strftime("%Y-%m-%dT12:00:00.000Z")
            rows.append((
                "fivethirtyeight:nba:" + game_id,
                "basketball",
                "NBA",
                home,
                away,
                starts_at,
                str(home_score),
                str(away_score),
                SOURCE_LABEL,
            ))
            if len(rows) == ROWS_PER_STATEMENT:
                statements.append(make_statement(rows))
                rows = []

            if len(statements) >= STATEMENTS_PER_REQUEST:
                d1_request(account_id, token, statements)
                imported += ROWS_PER_STATEMENT * len(statements)
                uploaded_requests += 1
                print(f"Uploaded {imported:,} NBA games in {uploaded_requests} D1 requests.")
                statements = []

    if rows:
        statements.append(make_statement(rows))
    if statements:
        d1_request(account_id, token, statements)
        imported += sum(len(statement["params"]) // 9 for statement in statements)
        uploaded_requests += 1

    print(
        f"NBA history import complete: {imported:,} games uploaded; "
        f"{skipped:,} rows skipped; {uploaded_requests} D1 requests."
    )
    # Ask the Durable Object scheduler to train M Basketball on the new archive
    # at its next alarm, rather than waiting for the normal eight-sport rotation.
    d1_request(account_id, token, [{
        "sql": "INSERT INTO m_sports_model_state (state_key, state_value) VALUES (?, ?) ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value, updated_at = CURRENT_TIMESTAMP",
        "params": ["training_requested_sport", "basketball"],
    }])
    print("Requested immediate M Basketball retraining through the scheduler.")
    print("Attribution: FiveThirtyEight NBA Elo dataset, CC BY 4.0; source data credited to Basketball-Reference.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
