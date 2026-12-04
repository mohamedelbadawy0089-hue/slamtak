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
-- وشاشة المورّدين تكتب `notes` و`created_at`: الأول غير موجود في 0001، والثاني
-- كذلك، فكان الإدراج يفشل حتى بعد إصلاح tenant_id. `name_ar` أزيل من الشاشة
-- ولم يُضف عمودًا: `suppliers.name` هو الاسم العربي أصلًا (ADR-029/030).
-- ============================================================================

ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS notes      text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

COMMENT ON COLUMN public.suppliers.notes IS
  'ملاحظات حرة على المورّد كما تكتبها شاشة الموردين.';

-- ------------------------------------------------- tenant_id من سياق الطلب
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
       -- لا نلمس عمودًا له افتراضي بالفعل (جداول 0009)
       AND NOT EXISTS (SELECT 1 FROM pg_attrdef d
                        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                       WHERE d.adrelid = c.oid AND a.attname = 'tenant_id')
  LOOP
    EXECUTE format(
      'ALTER TABLE public.%I ALTER COLUMN tenant_id SET DEFAULT app.current_tenant_id()',
      r.relname);
  END LOOP;
END $$;
