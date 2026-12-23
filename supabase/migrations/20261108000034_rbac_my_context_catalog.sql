-- ============================================================================
-- 0034 — rbac_my_context وrbac_catalog على مخطط 20261108
--
-- المشكلة: super-admin.js وemployee-permissions.js يناديان rbac_my_context
-- وrbac_catalog، وكلتاهما غير موجودة في مخطط 20261108 (الموجود في هجرات
-- 20261029 القديمة يقرأ profiles وpermissions(category,name_ar,is_enforced)).
--
-- الحل على الجداول الفعلية:
--   * public.rbac_my_context() تعيد سياق الفاعل من tenant_memberships وuser_roles
--     وroles وrole_permissions وuser_permission_overrides:
--       authenticated, user_id, email, full_name, tenant_id, warehouse_id,
--       membership_status, role (رمز الدور الأول), role_code, role_name (الاسم
--       العربي), roles (رموز كل الأدوار), is_owner, full, can_manage_users,
--       can_manage_employees, permissions (كائن {code:true} للصلاحيات الفعلية),
--       denied (قائمة صلاحيات deny).
--     effective = صلاحيات الأدوار + منح allow المباشر − أي صلاحية عليها deny
--     (كما في app.has_permission وrbac_member_get). العضوية غير النشطة بلا
--     صلاحيات. المستأجر من ادعاء التوكن (app.current_tenant_id) وإلا أول عضوية.
--   * public.rbac_catalog() تعيد مصفوفة JSON مسطحة من permissions(code,module,
--     description) بصيغة {name,name_ar,label,description,module,action,
--     is_dangerous,enforced} — وهي الصيغة التي يقرأها employee-permissions.js
--     (p.name وp.name_ar وp.description). تُستبعد صلاحيات module='platform'
--     لأنها لا تُمنح لأدوار المخزن.
--   * بلا جلسة: rbac_my_context → {authenticated:false}، وrbac_catalog → [].
--
-- الأمان: كلتاهما SECURITY DEFINER للقراءة المحروسة، والفاعل من
-- app.current_user_id() لا من وسيط، والتنفيذ لـslamtak_app (وauthenticated إن وُجد).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.rbac_my_context() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_user     uuid := app.current_user_id();
  v_claim    uuid := app.current_tenant_id();
  v_tenant   uuid;
  v_wh       uuid;
  v_status   text;
  v_email    text;
  v_name     text;
  v_role     text;
  v_role_name text;
  v_roles    jsonb := '[]'::jsonb;
  v_is_owner boolean := false;
  v_perms    jsonb := '{}'::jsonb;
  v_denied   jsonb := '[]'::jsonb;
  v_can_users boolean := false;
  v_can_emp   boolean := false;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('authenticated', false);
  END IF;

  SELECT u.email, u.full_name INTO v_email, v_name
    FROM users u WHERE u.id = v_user;

  -- العضوية: داخل مستأجر الادعاء إن وُجد، وإلا أول عضوية (النشطة أولًا)
  SELECT m.tenant_id, m.warehouse_id, m.status
    INTO v_tenant, v_wh, v_status
    FROM tenant_memberships m
   WHERE m.user_id = v_user
     AND (v_claim IS NULL OR m.tenant_id = v_claim)
   ORDER BY (m.status = 'active') DESC, m.created_at, m.id
   LIMIT 1;

  IF v_tenant IS NULL THEN
    RETURN jsonb_build_object(
      'authenticated', true,
      'user_id', v_user, 'email', v_email, 'full_name', v_name,
      'tenant_id', NULL, 'warehouse_id', NULL, 'membership_status', NULL,
      'role', NULL, 'role_code', NULL, 'role_name', NULL, 'roles', '[]'::jsonb,
      'is_owner', false, 'full', false,
      'can_manage_users', false, 'can_manage_employees', false,
      'permissions', '{}'::jsonb, 'denied', '[]'::jsonb);
  END IF;

  SELECT coalesce(jsonb_agg(r.code ORDER BY r.code), '[]'::jsonb)
    INTO v_roles
    FROM user_roles ur
    JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
   WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user;

  SELECT r.code, r.name INTO v_role, v_role_name
    FROM user_roles ur
    JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
   WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
   ORDER BY (r.code = 'owner') DESC, r.code
   LIMIT 1;

  v_is_owner := v_roles ? 'owner';

  IF v_status = 'active' THEN
    WITH role_perms AS (
      SELECT DISTINCT rp.permission AS permission
        FROM user_roles ur
        JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
        JOIN role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
       WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
    ),
    allows AS (
      SELECT o.permission AS permission
        FROM user_permission_overrides o
       WHERE o.tenant_id = v_tenant AND o.user_id = v_user AND o.effect = 'allow'
    ),
    denies AS (
      SELECT o.permission AS permission
        FROM user_permission_overrides o
       WHERE o.tenant_id = v_tenant AND o.user_id = v_user AND o.effect = 'deny'
    ),
    merged AS (
      SELECT permission FROM role_perms
      UNION
      SELECT permission FROM allows
    )
    SELECT coalesce(jsonb_object_agg(m.permission, true ORDER BY m.permission), '{}'::jsonb)
      INTO v_perms
      FROM merged m
     WHERE NOT EXISTS (SELECT 1 FROM denies d WHERE d.permission = m.permission);

    SELECT coalesce(jsonb_agg(o.permission ORDER BY o.permission), '[]'::jsonb)
      INTO v_denied
      FROM user_permission_overrides o
     WHERE o.tenant_id = v_tenant AND o.user_id = v_user AND o.effect = 'deny';
  END IF;

  v_can_emp := v_is_owner OR (v_perms ?| ARRAY[
    'users.user.invite', 'users.permission.grant',
    'users.user.suspend', 'users.role.manage']);
  v_can_users := v_is_owner OR (v_perms ?| ARRAY[
    'users.user.invite', 'users.permission.grant', 'users.user.suspend']);

  RETURN jsonb_build_object(
    'authenticated', true,
    'user_id', v_user, 'email', v_email, 'full_name', v_name,
    'tenant_id', v_tenant, 'warehouse_id', v_wh, 'membership_status', v_status,
    'role', v_role, 'role_code', v_role, 'role_name', v_role_name,
    'roles', v_roles,
    'is_owner', v_is_owner,
    'full', v_is_owner,
    'can_manage_users', v_can_users,
    'can_manage_employees', v_can_emp,
    'permissions', v_perms,
    'denied', v_denied);
