-- ============================================================================
-- 0025 — إنشاء الموظف والدخول باسم المستخدم على مخطط 20261108
--
-- المشكلة: /team/new ينادي employee_create و/login ينادي employee_login_email
-- (عند إدخال اسم مستخدم بلا @)، وكلتاهما غير موجودة في مخطط 20261108، فيفشل
-- إنشاء الموظف ويفشل الدخول باسم المستخدم. حساب Supabase Auth هو المصادقة،
-- وصف public.users هو الملف الشخصي، ولا بد أن يكون المعرّف واحدًا فيهما.
--
-- القرار:
--   1) اسم المستخدم يُحوَّل إلى بريد داخلي ثابت: u_<username>@staff.slamtak.local
--      في وظيفتين فقط، فلا يوجد عمود username جديد ولا مصدران للحقيقة.
--      اسم المستخدم فريد على مستوى القاعدة كلها بهذا التحويل.
--   2) employee_create محروسة: جلسة صالحة + عضوية نشطة + صلاحية
--      users.user.invite أو users.permission.grant (نفس شرط الزر في الواجهة)،
--      والمخزن من عضوية الفاعل لا من جسم الطلب.
--   3) تُنشأ صفوف auth.users وauth.identities وpublic.users والعضوية والدور في
--      معاملة واحدة: فشل أي صف يلغي الكل، فلا يبقى حساب بلا عضوية.
--   4) employee_login_email تُرجع البريد أو NULL، وتعمل قبل تسجيل الدخول
--      (anon/authenticated)، ولا تكشف شيئًا غير بريد اسم المستخدم المطابق.
--   5) كلمة المرور تُخزَّن مشفّرة بـcrypt (bcrypt) إن توفر pgcrypto في القاعدة
--      (متوفر في Supabase)؛ وإلا يبقى حقل public.users.password_hash غير مستخدم
--      لأن التحقق الفعلي في auth.users.
--
-- ملاحظة تشغيل: في Supabase يوجد auth schema. محليًا قد لا يوجد؛ عندها يُتخطى
-- صف auth فقط ويُنشأ صف public.users والعضوية، وهو ما يكفي لاختبار بقية المنطق.
-- ============================================================================

