CREATE TABLE "deleted_groups" (
	"group_id" text PRIMARY KEY NOT NULL,
	"deleted_by" text NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deleted_groups" ADD CONSTRAINT "deleted_groups_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deleted_groups" ADD CONSTRAINT "deleted_groups_deleted_by_user_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint

-- A group deletion is permanent: its receipts are purged and the group can never come back.
CREATE FUNCTION agentsplit_keep_group_deletions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A group deletion is permanent' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "deleted_groups_permanent" BEFORE UPDATE OR DELETE ON "deleted_groups" FOR EACH ROW EXECUTE FUNCTION agentsplit_keep_group_deletions();
--> statement-breakpoint
CREATE TRIGGER "deleted_groups_no_truncate" BEFORE TRUNCATE ON "deleted_groups" FOR EACH STATEMENT EXECUTE FUNCTION agentsplit_keep_group_deletions();
