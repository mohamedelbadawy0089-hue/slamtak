-- ============================================================================
-- 0028 — جداول محرك الأتمتة الخمسة على مخطط 20261108
--
-- المشكلة: شاشات /automation الخمس تقرأ automation_rules وautomation_executions
-- وautomation_alerts وauto_purchase_drafts وreorder_settings، ولا جدول واحد منها
-- في أي هجرة من هجرات مخطط 20261108. PostgREST يردّ PGRST205 قبل أي عمود،
-- والشاشات تتجاهل res.error وتعرض «لا توجد بيانات» بلا سبب ظاهر.
--
-- القرار: الجداول الخمسة ككيانات حقيقية بأعراف 0011/0022:
--   * tenant_id + مفتاح مركّب (tenant_id, id)، وtenant_id من سياق الطلب
--     (DEFAULT app.current_tenant_id)، وسياسة RLS ترفض أي قيمة أخرى.
--   * لا warehouse_id: الأتمتة وإعادة الطلب والتنبيهات على مستوى الحساب
--     (ADR-029/030)، وmedicines/suppliers نفسها على مستوى الحساب.
--   * مفاتيح خارجية مركّبة على automation_rules وmedicines وsuppliers، فلا
--     يُربط صف بحساب آخر حتى بالمفتاح.
--   * FORCE RLS + سياسة tenant_isolation واحدة لكل جدول + trg_tenant_immutable
--     يمنع نقل الصف بين حسابين + منح slamtak_app/slamtak_owner فقط.
--   * automation_executions سجل append-only: يمنح التطبيق SELECT وINSERT فقط
--     (لا UPDATE ولا DELETE).
--   * auto_purchase_drafts.draft_number يُولَّد في القاعدة عند الإدراج إن لم
--     يُمرَّر، عبر app.next_document_number بنوع auto_purchase_draft.
--   * reorder_settings عتبات إعادة الطلب التلقائي للصنف (منفصلة عن
--     medicines.reorder_point الذي يقرأه تنبيه نقص المخزون): صف واحد لكل صنف
--     لكل حساب.
-- ============================================================================

-- ------------------------------------------------------ 1) قواعد الأتمتة
CREATE TABLE public.automation_rules (
  tenant_id     uuid NOT NULL DEFAULT app.current_tenant_id(),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  rule_name     text NOT NULL CHECK (nullif(btrim(rule_name), '') IS NOT NULL),
  rule_name_ar  text,
  description   text,
  rule_type     text NOT NULL DEFAULT 'custom'
                CHECK (nullif(btrim(rule_type), '') IS NOT NULL),
  trigger_type  text NOT NULL DEFAULT 'manual'
                CHECK (nullif(btrim(trigger_type), '') IS NOT NULL),
  is_enabled    boolean NOT NULL DEFAULT true,
  created_by    uuid REFERENCES users (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, rule_name),
  CONSTRAINT automation_rules_rule_name_length CHECK (char_length(rule_name) <= 200),
  CONSTRAINT automation_rules_description_length
    CHECK (description IS NULL OR char_length(description) <= 2000)
);

CREATE INDEX idx_automation_rules_scope
  ON public.automation_rules (tenant_id, created_at DESC);

-- ------------------------------------------------- 2) سجل تنفيذ القواعد
CREATE TABLE public.automation_executions (
  tenant_id         uuid NOT NULL DEFAULT app.current_tenant_id(),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  rule_id           uuid,
  trigger_source    text,
  execution_status  text NOT NULL DEFAULT 'running'
                    CHECK (execution_status IN ('running','success','failed','skipped')),
  started_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  duration_ms       integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  result_summary    text,
  error_message     text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id)
    REFERENCES public.automation_rules (tenant_id, id)
    ON DELETE SET NULL (rule_id)
);

CREATE INDEX idx_automation_executions_scope
  ON public.automation_executions (tenant_id, started_at DESC);

-- ------------------------------------------------------ 3) التنبيهات
CREATE TABLE public.automation_alerts (
  tenant_id    uuid NOT NULL DEFAULT app.current_tenant_id(),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  rule_id      uuid,
  alert_type   text,
  severity     text NOT NULL DEFAULT 'info'
               CHECK (severity IN ('info','low','medium','high','critical')),
  title        text NOT NULL CHECK (nullif(btrim(title), '') IS NOT NULL),
  title_ar     text,
  message      text,
  message_ar   text,
  status       text NOT NULL DEFAULT 'unread'
               CHECK (status IN ('unread','read','dismissed')),
  sent_at      timestamptz,
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id)
    REFERENCES public.automation_rules (tenant_id, id)
    ON DELETE SET NULL (rule_id)
);

