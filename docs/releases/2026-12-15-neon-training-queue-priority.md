# Neon training queue priority

The Durable Object scheduler now consumes queued model-training requests from Neon before running unrelated scheduled maintenance or D1 journal/reconciliation work. A D1 outage or quota exhaustion therefore cannot prevent the Neon-only model refresh from starting. Training still fails closed if Neon is unavailable, and the queued request is cleared only after the Neon training run completes.

No D1 schema changes or migrations. [skip-d1-migrations]
