# MYTECK SPORT — historical data sources

## Football
- OpenFootball football.json — public-domain CC0 final scores, compactly imported by season.
- Attribution is recorded on imported rows as `OpenFootball · CC0`.

## Basketball
- FiveThirtyEight historical NBA Elo dataset (`nba-elo/nbaallelo.csv`).
- Repository license: Creative Commons Attribution 4.0 International (CC BY 4.0).
- Original source noted by FiveThirtyEight: Basketball-Reference.
- Import keeps one completed result per game, drops neutral/ambiguous venues, and stores only team names, date and final score in D1. The 18 MB source CSV is streamed during the manual GitHub Actions import and is never added to the application bundle or repository.
- Imported rows retain the attribution string `FiveThirtyEight NBA Elo · CC BY 4.0 · source Basketball-Reference`.

## Other sports
Additional datasets are integrated only after their schemas and redistribution terms are checked. Non-commercial-only datasets are not imported into a potentially commercial application without a separate license review.

## Cricket
- Cricsheet men's JSON match archive: T20, IT20, ODI and ODM results only; multi-day/Test matches are excluded to avoid mixing different match formats in this first model.
- License: Open Data Commons Attribution License 1.0 (ODC-By). Public use must retain attribution and the license notice.
- The importer reduces each match to team identities, event/format, date and result. Raw ball-by-ball JSON remains temporary in GitHub Actions and is not stored in the Worker bundle.
- Attribution stored on imported rows: `Cricsheet men's JSON · Open Data Commons Attribution 1.0`.
