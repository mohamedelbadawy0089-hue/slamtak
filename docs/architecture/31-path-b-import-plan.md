# 31 — خطة استيراد المسار B (قاعدة جديدة + استيراد)

> **حالة الوثيقة:** خطة تنفيذ مكتوبة **لم تُنفَّذ**. لا هجرة جديدة ولا سكربت استيراد ولا تعديل على الإنتاج بسبب هذه الوثيقة.
> **المدخل:** أرقام [`live-schema-migration-readiness.sql`](../../supabase/diagnostics/live-schema-migration-readiness.sql) على المخطط الحيّ، وأعمدة الجداول الحيّة كما في `artifacts/db-tables-audit.json`.
> **المخرج:** مخطط `20261108` ([`21`](21-reference-schema.md)) في مشروع Supabase جديد، مع بيانات الكتالوج والمخزون والأسعار مستوردة ومطابَقة رقميًا قبل تبديل الواجهة.
> **البديل المرفوض:** A2 (إعادة تسمية جداول المخطط الحيّ) لأن شكل الفاتورة والمخزون والأسعار مختلف بنيويًا؛ وA1 (هجين) لا يُلجأ إليه إلا إن وجب إبقاء وحدات أخرى من المخطط الحيّ تعمل في المشروع نفسه.
> **قاعدة حاكمة:** لا تُخترع بيانات. أي قيمة غائبة (تاريخ انتهاء، سعر، معامل وحدة) تُسجَّل في `migration.exceptions` وتُعرض على المالك، ولا تُملأ بتقدير.

## المحتويات

1. ما يُستورد وما لا يُستورد
2. ترتيب الخطوات وبوابات الخروج
3. خريطة الجداول (الحيّ ← المرجعي)
4. خريطة الأصناف (`products` ← `medicines`)
5. خريطة الوحدات (`unit_of_measure` ← `units` + `medicine_units`)
6. قاعدة اختيار صف السعر
7. خريطة المخزون (`inventory` ← `batches` + `stock_batches` + `stock_movements`)
8. المطابقات الرقمية بعد الاستيراد
9. القطع والتراجع
10. القرارات المطلوبة من المالك قبل التنفيذ

---

## 1. ما يُستورد وما لا يُستورد

### 1.1 داخل النطاق (المرحلة الأولى)

| النطاق | من الحيّ | إلى المرجعي | لماذا |
|---|---|---|---|
| الحسابات والمخازن | `tenants`, `warehouses` | `tenants`, `warehouses`, `tenant_settings` | أساس العزل؛ مخزن واحد لكل حساب (ADR-025) |
| الكتالوج | `products` | `units`, `medicines`, `medicine_units`, `medicine_categories` | البيع يحتاج صنفًا ووحدة بيع |
| التشغيلات والأرصدة | `inventory` | `batches`, `stock_batches`, `stock_movements` (opening) | FEFO لا يعمل بلا تشغيلات وتواريخ انتهاء |
| الأسعار | `price_lists`, `price_list_items` | `price_lists`, `price_list_items` | السعر المرجعي الذي يفرضه `app.post_sale` |
| الأطراف | `customers`, `suppliers` | `customers`, `suppliers` | الفاتورة تحتاج عميلًا، والاستلام يحتاج مورّدًا |

### 1.2 خارج النطاق (تبقى في المشروع الحيّ للقراءة فقط)

- **المستخدمون وكلمات المرور:** لا تُستورد التجزئات. المخطط المرجعي يستخدم Argon2id، والحيّ تجزئات مختلفة. يُنشأ حساب المالك ويدعو موظفيه، وتُمنح الأدوار من بذور `0002`.
- **الفواتير والمشتريات التاريخية:** أشكالها مختلفة (`invoice_number/total_amount` مقابل `doc_number/total`، وأسطر بلا `tenant_id`). تبقى أرشيفًا للقراءة في المشروع القديم 30 يومًا على الأقل، ولا تُستورد في المرحلة الأولى. أي حاجة لتقارير تاريخية داخل النظام الجديد = مشروع منفصل بقواعد تحويل مكتوبة.
- **الحركات والتحويلات والجرد والاعتمادات والرواتب والمحاسبة:** لا مقابل لها في المخطط المرجعي الحالي، أو تحتاج قرارًا في `08`/`19`.
- **الحقول بلا موضع في المخطط المرجعي:** `products.min_stock_level/max_stock_level/reorder_point/reorder_quantity/shelf_life_months/storage_conditions/prescription_required/manufacturer` (نصّي)، و`inventory.location` النصّي، و`price_list_items.min_margin_percent/cost_price/max_quantity`. تُصدَّر إلى `migration.dropped_fields` مع قيمة كل حقل وعدد الصفوف، ولا تُهمل بصمت.

### 1.3 قاعدة العدد المغلق

لكل جدول حيّ مستورد:

```
الصفوف المستوردة + صفوف الاستثناءات = الصفوف المؤهَّلة في اللقطة
```

فلا يوجد "فرق صامت": إما صف في `public`، أو صف في `migration.exceptions` بسببه. المطابقات في §8 تقارن بهذه القاعدة.

---

## 2. ترتيب الخطوات وبوابات الخروج

الخطوات تُنفَّذ بالترتيب؛ لا تبدأ خطوة قبل تحقق بوابة الخروج التي قبلها.

