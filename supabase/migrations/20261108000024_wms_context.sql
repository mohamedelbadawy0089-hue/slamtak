-- ============================================================================
-- 0024 — wms_context(): سياق المخزن للجلسة الحالية
--
-- المشكلة: public/app.js (loadWmsContext) يستدعي wms_context قبل شاشات الفريق،
-- والدالة غير موجودة في مخطط 20261108. الاستدعاء يفشل فترجع null، و
-- assertWarehouseScope لا يجد warehouse_id، فتُحجب /team و/team/new و/team/roles
-- برسالة «حسابك غير مرتبط بمخزن» ولو كانت العضوية سليمة.
--
-- الحل: دالة قراءة واحدة تُرجع سياق الحساب من tenant_memberships — وهي مصدر
-- warehouse_id في هذا المخطط. الفاعل من سياق الطلب (app.current_user_id) الذي
-- يضبطه app.set_request_context من الـJWT، لا من وسيط يرسله العميل.
--
-- الأمان:
--   - SECURITY DEFINER لأن RLS على tenant_memberships/warehouses لا تمنح
--     القراءة لكل دور تطبيقي، والدالة تقرأ صفوف المستخدم نفسه فقط.
--   - لا تُرجع أي صف لغيره: الفلترة على user_id = app.current_user_id().
--   - بلا سياق مستخدم ترجع authenticated=false ولا تكشف شيئًا.
--   - لا كتابة ولا تعديل: STABLE، قراءة فقط.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.wms_context() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user   uuid := app.current_user_id();
  v_tenant uuid := app.current_tenant_id();
  v_row    tenant_memberships%ROWTYPE;
  v_name   text;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('authenticated', false);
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
    RETURN jsonb_build_object(
      'authenticated', true,
      'user_id',       v_user,
      'tenant_id',     v_tenant,
      'warehouse_id',  NULL,
      'warehouse_name', NULL);
  END IF;

  SELECT w.name INTO v_name
    FROM warehouses w
   WHERE w.tenant_id = v_row.tenant_id AND w.id = v_row.warehouse_id;

  RETURN jsonb_build_object(
    'authenticated',     true,
    'user_id',           v_user,
    'tenant_id',         v_row.tenant_id,
    'warehouse_id',      v_row.warehouse_id,
    'warehouse_name',    v_name,
    'membership_status', v_row.status);
END $$;

REVOKE ALL ON FUNCTION public.wms_context() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.wms_context() TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.wms_context() TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.wms_context() IS
  'سياق المخزن للجلسة الحالية من tenant_memberships: authenticated, tenant_id, warehouse_id, warehouse_name. قراءة فقط لصاحب الجلسة.';
