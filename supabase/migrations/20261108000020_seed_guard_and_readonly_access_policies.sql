-- ============================================================================
-- 0020 — حارس داخلي لتزويد الأدوار + سياسات قراءة فقط على جداول الوصول
--
-- المشكلة الأولى: app.seed_tenant_roles تمنح المالك كل صلاحيات الحساب والمدير
-- التشغيل الكامل، ولا تتحقّق من الفاعل إطلاقًا. حمايتها الوحيدة كانت سحب
-- EXECUTE عنها في 0001/0002، وهو حماية بالامتياز لا بالمنطق: أي GRANT لاحق
-- (أو إعادة منح عامة بعد CREATE OR REPLACE) يجعلها باب تصعيد كامل، لأنها تقبل
-- معرّف أي حساب من الوسيط.
--
-- القرار: حارس داخل الدالة نفسها. يُقبل مساران فقط:
--   1) دور الهجرة/المالك: جلسة superuser أو BYPASSRLS، أو مالك جدول roles،
--      أو عضو في دور slamtak_owner (دور المخطط المخصص في 0001). المسار الأخير
--      ضروري لأن من يطبّق الهجرات قد لا يكون superuser ولا يملك الكائنات،
--      كحالة مزوّد مُدار يخلق المخطط بدور آخر ثم يمنح slamtak_owner لدور النشر.
--      (0002 يناديها داخل DO عند التهيئة، وpsql يعمل بدور الهجرة.)
--   2) مالك الحساب نفسه عبر جلسة التطبيق: app.user_id الحالي مالك في p_tenant
--      حسب app.team_is_owner. ولا يُقبل مالك حساب آخر.
-- ما عدا ذلك: 42501 قبل أي كتابة.
--
-- slamtak_app ليس عضوًا في slamtak_owner في أي هجرة (0001 يمنح العكس: slamtak_app
-- لدور الاتصال)، فجلسة التطبيق لا تعبر من هذا الباب؛ ويُتحقّق من ذلك في الاختبار.
--
-- المشكلة الثانية: سياسة tenant_isolation على role_permissions وuser_roles
-- وuser_permission_overrides كانت FOR ALL، أي تسمح للدور التطبيقي بالكتابة
-- داخل الحساب لو توفّر امتياز الجدول. المانع الفعلي اليوم هو REVOKE في
-- 0014/0017؛ فأي GRANT سهو يعيد فتح المنح المباشر بلا حارس، وRLS لا تفرّق
-- بين صف يمنح owner وصف عادي.
--
-- القرار: تُستبدل tenant_isolation بسياسة tenant_read (SELECT فقط) على الجداول
-- الثلاثة. الكتابة تبقى حصرًا داخل دوال SECURITY DEFINER المحروسة، وتفشل أي
-- كتابة مباشرة من الدور التطبيقي بسياسة RLS حتى لو مُنح الامتياز.
-- ============================================================================

-- ------------------------------------------------ 1) حارس app.seed_tenant_roles
CREATE OR REPLACE FUNCTION app.seed_tenant_roles(p_tenant uuid)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_role    record;
  v_roles   int;
  -- الدور الفعّال للطالب: SET ROLE لا يغيّر session_user، وSECURITY DEFINER يجعل
  -- current_user = مالك الدالة. current_setting('role') يحمل ما ضبطه SET ROLE.
  v_session text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
  v_actor   uuid;
  v_is_migration boolean;
