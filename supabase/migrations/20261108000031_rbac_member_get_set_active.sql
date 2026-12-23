-- ============================================================================
-- 0031 — rbac_member_get وrbac_member_set_active على مخطط 20261108
--
-- المشكلة: شاشة /team تنادي rbac_member_get (زر «الصلاحيات» الفعلية ومصدرها)
-- وrbac_member_set_active (إيقاف/تفعيل عضو)، وكلتاهما غير موجودة في مخطط
-- 20261108، فتظهر رسالة «غير متاح».
--
-- الحل:
--   * public.rbac_member_get(p_warehouse, p_user_id) تُرجع الصلاحيات الفعلية
--     للعضو داخل حساب الفاعل: صلاحيات دوره (source = owner أو role:<code>)
--     والمنح المباشر allow (source = direct)، مع إسقاط أي صلاحية عليها deny
--     لأن deny يتغلب دائمًا كما في app.has_permission. الفاعل يشترط صلاحية
--     users.user.read وعضوية نشطة، والهدف عضو في نفس الحساب، والمخزن الممرر
--     يطابق مخزن عضوية الفاعل.
--   * public.rbac_member_set_active(p_warehouse, p_user_id, p_active) تتحقق من
--     الفاعل والمخزن ثم تفوّض إلى public.team_set_member_status المحروسة
--     (صلاحية users.user.suspend أو users.permission.grant، ومنع الذات ومنع
--     المالك، وتكتب تدقيق team.member.status). لا منطق مكرر ولا تخفيف.
--
-- الأمان: كلتاهما SECURITY DEFINER، والفاعل والحساب من سياق الطلب
-- (app.current_user_id/tenant_id) لا من وسيط العميل. التنفيذ لـslamtak_app فقط.
-- ============================================================================

-- ------------------------------------------------------ الصلاحيات الفعلية لعضو
CREATE OR REPLACE FUNCTION public.rbac_member_get(
  p_warehouse uuid, p_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant   uuid := app.current_tenant_id();
  v_actor    uuid;
  v_actor_wh uuid;
  v_status   text;
  v_eff      jsonb;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.user.read']);

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستخدم مطلوب' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.warehouse_id INTO v_actor_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor
   LIMIT 1;

  IF p_warehouse IS NULL OR v_actor_wh IS NULL OR p_warehouse <> v_actor_wh THEN
    RAISE EXCEPTION 'المخزن غير مطابق لعضوية الفاعل' USING ERRCODE = '42501';
  END IF;

  SELECT m.status INTO v_status
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'المستخدم ليس عضوًا في هذا الحساب' USING ERRCODE = 'P0001';
  END IF;

  WITH role_perms AS (
    SELECT DISTINCT ON (rp.permission)
           rp.permission AS permission,
           CASE WHEN r.code = 'owner' THEN 'owner' ELSE 'role:' || r.code END AS source
      FROM user_roles ur
      JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
      JOIN role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
     WHERE ur.tenant_id = v_tenant AND ur.user_id = p_user_id
     ORDER BY rp.permission, (r.code = 'owner') DESC, r.code
  ),
  allows AS (
    SELECT o.permission, 'direct'::text AS source
      FROM user_permission_overrides o
     WHERE o.tenant_id = v_tenant AND o.user_id = p_user_id AND o.effect = 'allow'
  ),
  denies AS (
    SELECT o.permission
      FROM user_permission_overrides o
     WHERE o.tenant_id = v_tenant AND o.user_id = p_user_id AND o.effect = 'deny'
  ),
  merged AS (
    SELECT permission, source FROM role_perms
    UNION ALL
    SELECT permission, source FROM allows
  ),
  picked AS (
    SELECT DISTINCT ON (permission) permission, source
      FROM merged
     ORDER BY permission, (source = 'direct') DESC
  )
  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object('permission', permission, 'source', source)
             ORDER BY permission
           ), '[]'::jsonb)
    INTO v_eff
    FROM picked
   WHERE NOT EXISTS (SELECT 1 FROM denies d WHERE d.permission = picked.permission);

  RETURN jsonb_build_object(
    'user_id',      p_user_id,
    'warehouse_id', p_warehouse,
    'status',       v_status,
    'role_code',    (
      SELECT r.code
        FROM user_roles ur
        JOIN roles r ON r.tenant_id = ur.tenant_id AND r.id = ur.role_id
       WHERE ur.tenant_id = v_tenant AND ur.user_id = p_user_id
       ORDER BY r.code
       LIMIT 1
    ),
    'effective',    v_eff);
END $$;

REVOKE ALL ON FUNCTION public.rbac_member_get(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_member_get(uuid, uuid) TO slamtak_app;

-- ------------------------------------------------------ إيقاف/تفعيل عضو الفريق
CREATE OR REPLACE FUNCTION public.rbac_member_set_active(
  p_warehouse uuid, p_user_id uuid, p_active boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant   uuid := app.current_tenant_id();
  v_actor    uuid;
  v_actor_wh uuid;
BEGIN
  v_actor := app.team_assert_actor(ARRAY['users.user.suspend', 'users.permission.grant']);

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'معرّف المستخدم مطلوب' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.warehouse_id INTO v_actor_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_actor
   LIMIT 1;

  IF p_warehouse IS NULL OR v_actor_wh IS NULL OR p_warehouse <> v_actor_wh THEN
    RAISE EXCEPTION 'المخزن غير مطابق لعضوية الفاعل' USING ERRCODE = '42501';
  END IF;

  -- نفس الحراسة والتدقيق الموجودين في 0016/0019 بلا تكرار.
  RETURN public.team_set_member_status(p_user_id, p_active);
END $$;

REVOKE ALL ON FUNCTION public.rbac_member_set_active(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_member_set_active(uuid, uuid, boolean) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.rbac_member_get(uuid, uuid) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rbac_member_set_active(uuid, uuid, boolean) TO authenticated;
  END IF;
END $$;

COMMENT ON FUNCTION public.rbac_member_get(uuid, uuid) IS
  'الصلاحيات الفعلية لعضو في الحساب ومصدر كل صلاحية (owner / role:<code> / direct)، مع إسقاط ما عليه deny. محروسة بـusers.user.read.';
COMMENT ON FUNCTION public.rbac_member_set_active(uuid, uuid, boolean) IS
  'إيقاف أو تفعيل عضوية عضو في المخزن؛ تتحقق من المخزن وتفوّض إلى team_set_member_status المحروسة.';
