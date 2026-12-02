-- ============================================================================
-- 0008 — نقطة إعادة الطلب على الصنف نفسه
--
-- المشكلة: شاشة تنبيهات نقص المخزون تقرأ reorder_point/min_stock_level/
-- max_stock_level من products، وproducts ليس كيانًا في هذا المخطط، وجدول
-- reorder_settings القديم لا وجود له هنا كذلك. فبعد تحويل قراءة الأصناف إلى
-- medicines لا يبقى لهذه العتبة أي موضع، والتنبيه الوحيد الممكن هو «نفدت».
--
-- القرار (ADR-030): العتبة صفة على الصنف، لا كيان منفصل. عمودان اختياريان على
-- medicines: reorder_point (تحته يُنبَّه) وmax_stock_level (إليه يُحسب المقترح
-- للطلب). القيم الافتراضية NULL = لا عتبة، وهو سلوك الشاشة القديمة نفسها
-- (Number(null) || 0).
--
-- لا سياسات ولا مشغّلات جديدة هنا: العمودان على جدول قائم، فتسري عليهما سياسة
-- medicines وRLS المفعّلة عليه.
-- ============================================================================

ALTER TABLE public.medicines
  ADD COLUMN IF NOT EXISTS reorder_point numeric(14,3),
  ADD COLUMN IF NOT EXISTS max_stock_level numeric(14,3);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.medicines'::regclass
       AND conname  = 'ck_medicines_reorder_point'
  ) THEN
    ALTER TABLE public.medicines
      ADD CONSTRAINT ck_medicines_reorder_point
      CHECK (reorder_point IS NULL OR reorder_point >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.medicines'::regclass
       AND conname  = 'ck_medicines_max_stock_level'
  ) THEN
    ALTER TABLE public.medicines
      ADD CONSTRAINT ck_medicines_max_stock_level
      CHECK (max_stock_level IS NULL OR max_stock_level >= 0);
  END IF;
END $$;

COMMENT ON COLUMN public.medicines.reorder_point IS
  'حد إعادة الطلب بالوحدة الأساسية؛ فارغ = لا تنبيه نقص لهذا الصنف.';
COMMENT ON COLUMN public.medicines.max_stock_level IS
  'السعة المستهدفة بالوحدة الأساسية؛ تُستخدم لحساب الكمية المقترحة للطلب.';
