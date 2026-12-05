-- ============================================================================
-- 0014 — إدارة فريق المخزن عبر دوال محروسة (بدل الكتابة المباشرة من المتصفح)
--
-- المشكلة: شاشة /team كانت تنادي team_list وteam_upsert_member وهما غير
-- موجودتين في مخطط 20261108. وحين كُتبت مباشرةً في الجداول، صار أي عضو في
-- الحساب قادرًا على منح نفسه دور المالك أو أي صلاحية عبر PostgREST، لأن سياسة
-- tenant_isolation تسمح FOR ALL لأي صف داخل الحساب ولا تتحقّق من هوية الفاعل.
--
-- القرار هنا:
--   * الكتابة في tenant_memberships وuser_roles وuser_permission_overrides
--     تُسحب من دور التطبيق (REVOKE INSERT/UPDATE/DELETE)، فتبقى القراءة فقط.
--   * الإضافة والتعديل يمرّان بدالتين SECURITY DEFINER تتحقّقان من:
--       - وجود جلسة صالحة وعضوية نشطة للفاعل في الحساب،
--       - امتلاك الفاعل صلاحية صريحة من الكتالوج،
--       - أن الهدف عضو في نفس الحساب (أو، في الإضافة، حساب موجود في users)،
--       - منع تعديل الذات ومنع غير المالك من تعديل حساب المالك،
--       - وجود دور بهذا الرمز وصلاحيات معروفة في الكتالوج قبل كتابة أي شيء.
--   * الدور والصلاحيات تُكتب في جداولها (user_roles بصف واحد، و
--     user_permission_overrides بصفوف allow؛ صفوف deny تبقى كما هي).
-- ============================================================================

-- ------------------------------------------------------------------ حراسة الفاعل
CREATE OR REPLACE FUNCTION app.team_assert_actor(p_permissions text[]) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_actor  uuid := app.current_user_id();
  v_tenant uuid := app.current_tenant_id();
  v_ok     boolean := false;
  v_perm   text;
BEGIN
  IF v_actor IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'جلسة غير صالحة' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = v_actor AND m.status = 'active'
  ) THEN
    RAISE EXCEPTION 'الحساب غير عضو نشط في هذا المخزن' USING ERRCODE = '42501';
  END IF;

  FOREACH v_perm IN ARRAY coalesce(p_permissions, ARRAY[]::text[]) LOOP
    IF app.has_permission(v_perm) THEN
      v_ok := true;
    END IF;
  END LOOP;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'لا تملك صلاحية تعديل أدوار أو صلاحيات المستخدمين' USING ERRCODE = '42501';
  END IF;

  RETURN v_actor;
END $$;

REVOKE ALL ON FUNCTION app.team_assert_actor(text[]) FROM PUBLIC;