BEGIN
  -- دور الهجرة/المالك: superuser أو BYPASSRLS أو مالك جدول roles أو عضو slamtak_owner
  SELECT coalesce(bool_or(r.rolsuper OR r.rolbypassrls), false) INTO v_is_migration
    FROM pg_roles r WHERE r.rolname = v_session;
  IF NOT coalesce(v_is_migration, false) THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_tables t
       WHERE t.schemaname = 'public' AND t.tablename = 'roles' AND t.tableowner = v_session
    ) INTO v_is_migration;
  END IF;
  -- أو عضو في دور مالك المخطط. وجود الدور يُفحص أولًا لأن pg_has_role يرفض
  -- اسم دور غير موجود، ولا يُعتمد على تقصير AND في SQL.
  IF NOT coalesce(v_is_migration, false)
     AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = 'slamtak_owner') THEN
    v_is_migration := pg_has_role(v_session, 'slamtak_owner', 'MEMBER');
  END IF;

  IF NOT coalesce(v_is_migration, false) THEN
    -- مسار التطبيق: مالك الحساب المطلوب نفسه فقط
    BEGIN
      v_actor := nullif(btrim(current_setting('app.user_id', true)), '')::uuid;
    EXCEPTION WHEN others THEN
      v_actor := NULL;
    END;
    IF v_actor IS NULL OR NOT app.team_is_owner(v_actor, p_tenant) THEN
      RAISE EXCEPTION 'تزويد أدوار الحساب مقصور على دور الهجرة أو مالك الحساب (الدور: %)', v_session
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = p_tenant) THEN
    RAISE EXCEPTION 'TENANT_NOT_FOUND: %', p_tenant USING ERRCODE = '23503';
  END IF;

  -- 1) الأدوار العشرة
  FOR v_role IN
    SELECT * FROM (VALUES
      ('owner',      'المالك'),
      ('manager',    'مدير المخزن'),
      ('pharmacist', 'صيدلي'),
      ('cashier',    'كاشير'),
      ('keeper',     'أمين مخزن'),
      ('purchasing', 'مسؤول مشتريات'),
      ('accountant', 'محاسب'),
      ('rep',        'مندوب بيع'),
      ('driver',     'مندوب توصيل'),
      ('auditor',    'مدقق')
    ) AS t(code, name)
  LOOP
    INSERT INTO roles (tenant_id, code, name, is_system)
    VALUES (p_tenant, v_role.code, v_role.name, true)
    ON CONFLICT (tenant_id, code) DO NOTHING;
  END LOOP;

  -- 2) المالك: كل صلاحيات المخزن، وبلا أي صلاحية منصة
  INSERT INTO role_permissions (tenant_id, role_id, permission)
  SELECT p_tenant, r.id, p.code
  FROM roles r
  JOIN permissions p ON p.module <> 'platform'
  WHERE r.tenant_id = p_tenant AND r.code = 'owner'
  ON CONFLICT DO NOTHING;

  -- 3) المدير: التشغيل الكامل ما عدا سلطات المالك والفصل المالي
  INSERT INTO role_permissions (tenant_id, role_id, permission)
  SELECT p_tenant, r.id, p.code
  FROM roles r
  JOIN permissions p ON p.module <> 'platform'
  WHERE r.tenant_id = p_tenant
    AND r.code = 'manager'
    AND p.code <> ALL (ARRAY[
      'tenant.owner.transfer',
      'catalog.price.update',
      'finance.journal.post',
      'finance.period.close',
      'hr.payroll.approve'
    ])
  ON CONFLICT DO NOTHING;

  -- 4) بقية الأدوار: قائمة صريحة لكل دور (مطابقة 12 §8)
  FOR v_role IN
    SELECT * FROM (VALUES
      ('pharmacist', ARRAY[
        'catalog.read', 'inventory.read', 'inventory.movement.read',
        'purchasing.read', 'sales.read', 'sales.invoice.create',
        'sales.discount.apply', 'sales.return.create', 'sales.return.approve',
        'reports.read']),
      ('cashier', ARRAY[
        'catalog.read', 'inventory.read', 'sales.read',
        'sales.invoice.create', 'sales.discount.apply']),
      ('keeper', ARRAY[
        'catalog.read', 'inventory.read', 'inventory.movement.read',
        'inventory.adjust', 'inventory.count.create',
        'purchasing.read', 'purchasing.receipt.create', 'reports.read']),
      ('purchasing', ARRAY[
        'catalog.read', 'inventory.read', 'reports.read',
        'purchasing.read', 'purchasing.order.create', 'purchasing.order.approve',
        'purchasing.receipt.create', 'purchasing.invoice.match',
        'purchasing.return.create', 'purchasing.supplier.manage']),
      ('accountant', ARRAY[
        'catalog.price.read', 'inventory.read', 'purchasing.read', 'sales.read',
        'finance.read', 'finance.journal.create', 'finance.journal.post',
        'finance.period.close', 'finance.cash.manage', 'finance.payment.record',
        'finance.tax.report',
        'reports.read', 'reports.export', 'reports.financial.read']),
      ('rep', ARRAY[
        'catalog.read', 'catalog.price.read', 'sales.read',
        'sales.invoice.create', 'sales.discount.apply', 'sales.customer.manage']),
      ('driver', ARRAY[
        'delivery.route.manage', 'delivery.task.assign',
        'delivery.task.complete', 'delivery.cod.reconcile']),
      ('auditor', ARRAY[
        'catalog.read', 'inventory.read', 'inventory.movement.read',
        'purchasing.read', 'sales.read', 'finance.read', 'audit.read',
        'reports.read', 'reports.export', 'reports.financial.read'])
    ) AS t(code, perms)
  LOOP
    INSERT INTO role_permissions (tenant_id, role_id, permission)
    SELECT p_tenant, r.id, x.permission
    FROM roles r
    CROSS JOIN unnest(v_role.perms) AS x(permission)
    WHERE r.tenant_id = p_tenant AND r.code = v_role.code
    ON CONFLICT DO NOTHING;
  END LOOP;

  SELECT count(*) INTO v_roles
  FROM roles WHERE tenant_id = p_tenant AND is_system;

  RETURN v_roles;
END $$;

REVOKE ALL ON FUNCTION app.seed_tenant_roles(uuid) FROM PUBLIC;

-- --------------------------------------- 2) جداول الوصول: قراءة فقط للتطبيق
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['role_permissions', 'user_roles', 'user_permission_overrides'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_read ON public.%I', t);
    EXECUTE format($f$
      CREATE POLICY tenant_read ON public.%I
        FOR SELECT TO slamtak_app
        USING (tenant_id = app.current_tenant_id())
    $f$, t);
  END LOOP;
END $$;
