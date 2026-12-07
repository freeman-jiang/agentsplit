-- A group reference is the group's ID or its current slug in any case. A slug
-- that a group gave up names no group and is free for any group to claim, so
-- the lookup no longer reads group_slug_history. The app stops writing that
-- table. Its rows stay, so a later migration can drop the table or bring the
-- old lookup back.
CREATE OR REPLACE FUNCTION agentsplit_group_id(ref text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT "id" FROM "groups" WHERE "id" = ref),
    (SELECT "id" FROM "groups" WHERE "slug" = lower(ref)))
$$;
