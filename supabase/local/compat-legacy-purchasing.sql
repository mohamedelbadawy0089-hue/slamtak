-- ============================================================================
-- جداول توافق محلية فقط — ليست هجرة ولا تُطبَّق على الإنتاج
--
-- الشاشتان (فواتير المشتريات والاستلام) تقرأ purchase_orders/purchase_order_items
-- وproducts من نظام ما قبل المخطط الجديد. هذه الجداول غير موجودة في الهجرات،
-- فهذه الجداول تُنشأ هنا **على قاعدة محلية فقط** لتشغيل الشاشتين فعليًا.
--
-- تُطبَّق بعد 0001–0006 بواسطة supabase/local/stack.mjs، بمعرّفات ثابتة
-- يستخدمها سكربت التشغيل لبناء الجلسة.
-- ============================================================================

-- الشاشتان تطلبان عمودَي suppliers.code وname_ar غير الموجودين في المخطط الجديد
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS code text;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS name_ar text;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS phone text;

CREATE TABLE IF NOT EXISTS products (
  tenant_id        uuid NOT NULL,
  id               uuid NOT NULL,
  name             text NOT NULL,
  name_ar          text,
  scientific_name  text,
  barcode          text,
  sku              text,
  dosage_form      text,
  strength         text,
  unit_of_measure  text,
  min_stock_level  numeric(14,3),
  max_stock_level  numeric(14,3),
  reorder_point    numeric(14,3),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL,
  order_number text NOT NULL,
  supplier_id  uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  status       text NOT NULL DEFAULT 'pending',
  order_date   date NOT NULL DEFAULT CURRENT_DATE,
  total_amount numeric(14,2) NOT NULL DEFAULT 0,
  notes        text,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  product_id        uuid NOT NULL,
  quantity          numeric(14,3) NOT NULL,
  unit_price        numeric(14,4) NOT NULL DEFAULT 0,
  discount_percent  numeric(5,2) NOT NULL DEFAULT 0,
  batch_number      text,
  expiry_date       date,
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES purchase_orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);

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

INSERT INTO units (tenant_id, id, code, name)
VALUES ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'box', 'علبة')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO suppliers (tenant_id, id, name, name_ar, code, email, phone, is_active)
VALUES ('11111111-1111-1111-1111-111111111111', '55555555-5555-5555-5555-555555555555',
        'El-Dawa', 'شركة الدواء', 'SUP-001', 'supplier@local.test', '01000000000', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO medicines (tenant_id, id, sku, trade_name_ar, form, is_active)
VALUES ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444444', 'PARA-500', 'بنادول 500', 'tablet', true),
       ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444445', 'AMOX-250', 'أموكسيسيلين 250', 'capsule', true)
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

INSERT INTO products (tenant_id, id, name, name_ar, scientific_name, barcode, sku, dosage_form, strength, unit_of_measure, is_active)
VALUES ('11111111-1111-1111-1111-111111111111', '88888888-8888-8888-8888-888888888881',
        'Panadol 500', 'بنادول 500', 'Paracetamol', '6221001', 'PARA-500', 'أقراص', '500 مجم', 'علبة', true),
       ('11111111-1111-1111-1111-111111111111', '88888888-8888-8888-8888-888888888882',
        'Amoxicillin 250', 'أموكسيسيلين 250', 'Amoxicillin', '6221002', 'AMOX-250', 'كبسولات', '250 مجم', 'علبة', true)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO purchase_orders (tenant_id, id, order_number, supplier_id, warehouse_id, status, order_date, total_amount, notes)
VALUES ('11111111-1111-1111-1111-111111111111', '99999999-9999-9999-9999-999999999999',
        'PO-2026-0001', '55555555-5555-5555-5555-555555555555',
        '22222222-2222-2222-2222-222222222222', 'pending', CURRENT_DATE, 110.00, 'أمر شراء اختبار محلي')
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO purchase_order_items (tenant_id, id, purchase_order_id, product_id, quantity, unit_price,
                                  discount_percent, batch_number, expiry_date)
VALUES ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001',
        '99999999-9999-9999-9999-999999999999', '88888888-8888-8888-8888-888888888881',
        10, 5.0000, 0, 'B-2026-01', '2027-12-31'),
       ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002',
        '99999999-9999-9999-9999-999999999999', '88888888-8888-8888-8888-888888888882',
        20, 3.0000, 0, 'B-2026-02', '2027-06-30')
ON CONFLICT (tenant_id, id) DO NOTHING;

-- PostgREST يتصل بدور التطبيق: بدون هذه المنح ترفضه الجداول المحلية
GRANT SELECT, INSERT, UPDATE, DELETE ON products, purchase_orders, purchase_order_items, user_warehouses TO slamtak_app;