-- ------------------------------------------------- كتابة الدور والصلاحيات
CREATE OR REPLACE FUNCTION app.team_apply_access(
  p_tenant uuid, p_user uuid, p_role_code text, p_permissions jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_role  uuid;
  v_codes text[] := ARRAY[]::text[];
  v_bad   text[];
  v_code  text;
BEGIN
  -- التحقق أولًا حتى لا تُحذف بيانات عند خطأ في المدخلات
  IF p_role_code IS NOT NULL AND btrim(p_role_code) <> '' THEN
    SELECT id INTO v_role FROM roles
     WHERE tenant_id = p_tenant AND code = p_role_code;
    IF v_role IS NULL THEN
      RAISE EXCEPTION 'الدور غير موجود: %', p_role_code USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF p_permissions IS NOT NULL AND jsonb_typeof(p_permissions) = 'object' THEN
    SELECT array_agg(e.key) INTO v_codes
      FROM jsonb_each_text(p_permissions) AS e
     WHERE lower(coalesce(e.value, '')) IN ('true', 't', '1');
  END IF;
  v_codes := coalesce(v_codes, ARRAY[]::text[]);

  SELECT array_agg(c) INTO v_bad
    FROM unnest(v_codes) AS c
   WHERE NOT EXISTS (SELECT 1 FROM permissions p WHERE p.code = c);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'صلاحيات غير معروفة: %', array_to_string(v_bad, ', ') USING ERRCODE = 'P0001';
  END IF;

  -- دور واحد لكل عضو داخل هذا الحساب
  DELETE FROM user_roles WHERE tenant_id = p_tenant AND user_id = p_user;
  IF v_role IS NOT NULL THEN
    INSERT INTO user_roles (tenant_id, user_id, role_id, granted_by)
    VALUES (p_tenant, p_user, v_role, app.current_user_id());
  END IF;

  -- نستبدل صفوف allow فقط، ونترك deny كما هي (deny يتغلب دائمًا)
  DELETE FROM user_permission_overrides
   WHERE tenant_id = p_tenant AND user_id = p_user AND effect = 'allow';
  FOREACH v_code IN ARRAY v_codes LOOP
    INSERT INTO user_permission_overrides (tenant_id, user_id, permission, effect)
    VALUES (p_tenant, p_user, v_code, 'allow')
    ON CONFLICT (tenant_id, user_id, permission) DO UPDATE SET effect = 'allow';
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION app.team_apply_access(uuid, uuid, text, jsonb) FROM PUBLIC;

-- --------------------------------------------------------------- تعديل عضو
CREATE OR REPLACE FUNCTION public.team_upsert_member(
  p_user_id uuid, p_role_code text, p_permissions jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.permission.grant', 'users.role.manage']);

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستخدم مطلوب' USING ERRCODE = 'P0001';
  END IF;
  IF p_user_id = v_actor THEN
    RAISE EXCEPTION 'لا يمكنك تعديل دورك أو صلاحياتك بنفسك' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'المستخدم ليس عضوًا في هذا الحساب' USING ERRCODE = 'P0001';
  END IF;

  -- حساب المالك لا يعدّله إلا مالك
  IF EXISTS (
      SELECT 1 FROM user_roles ur
        JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
       WHERE ur.tenant_id = v_tenant AND ur.user_id = p_user_id AND r.code = 'owner'
    ) AND NOT EXISTS (
      SELECT 1 FROM user_roles ur
        JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
       WHERE ur.tenant_id = v_tenant AND ur.user_id = v_actor AND r.code = 'owner'
    ) THEN
    RAISE EXCEPTION 'لا يمكن تعديل حساب المالك' USING ERRCODE = '42501';
  END IF;
  -- ولا ينزل المالك نفسه إلى دور أقل
  IF p_user_id = v_actor THEN
    RAISE EXCEPTION 'لا يمكن تعديل دورك بنفسك' USING ERRCODE = '42501';
  END IF;

  PERFORM app.team_apply_access(v_tenant, p_user_id, p_role_code, coalesce(p_permissions, '{}'::jsonb));

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id);
END $$;

-- -------------------------------------------------------------- إضافة عضو
CREATE OR REPLACE FUNCTION public.team_add_member(
  p_email text, p_role_code text, p_permissions jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_user   uuid;
  v_wh     uuid;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.user.invite', 'users.permission.grant']);

  IF p_email IS NULL OR btrim(p_email) = '' THEN
    RAISE EXCEPTION 'البريد الإلكتروني مطلوب' USING ERRCODE = 'P0001';
  END IF;

  SELECT id INTO v_user FROM users WHERE lower(email) = lower(btrim(p_email)) LIMIT 1;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'لا يوجد حساب بهذا البريد. إنشاء حساب جديد يحتاج دالة employee_create على الخادم.' USING ERRCODE = 'P0001';
  END IF;
  IF v_user = v_actor THEN
    RAISE EXCEPTION 'لا يمكنك إضافة نفسك' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.tenant_id = v_tenant AND m.user_id = v_user) THEN
    RAISE EXCEPTION 'الحساب عضو بالفعل في هذا المخزن' USING ERRCODE = 'P0001';
  END IF;

  IF p_role_code IS NOT NULL AND btrim(p_role_code) <> ''
     AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.tenant_id = v_tenant AND r.code = p_role_code) THEN
    RAISE EXCEPTION 'الدور غير موجود: %', p_role_code USING ERRCODE = 'P0001';
  END IF;

  -- مخزن العضوية من عضوية الفاعل، لا من حمولة العميل
  SELECT m.warehouse_id INTO v_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor
   LIMIT 1;

  INSERT INTO tenant_memberships (tenant_id, user_id, warehouse_id, status, invited_by, joined_at)
  VALUES (v_tenant, v_user, v_wh, 'active', v_actor, now());

  PERFORM app.team_apply_access(v_tenant, v_user, p_role_code, coalesce(p_permissions, '{}'::jsonb));

  RETURN jsonb_build_object('ok', true, 'user_id', v_user);
END $$;

-- ------------------------------------------- سحب الكتابة المباشرة من التطبيق
REVOKE INSERT, UPDATE, DELETE ON public.tenant_memberships FROM slamtak_app;
REVOKE INSERT, UPDATE, DELETE ON public.user_roles FROM slamtak_app;
REVOKE INSERT, UPDATE, DELETE ON public.user_permission_overrides FROM slamtak_app;

GRANT EXECUTE ON FUNCTION public.team_upsert_member(uuid, text, jsonb) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_add_member(text, text, jsonb) TO slamtak_app;
