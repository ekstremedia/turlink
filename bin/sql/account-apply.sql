-- Puts a copy of an account in place: afterwards the local account has what the other database has of it. Used by
-- `make sync-prod` (bin/sync-prod.sh, from production) and for a worktree's site (bin/copy-account.sh, from the main
-- checkout's site).
--
-- The caller owns the transaction, so a failure anywhere leaves the database as it was, and a trial is this file with a
-- ROLLBACK after it. It has filled a temporary table `sync_<table>` for each copied table of bin/sync-tables.txt, with
-- the other database's rows and numbers, and with the columns that both databases have. A table that the other one
-- lacks has none, and stays as it is here. The account is the psql variable `account`. It is read once, outside the
-- `$$` body, because psql substitutes nothing inside one.
--
--   trips            found by uuid. One that is the same is not written, so its local shares and its number stay. A
--                    changed one is deleted and written anew. One that is only here is deleted, as the app does it.
--   suggested routes the account's own and those without an owner here (other people's, from an earlier copy) go, and
--                    the account's own and everyone's published ones come
--   any other table  the account's rows go, and the staged ones come
--
-- Nothing of another local account is written. The last query answers `OUTCOME TABLE NUMBER`, a row each:
-- `new`, `changed`, `same` and `total` for what the account has now, `gone` for what was only here.

-- Friends' open pages are not told of a copy (src/config/database.rs). The triggers do the rest of their work.
SET LOCAL turlink.updates = 'off';
SET LOCAL account_copy.account = :'account';

-- No upload or edit may land between the comparison and the copy. Readers are not held up.
LOCK TABLE trips, contributed_routes IN EXCLUSIVE MODE;

CREATE TEMP TABLE outcomes (outcome text, about text, number bigint) ON COMMIT DROP;

-- What was staged, a row for each column.
CREATE TEMP VIEW staged AS
SELECT substr(c.relname, 6) AS table_name, a.attname AS column_name, a.attnum AS place
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
 WHERE c.relnamespace = pg_my_temp_schema() AND c.relkind = 'r' AND c.relname LIKE 'sync\_%'
   AND a.attnum > 0 AND NOT a.attisdropped;

-- The staged columns of a table but `without`, and but a number that this database gives out itself.
CREATE FUNCTION pg_temp.columns_of(child text, VARIADIC without text[] DEFAULT '{}') RETURNS text LANGUAGE sql AS $$
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY place) FROM staged
     WHERE table_name = child AND column_name <> ALL (without)
       AND pg_get_serial_sequence(quote_ident(child), column_name) IS NULL
$$;

DO $$
DECLARE
    account_id bigint;
    child text;
    key text;
    names text;
    differing bigint[];
