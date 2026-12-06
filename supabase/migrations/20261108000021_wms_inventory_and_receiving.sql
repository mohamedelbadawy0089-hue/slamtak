-- ============================================================================
-- 0021 — دوال شاشتي المخزون والاستلام على مخطط 20261108 الفعلي
--
-- المشكلة: شاشتا /inventory و/receiving تناديان سبع دوال wms_* غير موجودة في أي
-- هجرة داخل المستودع (موجودة في قاعدة الإنتاج القديمة فقط، على جداول products
-- وinventory). فبعد بناء المخطط من 20261108 تفشل الشاشتان كليًا.
--
-- القرار: إعادة بناء السبع على الجداول الفعلية، بنفس العقد الذي تقرأه الواجهة
-- (أسماء الحقول كما في public/app.js):
--   * wms_stock_list      → stock_batches + batches + medicines + medicine_units
--   * wms_movements_list  → stock_movements + goods_receipts/sales_invoices للرقم
--   * wms_po_list         → purchase_orders + purchase_order_items، والمتبقي =
--                            المطلوب (محوّلًا للوحدة الأساسية) − المستلم في
--                            الإيصالات المرحّلة فقط (goods_receipt_items.qty)
--   * wms_gr_list         → goods_receipts + بنودها
--   * wms_gr_create       → مسودة إيصال من أمر شراء (بتشغيلة تُنشأ إن لزمت)
--   * wms_gr_post         → ترحيل المسودة بحركة receipt؛ الرصيد يُحدَّث بالـtrigger
--   * wms_gr_cancel       → إلغاء مسودة (المرحّل غير قابل للإلغاء: لا عكس أثر)
--
-- الثوابت: الحساب والفاعل من سياق الطلب (app.current_tenant_id/user_id)، والمخزن
-- من عضوية الفاعل النشطة (tenant_memberships) لا من وسيط العميل — والواجهة لا
-- ترسل مخزنًا. القراءة تحتاج inventory.read أو purchasing.read، والكتابة
-- purchasing.receipt.create. كل الدوال SECURITY DEFINER وبحث_path ثابت.
--
-- ملاحظة صدق: عمود «تجهيز» في شاشة المخزون لا مقابل له في هذا المخطط (لا حالة
-- staging في stock_batches)، فيُعاد صفرًا صريحًا بدل تخمينه من qty_reserved.
-- ============================================================================

