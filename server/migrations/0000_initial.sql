CREATE TYPE "public"."agreement_status" AS ENUM('proposed', 'accepted', 'declined', 'ended');--> statement-breakpoint
CREATE TYPE "public"."car_body" AS ENUM('hatchback', 'sedan', 'suv', 'mpv');--> statement-breakpoint
CREATE TYPE "public"."case_kind" AS ENUM('loan_rejected', 'dealer_default', 'receipt_review', 'dispute', 'payment_problem');--> statement-breakpoint
CREATE TYPE "public"."case_state" AS ENUM('open', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."dealer_status" AS ENUM('pending', 'verified', 'rejected', 'suspended');--> statement-breakpoint
CREATE TYPE "public"."document_status" AS ENUM('submitted', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."document_type" AS ENUM('gst', 'licence', 'authorisation', 'other');--> statement-breakpoint
CREATE TYPE "public"."fuel_type" AS ENUM('petrol', 'diesel', 'cng', 'electric', 'hybrid');--> statement-breakpoint
CREATE TYPE "public"."gearbox_type" AS ENUM('manual', 'automatic');--> statement-breakpoint
CREATE TYPE "public"."group_state" AS ENUM('open', 'payment', 'extended', 'bidding', 'negotiation', 'confirmation', 'repricing', 'dealer_decision', 'booking', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."job_state" AS ENUM('waiting', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."ledger_account" AS ENUM('held', 'buyer', 'groupdrive', 'dealer');--> statement-breakpoint
CREATE TYPE "public"."member_state" AS ENUM('waitlisted', 'reserved', 'paid', 'confirmed', 'opted_out', 'left', 'released', 'refunded');--> statement-breakpoint
CREATE TYPE "public"."order_step" AS ENUM('awaiting_booking', 'receipt_review', 'booked', 'invoiced', 'registered', 'delivered', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."payment_state" AS ENUM('created', 'failed', 'paid', 'refund_pending', 'refunded', 'split_pending', 'split');--> statement-breakpoint
CREATE TYPE "public"."quote_status" AS ENUM('submitted', 'won', 'lost');--> statement-breakpoint
CREATE TYPE "public"."refund_state" AS ENUM('pending', 'done', 'problem');--> statement-breakpoint
CREATE TYPE "public"."split_reason" AS ENUM('sale', 'forfeit');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('buyer', 'dealer', 'admin', 'owner');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('invited', 'active', 'suspended', 'deleted');--> statement-breakpoint
CREATE TABLE "agreements" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"dealer_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"city" text DEFAULT 'Dehradun' NOT NULL,
	"minimums" jsonb NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"status" "agreement_status" DEFAULT 'proposed' NOT NULL,
	"responded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audits" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"target" text,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "brands_name_unique" UNIQUE("name"),
	CONSTRAINT "brands_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "cars" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"body" "car_body" NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"image_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "cars_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "cases" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "case_kind" NOT NULL,
	"order_id" uuid,
	"payment_id" uuid,
	"opened_by_id" uuid,
	"message" text NOT NULL,
	"evidence_id" uuid,
	"state" "case_state" DEFAULT 'open' NOT NULL,
	"outcome" text,
	"resolution" text,
	"resolved_by_id" uuid,
	"open_key" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "cases_openKey_unique" UNIQUE("open_key")
);
--> statement-breakpoint
CREATE TABLE "dealer_brands" (
	"dealer_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	CONSTRAINT "dealer_brands_dealer_id_brand_id_pk" PRIMARY KEY("dealer_id","brand_id")
);
--> statement-breakpoint
CREATE TABLE "dealer_documents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"dealer_id" uuid NOT NULL,
	"type" "document_type" NOT NULL,
	"file_id" uuid NOT NULL,
	"status" "document_status" DEFAULT 'submitted' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"legal_name" text NOT NULL,
	"gstin" text NOT NULL,
	"phone" text NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"city" text DEFAULT 'Dehradun' NOT NULL,
	"status" "dealer_status" DEFAULT 'pending' NOT NULL,
	"status_reason" text,
	"vendor_id" text,
	"vendor_approved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "dealers_userId_unique" UNIQUE("user_id"),
	CONSTRAINT "dealers_gstin_unique" UNIQUE("gstin")
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"key" text NOT NULL,
	"name" text,
	"content_type" text NOT NULL,
	"size" integer,
	"public" boolean DEFAULT false NOT NULL,
	"uploaded_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "files_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "group_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"group_id" uuid NOT NULL,
	"from" "group_state",
	"to" "group_state" NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"actor_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "groups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"car_id" uuid NOT NULL,
	"city" text DEFAULT 'Dehradun' NOT NULL,
	"creator_id" uuid NOT NULL,
	"agreement_id" uuid NOT NULL,
	"state" "group_state" DEFAULT 'open' NOT NULL,
	"rules" jsonb NOT NULL,
	"minimums" jsonb NOT NULL,
	"reserved_count" integer DEFAULT 0 NOT NULL,
	"paid_count" integer DEFAULT 0 NOT NULL,
	"waitlist_count" integer DEFAULT 0 NOT NULL,
	"phase_ends_at" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"mix" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"base_count" integer DEFAULT 0 NOT NULL,
	"tier" integer,
	"bid_extended" boolean DEFAULT false NOT NULL,
	"repriced" boolean DEFAULT false NOT NULL,
	"bid_count" integer,
	"winning_quote_id" uuid,
	"fail_reason" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "groups_reserved_check" CHECK ("groups"."reserved_count" >= 0),
	CONSTRAINT "groups_paid_check" CHECK ("groups"."paid_count" >= 0),
	CONSTRAINT "groups_waitlist_check" CHECK ("groups"."waitlist_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "idempotency" (
	"key" text PRIMARY KEY NOT NULL,
	"body_hash" text NOT NULL,
	"status" integer,
	"response" json,
	"locked_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "interests" (
	"buyer_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"city" text DEFAULT 'Dehradun' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "interests_buyer_id_car_id_city_pk" PRIMARY KEY("buyer_id","car_id","city")
);
--> statement-breakpoint
CREATE TABLE "inventory" (
	"dealer_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"available" integer DEFAULT 0 NOT NULL,
	"lead_days" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "inventory_dealer_id_variant_id_pk" PRIMARY KEY("dealer_id","variant_id"),
	CONSTRAINT "inventory_available_check" CHECK ("inventory"."available" >= 0),
	CONSTRAINT "inventory_lead_days_check" CHECK ("inventory"."lead_days" >= 0)
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"group_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"viewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "invitations_group_id_dealer_id_pk" PRIMARY KEY("group_id","dealer_id")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"type" text NOT NULL,
	"key" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" "job_state" DEFAULT 'waiting' NOT NULL,
	"run_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"locked_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "jobs_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "ledger" (
	"payment_id" uuid NOT NULL,
	"movement" text NOT NULL,
	"account" "ledger_account" NOT NULL,
	"amount_paise" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "ledger_payment_id_movement_account_pk" PRIMARY KEY("payment_id","movement","account")
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"group_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"colour" text DEFAULT 'Any colour' NOT NULL,
	"state" "member_state" NOT NULL,
	"holds_token" boolean DEFAULT false NOT NULL,
	"confirmed_at" timestamp with time zone,
	"contact_consent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "members_groupId_buyerId_unique" UNIQUE("group_id","buyer_id")
);
--> statement-breakpoint
CREATE TABLE "metrics" (
	"hour" timestamp with time zone NOT NULL,
	"route" text NOT NULL,
	"counts" integer[] NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "metrics_hour_route_pk" PRIMARY KEY("hour","route")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"link" text,
	"read_at" timestamp with time zone,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "notifications_dedupeKey_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"member_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"colour" text NOT NULL,
	"price" jsonb NOT NULL,
	"step" "order_step" DEFAULT 'awaiting_booking' NOT NULL,
	"book_by" timestamp with time zone NOT NULL,
	"booking_extended" boolean DEFAULT false NOT NULL,
	"receipt_id" uuid,
	"receipt_at" timestamp with time zone,
	"expected_delivery" timestamp with time zone,
	"late_alert_at" timestamp with time zone,
	"cancel_reason" text,
	"history" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "orders_memberId_unique" UNIQUE("member_id")
);
--> statement-breakpoint
CREATE TABLE "otps" (
	"phone_hash" text PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"member_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"amount_paise" bigint NOT NULL,
	"platform_paise" bigint NOT NULL,
	"dealer_paise" bigint NOT NULL,
	"state" "payment_state" DEFAULT 'created' NOT NULL,
	"split_reason" "split_reason",
	"provider" text NOT NULL,
	"order_id" text NOT NULL,
	"provider_payment_id" text,
	"checkout" jsonb,
	"paid_at" timestamp with time zone,
	"problem" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "payments_orderId_unique" UNIQUE("order_id"),
	CONSTRAINT "payments_providerPaymentId_unique" UNIQUE("provider_payment_id"),
	CONSTRAINT "payments_amount_check" CHECK ("payments"."amount_paise" >= 0),
	CONSTRAINT "payments_platform_check" CHECK ("payments"."platform_paise" >= 0),
	CONSTRAINT "payments_dealer_check" CHECK ("payments"."dealer_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "quote_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"quote_id" uuid NOT NULL,
	"round" "group_state" NOT NULL,
	"copy" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quotes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"group_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"perks" text DEFAULT '' NOT NULL,
	"colour_note" text DEFAULT '' NOT NULL,
	"delivery_days" integer NOT NULL,
	"total_paise" bigint NOT NULL,
	"priced_at" timestamp with time zone NOT NULL,
	"status" "quote_status" DEFAULT 'submitted' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "quotes_groupId_dealerId_unique" UNIQUE("group_id","dealer_id"),
	CONSTRAINT "quotes_total_check" CHECK ("quotes"."total_paise" >= 0),
	CONSTRAINT "quotes_delivery_check" CHECK ("quotes"."delivery_days" >= 1)
);
--> statement-breakpoint
CREATE TABLE "rates" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"payment_id" uuid NOT NULL,
	"refund_id" text NOT NULL,
	"amount_paise" bigint NOT NULL,
	"reason" text NOT NULL,
	"state" "refund_state" DEFAULT 'pending' NOT NULL,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "refunds_paymentId_unique" UNIQUE("payment_id"),
	CONSTRAINT "refunds_refundId_unique" UNIQUE("refund_id"),
	CONSTRAINT "refunds_amount_check" CHECK ("refunds"."amount_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"order_id" uuid NOT NULL,
	"buyer_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"car_id" uuid NOT NULL,
	"rating" integer NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "reviews_orderId_unique" UNIQUE("order_id"),
	CONSTRAINT "reviews_rating_check" CHECK ("reviews"."rating" between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"previous_hash" text,
	"rotated_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"device" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"role" "user_role" NOT NULL,
	"status" "user_status" DEFAULT 'active' NOT NULL,
	"phone" text,
	"email" text,
	"name" text DEFAULT '' NOT NULL,
	"city" text DEFAULT 'Dehradun' NOT NULL,
	"adult_confirmed_at" timestamp with time zone,
	"terms_accepted_at" timestamp with time zone,
	"active_reservations" integer DEFAULT 0 NOT NULL,
	"password_hash" text,
	"totp_secret" text,
	"totp_enabled" boolean DEFAULT false NOT NULL,
	"totp_last_step" integer DEFAULT 0 NOT NULL,
	"recovery_hashes" text[] DEFAULT '{}' NOT NULL,
	"setup_hash" text,
	"setup_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "users_phone_unique" UNIQUE("phone"),
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_setupHash_unique" UNIQUE("setup_hash"),
	CONSTRAINT "users_reservations_check" CHECK ("users"."active_reservations" >= 0),
	CONSTRAINT "users_email_check" CHECK ("users"."email" = lower("users"."email"))
);
--> statement-breakpoint
CREATE TABLE "variants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"car_id" uuid NOT NULL,
	"name" text NOT NULL,
	"fuel" "fuel_type" NOT NULL,
	"gearbox" "gearbox_type" NOT NULL,
	"ex_showroom_paise" bigint NOT NULL,
	"colours" text[] DEFAULT '{}' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "variants_carId_name_fuel_gearbox_unique" UNIQUE("car_id","name","fuel","gearbox"),
	CONSTRAINT "variants_price_check" CHECK ("variants"."ex_showroom_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"body" jsonb NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "webhook_events_provider_event_id_pk" PRIMARY KEY("provider","event_id")
);
--> statement-breakpoint
ALTER TABLE "agreements" ADD CONSTRAINT "agreements_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreements" ADD CONSTRAINT "agreements_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audits" ADD CONSTRAINT "audits_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cars" ADD CONSTRAINT "cars_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cars" ADD CONSTRAINT "cars_image_id_files_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_opened_by_id_users_id_fk" FOREIGN KEY ("opened_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_evidence_id_files_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_resolved_by_id_users_id_fk" FOREIGN KEY ("resolved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_brands" ADD CONSTRAINT "dealer_brands_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_brands" ADD CONSTRAINT "dealer_brands_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_documents" ADD CONSTRAINT "dealer_documents_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_documents" ADD CONSTRAINT "dealer_documents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealers" ADD CONSTRAINT "dealers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_events" ADD CONSTRAINT "group_events_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_events" ADD CONSTRAINT "group_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_agreement_id_agreements_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."agreements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_winning_quote_id_quotes_id_fk" FOREIGN KEY ("winning_quote_id") REFERENCES "public"."quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interests" ADD CONSTRAINT "interests_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interests" ADD CONSTRAINT "interests_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger" ADD CONSTRAINT "ledger_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_receipt_id_files_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_revisions" ADD CONSTRAINT "quote_revisions_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variants" ADD CONSTRAINT "variants_car_id_cars_id_fk" FOREIGN KEY ("car_id") REFERENCES "public"."cars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agreements_car_id_city_status_index" ON "agreements" USING btree ("car_id","city","status");--> statement-breakpoint
CREATE INDEX "agreements_dealer_id_index" ON "agreements" USING btree ("dealer_id");--> statement-breakpoint
CREATE INDEX "audits_created_at_index" ON "audits" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "cars_brand_id_active_index" ON "cars" USING btree ("brand_id","active");--> statement-breakpoint
CREATE INDEX "cases_state_created_at_index" ON "cases" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "cases_order_id_index" ON "cases" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "cases_opened_by_id_index" ON "cases" USING btree ("opened_by_id");--> statement-breakpoint
CREATE INDEX "dealer_brands_brand_id_index" ON "dealer_brands" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "dealer_documents_dealer_id_type_index" ON "dealer_documents" USING btree ("dealer_id","type");--> statement-breakpoint
CREATE INDEX "dealer_documents_file_id_index" ON "dealer_documents" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "group_events_group_id_created_at_index" ON "group_events" USING btree ("group_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "groups_one_joinable" ON "groups" USING btree ("car_id","city") WHERE "groups"."state" in ('open', 'payment', 'extended');--> statement-breakpoint
CREATE INDEX "groups_state_phase_ends_at_index" ON "groups" USING btree ("state","phase_ends_at");--> statement-breakpoint
CREATE INDEX "idempotency_created_at_index" ON "idempotency" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "interests_car_id_index" ON "interests" USING btree ("car_id");--> statement-breakpoint
CREATE INDEX "invitations_dealer_id_created_at_index" ON "invitations" USING btree ("dealer_id","created_at");--> statement-breakpoint
CREATE INDEX "jobs_waiting" ON "jobs" USING btree ("run_at") WHERE "jobs"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "jobs_done_at_index" ON "jobs" USING btree ("done_at");--> statement-breakpoint
CREATE UNIQUE INDEX "members_one_token_per_buyer" ON "members" USING btree ("buyer_id") WHERE "members"."holds_token";--> statement-breakpoint
CREATE INDEX "members_buyer_id_state_index" ON "members" USING btree ("buyer_id","state");--> statement-breakpoint
CREATE INDEX "members_group_id_state_created_at_index" ON "members" USING btree ("group_id","state","created_at");--> statement-breakpoint
CREATE INDEX "notifications_user_id_created_at_index" ON "notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_dealer_id_step_index" ON "orders" USING btree ("dealer_id","step");--> statement-breakpoint
CREATE INDEX "orders_buyer_id_index" ON "orders" USING btree ("buyer_id");--> statement-breakpoint
CREATE INDEX "orders_group_id_step_index" ON "orders" USING btree ("group_id","step");--> statement-breakpoint
CREATE INDEX "orders_step_book_by_index" ON "orders" USING btree ("step","book_by");--> statement-breakpoint
CREATE INDEX "orders_receipt_id_index" ON "orders" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "orders_payment_id_index" ON "orders" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "otps_expires_at_index" ON "otps" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_one_unfinished" ON "payments" USING btree ("member_id") WHERE "payments"."state" = 'created';--> statement-breakpoint
CREATE INDEX "payments_member_id_created_at_index" ON "payments" USING btree ("member_id","created_at");--> statement-breakpoint
CREATE INDEX "payments_state_created_at_index" ON "payments" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "payments_buyer_id_index" ON "payments" USING btree ("buyer_id");--> statement-breakpoint
CREATE INDEX "quote_revisions_quote_id_created_at_index" ON "quote_revisions" USING btree ("quote_id","created_at");--> statement-breakpoint
CREATE INDEX "quotes_dealer_id_status_index" ON "quotes" USING btree ("dealer_id","status");--> statement-breakpoint
CREATE INDEX "rates_expires_at_index" ON "rates" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "reviews_car_id_hidden_index" ON "reviews" USING btree ("car_id","hidden");--> statement-breakpoint
CREATE INDEX "sessions_user_id_index" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_at_index" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "users_role_created_at_index" ON "users" USING btree ("role","created_at");