| # | الخطوة | المُخرَج | بوابة الخروج |
|---|---|---|---|
| 0 | **فحص ما قبل الاستيراد** (قراءة فقط) | ملفان: `readiness` (12 استعلامًا) + `preflight-extra` (§10.2) | أرقام اللوحة 7 محفوظة، والاستثناءات المتوقعة معدودة |
| 1 | **خط الأساس والتجميد** | `migration.run` بسطر بداية، ولقطة أعداد §7 | الكتابة على المشروع الحيّ متوقفة (وضع الصيانة) |
| 2 | **المشروع الجديد** | مشروع Supabase جديد + `0001` ثم `0002` ثم `0003` | `test:isolation` 34/34، `test:prices` 6/6، `check:security` بلا فشل |
| 3 | **التصدير إلى staging** | مخطط `migration` يحوي جداول الحيّ المختارة | عدد صفوف staging = عدد صفوف اللقطة لكل جدول (COUNT فقط) |
| 4 | **الحسابات والمخازن** | `tenants`, `warehouses`, `storage_locations`, `tenant_settings`, أدوار النظام، `migration.warehouse_map` | مخزن واحد لكل حساب، وموقع افتراضي واحد، و10 أدوار نظام، والعدد = حسابات اللوحة |
| 5 | **الوحدات والأصناف** | `units`, `medicine_categories`, `medicines`, `medicine_units`, `migration.*_map` | `count(distinct sku مطبَّع) = imported medicines`، وكل صنف له وحدة بيع واحدة |
| 6 | **التشغيلات والأرصدة** | `batches`, `stock_batches`, ثم حركة `opening` لكل رصيد | الكمية المستوردة + كمية الاستثناءات = كمية الحيّ |
| 7 | **الأسعار** | `price_lists` (واحدة افتراضية) + `price_list_items` | كل صنف نشط مستورد له صف سعر واحد على الأقل أو استثناء مسمّى |
| 8 | **الأطراف والحسابات** | `customers`, `suppliers` + حساب المالك وعضوياته | عدد الأطراف = الحيّ بعد الاستثناءات، وصفر `balance` غير مبرَّر |
| 9 | **المطابقة والقطع** | تقرير §8 + تبديل `public/supabase-config.js` ومتغيرات الخادم | كل فحوص §8 خضراء، ودخول/بيع تجريبي واحد ناجح |

**التنفيذ المعامَلاتي:** كل خطوة استيراد (4–8) تعمل في معاملة واحدة لكل حساب (`BEGIN … COMMIT`) وبـ`run_id` واحد. إعادة أي خطوة آمنة لأن كل إدراج `ON CONFLICT` على مفتاح طبيعي (slug، sku، مفتاح التشغيلة، مفتاح سعر الصنف/الوحدة). الاستثناءات تُعاد كتابتها لنفس `run_id` لا تُضاعف.

**لماذا لا يُعاد `0003` بعد الاستيراد:** الهجرة `0003` تُشغَّل مع الخطوة 2 على قاعدة فارغة (لا أثر)، وتُنشئ الفهرس الفريد للقائمة الافتراضية. إعادة تشغيلها بعد الاستيراد ستسعّر الأصناف الناقصة **بالتكلفة**، وهو قرار تجاري لا تقني؛ لا يُفعل إلا بموافقة صريحة في §10.

---

## 3. خريطة الجداول (الحيّ ← المرجعي)

| الحيّ | المرجعي | التحويل الحاكم |
|---|---|---|
| `tenants.id/name/name_ar/code` | `tenants.id/slug/name/status` | `id` يُعاد استخدامه؛ `slug` من `code` المطابق `^[a-z0-9][a-z0-9-]{2,30}$` وإلا `t-` + أول 8 من UUID؛ `status='active'` |
| `tenants` (إعدادات) | `tenant_settings` | `currency='EGP'`، `timezone='Africa/Cairo'`، `settings` تحمل `legacy_tenant_id` |
| `warehouses` (كلها للحساب) | `warehouses` (صف واحد) | قاعدة الدمج في §7.1؛ `code='MAIN'` |
| `products` | `medicines`, `medicine_units` | §5 و§6 |
| `inventory` | `batches`, `stock_batches`, `stock_movements` | §7 |
| `price_lists` | `price_lists` | قائمة `retail` واحدة افتراضية لكل حساب (§6.1) |
| `price_list_items` | `price_list_items` | صف واحد لكل (صنف، وحدة) بقاعدة §6.2 |
| `customers` | `customers` | `name`، `phone`، `credit_limit`؛ `kind` من `type/customer_type` وإلا `pharmacy`؛ `balance` = `current_balance` (بقرار §10) |
| `suppliers` | `suppliers` | `name`، `phone`، `tax_id`، `balance=current_balance` (بقرار §10) |
| `users` | `users` | لا استيراد تجزئات؛ إنشاء حساب المالك فقط |
| `sales_invoices*`, `purchase_*` | — | أرشيف للقراءة، خارج النطاق |

---

## 4. خريطة الأصناف (`products` ← `medicines`)

### 4.1 الحقول

| الحيّ | المرجعي | القاعدة |
|---|---|---|
| `tenant_id` | `tenant_id` | من الخريطة، لا من الصف |
| `sku` | `medicines.sku` | `btrim` ثم مطابقة حالة موحّدة `upper` للتجميع؛ القيمة الأصلية تُحفظ كما هي |
| `name_ar` | `trade_name_ar` | `btrim`؛ إن فرغت فـ`name`؛ إن فرغ الاثنان فـ`sku` (العمود `NOT NULL`) |
| `name` | `trade_name_en` | `btrim`، ويبقى فارغًا إن غاب |
| `scientific_name` | `scientific_name` | كما هو |
| `dosage_form` | `form` | كما هو |
| `strength` | `strength` | كما هو |
| `category_id` | `medicine_categories.id` | تصنيف واحد لكل قيمة حيّة داخل الحساب؛ `parent_id=NULL`؛ الاسم المطابَع |
| `manufacturer` | `medicines.manufacturer` | نصّي كما هو |
| `is_active` | `medicines.is_active` | `coalesce(is_active,true)`؛ الصفوف `deleted_at IS NOT NULL` مستثناة |
| `barcode` | `medicine_units.barcode` | على وحدة البيع الوحيدة للصنف (لا عمود باركود في `medicines`) |
| `min_stock_level` … `prescription_required` | — | `migration.dropped_fields` |

