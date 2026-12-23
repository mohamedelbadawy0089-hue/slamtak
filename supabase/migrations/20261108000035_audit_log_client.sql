-- ============================================================================
-- 0035 — audit_log_client على مخطط 20261108
--
-- الدالة كانت موجودة في هجرات 20261029 لكنها سقطت في إعادة بناء المخطط
-- (20261108)، وكانت تعتمد أعمدة audit_logs القديمة (user_id, warehouse_id,
-- new_values) وجدول user_warehouses المحذوف. app.js يستدعيها لتسجيل فشل حركة
-- المخزون (logMovementFailure) فكان النداء يفشل بصمت.
--
-- التعريف هنا يطابق مخطط 20261108:
--   * الهوية من app.current_user_id() لا من وسيط.
--   * المستأجر من العضوية النشطة داخل tenant_id الادعاء (أو أول عضوية نشطة).
--   * audit_logs: actor_user_id, tenant_id, action, entity_type, entity_id,
--     after_state = {source:'web', details:p_details, at:now()}.
--   * لا تُقبل actions فارغة أو أطول من 100 حرف.
--   * SECURITY DEFINER لأن سياسة INSERT على audit_logs تشترط system.audit.write،
--     والحدث هنا فشل تشغيلي يُسجَّل لعضو نشط بلا رفع صلاحية كتابة التدقيق.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.audit_log_client(
  p_action text,
  p_entity_type text DEFAULT 'web',
  p_entity_id uuid DEFAULT NULL,
  p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_user   uuid := app.current_user_id();
  v_claim  uuid := app.current_tenant_id();
  v_tenant uuid;
  v_action text := btrim(coalesce(p_action, ''));
  v_type   text := btrim(coalesce(p_entity_type, ''));
  v_id     uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'تسجيل حدث التدقيق يتطلب جلسة مستخدم' USING ERRCODE = '42501';
  END IF;

  IF v_action = '' OR char_length(v_action) > 100 THEN
    RAISE EXCEPTION 'نوع الحدث إلزامي (100 حرف كحد أقصى)' USING ERRCODE = '23514';
  END IF;

  -- عضوية نشطة: داخل مستأجر الادعاء إن وُجد، وإلا أول عضوية نشطة.
  SELECT m.tenant_id
    INTO v_tenant
    FROM tenant_memberships m
   WHERE m.user_id = v_user
     AND m.status = 'active'
     AND (v_claim IS NULL OR m.tenant_id = v_claim)
   ORDER BY m.created_at, m.id
   LIMIT 1;

  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'الأحداث تُسجل فقط لعضو نشط في مخزن معروف' USING ERRCODE = '42501';
  END IF;

  INSERT INTO audit_logs (
    tenant_id, actor_user_id, action, entity_type, entity_id, after_state
  )
  VALUES (
    v_tenant, v_user, v_action, coalesce(nullif(v_type, ''), 'web'), p_entity_id,
    jsonb_build_object('source', 'web', 'details', coalesce(p_details, '{}'::jsonb), 'at', now())
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.audit_log_client(text, text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.audit_log_client(text, text, uuid, jsonb) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.audit_log_client(text, text, uuid, jsonb) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.audit_log_client(text, text, uuid, jsonb) IS
  'كتابة حدث تدقيق من الواجهة بهوية مشتقة من الجلسة على مخطط 20261108 (actor_user_id من app.current_user_id).';
