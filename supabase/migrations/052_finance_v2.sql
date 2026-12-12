-- ===========================================================================
-- 052 — Financeiro v2: contas a pagar/receber, recorrência, parcelas,
--       previsto × realizado, canais/OTA, deduções vinculadas e DRE
-- Run AFTER 051. Aditiva e idempotente: pode rodar mais de uma vez.
-- ===========================================================================
--
--   fin_series            — regra de repetição (dia/semana/mês/ano, a cada N)
--                           ou parcelamento; as ocorrências são lançamentos
--                           normais em fin_transactions (series_id).
--   fin_transactions      + série/parcela, lançamento-pai (taxa OTA e comissão
--                           ficam "penduradas" na receita), canal, previsto,
--                           encargos pagos pela PF, origem/ref externa (import
--                           idempotente), tags.
--   fin_categories        + dre_group (linha do DRE; filho herda do pai).
--
-- Regras de negócio que o modelo respeita:
--   • Entrada entra no mês do CHECK-OUT (date_ref = check-out).
--   • Despesa entra no mês de REFERÊNCIA (date_ref), pagamento em date_paid.
--   • Multa/juros por atraso NÃO entram no imóvel: ficam em penalty_cents
--     (pagos pela pessoa física do administrador) e fora do DRE do imóvel.
-- ===========================================================================

-- ─── 1. SÉRIES (recorrência e parcelamento) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS public.fin_series (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('recurring', 'installment')),
  freq TEXT NOT NULL DEFAULT 'month' CHECK (freq IN ('day', 'week', 'month', 'year')),
  interval_n INT NOT NULL DEFAULT 1 CHECK (interval_n BETWEEN 1 AND 365),
  start_date DATE NOT NULL,
  end_date DATE,                 -- recorrência: até quando (NULL = sem fim)
  occurrences INT,               -- parcelas ou nº de repetições (NULL = sem fim)
  total_cents BIGINT,            -- parcelamento: valor total
  last_generated_date DATE,      -- até onde já existem lançamentos
  template JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fin_series_company ON public.fin_series(company_id, is_active);
CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.fin_series
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.fin_series ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "fin series same company" ON public.fin_series;
CREATE POLICY "fin series same company" ON public.fin_series FOR ALL TO authenticated
  USING (company_id IN (SELECT company_id FROM public.users WHERE id = auth.uid()))
  WITH CHECK (company_id IN (SELECT company_id FROM public.users WHERE id = auth.uid()));