### 4.2 التكرار داخل الحساب

المخطط الحيّ يسمح بتكرار `sku` لأن الصنف مرتبط بمخزن؛ المخطط المرجعي يفرض `UNIQUE (tenant_id, sku)`.

1. مفتاح التجميع: `tenant_id` + `upper(btrim(sku))`.
2. الصف الممثِّل (canonical): الأعلى قيمة مخزون (`sum(quantity × coalesce(unit_cost,cost_price))` من `inventory`)، ثم الأقدم `created_at`، ثم الأصغر `id`.
3. الحقول الناقصة في الصف الممثِّل تُكمَّل من بقية صفوف المجموعة بنفس ترتيب الأولوية (أول قيمة غير فارغة).
4. كل صف غير ممثِّل يُسجَّل في `migration.product_duplicates` (sku، المعرّفان، سبب الاختيار). الصنف الواحد الناتج يجمع أرصدة كل صفوفه في §7.
5. `sku` فارغ أو `NULL`: كل صف مجموعة مستقلة بمفتاح `blank:<id>` (فلا تُدمج أصناف بلا رمز)، ويُولَّد `LEG-` + **UUID كامل بلا شرطات** (32 حرفًا)، ويُسجَّل في `migration.generated_skus` للمراجعة. البادئة القصيرة (8 أحرف) تكررت في تمرين التنفيذ فدمجت صنفين مختلفين في صنف واحد؛ لا تُستخدم.

**بوابة:** `count(distinct upper(btrim(sku)))` لكل حساب = عدد صفوف `medicines` المستوردة لذلك الحساب.

---

## 5. خريطة الوحدات (`unit_of_measure` ← `units` + `medicine_units`)

المخطط الحيّ لا يملك جدول وحدات ولا معاملات تحويل: كل صنف له نص `unit_of_measure` واحد، وكل الأسعار والأرصدة بوحدته. لذلك:

1. **قاموس تطبيع** (جدول `migration.uom_map`) يطابق النص المطبَّع (`lower` + إزالة التشكيل + توحيد المسافات والهمزات) إلى رمز قياسي: `box`, `strip`, `tablet`, `bottle`, `ampoule`, `vial`, `sachet`, `tube`, `jar`, `piece`, بالإضافة إلى المرادفات العربية/الإنجليزية المعروفة (علبة/box، شريط/strip، قرص/tablet، زجاجة/bottle، أمبول/ampoule، فيال/vial، كيس/sachet، أنبوب/tube، برطمان/jar، قطعة/piece).
2. **قيمة غير معروفة:** تُنشأ وحدة خاصة بالحساب برمز `uom-` + أول 8 أحرف من بصمة النص (`md5`)، واسمها النص الأصلي، وتُسجَّل في `migration.unknown_uoms`. لا تُخمَّن كوحدة معروفة.
3. **لكل صنف وحدة بيع واحدة:** `medicine_units` بصف واحد، `factor=1`، `is_base=true`، إلى وحدة `unit_of_measure` المطابقة. هذا يطابق بالضبط شرط "وحدة البيع" في [`0003`](../../supabase/migrations/20261108000003_default_price_list_backfill.sql) (الأساسية أو الوحيدة).
4. **بلا تحويلات:** لا تُنشأ علاقات box↔strip لاحقًا في هذه المرحلة؛ البيع بالشريط من علبة مستوردة غير ممكن حتى يضيف المشغّل `medicine_units` إضافية بمعامل صحيح. يُسجَّل ذلك كقيد معروف، لا كخطأ استيراد.
5. `barcode` الحيّ الفريد يُنسخ إلى وحدة الصنف. التكرار لا يمنعه المخطط المرجعي، لكنه يُسجَّل في `migration.duplicate_barcodes` لأنه يربك البحث.

**بوابة:** كل صنف مستورد له صف `medicine_units` واحد بالضبط، و`units` للحساب = عدد الرموز المستخدمة فعلًا.

---

## 6. قاعدة اختيار صف السعر

### 6.1 اختيار القائمة المرجعية (لكل حساب)

القائمة المرجعية هي التي يصبح `is_default=true` ويُستورد منها السعر. الترتيب حتمي، ويُسجَّل في `migration.price_list_choice`:

1. قائمة افتراضية نشطة على **المخزن المحتفظ به** (§7.1).
2. ثم أي قائمة افتراضية نشطة في الحساب (الأكثر صفوف سعر صالحة، ثم الأصغر `id`).
3. إن لم توجد افتراضية: قائمة `code='retail'` النشطة على المخزن المحتفظ به، ثم الأكثر صفوفًا صالحة، ثم الأصغر `id`.
4. إن لم توجد أي قائمة: تُنشأ `retail` فارغة افتراضية (كما تفعل `0003`).
5. صفة الافتراضي تُزال عن الباقي، والفهرس `uq_price_lists_one_default` يمنع التكرار.

### 6.2 اختيار الصف لكل صنف

**نطاق المرشحين:** صفوف القائمة المرجعية أولًا. إن لم يكن للصنف صف فيها، يُبحث في بقية قوائم الحساب النشطة بترتيب: المخزن المحتفظ به، ثم `is_default`، ثم عدد الصفوف، ثم `id` — حتى لا يفقد صنف سعره الوحيد لأنه في قائمة مخزن آخر. المصدر يُسجَّل في `migration.price_row_map.source_list_id`.