BEGIN
    SELECT id INTO account_id FROM users WHERE username = current_setting('account_copy.account');
    IF account_id IS NULL THEN
        RAISE EXCEPTION 'there is no local account with this username';
    END IF;

    -- From here on the staged rows are the local account's, so they can be compared and copied as they are.
    FOR child, key IN SELECT table_name, column_name FROM staged WHERE column_name IN ('user_id', 'owner_id') LOOP
        EXECUTE format('UPDATE %I SET %I = %s', 'sync_' || child, key, account_id);
    END LOOP;
    FOR child IN SELECT DISTINCT table_name FROM staged LOOP
        EXECUTE format('ANALYZE %I', 'sync_' || child);
    END LOOP;

    -- ---- Trips ---------------------------------------------------------------------------------------------

    CREATE TEMP TABLE trip_plan ON COMMIT DROP AS
    SELECT s.id AS theirs, s.uuid AS trip_uuid, t.id AS ours, t.id IS NOT NULL AS same
      FROM sync_trips s LEFT JOIN trips t ON t.uuid = s.uuid AND t.user_id = account_id;

    -- A trip is the same when its row and every row that belongs to it are.
    names := pg_temp.columns_of('trips');
    EXECUTE format(
        'UPDATE trip_plan p SET same = false
          WHERE same AND NOT EXISTS (SELECT %1$s FROM trips WHERE id = p.ours
                                     INTERSECT SELECT %1$s FROM sync_trips WHERE id = p.theirs)', names);
    FOR child IN SELECT table_name FROM staged WHERE column_name = 'trip_id' LOOP
        names := pg_temp.columns_of(child, 'trip_id');
        EXECUTE format(
            'WITH theirs AS (SELECT p.ours, %1$s FROM %2$I JOIN trip_plan p ON p.theirs = trip_id WHERE same),
                  here AS (SELECT p.ours, %1$s FROM %3$I JOIN trip_plan p ON p.ours = trip_id WHERE same)
             SELECT array_agg(DISTINCT ours)
               FROM ((TABLE theirs EXCEPT TABLE here) UNION ALL (TABLE here EXCEPT TABLE theirs)) differences',
            names, 'sync_' || child, child) INTO differing;
        UPDATE trip_plan SET same = false WHERE ours = ANY (differing);
    END LOOP;

    CREATE TEMP TABLE leaving ON COMMIT DROP AS
    SELECT t.id, t.uuid, p.ours IS NULL AS for_good
      FROM trips t LEFT JOIN trip_plan p ON p.ours = t.id
     WHERE t.user_id = account_id AND p.same IS NOT TRUE;

    INSERT INTO outcomes
    SELECT CASE WHEN ours IS NULL THEN 'new' WHEN same THEN 'same' ELSE 'changed' END, 'trips', count(*)
      FROM trip_plan GROUP BY 1
    UNION ALL SELECT 'gone', 'trips', count(*) FROM leaving WHERE for_good
    UNION ALL SELECT 'gone', 'trip_shares', count(*) FROM trip_shares WHERE trip_id IN (SELECT id FROM leaving);

    -- What belongs to a trip goes with it. A device that has one of these is told, as after any delete.
    DELETE FROM trips WHERE id IN (SELECT id FROM leaving);
    INSERT INTO deleted_trips (user_id, uuid, deleted_at)
    SELECT account_id, uuid, now() AT TIME ZONE 'UTC' FROM leaving WHERE for_good
        ON CONFLICT (user_id, uuid) DO NOTHING;
    DELETE FROM deleted_trips WHERE user_id = account_id AND uuid IN (SELECT trip_uuid FROM trip_plan);

    -- The other database's number is never used here: a written trip takes the next local one.
    UPDATE trip_plan SET ours = nextval(pg_get_serial_sequence('trips', 'id')) WHERE NOT same;
    names := pg_temp.columns_of('trips');
    EXECUTE format(
        'INSERT INTO trips (id, %1$s)
         SELECT p.ours, %1$s FROM sync_trips JOIN trip_plan p ON p.theirs = id WHERE NOT p.same', names);
    FOR child IN SELECT table_name FROM staged WHERE column_name = 'trip_id' LOOP
        names := pg_temp.columns_of(child, 'trip_id');
        EXECUTE format(
            'INSERT INTO %1$I (trip_id, %3$s)
             SELECT p.ours, %3$s FROM %2$I JOIN trip_plan p ON p.theirs = trip_id WHERE NOT p.same',
            child, 'sync_' || child, names);
    END LOOP;

    -- ---- Favourites ----------------------------------------------------------------------------------------

    -- Each import gave the marked routes ids of its own. A favourite follows its route by what the route is: the same
    -- key and content, or the same key when only one route here has it. One without a match keeps its id.
    IF to_regclass('pg_temp.sync_route_identities') IS NOT NULL THEN
        UPDATE sync_route_favourites f SET public_id = here.public_id
          FROM sync_route_identities t CROSS JOIN LATERAL (
              SELECT coalesce(min(i.public_id::text) FILTER (WHERE i.content_hash = t.content_hash),
                              CASE WHEN count(*) = 1 THEN min(i.public_id::text) END)::uuid AS public_id
                FROM route_identities i
               WHERE i.source = t.source AND i.family = t.family AND i.key_hash = t.key_hash
                 AND i.name_key IS NOT DISTINCT FROM t.name_key) here
         WHERE f.public_id = t.public_id AND here.public_id IS NOT NULL;
        DELETE FROM sync_route_favourites a USING sync_route_favourites b
         WHERE a.public_id = b.public_id AND a.ctid > b.ctid;
    END IF;

    -- ---- Suggested routes ----------------------------------------------------------------------------------

    IF to_regclass('pg_temp.sync_contributed_routes') IS NOT NULL THEN
        INSERT INTO outcomes
        SELECT 'gone', 'contributed_routes', count(*) FROM contributed_routes
         WHERE (owner_id = account_id OR owner_id IS NULL)
           AND id NOT IN (SELECT id FROM sync_contributed_routes UNION ALL SELECT route_id FROM sync_public_contributed_routes)
        UNION ALL SELECT 'total', 'contributed_routes', count(*) FROM sync_contributed_routes
        UNION ALL SELECT 'total', 'public_contributed_routes', count(*) FROM sync_public_contributed_routes;
        DELETE FROM contributed_routes WHERE owner_id = account_id OR owner_id IS NULL;

        -- A route points at its versions and they point at it, so its pointers come last, found again by revision.
        names := pg_temp.columns_of('contributed_routes', 'latest_version', 'published_version');
        EXECUTE format('INSERT INTO contributed_routes (%1$s) SELECT %1$s FROM sync_contributed_routes', names);
        names := pg_temp.columns_of('contributed_route_versions');
        EXECUTE format(
            'INSERT INTO contributed_route_versions (%1$s) SELECT %1$s FROM sync_contributed_route_versions ORDER BY id',
            names);
        -- Only the owner's own proposals cross before approval. Restore their local identity so an
        -- imported draft stays visible and reviewable. An approved edit can belong to somebody else.
        IF EXISTS (SELECT FROM staged WHERE table_name = 'contributed_route_versions' AND column_name = 'base_revision') THEN
            UPDATE contributed_route_versions v SET submitted_by = account_id
              FROM sync_contributed_routes r WHERE r.id = v.route_id
               AND v.base_revision IS NOT NULL AND v.status <> 'accepted';
        END IF;
        UPDATE contributed_routes r
           SET latest_version = coalesce(latest.id, published.id), published_version = published.id
          FROM sync_contributed_routes s
          LEFT JOIN sync_contributed_route_versions l ON l.id = s.latest_version
          LEFT JOIN contributed_route_versions latest ON (latest.route_id, latest.revision) = (l.route_id, l.revision)
          LEFT JOIN sync_contributed_route_versions p ON p.id = s.published_version
          LEFT JOIN contributed_route_versions published ON (published.route_id, published.revision) = (p.route_id, p.revision)
         WHERE r.id = s.id;

        -- Of other people's there is the published version alone, as the public view shows it: no account, no answer
        -- from a reviewer, and nothing of which language or terms it was sent under.
        INSERT INTO contributed_routes (id, created_at, updated_at)
        SELECT route_id, updated_at, updated_at FROM sync_public_contributed_routes;
        INSERT INTO contributed_route_versions (route_id, revision, snapshot, title, folded, activity, geom, preview,
                                                follow_line, status, locale, terms, accepted_at, created_at, updated_at)
        SELECT route_id, revision, snapshot, title, folded, activity, geom, preview,
               follow_line, 'accepted', 'nb', '', updated_at, updated_at, updated_at
          FROM sync_public_contributed_routes;
        UPDATE contributed_routes r SET latest_version = v.id, published_version = v.id
          FROM sync_public_contributed_routes s JOIN contributed_route_versions v ON v.route_id = s.route_id
         WHERE r.id = s.route_id;
    END IF;

    -- ---- Whatever else is the account's --------------------------------------------------------------------

    FOR child, key IN
        SELECT table_name, column_name FROM staged s
         WHERE column_name IN ('user_id', 'owner_id') AND table_name NOT IN ('trips', 'contributed_routes')
           AND NOT EXISTS (SELECT FROM staged t WHERE t.table_name = s.table_name AND t.column_name = 'trip_id')
    LOOP
        -- What is only here is told by the primary key: the rest of a row may have changed on either side.
        SELECT string_agg(quote_ident(attname), ', ') INTO names
          FROM pg_index JOIN pg_attribute ON attrelid = indrelid AND attnum = ANY (indkey)
         WHERE indrelid = child::regclass AND indisprimary AND attname <> key;
        EXECUTE format(
            'INSERT INTO outcomes
             SELECT ''gone'', %1$L, count(*) FROM %1$I WHERE %3$I = %4$s AND (%5$s) NOT IN (SELECT %5$s FROM %2$I)
             UNION ALL SELECT ''total'', %1$L, count(*) FROM %2$I',
            child, 'sync_' || child, key, account_id, names);
        EXECUTE format('DELETE FROM %I WHERE %I = %s', child, key, account_id);
        names := pg_temp.columns_of(child);
        EXECUTE format('INSERT INTO %1$I (%3$s) SELECT %3$s FROM %2$I', child, 'sync_' || child, names);
    END LOOP;
END $$;

SELECT outcome, about, number FROM outcomes WHERE number > 0 ORDER BY 1, 2;
