-- ============================================================================
-- 0004 — استلام بضاعة: مفتاح تكرار، أثر الإدخال، ودالة app.post_receipt
--
--   * goods_receipts.idempotency_key + فهرس فريد جزئي: إعادة إرسال الاستلام
--     تُعيد الإيصال نفسه ولا تُنشئ رصيدًا ثانيًا (نفس نمط sales_invoices).
--   * goods_receipt_items: ثلاثة أعمدة تحفظ ما أدخله المشغّل (الوحدة والكمية
--     والتكلفة) إلى جانب الكمية الأساسية، فتُقارن إعادة الإرسال بدقة وتُراجع
--     الأرقام كما كُتبت لا كما حُوّلت.
--   * app.post_receipt: كل التحقق قبل أي كتابة، ثم الإيصال والبنود والتشغيلات،
--     ثم حركة «receipt» موجبة — والرصيد لا يُكتب مباشرة: الـtrigger
--     trg_apply_stock_movement هو من يحرّك stock_batches.
--
-- التكلفة لكل وحدة أساسية تُشتق من إجمالي السطر (كمية الإدخال × تكلفتها ÷
-- الكمية الأساسية) لا من القسمة على المعامل، حفاظًا على قيمة السطر؛ الفرق
-- الأقصى 0.0001 لكل وحدة أساسية بسبب تقريب العمود إلى أربع منازل.
--
-- يُشغَّل بدور postgres ضمن bundle الهجرات، وقابل لإعادة التشغيل.
-- ============================================================================

-- ------------------------------------------------- 1) مفتاح التكرار والتدقيق
ALTER TABLE public.goods_receipts
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS notes           text,
  ADD COLUMN IF NOT EXISTS posted_by       uuid REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS posted_at       timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS uq_goods_receipts_idempotency
  ON public.goods_receipts (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- ما أدخله المشغّل، بجانب الكمية الأساسية المحسوبة
ALTER TABLE public.goods_receipt_items
  ADD COLUMN IF NOT EXISTS unit_id           uuid,
  ADD COLUMN IF NOT EXISTS qty_entered       numeric(14,3),
  ADD COLUMN IF NOT EXISTS unit_cost_entered numeric(14,4);

-- ------------------------------------------- 2) الحد الأدنى لقيد الإيصال
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.goods_receipts'::regclass
       AND conname  = 'ck_goods_receipts_posted_audit'
  ) THEN
    ALTER TABLE public.goods_receipts
      ADD CONSTRAINT ck_goods_receipts_posted_audit
      CHECK (status <> 'posted' OR (received_at IS NOT NULL AND posted_at IS NOT NULL));
  END IF;
END $$;

-- ------------------------------------------------------- 3) دالة الاستلام
CREATE OR REPLACE FUNCTION app.post_receipt(
  p_supplier        uuid,
  p_warehouse       uuid,
  p_lines           jsonb,
  p_idempotency_key text,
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
  v_prev_cmp    jsonb;
  v_replayed    boolean := false;
  v_out         jsonb;
  v_qty_sum     numeric;
  v_value_sum   numeric;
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

    v_norm := v_norm || jsonb_build_object(
      'medicine_id',      v_med,
      'unit_id',          v_unit,
      'qty_entered',      v_qty,
      'unit_cost_entered', v_cost,
      'qty_base',         v_qty_base,
      'unit_cost_base',   v_cost_base,
      'batch_no',         v_batch_no,
      'expiry_date',      v_expiry,
      'manufacture_date', v_mfg);

    v_cmp := v_cmp || jsonb_build_object(
      'medicine_id',       v_med,
      'unit_id',           v_unit,
      'qty_entered',       v_qty,
      'unit_cost_entered', v_cost,
      'batch_no',          v_batch_no,
      'expiry_date',       v_expiry);
  END LOOP;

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
    (tenant_id, doc_number, supplier_id, warehouse_id, status, idempotency_key, created_by, notes)
  VALUES
    (v_tenant,
     app.next_document_number(v_tenant, 'receipt', extract(year FROM CURRENT_DATE)::int),
     p_supplier, p_warehouse, 'draft', v_key, v_user, nullif(btrim(coalesce(p_notes, '')), ''))
  ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_receipt;

  IF v_receipt IS NULL THEN
    -- إعادة إرسال: الإيصال موجود بالمفتاح نفسه
    SELECT r.id, r.doc_number, r.status, r.received_at, r.supplier_id, r.warehouse_id
      INTO v_receipt, v_doc, v_status, v_received, v_prev_supp, v_prev_wh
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

    IF v_prev_supp <> p_supplier OR v_prev_wh <> p_warehouse THEN
      RAISE EXCEPTION 'RECEIPT_IDEMPOTENCY_KEY_REUSED: المفتاح % أُستخدم لاستلام آخر بمورد أو مخزن مختلف', v_key
        USING ERRCODE = '23505';
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'medicine_id',       i.medicine_id,
             'unit_id',           i.unit_id,
             'qty_entered',       i.qty_entered,
             'unit_cost_entered', i.unit_cost_entered,
             'batch_no',          b.batch_no,
             'expiry_date',       b.expiry_date)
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
         unit_id, qty_entered, unit_cost_entered)
      VALUES
        (v_tenant, v_receipt, v_med, v_batch, v_qty_base, v_cost_base,
         (v_line.e ->> 'unit_id')::uuid,
         (v_line.e ->> 'qty_entered')::numeric,
         (v_line.e ->> 'unit_cost_entered')::numeric);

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
    'lines',       v_out,
    'totals',      jsonb_build_object(
                     'lines',    jsonb_array_length(v_out),
                     'qty_base', v_qty_sum,
                     'value',    v_value_sum));
END $$;

REVOKE ALL ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, text) TO slamtak_app;

COMMENT ON FUNCTION app.post_receipt(uuid, uuid, jsonb, text, text) IS
  'استلام بضاعة ذرّي: إيصال + بنود + تشغيلات + حركة receipt. الرصيد يُحدَّث بالـtrigger فقط.';
