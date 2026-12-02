// ============================================================
// جسر الاستلام إلى المخطط الجديد: app.post_receipt
//
// يُستخدم فقط عندما يكون العلم stockWritePath = 'rpc' في supabase-config.js.
// الافتراضي 'legacy'، فالشاشتان تعملان كما هما بلا أي تغيير سلوكي.
//
// المهمة: تحويل بنود أمر الشراء القديمة (product_id) إلى (medicine_id, unit_id)
// في المخطط الجديد عبر SKU ثم الباركود، ثم استدعاء الدالة الذرّية.
// أي بند بلا مقابل واضح يُوقف العملية كلها بدل استلام جزئي صامت.
// ============================================================

(function () {
  'use strict';

  function config() {
    return window.SUPABASE_CONFIG || {};
  }

  function enabled() {
    return String(config().stockWritePath || 'legacy').toLowerCase() === 'rpc';
  }

  function fail(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function normalizeSku(value) {
    return String(value == null ? '' : value).trim().toUpperCase();
  }

  async function resolveMedicineId(client, product) {
    var sku = normalizeSku(product && product.sku);
    if (sku) {
      var bySku = await client.from('medicines').select('id').ilike('sku', sku).limit(1);
      if (bySku.error) throw fail('RPC_LOOKUP_FAILED', bySku.error.message);
      if (bySku.data && bySku.data.length) return bySku.data[0].id;
    }

    var barcode = String((product && product.barcode) || '').trim();
    if (barcode) {
      var byBarcode = await client
        .from('medicine_units')
        .select('medicine_id')
        .eq('barcode', barcode)
        .limit(1);
      if (byBarcode.error) throw fail('RPC_LOOKUP_FAILED', byBarcode.error.message);
      if (byBarcode.data && byBarcode.data.length) return byBarcode.data[0].medicine_id;
    }

    var label = sku || barcode || (product && product.name_ar) || (product && product.name) || 'بلا رمز';
    throw fail(
      'RPC_MEDICINE_NOT_MAPPED',
      'الصنف «' + label + '» غير مربوط بصنف في المخطط الجديد. اربط الرمز (SKU) أو الباركود أولًا.'
    );
  }

  async function resolveBaseUnitId(client, medicineId) {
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

  // تكلفة الوحدة الأساسية: سعر البند بعد الخصم. الكمية تُرسل بوحدة الأساس،
  // وعليها تُحسب قيمة السطر في الدالة.
  function unitCost(item) {
    var price = Number(item && item.unit_price) || 0;
    var discount = Number(item && item.discount_percent) || 0;
    return Math.round(price * (1 - discount / 100) * 10000) / 10000;
  }

  // شاشة الاستلام لا تجلب التشغيلة/الانتهاء دائمًا؛ تُقرأ من بند أمر الشراء
  // عند الحاجة فقط، فلا يُضاف عمود إلى استعلام الشاشة قد لا يوجد في القاعدة.
  async function withBatchFields(client, item) {
    if (!item) return item;
    if (item.batch_number && item.expiry_date) return item;
    if (!item.id) return item;
    var res = await client
      .from('purchase_order_items')
      .select('batch_number,expiry_date')
      .eq('id', item.id)
      .single();
    if (res.error) {
      throw fail('RPC_BATCH_LOOKUP_FAILED', 'تعذر قراءة التشغيلة/الانتهاء من بند أمر الشراء: ' + res.error.message);
    }
    return Object.assign({}, item, {
      batch_number: res.data.batch_number,
      expiry_date: res.data.expiry_date,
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

    var medicineId = await resolveMedicineId(client, item.product || {});
    var unitId = await resolveBaseUnitId(client, medicineId);

    return {
      medicine_id: medicineId,
      unit_id: unitId,
      qty: qty,
      unit_cost: unitCost(item),
      batch_no: String(item.batch_number).trim(),
      expiry_date: item.expiry_date,
    };
  }

  async function postReceipt(client, options) {
    var res = await client.rpc('post_receipt', {
      p_supplier: options.supplierId,
      p_warehouse: options.warehouseId,
      p_lines: options.lines,
      p_idempotency_key: options.idempotencyKey,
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
      lines: lines,
      idempotencyKey: options.idempotencyKey,
      notes: options.notes,
    });
  }

  window.SlamtakReceipts = {
    enabled: enabled,
    buildLine: buildLine,
    postReceipt: postReceipt,
    receiveInvoice: receiveInvoice,
  };
})();
