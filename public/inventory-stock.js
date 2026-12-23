// ============================================================
// مخزون مشترك على مخطط 20261108: batches + stock_movements
// الرصيد stock_batches يحرّكه trigger trg_apply_stock_movement من الحركة،
// فلا تُكتب الأرصدة مباشرة ولا وجود لجدولي inventory / inventory_movements.
// تستخدمه purchases-invoices.js و purchases-receiving.js (المسار الاحتياطي).
// ============================================================

(function() {
  'use strict';

  function newId(prefix) {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function isUuid(value) {
    return typeof value === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  function getSession() {
    try {
      var raw = localStorage.getItem('session');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  // الحساب من الخيارات، ثم الجلسة، ثم سياق المستأجر، ثم دالة القراءة.
  async function resolveTenantId(client, options) {
    if (options && options.tenantId) return options.tenantId;
    var session = getSession();
    if (session && session.tenant_id) return session.tenant_id;
    if (window.TenantContext && typeof window.TenantContext.getTenantContext === 'function') {
      try {
        var ctx = await window.TenantContext.getTenantContext({ client: client });
        if (ctx && ctx.tenant_id) return ctx.tenant_id;
      } catch (e) { /* نكمل */ }
    }
    if (client && typeof client.rpc === 'function') {
      try {
        var rpc = await client.rpc('current_tenant_context');
        if (!rpc.error && rpc.data && rpc.data.tenant_id) return rpc.data.tenant_id;
      } catch (e) { /* نكمل */ }
    }
    return null;
  }

  // كل حركة تحتاج location_id (لا NULL في stock_movements)؛ الافتراضي أولًا.
  async function defaultLocationId(client, warehouseId) {
    var def = await client
      .from('storage_locations')
      .select('id')
      .eq('warehouse_id', warehouseId)
      .eq('is_default', true)
      .limit(1);
    if (def.error) return { id: null, error: def.error };
    if (def.data && def.data.length) return { id: def.data[0].id, error: null };

    var any = await client
      .from('storage_locations')
      .select('id')
      .eq('warehouse_id', warehouseId)
      .limit(1);
    if (any.error) return { id: null, error: any.error };
    if (any.data && any.data.length) return { id: any.data[0].id, error: null };
    return { id: null, error: new Error('لا يوجد موقع تخزين للمخزن ' + warehouseId + ' — أنشئ المخزن من جديد') };
  }

  // وحدة البند ومعاملها إلى الوحدة الأساسية من medicine_units.
  // بلا وحدة محددة تكون الكمية بالوحدة الأساسية (المعامل 1).
  async function resolveUnit(client, medicineId, preferredUnitId) {
    if (!preferredUnitId) return { unitId: null, factor: 1, error: null };

    var chosen = await client
      .from('medicine_units')
      .select('unit_id,factor,is_base')
      .eq('medicine_id', medicineId)
      .eq('unit_id', preferredUnitId)
      .limit(1);
    if (chosen.error) return { unitId: preferredUnitId, factor: 1, error: chosen.error };
    if (!chosen.data || !chosen.data.length) {
      return { unitId: preferredUnitId, factor: 1, error: new Error('وحدة الصنف غير معرّفة لهذا الصنف') };
    }
    return { unitId: chosen.data[0].unit_id, factor: Number(chosen.data[0].factor) || 1, error: null };
  }

  // تشغيلة batches مفتاحها الطبيعي (tenant, medicine, batch_no, expiry_date)؛
  // تُعاد التشغيلة القائمة بدل إنشاء نسخة ثانية.
  async function ensureBatch(client, options) {
    var tenantId = options.tenantId || await resolveTenantId(client, options);
    if (!tenantId) return { id: null, error: new Error('تعذر تحديد الحساب (tenant_id)') };

    var medicineId = options.medicineId || options.productId;
    var batchNo = String(options.batchNo || options.batch_number || '').trim();
    var expiryDate = options.expiryDate || options.expiry_date;
    if (!medicineId) return { id: null, error: new Error('الصنف (medicine_id) مطلوب لإنشاء التشغيلة') };
    if (!batchNo) return { id: null, error: new Error('رقم التشغيلة مطلوب — لا استلام بلا تشغيلة') };
    if (!expiryDate) return { id: null, error: new Error('تاريخ الانتهاء مطلوب — لا استلام بلا انتهاء') };

    var found = await client
      .from('batches')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('medicine_id', medicineId)
      .eq('batch_no', batchNo)
      .eq('expiry_date', expiryDate)
      .limit(1);
    if (found.error) return { id: null, error: found.error };
    if (found.data && found.data.length) return { id: found.data[0].id, error: null };

    var inserted = await client
      .from('batches')
      .insert({
        tenant_id: tenantId,
        medicine_id: medicineId,
        batch_no: batchNo,
        expiry_date: expiryDate,
        manufacture_date: options.manufactureDate || null,
        supplier_id: options.supplierId || null,
        status: 'active',
      })
      .select('id')
      .single();
    if (!inserted.error && inserted.data) return { id: inserted.data.id, error: null };

    // 23505 = أنشأها طلب متزامن بين القراءة والإدراج؛ نعيد القراءة.
    if (inserted.error && inserted.error.code === '23505') {
      var again = await client
        .from('batches')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('medicine_id', medicineId)
        .eq('batch_no', batchNo)
        .eq('expiry_date', expiryDate)
        .limit(1);
      if (!again.error && again.data && again.data.length) return { id: again.data[0].id, error: null };
      return { id: null, error: again.error || inserted.error };
    }
    return { id: null, error: inserted.error || new Error('تعذر إنشاء التشغيلة') };
  }

  // استلام وارد: حركة receipt واحدة في stock_movements، والـtrigger يزيد
  // stock_batches (أو ينشئ الصف) فلا نكتب الرصيد مباشرة.
  async function applyIn(client, options) {
    var now = options.now || new Date().toISOString();
    var tenantId = await resolveTenantId(client, options);
    if (!tenantId) return { error: new Error('تعذر تحديد الحساب (tenant_id)'), batchId: null };

    var medicineId = options.medicineId || options.productId;
    var quantity = Number(options.quantity);
    if (!medicineId) return { error: new Error('الصنف (medicine_id) مطلوب'), batchId: null };
    if (!options.warehouseId) return { error: new Error('المخزن (warehouse_id) مطلوب'), batchId: null };
    if (!(quantity > 0)) return { error: new Error('كمية الاستلام يجب أن تكون أكبر من صفر'), batchId: null };
    quantity = Math.round(quantity * 1000) / 1000;

    var loc = await defaultLocationId(client, options.warehouseId);
    if (loc.error) return { error: loc.error, batchId: null };

    var batchId = isUuid(options.batchId) ? options.batchId : null;
    if (!batchId) {
      var batch = await ensureBatch(client, {
        tenantId: tenantId,
        medicineId: medicineId,
        batchNo: options.batchNo || options.batch_number,
        expiryDate: options.expiryDate || options.expiry_date,
        manufactureDate: options.manufactureDate,
        supplierId: options.supplierId,
      });
      if (batch.error) return { error: batch.error, batchId: null };
      batchId = batch.id;
    }

    var sourceId = isUuid(options.sourceId) ? options.sourceId : null;
    var movement = await client.from('stock_movements').insert({
      tenant_id: tenantId,
      warehouse_id: options.warehouseId,
      location_id: loc.id,
      medicine_id: medicineId,
      batch_id: batchId,
      movement_type: 'receipt',
      qty_delta: quantity,
      unit_cost: Math.max(0, Math.round((Number(options.unitCost) || 0) * 10000) / 10000),
      ref_type: options.sourceType || 'goods_receipt',
      ref_id: sourceId,
      reason: options.reason || null,
      created_by: isUuid(options.createdBy) ? options.createdBy : null,
      occurred_at: now,
    }).select('id').single();

    if (movement.error) return { error: movement.error, batchId: batchId };
    return { error: null, batchId: batchId, locationId: loc.id, movementId: movement.data && movement.data.id };
  }

  window.SlamtakStock = {
    newId: newId,
    isUuid: isUuid,
    resolveTenantId: resolveTenantId,
    defaultLocationId: defaultLocationId,
    resolveUnit: resolveUnit,
    ensureBatch: ensureBatch,
    applyIn: applyIn,
  };
})();
