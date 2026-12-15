# Learned bookmaker goal-rate analysis

This release connects bookmaker market analysis to real completed football results archived in Neon.

- Uses only fixtures before the requested kickoff, within the preceding 730 days.
- Builds home expected goals from the home team's home scoring/conceding history and the away team's away defensive history.
- Builds away expected goals from the away team's away scoring/conceding history and the home team's home defensive history.
- Shrinks team rates toward a competition-wide baseline (or a global football baseline when the competition sample is too small).
- Requires at least five relevant home matches for the home team and five relevant away matches for the away team, plus at least 20 baseline fixtures.
- Falls back to the existing 1X2-calibrated Poisson approximation when historical samples are insufficient or Neon is temporarily unavailable.
- Corners, cards and half-time markets remain explicitly unevaluated until dedicated historical models exist.
- No schema changes or D1 migrations are required. [skip-d1-migrations]

The existing Elo model and its promotion gate are unchanged. This feature uses the already archived historical results to estimate goal markets; it does not claim the candidate Elo retraining was promoted.