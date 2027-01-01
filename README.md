# Reading Graph

Explore how concepts connect across a library, record what you understand, and find a next reading with an explanation.

- `pipeline/` extracts concepts, proposes prerequisite edges, resolves aliases and ranks readings.
- `schema.sql` and `migrations/` define the SQLite format shared by Python and Rust.
- `server/` implements the [HTTP contract](docs/api.md). The Preact client in `web/` displays the graph and individual reading recommendations.
- `tests/demo.sql` describes four invented lessons, two prerequisite edges and two review disagreements. The tests build a temporary database from scratch.

## Offline verification

With the locked dependencies already available, use Python 3.12 with NetworkX and a Rust toolchain with the crates cached.

```sh
python -m unittest discover -s tests
(cd server && cargo test --locked --offline)
(cd web && npm run build)
```

The API tests call the router in memory. The web build needs the dependencies in `web/package-lock.json`. It generates a local bundle without opening a listener.

## Working with a library

Run commands from this directory. Local files belong in ignored `var/`. The pipeline expects `var/papers/manifest.json` or a directory selected by `KG_PAPERS`. Use an array of objects with a unique `slug`, a `title` and a relative `pdf` filename. Supply only documents you have permission to process. The shared database defaults to `var/kg.db`. Use `KG_DB` for another location.

The full pipeline can download models, use Apple Metal, query external sources and send text to a configured model CLI. Review those integrations before use. No personal library, embeddings, model output, review history or performance baseline is distributed. This snapshot tests synthetic data only. The interactive reader and browser workflows require separate verification.