END $$;

REVOKE ALL ON FUNCTION public.rbac_my_context() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_my_context() TO slamtak_app;

CREATE OR REPLACE FUNCTION public.rbac_catalog() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
  SELECT CASE
    WHEN app.current_user_id() IS NULL THEN '[]'::jsonb
    ELSE coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'name',         p.code,
               'name_ar',      p.description,
               'label',        p.description,
               'description',  p.description,
               'module',       p.module,
               'action',       CASE WHEN p.code LIKE p.module || '.%'
                                     THEN substr(p.code, length(p.module) + 2)
                                     ELSE split_part(p.code, '.', 2) END,
               'is_dangerous', p.is_dangerous,
               'enforced',     true)
             ORDER BY p.module, p.code)
        FROM permissions p
       WHERE p.module <> 'platform'
    ), '[]'::jsonb)
  END
$$;

REVOKE ALL ON FUNCTION public.rbac_catalog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_catalog() TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.rbac_my_context() TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rbac_catalog() TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.rbac_my_context() IS
  'سياق الفاعل: الدور والعضوية والصلاحيات الفعلية (أدوار + allow − deny) من جداول 20261108.';
COMMENT ON FUNCTION public.rbac_catalog() IS
  'كتالوج صلاحيات المخزن من permissions(code,module,description) بصيغة مسطحة {name,name_ar,description,...} للواجهة.';
