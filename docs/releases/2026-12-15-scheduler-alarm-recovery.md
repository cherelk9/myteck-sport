# Durable scheduler alarm recovery

The scheduler start path now checks existing Durable Object alarms and resets missing, stale or distant alarms to the next minute. Every Worker request also verifies that the scheduler has a near-term alarm. This prevents a previously persisted future alarm from indefinitely delaying Neon model training requests.

No D1 schema changes or migrations. [skip-d1-migrations]
