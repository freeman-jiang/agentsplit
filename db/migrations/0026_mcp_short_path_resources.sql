-- Backfill /mcp OAuth resource and client-resource link rows for deployments
-- that already have /api/mcp rows, so existing DCR and cached CIMD clients can
-- authorize for /mcp without re-registering. Additive and idempotent.
INSERT INTO "oauth_resource" (
  "id",
  "identifier",
  "name",
  "access_token_ttl",
  "refresh_token_ttl",
  "signing_algorithm",
  "signing_key_id",
  "allowed_scopes",
  "custom_claims",
  "dpop_bound_access_tokens_required",
  "disabled",
  "created_at",
  "updated_at",
  "policy_version",
  "metadata"
)
SELECT
  'mcp_res_' || md5(regexp_replace(r."identifier", '/api/mcp$', '/mcp')),
  regexp_replace(r."identifier", '/api/mcp$', '/mcp'),
  r."name",
  r."access_token_ttl",
  r."refresh_token_ttl",
  r."signing_algorithm",
  r."signing_key_id",
  r."allowed_scopes",
  r."custom_claims",
  r."dpop_bound_access_tokens_required",
  r."disabled",
  coalesce(r."created_at", now()),
  now(),
  r."policy_version",
  r."metadata"
FROM "oauth_resource" r
WHERE r."identifier" LIKE '%/api/mcp'
ON CONFLICT ("identifier") DO NOTHING;
--> statement-breakpoint
INSERT INTO "oauth_client_resource" (
  "id",
  "client_id",
  "resource_id",
  "metadata",
  "created_at"
)
SELECT
  'mcp_link_' || md5(cr."client_id" || ':' || regexp_replace(cr."resource_id", '/api/mcp$', '/mcp')),
  cr."client_id",
  regexp_replace(cr."resource_id", '/api/mcp$', '/mcp'),
  cr."metadata",
  coalesce(cr."created_at", now())
FROM "oauth_client_resource" cr
JOIN "oauth_resource" sibling
  ON sibling."identifier" = regexp_replace(cr."resource_id", '/api/mcp$', '/mcp')
WHERE cr."resource_id" LIKE '%/api/mcp'
ON CONFLICT ("client_id", "resource_id") DO NOTHING;
