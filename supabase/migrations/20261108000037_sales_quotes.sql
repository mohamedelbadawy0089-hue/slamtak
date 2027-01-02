-- ============================================================================
-- 0037 — عروض الأسعار ككيان حقيقي
--
-- المشكلة: شاشة /sales/quotes في public/app.js تعرض «قيد الإعداد»، ولا جدول
-- لعروض الأسعار في مخطط 20261108 (لا sales_quotes ولا sales_quote_items).
--
-- القرار (على نمط sales_invoices في 0001 وcustomer_payments في 0036): مفتاح
-- مركّب مع tenant_id، ومفاتيح خارجية مركّبة على العميل والمخزن والصنف والوحدة
-- (فلا يُربط عرض بحساب آخر)، وRLS مفعّلة ومفروضة، وسياسة عزل واحدة، ومشغّل
-- يمنع نقل الصف بين حسابين. الإجمالي يساوي المجموع الفرعي ناقص الخصم زائد
-- الضريبة، كما في sales_invoices.
-- ============================================================================

CREATE TABLE public.sales_quotes (
  -- الشاشة لا ترسل tenant_id؛ القيمة تأتي من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  doc_number     text NOT NULL,
  customer_id    uuid NOT NULL,
  warehouse_id   uuid NOT NULL,
  status         text NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft','sent','approved','rejected','expired','cancelled')),
  subtotal       numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  vat_total      numeric(14,2) NOT NULL DEFAULT 0 CHECK (vat_total >= 0),
  total          numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  valid_until    date,
  notes          text,
  created_by     uuid REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, doc_number),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK (total = subtotal - discount_total + vat_total)
);

CREATE INDEX idx_sales_quotes_customer
  ON public.sales_quotes (tenant_id, customer_id, created_at DESC);

CREATE INDEX idx_sales_quotes_status
  ON public.sales_quotes (tenant_id, status, created_at DESC);

CREATE TABLE public.sales_quote_items (
  tenant_id   uuid NOT NULL DEFAULT app.current_tenant_id(),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  quote_id    uuid NOT NULL,
  medicine_id uuid NOT NULL,
  unit_id     uuid NOT NULL,
  qty         numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price  numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  discount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  vat_amount  numeric(14,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  line_total  numeric(14,2) NOT NULL CHECK (line_total >= 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES sales_quotes (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, medicine_id) REFERENCES medicines (tenant_id, id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES units (tenant_id, id),
  -- كما في sales_invoice_items: التقريب إلى عشرتين يمنع رفض سعر صحيح
  CHECK (line_total = round(qty * unit_price - discount + vat_amount, 2))
);

CREATE INDEX idx_sales_quote_items_quote
  ON public.sales_quote_items (tenant_id, quote_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_quotes','sales_quote_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL TO slamtak_app
         USING (tenant_id = app.current_tenant_id())
         WITH CHECK (tenant_id = app.current_tenant_id())', t);
    -- كما في 0001 و0007 و0009 و0036: لا ينتقل صف بين حسابين بتحديث
    EXECUTE format(
      'CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.%I
         FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO slamtak_app', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
         ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

COMMENT ON TABLE public.sales_quotes IS
  'عرض سعر لعميل: رأس المستند. الإجمالي = المجموع الفرعي - الخصم + الضريبة.';
COMMENT ON TABLE public.sales_quote_items IS
  'بنود عرض السعر: صنف ووحدة وكمية وسعر، والإجمالي محسوب ومقارَن بالتقريب.';
