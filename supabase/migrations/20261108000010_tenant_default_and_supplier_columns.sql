-- ============================================================================
-- 0010 — tenant_id من سياق الطلب، وأعمدة المورّد التي تكتبها شاشته
--
-- المشكلة: الشاشات تُدرج بلا `tenant_id` — تعتمد على سياق الطلب الذي يضبطه
-- app.set_request_context. ولا جدول في 0001 يعطي `tenant_id` قيمة افتراضية،
-- فكل إدراج من الواجهة يصل إلى RLS بقيمة NULL ويردّ:
--   42501 new row violates row-level security policy
-- وظهر ذلك أولًا في جداول 0009 (payments/returns)، ثم في إدراج الموردين.
--
-- القرار: القيمة الافتراضية `app.current_tenant_id()` على كل جدول فيه
-- `tenant_id`. لا يُفتح باب بين الحسابات: السياسة تبقى `WITH CHECK (tenant_id =
-- app.current_tenant_id())`، فأي قيمة يرسلها العميل بنفسه تُقارن بالسياق وترفض
-- إن خالفته؛ والقيمة الافتراضية تُعبَّأ من السياق نفسه لا من الجسم.
--
-- وشاشة المورّدين تكتب `notes` و`created_at`، ولا وجود لهما في 0001، فكان
-- الإدراج يفشل حتى بعد إصلاح tenant_id. `name_ar` أزيل من الشاشة ولم يُضف
-- عمودًا: `suppliers.name` هو الاسم العربي أصلًا (ADR-029/030، والتفاصيل في
-- ADR-032).
-- ============================================================================

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS notes      text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- ------------------------------------------------- tenant_id من سياق الطلب
-- جداول 0009 الثلاثة لها هذا الافتراضي نفسه، فإعادة ضبطه عليها ليست تغييرًا؛
-- لذلك نمرّ على كل جدول فيه `tenant_id` بلا استثناء بدل الاستعلام عن pg_attrdef.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
       AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                      AND NOT a.attisdropped)
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I ALTER COLUMN tenant_id SET DEFAULT app.current_tenant_id()',
      r.relname);
  END LOOP;
END $$;