**الاختيار لكل صنف لا لكل صف حيّ:** بعد تجميع §4.2 تُنسب صفوف المنتجات المكررة إلى `medicine` واحد عبر `migration.product_map` (صف لكل منتج حيّ: `product_id`، `medicine_id`، `is_canonical`)، ويكون التقسيم في الاستعلام على `medicine_id` لا على `product_id`. ويُرجَّح صف المنتج الممثِّل (`is_canonical`) قبل مفاتيح الصف **داخل القائمة نفسها**؛ أولوية القائمة (§6.1) تبقى أعلى من ذلك. فإذا كان للمنتج المكرر سعر في قائمة أدنى والمنتج الممثِّل بلا سعر فيها، يُقبل سعر المكرر كبديل مسجَّل بدل إسقاط الصنف. ويُسجَّل في `migration.price_row_map` لكل `medicine`: `medicine_id`، `product_id` (المصدر الفعلي)، `list_id`، والسعر — فيُعرف أيّ منتج دفع السعر، وإن كان غير ممثِّل.

**الاستبعاد (قبل الترتيب):**

- `pli.is_active = false` أو `valid_until < current_date` أو `valid_from > current_date`.
- `coalesce(pli.unit_price, pli.price, 0) <= 0`.
- الصنف مستثنى في §4 (محذوف/غير نشط).

**الترتيب المفهومي (صف واحد يفوز، والـSQL أدناه يطبّقه عبر `list_rank`):**

```
-- 1) أولوية القائمة: المرجعية أولًا، ثم قوائم الاستبدال بترتيب §6.2
ORDER BY list_is_reference DESC,      -- القائمة المرجعية من price_list_choice
         list_on_retained DESC,       -- ثم قائمة المخزن المحتفظ به
         list_is_default DESC,        -- ثم الافتراضية
         list_valid_rows DESC,        -- ثم الأكثر صفوفًا صالحة
         list_id ASC
-- 2) داخل القائمة: شريحة الكمية 1 أولًا، ثم الأحدث صلاحية
         min_qty ASC,
         pli.valid_from DESC NULLS LAST,
         pli.updated_at DESC,
         pli.id DESC
```

مفتاح `list_rank` في الاستعلام أدناه يحوّل أولوية القائمة إلى رقم واحد، و`list_rank` **يسبق** كل مفاتيح الصف — فلا يستبدل صفٌّ من قائمة أخرى صفَّ القائمة المرجعية أبدًا، ويُفعَّل الاستبدال فقط إن لم يكن للصنف صف صالح في القائمة المرجعية.

السعر الفعّال = `round(coalesce(pli.unit_price, pli.price), 2)` — `unit_price` أولًا لأنه ما يقرأه كتالوج البيع. `min_price` يبقى `NULL`: لا يُشتق من `cost_price` أو `min_margin_percent`، فهو حد قانوني بشري.

**الحالات المسجَّلة:**

| الحالة | التسجيل | الأثر |
|---|---|---|
| فاز صف بـ`min_qty > 1` (لا صف لوحدة واحدة) | `PRICE_SLICE_BASE_QTY` | السعر يُستورد كما هو، ويُنبه المالك أن البيع بكمية 1 سيأخذ سعر شريحة أكبر |
| الصنف له عدة صفوف بشرائح | `PRICE_SLICES_COLLAPSED` | صف واحد فقط يُستورد، والباقي يبقى في التقرير |
| وجد سعرًا في قائمة غير مرجعية | `PRICE_SOURCE_FALLBACK` | يُستورد، ويُنشأ الصف في القائمة الافتراضية الجديدة |
| لا سعر صالح | `PRICE_GAP` | يظهر في [`price-coverage-gaps.sql`](../../supabase/diagnostics/price-coverage-gaps.sql)؛ البيع منه مرفوض بـ`SALE_PRICE_REFERENCE_MISSING` حتى يُسعَّر |

**استعلام القاعدة (توضيحي، لا يُنفَّذ في هذه المرحلة):**

يفترض أن `migration.price_list_choice` فيه سطر لكل حساب (`tenant_id`, `list_id`) من §6.1، وأن `migration.warehouse_map` فيه `tenant_id` و`retained_warehouse_id` من §7.1، وأن `migration.product_map` فيه صف واحد لكل منتج حيّ (`product_id` واحد لا يتكرر) يشير إلى `medicine_id` الناتج من §4.2 مع `is_canonical`. الأصناف المستثناة في §4 ليست في `product_map`، فلا تدخل المرشحين.

```sql
with chosen as (
  select c.tenant_id, c.list_id, w.retained_warehouse_id
    from migration.price_list_choice c
    join migration.warehouse_map w on w.tenant_id = c.tenant_id
),
ranked_lists as (
  select pl.tenant_id,
         pl.id as list_id,
         row_number() over (
           partition by pl.tenant_id
           order by (pl.id = c.list_id)                        desc,  -- المرجعية أولًا
                    (pl.warehouse_id = c.retained_warehouse_id) desc, -- ثم المخزن المحتفظ به
                    coalesce(pl.is_default, false)            desc,  -- ثم الافتراضية
                    (select count(*)
                       from migration.price_list_items i
                      where i.price_list_id = pl.id
                        and coalesce(i.is_active, true)
                        and coalesce(i.unit_price, i.price, 0) > 0
                        and (i.valid_from  is null or i.valid_from  <= current_date)
                        and (i.valid_until is null or i.valid_until >= current_date)
                    )                                             desc,  -- ثم الأكثر صفوفًا صالحة
                    pl.id                                              -- ثم الأصغر id
         ) as list_rank
    from migration.price_lists pl
    join chosen c on c.tenant_id = pl.tenant_id
   where coalesce(pl.is_active, true)
),
mapped as (
  -- كل صف منتج حيّ ← الصنف الناتج بعد الدمج (§4.2)؛ الممثِّل وحده is_canonical
  select pm.tenant_id,
         pm.product_id,
         pm.medicine_id,
         coalesce(pm.is_canonical, false) as is_canonical
    from migration.product_map pm
   where pm.tenant_id = %s                  -- حساب التشغيلة الحالية
),
candidate as (
  select m.medicine_id,                      -- الوحدة التي يفوز لها صف واحد
         m.product_id,                       -- المنتج الذي دفع السعر (قد يكون مكررًا)
         round(coalesce(pli.unit_price, pli.price), 2) as price,
         coalesce(pli.min_qty, pli.min_quantity, 1)     as min_qty,
         pli.valid_from, pli.updated_at, pli.id,
         rl.list_id,
         rl.list_rank,
         row_number() over (
           partition by m.medicine_id            -- لا product_id: المكرران يتنافسان على صنف واحد
           order by rl.list_rank,                -- 1) أولوية القائمة تسبق كل مفاتيح الصف
                    m.is_canonical desc,         -- 2) ثم المنتج الممثِّل داخل القائمة نفسها
                    coalesce(pli.min_qty, pli.min_quantity, 1),  -- 3) شريحة الوحدة
                    pli.valid_from desc nulls last,
                    pli.updated_at desc,
                    pli.id desc
         ) as rn
    from mapped m
    join migration.price_list_items pli
      on pli.product_id = m.product_id
    join ranked_lists rl
      on rl.list_id = pli.price_list_id
     and rl.tenant_id = m.tenant_id
   where coalesce(pli.is_active, true)
     and coalesce(pli.unit_price, pli.price, 0) > 0
     and (pli.valid_from  is null or pli.valid_from  <= current_date)
     and (pli.valid_until is null or pli.valid_until >= current_date)
)
select * from candidate where rn = 1;
```

