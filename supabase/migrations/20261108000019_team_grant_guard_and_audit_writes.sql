-- ============================================================================
-- 0019 — حارس المنح المباشر + كتابة تدقيق دوال الفريق
--
-- المشكلة الأولى: 0018 حمت team_role_upsert وteam_role_duplicate، لكن المسار
-- الثاني للمنح — team_apply_access التي تستدعيها team_upsert_member
-- وteam_add_member — ما زالت تكتب أي دور وأي صلاحية مباشرة. فمشرف يملك
-- users.role.manage فقط يستطيع أن ينسب لنفسه/لأي عضو دور auditor (بـaudit.read)
-- أو أي دور أعلى، أو أن يمنح صلاحية مباشرة (user_permission_overrides) لا يملكها.
--
-- القرار: app.team_apply_access تحسب أولًا ما ستمنحه فعلًا — صلاحيات الدور
-- المطلوب + الصلاحيات المباشرة — وتمرّره على app.team_assert_can_grant نفسها
-- المستخدمة في 0018، قبل أي حذف أو كتابة. المالك مستثنى لأنه مرجع الصلاحيات.
--
-- المشكلة الثانية: /team/audit صارت تقرأ audit_logs الفعلي في 0018، لكن لا
-- دالة من دوال الفريق تكتب فيه، فالشاشة تبقى فارغة. القرار: app.team_write_audit
-- يكتب صفًا واحدًا داخل نفس معاملة العملية (فشل التدقيق يلغي العملية، فلا تغيير
-- بلا أثر)، وتُسجّل الدوال السبع: دور (حفظ/نسخ/حذف) وعضو (إضافة/تعديل/حالة/إزالة)
-- مع before_state وafter_state من لقطتين محسوبتين على الخادم.
--
-- ملاحظة أمنية: الدوال SECURITY DEFINER فتعمل بصلاحية مالك المخطط، لا بدور
-- التطبيق؛ لذلك لا تحتاج system.audit.write (سياسة 0001 RESTRICTIVE على إدراج
-- slamtak_app تبقى كما هي)، والفاعل مُتحقَّق منه أصلًا في كل دالة قبل التدقيق.
-- ============================================================================

-- ----------------------------------------------------------- أدوات التدقيق
CREATE OR REPLACE FUNCTION app.team_write_audit(
  p_tenant uuid, p_actor uuid, p_action text,
  p_entity_type text, p_entity_id uuid,
  p_before jsonb DEFAULT NULL, p_after jsonb DEFAULT NULL
) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
  INSERT INTO audit_logs (tenant_id, actor_user_id, action, entity_type, entity_id, before_state, after_state)
  VALUES (p_tenant, p_actor, p_action, p_entity_type, p_entity_id, p_before, p_after)
$$;
REVOKE ALL ON FUNCTION app.team_write_audit(uuid, uuid, text, text, uuid, jsonb, jsonb) FROM PUBLIC;

