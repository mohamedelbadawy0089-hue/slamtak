-- ============================================================================
-- 0007 — المشتريات في المخطط الجديد: أمر الشراء، ربط الاستلام ببنده،
--        وأعمدة المورّد التي تقرأها الشاشتان
--
-- المشكلة: 0001 يبدأ من الإيصال (goods_receipts) ولا يعرف «أمر شراء» أصلًا،
-- فالشاشتان تقرآن purchase_orders/purchase_order_items/products — وهي جداول
-- النظام القديم غير الموجودة هنا — وsuppliers.code/name_ar/email غير الموجودة
-- كذلك. النتيجة في الإنتاج: 42P01/42703 وكل شاشة فارغة.
--
-- القرار (ADR-029):
--   1) purchase_orders و purchase_order_items كيانان حقيقيان ناقصان في المخطط
--      الجديد، فيدخلان الهجرات كجدولين كاملين (عزل tenant + RLS + FKs)، لا
--      كجداول توافق محلية.
--   2) products ليس كيانًا: هو الاسم القديم لـmedicines. لا يُعاد إنشاؤه ولا
--      تُصنع له نسخة؛ الشاشتان تقرآن medicines مباشرة.
--   3) suppliers: code و email عمودان حقيقيان يُضافان. name_ar لا يُضاف لأن
--      suppliers.name هو الاسم العربي أصلًا، والشاشات تقرأ name.
--   4) تقدّم الاستلام لا يُحفظ في الجلسة: goods_receipts.purchase_order_id
--      و goods_receipt_items.purchase_order_item_id يربطان كل إيصال ببنده،
--      فتُجمع الكميات المستلمة من القاعدة بعد أي إعادة تحميل.
--
-- app.post_receipt تُعاد بنسخة تقبل أمر الشراء: تتحقق أن البند يخص الأمر
-- والمورد والمخزن والصنف والوحدة، وتمنع استلامًا يتجاوز المطلوب (مع FOR UPDATE
-- على بند الأمر لمنع التجاوز المتزامن)، وتُحدّث حالة الأمر بعد الترحيل.
-- ============================================================================

-- ------------------------------------------------- 1) أعمدة المورّد الحقيقية
ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS code  text,
  ADD COLUMN IF NOT EXISTS email text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_code
  ON public.suppliers (tenant_id, code)
  WHERE code IS NOT NULL;

COMMENT ON COLUMN public.suppliers.code IS
  'كود المورّد داخل الحساب (اختياري). الاسم المعروض هو suppliers.name — لا عمود name_ar.';

-- ------------------------------------------------------- 2) أمر الشراء وبنوده
CREATE TABLE public.purchase_orders (
  tenant_id       uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  order_number    text NOT NULL,
  supplier_id     uuid NOT NULL,
  warehouse_id    uuid NOT NULL,
  status          text NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','pending','pending_approval','approved',
                                    'ordered','partially_received','received','cancelled')),
  order_date      date NOT NULL DEFAULT CURRENT_DATE,
  expected_date   date,
  subtotal        numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  notes           text,
  created_by      uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, order_number),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);

CREATE INDEX idx_purchase_orders_status
  ON public.purchase_orders (tenant_id, status, created_at DESC);

CREATE TABLE public.purchase_order_items (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL,
  medicine_id       uuid NOT NULL,
  -- وحدة الشراء؛ فارغة = الوحدة الأساسية للصنف. الكميات في الاستلام تُقارن
  -- بالمطلوب بعد التحويل، فلا تُخلط علبة بشريط.
  unit_id           uuid,
  quantity          numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_price        numeric(14,4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  discount_percent  numeric(5,2) NOT NULL DEFAULT 0
                    CHECK (discount_percent >= 0 AND discount_percent <= 100),
  batch_number      text,
  expiry_date       date,
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, purchase_order_id)
    REFERENCES purchase_orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, medicine_id) REFERENCES medicines (tenant_id, id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES units (tenant_id, id),
  -- لا استلام بلا تشغيلة وانتهاء، فلا معنى لسطر بلا انتهاء
  CHECK (expiry_date IS NULL OR batch_number IS NOT NULL)
);

