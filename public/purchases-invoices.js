// ============================================================
// صفحة فواتير المشتريات
// ============================================================

(function() {
  'use strict';

  let invoices = [];

  function esc(str) {
    if (!str) return '';
    return String(str).replace(/[<>"'&]/g, function(c) {
      return { '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' }[c];
    });
  }

  function getCurrentSession() {
    try {
      const raw = localStorage.getItem('session');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function getSupabaseClient() {
    if (window.supabase && typeof window.supabase.createClient === 'function') {
      const config = window.SUPABASE_CONFIG || {};
      return window.supabase.createClient(
        config.url || 'https://iksjhjxwphmvthryfeae.supabase.co',
        config.anonKey || '',
        { auth: { persistSession: true, autoRefreshToken: true } }
      );
    }
    return null;
  }

  // ===== المسار =====

  const currentPath = window.SlamtakRoute.current();
  if (!currentPath.startsWith('/purchases/invoices')) return;

  const sectionBody = document.getElementById('section-body');
  if (!sectionBody) return;

  // ===== جلب البيانات =====

  async function loadInvoices() {
    const client = getSupabaseClient();
    if (!client) {
      showNotification('خطأ في الاتصال بقاعدة البيانات', 'error');
      return;
    }

    try {
      const res = await client
        .from('purchase_orders')
        .select('*,supplier:suppliers(id,name,code,phone,email)')
        .order('created_at', { ascending: false })
        .limit(200);

      invoices = res.data || [];
      renderTable();

      // إحصائيات
      const stats = {
        total: invoices.length,
        pending: invoices.filter(i => ['pending', 'pending_approval'].includes(i.status)).length,
        received: invoices.filter(i => ['received', 'posted'].includes(i.status)).length,
        cancelled: invoices.filter(i => i.status === 'cancelled').length,
        totalAmount: invoices.reduce((sum, i) => sum + (Number(i.total_amount) || 0), 0),
      };

      const statsRow = document.getElementById('invoices-stats');
      if (statsRow) {
        statsRow.innerHTML = `
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:0.75rem;">
            <div class="card stat-card" style="text-align:center;background:#667eea;">
              <div style="font-size:1.5rem;font-weight:bold;color:white;">${stats.total}</div>
              <div class="muted" style="color:rgba(255,255,255,0.8);">إجمالي الفواتير</div>
            </div>
            <div class="card stat-card" style="text-align:center;background:#d97706;">
              <div style="font-size:1.5rem;font-weight:bold;color:white;">${stats.pending}</div>
              <div class="muted" style="color:rgba(255,255,255,0.8);">قيد الانتظار</div>
            </div>
            <div class="card stat-card" style="text-align:center;background:#16a34a;">
              <div style="font-size:1.5rem;font-weight:bold;color:white;">${stats.received}</div>
              <div class="muted" style="color:rgba(255,255,255,0.8);">تم الاستلام</div>
            </div>
            <div class="card stat-card" style="text-align:center;background:#dc2626;">
              <div style="font-size:1.5rem;font-weight:bold;color:white;">${stats.cancelled}</div>
              <div class="muted" style="color:rgba(255,255,255,0.8);">ملغاة</div>
            </div>
            <div class="card stat-card" style="text-align:center;background:#2563eb;">
              <div style="font-size:1.5rem;font-weight:bold;color:white;">${stats.totalAmount.toFixed(0)}</div>
              <div class="muted" style="color:rgba(255,255,255,0.8);">إجمالي المبلغ (جنيه)</div>
            </div>
          </div>
        `;
      }

    } catch (e) {
      console.error('Error loading invoices:', e);
      showNotification('خطأ في جلب البيانات', 'error');
    }
  }

  // ===== رسم الجدول =====

  function renderTable() {
    const tbody = document.getElementById('invoices-table-body');
    if (!tbody) return;

    if (invoices.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="7" class="muted" style="text-align:center;padding:2rem;">
            لا توجد فواتير حتى الآن. ابدأ بإنشاء أمر شراء جديد.
          </td>
        </tr>
      `;
      return;
    }

    const STATUS_LABELS = {
      pending: 'قيد الانتظار',
      confirmed: 'مؤكد',
      completed: 'تم التنفيذ',
      cancelled: 'ملغي',
      pending_approval: 'بانتظار الموافقة',
      approved: 'معتمد',
      rejected: 'مرفوض',
      ordered: 'تم الطلب',
      submitted: 'مُقدَّم',
      selected: 'مُختار',
      expired: 'منتهي',
      sent: 'مُرسل',
      partially_received: 'مستلم جزئياً',
      received: 'مستلم',
      posted: 'مُصدر',
      draft: 'مسودة',
      paid: 'مدفوعة',
      partially_paid: 'مدفوعة جزئياً',
    };

    const statusBadges = {
      pending: 'badge-secondary',
      pending_approval: 'badge-info',
      confirmed: 'badge-primary',
      approved: 'badge-success',
      rejected: 'badge-danger',
      cancelled: 'badge-danger',
      ordered: 'badge-warning',
      submitted: 'badge-info',
      partially_received: 'badge-warning',
      received: 'badge-success',
      posted: 'badge-success',
      draft: 'badge-secondary',
      sent: 'badge-info',
      expired: 'badge-secondary',
      paid: 'badge-success',
      partially_paid: 'badge-warning',
    };

    tbody.innerHTML = invoices.map((inv, i) => {
      const supplier = inv.supplier;
      const statusClass = statusBadges[inv.status] || 'badge-secondary';
      const statusLabel = STATUS_LABELS[inv.status] || inv.status;

      const total = Number(inv.total_amount) || 0;

      return `
        <tr style="border-bottom:1px solid #eee;">
          <td style="padding:0.5rem;text-align:center;color:#667eea;font-weight:bold;">${i + 1}</td>
          <td style="padding:0.5rem;">
            <div style="font-weight:bold;font-size:1rem;color:#667eea;">${esc(inv.order_number || '—')}</div>
            <div class="muted" style="font-size:0.85rem;">تاريخ: ${inv.created_at ? new Date(inv.created_at).toLocaleDateString('ar-EG') : '—'}</div>
          </td>
          <td style="padding:0.5rem;">
            <div style="font-weight:bold;">${supplier ? esc(supplier.name) : '—'}</div>
            <div class="muted" style="font-size:0.85rem;">${supplier ? esc(supplier.code || '') : ''}${supplier ? ' | ' + esc(supplier.phone || '') : ''}</div>
          </td>
          <td style="padding:0.5rem;text-align:center;">
            <span class="badge ${statusClass} badge-sm">${statusLabel}</span>
          </td>
          <td style="padding:0.5rem;font-weight:bold;text-align:right;">${total.toFixed(2)} جنيه</td>
          <td style="padding:0.5rem;text-align:center;">
            <button class="btn small" onclick="viewInvoice('${inv.id}')" style="background:#667eea;color:white;">عرض</button>
            ${inv.status === 'pending' && ['pending_approval', 'approved', 'confirmed', 'ordered', 'submitted'].includes(inv.status)
              ? ''
              : inv.status !== 'received' && inv.status !== 'posted' && inv.status !== 'cancelled'
                ? '<button class="btn small" onclick="receiveInvoice(\'' + inv.id + '\')" style="background:#16a34a;color:white;">📥 استلام</button>'
                : ''
            }
          </td>
          <td style="padding:0.5rem;font-size:0.85rem;color:#666;text-align:center;">${inv.created_at ? new Date(inv.created_at).toLocaleDateString('ar-EG') : '—'}</td>
        </tr>
      `;
    }).join('');
  }

  // ===== بناء الصفحة =====

  function renderPage() {
    sectionBody.innerHTML = `
      <div class="card" style="animation:fadeIn 0.3s ease-in;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;flex-wrap:wrap;gap:0.5rem;">
          <h1 style="margin:0;font-size:1.5rem;">📄 فواتير المشتريات</h1>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <button class="btn primary" onclick="navigate('/purchases/new')">➕ فاتورة جديدة</button>
            <input type="text" id="invoice-search" placeholder="🔍 بحث بـ رقم أو اسم أو تاريخ..."
              style="padding:0.4rem;border:1px solid #ddd;border-radius:4px;font-size:0.9rem;width:250px;"
              oninput="filterInvoices(this.value)">
            <a class="btn" href="/purchases">🔙 رجوع</a>
          </div>
        </div>

        <div id="invoices-stats" style="margin-bottom:1rem;"></div>

        <div class="card" style="overflow:hidden;">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:0.5rem 0.75rem;background:#f8f9fa;border-bottom:2px solid #ddd;">
            <h3 style="margin:0;">📋 جميع الفواتير (${invoices.length})</h3>
          </div>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-size:0.95rem;">
              <thead>
                <tr style="background:#f8f9fa;border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;width:50px;">#</th>
                  <th style="padding:0.5rem;width:150px;">رقم الفاتورة</th>
                  <th style="padding:0.5rem;width:200px;">المورد</th>
                  <th style="padding:0.5rem;width:120px;">الحالة</th>
                  <th style="padding:0.5rem;width:120px;">المبلغ الإجمالي</th>
                  <th style="padding:0.5rem;width:150px;">العمليات</th>
                  <th style="padding:0.5rem;width:100px;">تاريخ الإنشاء</th>
                </tr>
              </thead>
              <tbody id="invoices-table-body">
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    loadInvoices();
  }

  // ===== البحث =====

  window.filterInvoices = function(query) {
    if (!query || query.trim() === '') {
      renderTable();
      return;
    }

    const filtered = invoices.filter(inv => {
      const supplier = inv.supplier;
      return (
        (inv.order_number || '').toLowerCase().includes(query.toLowerCase()) ||
        (supplier && (supplier.name || '').toLowerCase().includes(query.toLowerCase())) ||
        (supplier && (supplier.code || '').toLowerCase().includes(query.toLowerCase())) ||
        (inv.created_at && new Date(inv.created_at).toLocaleDateString('ar-EG').includes(query))
      );
    });

    const tbody = document.getElementById('invoices-table-body');
    if (!tbody) return;

    if (filtered.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="7" class="muted" style="text-align:center;padding:2rem;">
            لا توجد نتائج لـ "${esc(query)}"
          </td>
        </tr>
      `;
      return;
    }

    renderTableWithData(filtered);
  };

  function renderTableWithData(data) {
    const tbody = document.getElementById('invoices-table-body');
    if (!tbody) return;

    const STATUS_LABELS = {
      pending: 'قيد الانتظار',
      confirmed: 'مؤكد',
      completed: 'تم التنفيذ',
      cancelled: 'ملغي',
      pending_approval: 'بانتظار الموافقة',
      approved: 'معتمد',
      rejected: 'مرفوض',
      ordered: 'تم الطلب',
      submitted: 'مُقدَّم',
      selected: 'مُختار',
      expired: 'منتهي',
      sent: 'مُرسل',
      partially_received: 'مستلم جزئياً',
      received: 'مستلم',
      posted: 'مُصدر',
      draft: 'مسودة',
      paid: 'مدفوعة',
      partially_paid: 'مدفوعة جزئياً',
    };

    const statusBadges = {
      pending: 'badge-secondary',
      pending_approval: 'badge-info',
      confirmed: 'badge-primary',
      approved: 'badge-success',
      rejected: 'badge-danger',
      cancelled: 'badge-danger',
      ordered: 'badge-warning',
      submitted: 'badge-info',
      partially_received: 'badge-warning',
      received: 'badge-success',
      posted: 'badge-success',
      draft: 'badge-secondary',
      sent: 'badge-info',
      expired: 'badge-secondary',
      paid: 'badge-success',
      partially_paid: 'badge-warning',
    };

    tbody.innerHTML = data.map((inv, i) => {
      const supplier = inv.supplier;
      const statusClass = statusBadges[inv.status] || 'badge-secondary';
      const statusLabel = STATUS_LABELS[inv.status] || inv.status;
      const total = Number(inv.total_amount) || 0;

      return `
        <tr style="border-bottom:1px solid #eee;">
          <td style="padding:0.5rem;text-align:center;color:#667eea;font-weight:bold;">${i + 1}</td>
          <td style="padding:0.5rem;">
            <div style="font-weight:bold;font-size:1rem;color:#667eea;">${esc(inv.order_number || '—')}</div>
          </td>
          <td style="padding:0.5rem;">
            <div style="font-weight:bold;">${supplier ? esc(supplier.name) : '—'}</div>
          </td>
          <td style="padding:0.5rem;text-align:center;">
            <span class="badge ${statusClass} badge-sm">${statusLabel}</span>
          </td>
          <td style="padding:0.5rem;font-weight:bold;text-align:right;">${total.toFixed(2)} جنيه</td>
          <td style="padding:0.5rem;text-align:center;">
            <button class="btn small" onclick="viewInvoice('${inv.id}')" style="background:#667eea;color:white;">عرض</button>
          </td>
          <td style="padding:0.5rem;font-size:0.85rem;color:#666;text-align:center;">${inv.created_at ? new Date(inv.created_at).toLocaleDateString('ar-EG') : '—'}</td>
        </tr>
      `;
    }).join('');
  }

  // ===== عمليات الفاتورة =====

  window.viewInvoice = async function(invId) {
    navigate('/purchases/orders/' + invId);
  };

  // ===== استلام الفاتورة عبر Supabase (بديل /api/purchase_orders/:id/receive) =====
  // لا خادم API في المستودع، فالاستلام يُنفّذ على نفس الجداول التي تستخدمها صفحة الاستلام،
  // و RLS على goods_receipts و goods_receipt_items و purchase_orders هي التي تفرض الصلاحية.
  window.receiveInvoice = async function(invId) {
    if (!confirm('هل تريد استلام فاتورة ' + invId + '؟')) return;

    const session = getCurrentSession();
    if (!session) {
      showNotification('يجب تسجيل الدخول أولاً', 'error');
      return;
    }

    const client = getSupabaseClient();
    if (!client) {
      showNotification('خطأ في الاتصال بقاعدة البيانات', 'error');
      return;
    }

    try {
      const poRes = await client
        .from('purchase_orders')
        .select('id,status,warehouse_id,supplier_id,items:purchase_order_items(id,medicine_id,unit_id,quantity,unit_price,discount_percent,batch_number,expiry_date,medicine:medicines(id,sku,trade_name_ar,trade_name_en))')
        .eq('id', invId)
        .single();

      if (poRes.error || !poRes.data) {
        showNotification('خطأ: ' + ((poRes.error && poRes.error.message) || 'الفاتورة غير موجودة'), 'error');
        return;
      }

      const po = poRes.data;
      if (po.status === 'cancelled') {
        showNotification('الفاتورة ملغاة — لا يمكن استلامها', 'error');
        return;
      }

      // المستلم يُقرأ من القاعدة في الوضعين: في rpc من الإيصالات المرحّلة
      // المربوطة بأمر الشراء (goods_receipts.purchase_order_id)، فلا يُستلم
      // صنف مرتين بعد إعادة تحميل أو استلام جزئي من شاشة أخرى.
      const useRpc = Boolean(window.SlamtakReceipts && window.SlamtakReceipts.enabled());
      let receipts = [];
      let receivedQty = {};

      if (useRpc) {
        const grRes = await client
          .from('goods_receipts')
          .select('id,status,items:goods_receipt_items(purchase_order_item_id,unit_id,qty,qty_entered)')
          .eq('purchase_order_id', invId)
          .eq('status', 'posted');

        if (grRes.error) {
          showNotification('خطأ: ' + (grRes.error.message || 'فشل جلب إيصالات الاستلام'), 'error');
          return;
        }
        receivedQty = window.SlamtakReceipts.accumulateReceived(grRes.data, po.items);
      } else {
        // المخطط 20261108: الكمية الأساسية qty والكمية المُدخلة qty_entered.
        const grRes = await client
          .from('goods_receipts')
          .select('id,status,items:goods_receipt_items(purchase_order_item_id,unit_id,qty,qty_entered)')
          .eq('purchase_order_id', invId);

        if (grRes.error) {
          showNotification('خطأ: ' + (grRes.error.message || 'فشل جلب إيصالات الاستلام'), 'error');
          return;
        }
        receipts = grRes.data || [];
        receipts.forEach(function(receipt) {
          if (receipt.status !== 'posted') return;
          (receipt.items || []).forEach(function(row) {
            const key = row.purchase_order_item_id;
            if (!key) return;
            const poItem = (po.items || []).find(function(it) { return it.id === key; });
            const sameUnit = poItem && poItem.unit_id && row.unit_id === poItem.unit_id;
            const qty = Number(sameUnit ? row.qty_entered : row.qty) || 0;
            if (qty > 0) receivedQty[key] = (receivedQty[key] || 0) + qty;
          });
        });
      }

      // الباقي لكل صنف، فما استُلم سابقًا لا يُستلم مرتين.
      const pending = (po.items || [])
        .map(function(item) {
          return { item: item, remaining: (Number(item.quantity) || 0) - (receivedQty[item.id] || 0) };
        })
        .filter(function(row) { return row.remaining > 0; });

      if (!pending.length) {
        showNotification('كل أصناف الفاتورة مستلمة بالفعل', 'info');
        return;
      }

      const warehouseId = session.warehouse_id || po.warehouse_id;

      // مسار المخطط الجديد خلف العلم: إيصال ذرّي واحد عبر app.post_receipt،
      // والرصيد يُحدّث بالـtrigger وحده. المسار القديم يبقى كما هو تحت.
      if (useRpc) {
        try {
          const posted = await window.SlamtakReceipts.receiveInvoice(client, {
            supplierId: po.supplier_id,
            warehouseId: warehouseId,
            purchaseOrderId: invId,
            rows: pending.map(function (row) { return { item: row.item, quantity: row.remaining }; }),
            // بصمة البنود المتبقية: استلام جزئي ثم استكماله لا يصطدم بالمفتاح نفسه.
            idempotencyKey: 'po-' + invId + '-' + pending
              .map(function (row) { return row.item.id + ':' + row.remaining; }).join('|'),
            notes: 'استلام فاتورة ' + invId
          });
          const marked = await client
            .from('purchase_orders')
            .update({ status: 'received', updated_at: new Date().toISOString() })
            .eq('id', invId);
          if (marked.error) {
            showNotification('تم الاستلام ' + (posted.doc_number || '') + '، لكن تعذر تحديث حالة الفاتورة', 'warning');
          } else {
            showNotification('تم استلام الفاتورة ✓ ' + (posted.doc_number || ''), 'success');
          }
          loadInvoices();
          return;
        } catch (err) {
          showNotification('تعذر الاستلام: ' + ((err && err.message) || err), 'error');
          return;
        }
      }

      // المسار الاحتياطي على مخطط 20261108 أيضًا: goods_receipts
      // (tenant_id, doc_number, supplier_id) و goods_receipt_items
      // (receipt_id, medicine_id, batch_id, qty, unit_cost)، والرصيد يتحرك
      // بحركة receipt في stock_movements عبر SlamtakStock.
      const tenantId = await window.SlamtakStock.resolveTenantId(client, { tenantId: session.tenant_id });
      if (!tenantId) {
        showNotification('تعذر تحديد الحساب (tenant_id) — أعد تسجيل الدخول', 'error');
        return;
      }

      for (const row of pending) {
        const it = row.item;
        if (!it.medicine_id) {
          showNotification('الصنف في الفاتورة بلا medicine_id — لا يمكن استلامه', 'error');
          return;
        }
        if (!it.batch_number || !it.expiry_date) {
          showNotification('لا استلام بلا رقم تشغيلة وتاريخ انتهاء — أكملهما في أمر الشراء أولًا', 'error');
          return;
        }
      }

      // أعِد استخدام إيصال مسودة قائم بدل تكديس إيصالات، وإلا أنشئ واحدًا.
      const draft = receipts.find(function(receipt) { return receipt.status === 'draft'; });
      let receiptId = draft && draft.id;

      if (!receiptId) {
        const created = await client
          .from('goods_receipts')
          .insert({
            id: window.SlamtakStock.newId('GR'),
            tenant_id: tenantId,
            doc_number: 'GR-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
            purchase_order_id: invId,
            supplier_id: po.supplier_id,
            warehouse_id: warehouseId,
            status: 'draft',
            created_by: session.id,
          })
          .select('id')
          .single();

        if (created.error || !created.data) {
          showNotification('خطأ: ' + ((created.error && created.error.message) || 'فشل إنشاء إيصال الاستلام'), 'error');
          return;
        }
        receiptId = created.data.id;
      }

      const now = new Date().toISOString();
      const rows = [];
      let failed = null;

      for (let index = 0; index < pending.length; index++) {
        const item = pending[index].item;
        const qtyEntered = Number(pending[index].remaining);
        const unit = await window.SlamtakStock.resolveUnit(client, item.medicine_id, item.unit_id);
        if (unit.error) { failed = unit.error; break; }

        const qtyBase = Math.round(qtyEntered * unit.factor * 1000) / 1000;
        if (!(qtyBase > 0)) { failed = new Error('كمية الاستلام تصبح صفرًا بعد التحويل للوحدة الأساسية'); break; }

        const unitCostEntered = Math.round((Number(item.unit_price) || 0) * (1 - (Number(item.discount_percent) || 0) / 100) * 10000) / 10000;
        const unitCostBase = Math.round((qtyEntered * unitCostEntered) / qtyBase * 10000) / 10000;

        const batch = await window.SlamtakStock.ensureBatch(client, {
          tenantId: tenantId,
          medicineId: item.medicine_id,
          batchNo: item.batch_number,
          expiryDate: item.expiry_date,
          supplierId: po.supplier_id,
        });
        if (batch.error) { failed = batch.error; break; }

        rows.push({
          id: window.SlamtakStock.newId('GRI'),
          tenant_id: tenantId,
          receipt_id: receiptId,
          purchase_order_item_id: item.id,
          medicine_id: item.medicine_id,
          batch_id: batch.id,
          unit_id: unit.unitId,
          qty: qtyBase,
          qty_entered: qtyEntered,
          unit_cost: unitCostBase,
          unit_cost_entered: unitCostEntered,
        });
      }

      if (failed) {
        if (!draft) {
          const cleanup = await client.from('goods_receipts').delete().eq('id', receiptId);
          if (cleanup.error) console.error('cleanup empty receipt failed:', cleanup.error);
        }
        showNotification('خطأ: ' + (failed.message || 'فشل تجهيز أصناف الاستلام'), 'error');
        return;
      }

      const inserted = await client.from('goods_receipt_items').insert(rows);
      if (inserted.error) {
        // لا نترك إيصالًا فارغًا خلفنا إن أنشأناه في هذه المحاولة؛ المسودة القائمة قد تحوي أصنافًا سابقة فنُبقيها.
        if (!draft) {
          const cleanup = await client.from('goods_receipts').delete().eq('id', receiptId);
          if (cleanup.error) console.error('cleanup empty receipt failed:', cleanup.error);
        }
        showNotification('خطأ: ' + (inserted.error.message || 'فشل تسجيل الأصناف المستلمة'), 'error');
        return;
      }

      const problems = [];

      // الرصيد لا يُكتب هنا: حركة stock_movements يطبّقها الـtrigger على stock_batches.
      for (const row of rows) {
        const moved = await window.SlamtakStock.applyIn(client, {
          tenantId: tenantId,
          medicineId: row.medicine_id,
          batchId: row.batch_id,
          warehouseId: warehouseId,
          supplierId: po.supplier_id,
          quantity: row.qty,
          unitCost: row.unit_cost,
          sourceType: 'goods_receipt',
          sourceId: receiptId,
          createdBy: session.id,
          now: now,
        });
        if (moved.error) problems.push('فشل تحديث رصيد الصنف: ' + (moved.error.message || 'خطأ غير معروف'));
      }

      // الإيصال لا يبقى draft: الإصدار يحتاج received_at وposted_at (قيد ck_goods_receipts_posted_audit).
      const posted = await client
        .from('goods_receipts')
        .update({ status: 'posted', received_at: now, posted_at: now, posted_by: session.id })
        .eq('id', receiptId);

      const updated = await client
        .from('purchase_orders')
        .update({ status: 'received', updated_at: now })
        .eq('id', invId);
      if (posted.error) problems.push('فشل إصدار الإيصال: ' + (posted.error.message || 'خطأ غير معروف'));
      if (updated.error) problems.push('فشل تحديث حالة الفاتورة: ' + (updated.error.message || 'خطأ غير معروف'));

      if (problems.length) {
        showNotification('تم تسجيل الأصناف، لكن ' + problems.join(' · '), 'warning');
      } else {
        showNotification('تم استلام الفاتورة ✓', 'success');
      }
      loadInvoices();
    } catch (e) {
      console.error('Error:', e);
      showNotification('خطأ في الاتصال', 'error');
    }
  };

  // CSS إضافي
  const style = document.createElement('style');
  style.textContent = `
    .notification {
      animation: slideIn 0.3s ease-out;
    }
    @keyframes slideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }
    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    .badge {
      display: inline-block;
      padding: 0.2rem 0.5rem;
      border-radius: 3px;
      font-size: 0.8rem;
      font-weight: bold;
    }
    .badge-success { background: #16a34a; color: white; }
    .badge-danger { background: #dc2626; color: white; }
    .badge-info { background: #2563eb; color: white; }
    .badge-warning { background: #d97706; color: white; }
    .badge-secondary { background: #6b7280; color: white; }
    .badge-primary { background: #667eea; color: white; }
    .badge-sm { padding: 0.15rem 0.4rem; font-size: 0.75rem; }
    .card {
      background: white;
      border-radius: 8px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.08);
      padding: 1rem;
    }
    .stat-card {
      border-radius: 8px;
    }
  `;
  document.head.appendChild(style);

  // بدء
  renderPage();

  function navigate(path) {
    if (typeof window.safeNavigate === 'function') {
      window.safeNavigate(path);
    } else {
      window.location.href = window.SlamtakRoute ? window.SlamtakRoute.url(path) : path;
    }
  }

  function showNotification(message, type) {
    const existing = document.querySelector('.notification');
    if (existing) existing.remove();

    const colors = {
      success: '#16a34a',
      error: '#dc2626',
      warning: '#d97706',
      info: '#2563eb',
    };

    const notification = document.createElement('div');
    notification.className = 'notification';
    notification.style.cssText = `
      position: fixed;
      top: 1rem;
      right: 1rem;
      padding: 0.75rem 1rem;
      border-radius: 4px;
      color: white;
      font-weight: bold;
      z-index: 9999;
      background: ${colors[type] || colors.info};
      box-shadow: 0 2px 10px rgba(0,0,0,0.2);
      animation: slideIn 0.3s ease-out;
    `;
    notification.textContent = message;

    document.body.appendChild(notification);

    setTimeout(() => {
      notification.style.opacity = '0';
      notification.style.transition = 'opacity 0.3s';
      setTimeout(() => notification.remove(), 300);
    }, 3000);
  }

})();
