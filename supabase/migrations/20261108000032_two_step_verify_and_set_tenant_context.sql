-- ============================================================================
-- 0032 — two_step_verify وset_tenant_context على مخطط 20261108
--
-- المشكلة الأولى: /login يتحقق من كلمة مرور المدير عبر rpc('two_step_verify')،
-- والدالة موجودة في هجرات 20261103 القديمة فقط ولا تصلح لمخطط 20261108
-- (تقرأ profiles وuser_warehouses وmanager_password_hash). فيفشل الدخول بعد
-- الخطوة الأولى.
--
-- الحل على المخطط الفعلي:
--   * العضو والدور من tenant_memberships وuser_roles، والبريد من users.
--   * البصمات تُخزَّن في tenant_settings.settings (لا أعمدة جديدة):
--       - admin_password_hash: كلمة مرور المدير (يكتبها register_warehouse_v2
--         ببصمة SHA-256 base64url التي يحسبها المتصفح).
--       - staff_password_hashes[user_id]: بصمة كلمة مرور الموظف، يكتبها
--         employee_create أدناه بنفس الصيغة.
--   * تُقبل بصمة المدير أو بصمة الموظف (كما في السلوك السابق للواجهة
--     «كلمة مرور المدير أو الموظف»).
--   * حساب بلا أي بصمة مسجلة بعد (مستأجر قديم/بذرة محلية) يُقبل مرة بوصفه
--     تهيئة أولى initialized=true، كما كان في الدالة القديمة، ويُسجَّل في التدقيق.
--   * الحراسة: جلسة صالحة، عضوية نشطة (الموقوف يُرفض suspended)، حد 5 محاولات
--     فاشلة في 10 دقائق (rate_limited)، والنجاح والفشل يُكتبان في audit_logs.
--   * تعيد {granted, role, tenant_id, warehouse_id, initialized} أو
--     {granted:false, reason}.
--
-- المشكلة الثانية: verifySession ولوحة الموظف تناديان rpc('set_tenant_context')
-- فترد PostgREST بـ404. في PostgREST السياق يُقرأ من ادعاءات الـJWT في كل طلب
-- (app.set_request_context)، فلا يمكن لدالة أن تغيّر سياق الطلبات التالية.
-- لذلك الدالة تتحقق فقط: الجلسة صالحة، والمستأجر المطلوب يطابق ادعاء التوكن إن
-- وُجد، وللفاعل عضوية نشطة ودور فيه، ثم تعيد السياق الفعلي بلا كتابة.
--
-- الأمان: الدوال SECURITY DEFINER، والفاعل من app.current_user_id() لا من وسيط.
-- ============================================================================

