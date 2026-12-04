-- ============================================================================
-- 0013 — تذاكر خدمة العملاء ككيان حقيقي على مستوى الحساب
--
-- المشكلة: `mpTickets` تقرأ وتكتب `customer_service_tickets`، والجدول غير موجود
-- في مخطط 20261108 إطلاقًا (PostgREST يردّ PGRST205 قبل أي عمود)، فالشاشة
-- معطّلة بالكامل. والجدول القديم في 202610290329 على مستوى المخزن، وله عمود
-- `warehouse_id` لا مكان له في هذا المخطط.
--
-- قرارات هذه الهجرة:
--   * التذاكر على مستوى الحساب: العميل والموظف والحساب، لا المخزن (كما
--     price_lists وpromotions وpayroll في ADR-029/030). لا `warehouse_id`.
--   * رقم التذكرة من القاعدة عبر app.next_document_number بنوع service_ticket،
--     لا من الواجهة: كان العميل يولّد «T-<طابع زمني>» فيتصادم ويتخطى التسلسل.
--   * الحالة والأولوية مقيدتان بـCHECK، والحل إلزامي للحالة resolved؛ الوقت
--     resolved_at يُختم في القاعدة ويُفرَّغ عند إعادة الفتح.
--   * العميل مرتبط بمفتاح مركّب (tenant_id, customer_id) فلا تُربط تذكرة
--     بعميل حساب آخر.
--   * الصلاحيات: الكتالوج في 0001 لا يحتوي customer_service.* إطلاقًا، والشاشة
--     تطلبها بأسمائها. تُضاف هنا ثلاثة مفاتيح (view/create/update) وتُمنح لدوري
--     المالك والمدير القائمين، ودور المالك الجديد يأخذها تلقائيًا من
--     app.seed_tenant_roles لأنه يأخذ كل صلاحيات غير المنصة.
--   * `customers.name_ar` غير موجود ولن يُضاف: `name` هو الاسم المعروض أصلًا
--     في هذا المخطط (كما suppliers، ADR-032)، والشاشة تقرأ name فقط.
-- ============================================================================

-- ------------------------------------------------- 1) كتالوج صلاحيات الوحدة
INSERT INTO permissions (code, module, description, is_dangerous) VALUES
  ('customer_service.view',   'customer_service', 'عرض تذاكر خدمة العملاء',        false),
  ('customer_service.create', 'customer_service', 'فتح تذكرة خدمة عملاء',          false),
  ('customer_service.update', 'customer_service', 'معالجة تذكرة وتغيير حالتها',     false)
ON CONFLICT (code) DO UPDATE
  SET module       = EXCLUDED.module,
      description  = EXCLUDED.description,
      is_dangerous = EXCLUDED.is_dangerous;

-- منحها للأدوار القائمة: المالك كل شيء، والمدير التشغيل الكامل.
-- الحساب الجديد يأخذها من app.seed_tenant_roles؛ هذا استدراك للحسابات القائمة.
INSERT INTO role_permissions (tenant_id, role_id, permission)
SELECT r.tenant_id, r.id, p.code
FROM roles r
JOIN permissions p ON p.code LIKE 'customer_service.%'
WHERE r.code IN ('owner', 'manager')
ON CONFLICT DO NOTHING;

-- --------------------------------------------------------- 2) جدول التذاكر
CREATE TABLE public.customer_service_tickets (
  -- الشاشة لا ترسل tenant_id؛ القيمة من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id     uuid NOT NULL DEFAULT app.current_tenant_id(),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  -- يُولَّد في المشغّل إن لم يُمرَّر (service_ticket-YYYY-NNNNNN)
  ticket_number text NOT NULL,
  subject       text NOT NULL CHECK (nullif(btrim(subject), '') IS NOT NULL),
  description   text,
  category      text,
  priority      text NOT NULL DEFAULT 'normal'
                CHECK (priority IN ('low','normal','high','urgent')),
  status        text NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','in_progress','resolved','closed','rejected')),
  customer_id   uuid,
  resolution    text,
  resolved_at   timestamptz,
  created_by    uuid REFERENCES users (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, ticket_number),
  -- العميل من نفس الحساب؛ حذفه يُفرغ الربط ولا يحذف التذكرة
  FOREIGN KEY (tenant_id, customer_id)
    REFERENCES customers (tenant_id, id) ON DELETE SET NULL (customer_id),
  -- الحالة resolved بلا حل مكتوب تُبقي التذكرة بلا أثر للمعالجة
  CONSTRAINT ticket_resolution_required CHECK (
    status <> 'resolved' OR nullif(btrim(coalesce(resolution, '')), '') IS NOT NULL
  ),
  CONSTRAINT ticket_subject_length CHECK (char_length(subject) <= 200),
  CONSTRAINT ticket_description_length CHECK (description IS NULL OR char_length(description) <= 2000),
  CONSTRAINT ticket_category_length CHECK (category IS NULL OR char_length(category) <= 80)
);

