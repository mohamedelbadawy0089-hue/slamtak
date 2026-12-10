-- ============================================================================
-- 0023 — مسار اعتماد/رفض موافقات الخصومات
--
-- المشكلة: 0022 فتحت الجدول للكتابة عبر RLS فقط، فأي عضو في الحساب — حتى
-- الكاشير الذي طلب الخصم — يستطيع تعديل status عبر PostgREST مباشرة. وطلب
-- الخصم قرار تسعيري خطر (sales.discount.override مُعلَّم is_dangerous في 0001)،
-- فلا يصح أن يكون الحارس سياسة عزل فقط.
--
-- القرار:
--   1) يُغلق مسار التعديل المباشر: UPDATE/DELETE مسحوبان من slamtak_app، ولا
--      إدراج إلا بطلب «معلّق» بلا بيانات قرار، وrequested_by من سياق الطلب لا
--      من جسم الإرسال (فلا ينتحل أحد صفة طالب آخر).
--   2) app.discount_decide هي المسار الوحيد لتغيير الحالة: SECURITY DEFINER،
--      تشترط sales.discount.override، وتأخذ الفاعل من السياق لا من الوسيط،
--      وترفض اعتماد الطالب طلبه بنفسه.
--   3) كل قرار يُكتب في audit_logs داخل نفس المعاملة (فشل التدقيق يلغي القرار).
--
-- لماذا لا يُعاد استخدام RLS للقراءة؟ السياسة القديمة tenant_isolation كانت
-- FOR ALL؛ استبدالها بسياسة قراءة + سياسة إدراج يمنع أن يكون WITH CHECK وحده
-- حارس الحالة بعد سحب UPDATE.
-- ============================================================================

-- ------------------------------------------------ 1) سد الكتابة المباشرة
DROP POLICY IF EXISTS tenant_isolation ON public.discount_approvals;

CREATE POLICY tenant_read ON public.discount_approvals
  FOR SELECT TO slamtak_app
  USING (tenant_id = app.current_tenant_id());

-- الطلب فقط، ودائمًا معلّقًا: الحالة والقرار يكتبهما app.discount_decide وحده.
CREATE POLICY tenant_insert_pending ON public.discount_approvals
  FOR INSERT TO slamtak_app
  WITH CHECK (
    tenant_id = app.current_tenant_id()
    AND requested_by = app.current_user_id()
    AND status = 'pending'
    AND decided_by IS NULL
    AND decided_at IS NULL
    AND decision_note IS NULL
  );

ALTER TABLE public.discount_approvals
  ALTER COLUMN requested_by SET DEFAULT app.current_user_id();

REVOKE UPDATE, DELETE, TRUNCATE ON public.discount_approvals FROM slamtak_app;

COMMENT ON TABLE public.discount_approvals IS
  'طلب اعتماد خصم استثنائي (قراءة + إدراج طلب معلّق للتطبيق)؛ القرار عبر public.discount_approval_decide فقط.';

-- ------------------------------------------------ 2) قرار الاعتماد/الرفض
CREATE OR REPLACE FUNCTION app.discount_decide(
  p_approval_id uuid,
  p_approve     boolean,
  p_note        text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_actor  uuid := app.current_user_id();
  v_row    discount_approvals%ROWTYPE;
  v_status text;
  v_note   text := nullif(btrim(coalesce(p_note, '')), '');
  v_now    timestamptz := now();
BEGIN
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'DISCOUNT_NO_CONTEXT: لا سياق حساب في الجلسة' USING ERRCODE = '42501';
  END IF;

  -- القرار يتطلب تجاوز حد الخصم، لا مجرد تطبيق خصم داخل الحد
  IF NOT app.has_permission('sales.discount.override') THEN
    RAISE EXCEPTION 'DISCOUNT_APPROVE_DENIED: تحتاج sales.discount.override'
      USING ERRCODE = '42501';
  END IF;

  IF p_approve IS NULL THEN
    RAISE EXCEPTION 'DISCOUNT_DECISION_REQUIRED: حدّد اعتمادًا أو رفضًا' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_row
    FROM discount_approvals
   WHERE tenant_id = v_tenant AND id = p_approval_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DISCOUNT_APPROVAL_NOT_FOUND: لا يوجد طلب بهذا المعرّف'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_row.status <> 'pending' THEN
    RAISE EXCEPTION 'DISCOUNT_APPROVAL_NOT_PENDING: الطلب في حالة % ولا يُقرَّر مرتين', v_row.status
      USING ERRCODE = 'P0001';
  END IF;

  -- فصل المهام: من طلب الخصم لا يعتمده ولا يرفضه، ولو ملك الصلاحية
  IF v_row.requested_by IS NOT NULL AND v_row.requested_by = v_actor THEN
    RAISE EXCEPTION 'DISCOUNT_SELF_APPROVAL: لا تعتمد أو ترفض طلبك'
      USING ERRCODE = 'P0001';
  END IF;

  v_status := CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END;

  UPDATE discount_approvals
     SET status        = v_status,
         decided_by    = v_actor,
         decided_at    = v_now,
         decision_note = v_note,
         updated_at    = v_now
   WHERE tenant_id = v_tenant AND id = v_row.id;

  INSERT INTO audit_logs (tenant_id, actor_user_id, action, entity_type, entity_id,
                          before_state, after_state)
  VALUES (v_tenant, v_actor, 'discount_approval.' || v_status, 'discount_approval', v_row.id,
          jsonb_build_object('status', v_row.status, 'requested_by', v_row.requested_by,
                             'discount_amount', v_row.discount_amount),
          jsonb_build_object('status', v_status, 'decided_by', v_actor,
                             'decided_at', v_now, 'decision_note', v_note));

  RETURN jsonb_build_object(
    'ok',          true,
    'id',          v_row.id,
    'status',      v_status,
    'decided_by',  v_actor,
    'decided_at',  v_now,
    'requested_by', v_row.requested_by);
END $$;
REVOKE ALL ON FUNCTION app.discount_decide(uuid, boolean, text) FROM PUBLIC;
-- الغلاف SECURITY INVOKER، فيحتاج دور التطبيق EXECUTE على الدالة الداخلية.
-- المنح آمن: الدالة نفسها تتحقق من السياق والصلاحية وفصل المهام.
GRANT EXECUTE ON FUNCTION app.discount_decide(uuid, boolean, text) TO slamtak_app;

-- غلاف عام: PostgREST لا يعرض دوال app لطلبات /rpc/، والغلاف لا يخفف أي شرط.
CREATE OR REPLACE FUNCTION public.discount_approval_decide(
  p_approval_id uuid,
  p_approve     boolean,
  p_note        text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = app, public, pg_temp AS $$
  SELECT app.discount_decide(p_approval_id, p_approve, p_note)
$$;
REVOKE ALL ON FUNCTION public.discount_approval_decide(uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.discount_approval_decide(uuid, boolean, text) TO slamtak_app;
