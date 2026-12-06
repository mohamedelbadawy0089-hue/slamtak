-- ============================================================================
-- 0018 — حظر منح صلاحية لا يملكها الفاعل + قراءة سجل المراجعة الفعلي
--
-- المشكلة الأولى: team_role_upsert كانت تتحقق من أن الفاعل يملك
-- users.role.manage، ثم تكتب أي صلاحية من الكتالوج في الدور. فمدير يملك
-- users.role.manage فقط يستطيع أن يمنح دوره (أو دورًا ينسبه لنفسه) كل شيء،
-- بما فيه صلاحيات المالك المالية. الحارس كان يفحص "هل تستطيع تعديل الأدوار"
-- لا "هل تملك ما تمنح".
--
-- القرار: app.team_assert_can_grant ترفض أي رمز لا يملكه الفاعل فعليًا
-- (بعد overrides)، ويُستثنى مالك الحساب لأنه مرجع الصلاحيات. وتُطبّق على
-- team_role_upsert وteam_role_duplicate (النسخ طريق منح آخر، فتركه بلا حارس
-- يبطل القاعدة).
--
-- المشكلة الثانية: /team/audit كانت تنادي rbac_audit_list (غير موجودة) وتتوقع
-- new_values وactor_name وp_warehouse، وaudit_logs الفعلي أعمدته
-- (actor_user_id, action, entity_type, entity_id, before_state, after_state,
-- created_at) وبلا warehouse_id أصلًا. القرار: قراءة بدالتين محروستين
-- بـaudit.read على مستوى الحساب، مع اسم الفاعل من users.full_name،
-- وسحب سقف للصفحة حتى لا يجلب المتصفح الجدول كله.
-- ملاحظة: لا كاتب لـaudit_logs من دوال الفريق بعد؛ الإدراج يشترط
-- system.audit.write (سياسة RESTRICTIVE في 0001).
-- ============================================================================

-- ------------------------------------------------ حارس عدم تصعيد الصلاحيات
CREATE OR REPLACE FUNCTION app.team_assert_can_grant(p_permissions text[], p_tenant uuid)
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_actor uuid := app.current_user_id();
  v_bad   text[];
BEGIN
  IF v_actor IS NULL OR p_tenant IS NULL THEN
    RAISE EXCEPTION 'جلسة غير صالحة' USING ERRCODE = '42501';
  END IF;

  -- المالك مرجع الصلاحيات في حسابه: لا يُقيَّد بما يملكه الآن
  IF app.team_is_owner(v_actor, p_tenant) THEN
    RETURN;
  END IF;

  SELECT array_agg(c ORDER BY c) INTO v_bad
    FROM unnest(coalesce(p_permissions, ARRAY[]::text[])) AS c
   WHERE NOT app.has_permission(c);

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'لا يمكنك منح صلاحيات لا تملكها: %', array_to_string(v_bad, ', ')
      USING ERRCODE = 'P0001';
  END IF;
END $$;
REVOKE ALL ON FUNCTION app.team_assert_can_grant(text[], uuid) FROM PUBLIC;

-- ------------------------------------------------ إعادة تعريف دوال الأدوار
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
  v_perms  text[];
BEGIN
  PERFORM app.team_assert_actor(ARRAY['users.role.manage']);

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

  RETURN jsonb_build_object('ok', true, 'role_id', v_new, 'code', v_code);
END $$;

GRANT EXECUTE ON FUNCTION public.team_role_upsert(uuid, text, text, text[]) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_role_duplicate(uuid, text, text) TO slamtak_app;

-- ------------------------------------------------ سجل المراجعة (قراءة محروسة)
CREATE OR REPLACE FUNCTION public.team_audit_list(
  p_action text DEFAULT NULL, p_limit integer DEFAULT 100, p_offset integer DEFAULT 0
) RETURNS TABLE (
  id            uuid,
  created_at    timestamptz,
  action        text,
  entity_type   text,
  entity_id     uuid,
  actor_user_id uuid,
  actor_name    text,
  before_state  jsonb,
  after_state   jsonb
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_action text := nullif(btrim(coalesce(p_action, '')), '');
  v_limit  integer := least(greatest(coalesce(p_limit, 100), 1), 500);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
BEGIN
  PERFORM app.team_assert_actor(ARRAY['audit.read']);

  RETURN QUERY
  SELECT a.id,
         a.created_at,
         a.action,
         a.entity_type,
         a.entity_id,
         a.actor_user_id,
         u.full_name,
         a.before_state,
         a.after_state
    FROM audit_logs a
    LEFT JOIN users u ON u.id = a.actor_user_id
   WHERE a.tenant_id = v_tenant
     AND (v_action IS NULL OR a.action = v_action)
   ORDER BY a.created_at DESC, a.id DESC
   LIMIT v_limit OFFSET v_offset;
END $$;

CREATE OR REPLACE FUNCTION public.team_audit_actions()
RETURNS TABLE (action text, n bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
BEGIN
  PERFORM app.team_assert_actor(ARRAY['audit.read']);

  RETURN QUERY
  SELECT a.action, count(*)::bigint
    FROM audit_logs a
   WHERE a.tenant_id = v_tenant
   GROUP BY a.action
   ORDER BY a.action;
END $$;

GRANT EXECUTE ON FUNCTION public.team_audit_list(text, integer, integer) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.team_audit_actions() TO slamtak_app;
