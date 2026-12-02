// ============================================================
// جسر الاستلام إلى المخطط الجديد: app.post_receipt
//
// الافتراضي 'rpc' لأن المخطط الجديد لا يعرف مسار الاستلام القديم (ADR-029)؛
// 'legacy' صار خروجًا صريحًا لقاعدة قديمة، لا مسارًا يعمل على 20261108.
//
// المهمة: تحويل بنود أمر الشراء (medicine_id/unit_id في المخطط الجديد) إلى
// بنود الاستلام عبر الدالة الذرّية، مع تمرير بند أمر الشراء نفسه
// (purchase_order_item_id) حتى يُحسب التقدّم من القاعدة بعد أي إعادة تحميل.
// أي بند بلا مقابل واضح أو بلا تشغيلة/انتهاء يُوقف العملية كلها.
// ============================================================

(function () {
  'use strict';

  function config() {
    return window.SUPABASE_CONFIG || {};
  }

  function enabled() {
    return String(config().stockWritePath || 'rpc').toLowerCase() === 'rpc';
  }

  function fail(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function normalizeSku(value) {
    return String(value == null ? '' : value).trim().toUpperCase();
  }

  // الصنف صار medicine_id في أمر الشراء؛ ويُبقى المسار القديم (SKU/باركود)
  // للصفوف التي قد تصل من مسار لم يُحدَّث بعد.
  async function resolveMedicineId(client, item) {
    var medicines = item && item.medicine;
    if (medicines && medicines.id) return medicines.id;
    if (item && item.medicine_id) return item.medicine_id;

    var product = (item && item.product) || {};
    var sku = normalizeSku(product.sku);
    if (sku) {
      var bySku = await client.from('medicines').select('id').ilike('sku', sku).limit(1);
      if (bySku.error) throw fail('RPC_LOOKUP_FAILED', bySku.error.message);
      if (bySku.data && bySku.data.length) return bySku.data[0].id;
    }

    var barcode = String(product.barcode || '').trim();
    if (barcode) {
      var byBarcode = await client
        .from('medicine_units')
        .select('medicine_id')
        .eq('barcode', barcode)
        .limit(1);
      if (byBarcode.error) throw fail('RPC_LOOKUP_FAILED', byBarcode.error.message);
      if (byBarcode.data && byBarcode.data.length) return byBarcode.data[0].medicine_id;
    }

    var label = sku || barcode || product.name_ar || product.name || 'بلا رمز';
    throw fail(
      'RPC_MEDICINE_NOT_MAPPED',
      'الصنف «' + label + '» غير مربوط بصنف في المخطط الجديد. اربط الرمز (SKU) أو الباركود أولًا.'
    );
  }

  async function resolveUnitId(client, medicineId, preferredUnitId) {
    if (preferredUnitId) {
      var chosen = await client
        .from('medicine_units')
        .select('unit_id,factor')
        .eq('medicine_id', medicineId)
        .eq('unit_id', preferredUnitId)
        .limit(1);
      if (chosen.error) throw fail('RPC_LOOKUP_FAILED', chosen.error.message);
      if (chosen.data && chosen.data.length) return chosen.data[0].unit_id;
      throw fail('RPC_UNIT_NOT_FOUND', 'وحدة أمر الشراء غير معرّفة لهذا الصنف، فلا يمكن تحويل الكمية.');
    }

    var res = await client
      .from('medicine_units')
      .select('unit_id,factor,is_base')
      .eq('medicine_id', medicineId)
      .eq('is_base', true)
      .limit(1);
    if (res.error) throw fail('RPC_LOOKUP_FAILED', res.error.message);
    if (!res.data || !res.data.length) {
      throw fail('RPC_UNIT_NOT_FOUND', 'الصنف بلا وحدة أساسية معرّفة، فلا يمكن تحويل الكمية.');
    }
    return res.data[0].unit_id;
  }

  // تكلفة الوحدة: سعر البند بعد الخصم. الكمية تُرسل بوحدة بند أمر الشراء
  // (أو الوحدة الأساسية إن لم تُحدَّد)، وعليها تُحسب قيمة السطر في الدالة.
  function unitCost(item) {
    var price = Number(item && item.unit_price) || 0;
    var discount = Number(item && item.discount_percent) || 0;
    return Math.round(price * (1 - discount / 100) * 10000) / 10000;
  }

  // الشاشة لا تجلب التشغيلة/الانتهاء دائمًا؛ تُقرأ من بند أمر الشراء.
  async function withBatchFields(client, item) {
    if (!item) return item;
    if (item.batch_number && item.expiry_date) return item;
    if (!item.id) return item;
    var res = await client
      .from('purchase_order_items')
      .select('batch_number,expiry_date,unit_id,medicine_id')
      .eq('id', item.id)
      .single();
    if (res.error) {
      throw fail('RPC_BATCH_LOOKUP_FAILED', 'تعذر قراءة التشغيلة/الانتهاء من بند أمر الشراء: ' + res.error.message);
    }
    return Object.assign({}, item, {
      batch_number: res.data.batch_number,
      expiry_date: res.data.expiry_date,
      unit_id: item.unit_id || res.data.unit_id,
      medicine_id: item.medicine_id || res.data.medicine_id,
    });
  }

  async function buildLine(client, item, quantity) {
    var qty = Number(quantity);
    if (!(qty > 0)) throw fail('RPC_INVALID_QTY', 'كمية الاستلام يجب أن تكون أكبر من صفر.');
    item = await withBatchFields(client, item);
    if (!item || !item.batch_number) {
      throw fail('RPC_BATCH_REQUIRED', 'لا استلام بلا رقم تشغيلة: أدخل التشغيلة في أمر الشراء أولًا.');
    }
    if (!item.expiry_date) {
      throw fail('RPC_EXPIRY_REQUIRED', 'لا استلام بلا تاريخ انتهاء: أدخله في أمر الشراء أولًا.');
    }

    var medicineId = await resolveMedicineId(client, item);
    var unitId = await resolveUnitId(client, medicineId, item.unit_id);

    return {
      medicine_id: medicineId,
      unit_id: unitId,
      qty: qty,
      unit_cost: unitCost(item),
      batch_no: String(item.batch_number).trim(),
      expiry_date: item.expiry_date,
      // ربط البند هو ما يجعل التقدّم يُقرأ من القاعدة لا من الجلسة.
      purchase_order_item_id: item.id || null,
    };
  }

  async function postReceipt(client, options) {
    var res = await client.rpc('post_receipt', {
      p_supplier: options.supplierId,
      p_warehouse: options.warehouseId,
      p_lines: options.lines,
      p_idempotency_key: options.idempotencyKey,
      p_purchase_order: options.purchaseOrderId || null,
      p_notes: options.notes || null,
    });
    if (res.error) throw fail('RPC_RECEIPT_FAILED', res.error.message);
    return res.data;
  }

  // استلام فاتورة كاملة: كل البنود في إيصال واحد، فلا يبقى نصف مستلم عند فشل بند.
  async function receiveInvoice(client, options) {
    var lines = [];
    for (var i = 0; i < options.rows.length; i += 1) {
      lines.push(await buildLine(client, options.rows[i].item, options.rows[i].quantity));
    }
    return postReceipt(client, {
      supplierId: options.supplierId,
      warehouseId: options.warehouseId,
      purchaseOrderId: options.purchaseOrderId,
      lines: lines,
      idempotencyKey: options.idempotencyKey,
      notes: options.notes,
    });
  }

  // مجموع المستلم لكل بند أمر شراء، من الإيصالات المرحّلة وحدها.
  // qty هو الكمية بالوحدة الأساسية، وqty_entered بالوحدة المُدخلة؛ يُفضَّل
  // الإدخال عندما يطابق وحدة بند الأمر، وإلا فالمقارنة تكون بالوحدة الأساسية.
  function accumulateReceived(rows, poItems) {
    var byId = {};
    (poItems || []).forEach(function (item) { byId[item.id] = item; });

    var totals = {};
    (rows || []).forEach(function (receipt) {
      if (receipt.status && receipt.status !== 'posted') return;
      (receipt.items || []).forEach(function (line) {
        var key = line.purchase_order_item_id;
        if (!key) return;
        var poItem = byId[key];
        var sameUnit = poItem && poItem.unit_id && line.unit_id === poItem.unit_id;
        var qty = Number(sameUnit ? line.qty_entered : line.qty);
        if (!(qty > 0)) qty = 0;
        totals[key] = (totals[key] || 0) + qty;
      });
    });
    return totals;
  }

  window.SlamtakReceipts = {
    enabled: enabled,
    buildLine: buildLine,
    postReceipt: postReceipt,
    receiveInvoice: receiveInvoice,
    accumulateReceived: accumulateReceived,
  };
})();
