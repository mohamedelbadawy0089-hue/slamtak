// Supabase public configuration (browser-safe keys only).
// The database is protected by Row Level Security (RLS) policies, not by
// keeping this key secret — the anon key is designed to ship to browsers.
window.SUPABASE_CONFIG = {
  url: "https://iksjhjxwphmvthryfeae.supabase.co",
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imlrc2poanh3cGhtdnRocnlmZWFlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzAwNzU1MzYsImV4cCI6MjA4NTY1MTUzNn0.gGEGhlh8MOAdqNxY9nmHippmOe6qN1rGRAaGH8B2ooQ",
  // مسار كتابة المخزون عند الاستلام:
  //   "rpc"    — public.post_receipt في المخطط الجديد (20261108)، الافتراضي:
  //              هو المسار الوحيد القارئ لـmedicines/purchase_orders.
  //   "legacy" — الجداول القديمة (goods_receipt_items.product_id/quantity
  //              وproducts). لا تعمل على المخطط الجديد؛ تُترك لقاعدة قديمة فقط.
  stockWritePath: "rpc"
};
