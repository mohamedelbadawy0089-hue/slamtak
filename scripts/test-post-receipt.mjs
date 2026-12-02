// اختبار دالة الاستلام app.post_receipt (هجرة 0004) على قاعدة حقيقية.
//
// يغطي الحالات العشر في ورقة التنفيذ:
//   1) استلام سليم            6) استلام ثم بيع عبر post_sale
//   2) تراكم في نفس التشغيلة  7) مخزن حساب آخر
//   3) إعادة إرسال بنفس المفتاح  8) وحدة بمعامل 12
//   4) نفس المفتاح بحمولة مختلفة  9) منع تعديل الرصيد/الحركة بدور التطبيق
//   5) بند خاطئ ⇒ تراجع كامل      10) تكرار التمرين على حساب ثانٍ بنفس الأرقام
//
// كل حساب يُنشأ بمعرّفات عشوائية، فلا يتعارض التشغيل مع بيانات قائمة.
// المتطلب: مخطط 20261108 والهجرة 0004 مطبَّقة على قاعدة الهدف.
// التشغيل: npm run test:receipts
// محليًا: PGHOST=127.0.0.1 PGPORT=… PGDATABASE=… PGSSLMODE=disable
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

import { dbTarget } from './db-target.mjs';

const REQUIRED = process.env.ISOLATION_DB_REQUIRED === '1';
const { options, label } = dbTarget();

const client = new pg.Client(options);
let ready = false;
let skipReason = null;

const A = { tenant: crypto.randomUUID(), warehouse: crypto.randomUUID() };
const B = { tenant: crypto.randomUUID(), warehouse: crypto.randomUUID() };
const C = { tenant: crypto.randomUUID(), warehouse: crypto.randomUUID() };
let user;
let med1; let med2;
let unitBox; let unitStrip;
let supplier;
let customer;
let priceList;

const lines = (rows) => JSON.stringify(rows);

async function setContext(tenant) {
  await client.query(
    `select set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false)`,
    [tenant, user],
  );
}

async function callReceipt({ tenant, keys, supplier, warehouse, lines: ls, purchaseOrder = null, notes = null }) {
  await setContext(tenant);
  return client.query(
    'select app.post_receipt($1, $2, $3::jsonb, $4, $5, $6) as r',
    [supplier, warehouse, lines(ls), keys, purchaseOrder, notes],
  );
}

async function snapshot(tenant) {
  const one = async (sql) => Number((await client.query(sql, [tenant])).rows[0].n);
  const receipts = await one('select count(*)::int n from goods_receipts where tenant_id = $1');
  const items = await one('select count(*)::int n from goods_receipt_items where tenant_id = $1');
  const receiptsPosted = await one(`select count(*)::int n from goods_receipts where tenant_id = $1 and status = 'posted'`);
  const movements = await one('select count(*)::int n from stock_movements where tenant_id = $1');
  const receiptsMovements = await one(
    `select count(*)::int n from stock_movements where tenant_id = $1 and movement_type = 'receipt'`,
  );
  const saleMovements = await one(
    `select count(*)::int n from stock_movements where tenant_id = $1 and movement_type = 'sale'`,
  );
  const batches = await one('select count(*)::int n from batches where tenant_id = $1');
  const stock = (await client.query(
    'select coalesce(sum(qty_on_hand), 0)::text qty, coalesce(sum(qty_on_hand * unit_cost), 0)::text value from stock_batches where tenant_id = $1',
    [tenant],
  )).rows[0];
  const ledger = await one('select count(*)::int n from app.verify_ledger_consistency() where tenant_id = $1');
  return {
    receipts, receiptsPosted, items, movements, receiptsMovements, saleMovements, batches,
    qty: Number(stock.qty), value: Number(stock.value), ledger,
  };
}