-- ------------------------------------------------ 1) الخطوة الثانية للدخول
CREATE OR REPLACE FUNCTION public.two_step_verify(p_password text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user     uuid := app.current_user_id();
  v_claim_t  uuid := app.current_tenant_id();
  v_hash     text := btrim(coalesce(p_password, ''));
  v_tenant   uuid;
  v_wh       uuid;
  v_status   text;
  v_role     text;
  v_active   boolean;
  v_admin_h  text;
  v_staff_h  text;
  v_any_hash boolean := false;
  v_match    boolean := false;
  v_attempts int := 0;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'no_session');
  END IF;

  -- العضوية: داخل مستأجر الادعاء إن وُجد، وإلا أول عضوية للحساب
  -- (بلا شرط status حتى نميّز الموقوف عن غير العضو).
  SELECT m.tenant_id, m.warehouse_id, m.status
    INTO v_tenant, v_wh, v_status
    FROM tenant_memberships m
   WHERE m.user_id = v_user
     AND (v_claim_t IS NULL OR m.tenant_id = v_claim_t)
   ORDER BY m.created_at, m.id
   LIMIT 1;

  IF v_tenant IS NULL THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'no_membership');
  END IF;

  SELECT coalesce(u.is_active, true) INTO v_active FROM users u WHERE u.id = v_user;
  IF NOT FOUND THEN
    v_active := true;
  END IF;

  IF v_status <> 'active' OR NOT v_active THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'suspended', 'tenant_id', v_tenant);
  END IF;

  IF v_hash = '' OR char_length(v_hash) < 6 OR char_length(v_hash) > 200 THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'invalid_password', 'tenant_id', v_tenant);
  END IF;

  SELECT r.code INTO v_role
    FROM user_roles ur
    JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
   WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
   ORDER BY r.code
   LIMIT 1;

  -- حد المحاولات: 5 محاولات فاشلة خلال 10 دقائق
  SELECT count(*) INTO v_attempts
    FROM audit_logs al
   WHERE al.tenant_id = v_tenant
     AND al.actor_user_id = v_user
     AND al.action = 'two_step_failed'
     AND al.created_at > now() - interval '10 minutes';
  IF v_attempts >= 5 THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'rate_limited', 'tenant_id', v_tenant);
  END IF;

  SELECT nullif(btrim(coalesce(ts.settings ->> 'admin_password_hash', '')), ''),
         nullif(btrim(coalesce(ts.settings -> 'staff_password_hashes' ->> v_user::text, '')), '')
    INTO v_admin_h, v_staff_h
    FROM tenant_settings ts
   WHERE ts.tenant_id = v_tenant;

  v_any_hash := (v_admin_h IS NOT NULL AND v_admin_h <> '')
             OR (v_staff_h IS NOT NULL AND v_staff_h <> '');
  v_match := (v_admin_h IS NOT NULL AND v_admin_h = v_hash)
          OR (v_staff_h IS NOT NULL AND v_staff_h = v_hash);

  IF v_any_hash AND NOT v_match THEN
    PERFORM app.team_write_audit(
      v_tenant, v_user, 'two_step_failed', 'auth_sessions', v_user, NULL,
      jsonb_build_object('reason', 'wrong_password')
    );
    RETURN jsonb_build_object('granted', false, 'reason', 'wrong_password', 'tenant_id', v_tenant);
  END IF;

  -- نجاح: مطابقة بصمة، أو تهيئة أولى لحساب بلا بصمة ثانية مسجلة
  PERFORM app.team_write_audit(
    v_tenant, v_user, 'two_step_success', 'auth_sessions', v_user, NULL,
    jsonb_build_object('initialized', NOT coalesce(v_match, false), 'role', v_role)
  );

  RETURN jsonb_build_object(
    'granted',     true,
    'role',        coalesce(v_role, 'employee'),
    'tenant_id',   v_tenant,
    'warehouse_id', v_wh,
    'initialized', NOT coalesce(v_match, false));
END $$;

REVOKE ALL ON FUNCTION public.two_step_verify(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.two_step_verify(text) TO slamtak_app;

-- ------------------------------------------------ 2) التحقق من سياق المستأجر
-- المعامل باسم tenant_id لأن الواجهة ترسل { tenant_id: ... }.
CREATE OR REPLACE FUNCTION public.set_tenant_context(tenant_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user   uuid := app.current_user_id();
  v_claim  uuid := app.current_tenant_id();
  v_tenant uuid := tenant_id;
  v_wh     uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'جلسة غير صالحة' USING ERRCODE = '42501';
  END IF;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'معرّف المستأجر مطلوب' USING ERRCODE = '22004';
  END IF;
  IF v_claim IS NOT NULL AND v_claim <> v_tenant THEN
    RAISE EXCEPTION 'TENANT_MISMATCH: لا يمكن تبديل سياق المستأجر' USING ERRCODE = '42501';
  END IF;

  SELECT m.warehouse_id INTO v_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant
     AND m.user_id = v_user
     AND m.status = 'active'
     AND EXISTS (
       SELECT 1 FROM user_roles ur
        WHERE ur.tenant_id = m.tenant_id AND ur.user_id = v_user
     )
   LIMIT 1;

  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'لا عضوية نشطة بهذا المستأجر' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'ok',           true,
    'tenant_id',    v_tenant,
    'warehouse_id', v_wh,
    'source',       'jwt');
END $$;