**تحقق القاعدة:** شُغّل هذا الاستعلام على مخطط `migration` وهمي (PostgreSQL محلي، 2026-12-01) بـ12 حالة: مرجعية تسبق استبدالًا، استبدال عند غياب المرجعية، شريحة الوحدة الواحدة، صف موقوف/منتهي/صفري/لم يبدأ بعد، ترتيب الاستبدال بالأكثر صفوفًا ثم الأصغر `id`، الأحدث صلاحية، `price` بدل `unit_price`، وفجوة بلا سعر — ونجحت كلها.

ثم أُعيد التحقق من النسخة المقسّمة على `medicine_id` في نفس اليوم بثلاث حالات من §4.2: منتجان مكرران لصنف واحد سعرهما في قائمتين (فيُقبل سعر المرجعية لأي منتج منهما ويفوز على قائمة الاستبدال)، ومنتجان مكرران في القائمة نفسها (يفوز صف الممثِّل وإن كان سعر المكرر أرخص)، وصنف غائب عن المرجعية (فاز بصف بديل)، وصف موقوف لا يحتسب — والنتيجة صف واحد لكل `medicine`، بلا تكرار. هذا يثبت منطق الترتيب على بيانات وهمية، لا سلوك استيراد حقيقي.

### 6.3 الصنف بلا سعر بعد الاستيراد

لا يُسعَّر تلقائيًا في الاستيراد. الخيارات المعروضة على المالك في §10:

- **أ)** يبقى فجوة (البيع مرفوض) حتى يُسعَّر يدويًا — الأصح تجاريًا.
- **ب)** إعادة تشغيل `0003` بعد الاستيراد فتسعّره بالتكلفة (متوسط مرجّح ثم آخر تكلفة)، مع وسم `PRICE_FROM_COST` في تقرير الاستيراد. قرار صريح، لا افتراضي.

---

## 7. خريطة المخزون (`inventory` ← `batches` + `stock_batches` + `stock_movements`)

### 7.1 اختيار المخزن المحتفظ به (ADR-025)

لكل حساب: المخزن `is_main=true` غير المحذوف، وإلا الأعلى قيمة مخزون (`sum(quantity × coalesce(unit_cost,cost_price))`)، وإلا الأصغر `id`. يُسجَّل في `migration.warehouse_map` مع كل مخازن الحساب، وتُجمع أرصدتها في المخزن المحتفظ به. الحساب ذو المخازن المتعددة يظهر في `1b` ويحتاج موافقة المالك على الدمج (§10).

### 7.2 مفتاح التشغيلة

`batches`: `UNIQUE (tenant_id, medicine_id, batch_no, expiry_date)`.

- `batch_number` فارغ ⇒ `IMP-` + أول 8 من UUID صف `inventory` (معرّف مستقر).
- `expiry_date` فارغ ⇒ **لا استيراد**: صف في `migration.exceptions` بالسبب `MISSING_EXPIRY` مع الكمية والقيمة. لا تاريخ بديل.
- `quantity = 0` ⇒ لا يُستورد رصيدًا: حركة الافتتاح لا تقبل `qty_delta = 0`، فيُسجَّل `ZERO_QTY` (كميته صفر فلا يؤثر في مطابقة M5).
- الصفوف المتعددة بنفس (صنف، رقم تشغيلة، انتهاء) — بما فيها القادمة من مخازن مدموجة — تُدمج في تشغيلة واحدة.

### 7.3 الرصيد والحالة

`stock_batches`: `UNIQUE (tenant_id, warehouse_id, location_id, batch_id)` ⇒ صف واحد لكل تشغيلة في موقع واحد. لذلك لا تُقسَّم الكمية الواحدة إلى صفوف حالات؛ تُختار الحالة بالأولوية:

| الأولوية | الشرط الحيّ | `batches.status` | `stock_batches.status` |
|---|---|---|---|
| 1 | `is_quarantined` | `quarantine` | `quarantine` |
| 2 | `expiry_date < current_date` أو `is_expired` | `expired` | `blocked` |
| 3 | `damaged_quantity > 0` أو `expired_quantity > 0` | `active` | `damaged` |
| 4 | `staging_quantity > 0` | `active` | `blocked` |
| 5 | غير ذلك | `active` | `available` |

