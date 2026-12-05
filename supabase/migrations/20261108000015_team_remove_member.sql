-- ============================================================================
-- 0015 — إزالة عضو من المخزن بدالة محروسة
--
-- المشكلة: زر «إزالة» في /team ينادي team_remove_member وهي غير موجودة في هذا
-- المخطط، وبعد سحب الكتابة المباشرة في 0014 لم يبق للمتصفح مسار لإزالة عضو.
-- والحذف من tenant_memberships وحده لا يسحب الوصول: app.set_request_context
-- يفتح السياق بوجود صف في user_roles، وسياسة RLS تسمح بالصفوف داخل الحساب،
-- فالعضو بلا عضوية لكن بدور يظل يقرأ بيانات الحساب.
--
-- القرار:
--   * دالة public.team_remove_member(p_user_id) بصلاحية SECURITY DEFINER،
--     تتحقّق من جلسة صالحة وعضوية نشطة للفاعل، ومن صلاحية صريحة
--     (users.user.suspend أو users.permission.grant أو users.role.manage)،
--     ومن أن الهدف عضو في نفس الحساب.
--   * تمنع إزالة الذات وتمنع إزالة حساب المالك.
--   * تحذف دور العضو وصلاحياته الإضافية ثم عضويته، فتنقطع جلسته فعليًا.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.team_remove_member(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
BEGIN
  v_actor := app.team_assert_actor(
    ARRAY['users.user.suspend', 'users.permission.grant', 'users.role.manage']
  );

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستخدم مطلوب' USING ERRCODE = 'P0001';
  END IF;
  IF p_user_id = v_actor THEN
    RAISE EXCEPTION 'لا يمكنك إزالة نفسك من المخزن' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'المستخدم ليس عضوًا في هذا الحساب' USING ERRCODE = 'P0001';
  END IF;

  -- حساب المالك لا يُزال
  IF EXISTS (
    SELECT 1 FROM user_roles ur
      JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
     WHERE ur.tenant_id = v_tenant AND ur.user_id = p_user_id AND r.code = 'owner'
  ) THEN
    RAISE EXCEPTION 'لا يمكن إزالة حساب المالك من المخزن' USING ERRCODE = '42501';
  END IF;

  -- سحب الوصول قبل العضوية: الدور يفتح سياق الطلب، والعضوية وحدها لا تكفي
  DELETE FROM user_permission_overrides
   WHERE tenant_id = v_tenant AND user_id = p_user_id;
  DELETE FROM user_roles
   WHERE tenant_id = v_tenant AND user_id = p_user_id;
  DELETE FROM tenant_memberships
   WHERE tenant_id = v_tenant AND user_id = p_user_id;

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id);
END $$;

REVOKE ALL ON FUNCTION public.team_remove_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_remove_member(uuid) TO slamtak_app;
