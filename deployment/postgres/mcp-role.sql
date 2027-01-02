-- Query analysis and the read-only role for the Postgres MCP server (.mcp.json): an agent can read
-- the schema, statement timings and query plans, but not secrets or personal data. Run it as the
-- superuser of the database (turlink in Docker, usually postgres elsewhere) with the role's password
-- from ~/.pgpass; docs/agent-tools.md, "Postgres MCP", has the command. It is idempotent: re-run it
-- after adding a grant below.

-- Keep the password out of the server log, also when a statement fails.
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';

-- The libraries come with the server: docker/postgres/Dockerfile here. A native one needs the hypopg
-- package and pg_stat_statements in shared_preload_libraries.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS hypopg;

SELECT 'CREATE ROLE turlink_mcp' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'turlink_mcp') \gexec
ALTER ROLE turlink_mcp LOGIN PASSWORD :'pw' CONNECTION LIMIT 3;

-- A second fence under the server's restricted mode: read-only, short statements.
ALTER ROLE turlink_mcp SET default_transaction_read_only = on;
ALTER ROLE turlink_mcp SET statement_timeout = '30s';

GRANT CONNECT ON DATABASE turlink TO turlink_mcp;
GRANT USAGE ON SCHEMA public TO turlink_mcp;

-- Opt-in, table by table: a new table stays unreadable until it is granted here.
-- Left out on purpose: sessions (payloads, IP addresses), browser_sign_ins (the hashes
-- of the browsers' tokens), cache, jobs, failed_jobs
-- and job batches (serialized payloads), users' name, email, password, remember_token
-- and ban_note (what an administrator wrote about a person), their settings (share_*,
-- accept_friend_requests, weight_kg, height_cm and map_*), admin_actions (who
-- did what to which account), route_favourites (which routes a person likes),
-- trip_places (private markers and notes), trip_point_moves and trip_points_removed (the original
-- coordinates and sensor readings an owner can restore with Undo). No
-- pg_read_all_stats either: it would show the queries of every role and database on the server.
-- Without it pg_stat_statements shows this role only its own statements. A new grant is also added
-- to tests/mcp_role.test.mjs.
GRANT SELECT ON migrations TO turlink_mcp;
-- is_admin and banned_at are what the administrators' table filters on (its partial indexes).
-- Run the migrations first: a grant on a column that is not there stops the script.
GRANT SELECT (id, email_verified_at, created_at, updated_at, is_admin, banned_at) ON users TO turlink_mcp;

-- The tables kept from the role, one `kept out` line each. tests/mcp_role.rs reads them:
-- every table is granted above or named here, so a new table is a decision, never an accident.
--
-- On purpose (above):
-- kept out: admin_actions
-- kept out: browser_sign_ins
-- kept out: cache
-- kept out: cache_locks
-- kept out: failed_jobs
-- kept out: job_batch_jobs
-- kept out: job_batches
-- kept out: jobs
-- kept out: route_favourites
-- kept out: sessions
-- kept out: trip_places
-- kept out: trip_point_moves
-- kept out: trip_points_removed
-- kept out: user_gravatars
--
-- Nobody has decided on these, so they stay out until somebody does:
-- kept out: activity_reads
-- kept out: api_tokens
-- kept out: blocks
-- kept out: deleted_credentials
-- kept out: deleted_trips
-- kept out: features
-- kept out: friend_mail_deliveries
-- kept out: friendships
-- kept out: live_chunks
-- kept out: live_grants
-- kept out: live_request_receipts
-- kept out: live_sources
-- kept out: passkeys
-- kept out: route_candidates
-- kept out: route_changes
-- kept out: route_derivations
-- kept out: route_edges
-- kept out: route_evidence
-- kept out: route_features
-- kept out: route_generation_questions
-- kept out: route_generations
-- kept out: route_groups
-- kept out: route_identities
-- kept out: route_identity_answers
-- kept out: route_identity_corrections
-- kept out: route_identity_questions
-- kept out: route_import_attempts
-- kept out: route_memberships
-- kept out: route_names
-- kept out: route_outing_events
-- kept out: route_outing_outcomes
-- kept out: route_outings
-- kept out: route_parts
-- kept out: route_points
-- kept out: route_previews
-- kept out: route_publication_pointer
-- kept out: route_publications
-- kept out: route_published_identities
-- kept out: route_review_closures
-- kept out: route_review_ground
-- kept out: route_reviews
-- kept out: route_source_state
-- kept out: route_summaries
-- kept out: route_suspension_closures
-- kept out: route_suspension_events
-- kept out: route_suspension_ground
-- kept out: route_switch_events
-- kept out: route_sync_runs
-- kept out: route_tile_sets
-- kept out: route_tile_labels
-- kept out: route_tiles
-- kept out: route_tombstones
-- kept out: route_traversals
-- kept out: contributed_route_versions
-- kept out: contributed_routes
-- kept out: route_photo_files
-- kept out: route_photos
-- kept out: route_plans
-- kept out: route_report_photos
-- kept out: route_reports
-- kept out: route_review_actions
-- kept out: route_review_receipts
-- kept out: route_suggestions
-- kept out: shared_list_receipts
-- kept out: social_activity
-- kept out: trip_cells
-- kept out: trip_hours
-- kept out: trip_cut_cells
-- kept out: trip_cuts
-- kept out: trip_lines
-- kept out: trip_points
-- kept out: trip_shares
-- kept out: trips
-- kept out: update_outbox
