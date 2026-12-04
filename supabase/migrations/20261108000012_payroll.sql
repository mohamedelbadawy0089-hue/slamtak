-- ============================================================================
-- 0012 — الرواتب: الموظفون ومسيرات الرواتب وبنودها وتسوياتها ككيانات حقيقية
--
-- المشكلة: `mpPayroll` تقرأ وتكتب `payroll_runs` و`payroll_items`
-- و`payroll_settlements` و`warehouse_employees`، ولا وجود لجدول واحد منها في
-- مخطط 20261108. PostgREST يردّ PGRST205 («Could not find the table») قبل أن
-- يصل إلى أي عمود، فالشاشة معطّلة بالكامل لا ناقصة عمود. ومحرّك الحساب والقفل
-- والتسوية الموثقة كان كله في هجرات 202610290332/000335 على `warehouse_id`،
-- ولم يُنقل إلى المخطط الجديد.
--
-- القرار:
--   * الموظف والمسير على مستوى الحساب لا المخزن — كما price_lists وpromotions
--     في هذا المخطط (ADR-029/030). لا `warehouse_id` في أي جدول هنا.
--   * النقل بالأعراف نفسها في 0007/0009/0011: مفتاح مركّب مع tenant_id، وtenant_id
--     من سياق الطلب، وRLS مفعّلة ومفروضة، وسياسة عزل واحدة، ومشغّل يمنع نقل
--     الصف بين حسابين، وامتيازات صريحة للدورين slamtak_app/slamtak_owner.
--   * المحرّك كما في 000332/000335 لكن بلا استثناء `app.rbac_system`: هناك كان
--     rbac_enforce على مستوى الجداول، وهنا الفرض عبر سياسات RLS والصلاحيات في
--     `app`، فالمفتاح الموثوق صار `app.payroll_system` ولا يضبطه إلا دالة
--     SECURITY DEFINER أدناه.
--   * صلاحيات الكتالوج الموجودة فعلًا (0001) هي hr.payroll.read/write/approve
--     وhr.employee.read/manage. لا نُضيف مفاتيح `payroll.*` موازية: الشاشة
--     تنادى المفاتيح الموجودة، ودور المالك يحصل عليها من app.seed_tenant_roles.
--   * الأعمدة القديمة `pay_period_start/pay_period_end` لا وجود لها في أي مخطط،
--     والمسير يحتاج `period_start/period_end` فقط.
-- ============================================================================

-- ------------------------------------------------------------------ 1) الموظفون
CREATE TABLE public.employees (
  -- الشاشة لا ترسل tenant_id؛ القيمة من سياق الطلب الذي يضبطه
  -- app.set_request_context، وسياسة RLS ترفض أي قيمة أخرى.
  tenant_id  uuid NOT NULL DEFAULT app.current_tenant_id(),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  full_name  text NOT NULL CHECK (nullif(btrim(full_name), '') IS NOT NULL),
  job_title  text,
  phone      text,
  hired_on   date,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX idx_employees_scope
  ON public.employees (tenant_id, is_active, full_name);

-- ------------------------------------------------- 2) مسيرات الرواتب
CREATE TABLE public.payroll_runs (
  tenant_id        uuid NOT NULL DEFAULT app.current_tenant_id(),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  period_start     date NOT NULL,
  period_end       date NOT NULL,
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','pending_approval','approved','paid','cancelled')),
  total_gross      numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_gross >= 0),
  total_deductions numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_deductions >= 0),
  total_net        numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_net >= 0),
  notes            text,
  -- يختمهما المشغّل من جلسة المستخدم، لا من حمولة العميل
  approved_by      uuid REFERENCES users (id),
  approved_at      timestamptz,
  created_by       uuid REFERENCES users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT payroll_period_valid CHECK (period_end >= period_start),
  CONSTRAINT payroll_approval_after_creation CHECK (approved_at IS NULL OR approved_at >= created_at)
);

