CREATE TABLE "aldia_events" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"school_id" uuid NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "aldia_links" (
	"school_id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"starts_on" date NOT NULL,
	"enabled_at" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"last_sync_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aldia_links_business_id_unique" UNIQUE("business_id")
);
--> statement-breakpoint
CREATE TABLE "aldia_payments" (
	"aldia_payment_id" uuid PRIMARY KEY NOT NULL,
	"school_id" uuid NOT NULL,
	"guardian_id" uuid,
	"amount" integer NOT NULL,
	"channel" text NOT NULL,
	"received_on" date NOT NULL,
	"receipt_number" integer NOT NULL,
	"status" text NOT NULL,
	"recorded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "aldia_states" (
	"enrollment_id" uuid PRIMARY KEY NOT NULL,
	"school_id" uuid NOT NULL,
	"athlete_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"status" text NOT NULL,
	"price" integer NOT NULL,
	"paid_through" date,
	"event_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "aldia_events" ADD CONSTRAINT "aldia_events_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_links" ADD CONSTRAINT "aldia_links_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_payments" ADD CONSTRAINT "aldia_payments_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_payments" ADD CONSTRAINT "aldia_payments_guardian_id_guardians_id_fk" FOREIGN KEY ("guardian_id") REFERENCES "public"."guardians"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_payments" ADD CONSTRAINT "aldia_payments_recorded_by_user_id_users_id_fk" FOREIGN KEY ("recorded_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_states" ADD CONSTRAINT "aldia_states_enrollment_id_enrollments_id_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."enrollments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_states" ADD CONSTRAINT "aldia_states_school_id_schools_id_fk" FOREIGN KEY ("school_id") REFERENCES "public"."schools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aldia_states" ADD CONSTRAINT "aldia_states_athlete_id_athletes_id_fk" FOREIGN KEY ("athlete_id") REFERENCES "public"."athletes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "aldia_payments_school_day_idx" ON "aldia_payments" USING btree ("school_id","received_on");--> statement-breakpoint
CREATE UNIQUE INDEX "aldia_states_subscription_uq" ON "aldia_states" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "aldia_states_athlete_idx" ON "aldia_states" USING btree ("athlete_id");