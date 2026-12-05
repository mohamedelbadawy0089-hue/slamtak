-- ============================================================================
-- 0017 — إدارة الأدوار بدوال محروسة على الجداول الفعلية
--
-- المشكلة: /team/roles كان يقرأ ويكتب عبر rbac_catalog وrbac_roles_list
-- وrbac_role_upsert وrbac_role_duplicate وrbac_role_delete، وكلها غير موجودة
-- في مخطط 20261108، فتظهر صفحة خطأ. والكتابة المباشرة في roles/role_permissions
-- لاحقًا كانت ستسمح لأي عضو بمنح أي دور أي صلاحية، كما كان الحال في الفريق.
--
-- القرار (على طريقة 0014–0016):
--   * القراءة من roles وrole_permissions وpermissions وuser_roles مباشرة.
--   * الكتابة عبر team_role_upsert وteam_role_duplicate وteam_role_delete،
--     بصلاحية SECURITY DEFINER وصلاحية users.role.manage للفاعل.
--   * الأدوار النظامية (is_system) لا يُغيّر رمزها أحد، ولا تعدّل صلاحياتها إلا
--     المالك، ولا تُحذف. والدور المرتبط بأعضاء لا يُحذف (FK هنا CASCADE، فحص
--     صريح أولًا حتى لا تُحذف إسنادات بصمت).
--   * كل رمز صلاحية يُرسل يجب أن يكون في الكتالوج قبل الكتابة.
--   * السحب: لا كتابة مباشرة على roles وrole_permissions من دور التطبيق.
-- ============================================================================

CREATE OR REPLACE FUNCTION app.team_is_owner(p_user uuid, p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_roles ur
      JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
     WHERE ur.tenant_id = p_tenant AND ur.user_id = p_user AND r.code = 'owner'
  )
$$;
REVOKE ALL ON FUNCTION app.team_is_owner(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.team_assert_permissions(p_permissions text[], p_tenant uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE v_bad text[];
BEGIN
  SELECT array_agg(c) INTO v_bad
    FROM unnest(coalesce(p_permissions, ARRAY[]::text[])) AS c
   WHERE NOT EXISTS (SELECT 1 FROM permissions p WHERE p.code = c);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'صلاحيات غير معروفة: %', array_to_string(v_bad, ', ') USING ERRCODE = 'P0001';
  END IF;
END $$;
REVOKE ALL ON FUNCTION app.team_assert_permissions(text[], uuid) FROM PUBLIC;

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
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.role.manage']);

  IF v_code !~ '^[a-z][a-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'رمز الدور غير صالح: يبدأ بحرف إنجليزي ويحتوي حروفًا صغيرة/أرقامًا/ . _ - (2-41)' USING ERRCODE = 'P0001';
  END IF;
  PERFORM app.team_assert_permissions(p_permissions, v_tenant);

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

  RETURN jsonb_build_object('ok', true, 'role_id', v_role_id, 'code', v_code);
END $$;

CREATE OR REPLACE FUNCTION public.team_role_duplicate(
  p_role_id uuid, p_code text, p_name text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_code   text := lower(btrim(coalesce(p_code, '')));
  v_name   text := coalesce(nullif(btrim(coalesce(p_name, '')), ''), lower(btrim(coalesce(p_code, ''))));
  v_new    uuid;
BEGIN
  PERFORM app.team_assert_actor(ARRAY['users.role.manage']);

  IF NOT EXISTS (SELECT 1 FROM roles WHERE tenant_id = v_tenant AND id = p_role_id) THEN
    RAISE EXCEPTION 'الدور الأصلي غير موجود' USING ERRCODE = 'P0001';
  END IF;
  IF v_code !~ '^[a-z][a-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'رمز الدور غير صالح: يبدأ بحرف إنجليزي ويحتوي حروفًا صغيرة/أرقامًا/ . _ - (2-41)' USING ERRCODE = 'P0001';
  END IF;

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

  RETURN jsonb_build_object('ok', true, 'role_id', v_new, 'code', v_code);
END $$;

CREATE OR REPLACE FUNCTION public.team_role_delete(p_role_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_system boolean;
  v_code   text;
BEGIN
  PERFORM app.team_assert_actor(ARRAY['users.role.manage']);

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

  DELETE FROM role_permissions WHERE tenant_id = v_tenant AND role_id = p_role_id;
  DELETE FROM roles WHERE tenant_id = v_tenant AND id = p_role_id;

  RETURN jsonb_build_object('ok', true, 'role_id', p_role_id);
END $$;

-- ------------------------------------------- سحب الكتابة المباشرة من التطبيق
REVOKE INSERT, UPDATE, DELETE ON public.roles FROM slamtak_app;
REVOKE INSERT, UPDATE, DELETE ON public.role_permissions FROM slamtak_app;

GRANT EXECUTE ON FUNCTION public.team_role_upsert(uuid, text, text, text[]) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_role_duplicate(uuid, text, text) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_role_delete(uuid) TO slamtak_app;