CREATE INDEX idx_automation_alerts_scope
  ON public.automation_alerts (tenant_id, created_at DESC);

-- ----------------------------------------- 4) إعدادات إعادة الطلب التلقائي
CREATE TABLE public.reorder_settings (
  tenant_id             uuid NOT NULL DEFAULT app.current_tenant_id(),
  id                    uuid NOT NULL DEFAULT gen_random_uuid(),
  medicine_id           uuid NOT NULL,
  min_stock             numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  reorder_point         numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_quantity      numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_quantity >= 0),
  auto_reorder_enabled  boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, medicine_id),
  FOREIGN KEY (tenant_id, medicine_id)
    REFERENCES public.medicines (tenant_id, id) ON DELETE CASCADE
);

-- --------------------------------------------- 5) مسودات طلب الشراء التلقائي
CREATE TABLE public.auto_purchase_drafts (
  tenant_id            uuid NOT NULL DEFAULT app.current_tenant_id(),
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  draft_number         text NOT NULL,
  medicine_id          uuid NOT NULL,
  supplier_id          uuid,
  suggested_quantity   numeric(14,3) NOT NULL CHECK (suggested_quantity > 0),
  reason               text,
  status               text NOT NULL DEFAULT 'pending_approval'
                       CHECK (status IN ('pending_approval','approved','rejected','converted')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, draft_number),
  FOREIGN KEY (tenant_id, medicine_id)
    REFERENCES public.medicines (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, supplier_id)
    REFERENCES public.suppliers (tenant_id, id) ON DELETE SET NULL (supplier_id)
);

CREATE INDEX idx_auto_purchase_drafts_scope
  ON public.auto_purchase_drafts (tenant_id, status, created_at DESC);

-- ------------------------------------------ 6) رقم المسودة يُولَّد في القاعدة
CREATE OR REPLACE FUNCTION app.set_auto_purchase_draft_fields() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT'
     AND nullif(btrim(coalesce(NEW.draft_number, '')), '') IS NULL THEN
    NEW.draft_number := app.next_document_number(
      NEW.tenant_id, 'auto_purchase_draft',
      extract(year FROM coalesce(NEW.created_at, now()))::int);
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.set_auto_purchase_draft_fields() FROM PUBLIC;

CREATE TRIGGER trg_auto_purchase_draft_fields
  BEFORE INSERT OR UPDATE ON public.auto_purchase_drafts
  FOR EACH ROW EXECUTE FUNCTION app.set_auto_purchase_draft_fields();

-- ---------------------------------------- 7) العزل والامتيازات ومنع نقل الحساب
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'automation_rules', 'automation_executions', 'automation_alerts',
    'reorder_settings', 'auto_purchase_drafts'
  ] LOOP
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
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

-- سجل التنفيذ append-only: إدراج وقراءة فقط للتطبيق
GRANT SELECT, INSERT ON public.automation_executions TO slamtak_app;

-- بقية الجداول: قراءة وإضافة وتعديل وحذف كما تقتضيها شاشات الأتمتة
GRANT SELECT, INSERT, UPDATE, DELETE ON public.automation_rules TO slamtak_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.automation_alerts TO slamtak_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reorder_settings TO slamtak_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auto_purchase_drafts TO slamtak_app;

COMMENT ON TABLE public.automation_rules IS
  'قواعد الأتمتة على مستوى الحساب: الاسم والنوع والمشغّل وحالة التفعيل.';
COMMENT ON TABLE public.automation_executions IS
  'سجل تنفيذ قواعد الأتمتة (append-only من التطبيق): الحالة والنتيجة والخطأ والمدة.';
COMMENT ON TABLE public.automation_alerts IS
  'تنبيهات الأتمتة المجدولة على مستوى الحساب: الشدة والعنوان والنص والحالة.';
COMMENT ON TABLE public.reorder_settings IS
  'عتبات إعادة الطلب التلقائي لكل صنف ولكل حساب: حد أدنى ونقطة إعادة وكمية.';
COMMENT ON TABLE public.auto_purchase_drafts IS
  'مسودات أوامر الشراء المقترحة تلقائيًا عند بلوغ حد إعادة الطلب.';
COMMENT ON COLUMN public.auto_purchase_drafts.draft_number IS
  'رقم المسودة (auto_purchase_draft-YYYY-NNNNNN) — يُولَّد عند الإدراج إن لم يُمرَّر.';
