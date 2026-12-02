-- ============================================================================
-- بيانات محلية فقط — ليست هجرة ولا تُطبَّق على الإنتاج
--
-- بعد الهجرة 0007 لم يبق في هذا الملف أي جدول مشتريات: purchase_orders
-- وpurchase_order_items وsuppliers.code/email صارت في الهجرات، و`products`
-- لم يُعد إنشاؤه لأن مخطط 20261108 يعرف medicines لا products (ADR-029).
--
-- المتبقي هنا:
--   1) user_warehouses — جدول نموذج الدخول القديم (verifySession و
--      loadPermissionContext يقرآنه). بديله في المخطط الجديد user_roles، فلا
--      يدخل الهجرات ولا يُبنى عليه أي مسار جديد.
--   2) بذور حساب الاختبار: مخزن، موقع افتراضي، وحدات، مورّد، أصناف، وصلاحيات
--      وأوامر شراء بمعرّفات ثابتة يستخدمها سكربت التشغيل.
--
-- تُطبَّق بعد 0001–0007 بواسطة supabase/local/stack.mjs.
-- ============================================================================

-- العضوية القديمة: verifySession وloadPermissionContext يقرآنها لجلب الدور والصلاحيات
CREATE TABLE IF NOT EXISTS user_warehouses (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL,
  user_id      uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  role_id      uuid,
  is_default   boolean NOT NULL DEFAULT true,
  permissions  jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- ---------------------------------------------------------------- بيانات ثابتة
INSERT INTO tenants (id, slug, name, status)
VALUES ('11111111-1111-1111-1111-111111111111', 'local-demo', 'حساب الاختبار المحلي', 'active')
ON CONFLICT (id) DO NOTHING;

INSERT INTO warehouses (tenant_id, id, code, name)
VALUES ('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', 'MAIN', 'المخزن الرئيسي')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO storage_locations (tenant_id, id, warehouse_id, code, name, is_default)
VALUES ('11111111-1111-1111-1111-111111111111', '22333333-2222-2222-2222-222222222222',
        '22222222-2222-2222-2222-222222222222', 'MAIN', 'الموقع الافتراضي', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

-- وحدة الشراء الأساسية: علبة بمعامل 1، فالكمية المطلوبة والمستلمة بوحدة واحدة
-- ولا يحتاج التقدّم إلى تحويل.
INSERT INTO units (tenant_id, id, code, name)
VALUES ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'box', 'علبة')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO suppliers (tenant_id, id, name, code, email, phone, is_active)
VALUES ('11111111-1111-1111-1111-111111111111', '55555555-5555-5555-5555-555555555555',
        'شركة الدواء', 'SUP-001', 'supplier@local.test', '01000000000', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO medicines (tenant_id, id, sku, trade_name_ar, scientific_name, form, strength, is_active)
VALUES ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444444',
        'PARA-500', 'بنادول 500', 'Paracetamol', 'أقراص', '500 مجم', true),
       ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444445',
        'AMOX-250', 'أموكسيسيلين 250', 'Amoxicillin', 'كبسولات', '250 مجم', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO medicine_units (tenant_id, id, medicine_id, unit_id, factor, barcode, is_base)
VALUES ('11111111-1111-1111-1111-111111111111', '34444444-3333-3333-3333-333333333333',
        '44444444-4444-4444-4444-444444444444', '33333333-3333-3333-3333-333333333333', 1, '6221001', true),
       ('11111111-1111-1111-1111-111111111111', '34444444-3333-3333-3333-333333333334',
        '44444444-4444-4444-4444-444444444445', '33333333-3333-3333-3333-333333333333', 1, '6221002', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO users (id, email, full_name, password_hash)
VALUES ('66666666-6666-6666-6666-666666666666', 'owner@local.test', 'مدير الاختبار', 'x')
ON CONFLICT (id) DO NOTHING;

SELECT app.seed_tenant_roles('11111111-1111-1111-1111-111111111111');

INSERT INTO user_roles (tenant_id, user_id, role_id)
SELECT '11111111-1111-1111-1111-111111111111', '66666666-6666-6666-6666-666666666666', r.id
  FROM roles r
 WHERE r.tenant_id = '11111111-1111-1111-1111-111111111111' AND r.code = 'owner'
ON CONFLICT DO NOTHING;

INSERT INTO user_warehouses (tenant_id, id, user_id, warehouse_id, role_id, is_default, permissions)
SELECT '11111111-1111-1111-1111-111111111111', '77777777-7777-7777-7777-777777777777',
       '66666666-6666-6666-6666-666666666666', '22222222-2222-2222-2222-222222222222', r.id, true,
       '{"purchases.read":true,"purchases.write":true,"inventory.read":true,"sales.read":true,"reports.read":true}'::jsonb
  FROM roles r
 WHERE r.tenant_id = '11111111-1111-1111-1111-111111111111' AND r.code = 'owner'
ON CONFLICT (tenant_id, id) DO NOTHING;

-- ------------------------------------------------ أوامر شراء للشاشتين
-- أمر كامل (10 + 20) للاستلام من شاشة الفواتير، وأمر ثانٍ (20 + 10) للاستلام
-- صنفًا صنفًا من شاشة الاستلام.
INSERT INTO purchase_orders (tenant_id, id, order_number, supplier_id, warehouse_id,
                             status, order_date, subtotal, total_amount, notes, created_by)
VALUES ('11111111-1111-1111-1111-111111111111', '99999999-9999-9999-9999-999999999999',
        'PO-2026-0001', '55555555-5555-5555-5555-555555555555',
        '22222222-2222-2222-2222-222222222222', 'pending', CURRENT_DATE, 110.00, 110.00,
        'أمر شراء اختبار محلي', '66666666-6666-6666-6666-666666666666'),
       ('11111111-1111-1111-1111-111111111111', '99999999-9999-9999-9999-999999999997',
        'PO-2026-0003', '55555555-5555-5555-5555-555555555555',
        '22222222-2222-2222-2222-222222222222', 'pending', CURRENT_DATE, 130.00, 130.00,
        'أمر شراء اختبار محلي للاستلام الجزئي', '66666666-6666-6666-6666-666666666666')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO purchase_order_items (tenant_id, id, purchase_order_id, medicine_id, unit_id,
                                  quantity, unit_price, discount_percent, batch_number, expiry_date)
VALUES ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001',
        '99999999-9999-9999-9999-999999999999', '44444444-4444-4444-4444-444444444444',
        '33333333-3333-3333-3333-333333333333', 10, 5.0000, 0, 'B-2026-01', '2027-12-31'),
       ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002',
        '99999999-9999-9999-9999-999999999999', '44444444-4444-4444-4444-444444444445',
        '33333333-3333-3333-3333-333333333333', 20, 3.0000, 0, 'B-2026-02', '2027-06-30'),
       ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000003',
        '99999999-9999-9999-9999-999999999997', '44444444-4444-4444-4444-444444444444',
        '33333333-3333-3333-3333-333333333333', 20, 5.0000, 0, 'B-2026-03', '2028-01-31'),
       ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000004',
        '99999999-9999-9999-9999-999999999997', '44444444-4444-4444-4444-444444444445',
        '33333333-3333-3333-3333-333333333333', 10, 3.0000, 0, 'B-2026-04', '2028-03-31')
ON CONFLICT (tenant_id, id) DO NOTHING;

-- PostgREST يتصل بدور التطبيق: بدون هذه المنح ترفضه الجداول المحلية
GRANT SELECT, INSERT, UPDATE, DELETE ON user_warehouses TO slamtak_app;