async function expectError(promise, code) {
  try {
    await promise;
  } catch (err) {
    assert.equal(err.code, code, `رمز الخطأ المتوقع ${code} لكن كان ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`كان متوقعًا خطأ ${code} ولم يحدث`);
}

before(async () => {
  try {
    await client.connect();
    await client.query('select 1');
    ready = true;
  } catch (err) {
    if (REQUIRED) throw err;
    skipReason = `لا قاعدة بيانات متاحة (${label}): ${err.message}`;
    return;
  }

  // ------------------------------- تهيئة حسابين ومخزنين وأصناف ووحدات
  const t = async (row) => {
    for (const [table, data] of Object.entries(row)) {
      const keys = Object.keys(data);
      const vals = Object.values(data);
      await client.query(
        `insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
        vals,
      );
    }
  };

  unitBox = crypto.randomUUID();
  unitStrip = crypto.randomUUID();
  user = crypto.randomUUID();
  med1 = crypto.randomUUID();
  med2 = crypto.randomUUID();
  supplier = crypto.randomUUID();
  customer = crypto.randomUUID();

  const tenantRow = (id, slug, warehouseId) => ({
    tenants: { id, slug, name: slug, status: 'active' },
    warehouses: { tenant_id: id, id: warehouseId, code: 'MAIN', name: 'المخزن الرئيسي' },
    units: { tenant_id: id, id: unitBox, code: 'box', name: 'علبة' },
  });

  const tag = A.tenant.slice(0, 8);
  await t(tenantRow(A.tenant, `receipt-a-${tag}`, A.warehouse));
  await t(tenantRow(B.tenant, `receipt-b-${tag}`, B.warehouse));
  await t(tenantRow(C.tenant, `receipt-c-${tag}`, C.warehouse));

  for (const tenant of [A.tenant, B.tenant, C.tenant]) {
    await client.query(
      `insert into storage_locations (tenant_id, id, warehouse_id, code, name, is_default)
       select $1, gen_random_uuid(), w.id, 'MAIN', 'الافتراضي', true
         from warehouses w where w.tenant_id = $1`,
      [tenant],
    );
    await client.query(`insert into units (tenant_id, id, code, name) values ($1,$2,'strip','شريط')`, [tenant, unitStrip]);
    await client.query(
      `insert into medicines (tenant_id, id, sku, trade_name_ar, form, is_active)
       values ($1,$2,'MED-1','دواء أول','tablet',true), ($1,$3,'MED-2','دواء ثانٍ','tablet',true)`,
      [tenant, med1, med2],
    );
    await client.query(
      `insert into medicine_units (tenant_id, id, medicine_id, unit_id, factor, is_base)
       values ($1, gen_random_uuid(), $2, $3, 1, true),
              ($1, gen_random_uuid(), $4, $3, 1, true),
              ($1, gen_random_uuid(), $4, $5, 12, false)`,
      [tenant, med1, unitBox, med2, unitStrip],
    );
    await client.query(
      `insert into suppliers (tenant_id, id, name, is_active) values ($1,$2,'مورد',true)`,
      [tenant, supplier],
    );
    await client.query(
      `insert into customers (tenant_id, id, name, kind, credit_limit) values ($1,$2,'عميل','pharmacy',100000)`,
      [tenant, customer],
    );
    await client.query('select app.seed_tenant_roles($1)', [tenant]);
  }

  await client.query(
    `insert into users (id, email, full_name, password_hash)
     values ($1, $2, 'مستخدم الاختبار', 'x')`,
    [user, `receipt-${user}@example.test`],
  );
  for (const tenant of [A.tenant, B.tenant, C.tenant]) {
    await client.query(
      `insert into user_roles (tenant_id, user_id, role_id)
       select $1, $2, r.id from roles r where r.tenant_id = $1 and r.code = 'owner'`,
      [tenant, user],
    );
  }

  priceList = crypto.randomUUID();
  await client.query(
    `insert into price_lists (tenant_id, id, code, name, is_default) values ($1,$2,'retail','بيع',true)`,
    [A.tenant, priceList],
  );
  await client.query(
    `insert into price_list_items (tenant_id, id, price_list_id, medicine_id, unit_id, price)
     values ($1, gen_random_uuid(), $2, $3, $4, 20)`,
    [A.tenant, priceList, med1, unitBox],
  );
});

after(async () => {
  if (ready) await client.end().catch(() => {});
});

