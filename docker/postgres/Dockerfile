# PostgreSQL 19 + PostGIS 3. The postgis/postgis images are amd64-only, which
# means slow emulation on Apple Silicon; the official postgres image is
# multi-arch and already carries the pgdg apt repository.
#
# hypopg and a preloaded pg_stat_statements: the Postgres MCP server (.mcp.json)
# uses them to measure queries and to test an index without building it.
# deployment/postgres/mcp-role.sql creates the extensions.
FROM postgres:19-trixie

RUN apt-get update \
	&& apt-get install -y --no-install-recommends postgresql-19-postgis-3 postgresql-19-hypopg \
	&& rm -rf /var/lib/apt/lists/*

# Room for the locks of `cargo test`. After a recompile every test wipes a database of its own, in one
# transaction that holds a lock on each table and index, about 1,600 of them, and all worktrees share this server.
# PostgreSQL's 128 for each connection is full at eight wipes; 512 costs 19 MB. `tests/test_databases.rs` counts.
CMD ["postgres", "-c", "shared_preload_libraries=pg_stat_statements", "-c", "max_locks_per_transaction=512"]
