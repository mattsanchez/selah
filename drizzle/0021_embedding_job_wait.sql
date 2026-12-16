ALTER TABLE "public"."embedding_job" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "public"."embedding_job" ADD COLUMN "rate_limits" integer DEFAULT 0 NOT NULL;