-- مسير واحد لكل فترة في الحساب؛ الملغى لا يحجز فترته
CREATE UNIQUE INDEX uq_payroll_runs_period
  ON public.payroll_runs (tenant_id, period_start, period_end)
  WHERE status <> 'cancelled';

CREATE INDEX idx_payroll_runs_scope
  ON public.payroll_runs (tenant_id, status, period_start DESC);

CREATE TABLE public.payroll_items (
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  payroll_run_id uuid NOT NULL,
  employee_id    uuid NOT NULL,
  base_salary    numeric(14,2) NOT NULL DEFAULT 0 CHECK (base_salary >= 0),
  allowances     numeric(14,2) NOT NULL DEFAULT 0 CHECK (allowances >= 0),
  deductions     numeric(14,2) NOT NULL DEFAULT 0 CHECK (deductions >= 0),
  -- يُحسب في app.payroll_compute_item؛ لا يُقبل من الواجهة كمصدر ثقة
  net_salary     numeric(14,2) NOT NULL DEFAULT 0 CHECK (net_salary >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  -- كل موظف مرة واحدة في المسير
  CONSTRAINT payroll_items_employee_once UNIQUE (tenant_id, payroll_run_id, employee_id),
  FOREIGN KEY (tenant_id, payroll_run_id)
    REFERENCES public.payroll_runs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, employee_id)
    REFERENCES public.employees (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_payroll_items_run ON public.payroll_items (tenant_id, payroll_run_id);
CREATE INDEX idx_payroll_items_employee ON public.payroll_items (tenant_id, employee_id);

CREATE TABLE public.payroll_settlements (
  tenant_id      uuid NOT NULL DEFAULT app.current_tenant_id(),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  payroll_run_id uuid NOT NULL,
  employee_id    uuid,
  kind           text NOT NULL CHECK (kind IN ('bonus','deduction','correction')),
  amount         numeric(14,2) NOT NULL,
  reason         text NOT NULL,
  created_by     uuid REFERENCES users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payroll_run_id)
    REFERENCES public.payroll_runs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, employee_id)
    REFERENCES public.employees (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT payroll_settlement_amount_nonzero CHECK (amount <> 0),
  CONSTRAINT payroll_settlement_kind_sign CHECK (
    (kind = 'bonus'      AND amount > 0) OR
    (kind = 'deduction'  AND amount < 0) OR
    (kind = 'correction' AND amount <> 0)
  ),
  CONSTRAINT payroll_settlement_reason CHECK (
    char_length(btrim(reason)) >= 5 AND char_length(reason) <= 500
  )
);

CREATE INDEX idx_payroll_settlements_run
  ON public.payroll_settlements (tenant_id, payroll_run_id);
CREATE INDEX idx_payroll_settlements_employee
  ON public.payroll_settlements (tenant_id, employee_id);

-- =====================================================================
-- 3) محرّك الحساب والقفل داخل app
-- =====================================================================

-- صافي البند = الأساسي + البدلات − الخصومات، ولا يكون سالبًا
CREATE OR REPLACE FUNCTION app.payroll_compute_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
BEGIN
  NEW.net_salary := coalesce(NEW.base_salary, 0)
                    + coalesce(NEW.allowances, 0)
                    - coalesce(NEW.deductions, 0);

  IF NEW.net_salary < 0 THEN
    RAISE EXCEPTION 'صافي بند الراتب سالب (%): الخصومات أكبر من الأساسي + البدلات', NEW.net_salary
      USING ERRCODE = '23514',
            HINT = 'راجع مبالغ البند قبل الحفظ.';
  END IF;

  RETURN NEW;
END $$;

