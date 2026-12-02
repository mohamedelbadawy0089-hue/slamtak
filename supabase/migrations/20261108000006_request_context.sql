-- ============================================================================
-- 0006 — سياق الطلب لطلبات PostgREST: app.set_request_context()
--
-- المشكلة: كل طلب من المتصفح معاملة مستقلة في PostgREST. استدعاء RPC يضبط
-- app.tenant_id لا يبقى للطلب التالي، فتفشل كل استعلامات RLS والدوال التي
-- تقرأ app.current_tenant_id() بـ«لا سياق حساب».
--
-- الحل: دالة واحدة تُسجَّل في PostgREST كـ db-pre-request، فتُنفَّذ في بداية
-- كل معاملة قبل تنفيذ الطلب. تقرأ الـJWT الذي تحقّق PostgREST من توقيعه
-- (request.jwt.claims) — لا من الجسم ولا من هيدر يرسله العميل — وتضبط
-- app.tenant_id و app.user_id محليَّين للمعاملة (set_config(..., true)).
--
-- شرط العضوية: الحساب لا يُفتح إلا إذا كان المستخدم عضوًا حاليًا فيه
-- (user_roles)، فتوكن قديم بعد سحب العضوية لا يعمل.
--
-- تشغيل Supabase:  db-pre-request = "app.set_request_context"
-- محليًا:          supabase/local/postgrest.conf
-- ============================================================================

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
       v_user IS NULL OR NOT EXISTS (
         SELECT 1 FROM user_roles ur
          WHERE ur.tenant_id = v_tenant AND ur.user_id = v_user
       )
     ) THEN
    v_tenant := NULL;  -- ادعاء حساب بلا عضوية حالية: لا سياق
  END IF;

  PERFORM set_config('app.tenant_id', coalesce(v_tenant::text, ''), true);
  PERFORM set_config('app.user_id',   coalesce(v_user::text, ''),   true);
END $$;

REVOKE ALL ON FUNCTION app.set_request_context() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_request_context() TO slamtak_app;

-- ----------------------------------------------------------------------------
-- غلاف عام للاستدعاء من المتصفح
--
-- PostgREST لا يعرض دوال المخططات غير الأولى (app) لطلبات /rpc/، فنداء
-- «post_receipt» من supabase-js لا يجد الدالة. الغلاف في public يفوّض للدالة
-- المحروسة كما هي: كل التحقق والكتابة داخل app.post_receipt، والغلاف لا يضيف
-- ولا يخفف أي شرط.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_receipt(
  p_supplier        uuid,
  p_warehouse       uuid,
  p_lines           jsonb,
  p_idempotency_key text,
  p_notes           text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = app, public, pg_temp AS $$
  SELECT app.post_receipt(p_supplier, p_warehouse, p_lines, p_idempotency_key, p_notes)
$$;

REVOKE ALL ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, text) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, text) TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION app.set_request_context() TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    GRANT EXECUTE ON FUNCTION app.set_request_context() TO authenticator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    GRANT EXECUTE ON FUNCTION app.set_request_context() TO anon;
  END IF;
END $$;