CREATE INDEX idx_purchase_order_items_po
  ON public.purchase_order_items (tenant_id, purchase_order_id);

-- --------------------------------------------------- 3) ربط الاستلام بالبند
ALTER TABLE public.goods_receipts
  ADD COLUMN IF NOT EXISTS purchase_order_id uuid;
ALTER TABLE public.goods_receipt_items
  ADD COLUMN IF NOT EXISTS purchase_order_item_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.goods_receipts'::regclass
       AND conname  = 'fk_goods_receipts_purchase_order'
  ) THEN
    ALTER TABLE public.goods_receipts
      ADD CONSTRAINT fk_goods_receipts_purchase_order
      FOREIGN KEY (tenant_id, purchase_order_id)
      REFERENCES public.purchase_orders (tenant_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.goods_receipt_items'::regclass
       AND conname  = 'fk_goods_receipt_items_purchase_order_item'
  ) THEN
    ALTER TABLE public.goods_receipt_items
      ADD CONSTRAINT fk_goods_receipt_items_purchase_order_item
      FOREIGN KEY (tenant_id, purchase_order_item_id)
      REFERENCES public.purchase_order_items (tenant_id, id);
  END IF;
END $$;

-- مصدر التقدّم في الشاشة: إيصالات الأمر المرحّلة وبنودها
CREATE INDEX IF NOT EXISTS idx_goods_receipts_purchase_order
  ON public.goods_receipts (tenant_id, purchase_order_id)
  WHERE purchase_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_goods_receipt_items_purchase_order_item
  ON public.goods_receipt_items (tenant_id, purchase_order_item_id)
  WHERE purchase_order_item_id IS NOT NULL;

-- --------------------------------- 4) العزل والامتيازات على الجدولين الجديدين
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['purchase_orders','purchase_order_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON public.%I
        FOR ALL TO slamtak_app
        USING (tenant_id = app.current_tenant_id())
        WITH CHECK (tenant_id = app.current_tenant_id())
    $f$, t);
    -- كما في 0001: لا يجوز أن ينتقل صف بين حسابين بتحديث
    EXECUTE format(
      'CREATE TRIGGER trg_tenant_immutable BEFORE UPDATE ON public.%I
       FOR EACH ROW EXECUTE FUNCTION app.prevent_tenant_change()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO slamtak_app', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I TO slamtak_owner', t);
  END LOOP;
END $$;

-- ------------------------------ 5) post_receipt: أمر الشراء والتجاوز
-- التوقيع يتغيّر (p_purchase_order)، فالنسخة القديمة تُحذف صراحةً لتبقى دالة
-- واحدة في app (ثابت العدّ في check-security-invariants).
DROP FUNCTION IF EXISTS public.post_receipt(uuid, uuid, jsonb, text, text);
DROP FUNCTION IF EXISTS app.post_receipt(uuid, uuid, jsonb, text, text);