-- إجماليات المسير = بنوده + تسوياته الموثقة (المصدر الوحيد للحقيقة)
CREATE OR REPLACE FUNCTION app.payroll_recalc_totals(p_tenant uuid, p_run uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_gross numeric(14,2) := 0;
  v_ded   numeric(14,2) := 0;
  v_base  numeric(14,2) := 0;
  v_adj   numeric(14,2) := 0;
  v_net   numeric(14,2) := 0;
BEGIN
  SELECT coalesce(sum(coalesce(base_salary, 0) + coalesce(allowances, 0)), 0),
         coalesce(sum(coalesce(deductions, 0)), 0),
         coalesce(sum(coalesce(net_salary, 0)), 0)
    INTO v_gross, v_ded, v_base
    FROM public.payroll_items
   WHERE tenant_id = p_tenant AND payroll_run_id = p_run;

  SELECT coalesce(sum(amount), 0)
    INTO v_adj
    FROM public.payroll_settlements
   WHERE tenant_id = p_tenant AND payroll_run_id = p_run;

  v_net := v_base + v_adj;

  IF v_net < 0 THEN
    RAISE EXCEPTION 'صافي المسير يصبح سالبًا (%): التسويات الخصمية أكبر من المستحق', v_net
      USING ERRCODE = '23514',
            HINT = 'قلّل مبلغ الخصم أو سجّل مكافأة/تصحيحًا مقابلًا.';
  END IF;

  -- استثناء موثوق ومحصور: المفتاح محلي للمعاملة ولا يضبطه العميل ولا PostgREST
  PERFORM set_config('app.payroll_system', 'on', true);
  UPDATE public.payroll_runs
     SET total_gross      = v_gross,
         total_deductions = v_ded,
         total_net        = v_net,
         updated_at       = now()
   WHERE tenant_id = p_tenant AND id = p_run;
  PERFORM set_config('app.payroll_system', '', true);
END $$;

-- مزامنة الإجماليات بعد أي إضافة/تعديل/حذف بند
CREATE OR REPLACE FUNCTION app.payroll_sync_totals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
BEGIN
  PERFORM app.payroll_recalc_totals(
    coalesce(NEW.tenant_id, OLD.tenant_id),
    coalesce(NEW.payroll_run_id, OLD.payroll_run_id));
  RETURN NULL;
END $$;

-- بنود المسير غير قابلة للتعديل بعد خروجه من المسودة
CREATE OR REPLACE FUNCTION app.payroll_items_draft_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status
    FROM public.payroll_runs
   WHERE tenant_id = coalesce(NEW.tenant_id, OLD.tenant_id)
     AND id        = coalesce(NEW.payroll_run_id, OLD.payroll_run_id);

  -- صف الأب غير موجود: حذف متسلسل للمسير نفسه، اتركه للمفتاح الأجنبي
  IF v_status IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'مسير الرواتب مقفل (%). لا يمكن إضافة أو تعديل أو حذف بنوده بعد الاعتماد أو الدفع.', v_status
      USING ERRCODE = '42501',
            HINT = 'سجّل تسوية موثقة بدل تعديل مسير معتمد.';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- انتقالات الحالة وصلاحية الاعتماد وختم الاعتماد من الخادم
CREATE OR REPLACE FUNCTION app.payroll_runs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_system  boolean := coalesce(current_setting('app.payroll_system', true), '') = 'on';
  v_allowed boolean;
BEGIN
  IF v_system THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'لا يُحذف إلا مسير مسودة (الحالة الحالية: %)', OLD.status
        USING ERRCODE = '42501',
              HINT = 'الغِ المسير بدل حذفه بعد الاعتماد.';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE OLD.status
                   WHEN 'draft'            THEN NEW.status IN ('pending_approval','approved','cancelled')
                   WHEN 'pending_approval' THEN NEW.status IN ('approved','cancelled')
                   WHEN 'approved'         THEN NEW.status IN ('paid','cancelled')
                   ELSE false
                 END;
    IF NOT v_allowed THEN
      RAISE EXCEPTION 'انتقال غير مسموح لحالة المسير: % ← %', OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;

    IF NEW.status IN ('approved','paid') AND NOT app.has_permission('hr.payroll.approve') THEN
      RAISE EXCEPTION 'اعتماد مسير الرواتب أو تسجيل دفعه يتطلب صلاحية hr.payroll.approve'
        USING ERRCODE = '42501',
              HINT = 'اطلب من مدير الحساب منحك صلاحية اعتماد الرواتب.';
    END IF;
  END IF;

  -- المسير المعتمد/المدفوع: الفترة والإجماليات لا تتغير إلا من payroll_recalc_totals
  IF OLD.status IN ('approved','paid') THEN
    IF NEW.period_start      IS DISTINCT FROM OLD.period_start
       OR NEW.period_end        IS DISTINCT FROM OLD.period_end
       OR NEW.total_gross       IS DISTINCT FROM OLD.total_gross
       OR NEW.total_deductions  IS DISTINCT FROM OLD.total_deductions
       OR NEW.total_net         IS DISTINCT FROM OLD.total_net THEN
      RAISE EXCEPTION 'مسير رواتب مقفل (%): لا يمكن تعديل الفترة أو الإجماليات بعد الاعتماد', OLD.status
        USING ERRCODE = '42501',
              HINT = 'استخدم تسوية موثقة (payroll_run_settle).';
    END IF;
  END IF;

  -- الاعتماد يُختم بجلسة المستخدم: لا يُقبل approved_by/approved_at من الواجهة
  IF NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved' THEN
    NEW.approved_by := app.current_user_id();
    NEW.approved_at := now();
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- التسوية مستند موثق: لا تعديل، ولا حذف إلا بحذف المسير نفسه (CASCADE)
CREATE OR REPLACE FUNCTION app.payroll_settlement_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.payroll_runs
                WHERE tenant_id = OLD.tenant_id AND id = OLD.payroll_run_id) THEN
      RAISE EXCEPTION 'التسويات الموثقة لا تُحذف؛ سجّل تسوية عكسية بدل الحذف'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'التسويات الموثقة غير قابلة للتعديل؛ سجّل تسوية تصحيحية'
    USING ERRCODE = '42501';
