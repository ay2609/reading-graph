# Schema migrations

`schema.sql` is the frozen **version 1** baseline. Every later change is a file here named `NNN_description.sql`,
applied in order by `pipeline/db.py` and recorded in `PRAGMA user_version`. The Rust server should refuse
to start if `user_version` is below the version it was built for.

Rules: never edit an applied migration; add a new one. Keep migrations idempotent (`IF NOT EXISTS`) where SQLite allows.
`ALTER TABLE ... ADD COLUMN` is not idempotent, so guard it in Python if needed, or accept that it runs exactly once.