-- ------------------------------------------------------- نطاق الفاعل والمخزن
CREATE OR REPLACE FUNCTION app.wms_require_warehouse(p_permission text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_user   uuid := app.current_user_id();
  v_wh     uuid;
BEGIN
  IF v_tenant IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'WMS_NO_CONTEXT: لا سياق حساب في الجلسة' USING ERRCODE = '42501';
  END IF;
  IF p_permission IS NOT NULL AND NOT app.has_permission(p_permission) THEN
    RAISE EXCEPTION 'WMS_PERMISSION_DENIED: تحتاج %', p_permission USING ERRCODE = '42501';
  END IF;

  SELECT m.warehouse_id INTO v_wh
    FROM tenant_memberships m
   WHERE m.tenant_id = v_tenant AND m.user_id = v_user AND m.status = 'active'
   LIMIT 1;

  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'WMS_NO_WAREHOUSE: حسابك غير مرتبط بمخزن' USING ERRCODE = '42501';
  END IF;
  RETURN v_wh;
END $$;
REVOKE ALL ON FUNCTION app.wms_require_warehouse(text) FROM PUBLIC;

-- ------------------------------------------------------------ 1) المخزون FEFO
CREATE OR REPLACE FUNCTION public.wms_stock_list(
  p_search text DEFAULT '', p_status text DEFAULT 'all',
  p_limit int DEFAULT 200, p_offset int DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_wh     uuid;
  v_term   text := btrim(coalesce(p_search, ''));
  v_status text := lower(btrim(coalesce(p_status, 'all')));
  v_limit  int  := least(greatest(coalesce(p_limit, 200), 1), 500);
  v_offset int  := greatest(coalesce(p_offset, 0), 0);
  v_rows   jsonb;
  v_total  int;
BEGIN
  v_wh := app.wms_require_warehouse('inventory.read');

  WITH agg AS (
    SELECT sb.medicine_id,
           sb.batch_id,
           sum(CASE WHEN sb.status = 'available' THEN greatest(sb.qty_on_hand - sb.qty_reserved, 0) ELSE 0 END) AS available_qty,
           sum(CASE WHEN sb.status = 'available' THEN sb.qty_reserved ELSE 0 END) AS reserved_qty,
           sum(CASE WHEN sb.status = 'quarantine' THEN sb.qty_on_hand ELSE 0 END) AS quarantine_qty,
           sum(CASE WHEN sb.status = 'damaged'    THEN sb.qty_on_hand ELSE 0 END) AS damaged_qty,
           sum(CASE WHEN b.expiry_date < CURRENT_DATE OR b.status = 'expired' THEN sb.qty_on_hand ELSE 0 END) AS expired_qty
      FROM stock_batches sb
      JOIN batches b ON b.tenant_id = sb.tenant_id AND b.id = sb.batch_id
     WHERE sb.tenant_id = v_tenant AND sb.warehouse_id = v_wh
     GROUP BY sb.medicine_id, sb.batch_id
  ), detail AS (
    SELECT a.*, m.trade_name_ar AS product_name,
           (SELECT mu.barcode FROM medicine_units mu
             WHERE mu.tenant_id = v_tenant AND mu.medicine_id = a.medicine_id
               AND mu.barcode IS NOT NULL
             ORDER BY mu.is_base DESC LIMIT 1) AS barcode,
           b.batch_no, b.expiry_date,
           CASE
             WHEN a.expired_qty > 0                                          THEN 'expired'
             WHEN a.available_qty <= 0                                       THEN 'out_of_stock'
             WHEN a.quarantine_qty > 0                                       THEN 'quarantine'
             WHEN a.damaged_qty > 0 AND a.available_qty <= 0                 THEN 'damaged'
             ELSE 'available'
           END AS stock_status
      FROM agg a
      JOIN batches  b ON b.tenant_id = v_tenant AND b.id = a.batch_id
      JOIN medicines m ON m.tenant_id = v_tenant AND m.id = a.medicine_id
  ), filtered AS (
    SELECT * FROM detail d
     WHERE (v_term = ''
            OR d.product_name ILIKE '%' || v_term || '%'
            OR d.batch_no     ILIKE '%' || v_term || '%'
            OR coalesce(d.barcode, '') ILIKE '%' || v_term || '%')
       AND (v_status = 'all' OR v_status = '' OR d.stock_status = v_status)
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'medicine_id',          medicine_id,
           'batch_id',             batch_id,
           'product_name',         product_name,
           'barcode',              barcode,
           'batch_number',         batch_no,
           'expiry_date',          expiry_date,
           'available_quantity',   available_qty,
           'reserved_quantity',    reserved_qty,
           'staging_quantity',     0,
           'quarantine_quantity',  quarantine_qty,
           'damaged_quantity',     damaged_qty,
           'expired_quantity',     expired_qty,
           'stock_status',         stock_status
         ) ORDER BY expiry_date, product_name, batch_no), '[]'::jsonb),
         (SELECT count(*)::int FROM filtered)
    INTO v_rows, v_total
    FROM (SELECT * FROM filtered ORDER BY expiry_date, product_name, batch_no
           LIMIT v_limit OFFSET v_offset) page;

  RETURN jsonb_build_object('rows', v_rows, 'total', v_total);
END $$;

