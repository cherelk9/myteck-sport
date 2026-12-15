# OddsPapi recent football training refresh

- Pull finished football fixtures from the existing `ODDSPAPI_API_KEY` secret for the latest seven days, using four date windows under the provider's 48-hour limit.
- Read the 90-minute `fulltime` score from `/v4/scores` (falling back to `result` only when fulltime is absent) and reject unfinished or invalid fixtures.
- Limit score lookups per run, respect provider cooldowns, and cache fixture lists/scores to avoid unnecessary calls.
- Merge the normalized results into the Neon-only football training input. Existing cross-provider deduplication and the independent model-promotion gate remain in force.
- No D1 reads, writes, schema changes or migrations. [skip-d1-migrations]