CREATE FUNCTION app.post_receipt(
  p_supplier        uuid,
  p_warehouse       uuid,
  p_lines           jsonb,
  p_idempotency_key text,
  p_purchase_order  uuid DEFAULT NULL,
  p_notes           text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant      uuid := app.current_tenant_id();
  v_user        uuid := app.current_user_id();
  v_key         text := btrim(coalesce(p_idempotency_key, ''));
  v_idx         int;
  v_entry       jsonb;
  v_norm        jsonb := '[]'::jsonb;   -- للكِتابة والإرجاع
  v_cmp         jsonb := '[]'::jsonb;   -- للمقارنة عند إعادة الإرسال
  v_line        record;
  v_med         uuid;
  v_unit        uuid;
  v_qty         numeric;
  v_cost        numeric;
  v_factor      numeric;
  v_qty_base    numeric;
  v_cost_base   numeric;
  v_total       numeric;
  v_batch_no    text;
  v_expiry      date;
  v_mfg         date;
  v_batch       uuid;
  v_loc         uuid;
  v_receipt     uuid;
  v_doc         text;
  v_status      text;
  v_received    timestamptz;
  v_prev_supp   uuid;
  v_prev_wh     uuid;
  v_prev_po     uuid;
  v_prev_cmp    jsonb;
  v_replayed    boolean := false;
  v_out         jsonb;
  v_qty_sum     numeric;
  v_value_sum   numeric;
  v_po          uuid := p_purchase_order;   -- أمر الشراء، يُستنتج من البنود إن لم يُمرَّر
  v_poi         uuid;
  v_poi_po      uuid;
  v_po_med      uuid;
  v_po_unit     uuid;
  v_po_ordered  numeric;
  v_po_recv     numeric;
  v_po_factor   numeric;
  v_seen        jsonb := '{}'::jsonb;       -- بنود الإيصال نفسها، قبل الكتابة
  v_loose       int;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'RECEIPT_TENANT_CONTEXT_REQUIRED: لا سياق حساب في الجلسة'
      USING ERRCODE = '42501';
  END IF;

  IF NOT app.has_permission('purchasing.receipt.create') THEN
    RAISE EXCEPTION 'RECEIPT_PERMISSION_DENIED: تسجيل الاستلام يحتاج purchasing.receipt.create'
      USING ERRCODE = '42501';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'RECEIPT_ITEMS_REQUIRED: بنود الاستلام مصفوفة JSON غير فارغة'
      USING ERRCODE = '22023';
  END IF;

  IF v_key = '' THEN
    RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_KEY_REQUIRED: مفتاح التكرار إلزامي ومنع الاستلام المزدوج يتوقف عليه'
      USING ERRCODE = '22023';
  END IF;

  IF p_supplier IS NULL OR NOT EXISTS (
    SELECT 1 FROM suppliers s
     WHERE s.tenant_id = v_tenant AND s.id = p_supplier AND s.is_active
  ) THEN
    RAISE EXCEPTION 'RECEIPT_SCOPE_INVALID: المورد غير موجود في هذا الحساب أو غير نشط'
      USING ERRCODE = '42501';
  END IF;

  IF p_warehouse IS NULL OR NOT EXISTS (
    SELECT 1 FROM warehouses w
     WHERE w.tenant_id = v_tenant AND w.id = p_warehouse AND w.is_active
  ) THEN
    RAISE EXCEPTION 'RECEIPT_SCOPE_INVALID: المخزن غير موجود في هذا الحساب أو غير نشط'
      USING ERRCODE = '42501';
  END IF;

  -- كل حركة تحتاج موقعًا؛ الافتراضي يُنشأ مع المخزن ولا يُخمَّن هنا.
  SELECT l.id INTO v_loc
    FROM storage_locations l
   WHERE l.tenant_id = v_tenant AND l.warehouse_id = p_warehouse AND l.is_default;

  IF v_loc IS NULL THEN
    RAISE EXCEPTION 'RECEIPT_LOCATION_MISSING: المخزن % بلا موقع افتراضي', p_warehouse
      USING ERRCODE = '55000';
  END IF;

  -- ---------------------------------------------------- قراءة البنود والتحقق
  FOR v_idx IN 0 .. jsonb_array_length(p_lines) - 1 LOOP
    v_entry := p_lines -> v_idx;

    IF v_entry IS NULL OR jsonb_typeof(v_entry) <> 'object' THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_LINE: البند % ليس كائنًا', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    IF nullif(btrim(coalesce(v_entry ->> 'medicine_id', '')), '') IS NULL
       OR nullif(btrim(coalesce(v_entry ->> 'unit_id', '')), '') IS NULL THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_LINE: البند % بلا medicine_id أو unit_id', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_med  := (v_entry ->> 'medicine_id')::uuid;
      v_unit := (v_entry ->> 'unit_id')::uuid;
      v_qty  := (v_entry ->> 'qty')::numeric;
      v_cost := (v_entry ->> 'unit_cost')::numeric;
      v_mfg  := nullif(btrim(coalesce(v_entry ->> 'manufacture_date', '')), '')::date;
    EXCEPTION
      WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow THEN
        RAISE EXCEPTION 'RECEIPT_INVALID_LINE: معرّف أو رقم أو تاريخ غير صالح في البند %', v_idx + 1
          USING ERRCODE = '22023';
    END;

    IF v_qty IS NULL OR v_qty <= 0 OR v_qty <> round(v_qty, 3) THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_QTY: كمية البند % يجب أن تكون أكبر من صفر وبثلاث منازل على الأكثر (%)',
        v_idx + 1, v_qty
        USING ERRCODE = '22023';
    END IF;

    IF v_cost IS NULL OR v_cost < 0 OR v_cost <> round(v_cost, 4) THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_COST: تكلفة البند % يجب أن تكون غير سالبة بأربع منازل على الأكثر (%)',
        v_idx + 1, v_cost
        USING ERRCODE = '22023';
    END IF;

    v_batch_no := btrim(coalesce(v_entry ->> 'batch_no', ''));
    IF v_batch_no = '' THEN
      RAISE EXCEPTION 'RECEIPT_BATCH_REQUIRED: البند % بلا رقم تشغيلة — لا استلام بلا تشغيلة', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_expiry := nullif(btrim(coalesce(v_entry ->> 'expiry_date', '')), '')::date;
    EXCEPTION
      WHEN invalid_text_representation OR datetime_field_overflow THEN
        RAISE EXCEPTION 'RECEIPT_EXPIRY_REQUIRED: تاريخ انتهاء البند % غير صالح', v_idx + 1
          USING ERRCODE = '22023';
    END;

    IF v_expiry IS NULL THEN
      RAISE EXCEPTION 'RECEIPT_EXPIRY_REQUIRED: البند % بلا تاريخ انتهاء — لا استلام بلا انتهاء', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    IF v_mfg IS NOT NULL AND v_mfg > v_expiry THEN
      RAISE EXCEPTION 'RECEIPT_EXPIRY_REQUIRED: تاريخ إنتاج البند % بعد انتهائه', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM medicines m WHERE m.tenant_id = v_tenant AND m.id = v_med
    ) THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_LINE: الصنف في البند % لا يخص هذا الحساب', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    SELECT mu.factor INTO v_factor
      FROM medicine_units mu
     WHERE mu.tenant_id = v_tenant AND mu.medicine_id = v_med AND mu.unit_id = v_unit;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RECEIPT_UNIT_NOT_FOUND: وحدة البند % غير معرّفة لهذا الصنف', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    v_qty_base := round(v_qty * v_factor, 3);
    IF v_qty_base <= 0 THEN
      RAISE EXCEPTION 'RECEIPT_INVALID_QTY: كمية البند % تصبح صفرًا بعد التحويل للوحدة الأساسية', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    v_total     := v_qty * v_cost;
    v_cost_base := round(v_total / v_qty_base, 4);

    -- ------------------------------------------- بند أمر الشراء (إن وُجد)
    v_poi := NULL;
    IF nullif(btrim(coalesce(v_entry ->> 'purchase_order_item_id', '')), '') IS NOT NULL THEN
      BEGIN
        v_poi := (v_entry ->> 'purchase_order_item_id')::uuid;
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'RECEIPT_INVALID_LINE: purchase_order_item_id غير صالح في البند %', v_idx + 1
          USING ERRCODE = '22023';
      END;
    END IF;

    IF v_poi IS NOT NULL THEN
      -- FOR UPDATE يحجز بند الأمر حتى نهاية المعاملة: استلامان متزامنان
      -- لا يمكن أن يتجاوزا المطلوب معًا.
      SELECT i.purchase_order_id, i.medicine_id, i.unit_id, i.quantity
        INTO v_poi_po, v_po_med, v_po_unit, v_po_ordered
        FROM purchase_order_items i
       WHERE i.tenant_id = v_tenant AND i.id = v_poi
         FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'RECEIPT_PO_ITEM_NOT_FOUND: بند أمر الشراء في السطر % غير موجود في هذا الحساب', v_idx + 1
          USING ERRCODE = '42501';
      END IF;

      -- بنود الإيصال الواحد لا تخص أكثر من أمر شراء واحد، وأمر الشراء الممرَّر
      -- من الواجهة يجب أن يطابق ما تقوله البنود.
      IF v_po IS NULL THEN
        v_po := v_poi_po;
      ELSIF v_po <> v_poi_po THEN
        RAISE EXCEPTION 'RECEIPT_PO_MISMATCH: بند السطر % يخص أمر شراء غير الممرَّر أو غير بنود الإيصال', v_idx + 1
          USING ERRCODE = '22023';
      END IF;

      IF v_po_med <> v_med THEN
        RAISE EXCEPTION 'RECEIPT_PO_ITEM_MISMATCH: صنف السطر % لا يطابق صنف أمر الشراء', v_idx + 1
          USING ERRCODE = '22023';
      END IF;

      IF v_po_unit IS NOT NULL AND v_po_unit <> v_unit THEN
        RAISE EXCEPTION 'RECEIPT_PO_UNIT_MISMATCH: وحدة السطر % تخالف وحدة أمر الشراء (%)', v_idx + 1, v_po_unit
          USING ERRCODE = '22023';
      END IF;

      -- المطلوب بوحدة أساسية: الوحدة الفارغة في بند الأمر تعني الوحدة الأساسية.
      v_po_factor := CASE WHEN v_po_unit IS NULL THEN 1 ELSE v_factor END;

      SELECT coalesce(sum(gi.qty), 0) INTO v_po_recv
        FROM goods_receipt_items gi
        JOIN goods_receipts gr
          ON gr.tenant_id = gi.tenant_id AND gr.id = gi.receipt_id
       WHERE gi.tenant_id = v_tenant
         AND gi.purchase_order_item_id = v_poi
         AND gr.status = 'posted';

      IF v_po_recv
         + coalesce(nullif(v_seen ->> v_poi::text, '')::numeric, 0)
         + v_qty_base
         > v_po_ordered * v_po_factor + 0.0005 THEN
        RAISE EXCEPTION 'RECEIPT_QTY_EXCEEDS_ORDER: السطر % يتجاوز المطلوب: مستلم % من % (وحدة أساسية)',
          v_idx + 1,
          v_po_recv + coalesce(nullif(v_seen ->> v_poi::text, '')::numeric, 0),
          v_po_ordered * v_po_factor
          USING ERRCODE = '23514';
      END IF;

      v_seen := jsonb_set(
        v_seen,
        ARRAY[v_poi::text],
        to_jsonb(coalesce(nullif(v_seen ->> v_poi::text, '')::numeric, 0) + v_qty_base),
        true);
    END IF;

    v_norm := v_norm || jsonb_build_object(
      'medicine_id',           v_med,
      'unit_id',               v_unit,
      'qty_entered',           v_qty,
      'unit_cost_entered',     v_cost,
      'qty_base',              v_qty_base,
      'unit_cost_base',        v_cost_base,
      'batch_no',              v_batch_no,
      'expiry_date',           v_expiry,
      'manufacture_date',      v_mfg,
      'purchase_order_item_id', v_poi);

    v_cmp := v_cmp || jsonb_build_object(
      'medicine_id',           v_med,
      'unit_id',               v_unit,
      'qty_entered',           v_qty,
      'unit_cost_entered',     v_cost,
      'batch_no',              v_batch_no,
      'expiry_date',           v_expiry,
      'purchase_order_item_id', v_poi);
  END LOOP;

  -- أمر شراء ببنود بلا ربط: التقدّم لا يُحسب، فلا يُقبل.
  IF v_po IS NOT NULL THEN
    SELECT count(*) INTO v_loose
      FROM jsonb_array_elements(p_lines) e
     WHERE nullif(btrim(coalesce(e ->> 'purchase_order_item_id', '')), '') IS NULL;

    IF v_loose > 0 THEN
      RAISE EXCEPTION 'RECEIPT_PO_ITEM_REQUIRED: % بندًا بلا purchase_order_item_id مع أمر شراء — التقدّم يحتاج الربط', v_loose
        USING ERRCODE = '22023';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM purchase_orders o
       WHERE o.tenant_id = v_tenant AND o.id = v_po
         AND o.supplier_id = p_supplier AND o.warehouse_id = p_warehouse
         AND o.status <> 'cancelled'
    ) THEN
      RAISE EXCEPTION 'RECEIPT_SCOPE_INVALID: أمر الشراء % لا يخص هذا المورد/المخزن أو ملغى', v_po
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- ترتيب ثابت: يمنع deadlock بين إيصالين متزامنين ويجعل المقارنة مستقلة عن ترتيب الواجهة
  SELECT coalesce(jsonb_agg(e ORDER BY e ->> 'medicine_id', e ->> 'batch_no',
                                     e ->> 'expiry_date', e ->> 'unit_id'), '[]'::jsonb)
    INTO v_norm FROM jsonb_array_elements(v_norm) AS e;

  SELECT coalesce(jsonb_agg(e ORDER BY e ->> 'medicine_id', e ->> 'batch_no',
                                     e ->> 'expiry_date', e ->> 'unit_id'), '[]'::jsonb)
    INTO v_cmp FROM jsonb_array_elements(v_cmp) AS e;

  -- ---------------------------------------------- حجز المفتاح قبل أي كتابة
  -- ملاحظة: الترقيم يُستهلك حتى عند التعارض، كما في post_sale؛ لا فجوة رصيد،
  -- لكن قد تُفقد أرقام مستندات عند إعادة الإرسال المتزامنة.
  INSERT INTO goods_receipts
    (tenant_id, doc_number, supplier_id, warehouse_id, status, idempotency_key,
     purchase_order_id, created_by, notes)
  VALUES
    (v_tenant,
     app.next_document_number(v_tenant, 'receipt', extract(year FROM CURRENT_DATE)::int),
     p_supplier, p_warehouse, 'draft', v_key, v_po, v_user,
     nullif(btrim(coalesce(p_notes, '')), ''))
  ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_receipt;

  IF v_receipt IS NULL THEN
    -- إعادة إرسال: الإيصال موجود بالمفتاح نفسه
    SELECT r.id, r.doc_number, r.status, r.received_at, r.supplier_id, r.warehouse_id, r.purchase_order_id
      INTO v_receipt, v_doc, v_status, v_received, v_prev_supp, v_prev_wh, v_prev_po
      FROM goods_receipts r
     WHERE r.tenant_id = v_tenant AND r.idempotency_key = v_key;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_STATE: المفتاح % محجوز بلا إيصال', v_key
        USING ERRCODE = '55000';
    END IF;

    IF v_status <> 'posted' THEN
      RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_STATE: الإيصال % حالته % وليست posted', v_doc, v_status
        USING ERRCODE = '55000';
    END IF;

    IF v_prev_supp <> p_supplier OR v_prev_wh <> p_warehouse
       OR v_prev_po IS DISTINCT FROM v_po THEN
      RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_KEY_REUSED: المفتاح % أُستخدم لاستلام آخر بمورد أو مخزن أو أمر شراء مختلف', v_key
        USING ERRCODE = '23505';
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'medicine_id',           i.medicine_id,
             'unit_id',               i.unit_id,
             'qty_entered',           i.qty_entered,
             'unit_cost_entered',     i.unit_cost_entered,
             'batch_no',              b.batch_no,
             'expiry_date',           b.expiry_date,
             'purchase_order_item_id', i.purchase_order_item_id)
           ORDER BY i.medicine_id, b.batch_no, b.expiry_date, i.unit_id), '[]'::jsonb)
      INTO v_prev_cmp
      FROM goods_receipt_items i
      JOIN batches b ON b.tenant_id = i.tenant_id AND b.id = i.batch_id
     WHERE i.tenant_id = v_tenant AND i.receipt_id = v_receipt;

    IF v_prev_cmp <> v_cmp THEN
      RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_KEY_REUSED: المفتاح % أُستخدم لاستلام آخر ببنود مختلفة', v_key
        USING ERRCODE = '23505';
    END IF;

    v_replayed := true;
  ELSE
    -- ------------------------------------------------------ الكتابة الفعلية
    FOR v_line IN SELECT e FROM jsonb_array_elements(v_norm) AS e LOOP
      v_med      := (v_line.e ->> 'medicine_id')::uuid;
      v_batch_no := v_line.e ->> 'batch_no';
      v_expiry   := (v_line.e ->> 'expiry_date')::date;
      v_qty_base := (v_line.e ->> 'qty_base')::numeric;
      v_cost_base := (v_line.e ->> 'unit_cost_base')::numeric;
      v_poi      := nullif(v_line.e ->> 'purchase_order_item_id', '')::uuid;

      -- التشغيلة مفتاح طبيعي مشترك بين الإيصالات؛ لا تُحدَّث بياناتها هنا.
      INSERT INTO batches
        (tenant_id, medicine_id, batch_no, expiry_date, manufacture_date, supplier_id, status)
      VALUES
        (v_tenant, v_med, v_batch_no, v_expiry,
         nullif(v_line.e ->> 'manufacture_date', '')::date, p_supplier, 'active')
      ON CONFLICT (tenant_id, medicine_id, batch_no, expiry_date) DO NOTHING;

      SELECT b.id INTO v_batch
        FROM batches b
       WHERE b.tenant_id = v_tenant AND b.medicine_id = v_med
         AND b.batch_no = v_batch_no AND b.expiry_date = v_expiry;

      INSERT INTO goods_receipt_items
        (tenant_id, receipt_id, medicine_id, batch_id, qty, unit_cost,
         unit_id, qty_entered, unit_cost_entered, purchase_order_item_id)
      VALUES
        (v_tenant, v_receipt, v_med, v_batch, v_qty_base, v_cost_base,
         (v_line.e ->> 'unit_id')::uuid,
         (v_line.e ->> 'qty_entered')::numeric,
         (v_line.e ->> 'unit_cost_entered')::numeric,
         v_poi);

      -- الرصيد لا يُكتب هنا: trg_apply_stock_movement يطبّق الحركة على stock_batches
      INSERT INTO stock_movements
        (tenant_id, warehouse_id, location_id, medicine_id, batch_id,
         movement_type, qty_delta, unit_cost, ref_type, ref_id, created_by)
      VALUES
        (v_tenant, p_warehouse, v_loc, v_med, v_batch,
         'receipt', v_qty_base, v_cost_base, 'goods_receipt', v_receipt, v_user);
    END LOOP;

    UPDATE goods_receipts
       SET status      = 'posted',
           received_at = now(),
           posted_by   = v_user,
           posted_at   = now()
     WHERE tenant_id = v_tenant AND id = v_receipt
    RETURNING doc_number, status, received_at INTO v_doc, v_status, v_received;

    -- ------------------------------------------------- حالة أمر الشراء
    -- تُحسب من الإيصالات المرحّلة، فلا تعتمد على ما تحفظه الشاشة.
    IF v_po IS NOT NULL THEN
      WITH rec AS (
        SELECT gi.purchase_order_item_id AS poi, sum(gi.qty) AS qty_base
          FROM goods_receipt_items gi
          JOIN goods_receipts gr
            ON gr.tenant_id = gi.tenant_id AND gr.id = gi.receipt_id
         WHERE gi.tenant_id = v_tenant
           AND gr.status = 'posted'
           AND gi.purchase_order_item_id IS NOT NULL
         GROUP BY 1
      ), judged AS (
        SELECT count(*) AS n,
               bool_and(coalesce(rec.qty_base, 0)
                        >= i.quantity * coalesce(mu.factor, 1) - 0.0005) AS done
          FROM purchase_order_items i
          LEFT JOIN rec ON rec.poi = i.id
          LEFT JOIN medicine_units mu
            ON mu.tenant_id = i.tenant_id
           AND mu.medicine_id = i.medicine_id
           AND mu.unit_id = i.unit_id
         WHERE i.tenant_id = v_tenant AND i.purchase_order_id = v_po
      )
      UPDATE purchase_orders o
         SET status = CASE WHEN judged.done THEN 'received' ELSE 'partially_received' END,
             updated_at = now()
        FROM judged
       WHERE o.tenant_id = v_tenant AND o.id = v_po
         AND judged.n > 0
         AND o.status <> 'cancelled';
    END IF;
  END IF;

  -- --------------------------------------------------------------- المخرجات
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'medicine_id',        i.medicine_id,
           'batch_id',           i.batch_id,
           'batch_no',           b.batch_no,
           'expiry_date',        b.expiry_date,
           'unit_id',            i.unit_id,
           'qty_entered',        i.qty_entered,
           'qty_base',           i.qty,
           'unit_cost_entered',  i.unit_cost_entered,
           'unit_cost_base',     i.unit_cost,
           'purchase_order_item_id', i.purchase_order_item_id,
           'qty_on_hand_after',  coalesce(sb.qty_on_hand, 0))
         ORDER BY i.medicine_id, b.batch_no, b.expiry_date, i.unit_id), '[]'::jsonb),
         coalesce(sum(i.qty), 0),
         coalesce(sum(round(i.qty * i.unit_cost, 4)), 0)
    INTO v_out, v_qty_sum, v_value_sum
    FROM goods_receipt_items i
    JOIN batches b ON b.tenant_id = i.tenant_id AND b.id = i.batch_id
    LEFT JOIN stock_batches sb
      ON sb.tenant_id = i.tenant_id AND sb.warehouse_id = p_warehouse
     AND sb.location_id = v_loc AND sb.batch_id = i.batch_id
   WHERE i.tenant_id = v_tenant AND i.receipt_id = v_receipt;

  RETURN jsonb_build_object(
    'receipt_id',  v_receipt,
    'doc_number',  v_doc,
    'status',      v_status,
    'received_at', v_received,
    'replayed',    v_replayed,
    'purchase_order_id', v_po,
    'lines',       v_out,
    'totals',      jsonb_build_object(
                     'lines',    jsonb_array_length(v_out),
                     'qty_base', v_qty_sum,
                     'value',    v_value_sum));
