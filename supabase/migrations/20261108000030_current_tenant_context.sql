-- ============================================================================
-- 0030 — current_tenant_context(): سياق الحساب للوحة التحكم الرئيسية
--
-- المشكلة: dashboard-tenant.js وtenant-context.js يستدعيان
-- rpc('current_tenant_context')، والدالة غير موجودة في مخطط 20261108 (404).
-- فيرجع fetchTenantDashboardData قيمة null، ولا تُرسم اللوحة الرئيسية في /.
--
-- الحل: دالة قراءة واحدة تُرجع سياق العضو النشط: tenant_id, tenant_name,
-- warehouse_id, warehouse_name, warehouse_code. الفاعل من سياق الطلب
-- (app.current_user_id) الذي يضبطه app.set_request_context من الـJWT.
--
-- الأمان:
--   - SECURITY DEFINER لأن RLS على tenant_memberships/warehouses/tenants لا
--     تمنح القراءة لكل دور تطبيقي، والدالة تقرأ صفوف المستخدم نفسه فقط.
--   - لا تُرجع شيئًا لغير صاحب الجلسة: الفلترة على user_id = app.current_user_id().
--   - بلا سياق مستخدم، أو بلا عضوية نشطة مطابقة لادعاء المستأجر، ترجع NULL.
--   - لا كتابة ولا تعديل: STABLE، قراءة فقط.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.current_tenant_context() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user        uuid := app.current_user_id();
  v_tenant      uuid := app.current_tenant_id();
  v_row         tenant_memberships%ROWTYPE;
  v_wh          warehouses%ROWTYPE;
  v_tenant_name text;
BEGIN
  IF v_user IS NULL THEN
    RETURN NULL;
  END IF;

  -- عضوية نشطة واحدة: داخل مستأجر الادعاء إن وُجد، وإلا أول عضوية نشطة.
  SELECT m.* INTO v_row
    FROM tenant_memberships m
   WHERE m.user_id = v_user
     AND m.status = 'active'
     AND (v_tenant IS NULL OR m.tenant_id = v_tenant)
   ORDER BY m.created_at, m.id
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT w.* INTO v_wh
    FROM warehouses w
   WHERE w.tenant_id = v_row.tenant_id AND w.id = v_row.warehouse_id;

  SELECT tn.name INTO v_tenant_name
    FROM tenants tn
   WHERE tn.id = v_row.tenant_id;

  RETURN jsonb_build_object(
    'authenticated',     true,
    'user_id',           v_user,
    'tenant_id',         v_row.tenant_id,
    'tenant_name',       v_tenant_name,
    'warehouse_id',      v_row.warehouse_id,
    'warehouse_name',    v_wh.name,
    'warehouse_code',    v_wh.code,
    'membership_status', v_row.status);
END $$;

REVOKE ALL ON FUNCTION public.current_tenant_context() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_tenant_context() TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.current_tenant_context() TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.current_tenant_context() IS
  'سياق لوحة التحكم للجلسة الحالية: tenant_id/tenant_name/warehouse_id/warehouse_name/warehouse_code. قراءة فقط لصاحب الجلسة.';