-- --------------------------------------------------------------- 2) الحركات
CREATE OR REPLACE FUNCTION public.wms_movements_list(
  p_search text DEFAULT '', p_limit int DEFAULT 100, p_offset int DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_wh     uuid;
  v_term   text := btrim(coalesce(p_search, ''));
  v_limit  int  := least(greatest(coalesce(p_limit, 100), 1), 500);
  v_offset int  := greatest(coalesce(p_offset, 0), 0);
  v_out    jsonb;
BEGIN
  v_wh := app.wms_require_warehouse('inventory.read');

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id',               sm.id,
           'created_at',       sm.occurred_at,
           'movement_type',    sm.movement_type,
           'product_name',     m.trade_name_ar,
           'batch_number',     b.batch_no,
           'quantity',         sm.qty_delta,
           'reference_type',   sm.ref_type,
           'reference_number', coalesce(gr.doc_number, si.doc_number, sm.ref_type)
         ) ORDER BY sm.occurred_at DESC), '[]'::jsonb)
    INTO v_out
    FROM (
      SELECT * FROM stock_movements s
       WHERE s.tenant_id = v_tenant AND s.warehouse_id = v_wh
       ORDER BY s.occurred_at DESC
       LIMIT v_limit OFFSET v_offset
    ) sm
    JOIN batches   b ON b.tenant_id = sm.tenant_id AND b.id = sm.batch_id
    JOIN medicines m ON m.tenant_id = sm.tenant_id AND m.id = sm.medicine_id
    LEFT JOIN goods_receipts gr
      ON sm.ref_type = 'goods_receipt' AND gr.tenant_id = sm.tenant_id AND gr.id = sm.ref_id
    LEFT JOIN sales_invoices si
      ON sm.ref_type = 'sales_invoice' AND si.tenant_id = sm.tenant_id AND si.id = sm.ref_id
   WHERE v_term = ''
      OR m.trade_name_ar ILIKE '%' || v_term || '%'
      OR b.batch_no     ILIKE '%' || v_term || '%'
      OR coalesce(gr.doc_number, si.doc_number, '') ILIKE '%' || v_term || '%'
      OR sm.movement_type ILIKE '%' || v_term || '%';

  RETURN v_out;
END $$;

-- --------------------------------------------------- 3) أوامر الشراء المفتوحة
CREATE OR REPLACE FUNCTION public.wms_po_list(
  p_search text DEFAULT '', p_limit int DEFAULT 50
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_wh     uuid;
  v_term   text := btrim(coalesce(p_search, ''));
  v_limit  int  := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_out    jsonb;
BEGIN
  v_wh := app.wms_require_warehouse('purchasing.read');

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id',            o.id,
           'order_number',  o.order_number,
           'supplier_name', s.name,
           'order_date',    o.order_date,
           'status',        o.status,
           'items',         coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                       'purchase_order_item_id', i.id,
                       'product_id',   i.medicine_id,
                       'product_name', m.trade_name_ar,
                       'unit_id',      i.unit_id,
                       'unit_price',   i.unit_price,
                       'ordered',      ordered.qty_base,
                       'received',     ordered.received_base,
                       'remaining',    greatest(ordered.qty_base - ordered.received_base, 0)
                     ) ORDER BY m.trade_name_ar)
                FROM purchase_order_items i
                JOIN medicines m ON m.tenant_id = i.tenant_id AND m.id = i.medicine_id
                CROSS JOIN LATERAL (
                  SELECT round(i.quantity * coalesce((
                           SELECT mu.factor FROM medicine_units mu
                            WHERE mu.tenant_id = i.tenant_id
                              AND mu.medicine_id = i.medicine_id
                              AND mu.unit_id = i.unit_id), 1), 3) AS qty_base,
                         coalesce((
                           SELECT sum(gi.qty)
                             FROM goods_receipt_items gi
                             JOIN goods_receipts g
                               ON g.tenant_id = gi.tenant_id AND g.id = gi.receipt_id
                            WHERE gi.tenant_id = i.tenant_id
                              AND gi.purchase_order_item_id = i.id
                              AND g.status = 'posted'), 0) AS received_base
                ) ordered
               WHERE i.tenant_id = o.tenant_id AND i.purchase_order_id = o.id
             ), '[]'::jsonb)
         ) ORDER BY o.created_at DESC), '[]'::jsonb)
    INTO v_out
    FROM (
      SELECT * FROM purchase_orders po
       WHERE po.tenant_id = v_tenant AND po.warehouse_id = v_wh
         AND po.status <> 'cancelled'
       ORDER BY po.created_at DESC
       LIMIT v_limit
    ) o
    JOIN suppliers s ON s.tenant_id = o.tenant_id AND s.id = o.supplier_id
   WHERE v_term = ''
      OR o.order_number ILIKE '%' || v_term || '%'
      OR s.name         ILIKE '%' || v_term || '%';

  RETURN v_out;
