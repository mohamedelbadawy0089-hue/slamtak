-- ============================================================================
-- 0009 — مدفوعات المورّدين ومرتجعات أوامر الشراء ككيانين حقيقيين
--
-- المشكلة: شاشتا المدفوعات والمرتجعات تقرآن `payments` و`purchase_order_returns`
-- و`returned_items`، ولا وجود لجدول واحد منها في مخطط 20261108. PostgREST يردّ
-- PGRST205 («Could not find the table») قبل أن يصل إلى أي عمود، فالشاشتان
-- معطّلتان بالكامل لا ناقصتا عمود.
--
-- القرار (ADR-031): الكيانات الثلاثة تدخل الهجرات كما في 0007 — مفتاح مركّب مع
-- tenant_id، ومفاتيح خارجية مركّبة على المورد والصنف والتشغيلة وأمر الشراء
-- (فلا يُربط صف بحساب آخر)، وRLS مفعّلة ومفروضة، وسياسة عزل واحدة لكل جدول،
-- ومشغّل يمنع نقل الصف بين حسابين.
--
-- رقم المستند: الشاشة تُنشئ المرتجعة بلا رقم، فمشغّل BEFORE INSERT يأخذه من
-- app.next_document_number بنوع purchase_return — الرقم من القاعدة لا من الواجهة.
-- ============================================================================

-- --------------------------------------------------------------- 1) المدفوعات
CREATE TABLE public.payments (
  -- الشاشة لا ترسل tenant_id؛ القيمة تأتي من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  supplier_id    uuid NOT NULL,
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  method         text NOT NULL DEFAULT 'cash'
                 CHECK (method IN ('cash','bank_transfer','cheque','card','other')),
  account_number text,
  cheque_number  text,
  reference      text,
  -- مرجع اختياري إلى المستند المدفوع (أمر شراء اليوم، فاتورة غدًا)
  reference_type text,
  reference_id   uuid,
  notes          text,
  paid_at        timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id)
);

CREATE INDEX idx_payments_supplier
  ON public.payments (tenant_id, supplier_id, created_at DESC);

CREATE INDEX idx_payments_reference
  ON public.payments (tenant_id, reference_type, reference_id)
  WHERE reference_id IS NOT NULL;

-- ------------------------------------------------- مرتجعات أوامر الشراء
CREATE TABLE public.purchase_order_returns (
  tenant_id         uuid NOT NULL DEFAULT app.current_tenant_id(),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  doc_number        text NOT NULL,
  supplier_id       uuid NOT NULL,
  -- أمر الشراء الذي تُرجع منه البضاعة؛ فارغ = مرتجعة بلا أمر (شراء مباشر)
  purchase_order_id uuid,
  reason            text NOT NULL
                    CHECK (reason IN ('defective','expired','wrong_item','quantity_issue',
                                      'quality_issue','over_delivery','damage_during_transit','other')),
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','pending_approval','approved','rejected',
                                      'completed','cancelled')),
  total_amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  notes             text,
  created_by        uuid REFERENCES users (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, doc_number),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES purchase_orders (tenant_id, id)
);

CREATE INDEX idx_purchase_order_returns_status
  ON public.purchase_order_returns (tenant_id, status, created_at DESC);

CREATE INDEX idx_purchase_order_returns_supplier
  ON public.purchase_order_returns (tenant_id, supplier_id, created_at DESC);

CREATE TABLE public.returned_items (
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  return_id      uuid NOT NULL,
  medicine_id    uuid,
  -- التشغيلة والانتهاء هما ما يُشترط لرد البضاعة إلى المورّد؛ يُترك للمرحلة
  -- التي تُدخل البنود، فلا يُشترط هنا ما لا تُدخله الشاشة اليوم.
  batch_id       uuid,
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_cost      numeric(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  -- قيمة فحص الجودة كما تقرأها الشاشة (returned_items(return_qa_value))
  return_qa_value numeric(14,2) CHECK (return_qa_value IS NULL OR return_qa_value >= 0),
  notes          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, return_id)
    REFERENCES public.purchase_order_returns (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, medicine_id) REFERENCES medicines (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES batches (tenant_id, id)
);

CREATE INDEX idx_returned_items_return
  ON public.returned_items (tenant_id, return_id);

-- ----------------------------------- 2) رقم المرتجعة من القاعدة لا الواجهة
CREATE OR REPLACE FUNCTION app.set_purchase_return_number() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, app, pg_temp AS $$
BEGIN
  IF nullif(btrim(coalesce(NEW.doc_number, '')), '') IS NULL THEN
    NEW.doc_number := app.next_document_number(
      NEW.tenant_id,
      'purchase_return',
      extract(year FROM coalesce(NEW.created_at, now()))::int);
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.set_purchase_return_number() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_purchase_return_number() TO slamtak_app;

CREATE TRIGGER trg_purchase_return_doc_number
  BEFORE INSERT ON public.purchase_order_returns
  FOR EACH ROW EXECUTE FUNCTION app.set_purchase_return_number();

-- --------------------------------- 3) العزل والامتيازات على الجداول الثلاثة
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payments','purchase_order_returns','returned_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON public.%I
        FOR ALL TO slamtak_app
        USING (tenant_id = app.current_tenant_id())
        WITH CHECK (tenant_id = app.current_tenant_id())
    $f$, t);
    -- كما في 0001 و0007: لا ينتقل صف بين حسابين بتحديث
    EXECUTE format(
      'CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.%I
       FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO slamtak_app', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

COMMENT ON TABLE public.payments IS
  'دفعة لمورّد. المرجع (reference_type/reference_id) اختياري، والمبلغ موجب دائمًا.';
COMMENT ON TABLE public.purchase_order_returns IS
  'مرتجعة مشتريات لمورّد؛ رقمها من القاعدة عبر app.set_purchase_return_number.';
COMMENT ON TABLE public.returned_items IS
  'بنود المرتجعة. الحذف يتسلسل من المرتجعة، والصنف والتشغيلة من نفس الحساب.';
COMMENT ON COLUMN public.purchase_order_returns.doc_number IS
  'رقم المرتجعة (purchase_return-YYYY-NNNNNN) — يُولَّد عند الإدراج إن لم يُمرَّر.';