-- ------------------------------------------------------- 1) اسم المستخدم → البريد
CREATE OR REPLACE FUNCTION public.employee_login_email(p_username text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_local text := lower(btrim(coalesce(p_username, '')));
  v_email text;
BEGIN
  IF v_local !~ '^[a-z0-9._-]{3,32}$' THEN
    RETURN NULL;
  END IF;

  SELECT u.email INTO v_email
    FROM users u
   WHERE lower(u.email) = 'u_' || v_local || '@staff.slamtak.local'
     AND u.is_active
   LIMIT 1;

  RETURN v_email;
END $$;

REVOKE ALL ON FUNCTION public.employee_login_email(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.employee_login_email(text) TO slamtak_app;

-- ------------------------------------------------------------- 2) إنشاء الموظف
CREATE OR REPLACE FUNCTION public.employee_create(
  p_warehouse   uuid,
  p_full_name   text,
  p_username    text,
  p_password    text,
  p_role_name   text DEFAULT NULL,
  p_permissions jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant  uuid := app.current_tenant_id();
  v_actor   uuid;
  v_wh      uuid;
  v_name    text := btrim(coalesce(p_full_name, ''));
  v_local   text := lower(btrim(coalesce(p_username, '')));
  v_email   text;
  v_user    uuid := gen_random_uuid();
  v_hash    text;
  v_app_meta jsonb := jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'));
  v_user_meta jsonb;
  v_role    text := nullif(btrim(coalesce(p_role_name, '')), '');
BEGIN
  -- الفاعل: جلسة صالحة + عضوية نشطة + صلاحية إضافة موظف
  v_actor := app.team_assert_actor(ARRAY['users.user.invite', 'users.permission.grant']);

  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'TENANT_REQUIRED: لا سياق مخزن في الجلسة' USING ERRCODE = '42501';
  END IF;

  -- المدخلات
  IF v_name = '' THEN
    RAISE EXCEPTION 'FULL_NAME_REQUIRED: اسم الموظف مطلوب' USING ERRCODE = 'P0001';
  END IF;
  IF v_local !~ '^[a-z0-9._-]{3,32}$' THEN
    RAISE EXCEPTION 'USERNAME_INVALID: اسم المستخدم 3-32 حرفًا إنجليزيًا صغيرًا أو أرقامًا أو . _ -'
      USING ERRCODE = 'P0001';
  END IF;
  IF length(coalesce(p_password, '')) < 6 THEN
    RAISE EXCEPTION 'PASSWORD_TOO_SHORT: كلمة المرور 6 أحرف على الأقل' USING ERRCODE = 'P0001';
  END IF;

  -- المخزن: من عضوية الفاعل، والوسيط يجب أن يطابقها
  SELECT m.warehouse_id INTO v_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor AND m.status = 'active'
   LIMIT 1;
  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'NO_WAREHOUSE: الفاعل بلا مخزن في هذا الحساب' USING ERRCODE = '42501';
  END IF;
  IF p_warehouse IS NOT NULL AND p_warehouse <> v_wh THEN
    RAISE EXCEPTION 'WAREHOUSE_MISMATCH: لا يمكن إضافة موظف لمخزن آخر' USING ERRCODE = '42501';
  END IF;

  -- اسم المستخدم فريد عبر القاعدة (البريد المشتق هو المفتاح)
  v_email := 'u_' || v_local || '@staff.slamtak.local';
  IF EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = v_email) THEN
    RAISE EXCEPTION 'USERNAME_TAKEN: اسم المستخدم مستخدم بالفعل' USING ERRCODE = 'P0001';
  END IF;

  -- كلمة المرور: bcrypt إن توفر pgcrypto، وإلا علامة أن المصدر auth.users
  BEGIN
    EXECUTE 'SELECT crypt($1, gen_salt(''bf''))' INTO v_hash USING p_password;
  EXCEPTION WHEN others THEN
    v_hash := 'managed-by-auth';
  END;

  v_user_meta := jsonb_build_object(
    'username',    v_local,
    'full_name',   v_name,
    'tenant_id',   v_tenant,
    'warehouse_id', v_wh
  );

  -- صف المصادقة: الاسم نفسه في auth.users وpublic.users
  IF to_regclass('auth.users') IS NOT NULL THEN
    BEGIN
      EXECUTE 'INSERT INTO auth.users
                 (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
                  created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
               VALUES ($1, $2, $3, $4, $5, $6, now(), now(), now(), $7, $8)'
        USING v_user,
              '00000000-0000-0000-0000-000000000000'::uuid,
              'authenticated', 'authenticated', v_email, v_hash, v_app_meta, v_user_meta;
    EXCEPTION
      WHEN unique_violation THEN
        RAISE EXCEPTION 'USERNAME_TAKEN: اسم المستخدم مستخدم بالفعل' USING ERRCODE = 'P0001';
      WHEN others THEN
        RAISE EXCEPTION 'AUTH_USER_CREATE_FAILED: %', SQLERRM USING ERRCODE = 'P0001';
    END;

    IF to_regclass('auth.identities') IS NOT NULL THEN
      EXECUTE 'INSERT INTO auth.identities
                 (id, provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
               VALUES (gen_random_uuid(), $1, $2, $3, $4, now(), now(), now())'
        USING v_user::text, v_user,
              jsonb_build_object('sub', v_user::text, 'email', v_email, 'email_verified', true),
              'email';
    END IF;
  END IF;

  INSERT INTO users (id, email, full_name, password_hash)
  VALUES (v_user, v_email, v_name, v_hash);

  INSERT INTO tenant_memberships (tenant_id, user_id, warehouse_id, status, invited_by, joined_at)
  VALUES (v_tenant, v_user, v_wh, 'active', v_actor, now());

  PERFORM app.team_apply_access(v_tenant, v_user, v_role, coalesce(p_permissions, '{}'::jsonb));

  PERFORM app.team_write_audit(
    v_tenant, v_actor, 'team.member.created', 'user', v_user, NULL,
    jsonb_build_object('email', v_email, 'full_name', v_name, 'role', v_role,
                       'permissions', coalesce(p_permissions, '{}'::jsonb)));

  RETURN jsonb_build_object(
    'ok',       true,
    'user_id',  v_user,
    'username', v_local,
    'email',    v_email,
    'warehouse_id', v_wh);
END $$;

REVOKE ALL ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) TO slamtak_app;

-- الدخول باسم المستخدم يعمل قبل المصادقة: anon/authenticated في Supabase
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    GRANT EXECUTE ON FUNCTION public.employee_login_email(text) TO anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.employee_login_email(text) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.employee_login_email(text) IS
  'يحوّل اسم المستخدم إلى بريده الداخلي u_<username>@staff.slamtak.local، أو NULL إن لم يوجد.';
COMMENT ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) IS
  'ينشئ موظفًا (auth + users + عضوية + دور) لنفس مخزن الفاعل، بصلاحية إضافة موظف.';