END $$;

-- ------------------------------------------------- 4) مستندات الاستلام
CREATE OR REPLACE FUNCTION public.wms_gr_list(
  p_search text DEFAULT '', p_status text DEFAULT '', p_limit int DEFAULT 50
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_wh     uuid;
  v_term   text := btrim(coalesce(p_search, ''));
  v_status text := lower(btrim(coalesce(p_status, '')));
  v_limit  int  := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_out    jsonb;
BEGIN
  v_wh := app.wms_require_warehouse('purchasing.read');

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id',                    r.id,
           'receipt_number',        r.doc_number,
           'purchase_order_number', po.order_number,
           'supplier_name',         s.name,
           'status',                r.status,
           'received_at',           r.received_at,
           'items',                 coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                       'medicine_id',       gi.medicine_id,
                       'quantity_received', gi.qty,
                       'unit_cost',         gi.unit_cost))
                FROM goods_receipt_items gi
               WHERE gi.tenant_id = r.tenant_id AND gi.receipt_id = r.id
             ), '[]'::jsonb)
         ) ORDER BY r.doc_number DESC), '[]'::jsonb)
    INTO v_out
    FROM (
      -- goods_receipts في هذا المخطط بلا created_at؛ الترتيب برقم المستند
      SELECT * FROM goods_receipts g
       WHERE g.tenant_id = v_tenant AND g.warehouse_id = v_wh
         AND (v_status = '' OR g.status = v_status)
       ORDER BY g.doc_number DESC
       LIMIT v_limit
    ) r
    JOIN suppliers s ON s.tenant_id = r.tenant_id AND s.id = r.supplier_id
    LEFT JOIN purchase_orders po
      ON po.tenant_id = r.tenant_id AND po.id = r.purchase_order_id
   WHERE v_term = ''
      OR r.doc_number   ILIKE '%' || v_term || '%'
      OR s.name         ILIKE '%' || v_term || '%'
      OR coalesce(po.order_number, '') ILIKE '%' || v_term || '%';

  RETURN v_out;
END $$;