-- لقطة الدور كما هو في القاعدة (بلا description: غير موجود)
CREATE OR REPLACE FUNCTION app.team_role_state(p_tenant uuid, p_role_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
  SELECT jsonb_build_object(
    'code', r.code,
    'name', r.name,
    'is_system', r.is_system,
    'permissions', coalesce((
      SELECT jsonb_agg(rp.permission ORDER BY rp.permission)
        FROM role_permissions rp
       WHERE rp.tenant_id = p_tenant AND rp.role_id = r.id
    ), '[]'::jsonb)
  )
  FROM roles r
  WHERE r.tenant_id = p_tenant AND r.id = p_role_id
$$;
REVOKE ALL ON FUNCTION app.team_role_state(uuid, uuid) FROM PUBLIC;

-- لقطة العضو: الدور والحالة والصلاحيات المباشرة (allow) — لا profiles ولا user_warehouses
CREATE OR REPLACE FUNCTION app.team_member_state(p_tenant uuid, p_user uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
  SELECT jsonb_build_object(
    'status', (
      SELECT m.status FROM tenant_memberships m
       WHERE m.tenant_id = p_tenant AND m.user_id = p_user
    ),
    'role_code', (
      SELECT r.code FROM user_roles ur
        JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
       WHERE ur.tenant_id = p_tenant AND ur.user_id = p_user
       ORDER BY r.code LIMIT 1
    ),
    'permissions', coalesce((
      SELECT jsonb_agg(o.permission ORDER BY o.permission)
        FROM user_permission_overrides o
       WHERE o.tenant_id = p_tenant AND o.user_id = p_user AND o.effect = 'allow'
    ), '[]'::jsonb)
  )
$$;
REVOKE ALL ON FUNCTION app.team_member_state(uuid, uuid) FROM PUBLIC;

-- ------------------------------------------- حارس المنح المباشر (0014 + 0018)
CREATE OR REPLACE FUNCTION app.team_apply_access(
  p_tenant uuid, p_user uuid, p_role_code text, p_permissions jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_role   uuid;
  v_codes  text[] := ARRAY[]::text[];
  v_bad    text[];
  v_code   text;
  v_grant  text[];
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

  -- كل ما سيُمنح فعلًا: صلاحيات الدور المطلوب + الصلاحيات المباشرة
  -- (يُفحص قبل أي حذف، فالمحاولة المرفوضة لا تلمس وصول العضو)
  SELECT array_agg(DISTINCT s.x) INTO v_grant
    FROM (
      SELECT unnest(v_codes) AS x
      UNION
      SELECT rp.permission
        FROM role_permissions rp
       WHERE v_role IS NOT NULL
         AND rp.tenant_id = p_tenant AND rp.role_id = v_role
    ) AS s;
  PERFORM app.team_assert_can_grant(coalesce(v_grant, ARRAY[]::text[]), p_tenant);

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

-- ------------------------------------------------ دوال الأدوار + التدقيق
CREATE OR REPLACE FUNCTION public.team_role_upsert(
  p_role_id uuid, p_code text, p_name text, p_permissions text[] DEFAULT '{}'::text[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant  uuid := app.current_tenant_id();
  v_actor   uuid;
  v_code    text := lower(btrim(coalesce(p_code, '')));
  v_name    text := coalesce(nullif(btrim(coalesce(p_name, '')), ''), lower(btrim(coalesce(p_code, ''))));
  v_system  boolean;
  v_old_code text;
  v_role_id uuid := p_role_id;
  v_perm    text;
  v_before  jsonb;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.role.manage']);

  IF v_code !~ '^[a-z][a-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'رمز الدور غير صالح: يبدأ بحرف إنجليزي ويحتوي حروفًا صغيرة/أرقامًا/ . _ - (2-41)' USING ERRCODE = 'P0001';
  END IF;
  PERFORM app.team_assert_permissions(p_permissions, v_tenant);
  -- لا تمنح ما لا تملك (المالك مستثنى)
  PERFORM app.team_assert_can_grant(p_permissions, v_tenant);

  IF p_role_id IS NOT NULL THEN
    SELECT is_system, code INTO v_system, v_old_code
      FROM roles WHERE tenant_id = v_tenant AND id = p_role_id;
    IF v_system IS NULL THEN
      RAISE EXCEPTION 'الدور غير موجود' USING ERRCODE = 'P0001';
    END IF;
    IF v_system AND lower(v_old_code) <> v_code THEN
      RAISE EXCEPTION 'لا يمكن تغيير رمز دور نظامي' USING ERRCODE = '42501';
    END IF;
    IF v_system AND NOT app.team_is_owner(v_actor, v_tenant) THEN
      RAISE EXCEPTION 'تعديل دور نظامي مقصور على مالك الحساب' USING ERRCODE = '42501';
    END IF;

    v_before := app.team_role_state(v_tenant, p_role_id);

    BEGIN
      UPDATE roles SET code = v_code, name = v_name
       WHERE tenant_id = v_tenant AND id = p_role_id;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'رمز الدور مستخدم بالفعل: %', v_code USING ERRCODE = 'P0001';
    END;

    DELETE FROM role_permissions WHERE tenant_id = v_tenant AND role_id = p_role_id;
  ELSE
    BEGIN
      INSERT INTO roles (tenant_id, code, name, is_system)
      VALUES (v_tenant, v_code, v_name, false)
      RETURNING id INTO v_role_id;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'رمز الدور مستخدم بالفعل: %', v_code USING ERRCODE = 'P0001';
    END;
  END IF;

  FOREACH v_perm IN ARRAY coalesce(p_permissions, ARRAY[]::text[]) LOOP
    INSERT INTO role_permissions (tenant_id, role_id, permission)
    VALUES (v_tenant, v_role_id, v_perm)
    ON CONFLICT DO NOTHING;
  END LOOP;

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.role.upsert', 'role', v_role_id,
    v_before, app.team_role_state(v_tenant, v_role_id)
  );

  RETURN jsonb_build_object('ok', true, 'role_id', v_role_id, 'code', v_code);
END $$;

CREATE OR REPLACE FUNCTION public.team_role_duplicate(
  p_role_id uuid, p_code text, p_name text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_code   text := lower(btrim(coalesce(p_code, '')));
  v_name   text := coalesce(nullif(btrim(coalesce(p_name, '')), ''), lower(btrim(coalesce(p_code, ''))));
  v_new    uuid;
  v_perms  text[];
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.role.manage']);

  IF NOT EXISTS (SELECT 1 FROM roles WHERE tenant_id = v_tenant AND id = p_role_id) THEN
    RAISE EXCEPTION 'الدور الأصلي غير موجود' USING ERRCODE = 'P0001';
  END IF;
  IF v_code !~ '^[a-z][a-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'رمز الدور غير صالح: يبدأ بحرف إنجليزي ويحتوي حروفًا صغيرة/أرقامًا/ . _ - (2-41)' USING ERRCODE = 'P0001';
  END IF;

  -- النسخ ينقل صلاحيات الدور الأصلي، فهو منح صريح لها
  SELECT array_agg(rp.permission) INTO v_perms
    FROM role_permissions rp
   WHERE rp.tenant_id = v_tenant AND rp.role_id = p_role_id;
  PERFORM app.team_assert_can_grant(v_perms, v_tenant);

  BEGIN
    INSERT INTO roles (tenant_id, code, name, is_system)
    VALUES (v_tenant, v_code, v_name, false)
    RETURNING id INTO v_new;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'رمز الدور مستخدم بالفعل: %', v_code USING ERRCODE = 'P0001';
  END;

  INSERT INTO role_permissions (tenant_id, role_id, permission)
  SELECT v_tenant, v_new, rp.permission
    FROM role_permissions rp
   WHERE rp.tenant_id = v_tenant AND rp.role_id = p_role_id
  ON CONFLICT DO NOTHING;

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.role.duplicate', 'role', v_new,
    jsonb_build_object('source_role_id', p_role_id),
    app.team_role_state(v_tenant, v_new)
  );

  RETURN jsonb_build_object('ok', true, 'role_id', v_new, 'code', v_code);
END $$;

CREATE OR REPLACE FUNCTION public.team_role_delete(p_role_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_system boolean;
  v_code   text;
  v_before jsonb;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.role.manage']);

  SELECT is_system, code INTO v_system, v_code
    FROM roles WHERE tenant_id = v_tenant AND id = p_role_id;
  IF v_system IS NULL THEN
    RAISE EXCEPTION 'الدور غير موجود' USING ERRCODE = 'P0001';
  END IF;
  IF v_system OR v_code = 'owner' THEN
    RAISE EXCEPTION 'لا يمكن حذف دور نظامي' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM user_roles WHERE tenant_id = v_tenant AND role_id = p_role_id) THEN
    RAISE EXCEPTION 'الدور مرتبط بأعضاء: أزل الإسناد أولًا' USING ERRCODE = 'P0001';
  END IF;

  v_before := app.team_role_state(v_tenant, p_role_id);

  DELETE FROM role_permissions WHERE tenant_id = v_tenant AND role_id = p_role_id;
  DELETE FROM roles WHERE tenant_id = v_tenant AND id = p_role_id;

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.role.delete', 'role', p_role_id, v_before, NULL
  );

  RETURN jsonb_build_object('ok', true, 'role_id', p_role_id);
END $$;

-- ------------------------------------------------ دوال الأعضاء + التدقيق
CREATE OR REPLACE FUNCTION public.team_upsert_member(
  p_user_id uuid, p_role_code text, p_permissions jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_before jsonb;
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
    ) AND NOT app.team_is_owner(v_actor, v_tenant) THEN
    RAISE EXCEPTION 'لا يمكن تعديل حساب المالك' USING ERRCODE = '42501';
  END IF;

  v_before := app.team_member_state(v_tenant, p_user_id);

  PERFORM app.team_apply_access(v_tenant, p_user_id, p_role_code, coalesce(p_permissions, '{}'::jsonb));

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.member.upsert', 'user', p_user_id,
    v_before, app.team_member_state(v_tenant, p_user_id)
  );

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id);
END $$;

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

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.member.add', 'user', v_user, NULL,
    app.team_member_state(v_tenant, v_user) || jsonb_build_object('email', lower(btrim(p_email)))
  );

  RETURN jsonb_build_object('ok', true, 'user_id', v_user);