الأثر: التشغيلة ذات الجزء التالف تُحجب كلها عن FEFO (لأن `allocate_fefo` يقرأ `status='available'` فقط) — تحفّظ مقصود، ويُسجَّل في التقرير لأن الجزء السليم لا يُباع حتى يُسوّى يدويًا.

الحقول:

- `qty_on_hand = quantity` (3 منازل)،
- `qty_reserved = least(quantity, greatest(0, quantity - coalesce(available_quantity, quantity)))`،
- `unit_cost = round(coalesce(unit_cost, cost_price, 0), 4)`,
- `location_id` = الموقع الافتراضي الوحيد للمخزن (`storage_locations WHERE is_default`)، و`location` النصّي الحيّ لا يُستورد. **الموقع الافتراضي لا يُنشئه المخطط تلقائيًا:** يُنشئه الاستيراد في خطوة المخزن (`code='MAIN'`, `is_default=true`) قبل أول رصيد، وإلا فشل مفتاح `stock_movements.location_id`.
- **أدوار النظام:** الحسابات تُنشأ بعد `0002`، فتأتي بلا أدوار. يستدعي الاستيراد `app.seed_tenant_roles(tenant_id)` لكل حساب ثم يتحقق من 10 أدوار نظام؛ لا يكفي تطبيق `0002` قبل الاستيراد.

**المخزون السالب:** `stock_batches.qty_on_hand >= 0` بقيد صارم. أي صف حيّ بكمية سالبة يُستثنى (`NEGATIVE_STOCK`) ويُعرض على المالك، ولا يُقصّ إلى صفر بصمت.

### 7.4 حركة الافتتاح

لا تُكتب `stock_batches` برصيد نهائي مباشرة (المبدأ 8: كل تغيير = حركة). التسلسل لكل تشغيلة:

1. `INSERT INTO batches` (بحالة التشغيلة من §7.3).
2. `INSERT INTO stock_movements (movement_type='opening', qty_delta = qty_on_hand, unit_cost, ref_type='import', reason='INITIAL_IMPORT', occurred_at = لقطة الخطوة 1)` — الـtrigger ينشئ صف `stock_batches` بالرصيد، فتجربة "إدراج صف رصيد صفري ثم حركة" تفشل عند وجود محجوز: قيد `qty_reserved <= qty_on_hand` يُخالف قبل الحركة.
3. `UPDATE stock_batches SET status = ..., qty_reserved = ...` — لأن الـtrigger يكتب الحالة `available` والمحجوز صفرًا.
4. لا تُضاف حركة افتتاح ثانية عند إعادة التشغيل: الشرط `NOT EXISTS (stock_batches لهذه التشغيلة)` قبل الإدراج؛ وإلا تضاعف الرصيد. ويكون إدراج التشغيلة `ON CONFLICT DO NOTHING` ثم `SELECT` بدل `DO UPDATE` كي لا يُعاد ضبط حالة ضبطها المشغّل.

`ref_id` = `migration.run_id` ليمكن حذف حركات استيراد فاشل في بيئة اختبار، ولا يُستخدم في الإنتاج بعد المطابقة.

---

## 8. المطابقات الرقمية بعد الاستيراد

تُنفَّذ كلها **بعد** الخطوة 8 وقبل تبديل الواجهة، وتُقارَن بأرقام اللوحة 7 وملخص 6 المحفوظين في الخطوة 0/1.

| # | الفحص | المصدر في التشخيص | التسامح |
|---|---|---|---|
| M1 | عدد الحسابات المستوردة = الحسابات غير المحذوفة | `7.tenants` | مطابقة تامة |
| M2 | `count(warehouses) = count(tenants)` ولا حساب بمخزنين | `1a`, `1b` | مطابقة تامة |
| M3 | كل حساب له قائمة افتراضية واحدة | `2a`, `2b` | مطابقة تامة (يفرضها الفهرس) |
| M4 | `count(distinct upper(btrim(sku)))` = عدد `medicines`، و**كل SKU مولَّد يخص صنفًا واحدًا** | `7.active_products` | مطابقة تامة بعد خصم المحذوف؛ وتساوي العدّ لا يكفي (تمرين التنفيذ أثبت أن تصادم SKU مولَّد يمكن أن يخفض البسط والمقام معًا فيمر الفحص) |
| M5 | `stock_qty المستورد + qty الاستثناءات = qty الحيّ` | `5.qty_on_hand`, `7` | مطابقة تامة (3 منازل) |
| M6 | قيمة المخزون بالتكلفة | `5.stock_value_cost`, `7` | `abs(diff) ≤ 0.02` لكل صنف، و`≤ 0.05` لكل حساب |
| M7 | عدد صفوف الأسعار المستوردة = عدد الأصناف المسعّرة المختارة | `3a`, `6.priced_products` | `imported + gaps = active_products` |
| M8 | أصناف نشطة بلا سعر | `4`, `7.active_products_without_price` | لا تتجاوز فجوات `PRICE_GAP` المسجَّلة (والمستثناة من البيع) |
| M9 | قيمة البيع المتوقعة | `7.stock_value_selling` | إرشادية: الفرق المتوقع حيث استُخدم بديل سعري، ويُشرح سطرًا سطرًا |
| M10 | عدد العملاء والموردين | `customers`/`suppliers` الحيّة | مطابقة تامة بعد الاستثناءات |
| M11 | صفر مخالفات قيود: تكرار تشغيلة، سعر مكرر، وحدة مفقودة | — | الاستعلامات ترجع صفرًا |

**استعلامات المطابقة (توضيحية):**

```sql
-- M5: الكمية المستوردة + الاستثناءات = كمية اللقطة (لكل حساب)
select t.id,
       coalesce((select sum(sb.qty_on_hand)
                   from public.stock_batches sb
                  where sb.tenant_id = t.id), 0)                    as imported_qty,
       coalesce((select sum(e.qty)
                   from migration.exceptions e
                  where e.tenant_id = t.id
                    and e.kind = 'MISSING_EXPIRY'), 0)              as exception_qty,
       coalesce((select sum(i.quantity)
                   from migration.inventory i
                  where i.tenant_id = t.id), 0)                     as live_qty
  from public.tenants t;
```