test('1) استلام سليم: إيصال مرحّل وحركة واحدة ورصيد مطابق', async (t) => {
  if (!ready) return t.skip(skipReason);
  const res = await callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-1', supplier, warehouse: A.warehouse,
    lines: [{ medicine_id: med1, unit_id: unitBox, qty: 10, unit_cost: 5, batch_no: 'B-100', expiry_date: '2027-06-30' }],
  });
  const r = res.rows[0].r;
  assert.equal(r.status, 'posted');
  assert.equal(r.replayed, false);
  assert.equal(r.lines.length, 1);
  assert.equal(Number(r.lines[0].qty_on_hand_after), 10);
  const s = await snapshot(A.tenant);
  assert.deepEqual(s, {
    receipts: 1, receiptsPosted: 1, items: 1, movements: 1, receiptsMovements: 1,
    saleMovements: 0, batches: 1, qty: 10, value: 50, ledger: 0,
  });
});

test('2) نفس التشغيلة: لا صف batches جديد والرصيد يتراكم', async (t) => {
  if (!ready) return t.skip(skipReason);
  const res = await callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-2', supplier, warehouse: A.warehouse,
    lines: [{ medicine_id: med1, unit_id: unitBox, qty: 5, unit_cost: 6, batch_no: 'B-100', expiry_date: '2027-06-30' }],
  });
  assert.equal(res.rows[0].r.status, 'posted');
  const s = await snapshot(A.tenant);
  assert.equal(s.batches, 1, 'التشغيلة نفسها يجب ألا تتكرر');
  assert.equal(s.qty, 15);
  assert.equal(s.movements, 2);

  // سياسة ADR-027: متوسط مرجّح لا آخر تكلفة. (10×5 + 5×6) ÷ 15 = 5.3333
  const cost = await client.query(
    'select unit_cost::text c from stock_batches where tenant_id = $1 and qty_on_hand > 0',
    [A.tenant],
  );
  assert.equal(Number(cost.rows[0].c), 5.3333);
  // التقريب لأربع منازل: 15 × 5.3333 = 79.9995، أي فرق 0.0005 عن المدفوع.
  assert.ok(Math.abs(s.value - 80) < 0.01, `قيمة الرصيد ${s.value} بعيدة عن 80`);
});

test('3) إعادة الإرسال بنفس المفتاح: لا إيصال ثانٍ ولا رصيد مضاعف', async (t) => {
  if (!ready) return t.skip(skipReason);
  const before = await snapshot(A.tenant);
  const res = await callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-1', supplier, warehouse: A.warehouse,
    lines: [{ medicine_id: med1, unit_id: unitBox, qty: 10, unit_cost: 5, batch_no: 'B-100', expiry_date: '2027-06-30' }],
  });
  const r = res.rows[0].r;
  assert.equal(r.replayed, true);
  assert.equal(r.doc_number, 'receipt-' + new Date().getFullYear() + '-000001');
  const afterSnap = await snapshot(A.tenant);
  assert.deepEqual(afterSnap, before);
});

test('4) نفس المفتاح بحمولة مختلفة: 23505 بلا كتابة', async (t) => {
  if (!ready) return t.skip(skipReason);
  const before = await snapshot(A.tenant);
  await expectError(callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-1', supplier, warehouse: A.warehouse,
    lines: [{ medicine_id: med1, unit_id: unitBox, qty: 99, unit_cost: 5, batch_no: 'B-100', expiry_date: '2027-06-30' }],
  }), '23505');
  assert.deepEqual(await snapshot(A.tenant), before);
});

test('5) بند خاطئ وسط بنود صحيحة: تراجع كامل', async (t) => {
  if (!ready) return t.skip(skipReason);
  const before = await snapshot(A.tenant);
  await expectError(callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-bad', supplier, warehouse: A.warehouse,
    lines: [
      { medicine_id: med1, unit_id: unitBox, qty: 3, unit_cost: 5, batch_no: 'B-BAD', expiry_date: '2027-06-30' },
      { medicine_id: med1, unit_id: unitBox, qty: 0, unit_cost: 5, batch_no: 'B-BAD', expiry_date: '2027-06-30' },
    ],
  }), '22023');
  assert.deepEqual(await snapshot(A.tenant), before);
  const orphan = await client.query(
    `select count(*)::int n from batches where tenant_id = $1 and batch_no = 'B-BAD'`,
    [A.tenant],
  );
  assert.equal(orphan.rows[0].n, 0, 'لا تشغيلة بلا إيصال');
});