END $$;

REVOKE ALL ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, uuid, text) TO slamtak_app;

COMMENT ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, uuid, text) IS
  'استلام بضاعة ذرّي: إيصال + بنود + تشغيلات + حركة receipt، مربوط بأمر الشراء وبنده. الرصيد يُحدَّث بالـtrigger فقط.';

-- ----------------------------------------------------------------------------
-- غلاف عام للاستدعاء من المتصفح
--
-- PostgREST لا يعرض دوال المخططات غير الأولى (app) لطلبات /rpc/، فالغلاف في
-- public يفوّض للدالة المحروسة كما هي: كل التحقق والكتابة داخل app.post_receipt.
-- ----------------------------------------------------------------------------
CREATE FUNCTION public.post_receipt(
  p_supplier        uuid,
  p_warehouse       uuid,
  p_lines           jsonb,
  p_idempotency_key text,
  p_purchase_order  uuid DEFAULT NULL,
  p_notes           text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = app, public, pg_temp AS $$
  SELECT app.post_receipt(p_supplier, p_warehouse, p_lines, p_idempotency_key, p_purchase_order, p_notes)
$$;

REVOKE ALL ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, uuid, text) TO slamtak_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.post_receipt(uuid, uuid, jsonb, text, uuid, text) TO authenticated;
    GRANT EXECUTE ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, uuid, text) TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    GRANT EXECUTE ON FUNCTION app.set_request_context() TO authenticator;
  END IF;
END $$;
