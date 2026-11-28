CREATE TABLE "ptax_rates" (
	"currency" char(3) NOT NULL,
	"reference_date" date NOT NULL,
	"quoted_on" date NOT NULL,
	"buy_rate" numeric(18, 8) NOT NULL,
	"sell_rate" numeric(18, 8) NOT NULL,
	CONSTRAINT "ptax_rates_currency_reference_date_pk" PRIMARY KEY("currency","reference_date")
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "amount_brl_cents" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "ptax_rate" numeric(18, 8);--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "ptax_quoted_on" date;