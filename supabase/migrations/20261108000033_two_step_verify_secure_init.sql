-- ============================================================================
-- 0033 — إغلاق ثغرة two_step_verify: لا قبول لأي كلمة مرور بلا بصمة مسجلة
--
-- الثغرة في 0032: الحساب الذي لا توجد له بصمة ثانية مسجلة كان two_step_verify
-- يعيد granted=true مع initialized=true لأي كلمة مرور، ولا يحفظ البصمة. فتبقى
-- الخطوة الثانية بلا عامل حقيقي للحسابات القديمة/البذرية.
--
-- الإصلاح: مسار تهيئة آمن مرة واحدة فقط:
--   * إذا لم توجد بصمة مسجلة للحساب (admin_password_hash لصاحب دور owner،
--     أو staff_password_hashes[user_id] لغيره) تُحفظ بصمة كلمة المرور المُرسلة
--     نفسها في tenant_settings (هي بصمة SHA-256 base64url التي يحسبها المتصفح)،
--     ويُسجَّل two_step_initialized في التدقيق، وتُعاد granted=true initialized=true.
--   * أي نداء تالٍ يقارن مع البصمة المحفوظة؛ فكلمة مرور أخرى تُرفض wrong_password.
--   * إذا كانت هناك بصمة مدير مخزن أو بصمة الموظف المحفوظة، يجب المطابقة
--     (كما في 0032: بصمة المدير أو بصمة الموظف).
--   * الصيغة المقبولة للبصمة: sha256 base64url بطول 43 حرفًا ([A-Za-z0-9_-]).
--   * قراءة tenant_settings تتم مع INSERT ... ON CONFLICT DO NOTHING ثم SELECT
--     ... FOR UPDATE لتسلسل محاولات التهيئة المتزامنة: لا يمكن لمحاولتين
--     متزامنتين تسجيل بصمتين.
--   * بقية الحراسة كما في 0032: جلسة وعضوية نشطة وحد 5 محاولات فاشلة/10 دقائق.
--
-- ملاحظة: صاحب دور owner يهيّئ admin_password_hash، وغيره يهيّئ بصمته الخاصة
-- في staff_password_hashes، فلا تهيئة حساب تمنح أو تمسح بصمة حساب آخر.
-- ============================================================================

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
  v_is_owner boolean := false;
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

  -- بصمة SHA-256 base64url (43 حرفًا) فقط
  IF v_hash !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN jsonb_build_object('granted', false, 'reason', 'invalid_password', 'tenant_id', v_tenant);
  END IF;

  SELECT r.code INTO v_role
    FROM user_roles ur
    JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
   WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
   ORDER BY r.code
   LIMIT 1;

  v_is_owner := EXISTS (
    SELECT 1
      FROM user_roles ur
      JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
     WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user AND r.code = 'owner'
  );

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

  -- قفل صف الإعدادات لتسلسل محاولات التهيئة المتزامنة
  INSERT INTO tenant_settings (tenant_id) VALUES (v_tenant)
  ON CONFLICT (tenant_id) DO NOTHING;

  SELECT nullif(btrim(coalesce(ts.settings ->> 'admin_password_hash', '')), ''),
         nullif(btrim(coalesce(ts.settings -> 'staff_password_hashes' ->> v_user::text, '')), '')
    INTO v_admin_h, v_staff_h
    FROM tenant_settings ts
   WHERE ts.tenant_id = v_tenant
     FOR UPDATE;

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

  -- لا بصمة مسجلة لهذا الحساب: تهيئة آمنة تحفظ البصمة المُرسلة نفسها.
  -- صاحب دور owner يهيّئ بصمة المدير، وغيره يهيّئ بصمته الخاصة فقط.
  IF NOT v_any_hash THEN
    IF v_is_owner THEN
      UPDATE tenant_settings
         SET settings = coalesce(settings, '{}'::jsonb)
                        || jsonb_build_object('admin_password_hash', v_hash),
             updated_at = now()
       WHERE tenant_id = v_tenant;
    ELSE
      UPDATE tenant_settings
         SET settings = coalesce(settings, '{}'::jsonb)
                        || jsonb_build_object(
                             'staff_password_hashes',
                             coalesce(settings -> 'staff_password_hashes', '{}'::jsonb)
                             || jsonb_build_object(v_user::text, v_hash)),
             updated_at = now()
       WHERE tenant_id = v_tenant;
    END IF;

    PERFORM app.team_write_audit(
      v_tenant, v_user, 'two_step_initialized', 'auth_sessions', v_user, NULL,
      jsonb_build_object('factor', CASE WHEN v_is_owner THEN 'admin' ELSE 'staff' END,
                         'role', v_role)
    );

    RETURN jsonb_build_object(
      'granted',     true,
      'role',        coalesce(v_role, 'employee'),
      'tenant_id',   v_tenant,
      'warehouse_id', v_wh,
      'initialized', true,
      'factor',      CASE WHEN v_is_owner THEN 'admin' ELSE 'staff' END);
  END IF;

  -- نجاح بالمطابقة
  PERFORM app.team_write_audit(
    v_tenant, v_user, 'two_step_success', 'auth_sessions', v_user, NULL,
    jsonb_build_object('initialized', false, 'role', v_role)
  );

  RETURN jsonb_build_object(
    'granted',     true,
    'role',        coalesce(v_role, 'employee'),
    'tenant_id',   v_tenant,
    'warehouse_id', v_wh,
    'initialized', false);
END $$;

REVOKE ALL ON FUNCTION public.two_step_verify(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.two_step_verify(text) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.two_step_verify(text) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.two_step_verify(text) IS
  'الخطوة الثانية للدخول على مخطط 20261108: تطابق بصمة المدير أو الموظف؛ الحساب بلا بصمة يمر بتهيئة تحفظ بصمة كلمة المرور المُرسلة مرة واحدة فقط.';
