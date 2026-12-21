-- ============================================================================
-- 0027 — employee_create: confirmed_at مولَّد في auth.users الحقيقي
--
-- مخطط Supabase الفعلي (00000000000001-auth-schema.sql في supabase/postgres،
-- وإصدارات GoTrue الحديثة) يعرّف:
--   confirmed_at timestamptz GENERATED ALWAYS AS
--     (LEAST(email_confirmed_at, phone_confirmed_at)) STORED
-- فإدراج قيمة فيه يفشل: cannot insert a non-DEFAULT value into column
-- "confirmed_at". الهجرة 0026 كانت تُدرجه دائمًا.
--
-- الإصلاح: تُفحص صفة التوليد (pg_attribute.attgenerated) لعمود confirmed_at:
--   * مولَّد → يُحذف من قائمة الإدراج (تُضبط قيمته من email_confirmed_at).
--   * عمود عادي (نسخ أقدم) → يُدرج now() كما كان.
--   * غير موجود → يُحذف من الإدراج.
-- لا يتغيّر شيء آخر من 0026.
-- ============================================================================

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
    GRANT EXECUTE ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.employee_create(uuid, text, text, text, text, jsonb) IS
  'ينشئ موظفًا (auth + users + عضوية + دور) لنفس مخزن الفاعل، ويتحقق من شكل مخطط auth وامتياز الإدراج قبل الكتابة.';