END $$;

CREATE OR REPLACE FUNCTION public.team_remove_member(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_before jsonb;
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

  v_before := app.team_member_state(v_tenant, p_user_id);

  -- سحب الوصول قبل العضوية: الدور يفتح سياق الطلب، والعضوية وحدها لا تكفي
  DELETE FROM user_permission_overrides
   WHERE tenant_id = v_tenant AND user_id = p_user_id;
  DELETE FROM user_roles
   WHERE tenant_id = v_tenant AND user_id = p_user_id;
  DELETE FROM tenant_memberships
   WHERE tenant_id = v_tenant AND user_id = p_user_id;

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.member.remove', 'user', p_user_id, v_before, NULL
  );

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id);
END $$;

CREATE OR REPLACE FUNCTION public.team_set_member_status(p_user_id uuid, p_active boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_status text;
  v_old    text;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.user.suspend', 'users.permission.grant']);

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستخدم مطلوب' USING ERRCODE = 'P0001';
  END IF;
  IF p_user_id = v_actor THEN
    RAISE EXCEPTION 'لا يمكنك تعليق أو تفعيل حسابك بنفسك' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tenant_memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'المستخدم ليس عضوًا في هذا الحساب' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM user_roles ur
      JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
     WHERE ur.tenant_id = v_tenant AND ur.user_id = p_user_id AND r.code = 'owner'
  ) THEN
    RAISE EXCEPTION 'لا يمكن تعليق حساب المالك' USING ERRCODE = '42501';
  END IF;

  SELECT m.status INTO v_old
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user_id;

  v_status := CASE WHEN coalesce(p_active, false) THEN 'active' ELSE 'suspended' END;

  UPDATE tenant_memberships
     SET status = v_status
   WHERE tenant_id = v_tenant AND user_id = p_user_id;

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.member.status', 'user', p_user_id,
    jsonb_build_object('status', v_old), jsonb_build_object('status', v_status)
  );

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id, 'status', v_status);
END $$;

-- ------------------------------------------- بقاء منح التنفيذ للتطبيق فقط
GRANT EXECUTE ON FUNCTION public.team_role_upsert(uuid, text, text, text[]) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_role_duplicate(uuid, text, text) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_role_delete(uuid) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_upsert_member(uuid, text, jsonb) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_add_member(text, text, jsonb) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_remove_member(uuid) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_set_member_status(uuid, boolean) TO slamtak_app;