-- --------------------------------------------- 5) إنشاء مسودة استلام من أمر
CREATE OR REPLACE FUNCTION public.wms_gr_create(
  p_purchase_order_id uuid, p_items jsonb, p_notes text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_user   uuid := app.current_user_id();
  v_wh     uuid;
  v_po     record;
  v_entry  jsonb;
  v_idx    int;
  v_med    uuid;
  v_qty    numeric;
  v_cost   numeric;
  v_batch_no text;
  v_expiry date;
  v_batch  uuid;
  v_poi    record;
  v_remaining numeric;
  v_receipt uuid;
  v_doc    text;
BEGIN
  v_wh := app.wms_require_warehouse('purchasing.receipt.create');

  IF p_purchase_order_id IS NULL THEN
    RAISE EXCEPTION 'WMS_PO_REQUIRED: معرّف أمر الشراء مطلوب' USING ERRCODE = '22023';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'WMS_GR_ITEMS_REQUIRED: بنود الاستلام مصفوفة غير فارغة' USING ERRCODE = '22023';
  END IF;

  SELECT o.id, o.order_number, o.supplier_id, o.warehouse_id, o.status
    INTO v_po
    FROM purchase_orders o
   WHERE o.tenant_id = v_tenant AND o.id = p_purchase_order_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WMS_PO_NOT_FOUND: أمر الشراء غير موجود في هذا الحساب' USING ERRCODE = '42501';
  END IF;
  IF v_po.warehouse_id <> v_wh THEN
    RAISE EXCEPTION 'WMS_PO_SCOPE: أمر الشراء يخص مخزنًا غير مخزنك' USING ERRCODE = '42501';
  END IF;
  IF v_po.status IN ('cancelled', 'received') THEN
    RAISE EXCEPTION 'WMS_PO_CLOSED: أمر الشراء % حالته % ولا يقبل استلامًا',
      v_po.order_number, v_po.status USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO goods_receipts
    (tenant_id, doc_number, supplier_id, warehouse_id, status, purchase_order_id, created_by, notes)
  VALUES
    (v_tenant,
     app.next_document_number(v_tenant, 'receipt', extract(year FROM CURRENT_DATE)::int),
     v_po.supplier_id, v_po.warehouse_id, 'draft', v_po.id, v_user,
     nullif(btrim(coalesce(p_notes, '')), ''))
  RETURNING id, doc_number INTO v_receipt, v_doc;

  FOR v_idx IN 0 .. jsonb_array_length(p_items) - 1 LOOP
    v_entry := p_items -> v_idx;
    IF v_entry IS NULL OR jsonb_typeof(v_entry) <> 'object' THEN
      RAISE EXCEPTION 'WMS_GR_INVALID_LINE: البند % ليس كائنًا', v_idx + 1 USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_med       := (v_entry ->> 'product_id')::uuid;
      v_qty       := round((v_entry ->> 'quantity')::numeric, 3);
      v_cost      := round(coalesce((v_entry ->> 'unit_cost')::numeric, 0), 4);
      v_expiry    := nullif(btrim(coalesce(v_entry ->> 'expiry_date', '')), '')::date;
      v_batch_no  := btrim(coalesce(v_entry ->> 'batch_number', v_entry ->> 'batch_no', ''));
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'WMS_GR_INVALID_LINE: معرّف أو رقم أو تاريخ غير صالح في البند %', v_idx + 1
        USING ERRCODE = '22023';
    END;

    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'WMS_GR_INVALID_QTY: كمية البند % يجب أن تكون أكبر من صفر', v_idx + 1
        USING ERRCODE = '22023';
    END IF;
    IF v_cost < 0 THEN
      RAISE EXCEPTION 'WMS_GR_INVALID_COST: تكلفة البند % سالبة', v_idx + 1 USING ERRCODE = '22023';
    END IF;
    IF v_batch_no = '' OR v_expiry IS NULL THEN
      RAISE EXCEPTION 'WMS_GR_BATCH_REQUIRED: البند % يحتاج رقم تشغيلة وتاريخ انتهاء', v_idx + 1
        USING ERRCODE = '22023';
    END IF;

    -- بند أمر الشراء المطابق: البند الذي يمرّره العميل هو الصنف وحده، فتُطابق بأول
    -- بند متبقٍّ للصنف (بدون تكرار الأصناف في الأمر الواحد عادةً).
    SELECT i.id, i.unit_id, i.unit_price,
           round(i.quantity * coalesce((
             SELECT mu.factor FROM medicine_units mu
              WHERE mu.tenant_id = i.tenant_id AND mu.medicine_id = i.medicine_id
                AND mu.unit_id = i.unit_id), 1), 3)
           - coalesce((
             SELECT sum(gi.qty) FROM goods_receipt_items gi
               JOIN goods_receipts g ON g.tenant_id = gi.tenant_id AND g.id = gi.receipt_id
              WHERE gi.tenant_id = i.tenant_id AND gi.purchase_order_item_id = i.id
                AND g.status = 'posted'), 0) AS remaining
      INTO v_poi
      FROM purchase_order_items i
     WHERE i.tenant_id = v_tenant AND i.purchase_order_id = v_po.id AND i.medicine_id = v_med
     ORDER BY i.created_at
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'WMS_GR_LINE_NOT_IN_PO: الصنف في البند % ليس بندًا في أمر الشراء', v_idx + 1
        USING ERRCODE = 'P0001';
    END IF;
    v_remaining := coalesce(v_poi.remaining, 0);
    IF v_qty > v_remaining THEN
      RAISE EXCEPTION 'WMS_GR_OVER_RECEIPT: كمية البند % (%) تتجاوز المتبقي (%)',
        v_idx + 1, v_qty, v_remaining USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO batches (tenant_id, medicine_id, batch_no, expiry_date, supplier_id, status)
    VALUES (v_tenant, v_med, v_batch_no, v_expiry, v_po.supplier_id, 'active')
    ON CONFLICT (tenant_id, medicine_id, batch_no, expiry_date) DO NOTHING;

    SELECT b.id INTO v_batch
      FROM batches b
     WHERE b.tenant_id = v_tenant AND b.medicine_id = v_med
       AND b.batch_no = v_batch_no AND b.expiry_date = v_expiry;

    INSERT INTO goods_receipt_items
      (tenant_id, receipt_id, medicine_id, batch_id, qty, unit_cost, purchase_order_item_id)
    VALUES
      (v_tenant, v_receipt, v_med, v_batch, v_qty, v_cost, v_poi.id);
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'receipt_id', v_receipt,
    'receipt_number', v_doc,
    'status', 'draft');
