// اختبار كيانات المدفوعات والمرتجعات (هجرة 0009) على قاعدة حقيقية.
//
// يغطي ما تفعله الشاشتان فعلًا، بدور التطبيق `slamtak_app` وسياق طلب مضبوط:
//   1) إدراج دفعة كما تُدرجها شاشة المدفوعات، ثم قراءتها كما تقرأها
//   2) مرجع المورّد (supplier:suppliers) يعمل — ما يعتمد عليه embed الشاشة
//   3) مبلغ غير موجب مرفوض، وطريقة دفع خارج القائمة مرفوضة
//   4) مورد حساب آخر مرفوض بالمفتاح المركّب
//   5) العزل: حساب آخر لا يرى الدفعة ولا يعدّلها (0 صفوف، بلا خطأ)
//   6) نقل صف بين حسابين مرفوض (trg_tenant_immutable)
//   7) مرتجعة: الرقم يُولَّد من القاعدة، والحالة الافتراضية pending
//   8) بنود المرتجعة تُقرأ بـembed وتُحذف معها، وعزل بنودها كعزل أمها
//
// المتطلب: مخطط 20261108 كاملًا من الهجرات وحدها:
//   PGPASSWORD=… node scripts/apply-migrations.mjs   (على قاعدة اختبار فارغة)
// التشغيل: npm run test:purchasing-entities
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
const user = crypto.randomUUID();
const supplierA = crypto.randomUUID();
const supplierB = crypto.randomUUID();
const medA = crypto.randomUUID();
const payment = crypto.randomUUID();
const ret = crypto.randomUUID();
const item = crypto.randomUUID();

async function setContext(tenant) {
  await client.query(
    `select set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false)`,
    [tenant, user],
  );
}