END $$;

-- ------------------------------------------------------------------ 4) المشغّلات
CREATE TRIGGER payroll_items_compute
  BEFORE INSERT OR UPDATE ON public.payroll_items
  FOR EACH ROW EXECUTE FUNCTION app.payroll_compute_item();

CREATE TRIGGER payroll_items_draft_only
  BEFORE INSERT OR UPDATE OR DELETE ON public.payroll_items
  FOR EACH ROW EXECUTE FUNCTION app.payroll_items_draft_only();

CREATE TRIGGER payroll_items_sync
  AFTER INSERT OR UPDATE OR DELETE ON public.payroll_items
  FOR EACH ROW EXECUTE FUNCTION app.payroll_sync_totals();

CREATE TRIGGER payroll_runs_guard
  BEFORE UPDATE OR DELETE ON public.payroll_runs
  FOR EACH ROW EXECUTE FUNCTION app.payroll_runs_guard();

CREATE TRIGGER payroll_settlements_immutable
  BEFORE UPDATE OR DELETE ON public.payroll_settlements
  FOR EACH ROW EXECUTE FUNCTION app.payroll_settlement_immutable();

-- ============================================================================
-- 5) دالة تسجيل التسوية — المسار الوحيد للكتابة على payroll_settlements
-- ============================================================================
CREATE OR REPLACE FUNCTION public.payroll_run_settle(
  p_run      uuid,
  p_amount   numeric,
  p_reason   text,
  p_employee uuid DEFAULT NULL,
  p_kind     text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_actor  uuid := app.current_user_id();
  v_tenant uuid := app.current_tenant_id();
  v_status text;
  v_emp    uuid;
  v_kind   text;
  v_amount numeric(14,2);
  v_id     uuid;
  v_net    numeric(14,2);
BEGIN
  IF v_actor IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'تسجيل التسوية يتطلب جلسة مستخدم داخل حساب'
      USING ERRCODE = '42501';
  END IF;

  SELECT status INTO v_status
    FROM public.payroll_runs
   WHERE tenant_id = v_tenant AND id = p_run
     FOR UPDATE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'مسير الرواتب غير موجود في هذا الحساب' USING ERRCODE = 'P0002';
  END IF;

  IF v_status NOT IN ('approved','paid') THEN
    RAISE EXCEPTION 'التسويات تُسجل على مسير معتمد أو مدفوع فقط (الحالة الحالية: %)', v_status
      USING ERRCODE = '23514',
            HINT = 'عدّل بنود المسودة مباشرة قبل الاعتماد.';
  END IF;

  IF NOT app.has_permission('hr.payroll.approve') THEN
    RAISE EXCEPTION 'غير مصرح: تسوية مسير معتمد تتطلب صلاحية hr.payroll.approve'
      USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'مبلغ التسوية يجب أن يكون غير صفري' USING ERRCODE = '23514';
  END IF;

  v_amount := round(p_amount, 2);
  IF v_amount = 0 THEN
    RAISE EXCEPTION 'مبلغ التسوية يقرّب إلى صفر؛ أدخل مبلغًا أكبر' USING ERRCODE = '23514';
  END IF;

  IF p_reason IS NULL OR char_length(btrim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'سبب التسوية إلزامي (5 أحرف على الأقل)' USING ERRCODE = '23514';
  END IF;

  IF p_employee IS NOT NULL THEN
    SELECT id INTO v_emp
      FROM public.employees
     WHERE tenant_id = v_tenant AND id = p_employee;
    IF v_emp IS NULL THEN
      RAISE EXCEPTION 'الموظف غير موجود في سجل موظفي هذا الحساب' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  v_kind := coalesce(nullif(btrim(coalesce(p_kind, '')), ''),
                     CASE WHEN v_amount > 0 THEN 'bonus' ELSE 'deduction' END);

  INSERT INTO public.payroll_settlements
    (tenant_id, payroll_run_id, employee_id, kind, amount, reason, created_by)
  VALUES
    (v_tenant, p_run, p_employee, v_kind, v_amount, btrim(p_reason), v_actor)
  RETURNING id INTO v_id;

  PERFORM app.payroll_recalc_totals(v_tenant, p_run);
  SELECT total_net INTO v_net FROM public.payroll_runs WHERE tenant_id = v_tenant AND id = p_run;

  INSERT INTO public.audit_logs
    (tenant_id, actor_user_id, action, entity_type, entity_id, after_state)
  VALUES
    (v_tenant, v_actor, 'hr.payroll.settle', 'payroll_settlements', v_id,
     jsonb_build_object('payroll_run_id', p_run, 'employee_id', p_employee, 'kind', v_kind,
                        'amount', v_amount, 'reason', btrim(p_reason), 'total_net', v_net));

  RETURN jsonb_build_object('settlement_id', v_id, 'kind', v_kind, 'amount', v_amount, 'total_net', v_net);
END $$;

-- ---------------------------------------- 6) العزل والامتيازات ومنع نقل الحساب
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employees','payroll_runs','payroll_items','payroll_settlements'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON public.%I
        FOR ALL TO slamtak_app
        USING (tenant_id = app.current_tenant_id())
        WITH CHECK (tenant_id = app.current_tenant_id())
    $f$, t);
    EXECUTE format(
      'CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.%I
       FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO slamtak_app', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

-- العزل وحده لا يكفي: الصلاحية تُفرض في القاعدة لا في الواجهة.
-- RESTRICTIVE لأن سياسات القراءة/الكتابة المتساهمة تُجمع بـ OR مع tenant_isolation.
CREATE POLICY employees_read ON public.employees
  AS RESTRICTIVE FOR SELECT TO slamtak_app
  USING (app.has_permission('hr.employee.read') OR app.has_permission('hr.payroll.read'));

CREATE POLICY employees_insert ON public.employees
  AS RESTRICTIVE FOR INSERT TO slamtak_app
  WITH CHECK (app.has_permission('hr.employee.manage'));

CREATE POLICY employees_update ON public.employees
  AS RESTRICTIVE FOR UPDATE TO slamtak_app
  USING (app.has_permission('hr.employee.manage'))
  WITH CHECK (app.has_permission('hr.employee.manage'));

CREATE POLICY employees_delete ON public.employees
  AS RESTRICTIVE FOR DELETE TO slamtak_app
  USING (app.has_permission('hr.employee.manage'));

CREATE POLICY payroll_runs_read ON public.payroll_runs
  AS RESTRICTIVE FOR SELECT TO slamtak_app
  USING (app.has_permission('hr.payroll.read'));

CREATE POLICY payroll_runs_insert ON public.payroll_runs
  AS RESTRICTIVE FOR INSERT TO slamtak_app
  WITH CHECK (app.has_permission('hr.payroll.write'));

CREATE POLICY payroll_runs_update ON public.payroll_runs
  AS RESTRICTIVE FOR UPDATE TO slamtak_app
  USING (app.has_permission('hr.payroll.write') OR app.has_permission('hr.payroll.approve'))
  WITH CHECK (app.has_permission('hr.payroll.write') OR app.has_permission('hr.payroll.approve'));

CREATE POLICY payroll_runs_delete ON public.payroll_runs
  AS RESTRICTIVE FOR DELETE TO slamtak_app
  USING (app.has_permission('hr.payroll.write'));

CREATE POLICY payroll_items_read ON public.payroll_items
  AS RESTRICTIVE FOR SELECT TO slamtak_app
  USING (app.has_permission('hr.payroll.read'));

CREATE POLICY payroll_items_write ON public.payroll_items
  AS RESTRICTIVE FOR INSERT TO slamtak_app
  WITH CHECK (app.has_permission('hr.payroll.write'));

CREATE POLICY payroll_items_update ON public.payroll_items
  AS RESTRICTIVE FOR UPDATE TO slamtak_app
  USING (app.has_permission('hr.payroll.write'))
  WITH CHECK (app.has_permission('hr.payroll.write'));

CREATE POLICY payroll_items_delete ON public.payroll_items
  AS RESTRICTIVE FOR DELETE TO slamtak_app
  USING (app.has_permission('hr.payroll.write'));

-- التسويات: قراءة فقط عبر الجدول؛ الكتابة عبر payroll_run_settle وحدها
CREATE POLICY payroll_settlements_read ON public.payroll_settlements
  AS RESTRICTIVE FOR SELECT TO slamtak_app
  USING (app.has_permission('hr.payroll.read'));

-- منع الكتابة المباشرة بالامتياز لا بالسياسة: السياسة المتساهمة tenant_isolation
-- تسمح بالإدراج، فحجب INSERT/UPDATE/DELETE عن دور التطبيق هو الحد الذي لا يُتجاوَز.
-- الدالة SECURITY DEFINER تكتب باسم مالك الهجرة، فلا تتأثر بهذا السحب.
REVOKE INSERT, UPDATE, DELETE ON public.payroll_settlements FROM slamtak_app;

-- دوال المحرّك لا تُستدعى مباشرة من العميل
REVOKE ALL ON FUNCTION app.payroll_compute_item() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.payroll_recalc_totals(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.payroll_sync_totals() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.payroll_items_draft_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.payroll_runs_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.payroll_settlement_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payroll_run_settle(uuid, numeric, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.payroll_run_settle(uuid, numeric, text, uuid, text) TO slamtak_app;

COMMENT ON TABLE public.employees IS
  'سجل موظفي الحساب (بلا مخزن): الاسم والحالة، ويُربط به بند الراتب والتسوية.';
COMMENT ON TABLE public.payroll_runs IS
  'مسير رواتب لفترة على مستوى الحساب. الإجماليات تُشتق من البنود والتسويات لا من الواجهة.';
COMMENT ON TABLE public.payroll_items IS
  'بند موظف في مسير: الأساسي والبدلات والخصومات، وصافيه يُحسب في المشغّل.';
COMMENT ON TABLE public.payroll_settlements IS
  'تسوية موثقة على مسير معتمد/مدفوع: مبلغ موقّع وسبب إلزامي. تُنشأ عبر payroll_run_settle فقط.';
COMMENT ON COLUMN public.payroll_runs.approved_by IS
  'يختمه مشغّل payroll_runs_guard من جلسة المستخدم عند الاعتماد؛ لا يُقبل من العميل.';