END $$;

-- ------------------------------------------------------- 6) ترحيل الاستلام
CREATE OR REPLACE FUNCTION public.wms_gr_post(p_receipt_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_user   uuid := app.current_user_id();
  v_wh     uuid;
  v_loc    uuid;
  v_r      record;
  v_item   record;
  v_total  numeric := 0;
  v_remaining numeric;
BEGIN
  v_wh := app.wms_require_warehouse('purchasing.receipt.create');

  SELECT r.id, r.doc_number, r.status, r.warehouse_id, r.purchase_order_id, r.supplier_id
    INTO v_r
    FROM goods_receipts r
   WHERE r.tenant_id = v_tenant AND r.id = p_receipt_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WMS_GR_NOT_FOUND: مستند الاستلام غير موجود في هذا الحساب' USING ERRCODE = '42501';
  END IF;
  IF v_r.warehouse_id <> v_wh THEN
    RAISE EXCEPTION 'WMS_GR_SCOPE: المستند يخص مخزنًا غير مخزنك' USING ERRCODE = '42501';
  END IF;
  IF v_r.status <> 'draft' THEN
    RAISE EXCEPTION 'WMS_GR_NOT_DRAFT: المستند % حالته % — الترحيل للمسودات فقط',
      v_r.doc_number, v_r.status USING ERRCODE = 'P0001';
  END IF;

  SELECT l.id INTO v_loc
    FROM storage_locations l
   WHERE l.tenant_id = v_tenant AND l.warehouse_id = v_r.warehouse_id AND l.is_default;

  IF v_loc IS NULL THEN
    RAISE EXCEPTION 'WMS_GR_LOCATION_MISSING: المخزن بلا موقع افتراضي' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (SELECT 1 FROM goods_receipt_items gi
              WHERE gi.tenant_id = v_tenant AND gi.receipt_id = v_r.id
              GROUP BY gi.medicine_id, gi.batch_id
             HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'WMS_GR_DUPLICATE_LINE: المستند يكرّر الصنف والتشغيلة في أكثر من بند'
      USING ERRCODE = 'P0001';
  END IF;

  FOR v_item IN
    SELECT gi.medicine_id, gi.batch_id, gi.qty, gi.unit_cost
      FROM goods_receipt_items gi
     WHERE gi.tenant_id = v_tenant AND gi.receipt_id = v_r.id
  LOOP
    INSERT INTO stock_movements
      (tenant_id, warehouse_id, location_id, medicine_id, batch_id,
       movement_type, qty_delta, unit_cost, ref_type, ref_id, created_by)
    VALUES
      (v_tenant, v_r.warehouse_id, v_loc, v_item.medicine_id, v_item.batch_id,
       'receipt', v_item.qty, v_item.unit_cost, 'goods_receipt', v_r.id, v_user);
    v_total := v_total + v_item.qty;
  END LOOP;

  IF v_total <= 0 THEN
    RAISE EXCEPTION 'WMS_GR_EMPTY: المستند بلا بنود قابلة للترحيل' USING ERRCODE = 'P0001';
  END IF;

  UPDATE goods_receipts
     SET status = 'posted', received_at = now(), posted_by = v_user, posted_at = now()
   WHERE tenant_id = v_tenant AND id = v_r.id;

  -- حالة أمر الشراء تُشتق من المتبقي بعد الترحيل، لا تُخمَّن
  IF v_r.purchase_order_id IS NOT NULL THEN
    SELECT coalesce(sum(greatest(x.qty_base - x.received_base, 0)), 0)
      INTO v_remaining
      FROM (
        SELECT round(i.quantity * coalesce((
                 SELECT mu.factor FROM medicine_units mu
                  WHERE mu.tenant_id = i.tenant_id AND mu.medicine_id = i.medicine_id
                    AND mu.unit_id = i.unit_id), 1), 3) AS qty_base,
               coalesce((
                 SELECT sum(gi.qty) FROM goods_receipt_items gi
                   JOIN goods_receipts g ON g.tenant_id = gi.tenant_id AND g.id = gi.receipt_id
                  WHERE gi.tenant_id = i.tenant_id AND gi.purchase_order_item_id = i.id
                    AND g.status = 'posted'), 0) AS received_base
          FROM purchase_order_items i
         WHERE i.tenant_id = v_tenant AND i.purchase_order_id = v_r.purchase_order_id
      ) x;

    UPDATE purchase_orders
       SET status = CASE WHEN v_remaining <= 0 THEN 'received' ELSE 'partially_received' END,
           updated_at = now()
     WHERE tenant_id = v_tenant AND id = v_r.purchase_order_id
       AND status <> 'cancelled';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'receipt_id', v_r.id,
    'receipt_number', v_r.doc_number,
    'total_quantity', v_total);
END $$;

-- ------------------------------------------------------ 7) إلغاء مسودة استلام
CREATE OR REPLACE FUNCTION public.wms_gr_cancel(p_receipt_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app, pg_temp AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
  v_wh     uuid;
  v_r      record;
BEGIN
  v_wh := app.wms_require_warehouse('purchasing.receipt.create');

  SELECT r.id, r.doc_number, r.status, r.warehouse_id
    INTO v_r
    FROM goods_receipts r
   WHERE r.tenant_id = v_tenant AND r.id = p_receipt_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WMS_GR_NOT_FOUND: مستند الاستلام غير موجود في هذا الحساب' USING ERRCODE = '42501';
  END IF;
  IF v_r.warehouse_id <> v_wh THEN
    RAISE EXCEPTION 'WMS_GR_SCOPE: المستند يخص مخزنًا غير مخزنك' USING ERRCODE = '42501';
  END IF;
  IF v_r.status <> 'draft' THEN
    RAISE EXCEPTION 'WMS_GR_NOT_DRAFT: المرحّل لا يُلغى (يلزم إشعار دائن)، وحالة المستند %',
      v_r.status USING ERRCODE = 'P0001';
  END IF;

  UPDATE goods_receipts SET status = 'cancelled'
   WHERE tenant_id = v_tenant AND id = v_r.id;

  RETURN jsonb_build_object('ok', true, 'receipt_id', v_r.id, 'status', 'cancelled');
END $$;

-- ------------------------------------------------------------- منح التطبيق فقط
REVOKE ALL ON FUNCTION public.wms_stock_list(text, text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_movements_list(text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_po_list(text, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_gr_list(text, text, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_gr_create(uuid, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_gr_post(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.wms_gr_cancel(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.wms_stock_list(text, text, int, int) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_movements_list(text, int, int) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_po_list(text, int) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_gr_list(text, text, int) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_gr_create(uuid, jsonb, text) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_gr_post(uuid) TO slamtak_app;
GRANT EXECUTE ON FUNCTION public.wms_gr_cancel(uuid) TO slamtak_app;