test('6) استلام ثم بيع عبر post_sale: الخصم من التشغيلة نفسها', async (t) => {
  if (!ready) return t.skip(skipReason);
  await setContext(A.tenant);
  const res = await client.query(
    'select app.post_sale($1, $2, $3::jsonb, $4) as r',
    [customer, A.warehouse, JSON.stringify([{ medicine_id: med1, unit_id: unitBox, qty: 4, unit_price: 20 }]), 'sale-a-1'],
  );
  assert.ok(res.rows[0].r);
  const s = await snapshot(A.tenant);
  assert.equal(s.qty, 11);
  assert.equal(s.saleMovements, 1);
  assert.equal(s.ledger, 0);
});

test('7) مخزن حساب آخر: RECEIPT_SCOPE_INVALID', async (t) => {
  if (!ready) return t.skip(skipReason);
  const before = await snapshot(A.tenant);
  const err = await expectError(callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-7', supplier, warehouse: B.warehouse,
    lines: [{ medicine_id: med1, unit_id: unitBox, qty: 1, unit_cost: 1, batch_no: 'X', expiry_date: '2027-01-01' }],
  }), '42501');
  assert.match(err.message, /RECEIPT_SCOPE_INVALID/);
  assert.deepEqual(await snapshot(A.tenant), before);
});

test('8) وحدة بمعامل 12: الكمية والتكلفة الأساسية', async (t) => {
  if (!ready) return t.skip(skipReason);
  const res = await callReceipt({
    tenant: A.tenant, keys: 'rcpt-a-8', supplier, warehouse: A.warehouse,
    lines: [{ medicine_id: med2, unit_id: unitStrip, qty: 10, unit_cost: 12.5, batch_no: 'S-1', expiry_date: '2028-01-31' }],
  });
  const r = res.rows[0].r;
  assert.equal(Number(r.lines[0].qty_base), 120);
  assert.equal(Number(r.lines[0].unit_cost_base), 1.0417);
  assert.equal(Number(r.totals.value), 125.004);
});

test('9) دور التطبيق لا يعدّل الرصيد ولا يحذف الحركة', async (t) => {
  if (!ready) return t.skip(skipReason);
  await client.query('set role slamtak_app');
  try {
    const upd = await expectError(
      client.query('update stock_batches set qty_on_hand = 0 where tenant_id = $1', [A.tenant]),
      '42501',
    );
    assert.match(upd.message, /permission denied/i);
    const del = await expectError(
      client.query('delete from stock_movements where tenant_id = $1', [A.tenant]),
      '42501',
    );
    assert.match(del.message, /permission denied/i);
  } finally {
    await client.query('reset role');
  }
});

test('10) تكرار التمرين على حساب ثانٍ: نفس الأرقام', async (t) => {
  if (!ready) return t.skip(skipReason);
  const flow = async (tenant, warehouse) => {
    await callReceipt({
      tenant, keys: 'flow-1', supplier, warehouse,
      lines: [{ medicine_id: med1, unit_id: unitBox, qty: 10, unit_cost: 5, batch_no: 'B-100', expiry_date: '2027-06-30' }],
    });
    await callReceipt({
      tenant, keys: 'flow-2', supplier, warehouse,
      lines: [{ medicine_id: med1, unit_id: unitBox, qty: 5, unit_cost: 6, batch_no: 'B-100', expiry_date: '2027-06-30' }],
    });
    await callReceipt({
      tenant, keys: 'flow-1', supplier, warehouse,
      lines: [{ medicine_id: med1, unit_id: unitBox, qty: 10, unit_cost: 5, batch_no: 'B-100', expiry_date: '2027-06-30' }],
    });
    return snapshot(tenant);
  };

  const first = await flow(C.tenant, C.warehouse);
  const second = await flow(B.tenant, B.warehouse);
  assert.deepEqual(second, first);
  // ونفس أرقام الحساب الأول بعد استلامين وبيع
  assert.equal(first.receipts, 2);
  assert.equal(first.movements, 2);
  assert.equal(first.qty, 15);
  // متوسط مرجّح: 15 × 5.3333 ≈ 80، لا 15 × 6 = 90 (سياسة آخر تكلفة السابقة).
  assert.ok(Math.abs(first.value - 80) < 0.01, `قيمة الرصيد ${first.value} بعيدة عن 80`);
  assert.equal(first.ledger, 0);
});