CREATE INDEX idx_cs_tickets_scope
  ON public.customer_service_tickets (tenant_id, status, priority, created_at DESC);
CREATE INDEX idx_cs_tickets_customer
  ON public.customer_service_tickets (tenant_id, customer_id, created_at DESC);

-- ------------------------------------- 3) الرقم من القاعدة والحل مُختم بالخادم
CREATE OR REPLACE FUNCTION app.set_ticket_fields() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT'
     AND nullif(btrim(coalesce(NEW.ticket_number, '')), '') IS NULL THEN
    NEW.ticket_number := app.next_document_number(
      NEW.tenant_id, 'service_ticket', extract(year FROM coalesce(NEW.created_at, now()))::int);
  END IF;

  IF NEW.status = 'resolved' THEN
    IF nullif(btrim(coalesce(NEW.resolution, '')), '') IS NULL THEN
      RAISE EXCEPTION 'حل التذكرة إلزامي قبل جعلها resolved'
        USING ERRCODE = '23514';
    END IF;
    NEW.resolved_at := coalesce(NEW.resolved_at, now());
  ELSE
    -- إعادة الفتح أو الإغلاق بلا حل: لا يبقى وقت حل قديم
    NEW.resolved_at := NULL;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.set_ticket_fields() FROM PUBLIC;

CREATE TRIGGER trg_ticket_fields
  BEFORE INSERT OR UPDATE ON public.customer_service_tickets
  FOR EACH ROW EXECUTE FUNCTION app.set_ticket_fields();

-- ---------------------------------------- 4) العزل والامتيازات ومنع نقل الحساب
ALTER TABLE public.customer_service_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_service_tickets FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.customer_service_tickets
  FOR ALL TO slamtak_app
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());

CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.customer_service_tickets
  FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change();

-- التذاكر سجل خدمة: تُفتح وتُعالج ولا تُحذف من التطبيق
GRANT SELECT, INSERT, UPDATE ON public.customer_service_tickets TO slamtak_app;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.customer_service_tickets TO slamtak_owner;

-- الصلاحية تُفرض في القاعدة لا في الواجهة (RESTRICTIVE لأن سياسة العزل متساهمة)
CREATE POLICY cs_tickets_read ON public.customer_service_tickets
  AS RESTRICTIVE FOR SELECT TO slamtak_app
  USING (app.has_permission('customer_service.view'));

CREATE POLICY cs_tickets_insert ON public.customer_service_tickets
  AS RESTRICTIVE FOR INSERT TO slamtak_app
  WITH CHECK (app.has_permission('customer_service.create'));

CREATE POLICY cs_tickets_update ON public.customer_service_tickets
  AS RESTRICTIVE FOR UPDATE TO slamtak_app
  USING (app.has_permission('customer_service.update'))
  WITH CHECK (app.has_permission('customer_service.update'));

COMMENT ON TABLE public.customer_service_tickets IS
  'تذكرة خدمة عملاء على مستوى الحساب: الحالة والأولوية مقيدتان، ورقمها من القاعدة.';
COMMENT ON COLUMN public.customer_service_tickets.ticket_number IS
  'رقم التذكرة (service_ticket-YYYY-NNNNNN) — يُولَّد عند الإدراج إن لم يُمرَّر.';
COMMENT ON COLUMN public.customer_service_tickets.resolved_at IS
  'يختمه مشغّل trg_ticket_fields عند الحل، ويُفرَّغ عند إعادة الفتح.';
