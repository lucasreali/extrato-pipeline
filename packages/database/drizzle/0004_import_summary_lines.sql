CREATE TABLE "import_summary_lines" (
	"import_id" uuid NOT NULL,
	"month" date NOT NULL,
	"category" varchar(64),
	"currency" char(3) NOT NULL,
	"transactions" integer NOT NULL,
	"credits_brl_cents" bigint NOT NULL,
	"debits_brl_cents" bigint NOT NULL,
	"net_original_cents" bigint NOT NULL,
	CONSTRAINT "import_summary_lines_key" UNIQUE NULLS NOT DISTINCT("import_id","month","category","currency")
);
--> statement-breakpoint
ALTER TABLE "import_summary_lines" ADD CONSTRAINT "import_summary_lines_import_id_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Backfill: resumo das importações concluídas antes desta migração.
-- Mesma agregação que o worker faz ao concluir uma importação.
INSERT INTO "import_summary_lines"
  ("import_id", "month", "category", "currency", "transactions", "credits_brl_cents", "debits_brl_cents", "net_original_cents")
SELECT
  t.import_id,
  date_trunc('month', t.occurred_on)::date,
  t.category,
  t.currency,
  count(*),
  coalesce(sum(t.amount_brl_cents) FILTER (WHERE t.amount_brl_cents > 0), 0),
  coalesce(sum(t.amount_brl_cents) FILTER (WHERE t.amount_brl_cents < 0), 0),
  sum(t.amount_cents)
FROM "transactions" t
JOIN "imports" i ON i.id = t.import_id AND i.status = 'completed'
GROUP BY 1, 2, 3, 4;
