-- ============================================================================
-- 0022 — جدول موافقات الخصومات (discount_approvals)
--
-- المشكلة: شاشة /pricing/approvals تقرأ `discount_approvals` بترتيب created_at
-- وتعرض discount_amount وstatus، والجدول غير موجود في أي هجرة من هجرات مخطط
-- 20261108، فيردّ PostgREST بـPGRST205 («Could not find the table») قبل أن
-- يصل إلى أي عمود، والشاشة معطلة بالكامل لا ناقصة عمود.
--
-- القرار: يدخل الجدول الهجرات بنفس أعراف 0011 (promotions) — مفتاح مركّب مع
-- tenant_id، وtenant_id من سياق الطلب، وRLS مفعّلة ومفروضة، وسياسة عزل
-- واحدة، ومشغّل يمنع نقل الصف بين حسابين، ولا warehouse_id لأن الموافقة
-- قرار تسعيري على مستوى الحساب (ADR-029/030).
--
-- الطلب يخص فاتورة بيع اختيارية: discount_approvals.invoice_id يشير إلى
-- sales_invoices، وcustomer_id إلى customers، وكلاهما اختياري لأن الطلب قد
-- يُسجَّل قبل إنشاء الفاتورة (خصم استثنائي مطلوب مسبقًا).
-- ============================================================================

CREATE TABLE public.discount_approvals (
  -- الشاشة لا ترسل tenant_id؛ القيمة من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id        uuid NOT NULL DEFAULT app.current_tenant_id(),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id       uuid,
  customer_id      uuid,
  -- المبلغ المطلوب اعتماده بالجنيه، والنسبة المطلوبة إن كانت معروفة
  discount_amount  numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  discount_percent numeric(5,2)
                   CHECK (discount_percent IS NULL OR (discount_percent >= 0 AND discount_percent <= 100)),
  reason           text NOT NULL CHECK (nullif(btrim(reason), '') IS NOT NULL),
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','rejected','expired')),
  requested_by     uuid REFERENCES users (id),
  requested_at     timestamptz NOT NULL DEFAULT now(),
  decided_by       uuid REFERENCES users (id),
  decided_at       timestamptz,
  decision_note    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES sales_invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  -- القرار لا يسبق الطلب
  CONSTRAINT discount_approval_decision_after_request
    CHECK (decided_at IS NULL OR decided_at >= requested_at),
  -- الحالة والبيانات لا تتناقض: المعلّق بلا قرار، والمقبول/المرفوض بقرار كامل
  CONSTRAINT discount_approval_decision_consistent CHECK (
    (status = 'pending'  AND decided_by IS NULL AND decided_at IS NULL)
    OR (status = 'expired' AND decided_at IS NULL)
    OR (status IN ('approved','rejected') AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  )
);

-- طلب معلّق واحد لكل فاتورة: يمنع تكرار الطلب على الفاتورة نفسها من مسارين.
CREATE UNIQUE INDEX uq_discount_approvals_pending_invoice
  ON public.discount_approvals (tenant_id, invoice_id)
  WHERE status = 'pending' AND invoice_id IS NOT NULL;

CREATE INDEX idx_discount_approvals_scope
  ON public.discount_approvals (tenant_id, status, created_at DESC);

-- ---------------------------------------- العزل والامتيازات ومنع نقل الحساب
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['discount_approvals'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON public.%I
        FOR ALL TO slamtak_app
        USING (tenant_id = app.current_tenant_id())
        WITH CHECK (tenant_id = app.current_tenant_id())
    $f$, t);
    EXECUTE format(
      'CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.%I
       FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO slamtak_app', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

COMMENT ON TABLE public.discount_approvals IS
  'طلب اعتماد خصم استثنائي: المبلغ والنسبة والسبب، ومن طلبه ومن قرّر ومتى.';
COMMENT ON COLUMN public.discount_approvals.status IS
  'pending = بانتظار القرار، approved/rejected = قرار موثّق بفاعله ووقته، expired = انتهت صلاحية الطلب.';
COMMENT ON COLUMN public.discount_approvals.discount_amount IS
  'قيمة الخصم المطلوب اعتماده بالجنيه (لا رصيد تراكمي).';