```sql
-- M7/M8: تغطية الأسعار بعد الاستيراد
select m.tenant_id,
       count(*)                                                    as active_medicines,
       count(pli.id)                                               as priced_medicines,
       count(*) filter (where pli.id is null)                      as gaps
  from public.medicines m
  join public.price_lists pl
    on pl.tenant_id = m.tenant_id and pl.is_default
  left join public.price_list_items pli
    on pli.tenant_id = m.tenant_id
   and pli.price_list_id = pl.id
   and pli.medicine_id = m.id
 where m.is_active
 group by m.tenant_id;
```

**نطاق التقارير:** كل صفوف `migration.exceptions` تُقرأ بـ`run_id` الأخير؛ إعادة تشغيل الاستيراد تضيف صفوف استثناءات جديدة، وعدّها بلا تصفية يجعل M7/M8 يفشلان زورًا.

أي فحص أحمر = **توقف**: تُصلَح الخريطة أو القاعدة في مشروع الاختبار، ولا تُبدَّل الواجهة.

---

## 9. القطع والتراجع

**القطع:**

1. إعلان نافذة صيانة قصيرة (كتابة متوقفة على المشروع الحيّ).
2. تصدير اللقطة النهائية واستيرادها (خطوات 3–8) والمطابقة (§8).
3. تبديل `public/supabase-config.js` إلى مفتاح المشروع الجديد (`sb_publishable_…`)، ومتغيرات الخادم، ونشر Worker/Pages.
4. فحص دخان واحد: دخول المالك، قراءة صنف، بيع تجريبي واحد (يفشل عمدًا إن بقي صنف بلا سعر — وهذا مقصود).
5. المشروع الحيّ يبقى **للقراءة فقط** 30 يومًا، ثم يُقرَّر أرشفته.

**التراجع:** إعادة `supabase-config.js` والمتغيرات إلى المشروع الحيّ. لا كتابة على الحيّ بعد التجميد، فأي فاتورة أُنشئت على الجديد بعد القطع تُسجَّل يدويًا قبل التراجع. لا Down Migration: المشروع الجديد يبقى قائمًا ببياناته للتحقيق.

**الأسرار:** مفتاح `service_role` لا يُوضع في المستودع ولا في المحادثة؛ التبديل عبر إعدادات المشروع. المفتاح العام `sb_publishable_…` وحده يظهر في الواجهة.

---

## 10. القرارات المطلوبة من المالك قبل التنفيذ

هذه هي البنود التي لا تُحسم آليًا، وكلها تظهر كأرقام في ملف التشخيص:

| # | القرار | يؤثر على |
|---|---|---|
| 1 | **حسابات بمخازن متعددة (`1b`)**: الموافقة على الدمج في المخزن المحتفظ به، أم تقسيم الحساب إلى حسابات منفصلة قبل الاستيراد؟ | `warehouse_map`، وكل الأرصدة |
| 2 | **حسابات بلا قائمة افتراضية (`2b`)**: إنشاء `retail` فارغة (الافتراضي) أم تسمية قائمة موجودة؟ | تغطية الأسعار |
| 3 | **فجوات الأسعار (`PRICE_GAP`)**: تبقى مرفوضة للبيع، أم يُسمح بتسعيرها بالتكلفة عبر `0003` مع وسم واضح؟ | `4`, `7` |
| 4 | **أرصدة العملاء والموردين**: تُستورد كأرصدة افتتاحية (`balance`) أم تبدأ من صفر مع أرشيف قديم؟ | `customers.balance`, `suppliers.balance` |
| 5 | **المخزون بلا تاريخ انتهاء أو بكمية سالبة**: استبعاد (الافتراضي) أم معالجة يدوية قبل الاستيراد؟ | M5 |
| 6 | **الشرائح السعرية (`3b`)**: هل سعر الوحدة الواحدة كافٍ، أم يلزم إدخال شرائح لاحقًا (المخطط المرجعي لا يمثّلها)؟ | `price_list_items` |

### 10.1 مخطط `migration` (جداول العمل)

`migration.run`, `migration.exceptions`, `migration.warehouse_map`, `migration.product_map`, `migration.product_duplicates`, `migration.unit_map`, `migration.price_list_choice`, `migration.price_row_map`, `migration.batch_map`, `migration.dropped_fields`, `migration.generated_skus`, `migration.unknown_uoms`, `migration.duplicate_barcodes` — كلها خارج `public` وبلا RLS، وتُحذف بعد اعتماد المطابقة (أو تبقى كسجل تدقيق بقرار المالك).

### 10.2 فحوص إضافية مطلوبة قبل الخطوة 1

الملف الحالي لا يقيس ثلاثة أشياء تحدد حجم الاستثناءات؛ تُقرأ من [`preflight-extra.sql`](../../supabase/diagnostics/preflight-extra.sql) — SELECT فقط، بلا كتابة:

1. `inventory` بلا `expiry_date` أو بكمية `<= 0` أو سالبة (عدد، كمية، قيمة، لكل حساب) + عيّنة للمراجعة.
2. `products` بتكرار `upper(btrim(sku))` داخل الحساب، و`sku` الفارغ.
3. قيم `unit_of_measure` المميزة لكل حساب مع عدد الأصناف (تُبنى منها خريطة §5).

---

## 11. ما لا تفعله هذه الخطة

