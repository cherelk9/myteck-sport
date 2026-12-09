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


## Football — World Football Database
- Source: World Football Database historical results, newest 40,000 rows selected for the initial import.
- Coverage described by the publisher: 114,654 completed results across 57 competitions, 1888–89 to 2025–26.
- License: CC BY 4.0. Attribution stored with each row: Matt Crawford, World Football Database, DOI 10.5281/zenodo.24420784.
- The importer intentionally does not use Football-Data.co.uk for AI training: its current fair-use policy explicitly excludes commercial/AI training projects. StatsBomb Open Data is research-oriented and requires source/logo attribution; it is not mixed into the production training archive without separate permission review.

## Tennis — Jeff Sackmann ATP/WTA
- Source: archival mirror of Jeff Sackmann's ATP and WTA match-result CSV files, 2010–2026; newest 40,000 results selected for the initial import.
- License: CC BY-NC-SA 4.0. This is non-commercial only and share-alike. If MYTECK SPORT is monetized or used commercially, this source must be removed or separately licensed before that use.
- The importer stores compact match outcomes and tournament/surface labels, not raw point-by-point files. Winner/loser sides are deterministically randomized so the model cannot learn a false home-player-always-wins shortcut.
- Attribution stored with each row: Jeff Sackmann, ATP/WTA data, CC BY-NC-SA 4.0.

## Basketball — play-by-play / shot detail
- The next feature phase can use the Apache-2.0 shufinskiy/nba_data archive for event/shot feature extraction. It is not yet imported into D1: the current 58,989-game NBA Elo archive remains the production training base until a tested compact feature pipeline is ready.
