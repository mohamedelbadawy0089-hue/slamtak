-- ============================================================================
-- 0011 — جدول العروض (promotions): الكيان الذي تقرأه شاشة العروض غير موجود
--
-- المشكلة: `mpPromotions` تقرأ `promotions` بأعمدة النظام القديم (name_ar،
-- warehouse_id، promotion_type…) وتكتبها. ومخطط 20261108 لا ينشئ الجدول إطلاقًا،
-- فيردّ PostgREST بـPGRST205 («Could not find the table») قبل أن يصل إلى أي عمود،
-- والشاشة معطّلة بالكامل لا ناقصة عمود. والجدول مذكور في
-- docs/architecture/08-database-architecture.md (3.3 التسعير) وفي ERD، أي أنه
-- جزء من المخطط المستهدف سقط من الهجرات.
--
-- القرار: يدخل الجدول الهجرات بنفس أعراف 0007 و0009 — مفتاح مركّب مع tenant_id،
-- وtenant_id من سياق الطلب، وRLS مفعّلة ومفروضة، وسياسة عزل واحدة، ومشغّل يمنع
-- نقل الصف بين حسابين. ولا `warehouse_id`: العرض سعر بيع على مستوى الحساب كما
-- price_lists في هذا المخطط (ADR-029/030)، ولا `name_ar`: `name` هو الاسم
-- المعروض أصلًا (كما في suppliers، ADR-032).
--
-- `applies_to` يستخدم `medicines` لا `products`: الصنف في هذا المخطط هو
-- `medicines`، و`products` غير موجود.
-- ============================================================================

CREATE TABLE public.promotions (
  -- الشاشة لا ترسل tenant_id؛ القيمة من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id        uuid NOT NULL DEFAULT app.current_tenant_id(),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  name             text NOT NULL CHECK (nullif(btrim(name), '') IS NOT NULL),
  kind             text NOT NULL DEFAULT 'percent'
                   CHECK (kind IN ('percent','amount','buy_x_get_y','bundle')),
  value            numeric(14,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  min_order_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  max_discount     numeric(14,2) CHECK (max_discount IS NULL OR max_discount >= 0),
  budget           numeric(14,2) CHECK (budget IS NULL OR budget >= 0),
  usage_limit      integer CHECK (usage_limit IS NULL OR usage_limit >= 0),
  used_count       integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  applies_to       text NOT NULL DEFAULT 'all'
                   CHECK (applies_to IN ('all','medicines','categories')),
  starts_at        timestamptz NOT NULL DEFAULT now(),
  ends_at          timestamptz,
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','pending_approval','approved','rejected',
                                     'active','paused','expired')),
  approved_by      uuid REFERENCES users (id),
  approved_at      timestamptz,
  created_by       uuid REFERENCES users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  -- نافذة زمنية صحيحة: النهاية بعد البداية، أو بلا نهاية
  CONSTRAINT promotion_window_valid CHECK (ends_at IS NULL OR ends_at > starts_at),
  -- الاعتماد لا يسبق الطلب، والاسم لا يتكرر داخل الحساب
  CONSTRAINT promotion_approval_after_creation CHECK (approved_at IS NULL OR approved_at >= created_at),
  UNIQUE (tenant_id, name)
);

CREATE INDEX idx_promotions_scope
  ON public.promotions (tenant_id, status, starts_at DESC);

-- ---------------------------------------- العزل والامتيازات ومنع نقل الحساب
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['promotions'] LOOP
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

COMMENT ON TABLE public.promotions IS
  'عرض/حملة على مستوى الحساب: النوع والقيمة وحدود الاستخدام والنافذة الزمنية وحالة الاعتماد.';
COMMENT ON COLUMN public.promotions.applies_to IS
  'نطاق التطبيق: كل الأصناف (all) أو أصناف (medicines) أو فئات (categories).';
COMMENT ON COLUMN public.promotions.used_count IS
  'عدد مرات الاستخدام الفعلي؛ يُقارن بـusage_limit عند التطبيق.';
