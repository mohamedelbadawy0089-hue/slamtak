// ============================================================
// صفحة استلام البضائع - لعرض تفاصيل أمر الشراء والاستلام
// ============================================================

(function() {
  'use strict';

  let currentPOId = null;
  let currentPO = null;
  let items = [];
  let receivedItems = [];
  let grId = null;
  // وضع rpc لا يملك إيصال مسودة قديمًا؛ التقدّم يُحفظ من نتيجة الدالة نفسها.
  let rpcMode = false;
  const rpcReceived = {};

  // المسار الافتراضي هو rpc (المخطط الجديد)؛ 'legacy' خروج صريح لقاعدة قديمة.
  async function rpcReady() {
    if (!window.SlamtakReceipts) {
      try { await ensureScreenScript('receipts-rpc.js'); } catch (e) { return false; }
    }
    return Boolean(window.SlamtakReceipts && window.SlamtakReceipts.enabled());
  }

  // الشاشة تستدعي showNotification في كل إجراء، ولم تكن معرّفة هنا (تعريف محلي
  // في الشاشات الشقيقة فقط)، فكان كل زر يرمي ReferenceError ويُسقط الواجهة.
  function showNotification(message, type) {
    const existing = document.querySelector('.notification');
    if (existing) existing.remove();
    const colors = { success: '#16a34a', error: '#dc2626', warning: '#d97706', info: '#2563eb' };
    const notification = document.createElement('div');
    notification.className = 'notification';
    notification.style.cssText = [
      'position:fixed', 'top:1rem', 'right:1rem', 'padding:0.75rem 1rem',
      'border-radius:4px', 'color:white', 'font-weight:bold', 'z-index:9999',
      'background:' + (colors[type] || colors.info),
      'box-shadow:0 2px 10px rgba(0,0,0,0.2)'
    ].join(';');
    notification.textContent = message;
    document.body.appendChild(notification);
    setTimeout(function() { try { notification.remove(); } catch (e) {} }, 4000);
  }

  function esc(str) {
    if (!str) return '';
    return String(str).replace(/[<>"'&]/g, function(c) {
      return { '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' }[c];
    });
  }

  function formatCurrency(amount) {
    return (amount || 0).toFixed(2);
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

  // ===== جلب بيانات أمر الشراء =====

  async function loadPurchaseOrder(poId) {
    currentPOId = poId;
    const client = getSupabaseClient();
    if (!client) {
      renderLoadError('تعذر الاتصال بقاعدة البيانات', 'لم يُنشأ عميل Supabase — تحقق من تحميل supabase-config.js ومفتاح anon.', null);
      return;
    }

    try {
      // جلب أمر الشراء
      // المخطط الجديد: الصنف medicines لا products، واسم المورّد هو name لا
      // name_ar، ووحدة الشراء على البند نفسه. لا عمود في هذا الاستعلام إلا وهو
      // موجود في الهجرات (0001 و0007).
      const poRes = await client
        .from('purchase_orders')
        .select('*,supplier:suppliers(id,name,code,phone,email),items:purchase_order_items(*,medicine:medicines(id,sku,trade_name_ar,trade_name_en,scientific_name,form,strength,is_active,medicine_units(barcode,is_base,unit:units(name))))')
        .eq('id', poId)
        .single();

      if (poRes.data) {
        currentPO = poRes.data;
        items = (poRes.data.items || []).map(withProductView);
      } else {
        // لا يُترك الصفحة فارغة: نعرض السبب مع زر رجوع.
        renderLoadError(
          poRes.error ? 'تعذر جلب أمر الشراء' : 'أمر الشراء غير موجود',
          poRes.error ? describeError(poRes.error) : 'تحقق من رقم أمر الشراء أو أنه لم يُحذف.',
          poRes.error && (poRes.error.code || poRes.error.status)
        );
        return;
      }

      // في وضع rpc لا استعلام على أعمدة النظام القديم (purchase_order_id/created_at
      // غير موجودة هناك)، ولا إيصال مسودة: كل صنف يُرحّل بإيصال ذرّي عند استلامه.
      rpcMode = await rpcReady();
      if (rpcMode) {
        receivedItems = [];
        grId = 'rpc:' + poId;
        // التقدّم من القاعدة، لا من ذاكرة الصفحة: إعادة التحميل تعيده كما هو.
        await loadRpcProgress(client, poId);
      } else {
        const grRes = await client
          .from('goods_receipts')
          .select('*,items:goods_receipt_items(*)')
          .eq('purchase_order_id', poId)
          .order('received_at', { ascending: false })
          .limit(10);

        receivedItems = grRes.data || [];
        grId = receivedItems.length > 0 ? receivedItems[0].id : null;
      }

      renderPage();
    } catch (e) {
      console.error('Error loading purchase order:', e);
      renderLoadError('تعذر جلب أمر الشراء', describeError(e), e && (e.code || e.status));
    }
  }

  // الشاشة تعرض حقول المنتج في الجدول؛ في المخطط الجديد الصنف medicines،
  // فنبنى منه شكل العرض مرة واحدة بدل تكرار التحويل في كل خلية.
  function withProductView(item) {
    const med = item.medicine || {};
    const units = med.medicine_units || [];
    const base = units.find(u => u.is_base) || units[0] || {};
    return Object.assign({}, item, {
      product: {
        id: med.id,
        name: med.trade_name_en || med.trade_name_ar,
        name_ar: med.trade_name_ar,
        scientific_name: med.scientific_name,
        barcode: base.barcode,
        sku: med.sku,
        dosage_form: med.form,
        strength: med.strength,
        unit_of_measure: (base.unit && base.unit.name) || 'وحدة',
        is_active: med.is_active,
      },
    });
  }

  // مجموع المستلم لكل بند، من الإيصالات المرحّلة لهذا الأمر.
  async function loadRpcProgress(client, poId) {
    Object.keys(rpcReceived).forEach(function (key) { delete rpcReceived[key]; });

    const res = await client
      .from('goods_receipts')
      .select('id,doc_number,status,received_at,items:goods_receipt_items(purchase_order_item_id,unit_id,qty,qty_entered)')
      .eq('purchase_order_id', poId)
      .eq('status', 'posted')
      .order('received_at', { ascending: false })
      .limit(200);

    if (res.error) {
      console.error('Error loading receipts progress:', res.error);
      showNotification('تعذر قراءة الكميات المستلمة: ' + (res.error.message || 'سبب غير معروف'), 'error');
      return;
    }

    // القائمة تُعرض من الإيصالات نفسها، لا من مصفوفة فارغة.
    receivedItems = res.data || [];

    const totals = window.SlamtakReceipts && window.SlamtakReceipts.accumulateReceived
      ? window.SlamtakReceipts.accumulateReceived(res.data, items)
      : {};

    Object.keys(totals).forEach(function (key) {
      rpcReceived[key] = Number(totals[key]) || 0;
    });
  }

  // رسالة خطأ مقروءة بدل صفحة بيضاء عند فشل الجلب.
  function describeError(e) {
    if (!e) return 'سبب غير معروف';
    const parts = [e.message || String(e)];
    if (e.status) parts.push('HTTP ' + e.status);
    if (e.code) parts.push('(' + e.code + ')');
    if (e.details) parts.push(e.details);
    if (e.hint) parts.push('تلميح: ' + e.hint);
    return parts.filter(Boolean).join(' — ');
  }

  function renderLoadError(title, detail, code) {
    const host = document.getElementById('section-body');
    if (!host) {
      showNotification(title + ': ' + detail, 'error');
      return;
    }
    host.innerHTML = `
      <div class="card" style="border-right:4px solid #dc2626;text-align:right;">
        <h3 style="margin:0 0 0.5rem;color:#dc2626;">⚠️ ${esc(title)}</h3>
        <p class="muted" style="margin:0 0 0.75rem;">${esc(detail)}</p>
        ${code ? `<p class="muted" style="margin:0 0 0.75rem;font-size:0.8rem;">الرمز: ${esc(String(code))}</p>` : ''}
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
          <a class="btn" data-link href="/purchases/receiving">🔙 رجوع لقائمة الاستلام</a>
          <a class="btn" data-link href="/purchases/orders">📋 أوامر الشراء</a>
          <button class="btn" type="button" id="reload-po-btn">🔄 إعادة المحاولة</button>
        </div>
      </div>`;
    const retry = document.getElementById('reload-po-btn');
    if (retry) retry.addEventListener('click', () => loadPurchaseOrder(currentPOId));
  }

  // ===== حساب الإحصائيات =====

  function getItemStatus(itemId) {
    if (!grId) return 'not_received';
    const gr = receivedItems.find(r => r.id === grId);
    if (!gr) return 'not_received';
    const ri = gr.items ? gr.items.find(i => i.purchase_order_item_id === itemId) : null;
    if (!ri) return 'not_received';
    return 'partial';
  }

  function getReceivedQty(itemId) {
    if (rpcMode) return Number(rpcReceived[itemId]) || 0;
    if (!grId) return 0;
    const gr = receivedItems.find(r => r.id === grId);
    if (!gr) return 0;
    const ri = gr.items ? (gr.items.find(i => i.purchase_order_item_id === itemId) || {}) : {};
    return Number(ri.qty_entered != null ? ri.qty_entered : ri.qty) || 0;
  }

  function getRemainingQty(item) {
    return Number(item.quantity) - getReceivedQty(item.id);
  }

  function getTotalReceived() {
    return items.reduce((sum, item) => sum + getReceivedQty(item.id), 0);
  }

  function getTotalOrdered() {
    return items.reduce((sum, item) => sum + Number(item.quantity), 0);
  }

  function getItemTotalPrice(item) {
    const qty = Number(item.quantity);
    const price = Number(item.unit_price);
    const discount = Number(item.discount_percent) || 0;
    return qty * price * (1 - discount / 100);
  }

  function getItemSubtotal(item) {
    const qty = Number(item.quantity);
    const price = Number(item.unit_price);
    const discount = Number(item.discount_percent) || 0;
    return qty * price * (1 - discount / 100);
  }

  function getReceivedSubtotal(itemId) {
    const receivedQty = getReceivedQty(itemId);
    const item = items.find(i => i.id === itemId);
    if (!item) return 0;
    const unitPrice = Number(item.unit_price);
    const discount = Number(item.discount_percent) || 0;
    return receivedQty * unitPrice * (1 - discount / 100);
  }

  function getOrderTotal() {
    return items.reduce((sum, item) => sum + getItemTotalPrice(item), 0);
  }

  function getReceivedTotal() {
    return items.reduce((sum, item) => sum + getReceivedSubtotal(item.id), 0);
  }

  function getRemainingTotal() {
    return getOrderTotal() - getReceivedTotal();
  }

  function getReceivedPercentage() {
    const ordered = getTotalOrdered();
    if (ordered === 0) return 0;
    return (getTotalReceived() / ordered) * 100;
  }

  // ===== رسم الصفحة =====

  function renderPage() {
    if (!currentPO) return;

    const sectionBody = document.getElementById('section-body');
    if (!sectionBody) return;

    const po = currentPO;

    // تحديد حالة الطلب
    let statusBadge = '';
    if (po.status === 'received' || po.status === 'posted') {
      statusBadge = '<span class="badge badge-success">تم الاستلام</span>';
    } else if (po.status === 'partially_received') {
      statusBadge = '<span class="badge badge-warning">مستلم جزئياً</span>';
    } else if (po.status === 'cancelled') {
      statusBadge = '<span class="badge badge-danger">ملغي</span>';
    } else if (po.status === 'pending_approval') {
      statusBadge = '<span class="badge badge-info">بانتظار الموافقة</span>';
    } else if (po.status === 'pending') {
      statusBadge = '<span class="badge badge-secondary">قيد الانتظار</span>';
    } else {
      statusBadge = '<span class="badge">' + esc(po.status) + '</span>';
    }

    const receivedPct = getReceivedPercentage();
    const isFullyReceived = receivedPct >= 100;
    // partially_received حالة يكتبها post_receipt بعد أول استلام جزئي؛ بغيرها
    // تختفي أزرار الاستلام فور حفظ أول صنف.
    const canReceive = !isFullyReceived &&
      (po.status === 'pending' || po.status === 'confirmed' ||
       po.status === 'pending_approval' || po.status === 'approved' ||
       po.status === 'ordered' || po.status === 'submitted' ||
       po.status === 'partially_received');

    const supplier = po.supplier;

    // حساب التاريخ للميلاد
    const orderDate = po.order_date ? new Date(po.order_date) : new Date();
    const orderDateStr = orderDate.toLocaleDateString('ar-EG', { dateStyle: 'medium' });

    sectionBody.innerHTML = `
      <div class="card" style="animation:fadeIn 0.3s ease-in;">
        <!-- رأس الصفحة -->
        <div style="display:flex;align-items:center;justify-content:space-between;padding:0;margin-bottom:1rem;flex-wrap:wrap;gap:0.5rem;">
          <div>
            <h1 style="margin:0;font-size:1.5rem;">📦 استلام بضائع</h1>
            <span class="muted" style="font-size:0.9rem;">${esc(po.order_number)}</span>
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <a class="btn" href="/purchases/orders/${po.id}/edit">✏️ تعديل</a>
            <button class="btn" onclick="navigate('/purchases/orders/${po.id}/receive')" style="display:${canReceive ? 'inline-block' : 'none'};">📥 استلام بضائع</button>
            <a class="btn" href="/purchases">🔙 رجوع</a>
            <a class="btn" href="/purchases/orders/${po.id}">📋 عرض</a>
          </div>
        </div>

        <!-- معلومات الطلب -->
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:1rem;margin-bottom:1rem;">
          <div class="card info-card">
            <div class="muted">رقم الأمر</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#667eea;word-break:break-all;">${esc(po.order_number)}</div>
          </div>
          <div class="card info-card">
            <div class="muted">المورد</div>
            <div style="font-weight:bold;">${supplier ? esc(supplier.name) : 'غير معروف'}</div>
            <div class="muted">${supplier ? esc(supplier.code || '') : ''}</div>
          </div>
          <div class="card info-card">
            <div class="muted">تاريخ الطلب</div>
            <div>${orderDateStr}</div>
          </div>
          <div class="card info-card">
            <div class="muted">الحالة</div>
            <div>${statusBadge}</div>
          </div>
          <div class="card info-card">
            <div class="muted">إجمالي الطلب</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#dc2626;">${formatCurrency(getOrderTotal())} جنيه</div>
          </div>
          <div class="card info-card">
            <div class="muted">إجمالي المستلم</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#16a34a;">${formatCurrency(getReceivedTotal())} جنيه</div>
          </div>
          <div class="card info-card">
            <div class="muted">الباقي للاستلام</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#d97706;">${formatCurrency(getRemainingTotal())} جنيه</div>
          </div>
          <div class="card info-card">
            <div class="muted">الاستلام#${(getTotalReceived() / getTotalOrdered() * 100).toFixed(0)}%</div>
            <div style="font-size:1.2rem;font-weight:bold;">${getTotalReceived()} / ${getTotalOrdered()} وحدة</div>
          </div>
        </div>

        ${isFullyReceived ? `
          <div style="background:#fef3c7;border:2px solid #f59e0b;border-radius:4px;padding:0.75rem;margin-bottom:1rem;text-align:center;">
            <span class="muted">تم استلام جميع البضائع لهذا الأمر</span>
          </div>
        ` : `
          <div style="background:#e0f2fe;border:2px solid #38bdf8;border-radius:4px;padding:0.75rem;margin-bottom:1rem;text-align:center;color:#0369a1;">
            <span class="muted">${isFullyReceived ? 'تم استلام الكل' : 'باقي للاستلام: ' + (getTotalOrdered() - getTotalReceived()) + ' وحدة (' + (100 - receivedPct).toFixed(1) + '%)'}</span>
            ${canReceive ? '<button class="btn primary" style="margin-left:0.5rem;" onclick="startReceiving()">📥 استلام الآن</button>' : ''}
          </div>
        `}

        <!-- جدول البنود -->
        <div class="card" style="overflow:hidden;">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:0.5rem 0.75rem;background:#f8f9fa;border-bottom:2px solid #ddd;">
            <h3 style="margin:0;">📋 بنود الأمر</h3>
            <span class="muted">${items.length} صنف${items.length !== 1 ? 'ات' : ''}</span>
          </div>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-size:0.9rem;">
              <thead>
                <tr style="background:#f8f9fa;border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;width:30px;">#</th>
                  <th style="padding:0.5rem;width:180px;">🧪 المنتج</th>
                  <th style="padding:0.5rem;width:80px;">الباركود / SKU</th>
                  <th style="padding:0.5rem;width:80px;">النوع</th>
                  <th style="padding:0.5rem;width:80px;">الصبغة</th>
                  <th style="padding:0.5rem;width:100px;">الوحدة</th>
                  <th style="padding:0.5rem;width:80px;">الكمية المطلوبة</th>
                  <th style="padding:0.5rem;width:100px;">الكمية المسلمة</th>
                  <th style="padding:0.5rem;width:100px;">الباقي</th>
                  <th style="padding:0.5rem;width:100px;">السعر الوحيدي</th>
                  <th style="padding:0.5rem;width:100px;">الإجمالي (طلب)</th>
                  <th style="padding:0.5rem;width:100px;">الإجمالي (استلام)</th>
                  <th style="padding:0.5rem;width:80px;">الخصم %</th>
                  <th style="padding:0.5rem;width:80px;">ملاحظات</th>
                  <th style="padding:0.5rem;width:80px;">إجراء</th>
                </tr>
              </thead>
              <tbody>
                ${items.map((item, index) => {
                  const receivedQty = getReceivedQty(item.id);
                  const remainingQty = getRemainingQty(item);
                  const isPartial = receivedQty > 0 && remainingQty > 0;
                  const isFullyReceivedItem = receivedQty >= Number(item.quantity);
                  const statusClass = isFullyReceivedItem ? 'text-success' : (isPartial ? 'text-warning' : 'text-muted');

                  return `
                    <tr style="border-bottom:1px solid #eee;">
                      <td style="padding:0.5rem;text-align:center;font-weight:bold;">${index + 1}</td>
                      <td style="padding:0.5rem;">
                        <div style="font-weight:bold;">${esc(item.product.name_ar || item.product.name)}</div>
                        <div class="muted" style="font-size:0.8rem;">${esc(item.product.scientific_name || '')}</div>
                      </td>
                      <td style="padding:0.5rem;font-size:0.85rem;">
                        <span class="badge badge-sm badge-secondary">${esc(item.product.sku || '—')}</span>
                        ${item.product.barcode ? ' <span class="muted">' + esc(item.product.barcode) + '</span>' : ''}
                      </td>
                      <td style="padding:0.5rem;font-size:0.85rem;">${esc(item.product.dosage_form || '')}</td>
                      <td style="padding:0.5rem;font-size:0.85rem;">${esc(item.product.strength || '')}</td>
                      <td style="padding:0.5rem;font-size:0.85rem;">${esc(item.product.unit_of_measure || 'وحدة')}</td>
                      <td style="padding:0.5rem;font-weight:bold;">${item.quantity}</td>
                      <td style="padding:0.5rem;font-weight:bold;color:#16a34a;">${receivedQty}</td>
                      <td style="padding:0.5rem;color:#d97706;font-weight:bold;">${remainingQty > 0 ? remainingQty : '<span class="text-success">■</span>'}</td>
                      <td style="padding:0.5rem;text-align:right;">${formatCurrency(item.unit_price)}</td>
                      <td style="padding:0.5rem;text-align:right;font-weight:bold;">${formatCurrency(getItemTotalPrice(item))}</td>
                      <td style="padding:0.5rem;text-align:right;color:#16a34a;">${formatCurrency(getReceivedSubtotal(item.id))}</td>
                      <td style="padding:0.5rem;">${item.discount_percent || 0}%</td>
                      <td style="padding:0.5rem;font-size:0.85rem;color:#666;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(item.notes || '')}">${esc(item.notes || '—')}</td>
                      <td style="padding:0.5rem;text-align:center;">
                        ${!isFullyReceivedItem && canReceive
                          ? '<button class="btn small" onclick="receiveItem(\'' + item.id + '\')">📥 استلام</button>'
                          : isFullyReceivedItem ? '<span class="badge badge-success badge-sm">تمت</span>' : '<span class="badge badge-sm">—</span>'}
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
              <tfoot style="background:#f8f9fa;border-top:2px solid #ddd;">
                <tr>
                  <td colspan="10" style="padding:0.5rem;font-weight:bold;text-align:right;">الإجمالي:</td>
                  <td style="padding:0.5rem;font-weight:bold;text-align:right;color:#dc2626;">${getOrderTotal().toFixed(2)} جنيه</td>
                  <td style="padding:0.5rem;font-weight:bold;text-align:right;color:#16a34a;">${getReceivedTotal().toFixed(2)} جنيه</td>
                  <td colspan="2"></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        <!-- ملاحظات الطلب -->
        ${po.notes ? `
          <div style="margin-top:0.75rem;padding:0.5rem 0.75rem;background:#fff3cd;border-left:4px solid #ffc107;border-radius:4px;">
            <strong style="color:#856404;">📝 ملاحظات الطلب:</strong>
            <p style="margin:0.25rem 0 0;color:#856404;">${esc(po.notes)}</p>
          </div>
        ` : ''}

        <!-- إصدارات الاستلام -->
        <div style="margin-top:1rem;">
          <h3 style="margin:0 0 0.5rem 0;">📦 إيصالات الاستلام (${receivedItems.length})</h3>
          ${receivedItems.map(gr => {
            const totalItems = (gr.items || []).length;
            const lineQty = function(i) { return Number(i.qty_entered != null ? i.qty_entered : i.qty) || 0; };
            const totalQty = (gr.items || []).reduce((sum, i) => sum + lineQty(i), 0);
            const totalAmount = (gr.items || []).reduce((sum, i) => {
              const item = items.find(it => it.id === i.purchase_order_item_id);
              if (!item) return sum;
              return sum + lineQty(i) * Number(item.unit_price) * (1 - (item.discount_percent || 0) / 100);
            }, 0);

            const createdAt = (gr.received_at || gr.created_at) ? new Date(gr.received_at || gr.created_at) : new Date();
            const createdStr = createdAt.toLocaleDateString('ar-EG', { dateStyle: 'medium' });

            return `
              <div style="border:1px solid #ddd;border-radius:4px;padding:0.75rem;margin-bottom:0.5rem;display:grid;grid-template-columns:1fr auto;gap:0.5rem;align-items:center;">
                <div>
                  <span class="badge badge-info badge-sm">GR-${String(gr.id).slice(0,8)}</span>
                  <span class="muted">| ${createdStr}</span>
                  <span class="muted">| ${totalItems} صنف ${totalItems !== 1 ? 'ات' : ''}</span>
                  <span class="muted">| ${totalQty} وحدة</span>
                  <span style="font-weight:bold;color:#16a34a;">| ${formatCurrency(totalAmount)} جنيه</span>
                </div>
                <button class="btn small" onclick="viewGrReceipt('${gr.id}')">عرض</button>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  // ===== بدء استلام =====

  window.startReceiving = async function() {
    if (!currentPOId) return;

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

    showNotification('جارٍ إنشاء إيصال الاستلام...', 'info');

    if (await rpcReady()) {
      // لا إيصال مسودة في المخطط الجديد: كل صنف يُرحّل بإيصال ذرّي عند استلامه.
      grId = 'rpc:' + currentPOId;
      showNotification('الاستلام عبر المخطط الجديد: يُسجَّل الإيصال عند استلام الصنف', 'info');
      await loadPurchaseOrder(currentPOId);
      return;
    }

    try {
      // إنشاء إيصال استلام على مخطط 20261108: tenant_id وdoc_number وsupplier_id إلزامية.
      const tenantId = await window.SlamtakStock.resolveTenantId(client, { tenantId: session.tenant_id });
      if (!tenantId) {
        showNotification('تعذر تحديد الحساب (tenant_id) — أعد تسجيل الدخول', 'error');
        return;
      }
      const grData = {
        id: window.SlamtakStock.newId('GR'),
        tenant_id: tenantId,
        doc_number: 'GR-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
        purchase_order_id: currentPOId,
        supplier_id: currentPO && currentPO.supplier_id,
        warehouse_id: session.warehouse_id || currentPO?.warehouse_id,
        created_by: session.id,
        status: 'draft',
      };

      const { data: gr, error: grError } = await client
        .from('goods_receipts')
        .insert(grData)
        .select('id')
        .single();

      if (grError) {
        console.error('Error creating goods receipt:', grError);
        showNotification('خطأ: ' + (grError.message || 'فشل الإنشاء'), 'error');
        return;
      }

      grId = gr.id;
      showNotification('تم إنشاء إيصال الاستلام ' + grId, 'success');

      // إعادة تحميل البيانات
      await loadPurchaseOrder(currentPOId);
    } catch (e) {
      console.error('Error:', e);
      showNotification('خطأ: ' + (e.message || 'فشل العملية'), 'error');
    }
  };

  // ===== استلام صنف =====

  window.receiveItem = async function(itemId) {
    if (!currentPOId || !grId) {
      showNotification('يجب أولاً إنشاء إيصال استلام', 'warning');
      return;
    }

    const item = items.find(i => i.id === itemId);
    if (!item) {
      showNotification('الصنف غير موجود', 'error');
      return;
    }

    const remaining = getRemainingQty(item);
    if (remaining <= 0) {
      showNotification('هذا الصنف مستلم بالكامل بالفعل', 'info');
      return;
    }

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

    if (await rpcReady()) {
      try {
        const line = await window.SlamtakReceipts.buildLine(client, item, remaining);
        // المفتاح يحمل المجموع التراكمي بعد هذا الاستلام: إعادة المحاولة نفسها
        // لا تُنشئ إيصالًا ثانيًا، واستلام لاحق بمجموع جديد يمرّ.
        const cumulative = getReceivedQty(itemId) + remaining;
        const posted = await window.SlamtakReceipts.postReceipt(client, {
          supplierId: currentPO.supplier_id,
          warehouseId: currentPO.warehouse_id,
          purchaseOrderId: currentPOId,
          lines: [line],
          idempotencyKey: 'po-item-' + itemId + '-to-' + cumulative,
          notes: 'استلام صنف من ' + currentPOId
        });
        showNotification('تم استلام الصنف ✓ ' + (posted.doc_number || ''), 'success');
        // لا زيادة محلية: إعادة التحميل تقرأ المجموع من القاعدة.
        await loadPurchaseOrder(currentPOId);
      } catch (err) {
        showNotification('تعذر الاستلام: ' + ((err && err.message) || err), 'error');
      }
      return;
    }

    // إضافة صنف إلى إيصال الاستلام (مخطط 20261108: receipt_id, medicine_id, batch_id, qty...)
    const tenantId = await window.SlamtakStock.resolveTenantId(client, { tenantId: session.tenant_id });
    if (!tenantId) {
      showNotification('تعذر تحديد الحساب (tenant_id) — أعد تسجيل الدخول', 'error');
      return;
    }
    if (!item.medicine_id) {
      showNotification('الصنف بلا medicine_id — لا يمكن استلامه', 'error');
      return;
    }
    if (!item.batch_number || !item.expiry_date) {
      showNotification('لا استلام بلا رقم تشغيلة وتاريخ انتهاء — أكملهما في أمر الشراء أولًا', 'error');
      return;
    }

    const unit = await window.SlamtakStock.resolveUnit(client, item.medicine_id, item.unit_id);
    if (unit.error) {
      showNotification('خطأ: ' + (unit.error.message || 'وحدة الصنف غير معروفة'), 'error');
      return;
    }
    const qtyEntered = Number(remaining);
    const qtyBase = Math.round(qtyEntered * unit.factor * 1000) / 1000;
    if (!(qtyBase > 0)) {
      showNotification('كمية الاستلام تصبح صفرًا بعد التحويل للوحدة الأساسية', 'error');
      return;
    }
    const unitCostEntered = Math.round((Number(item.unit_price) || 0) * (1 - (Number(item.discount_percent) || 0) / 100) * 10000) / 10000;
    const unitCostBase = Math.round((qtyEntered * unitCostEntered) / qtyBase * 10000) / 10000;

    const batch = await window.SlamtakStock.ensureBatch(client, {
      tenantId: tenantId,
      medicineId: item.medicine_id,
      batchNo: item.batch_number,
      expiryDate: item.expiry_date,
      supplierId: currentPO && currentPO.supplier_id,
    });
    if (batch.error) {
      showNotification('خطأ: ' + (batch.error.message || 'فشل تجهيز التشغيلة'), 'error');
      return;
    }

    const { error } = await client
      .from('goods_receipt_items')
      .insert({
        id: window.SlamtakStock.newId('GRI'),
        tenant_id: tenantId,
        receipt_id: grId,
        purchase_order_item_id: itemId,
        medicine_id: item.medicine_id,
        batch_id: batch.id,
        unit_id: unit.unitId,
        qty: qtyBase,
        qty_entered: qtyEntered,
        unit_cost: unitCostBase,
        unit_cost_entered: unitCostEntered,
      });

    if (error) {
      console.error('Error adding item to receipt:', error);
      showNotification('خطأ: ' + (error.message || 'فشل الإضافة'), 'error');
      return;
    }

    showNotification('تم إضافة الصنف إلى الاستلام', 'success');
    await loadPurchaseOrder(currentPOId);
  };

  // سطر واحد: PostgREST يرفض الأسطر الجديدة داخل select.
  const RECEIPT_SELECT = '*,purchase_order:purchase_orders(id,order_number),items:goods_receipt_items(id,qty,qty_entered,unit_cost,unit_cost_entered,unit_id,medicine_id,purchase_order_item_id,medicine:medicines(id,sku,trade_name_ar,trade_name_en),batch:batches(batch_no,expiry_date))';

  // goods_receipt_items.unit_id بلا علاقة FK بـ units، فلا يصلح تضمينه في select؛
  // تُقرأ أسماء الوحدات باستعلام ثانٍ وتُمرَّر إلى normalizeReceipt.
  async function fetchUnitNames(client, items) {
    const ids = Array.from(new Set((items || []).map(function (it) { return it.unit_id; }).filter(Boolean)));
    const map = {};
    if (!ids.length) return map;
    const res = await client.from('units').select('id,name').in('id', ids);
    if (res && res.data) res.data.forEach(function (u) { map[u.id] = u.name; });
    return map;
  }

  // الشاشة بُنيت على أعمدة النظام القديم (quantity/unit_price/created_at/product)؛
  // نحوّل صفوف 20261108 إلى الشكل نفسه بدل تكرار قوالب العرض.
  // الكمية والسعر بالوحدة المُدخلة (qty_entered/unit_cost_entered) عند توفرها،
  // وإلا نرجع إلى الكمية الأساسية (qty/unit_cost).
  function normalizeReceipt(gr, unitNames) {
    const names = unitNames || {};
    return Object.assign({}, gr, {
      created_at: gr.received_at || gr.posted_at || new Date().toISOString(),
      items: (gr.items || []).map(function (it) {
        const med = it.medicine || {};
        const hasEntered = it.qty_entered != null;
        const quantity = Number(hasEntered ? it.qty_entered : it.qty) || 0;
        const unitPrice = Number(it.unit_cost_entered != null ? it.unit_cost_entered : it.unit_cost) || 0;
        const unitName = (it.unit && it.unit.name) || (it.unit_id && names[it.unit_id]) || '';
        return Object.assign({}, it, {
          quantity: quantity,
          unit_price: unitPrice,
          discount_percent: 0,
          product: {
            name_ar: med.trade_name_ar,
            name: med.trade_name_en || med.trade_name_ar,
            barcode: null,
            sku: med.sku,
            unit_of_measure: unitName,
          },
        });
      }),
    });
  }

  // ===== عرض إيصال الاستلام =====

  window.viewGrReceipt = async function(grId) {
    if (String(grId || '').indexOf('rpc:') === 0) {
      showNotification('إيصالات المخطط الجديد تُعرض من سجل الحركات، لا من إيصالات النظام القديم.', 'info');
      return;
    }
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
      const res = await client
        .from('goods_receipts')
        .select(RECEIPT_SELECT)
        .eq('id', grId)
        .single();

      if (!res.data) {
        showNotification('إيصال الاستلام غير موجود', 'error');
        return;
      }

      const unitNames = await fetchUnitNames(client, res.data.items);
      renderGRReceiptView(normalizeReceipt(res.data, unitNames));
    } catch (e) {
      console.error('Error:', e);
      showNotification('خطأ: ' + (e.message || 'فشل الجلب'), 'error');
    }
  };

  function renderGRReceiptView(gr) {
    const sectionBody = document.getElementById('section-body');
    if (!sectionBody) return;

    const createdAt = gr.created_at ? new Date(gr.created_at) : new Date();
    const createdStr = createdAt.toLocaleDateString('ar-EG', { dateStyle: 'medium' });

    const items = gr.items || [];
    const totalQty = items.reduce((sum, i) => sum + Number(i.quantity), 0);
    const totalAmount = items.reduce((sum, i) => {
      const price = Number(i.unit_price);
      const discount = Number(i.discount_percent) || 0;
      return sum + Number(i.quantity) * price * (1 - discount / 100);
    }, 0);

    const po = gr.purchase_order;

    sectionBody.innerHTML = `
      <div class="card" style="animation:fadeIn 0.3s ease-in;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:0 0.75rem 0.75rem 0.75rem;margin-bottom:1rem;flex-wrap:wrap;gap:0.5rem;">
          <div>
            <h1 style="margin:0;font-size:1.5rem;">📦 إيصال استلام</h1>
            <span class="muted">رقم: ${gr.id}</span>
          </div>
          <div style="display:flex;gap:0.5rem;">
            <button class="btn" onclick="printGrReceipt('${gr.id}')">🖨️ طباعة</button>
            <a class="btn" href="/purchases/orders/${po.id}">🔙 رجوع</a>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:1rem;margin-bottom:1rem;">
          <div class="card info-card">
            <div class="muted">رقم الإيصالات</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#667eea;">${esc(gr.id)}</div>
          </div>
          <div class="card info-card">
            <div class="muted">تاريخ الإصدار</div>
            <div style="font-weight:bold;">${createdStr}</div>
          </div>
          <div class="card info-card">
            <div class="muted">حالة</div>
            <div>${gr.status === 'posted' ? '<span class="badge badge-success">مُصدَّر</span>' : '<span class="badge badge-warning">قيد المراجعة</span>'}</div>
          </div>
          <div class="card info-card">
            <div class="muted">مخزن</div>
            <div>${gr.warehouse_id ? String(gr.warehouse_id).slice(0, 8) : '—'}</div>
          </div>
          <div class="card info-card">
            <div class="muted">إجمالي الأصناف</div>
            <div style="font-weight:bold;">${items.length} صنف${items.length !== 1 ? 'ات' : ''}</div>
          </div>
          <div class="card info-card">
            <div class="muted">إجمالي الكمية</div>
            <div style="font-weight:bold;">${totalQty} وحدة</div>
          </div>
          <div class="card info-card">
            <div class="muted">إجمالي المبلغ</div>
            <div style="font-size:1.2rem;font-weight:bold;color:#16a34a;">${formatCurrency(totalAmount)} جنيه</div>
          </div>
        </div>

        <div style="border:2px solid #38bdf8;border-radius:8px;padding:1rem;margin-bottom:1rem;background:#f0f9ff;">
          <h3 style="margin:0 0 0.5rem 0;color:#0369a1;">📋 تفاصيل الإيصال</h3>
          <table style="width:100%;border-collapse:collapse;font-size:0.9rem;">
            <thead>
              <tr style="background:#e0f2fe;text-align:right;">
                <th style="padding:0.5rem;">المنتج</th>
                <th style="padding:0.5rem;">الكمية</th>
                <th style="padding:0.5rem;">السعر</th>
                <th style="padding:0.5rem;">الخصم %</th>
                <th style="padding:0.5rem;">الإجمالي</th>
              </tr>
            </thead>
            <tbody>
              ${items.map((item, i) => `
                <tr style="border-bottom:1px solid #eee;">
                  <td style="padding:0.5rem;">${esc(item.product.name_ar || item.product.name)}</td>
                  <td style="padding:0.5rem;">${item.quantity} ${item.product.unit_of_measure || 'وحدة'}</td>
                  <td style="padding:0.5rem;text-align:right;">${formatCurrency(item.unit_price)}</td>
                  <td style="padding:0.5rem;">${item.discount_percent || 0}%</td>
                  <td style="padding:0.5rem;text-align:right;font-weight:bold;color:#16a34a;">${formatCurrency(Number(item.quantity) * Number(item.unit_price) * (1 - (item.discount_percent || 0) / 100))}</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot style="border-top:2px solid #38bdf8;">
              <tr>
                <td colspan="4" style="padding:0.5rem;font-weight:bold;text-align:right;">الإجمالي:</td>
                <td style="padding:0.5rem;font-weight:bold;text-align:right;color:#16a34a;font-size:1rem;">${formatCurrency(totalAmount)} جنيه</td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div style="margin-bottom:1rem;">
          ${gr.status !== 'posted' ? '<button class="btn success" onclick="postGrReceipt()" style="margin-right:0.5rem;">✅ تأكيد الإصدار (Post)</button>' : ''}
          <button class="btn" onclick="navigate('/purchases/orders/${po.id}')">🔙 رجوع</button>
        </div>
      </div>
    `;
  }

  window.postGrReceipt = async function() {
    if (!grId) return;

    const client = getSupabaseClient();
    if (!client) {
      showNotification('خطأ في الاتصال بقاعدة البيانات', 'error');
      return;
    }

    if (await rpcReady()) {
      // كل صنف رُحّل بإيصاله؛ تبقى حالة أمر الشراء.
      const marked = await client
        .from('purchase_orders')
        .update({ status: 'received', updated_at: new Date().toISOString() })
        .eq('id', currentPOId);
      if (marked.error) {
        showNotification('خطأ: ' + (marked.error.message || 'فشل تحديث حالة الفاتورة'), 'error');
        return;
      }
      showNotification('تم إغلاق الاستلام', 'success');
      await loadPurchaseOrder(currentPOId);
      return;
    }

    showNotification('جارٍ تأكيد إصدار الاستلام...', 'info');

    try {
      const session = getCurrentSession();
      if (!session) {
        showNotification('يجب تسجيل الدخول أولاً', 'error');
        return;
      }
      const tenantId = await window.SlamtakStock.resolveTenantId(client, { tenantId: session.tenant_id });
      if (!tenantId) {
        showNotification('تعذر تحديد الحساب (tenant_id) — أعد تسجيل الدخول', 'error');
        return;
      }

      // قراءة الإيصال وبنوده: الحركات تُطبَّق مرة واحدة عند الإصدار فقط.
      const grRes = await client
        .from('goods_receipts')
        .select('id,status,warehouse_id,supplier_id,items:goods_receipt_items(id,medicine_id,batch_id,qty,unit_cost)')
        .eq('id', grId)
        .single();
      if (grRes.error || !grRes.data) {
        showNotification('خطأ: ' + ((grRes.error && grRes.error.message) || 'إيصال الاستلام غير موجود'), 'error');
        return;
      }
      const gr = grRes.data;
      const grItems = gr.items || [];
      if (!grItems.length) {
        showNotification('لا يمكن إصدار إيصال بلا أصناف', 'error');
        return;
      }

      const problems = [];
      if (gr.status !== 'posted') {
        const now = new Date().toISOString();
        for (const line of grItems) {
          const moved = await window.SlamtakStock.applyIn(client, {
            tenantId: tenantId,
            medicineId: line.medicine_id,
            batchId: line.batch_id,
            warehouseId: gr.warehouse_id,
            supplierId: gr.supplier_id,
            quantity: line.qty,
            unitCost: line.unit_cost,
            sourceType: 'goods_receipt',
            sourceId: grId,
            createdBy: session.id,
            now: now,
          });
          if (moved.error) problems.push('فشل تحديث رصيد الصنف: ' + (moved.error.message || 'خطأ غير معروف'));
        }
      }

      const nowIso = new Date().toISOString();
      const postedRes = await client
        .from('goods_receipts')
        .update({
          status: 'posted',
          received_at: nowIso,
          posted_at: nowIso,
          posted_by: session.id,
        })
        .eq('id', grId);

      if (postedRes.error) {
        console.error('Error:', postedRes.error);
        showNotification('خطأ: ' + (postedRes.error.message || 'فشل التأكيد'), 'error');
        return;
      }

      const markedRes = await client
        .from('purchase_orders')
        .update({ status: 'received', updated_at: nowIso })
        .eq('id', currentPOId);
      if (markedRes.error) {
        console.error('Error updating purchase order status:', markedRes.error);
        problems.push('فشل تحديث حالة أمر الشراء: ' + (markedRes.error.message || 'خطأ غير معروف'));
      }

      if (problems.length) {
        showNotification('أُصدر الإيصال مع ملاحظات: ' + problems.join(' · '), 'warning');
      } else {
        showNotification('تم تأكيد إصدار الاستلام', 'success');
      }
      await loadPurchaseOrder(currentPOId);
    } catch (e) {
      console.error('Error:', e);
      showNotification('خطأ: ' + (e.message || 'فشل العملية'), 'error');
    }
  };

  // ===== طباعة إيصال الاستلام (بديل /api/receipts/:id/print) =====
  // تفتح النافذة فورًا قبل أي await، لأن المتصفح يحجب النوافذ التي تُفتح بعد انتظار غير متزامن.
  window.printGrReceipt = async function(grId) {
    if (String(grId || '').indexOf('rpc:') === 0) {
      showNotification('طباعة إيصال المخطط الجديد ستُضاف مع شاشة سجل الحركات.', 'info');
      return;
    }
    const win = window.open('', '_blank');
    if (!win) {
      showNotification('المتصفح منع فتح نافذة الطباعة — اسمح بالنوافذ المنبثقة لهذا الموقع', 'error');
      return;
    }

    win.document.write('<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>إيصال استلام</title></head><body style="font-family:system-ui,sans-serif;padding:1rem;">جارٍ تجهيز الإيصال…</body></html>');
    win.document.close();

    function fail(message) {
      try { win.close(); } catch (e) { /* أُغلقت يدويًا */ }
      showNotification(message, 'error');
    }

    const session = getCurrentSession();
    if (!session) {
      fail('يجب تسجيل الدخول أولاً');
      return;
    }

    const client = getSupabaseClient();
    if (!client) {
      fail('خطأ في الاتصال بقاعدة البيانات');
      return;
    }

    let gr = null;
    try {
      // نفس استعلام viewGrReceipt كي لا نفترض أعمدة أو علاقات غير موجودة في القاعدة.
      const res = await client
        .from('goods_receipts')
        .select(RECEIPT_SELECT)
        .eq('id', grId)
        .single();

      if (res.error) {
        console.error('Error:', res.error);
        fail('خطأ: ' + (res.error.message || 'فشل الجلب'));
        return;
      }
      const unitNames = await fetchUnitNames(client, res.data.items);
      gr = normalizeReceipt(res.data, unitNames);
    } catch (e) {
      console.error('Error:', e);
      fail('خطأ في الاتصال');
      return;
    }

    if (!gr) {
      fail('إيصال الاستلام غير موجود');
      return;
    }

    const receiptItems = gr.items || [];
    const totalQty = receiptItems.reduce(function(sum, item) { return sum + Number(item.quantity || 0); }, 0);
    const totalAmount = receiptItems.reduce(function(sum, item) {
      const price = Number(item.unit_price || 0);
      const discount = Number(item.discount_percent) || 0;
      return sum + Number(item.quantity || 0) * price * (1 - discount / 100);
    }, 0);
    const orderNumber = (gr.purchase_order && gr.purchase_order.order_number) || '—';
    const createdStr = (gr.created_at ? new Date(gr.created_at) : new Date()).toLocaleDateString('ar-EG', { dateStyle: 'medium' });
    // draft و posted و cancelled كلها قيم ممكنة في goods_receipts.status؛ أي قيمة أخرى تُطبع كما هي.
    const statusLabel = { draft: 'مسودة', posted: 'مُصدَّر', cancelled: 'ملغى' }[gr.status] || gr.status || '—';

    const rows = receiptItems.map(function(item) {
      const product = item.product || {};
      const name = product.name_ar || product.name || '—';
      const unit = product.unit_of_measure || 'وحدة';
      const lineTotal = Number(item.quantity || 0) * Number(item.unit_price || 0) * (1 - (Number(item.discount_percent) || 0) / 100);
      return '<tr>'
        + '<td>' + esc(name) + '</td>'
        + '<td>' + esc(String(item.quantity || 0)) + ' ' + esc(unit) + '</td>'
        + '<td class="num">' + esc(formatCurrency(Number(item.unit_price || 0))) + '</td>'
        + '<td class="num">' + esc(String(item.discount_percent || 0)) + '%</td>'
        + '<td class="num strong">' + esc(formatCurrency(lineTotal)) + '</td>'
        + '</tr>';
    }).join('');

    const html = '<!DOCTYPE html>'
      + '<html lang="ar" dir="rtl"><head><meta charset="utf-8">'
      + '<title>إيصال استلام ' + esc(String(gr.id).slice(0, 8)) + '</title>'
      + '<style>'
      + '@page{size:A4;margin:12mm;}'
      + 'body{font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#111;margin:0;padding:1rem;}'
      + 'h1{font-size:1.4rem;margin:0 0 0.25rem 0;}'
      + '.muted{color:#555;font-size:0.85rem;}'
      + '.head{display:flex;justify-content:space-between;align-items:flex-start;gap:1rem;border-bottom:2px solid #333;padding-bottom:0.75rem;margin-bottom:1rem;}'
      + '.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0.5rem;margin-bottom:1rem;font-size:0.9rem;}'
      + '.meta div span{display:block;color:#555;font-size:0.78rem;}'
      + 'table{width:100%;border-collapse:collapse;font-size:0.9rem;}'
      + 'th,td{padding:0.45rem;border-bottom:1px solid #ddd;text-align:right;}'
      + 'thead th{background:#f1f5f9;border-bottom:2px solid #333;}'
      + '.num{text-align:left;font-variant-numeric:tabular-nums;}'
      + '.strong{font-weight:bold;}'
      + 'tfoot td{border-top:2px solid #333;font-weight:bold;}'
      + '.actions{margin-bottom:1rem;}'
      + '.actions button{font:inherit;padding:0.5rem 1rem;cursor:pointer;}'
      + '@media print{.no-print{display:none !important;}body{padding:0;}}'
      + '</style></head><body>'
      + '<div class="actions no-print"><button type="button" onclick="window.print()">🖨️ طباعة</button></div>'
      + '<div class="head"><div><h1>📦 إيصال استلام</h1>'
      + '<div class="muted">رقم الإيصال: ' + esc(String(gr.id)) + '</div></div>'
      + '<div class="muted">أمر الشراء: ' + esc(String(orderNumber)) + '</div></div>'
      + '<div class="meta">'
      + '<div><span>التاريخ</span>' + esc(createdStr) + '</div>'
      + '<div><span>الحالة</span>' + esc(statusLabel) + '</div>'
      + '<div><span>المخزن</span>' + esc(gr.warehouse_id ? String(gr.warehouse_id).slice(0, 8) : '—') + '</div>'
      + '<div><span>عدد الأصناف</span>' + esc(String(receiptItems.length)) + '</div>'
      + '<div><span>إجمالي الكمية</span>' + esc(String(totalQty)) + '</div>'
      + '</div>'
      + '<table><thead><tr><th>المنتج</th><th>الكمية</th><th class="num">السعر</th><th class="num">الخصم %</th><th class="num">الإجمالي</th></tr></thead>'
      + '<tbody>' + (rows || '<tr><td colspan="5">لا توجد أصناف</td></tr>') + '</tbody>'
      + '<tfoot><tr><td colspan="4">إجمالي المبلغ</td><td class="num">' + esc(formatCurrency(totalAmount)) + ' جنيه</td></tr></tfoot>'
      + '</table></body></html>';

    win.document.write(html);
    win.document.close();
    setTimeout(function() {
      try { win.focus(); win.print(); } catch (e) { console.error('print failed:', e); }
    }, 150);
  };

  // ===== عرض واحد =====

  async function renderOrderDetail(orderId) {
    currentPOId = orderId;
    await loadPurchaseOrder(orderId);
  }

  // ===== بدء الصفحة =====

  const currentPath = window.SlamtakRoute.current();
  const orderMatch = currentPath.match(/^\/purchases\/orders\/(.+)$/);
  if (orderMatch) {
    renderOrderDetail(orderMatch[1]);
  }

})();
