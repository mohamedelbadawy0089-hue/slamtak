-- ============================================================================
-- 0036 — مدفوعات العملاء (التحصيل) ككيان حقيقي
--
-- المشكلة: شاشة /sales/payments لا جدول لها في مخطط 20261108؛ جدول payments
-- في 0009 لمورّدي المشتريات فقط (supplier_id)، فلا مكان لدفعة من عميل.
--
-- القرار (على نمط 0009): مفتاح مركّب مع tenant_id، ومفاتيح خارجية مركّبة على
-- العميل والفاتورة (فلا تُربط دفعة بحساب آخر)، وRLS مفعّلة ومفروضة، وسياسة عزل
-- واحدة، ومشغّل يمنع نقل الصف بين حسابين.
--
-- الفاتورة اختيارية: دفعة على الحساب بلا فاتورة مسموحة.
-- ============================================================================

CREATE TABLE public.customer_payments (
  -- الشاشة لا ترسل tenant_id؛ القيمة تأتي من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL,
  invoice_id     uuid,
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  method         text NOT NULL DEFAULT 'cash'
                 CHECK (method IN ('cash','bank_transfer','cheque','card','other')),
  account_number text,
  cheque_number  text,
  reference      text,
  notes          text,
  paid_at        timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES sales_invoices (tenant_id, id)
);

CREATE INDEX idx_customer_payments_customer
  ON public.customer_payments (tenant_id, customer_id, paid_at DESC);

CREATE INDEX idx_customer_payments_invoice
  ON public.customer_payments (tenant_id, invoice_id)
  WHERE invoice_id IS NOT NULL;

DO $$
BEGIN
  ALTER TABLE public.customer_payments ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.customer_payments FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON public.customer_payments
    FOR ALL TO slamtak_app
    USING (tenant_id = app.current_tenant_id())
    WITH CHECK (tenant_id = app.current_tenant_id());
  -- كما في 0001 و0007 و0009: لا ينتقل صف بين حسابين بتحديث
  CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.customer_payments
    FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change();
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_payments TO slamtak_app;
  GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
    ON public.customer_payments TO slamtak_owner;
END $$;

COMMENT ON TABLE public.customer_payments IS
  'دفعة من عميل (تحصيل). الفاتورة اختيارية، والمبلغ موجب دائمًا.';
