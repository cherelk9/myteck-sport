#!/usr/bin/env python3
"""Import Cricsheet men's limited-overs match results into the compact D1 archive.

Only match outcomes are retained; ball-by-ball JSON stays in the temporary
GitHub Actions runner and is never committed or uploaded to the app bundle.
"""
from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import PurePosixPath

SOURCE_URL = "https://cricsheet.org/downloads/all_male_json.zip"
DATABASE_ID = "6530b19f-fa12-436e-a081-c8d7ed42d15e"
SOURCE_LABEL = "Cricsheet men's JSON · Open Data Commons Attribution 1.0"
ALLOWED_FORMATS = {"T20", "IT20", "ODI", "ODM"}
ROWS_PER_STATEMENT = 10
STATEMENTS_PER_REQUEST = 100
INSERT_PREFIX = (
    "INSERT INTO m_sports_training_fixtures "
    "(fixture_key, sport, competition, home_team, away_team, starts_at, home_score, away_score, source) VALUES "
)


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
        except Exception as error:
            last_error = error
            if attempt == 3:
                break
            time.sleep(2 ** attempt)
    raise RuntimeError(f"D1 batch failed after retries: {last_error}")


def make_statement(rows: list[tuple[str, ...]]) -> dict:
    values = ",".join(["(" + ",".join(["?"] * 9) + ")"] * len(rows))
    params = [value for row in rows for value in row]
    return {
        "sql": INSERT_PREFIX + values + " ON CONFLICT(fixture_key) DO NOTHING",
        "params": params,
    }


def compact_match(filename: str, match: dict) -> tuple[str, ...] | None:
    info = match.get("info") or {}
    match_type = str(info.get("match_type") or "").upper()
    if match_type not in ALLOWED_FORMATS:
        return None
    teams = info.get("teams") or []
    if len(teams) != 2:
        return None
    outcome = info.get("outcome") or {}
    winner = outcome.get("winner") or outcome.get("eliminator") or outcome.get("bowl_out")
    result = str(outcome.get("result") or "").lower()
    if not winner and result not in {"tie", "draw"}:
        return None
    if winner and winner not in teams:
        return None
    dates = info.get("dates") or []
    if not dates:
        return None
    try:
        # Cricsheet dates use YYYY-MM-DD; use a neutral UTC timestamp because
        # the source does not provide a local kickoff time for every match.
        from datetime import date
        played = date.fromisoformat(str(dates[0]))
    except ValueError:
        return None

    home, away = sorted((str(teams[0]), str(teams[1])), key=str.casefold)
    if winner:
        home_score, away_score = (1, 0) if winner == home else (0, 1)
    else:
        # A tied match without a super-over/bowl-out winner is a genuine tie.
        home_score, away_score = 1, 1

    event = info.get("event") or {}
    event_name = event.get("name") if isinstance(event, dict) else None
    competition = f"{match_type} · {event_name or match_type}"
    match_id = PurePosixPath(filename).stem
    return (
        "cricsheet:men:" + match_id,
        "cricket",
        competition,
        home,
        away,
        played.isoformat() + "T12:00:00.000Z",
        str(home_score),
        str(away_score),
        SOURCE_LABEL,
    )


def main() -> int:
    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not account_id or not token:
        print("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN.", file=sys.stderr)
        return 2

    statements: list[dict] = []
    rows: list[tuple[str, ...]] = []
    imported = 0
    skipped = 0
    uploaded_requests = 0

    print("Downloading Cricsheet men's JSON archive to temporary runner storage.")
    with tempfile.NamedTemporaryFile(prefix="cricsheet-", suffix=".zip") as archive_file:
        request = urllib.request.Request(
            SOURCE_URL,
            headers={"User-Agent": "MYTECK-SPORT cricket history importer"},
        )
        with urllib.request.urlopen(request, timeout=180) as response:
            shutil.copyfileobj(response, archive_file)
        archive_file.flush()

        with zipfile.ZipFile(archive_file.name) as archive:
            json_files = [name for name in archive.namelist() if name.lower().endswith(".json")]
            print(f"Archive contains {len(json_files):,} JSON files; filtering men's T20/IT20/ODI/ODM results.")
            for filename in json_files:
                try:
                    with archive.open(filename) as source:
                        match = json.loads(source.read().decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError, OSError):
                    skipped += 1
                    continue

                compact = compact_match(filename, match)
                if compact is None:
                    skipped += 1
                    continue
                rows.append(compact)
                if len(rows) == ROWS_PER_STATEMENT:
                    statements.append(make_statement(rows))
                    rows = []

                if len(statements) >= STATEMENTS_PER_REQUEST:
                    d1_request(account_id, token, statements)
                    imported += sum(len(statement["params"]) // 9 for statement in statements)
                    uploaded_requests += 1
                    print(f"Uploaded {imported:,} cricket matches in {uploaded_requests} D1 requests.")
                    statements = []

    if rows:
        statements.append(make_statement(rows))
    if statements:
        d1_request(account_id, token, statements)
        imported += sum(len(statement["params"]) // 9 for statement in statements)
        uploaded_requests += 1

    print(
        f"Cricsheet import complete: {imported:,} limited-overs matches uploaded; "
        f"{skipped:,} files skipped; {uploaded_requests} D1 requests."
    )
    d1_request(account_id, token, [{
        "sql": "INSERT INTO m_sports_model_state (state_key, state_value) VALUES (?, ?) ON CONFLICT(state_key) DO UPDATE SET state_value = excluded.state_value, updated_at = CURRENT_TIMESTAMP",
        "params": ["training_requested_sport", "cricket"],
    }])
    print("Requested immediate M Cricket retraining through the scheduler.")
    print("Attribution: Cricsheet, Open Data Commons Attribution License 1.0.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