- لا تنفّذ استيرادًا ولا تنشئ مشروعًا ولا تلمس الإنتاج.
- لا تغيّر `public/module-pages.js` الذي ما زال يكتب أعمدة المخطط القديم (`product_id/min_qty/unit_price`)؛ إصلاحه بند منفصل بعد القطع.
- لا تستورد تاريخ الفواتير، ولا تجزئات كلمات المرور، ولا تحوّلات الوحدات غير الموثقة.
- لا تفترض أن الأرقام مكتملة: كل رقم في §8 يُقاس بعد الاستيراد، وأي فحص أحمر يوقف القطع.

---

## 12. تمرين تنفيذ محلي (2026-12-01)

نُفّذت الخطة من البداية للنهاية في قاعدة PostgreSQL 17 محلية مؤقتة: قاعدة `live_db` بمخطط حيّ وهمي صغير، وقاعدة `target_db` فارغة طُبقت عليها `0001`–`0003`، ثم استيراد بخطوات §2 وفحوص §8. لم يُلمس أي مشروع إنتاجي، وحُذفت القاعدة بعد التمرين.

**بيانات التمرين:** حسابان؛ أحدهما بمخزنين نشطين ومخزن محذوف، والآخر برمز غير صالح للـslug وبلا قائمة افتراضية؛ 17 صف منتجًا فيه زوجان بتكرار SKU، وصنفان برمز فارغ، وصنف موقوف وآخر محذوف؛ 12 صف مخزون يغطي دمج تشغيلة عبر مخزنين بتكلفتين، وتشغيلة منتهية وأخرى محجورة وتالفة، وسطرًا بلا تاريخ انتهاء وآخر بكمية سالبة وثالثًا بكمية صفر، وسطرًا بلا رقم تشغيلة؛ 15 صف سعر يغطي شرائح كمية وسطرًا منتهيًا وآخر موقوفًا وسعرًا في قائمة بديلة؛ عملاء وموردون بينهم محذوف.

**النتيجة:** نجحت فحوص §8 كلها في تشغيلين متتاليين، وبنفس الأرقام (إعادة التشغيل بلا تضاعف):

| الفحص | النتيجة |
|---|---|
| M1–M3 | حسابان، مخزن واحد لكل حساب، قائمة افتراضية واحدة (بما فيها ترقية قائمة `retail` غير الافتراضية في الحساب الثاني) |
| M4/M4b | 13 صنفًا بعد دمج الزوجين المكررين وفصل الصنفين بلا رمز، وصفر تصادم SKU |
| M5 | مستورد 39 + استثناءات 7 = 46 كمية الحيّ |
| M6 | 1103.0005 مقابل 1103.0000 (فرق 0.0005 من تقريب التكلفة المرجّحة 51.6667) |
| M7/M8 | 10 صفوف سعر + 3 فجوات (صنفان بلا رمز، وGAP-1) = 13 صنفًا |
| M10 | عميلان ومورّد واحد بعد استبعاد المحذوف |
| M11 | صفر صنف بلا وحدة، صفر تكرار تشغيلة/سعر، `verify_ledger_consistency` صفر صفوف |

**ما عدّل التمرين في الخطة:**

1. **توليد SKU:** أول تشغيل استخدم `LEG-` + أول 8 أحرف من UUID، فتصادف صنفان بلا رمز في SKU واحد واندمجا. والأخطر أن M4 مرّ لأن البسط والمقام نقصا معًا. صار التوليد بـUUID كامل (§4.2)، وأضيف فحص M4b الذي يمنع تكرار SKU المولَّد.
2. **ترتيب كتابة الرصيد:** إدراج `stock_batches` برصيد صفر ثم حركة افتتاح كان يفشل عند وجود محجوز (`qty_reserved <= qty_on_hand`)، ثم يكتب الـtrigger الحالة `available` ويلغي الحالة المحسوبة. صار الترتيب: تشغيلة ← حركة افتتاح (تُنشئ الرصيد) ← تحديث الحالة والمحجوز (§7.4).
3. **الموقع الافتراضي:** المخطط لا ينشئه مع المخزن، فكان أول رصيد يفشل بمفتاح `location_id`. أضيف إنشاؤه إلى خطوة 4.
4. **الأدوار:** الحسابات المستوردة بعد `0002` تبقى بلا أدوار؛ صار الاستيراد يستدعي `app.seed_tenant_roles` ويتحقق من 10 أدوار لكل حساب.
5. **الكمية صفر:** لا يمكن تمثيلها كحركة افتتاح (`qty_delta <> 0`)، فصارت تُسجَّل `ZERO_QTY` بلا استيراد وبلا أثر في المجاميع.
6. **اختيار السعر:** صار صريحًا أنه لكل `medicine` بعد الدمج، وأن صف المنتج الممثِّل يُرجَّح داخل القائمة نفسها (§6.2)، وإلا ضاع سعر أحد المنتجين المكررين. واستعلام §6.2 صُحِّح ليطابق ذلك: يبدأ من `migration.product_map` ويقسّم على `medicine_id` بدل `product_id`. النسخة السابقة كانت تقسم على `product_id` فتحسب سطرَي سعر لصنف واحد بعد الدمج.
7. **نطاق التقارير:** الاستثناءات تُقرأ بـ`run_id`؛ إعادة التشغيل كانت ستضاعف عدّ الفجوات في M7/M8.
8. **التكرار الآمن:** إدراج التشغيلة `ON CONFLICT DO NOTHING` ثم `SELECT`، وحركة افتتاح واحدة فقط، وعدم إعادة كتابة حالة ضبطها المشغّل.

**حدود التمرين:** لا مصادقة ولا Argon2 (لا استيراد تجزئات)، ولا فواتير أو مرتجعات أو ترحيل بيع، ولا PostgREST/Edge، والبيانات صغيرة مقصودة. لذلك هو يثبت قواعد الكتالوج والوحدات والأسعار والمخزون والمطابقات فقط، ولا يغني عن تجربة قبول على نسخة كاملة من بيانات الإنتاج في مشروع منفصل.