-- ─── 2. TRANSAÇÕES: novas colunas ───────────────────────────────────────────
ALTER TABLE public.fin_transactions
  ADD COLUMN IF NOT EXISTS series_id UUID REFERENCES public.fin_series(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS series_index INT,
  ADD COLUMN IF NOT EXISTS installment_no INT,
  ADD COLUMN IF NOT EXISTS installment_total INT,
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES public.fin_transactions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS channel TEXT,
  ADD COLUMN IF NOT EXISTS planned_amount_cents BIGINT,
  ADD COLUMN IF NOT EXISTS penalty_cents BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_ref TEXT,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

DO $$ BEGIN
  ALTER TABLE public.fin_transactions ADD CONSTRAINT fin_transactions_channel_chk
    CHECK (channel IS NULL OR channel IN ('airbnb', 'booking', 'direto', 'outro'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.fin_transactions ADD CONSTRAINT fin_transactions_penalty_chk
    CHECK (penalty_cents >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- recorrência agora inclui diária (a regra fina fica em fin_series)
ALTER TABLE public.fin_transactions DROP CONSTRAINT IF EXISTS fin_transactions_recurrence_check;
DO $$ BEGIN
  ALTER TABLE public.fin_transactions ADD CONSTRAINT fin_transactions_recurrence_check
    CHECK (recurrence IN ('none', 'daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'semiannual', 'yearly'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_fin_transactions_series
  ON public.fin_transactions(series_id, date_ref) WHERE series_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fin_transactions_parent
  ON public.fin_transactions(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fin_transactions_property_date
  ON public.fin_transactions(company_id, property_id, date_ref);
CREATE INDEX IF NOT EXISTS idx_fin_transactions_due
  ON public.fin_transactions(company_id, status, date_due);
CREATE UNIQUE INDEX IF NOT EXISTS idx_fin_transactions_external
  ON public.fin_transactions(company_id, source, external_ref) WHERE external_ref IS NOT NULL;

-- ─── 3. CATEGORIAS: linha do DRE ────────────────────────────────────────────
ALTER TABLE public.fin_categories ADD COLUMN IF NOT EXISTS dre_group TEXT;
DO $$ BEGIN
  ALTER TABLE public.fin_categories ADD CONSTRAINT fin_categories_dre_group_chk
    CHECK (dre_group IS NULL OR dre_group IN (
      'receita_bruta', 'deducoes', 'custos_operacionais', 'comissoes',
      'despesas_adm', 'outras_receitas', 'despesas_financeiras',
      'investimentos', 'repasses', 'outras_despesas'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 4. ÁRVORE DE CATEGORIAS DA MILAGRES (idempotente) ──────────────────────
-- Cria/atualiza pais e filhos; marca dre_group. Categorias antigas que não
-- fazem mais parte da árvore e não têm lançamentos ficam inativas.
DO $$
DECLARE
  c RECORD;
  pid UUID;
  -- [type, pai, dre_group, filhos '|' ]
  tree TEXT[][] := ARRAY[
    ARRAY['revenue', 'Hospedagem',               'receita_bruta',        'Airbnb|Booking|Reserva direta|Adicionais e extras'],
    ARRAY['revenue', 'Outras receitas',          'outras_receitas',      'Ressarcimentos|Rendimentos|Diversas'],
    ARRAY['revenue', 'Vendas',                   'outras_receitas',      'Comissão de venda'],
    ARRAY['expense', 'Canais e impostos',        'deducoes',             'Comissão Airbnb|Comissão Booking|ISS e impostos|Taxas de pagamento'],
    ARRAY['expense', 'Operação',                 'custos_operacionais',  'Limpeza|Lavanderia|Supervisão e manutenção|Condomínio|Energia|Internet|Água e gás|Piscina|Produtos e suprimentos|Enxoval e utensílios|Reparos'],
    ARRAY['expense', 'Comissões e bonificações', 'comissoes',            'Comissão de reservas|Bonificações|Gratificações e mimos'],
    ARRAY['expense', 'Administrativo',           'despesas_adm',         'Salários e prestadores|Contabilidade|Software e assinaturas|Celular e telefonia'],
    ARRAY['expense', 'Marketing',                'despesas_adm',         'Anúncios'],
    ARRAY['expense', 'Financeiras',              'despesas_financeiras', 'Tarifas bancárias|Juros e multas'],
    ARRAY['expense', 'Investimentos e melhorias','investimentos',        'Obras e melhorias|Móveis e equipamentos'],
    ARRAY['expense', 'Proprietários',            'repasses',             'Repasse a proprietários|Distribuição aos sócios'],
    ARRAY['expense', 'Outras despesas',          'outras_despesas',      '']
  ];
  t TEXT[];
  child TEXT;
  i INT;
  j INT;
BEGIN
  FOR c IN SELECT id FROM public.companies LOOP
    i := 0;
    FOREACH t SLICE 1 IN ARRAY tree LOOP
      i := i + 1;
      INSERT INTO public.fin_categories (company_id, type, name, parent_id, sort_order, dre_group)
      SELECT c.id, t[1], t[2], NULL, i * 10, t[3]
      WHERE NOT EXISTS (SELECT 1 FROM public.fin_categories f
        WHERE f.company_id = c.id AND f.type = t[1] AND f.name = t[2] AND f.parent_id IS NULL);
      UPDATE public.fin_categories SET dre_group = t[3], sort_order = i * 10, is_active = true
        WHERE company_id = c.id AND type = t[1] AND name = t[2] AND parent_id IS NULL;
      SELECT id INTO pid FROM public.fin_categories f
        WHERE f.company_id = c.id AND f.type = t[1] AND f.name = t[2] AND f.parent_id IS NULL;
      IF t[4] <> '' THEN
        j := 0;
        FOREACH child IN ARRAY string_to_array(t[4], '|') LOOP
          j := j + 1;
          INSERT INTO public.fin_categories (company_id, type, name, parent_id, sort_order)
          SELECT c.id, t[1], child, pid, j
          WHERE NOT EXISTS (SELECT 1 FROM public.fin_categories f
            WHERE f.company_id = c.id AND f.type = t[1] AND f.name = child AND f.parent_id = pid);
          UPDATE public.fin_categories SET sort_order = j, is_active = true
            WHERE company_id = c.id AND type = t[1] AND name = child AND parent_id = pid;
        END LOOP;
      END IF;
    END LOOP;

    -- Comissão de canal antiga (Marketing) passa a contar como dedução
    UPDATE public.fin_categories SET dre_group = 'deducoes'
      WHERE company_id = c.id AND name = 'Comissões de canais (OTA)';
    UPDATE public.fin_categories SET dre_group = 'deducoes'
      WHERE company_id = c.id AND name = 'Impostos e taxas' AND parent_id IS NULL;

    -- Filhos antigos fora da árvore e sem uso → inativos (não apaga nada)
    UPDATE public.fin_categories f SET is_active = false
      WHERE f.company_id = c.id
        AND f.parent_id IS NOT NULL
        AND f.name IN ('Diárias', 'Taxa de limpeza', 'Taxas extras', 'Limpeza e lavanderia',
                       'Manutenção', 'Suprimentos', 'Água, luz e internet', 'Comissões de canais (OTA)')
        AND NOT EXISTS (SELECT 1 FROM public.fin_transactions x WHERE x.category_id = f.id);
  END LOOP;
END $$;

-- ===========================================================================
-- FIM 052.
-- ===========================================================================
