-- ============================================================================
-- 0016 — تعليق/تفعيل عضو الفريق، وتعليق العضوية يقطع السياق فعلًا
--
-- المشكلة: زر «إيقاف/تفعيل» في /team لم يكن له دالة ولا مسار (رسالة «غير متاح»)،
-- وحالة العضوية في tenant_memberships ('active'/'suspended') لا يقرأها أحد:
-- app.set_request_context كان يفتح السياق بوجود صف في user_roles فقط، فالعضو
-- الموقوف يظل يقرأ بيانات الحساب. التعليق بلا أثر ليس تعليقًا.
--
-- القرار:
--   * public.team_set_member_status(p_user_id, p_active) بصلاحية SECURITY
--     DEFINER، بنفس حراسة 0014/0015: عضوية نشطة للفاعل وصلاحية صريحة
--     (users.user.suspend أو users.permission.grant)، ومنع الذات ومنع المالك،
--     وأن يكون الهدف عضوًا في نفس الحساب.
--   * التعليق يضبط العضوية على 'suspended' والتفعيل على 'active'، والأدوار
--     والصلاحيات تبقى كما هي فيستعيد العضو وضعه السابق عند التفعيل.
--   * app.set_request_context يشترط عضوية نشطة فوق وجود الدور، فالتعليق
--     يقطع القراءة والكتابة عبر الـAPI لا الواجهة فقط.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.team_set_member_status(p_user_id uuid, p_active boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid;
  v_status text;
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

  v_status := CASE WHEN coalesce(p_active, false) THEN 'active' ELSE 'suspended' END;

  UPDATE tenant_memberships
     SET status = v_status
   WHERE tenant_id = v_tenant AND user_id = p_user_id;

  RETURN jsonb_build_object('ok', true, 'user_id', p_user_id, 'status', v_status);
END $$;

REVOKE ALL ON FUNCTION public.team_set_member_status(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_set_member_status(uuid, boolean) TO slamtak_app;

-- ------------------------------------------------- سياق الطلب يشترط عضوية نشطة
CREATE OR REPLACE FUNCTION app.set_request_context() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_claims jsonb;
  v_user   uuid;
  v_tenant uuid;
BEGIN
  BEGIN
    v_claims := nullif(btrim(current_setting('request.jwt.claims', true)), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;

  IF v_claims IS NULL THEN
    RETURN;  -- طلب بلا JWT: يبقى بلا سياق، وRLS ترفض كما ينبغي
  END IF;

  BEGIN
    v_user := nullif(btrim(coalesce(v_claims ->> 'sub', '')), '')::uuid;
  EXCEPTION WHEN others THEN
    v_user := NULL;
  END;

  BEGIN
    v_tenant := coalesce(
      nullif(btrim(coalesce(v_claims ->> 'tenant_id', '')), '')::uuid,
      nullif(btrim(coalesce(v_claims -> 'app_metadata' ->> 'tenant_id', '')), '')::uuid,
      nullif(btrim(coalesce(v_claims -> 'user_metadata' ->> 'tenant_id', '')), '')::uuid);
  EXCEPTION WHEN others THEN
    v_tenant := NULL;
  END;

  IF v_tenant IS NOT NULL AND (
       v_user IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM user_roles ur
          WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
       )
       -- العضوية الموقوفة لا تفتح سياقًا، ولو بقي لها دور
       OR NOT EXISTS (
         SELECT 1 FROM tenant_memberships m
          WHERE m.tenant_id = v_tenant AND m.user_id = v_user AND m.status = 'active'
       )
     ) THEN
    v_tenant := NULL;  -- ادعاء حساب بلا عضوية نشطة: لا سياق
  END IF;

  PERFORM set_config('app.tenant_id', coalesce(v_tenant::text, ''), true);
  PERFORM set_config('app.user_id',   coalesce(v_user::text, ''),   true);
END $$;
