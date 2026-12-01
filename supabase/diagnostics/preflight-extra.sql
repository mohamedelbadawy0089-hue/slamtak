-- ============================================================================
--  فحوص ما قبل استيراد المسار B — قراءة فقط.
--
--  يكمل supabase/diagnostics/live-schema-migration-readiness.sql بالثلاثة التي
--  تحدد حجم استثناءات الاستيراد (docs/architecture/31-path-b-import-plan.md §10.2):
--    1) صفوف inventory التي لا تُستورد كما هي: بلا تاريخ انتهاء (العمود NOT NULL
--       في المخطط المرجعي)، أو بكمية صفر/سالبة (قيد qty_on_hand >= 0).
--    2) تكرار SKU داخل الحساب (المخطط المرجعي يفرض UNIQUE (tenant_id, sku))،
--       وSKU الفارغ الذي سيُولَّد له معرّف.
--    3) قيم unit_of_measure المميزة لكل حساب، ومنها تُبنى خريطة الوحدات (§5).
--
--  يُنفَّذ في Supabase → SQL Editor (اتصال مباشر، لا يمرّ على PostgREST).
--  كل الاستعلامات SELECT فقط: لا كتابة ولا DDL ولا دوال تغيّر حالة.
--
--  الأعمدة هنا هي أعمدة المخطط الحيّ كما في artifacts/db-tables-audit.json.
--  إن غاب عمود في نسختك يظهر خطأ يسمّيه؛ أرسل اسمه وأعدّل الملف.
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 1) المخزون غير القابل للاستيراد كما هو.
--    1a صفوف بلا تاريخ انتهاء: لا تُستورد (MISSING_EXPIRY)، وتُطرح كميتها
--       وقيمتها من مطابقة M5. المتوقع: صفر.
--    1b صفوف بكمية صفر أو سالبة: الصفر يُستورد رصيدًا صفريًا، والسالب يُستثنى
--       (NEGATIVE_STOCK) حتى يُسوّى. المتوقع: صفر سالب.
--    1c عيّنة أول 100 صف بلا انتهاء لمراجعتها بالعين (الصنف والمخزن والكمية).
-- ---------------------------------------------------------------------------
select '1a) مخزون بلا تاريخ انتهاء' as section,
       i.tenant_id,
       count(*)                                                         as rows_without_expiry,
       sum(coalesce(i.quantity, 0))                                     as qty,
       sum(coalesce(i.quantity, 0) * coalesce(i.unit_cost, i.cost_price, 0)) as value_cost
from public.inventory i
where i.expiry_date is null
group by i.tenant_id
order by value_cost desc nulls last;

select '1b) مخزون بكمية صفر أو سالبة' as section,
       i.tenant_id,
       count(*) filter (where coalesce(i.quantity, 0) = 0)  as zero_rows,
       count(*) filter (where coalesce(i.quantity, 0) < 0)  as negative_rows,
       sum(coalesce(i.quantity, 0)) filter (where coalesce(i.quantity, 0) <= 0) as qty_non_positive,
       sum(coalesce(i.quantity, 0) * coalesce(i.unit_cost, i.cost_price, 0))
         filter (where coalesce(i.quantity, 0) < 0)          as negative_value_cost
from public.inventory i
group by i.tenant_id
having count(*) filter (where coalesce(i.quantity, 0) <= 0) > 0
order by negative_rows desc, zero_rows desc;

select '1c) عيّنة: مخزون بلا تاريخ انتهاء' as section,
       i.tenant_id,
       coalesce(w.name, '-')      as warehouse_name,
       p.sku,
       coalesce(p.name_ar, p.name) as product_name,
       i.batch_number,
       coalesce(i.quantity, 0)    as qty,
       coalesce(i.unit_cost, i.cost_price, 0) as unit_cost
from public.inventory i
left join public.warehouses w on w.id = i.warehouse_id and w.tenant_id = i.tenant_id
left join public.products p   on p.id = i.product_id   and p.tenant_id = i.tenant_id
where i.expiry_date is null
order by coalesce(i.quantity, 0) * coalesce(i.unit_cost, i.cost_price, 0) desc
limit 100;


-- ---------------------------------------------------------------------------
-- 2) تكرار SKU داخل الحساب.
--    2a مفاتيح مكررة: المخطط المرجعي يسمح بصف واحد لكل SKU، فتُدمج الصفوف
--       ويُختار الصف الممثِّل (§4.2). عدد الصفوف الزائدة = عدد ما سيُدمج.
--    2b SKU فارغ: سيُولَّد له LEG-xxxxxxxx ويُسجَّل في generated_skus.
--    الأصناف المحذوفة (deleted_at) وغير النشطة مستبعدة لأنها خارج الاستيراد.
-- ---------------------------------------------------------------------------
select '2a) SKU مكرر داخل الحساب' as section,
       p.tenant_id,
       upper(btrim(p.sku))                             as sku_key,
       count(*)                                         as rows_n,
       count(*) - 1                                    as rows_merged,
       string_agg(p.id::text, ' | ' order by p.created_at, p.id) as product_ids
from public.products p
where p.deleted_at is null
  and coalesce(p.is_active, true)
  and coalesce(btrim(p.sku), '') <> ''
group by p.tenant_id, upper(btrim(p.sku))
having count(*) > 1
order by rows_merged desc, p.tenant_id, sku_key;

select '2b) SKU فارغ' as section,
       p.tenant_id,
       count(*) as blank_sku_products
from public.products p
where p.deleted_at is null
  and coalesce(p.is_active, true)
  and coalesce(btrim(p.sku), '') = ''
group by p.tenant_id
order by blank_sku_products desc;


-- ---------------------------------------------------------------------------
-- 3) قيم unit_of_measure المميزة لكل حساب.
--    كل قيمة تصبح وحدة (قياسية إن طابقت قاموس §5، وإلا uom-xxxxxxxx).
--    عدد القيم لكل حساب = أقل عدد صفوف units المطلوبة.
-- ---------------------------------------------------------------------------
select '3) قيم الوحدات المستخدمة' as section,
       p.tenant_id,
       coalesce(btrim(p.unit_of_measure), '(فارغ)') as unit_of_measure,
       count(*)                                     as products,
       count(*) filter (where p.deleted_at is null
                          and coalesce(p.is_active, true)) as active_products,
       min(p.sku)                                   as sample_sku
from public.products p
where p.deleted_at is null
  and coalesce(p.is_active, true)
group by p.tenant_id, coalesce(btrim(p.unit_of_measure), '(فارغ)')
order by p.tenant_id, products desc, unit_of_measure;
