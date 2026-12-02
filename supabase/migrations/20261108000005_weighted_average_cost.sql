-- ============================================================================
-- 0005 — سياسة تكلفة الرصيد: متوسط مرجّح متحرك بدل «آخر تكلفة»
--
--   قبل هذه الهجرة كان trg_apply_stock_movement يستبدل unit_cost بتكلفة أي
--   حركة واردة، فرصيد 10@5 ثم 5@6 يصبح 15@6 = 90 لا 80. هذا يجعل قيمة المخزون
--   تتقلب مع آخر فاتورة ويرفع/يخفض هامش البيع بلا علاقة بما دُفع فعلًا.
--
--   بعدها: unit_cost للرصيد = متوسط مرجّح بالكميات عند كل حركة واردة، ويبقى
--   ثابتًا عند الحركات الصادرة (البيع يستهلك بالمتوسط القائم، وهو ما يعطي
--   تكلفة بضاعة مبيعة متسقة). القيمة الإجمالية للرصيد تساوي مجموع ما دُفع.
--
--   الحدود: التقريب إلى أربع منازل لكل خطوة، فالفرق التراكمي لا يتجاوز
--   0.00005 × الكمية في أسوأ الحالات؛ وحركة واردة بلا تكلفة (unit_cost = 0)
--   لا تُخفّض المتوسط القائم.
--
--   القرار موثق في docs/architecture/20-adr.md (ADR-029).
-- ============================================================================

CREATE OR REPLACE FUNCTION app.apply_stock_movement() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- UPDATE أولًا: لأن CHECK على qty_on_hand يُفحص قبل كشف التعارض في ON CONFLICT،
  -- فأي حركة سالبة عبر INSERT..ON CONFLICT تفشل حتى لو كان الرصيد كافيًا.
  UPDATE stock_batches
     SET qty_on_hand = qty_on_hand + NEW.qty_delta,
         unit_cost   = CASE
                         -- متوسط مرجّح: (القيمة القائمة + قيمة الوارد) ÷ الكمية بعد الوارد
                         WHEN NEW.qty_delta > 0 AND NEW.unit_cost > 0 THEN
                           round((qty_on_hand * unit_cost + NEW.qty_delta * NEW.unit_cost)
                                 / (qty_on_hand + NEW.qty_delta), 4)
                         ELSE unit_cost
                       END,
         version     = version + 1,
         updated_at  = now()
   WHERE tenant_id    = NEW.tenant_id
     AND warehouse_id = NEW.warehouse_id
     AND location_id  = NEW.location_id
     AND batch_id     = NEW.batch_id;

  IF NOT FOUND THEN
    -- صف رصيد جديد: مقبول فقط إذا كانت الحركة واردة (qty_delta > 0)
    INSERT INTO stock_batches
      (tenant_id, warehouse_id, location_id, medicine_id, batch_id, qty_on_hand, unit_cost)
    VALUES (NEW.tenant_id, NEW.warehouse_id, NEW.location_id, NEW.medicine_id,
            NEW.batch_id, NEW.qty_delta, NEW.unit_cost)
    ON CONFLICT (tenant_id, warehouse_id, location_id, batch_id) DO UPDATE
      SET qty_on_hand = stock_batches.qty_on_hand + EXCLUDED.qty_on_hand,
          unit_cost   = CASE
                          WHEN EXCLUDED.unit_cost > 0 THEN
                            round((stock_batches.qty_on_hand * stock_batches.unit_cost
                                   + EXCLUDED.qty_on_hand * EXCLUDED.unit_cost)
                                  / (stock_batches.qty_on_hand + EXCLUDED.qty_on_hand), 4)
                          ELSE stock_batches.unit_cost
                        END,
          version     = stock_batches.version + 1,
          updated_at  = now();
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION app.apply_stock_movement() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.apply_stock_movement() TO slamtak_app;

COMMENT ON FUNCTION app.apply_stock_movement() IS
  'يحرّك stock_batches من stock_movements: متوسط مرجّح للوارد، وتكلفة ثابتة للصادر.';
