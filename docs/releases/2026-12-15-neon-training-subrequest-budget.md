# Neon training subrequest budget

The football refresh is bounded to stay below the Cloudflare Worker per-invocation subrequest ceiling:

- SportScore: seven-day refresh window.
- ESPN: eight high-coverage football competitions for training (other app/live-feed calls are unchanged).
- OpenFootball: active season only, seven major competitions; historical seasons remain in Neon and are not rescanned by every training alarm.
- OddsPapi: four date windows under 48 hours and at most eight score lookups per run.
- A zero-result active-season attempt is cached for six hours to avoid retrying every alarm.

The expected upstream request budget is bounded to about 34 calls before Neon SQL operations. D1 is not read or written by the model training path. No schema changes or migrations. [skip-d1-migrations]