REVOKE ALL ON FUNCTION public.set_tenant_context(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_tenant_context(uuid) TO slamtak_app;

-- ------------------------------- 3) employee_create يحفظ بصمة كلمة مرور الموظف
-- نفس جسم 0027 مع إضافة كتابة staff_password_hashes[user_id] في tenant_settings.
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
  v_sec_hash text;
  v_app_meta jsonb := jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'));
  v_user_meta jsonb;
  v_role    text := nullif(btrim(coalesce(p_role_name, '')), '');
  v_missing text[];
  v_email_gen "char";
  v_confirmed_gen "char";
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
    -- 1) المخطط كما هو متوقع (وإلا رسالة صريحة بدل خطأ عمود غامض)
    SELECT array_agg(c) INTO v_missing
      FROM unnest(ARRAY['id', 'instance_id', 'aud', 'role', 'email', 'encrypted_password',
                        'email_confirmed_at', 'confirmed_at', 'created_at', 'updated_at',
                        'raw_app_meta_data', 'raw_user_meta_data']) AS c
     WHERE NOT EXISTS (
       SELECT 1 FROM information_schema.columns ic
        WHERE ic.table_schema = 'auth' AND ic.table_name = 'users' AND ic.column_name = c
     );
    IF v_missing IS NOT NULL THEN
      RAISE EXCEPTION 'AUTH_SCHEMA_UNEXPECTED: أعمدة ناقصة في auth.users: %',
        array_to_string(v_missing, ', ') USING ERRCODE = 'P0001';
    END IF;

    -- 2) الامتياز قبل المحاولة
    IF NOT has_table_privilege('auth.users', 'INSERT') THEN
      RAISE EXCEPTION 'AUTH_INSERT_DENIED: دور الدالة لا يملك INSERT على auth.users'
        USING ERRCODE = '42501',
              HINT = 'شغّل الهجرة بدور يملك الإدراج، أو أنشئ الحساب عبر Edge Function بمفتاح service_role.';
    END IF;

    -- confirmed_at: مولَّد في Supabase الحديث (LEAST(email_confirmed_at,
    -- phone_confirmed_at)) فلا يُمرَّر؛ عمود عادي في النسخ الأقدم فيُمرَّر.
    SELECT a.attgenerated INTO v_confirmed_gen
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'auth' AND c.relname = 'users'
       AND a.attname = 'confirmed_at' AND a.attnum > 0 AND NOT a.attisdropped;

    BEGIN
      IF FOUND AND v_confirmed_gen = '' THEN
        EXECUTE 'INSERT INTO auth.users
                   (id, instance_id, aud, role, email, encrypted_password,
                    email_confirmed_at, confirmed_at, created_at, updated_at,
                    raw_app_meta_data, raw_user_meta_data)
                 VALUES ($1, $2, $3, $4, $5, $6, now(), now(), now(), now(), $7, $8)'
          USING v_user,
                '00000000-0000-0000-0000-000000000000'::uuid,
                'authenticated', 'authenticated', v_email, v_hash, v_app_meta, v_user_meta;
      ELSE
        EXECUTE 'INSERT INTO auth.users
                   (id, instance_id, aud, role, email, encrypted_password,
                    email_confirmed_at, created_at, updated_at,
                    raw_app_meta_data, raw_user_meta_data)
                 VALUES ($1, $2, $3, $4, $5, $6, now(), now(), now(), $7, $8)'
          USING v_user,
                '00000000-0000-0000-0000-000000000000'::uuid,
                'authenticated', 'authenticated', v_email, v_hash, v_app_meta, v_user_meta;
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        RAISE EXCEPTION 'USERNAME_TAKEN: اسم المستخدم مستخدم بالفعل' USING ERRCODE = 'P0001';
      WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'AUTH_INSERT_DENIED: %', SQLERRM USING ERRCODE = '42501';
      WHEN others THEN
        -- غالبًا trigger على auth.users: نذكر ذلك صراحةً مع نص الخطأ
        RAISE EXCEPTION 'AUTH_USER_CREATE_FAILED: %', SQLERRM USING ERRCODE = 'P0001';
    END;

    IF to_regclass('auth.identities') IS NOT NULL THEN
      SELECT array_agg(c) INTO v_missing
        FROM unnest(ARRAY['id', 'provider_id', 'user_id', 'identity_data', 'provider',
                          'last_sign_in_at', 'created_at', 'updated_at']) AS c
       WHERE NOT EXISTS (
         SELECT 1 FROM information_schema.columns ic
          WHERE ic.table_schema = 'auth' AND ic.table_name = 'identities' AND ic.column_name = c
       );
      IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'AUTH_SCHEMA_UNEXPECTED: أعمدة ناقصة في auth.identities: %',
          array_to_string(v_missing, ', ') USING ERRCODE = 'P0001';
      END IF;

      IF NOT has_table_privilege('auth.identities', 'INSERT') THEN
        RAISE EXCEPTION 'AUTH_INSERT_DENIED: دور الدالة لا يملك INSERT على auth.identities'
          USING ERRCODE = '42501';
      END IF;

      -- عمود email في auth.identities: مولَّد في Supabase الحالي (لا يُمرَّر)،
      -- وغير موجود في نسخ أقدم. يُمرَّر فقط إن كان عمودًا عاديًا.
      SELECT a.attgenerated INTO v_email_gen
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'auth' AND c.relname = 'identities'
         AND a.attname = 'email' AND a.attnum > 0 AND NOT a.attisdropped;

      IF FOUND AND v_email_gen = '' THEN
        EXECUTE 'INSERT INTO auth.identities
                   (id, provider_id, user_id, identity_data, provider,
                    last_sign_in_at, created_at, updated_at, email)
                 VALUES (gen_random_uuid(), $1, $2, $3, $4, now(), now(), now(), $5)'
          USING v_user::text, v_user,
                jsonb_build_object('sub', v_user::text, 'email', v_email, 'email_verified', true),
                'email', v_email;
      ELSE
        EXECUTE 'INSERT INTO auth.identities
                   (id, provider_id, user_id, identity_data, provider,
                    last_sign_in_at, created_at, updated_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, $4, now(), now(), now())'
          USING v_user::text, v_user,
                jsonb_build_object('sub', v_user::text, 'email', v_email, 'email_verified', true),
                'email';
      END IF;
    END IF;
  END IF;

  INSERT INTO users (id, email, full_name, password_hash)
  VALUES (v_user, v_email, v_name, v_hash);

  INSERT INTO tenant_memberships (tenant_id, user_id, warehouse_id, status, invited_by, joined_at)
  VALUES (v_tenant, v_user, v_wh, 'active', v_actor, now());

  PERFORM app.team_apply_access(v_tenant, v_user, v_role, coalesce(p_permissions, '{}'::jsonb));

  -- بصمة الخطوة الثانية للموظف (نفس صيغة sha256b64url في المتصفح) في إعدادات
  -- الحساب. sha256 المدمج في PostgreSQL، فلا اعتماد على مخطط extensions.
  BEGIN
    v_sec_hash := replace(replace(replace(
      encode(sha256(convert_to(p_password, 'UTF8')), 'base64'), '+', '-'), '/', '_'), '=', '');
    INSERT INTO tenant_settings (tenant_id, settings)
    VALUES (v_tenant, jsonb_build_object('staff_password_hashes', jsonb_build_object(v_user::text, v_sec_hash)))
    ON CONFLICT (tenant_id) DO UPDATE
       SET settings = coalesce(tenant_settings.settings, '{}'::jsonb)
                      || jsonb_build_object(
                           'staff_password_hashes',
                           coalesce(tenant_settings.settings -> 'staff_password_hashes', '{}'::jsonb)
                           || jsonb_build_object(v_user::text, v_sec_hash)),
           updated_at = now();
  EXCEPTION WHEN others THEN
    v_sec_hash := NULL; -- فشل حفظ بصمة الخطوة الثانية لا يُفشل إنشاء الموظف
  END;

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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.two_step_verify(text) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.set_tenant_context(uuid) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.two_step_verify(text) IS
  'الخطوة الثانية للدخول على مخطط 20261108: بصمة مدير المخزن أو بصمة الموظف من tenant_settings، مع حد محاولات وتدقيق.';
COMMENT ON FUNCTION public.set_tenant_context(uuid) IS
  'تتحقق من أن المستأجر المطلوب يطابق ادعاء التوكن وللفاعل عضوية نشطة ودور فيه، وتعيد السياق الفعلي بلا كتابة.';
COMMENT ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) IS
  'ينشئ موظفًا (auth + users + عضوية + دور) لنفس مخزن الفاعل، ويحفظ بصمة كلمة مروره للخطوة الثانية.';