async function asApp(fn) {
  await client.query('set role slamtak_app');
  try {
    return await fn();
  } finally {
    await client.query('reset role');
  }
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

  const row = async (table, data) => {
    const keys = Object.keys(data);
    await client.query(
      `insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
      Object.values(data),
    );
  };

  const tag = A.tenant.slice(0, 8);
  for (const t of [A, B]) {
    await row('tenants', { id: t.tenant, slug: `pay-${tag}-${t.tenant.slice(0, 4)}`, name: 'حساب', status: 'active' });
    await row('warehouses', { tenant_id: t.tenant, id: t.warehouse, code: 'MAIN', name: 'المخزن' });
    await row('suppliers', {
      tenant_id: t.tenant,
      id: t.tenant === A.tenant ? supplierA : supplierB,
      name: 'مورد',
      is_active: true,
    });
    await row('medicines', {
      tenant_id: t.tenant,
      id: medA,
      sku: 'MED-1',
      trade_name_ar: 'دواء',
      form: 'tablet',
      is_active: true,
    });
    await client.query('select app.seed_tenant_roles($1)', [t.tenant]);
  }

  await row('users', { id: user, email: `pay-${user}@example.test`, full_name: 'مستخدم', password_hash: 'x' });
  for (const t of [A, B]) {
    await client.query(
      `insert into user_roles (tenant_id, user_id, role_id)
       select $1, $2, r.id from roles r where r.tenant_id = $1 and r.code = 'owner'`,
      [t.tenant, user],
    );
  }
});

after(async () => {
  if (!ready) return;
  // التنظيف بدور المالك: الحذف يتسلسل إلى البنود
  await client.query('reset role').catch(() => {});
  await client.query('delete from payments where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from purchase_order_returns where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from suppliers where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from medicines where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from warehouses where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from user_roles where user_id = $1', [user]).catch(() => {});
  await client.query('delete from users where id = $1', [user]).catch(() => {});
  await client.query('delete from document_sequences where tenant_id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.query('delete from tenants where id = any($1)', [[A.tenant, B.tenant]]).catch(() => {});
  await client.end();
});

test('دفعة تُدرج كما تُدرجها الشاشة وتُقرأ بمرجع مورّدها', async (t) => {
  if (!ready) return t.skip(skipReason);

  await setContext(A.tenant);
  const inserted = await asApp(() =>
    client.query(
      // الحمولة نفسها التي ترسلها الشاشة: بلا tenant_id
      `insert into payments (id, supplier_id, amount, method, account_number, reference, notes,
                             reference_type, created_by)
       values ($1, $2, 1250.50, 'bank_transfer', '123-456', 'INV-9', 'دفعة أولى',
               'purchase_order', $3)
       returning id, amount::text, method, reference, tenant_id`,
      [payment, supplierA, user],
    ),
  );
  assert.equal(inserted.rowCount, 1);
  assert.equal(inserted.rows[0].method, 'bank_transfer');
  assert.equal(Number(inserted.rows[0].amount), 1250.5);
  assert.equal(inserted.rows[0].tenant_id, A.tenant, 'tenant_id يأتي من سياق الطلب');

  // نفس استعلام الشاشة: *,supplier:suppliers(id,name,code)
  const read = await asApp(() =>
    client.query(
      `select p.id, p.amount::text, p.method, s.name as supplier_name
         from payments p join suppliers s on s.tenant_id = p.tenant_id and s.id = p.supplier_id
        where p.id = $1`,
      [payment],
    ),
  );
  assert.equal(read.rowCount, 1);
  assert.equal(read.rows[0].supplier_name, 'مورد');

  // تعديل المبلغ كما في نافذة التعديل
  await asApp(() => client.query('update payments set amount = 1300 where id = $1', [payment]));
  const after = await client.query('select amount::text from payments where id = $1', [payment]);
  assert.equal(Number(after.rows[0].amount), 1300);
});

test('المبلغ غير الموجب وطريقة الدفع خارج القائمة مرفوضان', async (t) => {
  if (!ready) return t.skip(skipReason);
  await setContext(A.tenant);

  await expectError(
    asApp(() =>
      client.query(
        `insert into payments (tenant_id, supplier_id, amount, method) values (app.current_tenant_id(), $1, 0, 'cash')`,
        [supplierA],
      ),
    ),
    '23514',
  );

  await expectError(
    asApp(() =>
      client.query(
        `insert into payments (tenant_id, supplier_id, amount, method) values (app.current_tenant_id(), $1, 10, 'crypto')`,
        [supplierA],
      ),
    ),
    '23514',
  );
});

test('مورد حساب آخر مرفوض بالمفتاح المركّب', async (t) => {
  if (!ready) return t.skip(skipReason);
  await setContext(A.tenant);
  await expectError(
    asApp(() =>
      client.query(
        `insert into payments (tenant_id, supplier_id, amount) values (app.current_tenant_id(), $1, 10)`,
        [supplierB],
      ),
    ),
    '23503',
  );
});

test('حساب آخر لا يرى دفعة هذا الحساب ولا يعدّلها', async (t) => {
  if (!ready) return t.skip(skipReason);

  await setContext(B.tenant);
  const seen = await asApp(() => client.query('select id from payments where id = $1', [payment]));
  assert.equal(seen.rowCount, 0, 'العزل يجب أن يُخفي الصف لا أن يعيده');

  const updated = await asApp(() => client.query('update payments set amount = 1 where id = $1', [payment]));
  assert.equal(updated.rowCount, 0, 'لا تحديث لصف خارج الحساب');

  const stored = await client.query('select amount::text from payments where id = $1', [payment]);
  assert.equal(Number(stored.rows[0].amount), 1300);
});

test('نقل صف بين حسابين مرفوض', async (t) => {
  if (!ready) return t.skip(skipReason);
  await setContext(A.tenant);
  let rejected = false;
  try {
    await asApp(() => client.query('update payments set tenant_id = $2 where id = $1', [payment, B.tenant]));
  } catch {
    rejected = true;
  }
  assert.ok(rejected, 'التحديث عبر الحسابات يجب أن يُرفض');
  const row = await client.query('select tenant_id from payments where id = $1', [payment]);
  assert.equal(row.rows[0].tenant_id, A.tenant);
});

test('مرتجعة: الرقم من القاعدة والبنود تُقرأ وتُحذف معها', async (t) => {
  if (!ready) return t.skip(skipReason);

  await setContext(A.tenant);
  const created = await asApp(() =>
    client.query(
      // الحمولة نفسها التي ترسلها الشاشة: بلا tenant_id ولا doc_number
      `insert into purchase_order_returns (id, supplier_id, reason, total_amount, notes, status, created_by)
       values ($1, $2, 'expired', 320.75, 'مرتجعة منتهية', 'pending', $3)
       returning doc_number, status, total_amount::text`,
      [ret, supplierA, user],
    ),
  );
  const docNumber = created.rows[0].doc_number;
  assert.match(docNumber, /^purchase_return-\d{4}-\d{6}$/, `رقم غير متوقع: ${docNumber}`);
  assert.equal(created.rows[0].status, 'pending');

  await asApp(() =>
    client.query(
      `insert into returned_items (tenant_id, id, return_id, medicine_id, qty, unit_cost, return_qa_value)
       values (app.current_tenant_id(), $1, $2, $3, 10, 32.0750, 100)`,
      [item, ret, medA],
    ),
  );

  // embed الشاشة: returned_items(return_qa_value)
  const embed = await asApp(() =>
    client.query(
      `select r.id, r.doc_number, s.name as supplier_name, i.return_qa_value::text
         from purchase_order_returns r
         join suppliers s on s.tenant_id = r.tenant_id and s.id = r.supplier_id
         left join returned_items i on i.tenant_id = r.tenant_id and i.return_id = r.id
        where r.id = $1`,
      [ret],
    ),
  );
  assert.equal(embed.rowCount, 1);
  assert.equal(Number(embed.rows[0].return_qa_value), 100);

  // بند لا يخص مرتجعة هذا الحساب
  await expectError(
    asApp(() =>
      client.query(
        `insert into returned_items (tenant_id, return_id, qty) values (app.current_tenant_id(), gen_random_uuid(), 1)`,
      ),
    ),
    '23503',
  );

  // العزل على البنود أيضًا
  await setContext(B.tenant);
  const hidden = await asApp(() => client.query('select id from returned_items where id = $1', [item]));
  assert.equal(hidden.rowCount, 0);

  // الحذف يتسلسل من المرتجعة
  await client.query('delete from purchase_order_returns where tenant_id = $1 and id = $2', [A.tenant, ret]);
  const orphans = await client.query('select count(*)::int n from returned_items where id = $1', [item]);
  assert.equal(orphans.rows[0].n, 0);
});

test('مورّد جديد بحمولة شاشة الموردين يُقبل ويأخذ حسابه من السياق', async (t) => {
  if (!ready) return t.skip(skipReason);

  await setContext(A.tenant);
  const created = await asApp(() =>
    client.query(
      // الحمولة نفسها التي ترسلها شاشة الموردين: بلا tenant_id
      `insert into suppliers (id, name, code, phone, email, notes, is_active, created_at)
       values (gen_random_uuid(), 'مورد جديد', 'SUP-N1', '0100', 'new@example.test', 'ملاحظة', true, now())
       returning id, tenant_id, notes`,
    ),
  );
  assert.equal(created.rowCount, 1);
  assert.equal(created.rows[0].tenant_id, A.tenant, 'tenant_id يأتي من سياق الطلب');
  assert.equal(created.rows[0].notes, 'ملاحظة');

  // تحديث كما في نافذة التعديل: الاسم والملاحظات
  const updated = await asApp(() =>
    client.query('update suppliers set name = $2, notes = $3 where id = $1 returning name, notes', [
      created.rows[0].id,
      'مورد معدّل',
      null,
    ]),
  );
  assert.equal(updated.rows[0].name, 'مورد معدّل');
  assert.equal(updated.rows[0].notes, null);

  // العزل: الحساب الآخر لا يراه
  await setContext(B.tenant);
  const hidden = await asApp(() => client.query('select id from suppliers where id = $1', [created.rows[0].id]));
  assert.equal(hidden.rowCount, 0);
});

test('لكل حساب تسلسل أرقامه', async (t) => {
  if (!ready) return t.skip(skipReason);
  await setContext(B.tenant);
  const other = await asApp(() =>
    client.query(
      `insert into purchase_order_returns (tenant_id, id, supplier_id, reason)
       values (app.current_tenant_id(), gen_random_uuid(), $1, 'other') returning doc_number`,
      [supplierB],
    ),
  );
  const year = new Date().getFullYear();
  assert.equal(other.rows[0].doc_number, `purchase_return-${year}-000001`);
  await client.query('delete from purchase_order_returns where tenant_id = $1', [B.tenant]);
});