test('11) أمر شراء: البند مربوط والكميات المستلمة تُجمع من القاعدة لا من الجلسة', async (t) => {
  if (!ready) return t.skip(skipReason);

  const D = {
    tenant: crypto.randomUUID(),
    warehouse: crypto.randomUUID(),
    supplier: crypto.randomUUID(),
    unit: crypto.randomUUID(),
  };
  const po = crypto.randomUUID();
  const itemA = crypto.randomUUID();
  const itemB = crypto.randomUUID();
  const med = crypto.randomUUID();

  // حساب جديد: لا إيصالات سابقة، فالأرقام دقيقة بلا تهيئة عدّادات.
  await client.query(
    `insert into tenants (id, slug, name, status) values ($1, $2, $3, 'active')`,
    [D.tenant, `po-${D.tenant.slice(0, 8)}`, 'حساب أمر الشراء'],
  );
  await client.query(
    `insert into warehouses (tenant_id, id, code, name) values ($1,$2,'MAIN','المخزن الرئيسي')`,
    [D.tenant, D.warehouse],
  );
  await client.query(
    `insert into storage_locations (tenant_id, id, warehouse_id, code, name, is_default)
     values ($1, gen_random_uuid(), $2, 'MAIN', 'الافتراضي', true)`,
    [D.tenant, D.warehouse],
  );
  await client.query(
    `insert into units (tenant_id, id, code, name) values ($1,$2,'box','علبة')`,
    [D.tenant, D.unit],
  );
  await client.query(
    `insert into medicines (tenant_id, id, sku, trade_name_ar, form, is_active)
     values ($1,$2,'PO-MED','دواء أمر الشراء','tablet',true)`,
    [D.tenant, med],
  );
  await client.query(
    `insert into medicine_units (tenant_id, id, medicine_id, unit_id, factor, is_base)
     values ($1, gen_random_uuid(), $2, $3, 1, true)`,
    [D.tenant, med, D.unit],
  );
  await client.query(
    `insert into suppliers (tenant_id, id, name, code, is_active) values ($1,$2,'مورد أمر الشراء','PO-SUP',true)`,
    [D.tenant, D.supplier],
  );
  await client.query('select app.seed_tenant_roles($1)', [D.tenant]);
  await client.query(
    `insert into user_roles (tenant_id, user_id, role_id)
     select $1, $2, r.id from roles r where r.tenant_id = $1 and r.code = 'owner'`,
    [D.tenant, user],
  );
  await client.query(
    `insert into purchase_orders (tenant_id, id, order_number, supplier_id, warehouse_id, status)
     values ($1,$2,'PO-TEST-1',$3,$4,'pending')`,
    [D.tenant, po, D.supplier, D.warehouse],
  );
  await client.query(
    `insert into purchase_order_items
       (tenant_id, id, purchase_order_id, medicine_id, unit_id, quantity, unit_price, batch_number, expiry_date)
     values ($1,$2,$3,$4,$5,10,5,'B-PO','2028-01-31'),
            ($1,$6,$3,$4,$5,20,5,'B-PO','2028-01-31')`,
    [D.tenant, itemA, po, med, D.unit, itemB],
  );

  const line = (poItem, qty) => ({
    medicine_id: med, unit_id: D.unit, qty, unit_cost: 5,
    batch_no: 'B-PO', expiry_date: '2028-01-31', purchase_order_item_id: poItem,
  });
  const poStatus = async () => (await client.query(
    'select status from purchase_orders where tenant_id = $1 and id = $2',
    [D.tenant, po],
  )).rows[0].status;
  const receiptCount = async () => (await client.query(
    'select count(*)::int n from goods_receipts where tenant_id = $1',
    [D.tenant],
  )).rows[0].n;

  // استلام جزئي: الإيصال يُربط بالأمر وبالبند
  const first = await callReceipt({
    tenant: D.tenant, keys: 'po-d-1', supplier: D.supplier, warehouse: D.warehouse,
    purchaseOrder: po, lines: [line(itemA, 6)],
  });
  assert.equal(first.rows[0].r.purchase_order_id, po);
  assert.equal(first.rows[0].r.status, 'posted');

  const linked = await client.query(
    `select gr.purchase_order_id, gi.purchase_order_item_id
       from goods_receipts gr
       join goods_receipt_items gi on gi.tenant_id = gr.tenant_id and gi.receipt_id = gr.id
      where gr.tenant_id = $1`,
    [D.tenant],
  );
  assert.equal(linked.rows.length, 1);
  assert.equal(linked.rows[0].purchase_order_id, po);
  assert.equal(linked.rows[0].purchase_order_item_id, itemA);
  assert.equal(await poStatus(), 'partially_received');

  // هذا هو استعلام شاشة الاستلام نفسه بعد إعادة تحميل الصفحة
  const progress = async () => (await client.query(
    `select gi.purchase_order_item_id poi, sum(gi.qty)::text qty
       from goods_receipts gr
       join goods_receipt_items gi on gi.tenant_id = gr.tenant_id and gi.receipt_id = gr.id
      where gr.tenant_id = $1 and gr.purchase_order_id = $2 and gr.status = 'posted'
      group by 1
      order by 1`,
    [D.tenant, po],
  )).rows;
  assert.deepEqual(await progress(), [{ poi: itemA, qty: '6.000' }]);

  // تجاوز المطلوب: 6 + 5 > 10 — يُرفض قبل أي كتابة
  const before = await receiptCount();
  const over = await expectError(callReceipt({
    tenant: D.tenant, keys: 'po-d-2', supplier: D.supplier, warehouse: D.warehouse,
    purchaseOrder: po, lines: [line(itemA, 5)],
  }), '23514');
  assert.match(over.message, /RECEIPT_QTY_EXCEEDS_ORDER/);
  assert.equal(await receiptCount(), before, 'لا إيصال محجوز عند الرفض');
  assert.deepEqual(await progress(), [{ poi: itemA, qty: '6.000' }]);

  // استكمال البند الأول (4) ثم الثاني (20): يكتمل الأمر
  await callReceipt({
    tenant: D.tenant, keys: 'po-d-3', supplier: D.supplier, warehouse: D.warehouse,
    purchaseOrder: po, lines: [line(itemA, 4)],
  });
  assert.equal(await poStatus(), 'partially_received');
  await callReceipt({
    tenant: D.tenant, keys: 'po-d-4', supplier: D.supplier, warehouse: D.warehouse,
    purchaseOrder: po, lines: [line(itemB, 20)],
  });
  assert.equal(await poStatus(), 'received');
  const totals = (await progress()).sort((a, b) => (a.poi < b.poi ? -1 : 1));
  const expected = [
    { poi: itemA, qty: '10.000' },
    { poi: itemB, qty: '20.000' },
  ].sort((a, b) => (a.poi < b.poi ? -1 : 1));
  assert.deepEqual(totals, expected);

  // أمر شراء ممرَّر وبند بلا ربط: مرفوض، وإلا اختل التقدّم
  await expectError(callReceipt({
    tenant: D.tenant, keys: 'po-d-5', supplier: D.supplier, warehouse: D.warehouse,
    purchaseOrder: po,
    lines: [{ medicine_id: med, unit_id: D.unit, qty: 1, unit_cost: 5, batch_no: 'B-PO', expiry_date: '2028-01-31' }],
  }), '22023');

  // الشاشة تقرأ بدور التطبيق: RLS تسمح داخل الحساب وتمنع غيره
  await setContext(D.tenant);
  await client.query('set role slamtak_app');
  try {
    const read = await client.query(
      `select count(*)::int n from goods_receipts where purchase_order_id = $1 and status = 'posted'`,
      [po],
    );
    assert.equal(read.rows[0].n, 3);
    await setContext(A.tenant);
    const foreign = await client.query(
      'select count(*)::int n from purchase_orders where id = $1',
      [po],
    );
    assert.equal(foreign.rows[0].n, 0, 'حساب آخر لا يرى أمر الشراء');
  } finally {
    await client.query('reset role');
  }
});
