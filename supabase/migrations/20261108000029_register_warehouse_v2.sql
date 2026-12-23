-- ============================================================================
-- 0029 — register_warehouse_v2 على مخطط 20261108
--
-- المشكلة: شاشة إنشاء المخزن (/register و/register/store) تنادي
-- register_warehouse_v2 بعد إنشاء حساب Supabase Auth، والدالة غير موجودة في
-- مخطط 20261108، فينشأ حساب بلا مستأجر ولا مخزن ولا عضوية ولا دور، ولا يستطيع
-- المستخدم فتح لوحة التحكم.
--
-- القرار:
--   1) الدالة SECURITY DEFINER ومحروسة: تتطلب جلسة مستخدم صالحة (app.user_id
--      من JWT الذي تحقق منه الخادم)، وترفض إنشاء مخزن ثانٍ لحساب عضو بالفعل
--      (ADR-025: حساب واحد = مخزن واحد).
--   2) تنشئ في معاملة واحدة: tenants + tenant_settings + warehouses +
--      storage_locations (الموقع الافتراضي) + users (صف الملف الشخصي) +
--      tenant_memberships + الأدوار العشرة عبر app.seed_tenant_roles + إسناد
--      دور owner للمستخدم. فشل أي خطوة يلغي الكل.
--   3) البريد والاسم من auth.users (أو من JWT عند غياب صف auth)، والاسم
--      المخزّن في warehouses يأتي من p_name، والمحافظة والتليفون وبصمة كلمة مرور
--      المدير تُحفظ في tenant_settings.settings (لا عمود لها في هذا المخطط).
--   4) تُحدَّث raw_app_meta_data وraw_user_meta_data في auth.users بالحساب
--      والمخزن حتى تحمل جلسات الدخول التالية tenant_id في الـJWT.
--   5) لا يُلمس أي صف قائم لحساب آخر، والبريد المكرر لحساب مختلف يُرفض.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.register_warehouse_v2(
  p_name        text,
  p_phone       text DEFAULT '',
  p_governorate text DEFAULT '',
  p_admin_hash  text DEFAULT ''
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user    uuid := app.current_user_id();
  v_name    text := btrim(coalesce(p_name, ''));
  v_phone   text := nullif(regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g'), '');
  v_gov     text := nullif(btrim(coalesce(p_governorate, '')), '');
  v_hash    text := nullif(btrim(coalesce(p_admin_hash, '')), '');
  v_email   text;
  v_full    text;
  v_tenant  uuid := gen_random_uuid();
  v_wh      uuid := gen_random_uuid();
  v_loc     uuid := gen_random_uuid();
  v_slug    text;
  v_role    uuid;
  v_claims  jsonb;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'AUTH_REQUIRED: إنشاء المخزن يتطلب جلسة مستخدم' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN
    RAISE EXCEPTION 'NAME_REQUIRED: اسم المخزن إلزامي' USING ERRCODE = '23514';
  END IF;
  IF char_length(v_name) > 120 THEN
    RAISE EXCEPTION 'NAME_TOO_LONG: اسم المخزن 120 حرفًا كحد أقصى' USING ERRCODE = '23514';
  END IF;
  IF v_phone IS NOT NULL AND char_length(v_phone) > 20 THEN
    RAISE EXCEPTION 'PHONE_INVALID: رقم التليفون غير صالح' USING ERRCODE = '23514';
  END IF;
  IF v_hash IS NOT NULL AND char_length(v_hash) > 200 THEN
    RAISE EXCEPTION 'HASH_INVALID: بصمة كلمة المرور غير صالحة' USING ERRCODE = '23514';
  END IF;

  -- الهوية من صف المصادقة إن وُجد، وإلا من ادعاءات الـJWT التي تحقق منها الخادم
  IF to_regclass('auth.users') IS NOT NULL THEN
    BEGIN
      EXECUTE $q$
        SELECT nullif(btrim(email), ''),
               nullif(btrim(coalesce(raw_user_meta_data ->> 'full_name',
                                     raw_user_meta_data ->> 'warehouse_name')), '')
          FROM auth.users WHERE id = $1
      $q$ INTO v_email, v_full USING v_user;
    EXCEPTION WHEN others THEN
      v_email := NULL;
      v_full  := NULL;
    END;
  END IF;
  IF v_email IS NULL OR v_full IS NULL THEN
    BEGIN
      v_claims := nullif(btrim(current_setting('request.jwt.claims', true)), '')::jsonb;
    EXCEPTION WHEN others THEN
      v_claims := NULL;
    END;
    IF v_email IS NULL THEN
      v_email := nullif(btrim(coalesce(v_claims ->> 'email', '')), '');
    END IF;
    IF v_full IS NULL THEN
      v_full := nullif(btrim(coalesce(v_claims -> 'user_metadata' ->> 'full_name',
                                      v_claims -> 'user_metadata' ->> 'warehouse_name',
                                      v_claims ->> 'email', '')), '');
    END IF;
  END IF;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'EMAIL_REQUIRED: بريد الحساب غير معروف' USING ERRCODE = '23514';
  END IF;
  v_email := lower(v_email);
  v_full  := coalesce(v_full, v_name);

  -- حساب واحد = مخزن واحد: لا مخزن ثانٍ لعضو قائم
  IF EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.user_id = v_user) THEN
    RAISE EXCEPTION 'ALREADY_MEMBER: لهذا الحساب مخزن بالفعل' USING ERRCODE = '23505';
  END IF;

  -- البريد لا يُربط بحساب آخر
  IF EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = v_email AND u.id <> v_user) THEN
    RAISE EXCEPTION 'EMAIL_TAKEN: البريد الإلكتروني مستخدم بحساب آخر' USING ERRCODE = '23505';
  END IF;

  -- رمز الحساب: مشتق من المعرّف (فريد وآمن ضد التكرار)
  v_slug := 'store-' || substr(replace(v_tenant::text, '-', ''), 1, 12);

  INSERT INTO tenants (id, slug, name, status, plan_code, trial_ends_at)
  VALUES (v_tenant, v_slug, v_name, 'trial', 'free', now() + interval '14 days');

  INSERT INTO tenant_settings (tenant_id, settings)
  VALUES (
    v_tenant,
    jsonb_strip_nulls(jsonb_build_object(
      'warehouse_name',      v_name,
      'phone',               v_phone,
      'governorate',         v_gov,
      'admin_password_hash', v_hash
    ))
  );

  INSERT INTO warehouses (tenant_id, id, code, name, address)
  VALUES (v_tenant, v_wh, 'MAIN', v_name, v_gov);

  INSERT INTO storage_locations (tenant_id, id, warehouse_id, code, name, is_default)
  VALUES (v_tenant, v_loc, v_wh, 'MAIN', 'الموقع الافتراضي', true);

  -- الملف الشخصي: نفس معرّف حساب المصادقة (لا كتابة فوق صف قائم)
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = v_user) THEN
    UPDATE users
       SET email      = v_email,
           full_name  = coalesce(nullif(btrim(full_name), ''), v_full),
           phone      = coalesce(phone, v_phone),
           updated_at = now()
     WHERE id = v_user;
  ELSE
    INSERT INTO users (id, email, full_name, password_hash, phone)
    VALUES (v_user, v_email, v_full, 'managed-by-auth', v_phone);
  END IF;

  INSERT INTO tenant_memberships (tenant_id, user_id, warehouse_id, status, invited_by, joined_at)
  VALUES (v_tenant, v_user, v_wh, 'active', NULL, now());

  -- دور المالك أولًا (حتى يجيز حارس app.seed_tenant_roles تزويد بقية الأدوار
  -- لمالك الحساب الجديد)، ثم تزويد الأدوار العشرة وصلاحياتها.
  INSERT INTO roles (tenant_id, code, name, is_system)
  VALUES (v_tenant, 'owner', 'المالك', true)
  RETURNING id INTO v_role;

  INSERT INTO user_roles (tenant_id, user_id, role_id, granted_by)
  VALUES (v_tenant, v_user, v_role, NULL);

  PERFORM app.seed_tenant_roles(v_tenant);

  -- اشتراك تجريبي على الخطة المجانية إن كانت الخطة مسجّلة في platform.plans
  IF to_regclass('platform.plans') IS NOT NULL
     AND EXISTS (SELECT 1 FROM platform.plans WHERE code = 'free') THEN
    INSERT INTO platform.subscriptions (tenant_id, plan_code, status, starts_at)
    VALUES (v_tenant, 'free', 'trialing', now());
  END IF;

  -- ادعاءات الجلسات التالية: tenant_id/warehouse_id في app_metadata (الأكثر أمانًا)
  IF to_regclass('auth.users') IS NOT NULL THEN
    BEGIN
      EXECUTE $q$
        UPDATE auth.users
           SET raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || $2::jsonb,
               raw_app_meta_data  = coalesce(raw_app_meta_data, '{}'::jsonb) || $2::jsonb,
               updated_at = now()
         WHERE id = $1
      $q$ USING v_user, jsonb_build_object('tenant_id', v_tenant, 'warehouse_id', v_wh, 'warehouse_name', v_name);
    EXCEPTION WHEN others THEN
      NULL; -- تحديث الميتاداتا مساعد؛ لا يُفشل إنشاء المخزن
    END;
  END IF;

  PERFORM app.team_write_audit(
    v_tenant, v_user, 'warehouse.registered', 'warehouse', v_wh, NULL,
    jsonb_build_object('name', v_name, 'phone', v_phone, 'governorate', v_gov, 'slug', v_slug)
  );

  RETURN jsonb_build_object(
    'ok',             true,
    'tenant_id',      v_tenant,
    'warehouse_id',   v_wh,
    'location_id',    v_loc,
    'name',           v_name,
    'slug',           v_slug,
    'warehouse_code', 'MAIN'
  );
END $$;

REVOKE ALL ON FUNCTION public.register_warehouse_v2(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_warehouse_v2(text, text, text, text) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.register_warehouse_v2(text, text, text, text) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.register_warehouse_v2(text, text, text, text) IS
  'ينشئ مخزنًا مستقلًا (مستأجر + مخزن + موقع افتراضي + عضوية + دور المالك) لحساب المصادقة الحالي، مرة واحدة فقط.';
