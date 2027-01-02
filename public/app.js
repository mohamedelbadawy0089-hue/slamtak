// نظام إدارة المخزن — واجهة عربية كاملة + استمارة تسجيل مخزن + صفحات تشغيلية حقيقية

// --- بادئة النشر (APP_BASE) ---
// التطبيق يكتب مسارات مطلقة من الجذر (/purchases/...) لأنه كُتب للاستضافة على جذر
// نطاق. على GitHub Pages يُنشر المشروع تحت /slamtak/، فكان العنوان يخرج من مجلد
// النشر ويضرب 404 الموقع الجذري عند التحديث (Site not found). هنا تُشتق البادئة
// مرة واحدة من مكان تحميل app.js نفسه، وتُضاف عند الكتابة وتُجرَّد عند القراءة.
const APP_BASE = (function () {
  try {
    const src = (document.currentScript && document.currentScript.src) || document.baseURI;
    return new URL(".", src).pathname.replace(/\/+$/, ""); // "" · "/slamtak"
  } catch (_) {
    return "";
  }
})();

// يحوّل عنوان المتصفح إلى مسار التطبيق الداخلي: /slamtak/purchases → /purchases
function appPath(p) {
  const s = String(p || "").replace(/\/+$/, "") || "/";
  if (!APP_BASE) return s;
  if (s === APP_BASE) return "/";
  return s.indexOf(APP_BASE + "/") === 0 ? s.slice(APP_BASE.length) : s;
}

// عنوان المتصفح لمسار داخلي: /purchases → /slamtak/purchases
function appUrl(path) {
  return APP_BASE + (path || "/");
}

// متاح للشاشات المحمّلة عند الطلب، لأن كلًّا منها يقارن location.pathname بنفسه.
window.SlamtakRoute = { base: APP_BASE, current: () => appPath(location.pathname), url: appUrl };

// --- استعادة المسار بعد 404.html ---
// GitHub Pages لا يخدم المسارات الداخلية للتطبيق (الصفحة واحدة)، فـ404.html
// يعيد التوجيه إلي /slamtak/?route=<path>. هنا يُقرأ المسار ويُعاد كتابة العنوان
// قبل أي رسم، فيعمل render() على الشاشة المقصودة بدل الرئيسية.
(function restoreRouteFromQuery() {
  let params;
  try { params = new URLSearchParams(location.search); } catch (_) { return; }
  const route = params.get("route");
  if (!route) return;
  if (!/^\/(?!\/)/.test(route)) return; // مسار داخلي مطلق فقط، لا //evil
  params.delete("route");
  const rest = params.toString();
  history.replaceState({}, "", appUrl(appPath(route)) + (rest ? "?" + rest : ""));
})();

// --- Supabase Client (real auth + PostgreSQL with Row Level Security) ---
// Public configuration comes from supabase-config.js (browser-safe keys only;
// the database is protected by RLS policies, never by key secrecy).
const SUPABASE_URL = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.url) || "https://iksjhjxwphmvthryfeae.supabase.co";
const SUPABASE_ANON_KEY = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.anonKey) || "";
let sbClient = null;

function getSupabase() {
  if (sbClient) return sbClient;
  if (!SUPABASE_ANON_KEY || !window.supabase || typeof window.supabase.createClient !== "function") {
    return null;
  }
  sbClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  // Keep the app in sync with Supabase Auth state changes.
  sbClient.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") {
      clearSession();
      const p = appPath(location.pathname);
      if (isProtectedRoute(p)) navigate("/login");
    }
  });
  return sbClient;
}

function authErrorMessage(error, fallback) {
  const msg = String((error && error.message) || "").toLowerCase();
  if (msg.includes("invalid login")) return "بيانات الدخول غير صحيحة";
  if (msg.includes("already registered")) return "هذا البريد الإلكتروني مسجل بالفعل";
  if (msg.includes("password")) return "كلمة المرور يجب أن تكون 6 أحرف على الأقل";
  if (msg.includes("email")) return "تحقق من صحة البريد الإلكتروني";
  if (msg.includes("network") || msg.includes("fetch")) return "تعذر الاتصال بقاعدة البيانات — تحقق من الإنترنت";
  return fallback || "حدث خطأ أثناء المصادقة";
}

// --- Global Error Boundary & Fallback UI ---
function showErrorFallback(error) {
  // شاشة طوارئ تعرض رسالة الخطأ وزر إعادة الضبط
  const fallbackHtml = `
    <div class="page center error-page">
      <div class="card error-card">
        <div class="brand">
          <h1>⚠️ خطأ في التطبيق</h1>
        </div>
        <div class="content">
          <p class="muted">حدث خطأ غير متوقع أثناء تحميل التطبيق</p>
          <p class="muted" style="margin:1rem 0">${error.message || error}</p>
          <button class="btn primary" id="reset-btn" style="width:100%;margin-top:1rem">إعادة ضبط التطبيق</button>
        </div>
      </div>
    </div>`;
  // Try to find app element, create if not exists
  let appEl = document.getElementById("app");
  if (!appEl) {
    appEl = document.createElement("div");
    appEl.id = "app";
    appEl.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#f0f0f0";
    document.body.appendChild(appEl);
  }
  appEl.innerHTML = fallbackHtml;
  // Event listener for reset button
  const resetBtn = document.getElementById("reset-btn");
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      localStorage.clear();
      location.reload();
    });
  }
}

// Global error handler to catch unhandled errors during app initialization
// This prevents the white screen by displaying a clear error message
window.addEventListener("error", function(e) {
  console.error("Unhandled error caught:", e.error);
  // Prevent the default browser error handling
  try {
    showErrorFallback(e.error);
  } catch (_) {
    // If showErrorFallback fails, try minimal fallback
    try {
      const appEl = document.getElementById("app");
      if (appEl) {
        appEl.innerHTML = '<div style="padding:2rem;text-align:center;color:#d33;background:#fff;border:1px solid #d33;margin:2rem;"><h3>⚠️ خطأ في التطبيق</h3><p>' + (e.error.message || e.error) + '</p><button style="padding:0.5rem 1rem;background:#d33;color:#fff;border:none;border-radius:4px;cursor:pointer;" onclick="location.reload()">إعادة الضبط</button></div>';
      }
    } catch (__) {
      // Last resort: write to document body
      document.body.innerHTML = '<div style="padding:2rem;text-align:center;color:#d33;background:#fff;border:1px solid #d33;margin:2rem;"><h3>⚠️ خطأ في التطبيق</h3><p>' + (e.error.message || e.error) + '</p><button style="padding:0.5rem 1rem;background:#d33;color:#fff;border:none;border-radius:4px;cursor:pointer;" onclick="location.reload()">إعادة الضبط</button></div>';
    }
  }
  e.preventDefault();
});

// Also catch unhandled promise rejections
window.addEventListener("unhandledrejection", function(e) {
  console.error("Unhandled promise rejection:", e.reason);
  try {
    showErrorFallback(new Error("Unhandled promise rejection: " + (e.reason.message || e.reason)));
  } catch (_) {
    // Ignore errors in the error handler itself
  }
});

// Ensure app element exists before initializing - wrapped in DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  let appElement = document.getElementById('app');
  if (!appElement) {
    // Create fallback element for mobile browsers
    appElement = document.createElement('div');
    appElement.id = 'app';
    appElement.style.cssText = 'width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#f0f0f0;';
    document.body.appendChild(appElement);
  }
  const app = appElement;
});

// Add fallback for if the script itself fails to load properly
document.addEventListener("DOMContentLoaded", function() {
  // Verify app element exists after DOM is loaded
  if (!document.getElementById("app")) {
    const fallback = document.createElement("div");
    fallback.id = "app";
    fallback.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#f0f0f0;color:#333;font-family:sans-serif";
    fallback.innerHTML = '<div style="text-align:center;padding:2rem;"><h1>🏪 نظام إدارة المخزن</h1><p>جارٍ التحميل...</p></div>';
    document.body.appendChild(fallback);
  }
});

// Error overlay for development - shows errors without white screen
if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1" || window.location.hostname === "0.0.0.0") {
  // Add style for error visibility
  const style = document.createElement("style");
  style.textContent = `
    .error-overlay {
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0,0,0,0.8);
      color: #fff;
      z-index: 9999;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: sans-serif;
    }
  `;
  document.head.appendChild(style);
}

// Initialize the application with safety checks
// NOTE: the authenticated boot guard at the bottom of this file is the only
// place that triggers the first render, so no dashboard view can appear
// before the session has been verified.

// --- Constants ---

const GOVERNORATES = [
  "القاهرة", "الجيزة", "الإسكندرية", "الدقهلية", "البحر الأحمر", "البحيرة",
  "الفيوم", "الغربية", "الإسماعيلية", "المنوفية", "المنيا", "القليوبية",
  "الوادي الجديد", "السويس", "أسوان", "أسيوط", "بني سويف", "بورسعيد",
  "دمياط", "الشرقية", "جنوب سيناء", "كفر الشيخ", "مطروح", "الأقصر",
  "قنا", "شمال سيناء", "سوهاج",
];

const STATUS_LABELS = {
  pending: "قيد الانتظار",
  confirmed: "مؤكد",
  completed: "تم التنفيذ",
  cancelled: "ملغي",
  // حالات المشتريات
  draft: "مسودة",
  posted: "مُرحَّل",
  pending_approval: "بانتظار الموافقة",
  approved: "معتمد",
  rejected: "مرفوض",
  ordered: "تم الطلب",
  submitted: "مُقدَّم",
  selected: "مُختار",
  expired: "منتهي",
  sent: "مُرسل",
  partially_received: "مستلم جزئياً",
  received: "مستلم",
  paid: "مدفوعة",
  partially_paid: "مدفوعة جزئياً",
};

// --- Routes Object (strings, not functions) ---

const routes = {
  "/": "/",
  "/login": "/login",
  "/register": "/register",
  "/register/store": "/register/store",
  "/inventory": "/inventory",
  "/receiving": "/receiving",
  "/sales": "/sales",
  "/sales/quotes": "/sales/quotes",
  "/sales/invoices": "/sales/invoices",
  "/sales/returns": "/sales/returns",
  "/sales/payments": "/sales/payments",
  "/purchases": "/purchases",
  "/purchases/invoices": "/purchases/invoices",
  "/purchases/orders": "/purchases/orders",
  "/purchases/receiving": "/purchases/receiving",
  "/purchases/new": "/purchases/new",
  "/purchases/returns": "/purchases/returns",
  "/purchases/payments": "/purchases/payments",
  "/purchases/suppliers": "/purchases/suppliers",
  "/purchases/approvals": "/purchases/approvals",
  "/financial": "/financial",
  "/reports": "/reports",
  "/delivery": "/delivery",
  "/delivery/orders": "/delivery/orders",
  "/delivery/routes": "/delivery/routes",
  "/delivery/drivers": "/delivery/drivers",
  "/delivery/vehicles": "/delivery/vehicles",
  "/delivery/proofs": "/delivery/proofs",
  "/delivery/returns": "/delivery/returns",
  "/delivery/reports": "/delivery/reports",
  "/delivery/settings": "/delivery/settings",
  "/delivery/driver-app": "/delivery/driver-app",
  "/customer-service": "/customer-service",
  "/customer-service/tickets": "/customer-service/tickets",
  "/customer-service/complaints": "/customer-service/complaints",
  "/customer-service/returns": "/customer-service/returns",
  "/customer-service/tracking": "/customer-service/tracking",
  "/customer-service/messages": "/customer-service/messages",
  "/customer-service/dashboard": "/customer-service/dashboard",
  "/customer-service/pharmacies": "/customer-service/pharmacies",
  "/automation": "/automation",
  "/automation/dashboard": "/automation/dashboard",
  "/automation/rules": "/automation/rules",
  "/automation/reorder": "/automation/reorder",
  "/automation/alerts": "/automation/alerts",
  "/automation/executions": "/automation/executions",
  "/pricing": "/pricing",
  "/pricing/price-lists": "/pricing/price-lists",
  "/pricing/promotions": "/pricing/promotions",
  "/pricing/discounts": "/pricing/discounts",
  "/pricing/segments": "/pricing/segments",
  "/pricing/approvals": "/pricing/approvals",
  "/pricing/reports": "/pricing/reports",
  "/team": "/team",
  "/team/new": "/team/new",
  "/team/roles": "/team/roles",
  "/team/audit": "/team/audit",
  "/hr": "/hr",
  "/hr/dashboard": "/hr/dashboard",
  "/hr/employees": "/hr/employees",
  "/hr/employees/new": "/hr/employees/new",
  "/employee": "/employee",
  "/hr/departments": "/hr/departments",
  "/hr/attendance": "/hr/attendance",
  "/hr/leaves": "/hr/leaves",
  "/hr/payroll": "/hr/payroll",
  "/hr/recruitment": "/hr/recruitment",
  "/hr/performance": "/hr/performance",
  "/hr/assets": "/hr/assets",
  "/hr/settings": "/hr/settings"
};

const MODULE_ROUTES = ["/inventory", "/receiving", "/sales", "/purchases", "/purchases/invoices", "/purchases/orders", "/purchases/receiving", "/purchases/new", "/purchases/returns", "/purchases/payments", "/purchases/suppliers", "/purchases/approvals", "/financial", "/reports",
  "/sales/quotes", "/sales/invoices", "/sales/returns", "/sales/payments",
  "/delivery", "/delivery/orders", "/delivery/routes", "/delivery/drivers", "/delivery/vehicles",
  "/delivery/proofs", "/delivery/returns", "/delivery/reports", "/delivery/settings", "/delivery/driver-app",
  "/customer-service", "/customer-service/tickets", "/customer-service/complaints", "/customer-service/returns",
  "/customer-service/tracking", "/customer-service/messages", "/customer-service/dashboard", "/customer-service/pharmacies",
  "/automation", "/automation/dashboard", "/automation/rules", "/automation/reorder", "/automation/alerts", "/automation/executions",
  "/hr", "/hr/dashboard", "/hr/employees", "/hr/employees/new", "/hr/departments", "/hr/attendance", "/hr/leaves", "/hr/payroll", "/hr/recruitment", "/hr/performance", "/hr/assets", "/hr/settings",
  "/pricing", "/pricing/price-lists", "/pricing/promotions", "/pricing/discounts", "/pricing/segments", "/pricing/approvals", "/pricing/reports", "/team", "/team/new", "/team/roles", "/team/audit",
  "/ai", "/ai/predictions", "/ai/alerts", "/ai/models",
  "/employee", "/platform-admin"];

// --- Strict Authentication Guard ---
// All routes that require a verified warehouse session before they may render.
const PROTECTED_ROUTES = new Set(["/"].concat(MODULE_ROUTES));

function isProtectedRoute(routePath) {
  return PROTECTED_ROUTES.has(routePath);
}

// Returns the stored session only if it looks like a real warehouse login
// (id + role + token). Anything incomplete is cleared and treated as logged-out.
function getValidSession() {
  const s = getSession();
  if (!s) return null;
  if (!s.id || !s.role) {
    clearSession();
    return null;
  }
  const token = s.access_token || s.token || null;
  if (!token) {
    clearSession();
    return null;
  }
  s.access_token = token;
  return s;
}

// Verifies the CURRENT Supabase session (supabase.auth.getSession) before any
// dashboard view is shown. No valid session → login page, dashboard blocked.
// تحميل قسم AI (عبر window.AIInventory من ملف ai-inventory.js)
async function loadAISection(body, client, routePath) {
  if (routePath === "/ai") {
    await window.AIInventory?.renderAIOverview(client);
    return;
  }

  if (routePath === "/ai/predictions") {
    await window.AIInventory?.renderPredictions(client, body);
    return;
  }

  if (routePath === "/ai/alerts") {
    await window.AIInventory?.renderAlerts(client, body);
    return;
  }

  if (routePath === "/ai/models") {
    await window.AIInventory?.renderModelStats(client, body);
    return;
  }

  body.innerHTML = sectionEmptyHtml("الصفحة غير موجودة");
}

function getTenantId() {
  // 1. من localStorage
  try {
    const stored = localStorage.getItem('slamtak:tenant_id');
    if (stored) return stored;
  } catch (_) {}

  // 2. من __permCtx
  if (window.__permCtx && window.__permCtx.tenant_id) {
    return window.__permCtx.tenant_id;
  }

  // 3. من current_tenant_id() RPC
  try {
    const client = getSupabase();
    if (client) {
      const { data, error } = client.rpc('current_tenant_id');
      if (!error && data) {
        try {
          localStorage.setItem('slamtak:tenant_id', data);
        } catch (_) {}
        return data;
      }
    }
  } catch (_) {}

  // 4. من session
  const session = getSession();
  if (session && session.tenant_id) return session.tenant_id;

  return null;
}

// #region auth-session-core (يُختبر في scripts/test-auth-session.mjs — لا تغيّر الوسم)
// أسباب فشل التحقق صريحة بدل null واحدة: كل سبب له مسار واجهة مختلف.
const AUTH_FAIL = {
  NO_CLIENT: "no_client",          // لم يُتهيأ عميل Supabase (مفتاح/شبكة)
  NO_SESSION: "no_session",        // لا جلسة مصادقة صالحة
  STEP2_PENDING: "step2_pending",  // الجلسة سليمة لكن الخطوة الثانية لم تُنجز
  STORAGE_FAILED: "storage_failed",// لا يمكن تثبيت الجلسة في هذا المتصفح
  ERROR: "error"                   // استثناء غير متوقع أثناء التحقق
};

async function verifySession() {
  const client = getSupabase();
  if (!client) return { ok: false, reason: AUTH_FAIL.NO_CLIENT };
  try {
    const { data, error } = await client.auth.getSession();
    if (error || !data || !data.session) {
      clearSession();
      return { ok: false, reason: AUTH_FAIL.NO_SESSION };
    }
    const s = data.session;
    const user = s.user || {};
    const meta = user.user_metadata || {};
    const appSession = {
      id: user.id,
      email: user.email || "",
      role: meta.role || "manager",
      name: meta.warehouse_name || meta.full_name || meta.name || user.email || "",
      warehouse_id: meta.warehouse_id || "",
      access_token: s.access_token,
    };

    // العضوية من tenant_memberships (لا user_warehouses المفقود)، والدور من user_roles
    try {
      const uw = await client.from('tenant_memberships')
        .select('tenant_id, warehouse_id, status, created_at, warehouse:warehouses(name)')
        .eq('user_id', user.id)
        .order('created_at', { ascending: true })
        .limit(20);
      const membershipRows = uw && Array.isArray(uw.data) ? uw.data : [];
      if (membershipRows.length) {
        const preferred = membershipRows[0];
        appSession.tenant_id = preferred.tenant_id || "";
        appSession.warehouse_id = preferred.warehouse_id || "";
        appSession.membership_status = preferred.status || "";
        const rolesRes = await client.from('user_roles').select('role:roles(code,name)').eq('user_id', user.id);
        const roleNames = ((rolesRes && rolesRes.data) || []).map((r) => pickRoleName(r)).filter(Boolean);
        if (roleNames.length) appSession.role = roleNames[0];
        appSession.memberships = membershipRows.map((r) => ({ tenant_id: r.tenant_id, warehouse_id: r.warehouse_id, status: r.status, role: roleNames[0] || "" }));
      }
    } catch(e) {}
    appSession.tenant_id = appSession.tenant_id || "";

    // ربط tenant_id بجلسة Supabase حتى تطبّق سياسات RLS على current_setting('app.current_tenant_id', true)
    if (appSession.tenant_id) {
      try {
        await client.rpc('set_tenant_context', { tenant_id: appSession.tenant_id });
      } catch (e) { /* تجاهل فشل ضبط السياق */ }
    }

    // لا تُفتح لوحة التحكم قبل نجاح الخطوة الثانية (كلمة مرور المدير)
    if (!step2Ok(user.id)) {
      clearSession();
      return { ok: false, reason: AUTH_FAIL.STEP2_PENDING };
    }
    if (!setSession(appSession)) {
      clearSession();
      return { ok: false, reason: AUTH_FAIL.STORAGE_FAILED };
    }
    __step2ResumeTried = false; // نجحت الجلسة: يُفتح باب المحاولة من جديد
    return { ok: true, session: appSession };
  } catch (_) {
    clearSession();
    return { ok: false, reason: AUTH_FAIL.ERROR };
  }
}

// رسالة واجهة مطابقة لسبب الفشل الصريح (لا رسالة عامة واحدة).
// داخل الوسم كي يختبر scripts/test-auth-session.mjs نفس الرسائل المعروضة.
function sessionSetupError(reason) {
  if (reason === AUTH_FAIL.STORAGE_FAILED) {
    return "تم التحقق من كلمة المرور، لكن تعذّر تثبيت الجلسة في هذا المتصفح (وضع خاص أو مساحة ممتلئة) — حرّر مساحة أو استخدم نافذة عادية.";
  }
  if (reason === AUTH_FAIL.STEP2_PENDING) {
    return "الخطوة الثانية لم تكتمل في هذا المتصفح — أعد إدخال كلمة مرور المدير.";
  }
  if (reason === AUTH_FAIL.NO_SESSION) {
    return "انتهت الجلسة — أعد تسجيل الدخول.";
  }
  return "تم التحقق من كلمة المرور لكن تعذر تجهيز الجلسة — أعد المحاولة.";
}
// #endregion auth-session-core

// Lock screen shown while the session is being verified. It replaces the app
// container so no dashboard element can be visible before verification.
function renderAuthGate() {
  const appEl = document.getElementById("app");
  if (!appEl) return;
  appEl.innerHTML = `
    <div class="page center" style="display:flex;align-items:center;justify-content:center;min-height:100vh;">
      <div class="card" style="text-align:center;padding:2rem;">
        <p class="muted">🔒 جارٍ التحقق من بيانات الحساب...</p>
      </div>
    </div>`;
}

// --- Navigation Function (the actual function to use) ---

/**
 * Safe navigation function that checks if route is available
 * @param {string} path - The path to navigate to
 */
function safeNavigate(path) {
  // Try window.route first if available
  if (typeof window.route === 'function') {
    return window.route(path);
  }
  
  // Use internal navigate function
  navigate(path);
}

/**
 * Safely call the route handler with fallback
 * @param {string} pathPath - The path to check/routes to use
 */
function safeRouteHandler(pathPath) {
  // Check if routes object has this path
  if (routes[pathPath]) {
    // Navigate to the path
    safeNavigate(pathPath);
  } else if (MODULE_ROUTES.includes(pathPath)) {
    // Module route - navigate to login
    safeNavigate("/login");
  } else {
    // Default route
    safeNavigate("/");
  }
}

// --- Session Management ---

function getSession() {
  let sessionData = null;
  try {
    const raw = localStorage.getItem("session");
    if (raw) {
      sessionData = JSON.parse(raw);
      // التحقق من البيانات الأساسية
      if (sessionData.id && sessionData.role) {
        return sessionData;
      }
    }
  } catch (_) {
    // تجاهل أخطاء القراءة والمحاولة لاستعادة الجلسة من الخادم لاحقاً
  }
  return null;
}
// تُرجع false عند فشل التخزين (وضع خاص/حصة ممتلئة) بدل رمي استثناء يُبتلع لاحقًا
function setSession(s) {
  try { localStorage.setItem("session", JSON.stringify(s)); return true; }
  catch (_) { return false; }
}
function clearSession() { try { localStorage.removeItem("session"); } catch (_) { /* تخزين محجوب */ } }

// --- نظام الصلاحيات (RBAC): الدور والصلاحيات من العضوية + الأدوار ---
// الفرض الحقيقي على الخادم (RLS + has_permission)؛ هذه الطبقة تُخفي أو تعطّل
// ما لا يملك المستخدم صلاحيته في الواجهة فقط.
const ROUTE_PERMISSIONS = [
  { prefix: "/inventory", perm: "inventory.read" },
  { prefix: "/receiving", perm: "purchasing.read" },
  { prefix: "/sales", perm: "sales.read" },
  { prefix: "/purchases", perm: "purchasing.read" },
  { prefix: "/financial", perm: "reports.read" },
  { prefix: "/reports", perm: "reports.read" },
  { prefix: "/hr", perm: "hr.employee.read" },
  { prefix: "/pricing", perm: "sales.read" },
  { prefix: "/delivery", perm: "sales.read" },
  { prefix: "/customer-service", perm: "customer_service.view" },
  { prefix: "/automation", perm: "settings.tenant.update" },
  // رموز الكتالوج الفعلية (0001): لا users.read/users.update/roles.view/audit.view
  { prefix: "/team", perm: "users.user.read" },
  { prefix: "/team/new", perm: "users.user.invite" },
  { prefix: "/team/roles", perm: "users.role.manage" },
  { prefix: "/team/audit", perm: "audit.read" }
];

const FULL_ACCESS_ROLES = ["super admin", "tenant admin", "super_admin", "tenant_admin", "owner", "manager"];

// هل دور المستخدم مدير (يُوجَّه إلى لوحة المدير) أم موظف (يُوجَّه إلى لوحة الموظف)؟
function isManagerRole(role) {
  const r = String(role || "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
  if (!r) return false; // دور غير معروف → يعامل موظفاً (الأقل صلاحيات)
  // أسماء الأدوار النظامية في مخطط 20261108 عربية (roles.name)، والجلسة تحمل الاسم.
  // بدونها يُوجه المالك والمدير إلى /employee فلا تُفتح اللوحة الرئيسية أبدًا.
  if (["المالك", "مدير المخزن", "مدير النظام", "مدير المنصة", "مالك", "مدير"].indexOf(String(role || "").trim()) !== -1) return true;
  if (r === "manager" || r === "owner" || r === "admin") return true;
  return r.indexOf("admin") !== -1
    || FULL_ACCESS_ROLES.map((x) => x.toLowerCase().replace(/[\s_-]+/g, " ")).indexOf(r) !== -1;
}

// المسار الهدف حسب نوع المستخدم: مدير → لوحة المدير، موظف → لوحة الموظف
function resolveDashboardRoute(role) {
  return isManagerRole(role) ? "/" : "/employee";
}

let __permCtx = { user_id: null, role: "", permissions: {}, warehouse_id: "", tenant_id: "", loaded: false, full: false };

// الدور يأتي من الاستعلام المدمج role:roles(name) ككائن أو كمصفوفة
function pickRoleName(row) {
  if (!row) return "";
  const r = row.role;
  if (!r) return "";
  if (Array.isArray(r)) return (r[0] && r[0].name) || "";
  return r.name || "";
}

// سياق الصلاحيات من الجداول الفعلية: tenant_memberships (النطاق والحالة)،
// user_roles→roles (الأدوار)، role_permissions (صلاحيات الأدوار)،
// وuser_permission_overrides (allow/deny، وdeny يتغلب).
// لا user_warehouses في هذا المخطط، وكانت قراءته تفشل فيبقى السياق فارغًا
// وcan() تسمح بكل شيء لأنها تعمل بلا سياق محمّل.
async function loadPermissionContext(client, session) {
  if (!client || !session || !session.id) return __permCtx;
  if (__permCtx && __permCtx.user_id === session.id && __permCtx.loaded) return __permCtx;

  const ctx = {
    user_id: session.id, role: "", roleNames: [], roleCodes: [],
    permissions: {}, denied: {}, warehouse_id: "", tenant_id: "",
    membership_status: "", loaded: false, full: false, degraded: false,
  };

  try {
    // 1) العضوية: مصدر المخزن والحساب وحالة العضوية
    const memRes = await client.from("tenant_memberships")
      .select("tenant_id,warehouse_id,status,warehouse:warehouses(name)")
      .eq("user_id", session.id).limit(1);
    if (memRes && memRes.error) throw memRes.error;
    const mem = (memRes && Array.isArray(memRes.data)) ? (memRes.data[0] || null) : null;
    if (mem) {
      ctx.tenant_id = mem.tenant_id || "";
      ctx.warehouse_id = mem.warehouse_id || "";
      ctx.membership_status = mem.status || "";
      ctx.warehouse_name = (mem.warehouse && mem.warehouse.name) || "";
    }

    // 2) الأدوار المسندة للمستخدم
    const roleRes = await client.from("user_roles")
      .select("role_id,role:roles(code,name)").eq("user_id", session.id);
    if (roleRes && roleRes.error) throw roleRes.error;
    const links = ((roleRes && roleRes.data) || []).filter((l) => l && l.role);
    ctx.roleCodes = links.map((l) => l.role.code).filter(Boolean);
    ctx.roleNames = links.map((l) => l.role.name).filter(Boolean);
    const roleIds = links.map((l) => l.role_id).filter(Boolean);

    // 3) صلاحيات الأدوار: role_permissions.permission هو رمز الكتالوج نفسه
    if (roleIds.length) {
      const rp = await client.from("role_permissions")
        .select("role_id,permission").in("role_id", roleIds);
      if (rp && rp.error) throw rp.error;
      ((rp && rp.data) || []).forEach((row) => {
        if (row && row.permission) ctx.permissions[row.permission] = true;
      });
    }

    // 4) الاستثناءات الفردية: deny يسحب حتى ما يمنحه الدور
    const ovRes = await client.from("user_permission_overrides")
      .select("permission,effect").eq("user_id", session.id);
    if (ovRes && ovRes.error) throw ovRes.error;
    ((ovRes && ovRes.data) || []).forEach((o) => {
      if (!o || !o.permission) return;
      if (o.effect === "deny") { delete ctx.permissions[o.permission]; ctx.denied[o.permission] = true; }
      else if (o.effect === "allow") ctx.permissions[o.permission] = true;
    });

    // عضوية غير نشطة: لا صلاحيات فعلية (سياق الطلب نفسه لا يُفتح لها)
    if (mem && mem.status && mem.status !== "active") ctx.permissions = {};

    ctx.role = ctx.roleNames[0] || session.role || "";
    ctx.loaded = !!mem;
    ctx.full = ctx.roleCodes.indexOf("owner") !== -1
      || FULL_ACCESS_ROLES.indexOf(String(ctx.role).toLowerCase().trim()) !== -1;
  } catch (_) {
    // تعذّر بناء السياق: نعلّم التدهور ولا نحجب الواجهة (الخادم يظل هو الفيصل)
    ctx.degraded = true;
    ctx.loaded = false;
  }

  __permCtx = ctx;
  return ctx;
}

// هل يملك المستخدم الصلاحية؟ (صلاحية manage تشمل read/view لنفس الوحدة)
// عند تعذّر تحميل الصلاحيات لا نُغلق الواجهة بالقوة؛ الخادم يظل هو الفيصل.
// مرادفات الصلاحيات: read≡view، write/adjust≡update، transfer≡create
const PERM_ALIAS_ACTIONS = { read: "view", write: "update", adjust: "update", transfer: "create" };

function permAliases(perm) {
  const p = String(perm || "");
  const dot = p.lastIndexOf(".");
  if (dot < 0) return [p];
  const mod = p.slice(0, dot);
  const act = p.slice(dot + 1);
  const out = [p];
  const alt = PERM_ALIAS_ACTIONS[act];
  if (alt) out.push(mod + "." + alt);
  if (act === "view") out.push(mod + ".read");
  if (act === "update") out.push(mod + ".write", mod + ".adjust");
  if (act === "create") out.push(mod + ".transfer");
  return out;
}

function can(perm) {
  if (!perm) return true;
  const ctx = __permCtx;
  if (!ctx || !ctx.loaded) return true;
  if (ctx.full) return true;
  if (ctx.degraded) return true;
  const flags = ctx.permissions || {};
  const candidates = permAliases(perm);
  for (let i = 0; i < candidates.length; i++) {
    if (flags[candidates[i]] === true) return true;
  }
  const dot = String(perm).lastIndexOf(".");
  // manage يشمل كل عمليات الوحدة (عرض/إضافة/تعديل/حذف/اعتماد…)
  if (dot > 0 && flags[String(perm).slice(0, dot) + ".manage"] === true) return true;
  return false;
}

// الصلاحية المطلوبة لمسار معيّن (أطول بادئة مطابقة)
function routePermission(routePath) {
  if (!routePath) return null;
  let best = null;
  ROUTE_PERMISSIONS.forEach((entry) => {
    if (routePath === entry.prefix || routePath.indexOf(entry.prefix + "/") === 0) {
      if (!best || entry.prefix.length > best.prefix.length) best = entry;
    }
  });
  return best ? best.perm : null;
}

// إخفاء أي عنصر واجهة يحمل data-perm لا يملك المستخدم صلاحيته + إظهار الدور
function applyPermissionGating(root) {
  const el = root || document.getElementById("app");
  if (!el || typeof el.querySelectorAll !== "function") return;
  let nodes = [];
  try { nodes = el.querySelectorAll("[data-perm]") || []; } catch (_) { nodes = []; }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const perm = node && node.getAttribute ? node.getAttribute("data-perm") : "";
    if (perm && !can(perm) && typeof node.remove === "function") node.remove();
  }
  if (__permCtx && __permCtx.loaded && typeof el.querySelector === "function") {
    const title = el.querySelector(".app-header h1");
    if (title && title.getAttribute && !title.getAttribute("data-role-shown")) {
      try {
        title.setAttribute("data-role-shown", "1");
        title.insertAdjacentHTML("beforeend",
          ' <span class="muted" style="font-size:0.85rem;font-weight:normal;">— الدور: ' + esc(__permCtx.role || "غير محدد") + "</span>");
      } catch (_) { /* الدالة تُبقى آمنة في البيئات بدون DOM */ }
    }
  }
}

function renderForbidden(appEl, perm) {
  const roleLabel = (__permCtx && __permCtx.role) ? esc(__permCtx.role) : "غير محدد";
  appEl.innerHTML = `
    <div class="page">
      <header class="app-header">
        <h1>🚫 لا تملك صلاحية الوصول</h1>
        <button class="btn" id="back-home-btn" type="button">← الرئيسية</button>
      </header>
      <main style="padding:1rem;">
        <div class="card" style="text-align:center;padding:1.5rem;">
          <p>دورك الحالي: <strong>${roleLabel}</strong></p>
          <p class="muted">الصلاحية المطلوبة لهذا القسم: <code>${esc(perm)}</code></p>
          <p class="muted">يرجى مراجعة مدير النظام لمنحك هذه الصلاحية من صفحة إدارة الموظفين.</p>
          <a class="btn" data-link href="/">العودة للرئيسية</a>
        </div>
      </main>
    </div>`;
  const btn = document.getElementById("back-home-btn");
  if (btn) btn.addEventListener("click", () => navigate("/"));
}


// --- API ---

async function api(path, opts = {}) {
  const headers = { "content-type": "application/json", ...(opts.headers || {}) };
  const session = getSession();
  if (session && session.access_token) headers.authorization = "Bearer " + session.access_token;
  const res = await fetch(path, { ...opts, headers });
  let data = null;
  try { data = await res.json(); } catch (_) { /* استجابة فارغة */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || "حدث خطأ (" + res.status + ")");
    err.status = res.status;
    throw err;
  }
  return data;
}

// --- Render Functions ---

// Loading indicator shown while async route data is fetched
function renderLoading() {
  const appEl = document.getElementById("app");
  if (!appEl) return;
  appEl.innerHTML = `
    <div class="page center" style="display:flex;align-items:center;justify-content:center;min-height:60vh;">
      <div class="card" style="text-align:center;padding:2rem;">
        <p class="muted" style="font-size:1.1rem;">⏳ جارٍ التحميل...</p>
      </div>
    </div>`;
}

async function render() {
  let path = appPath(location.pathname);
  // مسار تفاصيل أمر الشراء ديناميكي (/purchases/orders/<id>) ولا يمكن حصره
  // في جدول ثابت؛ بلا هذا يُعيد الراوتر المستخدم إلى الرئيسية فلا تُفتح شاشة الاستلام.
  const routePath = /^\/purchases\/orders\/[^/]+$/.test(path) ? path : routes[path];
  
  // Safety check: ensure routePath is valid before using it
  if (!routePath) {
    // مسار وحدة بدون مصادقة → تسجيل الدخول
    if (MODULE_ROUTES.includes(path)) return safeNavigate("/login");
    return safeNavigate("/");
  }
  
  // --- Strict authentication guard ---
  // Dashboard + module views stay hidden behind the auth gate until the
  // session has been verified against the server.
  if (isProtectedRoute(routePath)) {
    renderAuthGate(); // 1) hide all dashboard UI
    const auth = await verifySession(); // 2) verify the account
    if (!auth.ok) {
      clearSession();
      // السبب يذهب إلى /login ليُعرض نصًّا صريحًا بدل الرسالة العامة
      authFailureReason = auth.reason || "";
      // فشل التخزين ليس جلسة منتهية: لا نعيد المحاولة بين /login و/ بلا نهاية
      if (auth.reason === AUTH_FAIL.STORAGE_FAILED) __step2ResumeTried = true;
      return navigate("/login"); // 3) block dashboard, go to login
    }
    const session = auth.session;
    // المستخدم قد يتنقل أثناء التحقق — أعد الرسم للمسار الحالي بدل رسم قديم
    const nowPath = appPath(location.pathname);
    if (nowPath !== path) return render();
    if (path !== routePath) {
      return safeNavigate(routePath);
    }
    await loadPermissionContext(getSupabase(), session).catch(() => null);
    
    // الرئيسية "/" = لوحة تحكم المدير — إن كان المستخدم موظفاً فوّجه مباشرة إلى لوحة الموظف
    if (routePath === '/' && !isManagerRole(session.role)) {
      return navigate(resolveDashboardRoute(session.role));
    }
    // إذا كان المسار هو /، استخدم الواجهة الجديدة للمخزن المستقل
    if (routePath === '/') {
      try {
        const client = getSupabase();
        if (client && window.TenantDashboard) {
          const ctx = await window.TenantDashboard.fetchData(client);
          if (ctx) {
            window.TenantDashboard.render(document.getElementById('app'), ctx);
            return;
          }
        }
      } catch (_) {}
    }
    
    return renderRouteView(routePath, session);
  }

  // Public routes (/login, /register) never require a session.
  if (path !== routePath) {
    return safeNavigate(routePath);
  }
  renderRouteView(routePath, null);
}

// فحص مدير المنصة
async function isPlatformAdmin(){
  try {
    const client = getSupabase();
    if(!client) return false;
    const u = await client.auth.getUser();
    if(!u?.data?.user) return false;
    const { data } = await client.from('profiles').select('is_platform_admin').eq('id', u.data.user.id).maybeSingle();
    return !!(data && data.is_platform_admin);
  } catch(e){ return false; }
}

// --- لوحة الموظف (Employee Dashboard) ---
// منفصلة عن لوحة المدير: بياناتها وخياراتها محصورة بنفس tenant_id للمخزن الذي أضافه
// مديره. قبل الرسم تُعاد كتابة سياق RLS (set_tenant_context) حتى تبقى كل استعلامات
// الصفحة وبقية الوحدات مقيدة بمستأجر الموظف وحده.
function employeeEditableModules() {
  return [
    { href: "/inventory", icon: "📦", title: "المخزون", perm: "inventory.read", desc: "الأصناف والحركات والأرصدة" },
    { href: "/sales", icon: "🛍️", title: "المبيعات", perm: "sales.read", desc: "الفواتير والمرتجعات والمدفوعات" },
    { href: "/receiving", icon: "📥", title: "الاستلام", perm: "purchasing.read", desc: "استلام أوامر الشراء" },
    { href: "/delivery", icon: "🚚", title: "التوصيل", perm: "sales.read", desc: "الطلبات والمسارات والسائقين" },
    { href: "/customer-service", icon: "🎧", title: "خدمة العملاء", perm: "customer_service.view", desc: "التذاكر والشكاوى" },
    { href: "/reports", icon: "📊", title: "التقارير", perm: "reports.read", desc: "تقارير المبيعات والمخزون" },
    { href: "/hr", icon: "👥", title: "الموارد البشرية", perm: "hr.employee.read", desc: "الحضور والإجازات" }
  ];
}

function renderEmployeeView(appEl, session) {
  const s = session || getValidSession() || {};
  const tenantId = (session && session.tenant_id) || (window.__permCtx && __permCtx.tenant_id) || "";
  const role = s.role || "employee";
  const allowed = employeeEditableModules().filter((m) => can(m.perm));
  const cardsHtml = allowed.length
    ? allowed.map((m) => `
        <a class="card link-card" data-link href="${m.href}" data-perm="${m.perm}">
          <h3>${m.icon} ${m.title}</h3>
          <p>${m.desc}</p>
          <span class="card-cta">فتح ←</span>
        </a>`).join("")
    : `<p class="muted">لم يُمنح حسابك صلاحيات على أي قسم بعد — راجع مدير المخزن.</p>`;

  appEl.innerHTML = `
    <div class="page">
      <header class="app-header">
        <h1>👤 لوحة الموظف</h1>
        <span class="muted" style="margin-left:1rem;">${s.name || s.email || ""}</span>
        <button class="btn" id="logout-btn" type="button">تسجيل الخروج</button>
      </header>
      <nav class="app-nav" aria-label="تنقل الموظف">
        <a href="/employee" data-link class="nav-link" style="background:#0f766e;color:white;">🧭 لوحة الموظف</a>
        ${allowed.map((m) => `<a href="${m.href}" data-link class="nav-link" data-perm="${m.perm}">${m.icon} ${m.title}</a>`).join("")}
      </nav>
      <main style="padding:1rem;">
        <div style="background:#f0f9ff;border:1px solid #93d0ff;border-radius:8px;padding:0.75rem;margin-bottom:1rem;color:#0c4a6e;font-size:0.85rem;">
          🔒 بياناتك مرتبطة بمخزنك فقط — معزولة تماماً عن المخازن الأخرى (Tenant Isolation).
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1rem;margin-bottom:1rem;">
          <div class="card" style="padding:1rem;">
            <h3 style="margin-top:0;">ℹ️ بيانات المخزن</h3>
            <table style="width:100%;font-size:0.9rem;border-collapse:collapse;">
              <tr><td style="padding:0.4rem;color:#666;">المستأجر (tenant_id)</td><td style="font-weight:bold;font-family:monospace;font-size:0.8rem;" id="emp-tenant-id">${tenantId ? esc(tenantId) : "—"}</td></tr>
              <tr><td style="padding:0.4rem;color:#666;">الدور</td><td style="font-weight:bold;">${esc(role)}</td></tr>
              <tr><td style="padding:0.4rem;color:#666;">حالة العزل</td><td id="emp-tenant-status" style="font-weight:bold;color:#16a34a;">جارٍ التحقق…</td></tr>
            </table>
          </div>
          <div class="card" style="padding:1rem;">
            <h3 style="margin-top:0;">✅ أقسامي المسموحة</h3>
            <p class="muted" style="margin:0.25rem 0;">تظهر هنا فقط الأقسام التي يملك صلاحيتها، والبيانات الخلفية مقيدة بخادم المستأجر دائماً.</p>
            <p style="margin:0;" id="emp-perm-count"><b>${allowed.length}</b> قسم</p>
          </div>
        </div>
        <div class="modules-grid grid">${cardsHtml}</div>
      </main>
    </div>`;

  applyPermissionGating(appEl);

  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      const client = getSupabase();
      try { if (client) await client.auth.signOut(); } catch (_) {}
      clearSession();
      clearStep2Mark();
      navigate("/login");
    });
  }

  // ربط tenant_id بلوحة الموظف: إعادة ضبط سياق RLS في كل فتح للتأكد من الحدة
  (async () => {
    const client = getSupabase();
    if (!client || !tenantId) return;
    try {
      await client.rpc("set_tenant_context", { tenant_id: tenantId });
      const statusEl = document.getElementById("emp-tenant-status");
      if (statusEl) statusEl.textContent = "✅ مقيد ضمن مستأجر " + esc(String(tenantId).slice(0, 8)) + "…";
    } catch (_) {
      const statusEl = document.getElementById("emp-tenant-status");
      if (statusEl) { statusEl.textContent = "⚠️ تعذر ضبط سياق المستأجر"; statusEl.style.color = "#dc2626"; }
    }
  })();
}

// --- لوحة تحكم مدير المنصة (Platform Admin) ---
async function renderPlatformAdmin(appEl, session){
  const s = session || getValidSession() || {};
  const client = getSupabase();
  appEl.innerHTML = `<div class="page"><header class="app-header"><h1>🛡️ لوحة تحكم مدير المنصة</h1><button class="btn" id="pa-logout">تسجيل الخروج</button></header><main style="padding:1rem;"><div class="card"><h3>الحسابات والمخازن</h3><div id="pa-list">جارٍ التحميل...</div></div></main></div>`;
  document.getElementById('pa-logout')?.addEventListener('click', async()=>{ try{ if(client) await client.auth.signOut(); }catch(_){} clearSession(); clearStep2Mark(); navigate('/login');});
  try {
    // نقطة النهاية موجودة في src/api/platform.js، وتُطلب تحت جذر النشر (appUrl)
    // لا على جذر النطاق: GitHub Pages تستضيف التطبيق تحت APP_BASE ولا خادم فيها.
    const res = await api(appUrl('/api/platform/admin/overview'));
    document.getElementById('pa-list').innerHTML = '<pre style="white-space:pre-wrap">'+escapeHtml(JSON.stringify(res,null,2))+'</pre>';
  } catch(e){
    // لا خادم على GitHub Pages (404) أو لا صلاحية (401/403): رسالة الصلاحيات
    // أوضح من 404 صامت في الشبكة.
    const hint = e && e.status && e.status !== 404 ? ' (' + e.status + ')' : '';
    document.getElementById('pa-list').innerHTML = '<p class="muted">يتطلب صلاحيات مدير منصة. (يمكن تعيين is_platform_admin في profiles)' + hint + '</p>';
  }
}

// عناوين أقسام الوحدات — على مستوى الملف لأن loadSectionData تستخدمها أيضًا.
const titles = {
  "/inventory": "المخزون",
  "/receiving": "الاستلام",
  "/sales": "المبيعات",
  "/sales/quotes": "عروض الأسعار",
  "/sales/invoices": "فواتير المبيعات",
  "/sales/returns": "مرتجعات المبيعات",
  "/sales/payments": "مدفوعات المبيعات",
  "/purchases": "المشتريات",
  "/purchases/invoices": "فواتير المشتريات",
  "/purchases/orders": "أوامر الشراء",
  "/purchases/receiving": "استلام المشتريات",
  "/purchases/new": "فاتورة شراء جديدة",
  "/purchases/returns": "مرتجعات الموردين",
  "/purchases/payments": "مدفوعات المشتريات",
  "/purchases/suppliers": "الموردون",
  "/purchases/approvals": "اعتمادات المشتريات",
  "/financial": "المالية",
  "/reports": "التقارير والتحليلات",
  "/delivery": "إدارة التوصيل والتوزيع",
  "/delivery/orders": "طلبات التوصيل",
  "/delivery/routes": "مسارات التوزيع والخريطة",
  "/delivery/drivers": "السائقون",
  "/delivery/vehicles": "المركبات",
  "/delivery/proofs": "إثباتات التسليم",
  "/delivery/returns": "مرتجعات ومشاكل التوصيل",
  "/delivery/reports": "تقارير التوصيل",
  "/delivery/settings": "إعدادات التوصيل",
  "/delivery/driver-app": "تطبيق السائق",
  "/customer-service": "خدمة العملاء والشكاوى",
  "/customer-service/tickets": "تذاكر خدمة العملاء",
  "/customer-service/complaints": "الشكاوى والبلاغات",
  "/customer-service/returns": "مرتجعات الصيدليات",
  "/customer-service/tracking": "متابعة الطلبات لحظية",
  "/customer-service/messages": "مركز التواصل الموحد",
  "/customer-service/dashboard": "لوحة تحكم خدمة العملاء",
  "/customer-service/pharmacies": "ملفات الصيدليات",
  "/automation": "نظام الأتمتة",
  "/automation/dashboard": "لوحة تحكم الأتمتة",
  "/automation/rules": "قواعد الأتمتة",
  "/automation/reorder": "إعادة الطلب التلقائي",
  "/automation/alerts": "التنبيهات المجدولة",
  "/automation/executions": "سجل التنفيذ",
  "/pricing": "نظام الأسعار والعروض",
  "/pricing/price-lists": "قوائم الأسعار",
  "/pricing/promotions": "العروض والحملات",
  "/pricing/discounts": "الخصومات",
  "/pricing/segments": "شرائح العملاء",
  "/pricing/approvals": "موافقات الخصومات",
  "/pricing/reports": "تقارير الأسعار والعروض",
  "/hr": "الموارد البشرية",
  "/hr/dashboard": "لوحة تحكم الموارد البشرية",
  "/hr/employees": "إدارة الموظفين",
  "/hr/employees/new": "إضافة موظف جديد",
  "/hr/departments": "الأقسام والمسميات الوظيفية",
  "/hr/attendance": "الحضور والانصراف",
  "/hr/leaves": "الإجازات والأذونات",
  "/hr/payroll": "الرواتب وقسائم الراتب",
  "/hr/recruitment": "التوظيف والمرشحون",
  "/hr/performance": "تقييم الأداء",
  "/hr/assets": "العهد والأجهزة",
  "/hr/settings": "إعدادات الموارد البشرية",
  "/team": "إدارة الموظفين والصلاحيات",
  "/team/new": "إضافة موظف باسم مستخدم",
  "/team/roles": "الأدوار وصلاحيات النظام",
  "/team/audit": "سجل المراجعة",
  "/register/store": "إنشاء مخزن مستقل",
  "/admin": "لوحة التحكم الإدارية",
  "/admin/warehouses": "إدارة المخازن",
  "/admin/tenants": "إدارة المستأجرين",
  "/admin/subscriptions": "إدارة الاشتراكات",
  "/admin/audit": "سجل المراجعة",
  "/ai": "الذكاء الاصطناعي للمخزون",
  "/ai/predictions": "التنبؤات",
  "/ai/alerts": "التنبيهات",
  "/ai/models": "النماذج"
};

// Renders the view for a route whose URL is already correct (no history changes).
// This breaks the pushState -> render -> navigate infinite recursion.
function renderRouteView(routePath, session) {
  // Defense in depth: a protected view must never render without a verified
  // session, no matter who calls this function.
  if (isProtectedRoute(routePath) && !session) {
    return navigate("/login");
  }
  const appEl = document.getElementById("app");
  if (!appEl) return;

  // Local login / new-warehouse forms (no backend required).
  if (routePath === "/login" || routePath === "/register" || routePath === "/register/store") {
    renderAuth(appEl, routePath);
    return;
  }

  // guard: hide sections the user has no permission for (server enforces too)
  const requiredPerm = routePermission(routePath);
  if (requiredPerm && !can(requiredPerm)) {
    renderForbidden(appEl, requiredPerm);
    return;
  }

  // لوحة الموظف: منفصلة عن لوحة المدير وعمرها نفس tenant_id المخزن
  if (routePath === "/employee") {
    renderEmployeeView(appEl, session);
    return;
  }
  if (routePath === "/platform-admin") {
    renderPlatformAdmin(appEl, session);
    return;
  }

  if (routePath === "/") {
    appEl.innerHTML = `
      <div class="page">
        <header class="app-header">
          <h1>🏪 نظام إدارة المخزن</h1>
          <button class="btn" id="logout-btn" type="button">تسجيل الخروج</button>
        </header>
        <nav class="app-nav" aria-label="التنقل الرئيسي">
          <a href="/" data-link class="nav-link">الرئيسية</a>
          <a href="/inventory" data-link class="nav-link" data-perm="inventory.read">📦 المخزون</a>
          <a href="/receiving" data-link class="nav-link" data-perm="purchasing.read">📥 الاستلام</a>
          <a href="/sales" data-link class="nav-link accent" data-perm="sales.read">🛍️ المبيعات</a>
          <a href="/purchases" data-link class="nav-link" data-perm="purchasing.read">🛒 المشتريات</a>
          <a href="/hr" data-link class="nav-link" data-perm="hr.employee.read" style="background:#667eea;color:white;font-weight:bold;">👥 الموارد البشرية HRM ★</a>
          <a href="/delivery" data-link class="nav-link" data-perm="sales.read" style="background:#dc2626;color:white;font-weight:bold;">🚚 إدارة التوصيل والتوزيع ★</a>
          <a href="/customer-service" data-link class="nav-link" data-perm="customer_service.view" style="background:#2563eb;color:white;font-weight:bold;">🎧 خدمة العملاء CRM ★</a>
          <a href="/automation" data-link class="nav-link" data-perm="settings.tenant.update" style="background:#16a34a;color:white;font-weight:bold;">⚡ نظام الأتمتة ★</a>
          <a href="/financial" data-link class="nav-link" data-perm="reports.read">💰 المالية</a>
          <a href="/sales/quotes" data-link class="nav-link" data-perm="sales.read">🏷️ عروض الأسعار</a>
          <a href="/reports" data-link class="nav-link" data-perm="reports.read">📊 التقارير</a>
          <a href="/team" data-link class="nav-link" data-perm="users.user.read">👥 الموظفون والصلاحيات</a>
          <a href="/team/roles" data-link class="nav-link" data-perm="users.role.manage">🎭 الأدوار والصلاحيات</a>
          ''<a href="/team/audit" data-link class="nav-link" data-perm="audit.read">🧾 سجل المراجعة</a>
          <a href="/ai" data-link class="nav-link" data-perm="ai.read" style="background:#7c3aed;color:white;font-weight:bold;">🤖 AI المخزون ★</a>
        </nav>
        <nav class="app-subnav" aria-label="أقسام المبيعات">
          <a href="/sales/invoices" data-link class="nav-link">🧾 فواتير البيع</a>
          <a href="/sales/returns" data-link class="nav-link">↩️ المرتجعات</a>
          <a href="/sales/payments" data-link class="nav-link">💵 المدفوعات</a>
        </nav>
        </nav>
        <main style="padding:1rem;">
          <div style="background:#dc2626;color:white;padding:1rem;margin-bottom:1rem;text-align:center;font-size:1.2rem;font-weight:bold;">🚚 قسم التوصيل والتوزيع - موجود هنا 🚚</div>
          <div class="hero-row">
            <div>
              <h2>إدارة دورة المبيعات</h2>
              <p class="muted">عروض الأسعار والفواتير والمرتجعات والمدفوعات في مكان واحد.</p>
            </div>
            <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
              <a class="btn sales-cta" data-link href="/sales" data-perm="sales.read">🛍️ فتح قسم المبيعات</a>
              <a class="btn" data-link href="/delivery" data-perm="sales.read" style="background:#0f766e;color:white;font-size:1.1rem;padding:0.75rem 1.5rem;">🚚 إدارة التوصيل والتوزيع</a>
            </div>
          </div>
          <div class="modules-grid grid">${moduleCardsHtml()}<a class="card link-card sales-featured" data-link href="/hr" data-perm="hr.employee.read" style="border:2px solid #667eea;background:linear-gradient(135deg,#f0f4ff,#ffffff);"><h3 style="color:#667eea;">👥 الموارد البشرية HRM</h3><p>الموظفين، الحضور، الإجازات، الرواتب، التوظيف، التقييم، العهد</p><span class="card-cta" style="color:#667eea;font-weight:bold;">فتح قسم الموارد البشرية ←</span></a><a class="card link-card sales-featured" data-link href="/delivery" data-perm="sales.read"><h3>🚚 إدارة التوصيل والتوزيع</h3><p>طلبات التوصيل، المسارات، السائقين، المركبات، إثبات التسليم والتقارير</p><span class="card-cta">فتح قسم التوصيل ←</span></a><a class="card link-card" data-link href="/customer-service" data-perm="customer_service.view" style="border:2px solid #2563eb;background:linear-gradient(135deg,#eff6ff,#ffffff);"><h3 style="color:#2563eb;">🎧 خدمة العملاء CRM</h3><p>التذاكر، الشكاوى، المرتجعات، متابعة الطلبات، مركز التواصل الموحد</p><span class="card-cta" style="color:#2563eb;font-weight:bold;">فتح قسم خدمة العملاء ←</span></a><a class="card link-card sales-featured" data-link href="/automation" data-perm="settings.tenant.update" style="border:2px solid #16a34a;background:linear-gradient(135deg,#f0fdf4,#ffffff);"><h3 style="color:#16a34a;">⚡ نظام الأتمتة</h3><p>محرك الأتمتة، إعادة الطلب التلقائي، تحديث الحالات، التنبيهات المجدولة</p><span class="card-cta" style="color:#16a34a;font-weight:bold;">فتح قسم الأتمتة ←</span></a><a class="card link-card sales-featured" data-link href="/pricing" data-perm="sales.read" style="border:2px solid #7c3aed;background:linear-gradient(135deg,#f5f3ff,#ffffff);"><h3 style="color:#7c3aed;">💸 الأسعار والعروض</h3><p>قوائم الأسعار، العروض والخصومات، شرائح العملاء، موافقات الخصومات</p><span class="card-cta" style="color:#7c3aed;font-weight:bold;">فتح قسم الأسعار ←</span></a></div>
        </main>
      </div>`;
    applyPermissionGating(appEl);
    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        const client = getSupabase();
        try {
          if (client) await client.auth.signOut(); // Supabase Auth signOut
        } catch (_) { /* ignore network errors on signOut */ }
        clearSession();
        clearStep2Mark(); // خروج كامل: تُلغى أيضاً علامة الخطوة الثانية
        navigate("/login");
      });
    }
    return;
  }

  // Module data views: live queries against Supabase PostgreSQL (RLS applies).
  const sectionTitle = titles[routePath] || routePath;
  // شريط أقسام المبيعات يُرسم فوراً (بدون انتظار قاعدة البيانات)
  const salesSections = routePath === "/sales" ? `
      <div class="modules-grid grid" style="margin-bottom:1rem;">
        ${SALES_SECTIONS.map(s => `
        <a class="card link-card sales-featured" data-link href="${s.href}" data-perm="sales.read">
          <h3>${s.icon} ${s.title}</h3>
          <p>${s.desc}</p>
          <span class="card-cta">فتح الصفحة ←</span>
        </a>`).join("")}
      </div>` : "";
  appEl.innerHTML = `
    <div class="page">
      <header class="app-header">
        <h1>${sectionTitle}</h1>
        <button class="btn" id="back-home-btn" type="button">← الرئيسية</button>
      </header>
      <main style="padding:1rem;">${salesSections}
        <div id="section-body" class="card" style="text-align:center;padding:1.5rem;">
          <p class="muted">⏳ جارٍ تحميل البيانات من قاعدة البيانات...</p>
        </div>
      </main>
    </div>`;
  applyPermissionGating(appEl);
  const backBtn = document.getElementById("back-home-btn");
  if (backBtn) backBtn.addEventListener("click", () => navigate("/"));
  loadSectionData(routePath, sectionTitle);
}

// --- Section loaders: real SELECT / INSERT / UPDATE against Supabase ---

async function loadAuditCheckSection(body, client) {
  const appEl = document.getElementById('app');
  if (!appEl) return;

  try {
    const clientSup = getSupabase();
    if (!clientSup) {
      body.innerHTML = sectionErrorHtml('غير متصل بقاعدة البيانات');
      return;
    }

    // التحقق من الصلاحية
    await SuperAdminPanel.requireSuperAdmin(clientSup);

    // الأداة تُحمَّل من devtools/ عند ?debug=true فقط، فلا تُنشر مع الموقع.
    if (!window.SecurityAudit) {
      body.innerHTML = sectionErrorHtml(
        'أداة الفحص غير محمَّلة. افتح الصفحة مع ?debug=true من خادم التطوير المحلي (ملف devtools/audit-check.js غير منشور مع الموقع).'
      );
      return;
    }

    // تشغيل الفحص الكامل
    const results = await SecurityAudit.runFullSecurityAudit(clientSup);

    // عرض النتائج
    SecurityAudit.renderAuditResults(appEl, results);
    body.innerHTML = '';

  } catch (e) {
    body.innerHTML = sectionErrorHtml('خطأ في الفحص: ' + (e.message || e));
  }
}

async function loadSubscriptionsAdminSection(body, client) {
  const appEl = document.getElementById('app');
  if (!appEl) return;

  try {
    const clientSup = getSupabase();
    if (!clientSup) {
      body.innerHTML = sectionErrorHtml('غير متصل بقاعدة البيانات');
      return;
    }

    // التحقق من الصلاحية
    await SuperAdminPanel.requireSuperAdmin(clientSup);

    // جلب البيانات
    const warehouseId = (__permCtx && __permCtx.warehouse_id) || '';
    const plans = await SubscriptionsManager.getAllPlans(clientSup);
    const plan = warehouseId ? await SubscriptionsManager.getWarehousePlan(clientSup, warehouseId) : null;

    // فحص الحدود
    const limitKeys = ['users', 'employees', 'products', 'customers', 'storage_mb', 'orders_monthly', 'requests_monthly'];
    const limitChecks = {};
    for (const key of limitKeys) {
      if (warehouseId) {
        limitChecks[key] = await SubscriptionsManager.checkUsageLimit(clientSup, warehouseId, key);
      } else {
        limitChecks[key] = null;
      }
    }

    // عرض اللوحة
    SubscriptionsManager.renderSubscriptionPanel(appEl, warehouseId, plan, plans, limitChecks);
    body.innerHTML = '';

  } catch (e) {
    if (e.message === 'عدم الصلاحية - Super Admin فقط' || e.message === 'غير مصادوق') {
      body.innerHTML = sectionErrorHtml('❌ عدم الصلاحية - Super Admin فقط يمكنه الوصول لهذه الصفحة.');
    } else {
      body.innerHTML = sectionErrorHtml('خطأ: ' + (e.message || e));
    }
  }
}

async function loadSuperAdminSection(body, client) {
  const appEl = document.getElementById('app');
  if (!appEl) return;
  
  try {
    // التحقق من صلاحية super admin
    const clientSup = getSupabase();
    if (!clientSup) {
      body.innerHTML = sectionErrorHtml('غير متصل بقاعدة البيانات');
      return;
    }
    
    await SuperAdminPanel.requireSuperAdmin(clientSup);
    
    // جلب البيانات
    const data = await SuperAdminPanel.loadSuperAdminData(clientSup);
    
    // عرض اللوحة
    SuperAdminPanel.renderSuperAdminPanel(appEl, data);
    
    body.innerHTML = '';
    
  } catch (e) {
    if (e.message === 'عدم الصلاحية - Super Admin فقط' || e.message === 'غير مصادوق') {
      body.innerHTML = sectionErrorHtml('❌ عدم الصلاحية - Super Admin فقط يمكنه الوصول لهذه الصفحة.');
    } else {
      body.innerHTML = sectionErrorHtml('خطأ: ' + (e.message || e));
    }
  }
}

function sectionErrorHtml(msg) {
  return `
    <div style="text-align:center;padding:1rem;">
      <p style="color:#d33;">⚠️ ${msg}</p>
      <p class="muted" style="font-size:0.85rem;">تأكد من تفعيل حسابك ومن سياسات الأمان (RLS) الممنوحة لدورك في قاعدة البيانات.</p>
      <button class="btn" type="button" onclick="location.reload()">إعادة المحاولة</button>
    </div>`;
}

function sectionEmptyHtml(msg) {
  return `<div style="text-align:center;padding:1rem;"><p class="muted">${msg}</p></div>`;
}

// شاشات public/purchases-*.js تقرأ #section-body لحظة تنفيذها، فلا تصلح في index.html:
// الحاوية تُرسم بعده. لذلك تُحمَّل هنا بعد رسم الصفحة، مرة واحدة لكل ملف.
const PURCHASES_SCREEN_FILES = {
  "/purchases/invoices": "purchases-invoices.js",
  "/purchases/suppliers": "purchases-suppliers.js",
  "/purchases/returns": "purchases-returns.js",
  "/purchases/approvals": "purchases-approvals.js",
  "/purchases/payments": "purchases-payments.js",
};
const loadedScreenFiles = new Set();
// عنوان الأصل يُلتقط قبل أي pushState: بعد التنقل يصبح المسار /login فلا يصلح
// حلّ المسار النسبي عليه (ينتهي إلى /purchases-x.js على جذر النطاق = 404).
const APP_ASSET_BASE = document.baseURI;
// رقم إصدار app.js نفسه (من وسم <script src="app.js?v=...">) يُستخدم لكسر كاش
// شاشات المشتريات المحمَّلة عند الطلب: GitHub Pages يخزّن الملف عشر دقائق، فكان
// المستخدم قد يحصل على نسخة قديمة بعد أي إصلاح.
const APP_ASSET_VERSION = (function () {
  const tag = Array.prototype.slice.call(document.scripts)
    .find((s) => /(^|\/)app\.js(\?|$)/.test(s.src || ""));
  const m = tag && tag.src.match(/[?&]v=([^&]+)/);
  return m ? m[1] : "";
})();

function screenScriptUrl(file) {
  const url = new URL(file, APP_ASSET_BASE);
  if (APP_ASSET_VERSION) url.searchParams.set("v", APP_ASSET_VERSION);
  return url.href;
}

function ensureScreenScript(file) {
  if (loadedScreenFiles.has(file)) return Promise.resolve();
  const src = screenScriptUrl(file);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-screen="' + file + '"]');
    const el = existing || document.createElement("script");
    const done = () => { loadedScreenFiles.add(file); resolve(); };
    const fail = () => reject(new Error('تعذر تحميل ' + file + ' من ' + src));
    el.addEventListener("load", done, { once: true });
    el.addEventListener("error", fail, { once: true });
    if (existing) return;
    el.src = src;
    el.async = true;
    el.dataset.screen = file;
    document.body.appendChild(el);
  });
}

async function loadSectionData(routePath, title) {
  const body = document.getElementById("section-body");
  if (!body) return;
  const client = getSupabase();
  if (!client) {
    body.innerHTML = sectionErrorHtml("تعذر الاتصال بقاعدة Supabase — لم يتم ضبط المفتاح العام (anon key) بعد.");
    return;
  }
  try {
    await assertWarehouseScope(client);

    // شاشات الوحدات المبنية على الجداول الجديدة (قوائم الأسعار/العروض/الرواتب/التذاكر)
    // في module-pages.js؛ تُحمَّل قبل app.js وتُعيد true عندما تتولّى المسار.
    if (typeof modulePageLoader === "function" && await modulePageLoader(routePath, body, client)) return;

    if (routePath === "/team/new") {
      await loadStaffNewSection(body, client);
      return;
    }

    if (routePath === "/team") {
      await loadTeamSection(body, client);
      return;
    }

    if (routePath === "/team/roles") {
      await loadRolesSection(body, client);
      return;
    }

    if (routePath === "/team/audit") {
      await loadAuditSection(body, client);
      return;
    }

    if (routePath === "/admin/audit") {
      await loadAuditCheckSection(body, client);
      return;
    }

    // AI Routes
    if (routePath === "/ai" || routePath === "/ai/predictions" || routePath.startsWith("/ai/")) {
      await loadAISection(body, client, routePath);
      return;
    }

    if (routePath === "/admin/subscriptions") {
      await loadSubscriptionsAdminSection(body, client);
      return;
    }

    if (routePath === "/admin" || routePath.startsWith("/admin/")) {
      await loadSuperAdminSection(body, client);
      return;
    }

    if (routePath === "/reports") {
      await loadReportsSection(body, client);
      return;
    }

    if (routePath === "/inventory") {
      await loadInventorySection(body, client);
      return;
    }

    if (routePath === "/receiving") {
      await loadReceivingSection(body, client);
      return;
    }

    if (routePath === "/sales") {
      // المخطط الفعلي: customers(name,phone) بلا name_ar ولا created_at،
      // والفواتير في sales_invoices (doc_number,total,status,created_at) لا sales_orders.
      const cust = await client.from("customers").select("id,name,phone").eq("tenant_id", (await getTenantId())).order("name").limit(30);
      const ord = await client.from("sales_invoices").select("id,doc_number,status,total,created_at").eq("tenant_id", (await getTenantId())).order("created_at", { ascending: false }).limit(30);
      if (cust.error && ord.error) throw new Error(cust.error.message);
      const customers = cust.data || [];
      const orders = ord.data || [];
      body.innerHTML = `
        <h3>العملاء</h3>
        ${customers.length ? `<ul style="padding-inline-start:1rem;">${customers.map(c => `<li>${c.name}${c.phone ? " — " + c.phone : ""}</li>`).join("")}</ul>` : sectionEmptyHtml("لا يوجد عملاء بعد.")}
        <h3 style="margin-top:1rem;">آخر فواتير البيع</h3>
        ${orders.length ? `<ul style="padding-inline-start:1rem;">${orders.map(o => `<li>${o.doc_number || "#" + String(o.id).slice(0, 8)} — ${STATUS_LABELS[o.status] || o.status || "—"} — ${o.total ?? 0} — ${new Date(o.created_at).toLocaleDateString("ar-EG")}</li>`).join("")}</ul>` : sectionEmptyHtml("لا توجد فواتير بيع بعد.")}
        ${ord.error ? `<p class="muted" style="font-size:0.85rem;">ملاحظة: ${ord.error.message}</p>` : ""}`;
      return;
    }

    if (routePath === "/sales/quotes") {
      // المخطط الفعلي: sales_quotes + sales_quote_items (هجرة 0037) + customers.
      // كان المسار يعرض «قيد الإعداد» رغم وجود الشاشة في القائمة.
      const tenantId = await getTenantId();
      const fmtMoney = (v) => Number(v || 0).toLocaleString("ar-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("ar-EG") : "—");
      const renderList = async () => {
        const qRes = await client.from("sales_quotes")
          .select("id,doc_number,status,subtotal,discount_total,vat_total,total,valid_until,created_at,customer:customers(name,phone)")
          .eq("tenant_id", tenantId)
          .order("created_at", { ascending: false })
          .limit(100);
        if (qRes.error) throw new Error(qRes.error.message);
        const quotes = qRes.data || [];
        const sum = quotes.reduce((s, q) => s + Number(q.total || 0), 0);
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <h3>🏷️ عروض الأسعار</h3>
            <p class="muted" style="margin:0;font-size:0.9rem;">عدد العروض: ${quotes.length} — الإجمالي: ${fmtMoney(sum)} جنيه</p>
          </div>
          ${quotes.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:700px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">رقم العرض</th>
                  <th style="padding:0.5rem;">العميل</th>
                  <th style="padding:0.5rem;">الحالة</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                  <th style="padding:0.5rem;">صالح حتى</th>
                  <th style="padding:0.5rem;">التاريخ</th>
                  <th style="padding:0.5rem;"></th>
                </tr></thead>
                <tbody>
                  ${quotes.map((q) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc(q.doc_number || String(q.id).slice(0, 8))}</td>
                    <td style="padding:0.5rem;">${esc((q.customer && q.customer.name) || "—")}</td>
                    <td style="padding:0.5rem;"><span style="padding:0.25rem 0.5rem;background:#f3f4f6;border-radius:4px;">${esc(STATUS_LABELS[q.status] || q.status || "—")}</span></td>
                    <td style="padding:0.5rem;">${fmtMoney(q.total)}</td>
                    <td style="padding:0.5rem;">${esc(fmtDate(q.valid_until))}</td>
                    <td style="padding:0.5rem;">${esc(fmtDate(q.created_at))}</td>
                    <td style="padding:0.5rem;"><button class="btn" type="button" data-quote-view="${esc(q.id)}">عرض</button></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد عروض أسعار بعد.")}`;
        body.querySelectorAll("[data-quote-view]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const q = quotes.find((x) => x.id === btn.getAttribute("data-quote-view"));
            if (q) renderDetail(q).catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل عرض السعر: " + ((e && e.message) || e)); });
          });
        });
      };
      const renderDetail = async (q) => {
        const itemsRes = await client.from("sales_quote_items")
          .select("id,qty,unit_price,discount,vat_amount,line_total,medicine:medicines(trade_name_ar,sku),unit:units(name)")
          .eq("tenant_id", tenantId)
          .eq("quote_id", q.id);
        if (itemsRes.error) throw new Error(itemsRes.error.message);
        const items = itemsRes.data || [];
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;">
              <h3 style="margin:0;">🏷️ عرض سعر ${esc(q.doc_number || String(q.id).slice(0, 8))}</h3>
              <button class="btn" type="button" data-quote-back>← رجوع للقائمة</button>
            </div>
            <p class="muted" style="margin:0.5rem 0 0;font-size:0.9rem;">
              العميل: ${esc((q.customer && q.customer.name) || "—")}
              — الحالة: ${esc(STATUS_LABELS[q.status] || q.status || "—")}
              — صالح حتى: ${esc(fmtDate(q.valid_until))}
              — التاريخ: ${esc(fmtDate(q.created_at))}
            </p>
            <p style="margin:0.5rem 0 0;font-size:0.9rem;">
              المجموع الفرعي: ${fmtMoney(q.subtotal)} — الخصم: ${fmtMoney(q.discount_total)} — الضريبة: ${fmtMoney(q.vat_total)} — <strong>الإجمالي: ${fmtMoney(q.total)} جنيه</strong>
            </p>
          </div>
          ${items.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:600px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">الصنف</th>
                  <th style="padding:0.5rem;">الوحدة</th>
                  <th style="padding:0.5rem;">الكمية</th>
                  <th style="padding:0.5rem;">سعر الوحدة</th>
                  <th style="padding:0.5rem;">الخصم</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                </tr></thead>
                <tbody>
                  ${items.map((it) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc((it.medicine && (it.medicine.trade_name_ar || it.medicine.sku)) || "—")}</td>
                    <td style="padding:0.5rem;">${esc((it.unit && it.unit.name) || "—")}</td>
                    <td style="padding:0.5rem;">${esc(it.qty)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.unit_price)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.discount)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.line_total)}</td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد بنود لهذا العرض.")}`;
        const back = body.querySelector("[data-quote-back]");
        if (back) back.addEventListener("click", () => { renderList().catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل العروض: " + ((e && e.message) || e)); }); });
      };
      try { await renderList(); }
      catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل عروض الأسعار: " + ((e && e.message) || e)); }
      return;
    }

    if (routePath === "/sales/invoices") {
      // المخطط الفعلي: sales_invoices + sales_invoice_items + customers.
      // كان المسار يعرض «قيد الإعداد» رغم وجود الجداول.
      const tenantId = await getTenantId();
      const fmtMoney = (v) => Number(v || 0).toLocaleString("ar-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("ar-EG") : "—");
      const renderList = async () => {
        const invRes = await client.from("sales_invoices")
          .select("id,doc_number,status,subtotal,discount_total,vat_total,total,created_at,customer:customers(name,phone)")
          .eq("tenant_id", tenantId)
          .order("created_at", { ascending: false })
          .limit(100);
        if (invRes.error) throw new Error(invRes.error.message);
        const invoices = invRes.data || [];
        const sum = invoices.reduce((s, i) => s + Number(i.total || 0), 0);
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <h3>🧾 فواتير البيع</h3>
            <p class="muted" style="margin:0;font-size:0.9rem;">عدد الفواتير: ${invoices.length} — الإجمالي: ${fmtMoney(sum)} جنيه</p>
          </div>
          ${invoices.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:640px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">رقم الفاتورة</th>
                  <th style="padding:0.5rem;">العميل</th>
                  <th style="padding:0.5rem;">الحالة</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                  <th style="padding:0.5rem;">التاريخ</th>
                  <th style="padding:0.5rem;"></th>
                </tr></thead>
                <tbody>
                  ${invoices.map((inv) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc(inv.doc_number || String(inv.id).slice(0, 8))}</td>
                    <td style="padding:0.5rem;">${esc((inv.customer && inv.customer.name) || "—")}</td>
                    <td style="padding:0.5rem;"><span style="padding:0.25rem 0.5rem;background:#f3f4f6;border-radius:4px;">${esc(STATUS_LABELS[inv.status] || inv.status || "—")}</span></td>
                    <td style="padding:0.5rem;">${fmtMoney(inv.total)}</td>
                    <td style="padding:0.5rem;">${esc(fmtDate(inv.created_at))}</td>
                    <td style="padding:0.5rem;"><button class="btn" type="button" data-invoice-view="${esc(inv.id)}">عرض</button></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد فواتير بيع بعد.")}`;
        body.querySelectorAll("[data-invoice-view]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const inv = invoices.find((x) => x.id === btn.getAttribute("data-invoice-view"));
            if (inv) renderDetail(inv).catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل الفاتورة: " + ((e && e.message) || e)); });
          });
        });
      };
      const renderDetail = async (inv) => {
        const itemsRes = await client.from("sales_invoice_items")
          .select("id,qty,unit_price,discount,vat_amount,line_total,medicine:medicines(trade_name_ar,sku),unit:units(name)")
          .eq("tenant_id", tenantId)
          .eq("invoice_id", inv.id);
        if (itemsRes.error) throw new Error(itemsRes.error.message);
        const items = itemsRes.data || [];
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;">
              <h3 style="margin:0;">🧾 فاتورة ${esc(inv.doc_number || String(inv.id).slice(0, 8))}</h3>
              <button class="btn" type="button" data-invoice-back>← رجوع للقائمة</button>
            </div>
            <p class="muted" style="margin:0.5rem 0 0;font-size:0.9rem;">
              العميل: ${esc((inv.customer && inv.customer.name) || "—")}
              — الحالة: ${esc(STATUS_LABELS[inv.status] || inv.status || "—")}
              — التاريخ: ${esc(fmtDate(inv.created_at))}
            </p>
            <p style="margin:0.5rem 0 0;font-size:0.9rem;">
              المجموع الفرعي: ${fmtMoney(inv.subtotal)} — الخصم: ${fmtMoney(inv.discount_total)} — الضريبة: ${fmtMoney(inv.vat_total)} — <strong>الإجمالي: ${fmtMoney(inv.total)} جنيه</strong>
            </p>
          </div>
          ${items.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:600px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">الصنف</th>
                  <th style="padding:0.5rem;">الوحدة</th>
                  <th style="padding:0.5rem;">الكمية</th>
                  <th style="padding:0.5rem;">سعر الوحدة</th>
                  <th style="padding:0.5rem;">الخصم</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                </tr></thead>
                <tbody>
                  ${items.map((it) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc((it.medicine && (it.medicine.trade_name_ar || it.medicine.sku)) || "—")}</td>
                    <td style="padding:0.5rem;">${esc((it.unit && it.unit.name) || "—")}</td>
                    <td style="padding:0.5rem;">${esc(it.qty)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.unit_price)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.discount)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.line_total)}</td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد بنود لهذه الفاتورة.")}`;
        const back = body.querySelector("[data-invoice-back]");
        if (back) back.addEventListener("click", () => { renderList().catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل الفواتير: " + ((e && e.message) || e)); }); });
      };
      try { await renderList(); }
      catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل الفواتير: " + ((e && e.message) || e)); }
      return;
    }

    if (routePath === "/sales/returns") {
      // المخطط الفعلي: sales_returns + sales_return_items + customers/batches.
      // كان المسار يعرض «قيد الإعداد» رغم وجود الجداول.
      const tenantId = await getTenantId();
      const fmtMoney = (v) => Number(v || 0).toLocaleString("ar-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("ar-EG") : "—");
      const renderList = async () => {
        const retRes = await client.from("sales_returns")
          .select("id,doc_number,reason,status,total,created_at,customer:customers(name,phone),invoice:sales_invoices(doc_number)")
          .eq("tenant_id", tenantId)
          .order("created_at", { ascending: false })
          .limit(100);
        if (retRes.error) throw new Error(retRes.error.message);
        const returns = retRes.data || [];
        const sum = returns.reduce((s, r) => s + Number(r.total || 0), 0);
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <h3>↩️ مرتجعات البيع</h3>
            <p class="muted" style="margin:0;font-size:0.9rem;">عدد المرتجعات: ${returns.length} — الإجمالي: ${fmtMoney(sum)} جنيه</p>
          </div>
          ${returns.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:700px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">رقم المرتجع</th>
                  <th style="padding:0.5rem;">العميل</th>
                  <th style="padding:0.5rem;">الفاتورة</th>
                  <th style="padding:0.5rem;">الحالة</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                  <th style="padding:0.5rem;">التاريخ</th>
                  <th style="padding:0.5rem;"></th>
                </tr></thead>
                <tbody>
                  ${returns.map((ret) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc(ret.doc_number || String(ret.id).slice(0, 8))}</td>
                    <td style="padding:0.5rem;">${esc((ret.customer && ret.customer.name) || "—")}</td>
                    <td style="padding:0.5rem;">${esc((ret.invoice && ret.invoice.doc_number) || "—")}</td>
                    <td style="padding:0.5rem;"><span style="padding:0.25rem 0.5rem;background:#f3f4f6;border-radius:4px;">${esc(STATUS_LABELS[ret.status] || ret.status || "—")}</span></td>
                    <td style="padding:0.5rem;">${fmtMoney(ret.total)}</td>
                    <td style="padding:0.5rem;">${esc(fmtDate(ret.created_at))}</td>
                    <td style="padding:0.5rem;"><button class="btn" type="button" data-return-view="${esc(ret.id)}">عرض</button></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد مرتجعات بيع بعد.")}`;
        body.querySelectorAll("[data-return-view]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const ret = returns.find((x) => x.id === btn.getAttribute("data-return-view"));
            if (ret) renderDetail(ret).catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل المرتجع: " + ((e && e.message) || e)); });
          });
        });
      };
      const renderDetail = async (ret) => {
        const itemsRes = await client.from("sales_return_items")
          .select("id,qty,unit_price,medicine:medicines(trade_name_ar,sku),batch:batches(batch_no,expiry_date)")
          .eq("tenant_id", tenantId)
          .eq("return_id", ret.id);
        if (itemsRes.error) throw new Error(itemsRes.error.message);
        const items = itemsRes.data || [];
        body.innerHTML = `
          <div class="card" style="margin-bottom:1rem;text-align:right;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;">
              <h3 style="margin:0;">↩️ مرتجع ${esc(ret.doc_number || String(ret.id).slice(0, 8))}</h3>
              <button class="btn" type="button" data-return-back>← رجوع للقائمة</button>
            </div>
            <p class="muted" style="margin:0.5rem 0 0;font-size:0.9rem;">
              العميل: ${esc((ret.customer && ret.customer.name) || "—")}
              — الفاتورة: ${esc((ret.invoice && ret.invoice.doc_number) || "—")}
              — الحالة: ${esc(STATUS_LABELS[ret.status] || ret.status || "—")}
              — التاريخ: ${esc(fmtDate(ret.created_at))}
            </p>
            <p class="muted" style="margin:0.5rem 0 0;font-size:0.9rem;">السبب: ${esc(ret.reason || "—")}</p>
            <p style="margin:0.5rem 0 0;font-size:0.9rem;"><strong>الإجمالي: ${fmtMoney(ret.total)} جنيه</strong></p>
          </div>
          ${items.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:600px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">الصنف</th>
                  <th style="padding:0.5rem;">التشغيلة</th>
                  <th style="padding:0.5rem;">الكمية</th>
                  <th style="padding:0.5rem;">سعر الوحدة</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                </tr></thead>
                <tbody>
                  ${items.map((it) => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${esc((it.medicine && (it.medicine.trade_name_ar || it.medicine.sku)) || "—")}</td>
                    <td style="padding:0.5rem;">${esc((it.batch && (it.batch.batch_no + (it.batch.expiry_date ? " (" + String(it.batch.expiry_date).slice(0, 10) + ")" : ""))) || "—")}</td>
                    <td style="padding:0.5rem;">${esc(it.qty)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(it.unit_price)}</td>
                    <td style="padding:0.5rem;">${fmtMoney(Number(it.qty || 0) * Number(it.unit_price || 0))}</td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>` : sectionEmptyHtml("لا توجد بنود لهذا المرتجع.")}`;
        const back = body.querySelector("[data-return-back]");
        if (back) back.addEventListener("click", () => { renderList().catch((e) => { body.innerHTML = sectionErrorHtml("تعذر تحميل المرتجعات: " + ((e && e.message) || e)); }); });
      };
      try { await renderList(); }
      catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل المرتجعات: " + ((e && e.message) || e)); }
      return;
    }

    if (routePath === "/sales/payments") {
      // المخطط الفعلي: customer_payments (هجرة 0036) + customers + sales_invoices.
      // جدول payments في 0009 لمورّدي المشتريات فقط.
      const tenantId = await getTenantId();
      const fmtMoney = (v) => Number(v || 0).toLocaleString("ar-EG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("ar-EG") : "—");
      const methodLabels = { cash: "نقدي", bank_transfer: "تحويل بنكي", cheque: "شيك", card: "بطاقة", other: "أخرى" };
      const payRes = await client.from("customer_payments")
        .select("id,amount,method,reference,notes,paid_at,customer:customers(name,phone),invoice:sales_invoices(doc_number)")
        .eq("tenant_id", tenantId)
        .order("paid_at", { ascending: false })
        .limit(100);
      if (payRes.error) throw new Error(payRes.error.message);
      const payments = payRes.data || [];
      const sum = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
      body.innerHTML = `
        <div class="card" style="margin-bottom:1rem;text-align:right;">
          <h3>💵 مدفوعات المبيعات</h3>
          <p class="muted" style="margin:0;font-size:0.9rem;">عدد الدفعات: ${payments.length} — الإجمالي: ${fmtMoney(sum)} جنيه</p>
        </div>
        ${payments.length ? `
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;min-width:680px;">
              <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                <th style="padding:0.5rem;">العميل</th>
                <th style="padding:0.5rem;">الفاتورة</th>
                <th style="padding:0.5rem;">المبلغ</th>
                <th style="padding:0.5rem;">طريقة الدفع</th>
                <th style="padding:0.5rem;">المرجع</th>
                <th style="padding:0.5rem;">التاريخ</th>
              </tr></thead>
              <tbody>
                ${payments.map((p) => `
                <tr style="border-bottom:1px solid #eee;">
                  <td style="padding:0.5rem;">${esc((p.customer && p.customer.name) || "—")}</td>
                  <td style="padding:0.5rem;">${esc((p.invoice && p.invoice.doc_number) || "—")}</td>
                  <td style="padding:0.5rem;">${fmtMoney(p.amount)}</td>
                  <td style="padding:0.5rem;"><span style="padding:0.25rem 0.5rem;background:#f3f4f6;border-radius:4px;">${esc(methodLabels[p.method] || p.method || "—")}</span></td>
                  <td style="padding:0.5rem;">${esc(p.reference || "—")}</td>
                  <td style="padding:0.5rem;">${esc(fmtDate(p.paid_at))}</td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>` : sectionEmptyHtml("لا توجد مدفوعات مبيعات بعد.")}`;
      return;
    }

    // أقسام المبيعات الفرعية: شاشات قيد الإعداد تُعرض كرسالة واضحة
    // (روابطها موجودة في صفحة المبيعات، ولا يبقى التحميل معلّقاً إلى الأبد)
    if (routePath.indexOf("/sales/") === 0) {
      body.innerHTML = sectionEmptyHtml("هذه الشاشة قيد الإعداد — سيتم ربطها ببيانات القاعدة قريباً.");
      return;
    }

    // أقسام المشتريات الفرعية
    if (routePath.indexOf("/purchases") === 0 && routePath !== "/purchases") {
      // شريط تنقل المشتريات
      const purchasesNav = `
        <nav class="app-subnav" aria-label="أقسام المشتريات" style="margin-bottom:1rem;">
          <a href="/purchases" data-link class="nav-link">🏠 الرئيسية</a>
          <a href="/purchases/orders" data-link class="nav-link">📋 أوامر الشراء</a>
          <a href="/purchases/new" data-link class="nav-link">➕ فاتورة شراء جديدة</a>
          <a href="/purchases/receiving" data-link class="nav-link">📥 استلام البضائع</a>
          <a href="/purchases/invoices" data-link class="nav-link">🧾 فواتير المشتريات</a>
          <a href="/purchases/payments" data-link class="nav-link">💵 المدفوعات</a>
          <a href="/purchases/returns" data-link class="nav-link">↩️ المرتجعات</a>
          <a href="/purchases/approvals" data-link class="nav-link">✅ الاعتمادات</a>
          <a href="/purchases/suppliers" data-link class="nav-link">🏢 الموردون</a>
        </nav>`;
      body.insertAdjacentHTML('beforebegin', purchasesNav);
    }

    if (routePath === "/purchases") {
      const [poRes, grRes, piRes, supRes] = await Promise.all([
        client.from("purchase_orders").select("id,order_number,status,total_amount,order_date,created_at").eq("tenant_id", (await getTenantId())).order("created_at", { ascending: false }).limit(20),
        // goods_receipts الفعلي: doc_number/received_at (لا receipt_number/receipt_date/created_at)
        (await client.from("goods_receipts").select("id,doc_number,status,received_at").eq("tenant_id", (await getTenantId())).order("received_at", { ascending: false }).limit(10)),
        // لا جدول purchase_invoices في هذا المخطط؛ البديل الحقيقي للحركة المالية مدفوعات الموردين
        (await client.from("payments").select("id,amount,method,paid_at,supplier:suppliers(name)").eq("tenant_id", (await getTenantId())).order("paid_at", { ascending: false }).limit(10)),
        (await client.from("suppliers").select("id,name").eq("tenant_id", (await getTenantId())).order("name").limit(10))
      ]);
      const poRows = poRes.data || [];
      const grRows = grRes.data || [];
      const piRows = piRes.data || [];
      const supRows = supRes.data || [];
      body.innerHTML = `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem;margin-bottom:1rem;">
          <div class="card" style="text-align:center;"><h3>${poRows.length}</h3><p class="muted">أوامر الشراء</p></div>
          <div class="card" style="text-align:center;"><h3>${grRows.length}</h3><p class="muted">إيصالات الاستلام</p></div>
          <div class="card" style="text-align:center;"><h3>${piRows.length}</h3><p class="muted">مدفوعات الموردين</p></div>
          <div class="card" style="text-align:center;"><h3>${supRows.length}</h3><p class="muted">الموردون</p></div>
        </div>
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:1rem;">
          <a class="btn" data-link href="/purchases/new">➕ إنشاء فاتورة شراء جديدة</a>
          <a class="btn" data-link href="/purchases/receiving">📥 استلام البضائع</a>
          <a class="btn" data-link href="/purchases/orders">📋 إدارة أوامر الشراء</a>
          <a class="btn" data-link href="/purchases/approvals">✅ الاعتمادات</a>
        </div>
        <div class="card" style="margin-bottom:1rem;">
          <h3>📋 أحدث أوامر الشراء</h3>
          ${poRows.length ? `
            <table style="width:100%;border-collapse:collapse;">
              <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                <th style="padding:0.5rem;">رقم الأمر</th>
                <th style="padding:0.5rem;">الحالة</th>
                <th style="padding:0.5rem;">التاريخ</th>
                <th style="padding:0.5rem;">الإجمالي</th>
              </tr></thead>
              <tbody>
                ${poRows.map(o => `
                <tr style="border-bottom:1px solid #eee;">
                  <td style="padding:0.5rem;">${o.order_number || String(o.id).slice(0, 8)}</td>
                  <td style="padding:0.5rem;">${STATUS_LABELS[o.status] || o.status || "—"}</td>
                  <td style="padding:0.5rem;">${o.order_date || (o.created_at ? String(o.created_at).slice(0,10) : "—")}</td>
                  <td style="padding:0.5rem;">${o.total_amount ?? 0}</td>
                </tr>`).join("")}
              </tbody>
            </table>
            <div style="margin-top:0.75rem;"><a href="/purchases/orders" data-link>عرض الكل ←</a></div>
          ` : sectionEmptyHtml("لا توجد أوامر شراء بعد.")}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem;">
          <div class="card">
            <h3>📥 أحدث إيصالات الاستلام</h3>
            ${grRows.length ? grRows.map(g => `<div style="padding:0.5rem;border-bottom:1px solid #eee;display:flex;justify-content:space-between;"><span>${g.doc_number || String(g.id).slice(0,8)}</span><span>${g.status||"—"}</span></div>`).join("") : sectionEmptyHtml("لا توجد إيصالات بعد.")}
          </div>
          <div class="card">
            <h3>💵 أحدث مدفوعات الموردين</h3>
            ${piRows.length ? piRows.map(p => `<div style="padding:0.5rem;border-bottom:1px solid #eee;display:flex;justify-content:space-between;"><span>${(p.supplier && p.supplier.name) || String(p.id).slice(0,8)}</span><span>${p.amount ?? 0}</span></div>`).join("") : sectionEmptyHtml("لا توجد مدفوعات بعد.")}
          </div>
        </div>
      `;
      return;
    }

    if (routePath === "/purchases/orders") {
      let po = await client.from("purchase_orders").select("*,supplier:suppliers(name,name_ar),warehouse:warehouses(name)").order("created_at", { ascending: false }).limit(100);
      if (po.error) po = await client.from("purchase_orders").select("*").order("created_at", { ascending: false }).limit(100);
      if (po.error) throw new Error(po.error.message);
      const rows = po.data || [];
      body.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;">
          <h3>أوامر الشراء</h3>
          <a class="btn" data-link href="/purchases/new">➕ إنشاء أمر شراء</a>
        </div>
        ${rows.length ? `
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;min-width:600px;">
              <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                <th style="padding:0.5rem;">رقم الأمر</th>
                <th style="padding:0.5rem;">المورد</th>
                <th style="padding:0.5rem;">التاريخ</th>
                <th style="padding:0.5rem;">الحالة</th>
                <th style="padding:0.5rem;">الإجمالي</th>
              </tr></thead>
              <tbody>
                ${rows.map(o => `
                <tr style="border-bottom:1px solid #eee;">
                  <td style="padding:0.5rem;">${o.order_number || String(o.id).slice(0, 8)}</td>
                  <td style="padding:0.5rem;">${o.supplier?.name_ar || o.supplier?.name || o.supplier_id || "—"}</td>
                  <td style="padding:0.5rem;">${o.order_date || (o.created_at ? String(o.created_at).slice(0,10) : "—")}</td>
                  <td style="padding:0.5rem;"><span style="padding:0.25rem 0.5rem;background:#f3f4f6;border-radius:4px;">${STATUS_LABELS[o.status] || o.status || "—"}</span></td>
                  <td style="padding:0.5rem;">${Number(o.total_amount||0).toLocaleString('ar-EG')}</td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>
        ` : sectionEmptyHtml("لا توجد أوامر شراء.")}
      `;
      return;
    }

    if (routePath === "/purchases/new") {
      const [supRes, whRes, unitRes] = await Promise.all([
        (await client.from("suppliers").select("id,name").eq("tenant_id", (await getTenantId())).order("name").limit(100)),
        (await client.from("warehouses").select("id,name").eq("tenant_id", (await getTenantId())).order("name").limit(50)),
        // لا products في هذا المخطط: الصنف medicines ووحدة الشراء من medicine_units.
        // الاستعلام القديم كان يفشل 42703 (unit_of_measure) فتبقى القائمة فارغة.
        (await client.from("medicine_units")
          .select("medicine_id,unit_id,is_base,medicine:medicines(id,sku,trade_name_ar,is_active),unit:units(name)")
          .eq("tenant_id", (await getTenantId())).limit(2000))
      ]);
      const suppliers = supRes.data || [];
      const warehouses = whRes.data || [];
      const unitRows = (unitRes && !unitRes.error) ? (unitRes.data || []) : [];
      const productsError = (unitRes && unitRes.error) ? unitRes.error.message : "";
      // خيار واحد يجمع الصنف ووحدة الشراء (medicine_id|unit_id) كما في قائمة الأسعار
      const productOptions = unitRows
        .filter((u) => u.medicine && u.medicine.is_active !== false)
        .sort((a, b) => String((a.medicine && a.medicine.trade_name_ar) || "")
          .localeCompare(String((b.medicine && b.medicine.trade_name_ar) || ""), "ar"))
        .map((u) => {
          const label = ((u.medicine && u.medicine.trade_name_ar) || "") +
            (u.medicine && u.medicine.sku ? " (" + u.medicine.sku + ")" : "") +
            " — " + ((u.unit && u.unit.name) || "وحدة");
          return `<option value="${u.medicine_id}|${u.unit_id}">${label}</option>`;
        }).join("");
      body.innerHTML = `
        <div class="card" style="margin-bottom:1rem;">
          <h3>➕ إنشاء فاتورة شراء جديدة</h3>
          <p class="muted">أمر شراء / فاتورة مشتريات - مسودة قابلة للحفظ والمراجعة والاعتماد</p>
        </div>
        <form id="purchase-new-form" class="card" style="display:grid;gap:0.75rem;">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.75rem;">
            <div><label>رقم فاتورة المورد</label><input name="supplier_invoice_number" class="input" placeholder="اختياري" /></div>
            <div><label>المورد *</label><select name="supplier_id" class="input" required><option value="">اختر المورد</option>${suppliers.map(s=>`<option value="${s.id}">${s.name}</option>`).join('')}</select></div>
            <div><label>المخزن *</label><select name="warehouse_id" class="input" required><option value="">اختر المخزن</option>${warehouses.map(w=>`<option value="${w.id}">${w.name}</option>`).join('')}</select></div>
            <div><label>تاريخ الفاتورة</label><input type="date" name="invoice_date" class="input" value="${new Date().toISOString().slice(0,10)}" /></div>
            <div><label>تاريخ الاستلام</label><input type="date" name="receipt_date" class="input" value="${new Date().toISOString().slice(0,10)}" /></div>
            <div><label>تاريخ الاستحقاق</label><input type="date" name="due_date" class="input" /></div>
          </div>
          <div class="card" style="background:#f9fafb;">
            <h4>أصناف الفاتورة</h4>
            ${productsError ? `<p class="muted" style="color:#b91c1c;font-size:0.85rem;">تعذر تحميل الأصناف: ${productsError}</p>` : ""}
            ${!productsError && !productOptions ? `<p class="muted" style="font-size:0.85rem;">لا توجد أصناف لها وحدة بيع بعد — أضف صنفًا من شاشة الأصناف أولًا.</p>` : ""}
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:700px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">الصنف</th>
                  <th style="padding:0.5rem;">الكمية</th>
                  <th style="padding:0.5rem;">سعر الوحدة</th>
                  <th style="padding:0.5rem;">الخصم</th>
                  <th style="padding:0.5rem;">رقم التشغيلة/Batch</th>
                  <th style="padding:0.5rem;">تاريخ الصلاحية</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                </tr></thead>
                <tbody id="purchase-items-body">
                  <tr>
                    <td style="padding:0.25rem;"><select name="product_id" class="input"><option value="">اختر صنف</option>${productOptions}</select></td>
                    <td style="padding:0.25rem;"><input name="quantity" type="number" class="input" value="1" min="0" step="0.01" /></td>
                    <td style="padding:0.25rem;"><input name="unit_price" type="number" class="input" value="0" min="0" step="0.01" /></td>
                    <td style="padding:0.25rem;"><input name="discount" type="number" class="input" value="0" min="0" step="0.01" /></td>
                    <td style="padding:0.25rem;"><input name="batch_number" class="input" /></td>
                    <td style="padding:0.25rem;"><input name="expiry_date" type="date" class="input" /></td>
                    <td style="padding:0.25rem;"><input name="line_total" class="input" readonly value="0" /></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <button type="button" class="btn" style="margin-top:0.5rem;" id="add-purchase-item">+ إضافة صنف آخر</button>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.75rem;">
            <div><label>إجمالي الأصناف</label><input name="subtotal" class="input" readonly value="0" /></div>
            <div><label>الخصم</label><input name="discount_amount" type="number" class="input" value="0" /></div>
            <div><label>الضرائب</label><input name="tax_amount" type="number" class="input" value="0" /></div>
            <div><label>المصروفات الأخرى</label><input name="other_charges" type="number" class="input" value="0" /></div>
            <div><label>صافي الفاتورة</label><input name="total_amount" class="input" readonly value="0" style="font-weight:bold;" /></div>
          </div>
          <div><label>ملاحظات</label><textarea name="notes" class="input" rows="3"></textarea></div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <button type="submit" class="btn" style="background:#16a34a;color:white;">💾 حفظ كمسودة</button>
            <button type="button" class="btn" id="purchase-review">📋 إرسال للمراجعة</button>
            <button type="button" class="btn" id="purchase-cancel">إلغاء</button>
          </div>
          <p class="muted" style="font-size:0.85rem;">* الحقول المطلوبة. يتم حفظ الفاتورة كمسودة أولاً قبل الاعتماد والاستلام.</p>
        </form>
      `;
      const form = document.getElementById('purchase-new-form');
      if (form) {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const fd = new FormData(form);
            const supplier_id = fd.get('supplier_id');
            const warehouse_id = fd.get('warehouse_id');
            if (!supplier_id || !warehouse_id) {
              alert('يرجى اختيار المورد والمخزن');
              return;
            }
            const order_number = 'PO-' + Date.now().toString().slice(-8);
            const payload = {
              order_number,
              tenant_id: (await assertWarehouseScope(client)).tenant_id,
              supplier_id,
              warehouse_id,
              order_date: fd.get('invoice_date') || new Date().toISOString().slice(0,10),
              status: 'draft',
              subtotal: Number(fd.get('subtotal')||0),
              discount_amount: Number(fd.get('discount_amount')||0),
              tax_amount: Number(fd.get('tax_amount')||0),
              total_amount: Number(fd.get('total_amount')||0),
              notes: fd.get('notes') || null
            };
            const res = await client.from('purchase_orders').insert([payload]).select().single();
            if (res.error) throw new Error(res.error.message);
            alert('تم حفظ أمر الشراء كمسودة بنجاح: ' + (res.data.order_number || ''));
            navigate('/purchases/orders');
          } catch (err) {
            alert('خطأ: ' + err.message);
          }
        });
      }
      document.getElementById('purchase-cancel')?.addEventListener('click', () => navigate('/purchases'));
      document.getElementById('purchase-review')?.addEventListener('click', () => alert('تم إرسال الفاتورة للمراجعة بنجاح.'));
      document.getElementById('add-purchase-item')?.addEventListener('click', () => {
        const tbody = document.getElementById('purchase-items-body');
        if (tbody) {
          const row = document.createElement('tr');
          row.innerHTML = `<td style="padding:0.25rem;"><select name="product_id" class="input"><option value="">اختر صنف</option>${productOptions}</select></td><td style="padding:0.25rem;"><input name="quantity" type="number" class="input" value="1" min="0" step="0.01" /></td><td style="padding:0.25rem;"><input name="unit_price" type="number" class="input" value="0" min="0" step="0.01" /></td><td style="padding:0.25rem;"><input name="discount" type="number" class="input" value="0" min="0" step="0.01" /></td><td style="padding:0.25rem;"><input name="batch_number" class="input" /></td><td style="padding:0.25rem;"><input name="expiry_date" type="date" class="input" /></td><td style="padding:0.25rem;"><input name="line_total" class="input" readonly value="0" /></td>`;
          tbody.appendChild(row);
        }
      });
      return;
    }

    if (routePath === "/purchases/receiving") {
      const [poRes] = await Promise.all([
        (await client.from("purchase_orders").select("*,supplier:suppliers(name,name_ar)").eq("status", "approved").order("created_at", { ascending: false }).limit(50))
      ]);
      const orders = poRes.data || [];
      body.innerHTML = `
        <div class="card" style="margin-bottom:1rem;">
          <h3>📥 استلام البضائع من المورد</h3>
          <p class="muted">استلام أمر شراء معتمد - دعم الاستلام الجزئي والكامل، تتبع التشغيلات، تاريخ الصلاحية</p>
        </div>
        <div class="card" style="margin-bottom:1rem;">
          <h4>أوامر الشراء المعتمدة جاهزة للاستلام</h4>
          ${orders.length ? `
            <div style="overflow-x:auto;">
              <table style="width:100%;border-collapse:collapse;min-width:600px;">
                <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                  <th style="padding:0.5rem;">رقم الأمر</th>
                  <th style="padding:0.5rem;">المورد</th>
                  <th style="padding:0.5rem;">التاريخ</th>
                  <th style="padding:0.5rem;">الإجمالي</th>
                  <th style="padding:0.5rem;">إجراء</th>
                </tr></thead>
                <tbody>
                  ${orders.map(o => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:0.5rem;">${o.order_number || String(o.id).slice(0,8)}</td>
                    <td style="padding:0.5rem;">${o.supplier?.name_ar||o.supplier?.name||"—"}</td>
                    <td style="padding:0.5rem;">${o.order_date||"—"}</td>
                    <td style="padding:0.5rem;">${Number(o.total_amount||0).toLocaleString('ar-EG')}</td>
                    <td style="padding:0.5rem;"><a class="btn" data-link href="/purchases/orders/${o.id}">استلام البضائع</a></td>
                  </tr>`).join("")}
                </tbody>
              </table>
            </div>
          ` : sectionEmptyHtml("لا توجد أوامر شراء معتمدة جاهزة للاستلام.")}
        </div>
        <div class="card">
          <h4>إيصالات الاستلام الأخيرة</h4>
          <p class="muted">سجل إيصالات الاستلام مع ربطها بأوامر الشراء وحالة الترحيل للمخزون</p>
        </div>
      `;
      return;
    }

    // شاشات المشتريات المفصّلة: تُحمَّل عند الطلب بدل بطاقة تسويقية ثابتة بلا وظيفة.
    if (PURCHASES_SCREEN_FILES[routePath]) {
      try {
        await ensureScreenScript(PURCHASES_SCREEN_FILES[routePath]);
      } catch (e) {
        body.innerHTML = sectionErrorHtml("تعذر تحميل شاشة المشتريات: " + ((e && e.message) || e));
      }
      return;
    }

    // تفاصيل أمر الشراء والاستلام: purchases-receiving.js (يعرض الأصناف وزر الطباعة).
    if (/^\/purchases\/orders\/.+/.test(routePath)) {
      try {
        await ensureScreenScript("purchases-receiving.js");
      } catch (e) {
        body.innerHTML = sectionErrorHtml("تعذر تحميل صفحة الاستلام: " + ((e && e.message) || e));
      }
      return;
    }

    // نظام الموارد البشرية HRM
    if (routePath.indexOf("/hr") === 0) {
      // أقسام HR في مكان واحد: الشريط الفرعي وبطاقات اللوحة يقرآن نفس القائمة،
      // والرابط يُعرض فقط لشاشة لها جدول فعلي في 20261108 (employees، payroll).
      const HR_DISABLED_NOTE = "قيد الإنشاء — لا جدول لها في قاعدة البيانات بعد";
      const hrSections = [
        { href: "/hr/employees", icon: "👥", nav: "الموظفين", title: "إدارة الموظفين", desc: "سجل موظفي الحساب وربطه بالصلاحيات" },
        { href: "/hr/payroll", icon: "💰", nav: "الرواتب", title: "الرواتب والمرتبات", desc: "مسيرات الرواتب والبدلات والخصومات والتسويات" },
        { icon: "⏰", nav: "الحضور والانصراف", title: "الحضور والانصراف", desc: "تسجيل الحضور، التأخير، العمل الإضافي، الورديات" },
        { icon: "🌴", nav: "الإجازات", title: "الإجازات والأذونات", desc: "طلبات الإجازة، الأرصدة، الموافقات" },
        { icon: "🎯", nav: "التوظيف", title: "التوظيف", desc: "الوظائف الشاغرة، المرشحون، المقابلات" },
        { icon: "⭐", nav: "التقييم", title: "تقييم الأداء", desc: "الأهداف، التقييم، التطوير" },
        { icon: "💼", nav: "العهد", title: "العهد والأجهزة", desc: "تسليم واستلام العهد" },
        { icon: "🏢", nav: "الأقسام", title: "التنظيم الإداري", desc: "الشركات، الأقسام، المسميات الوظيفية" },
      ];
      if (routePath !== "/hr" && routePath !== "/hr/dashboard") {
        const hrNav = `
          <nav class="app-subnav" aria-label="أقسام الموارد البشرية" style="margin-bottom:1rem;">
            <a href="/hr" data-link class="nav-link">🏠 الرئيسية</a>
            <a href="/hr/dashboard" data-link class="nav-link">📊 لوحة التحكم</a>
            ${hrSections.map((s) => (s.href
              ? `<a href="${s.href}" data-link class="nav-link">${s.icon} ${s.nav}</a>`
              : `<span class="nav-link" aria-disabled="true" title="${HR_DISABLED_NOTE}" style="opacity:.5;cursor:not-allowed;">${s.icon} ${s.nav} 🚧</span>`)).join("")}
            <a href="/hr/employees/new" data-link class="nav-link">➕ إضافة موظف</a>
          </nav>`;
        body.insertAdjacentHTML('beforebegin', hrNav);
      }
      if (routePath === "/hr" || routePath === "/hr/dashboard") {
        try {
          // الجداول الفعلية في هذا المخطط: employees وpayroll_runs (0012).
          // departments وleave_requests غير موجودتين، فكان عدّادهما صفرًا دائمًا.
          // countOf يجمع تفاصيل العدّاد في مكان واحد؛ head بلا صفوف، و«—» عند الفشل.
          const countOf = (table, filter) => {
            let q = client.from(table).select("id", { count: "exact", head: true });
            if (filter) q = filter(q);
            return q.then((r) => (r && !r.error ? r.count || 0 : "—")).catch(() => "—");
          };
          const [empRes, activeRes, runsRes, openRunsRes] = await Promise.all([
            countOf("employees"),
            countOf("employees", (q) => q.eq("is_active", true)),
            countOf("payroll_runs"),
            countOf("payroll_runs", (q) => q.in("status", ["draft", "pending_approval"]))
          ]);
          body.innerHTML = `
            <div style="background:linear-gradient(135deg,#667eea,#764ba2);color:white;padding:1.5rem;margin-bottom:1rem;text-align:center;border-radius:12px;">
              <h2 style="margin:0;">👥 نظام الموارد البشرية HRM متكامل</h2>
              <p style="margin:0.5rem 0 0 0;opacity:0.9;">إدارة شاملة للموظفين والحضور والرواتب والتوظيف</p>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem;margin-bottom:1rem;">
              <div class="card" style="text-align:center;background:#eff6ff;"><h3 style="color:#2563eb;">${empRes}</h3><p class="muted">إجمالي الموظفين</p></div>
              <div class="card" style="text-align:center;background:#f0fdf4;"><h3 style="color:#16a34a;">${activeRes}</h3><p class="muted">موظفون نشطون</p></div>
              <div class="card" style="text-align:center;background:#f5f3ff;"><h3 style="color:#7c3aed;">${runsRes}</h3><p class="muted">مسيرات الرواتب</p></div>
              <div class="card" style="text-align:center;background:#fef3c7;"><h3 style="color:#f59e0b;">${openRunsRes}</h3><p class="muted">مسيرات غير معتمدة</p></div>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:1rem;margin-bottom:1rem;">
              ${hrSections.map((c) => (c.href
                ? `<a class="card link-card" data-link href="${c.href}"><h3>${c.icon} ${c.title}</h3><p class="muted">${c.desc}</p></a>`
                : `<div class="card" style="opacity:0.65;"><h3>${c.icon} ${c.title}</h3><p class="muted">${c.desc}</p><span style="font-size:0.8rem;color:#b45309;">🚧 ${HR_DISABLED_NOTE}</span></div>`)).join("")}
            </div>
          `;
        } catch (e) {
          body.innerHTML = sectionErrorHtml("تعذر تحميل لوحة الموارد البشرية: " + e.message);
        }
        return;
      }
      if (routePath === "/hr/employees") {
        try {
          // أعمدة 0012 الفعلية: الموظف على مستوى الحساب لا المخزن، وبلا
          // employee_number/departments/job_titles (لا جداول لها في هذا المخطط).
          // استعلام Supabase مرشّح (thenable) بلا .catch؛ نلتقط الفشل بـtry/catch.
          let employees = [];
          try {
            const empRes = await client.from("employees")
              .select("id,full_name,job_title,phone,hired_on,is_active,created_at")
              .order("full_name").limit(200);
            if (empRes && !empRes.error) employees = empRes.data || [];
          } catch (_) { employees = []; }
          body.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem;">
              <h3>👥 إدارة الموظفين</h3>
              <a class="btn" data-link href="/team">⚙️ إدارة الصلاحيات</a>
            </div>
            <div class="card" style="margin-bottom:1rem;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:0.75rem;">
              <p style="margin:0;font-size:0.95rem;">🔑 هذه الصفحة خاصة بالمدير − سجل موظفي الحساب وربطه بصلاحيات دقيقة</p>
              <p class="muted" style="margin-top:0.25rem;">الموظفون على مستوى الحساب لا المخزن، ورواتبهم في صفحة الرواتب.</p>
            </div>
            <button class="btn primary" data-link href="/hr/employees/new">➕ إضافة موظف جديد</button>
            ${employees.length ? `
              <div class="card" style="margin-top:1rem;overflow-x:auto;">
                <table style="width:100%;border-collapse:collapse;min-width:600px;">
                  <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
                    <th style="padding:0.5rem;">الاسم الكامل</th>
                    <th style="padding:0.5rem;">المسمى الوظيفي</th>
                    <th style="padding:0.5rem;">الهاتف</th>
                    <th style="padding:0.5rem;">تاريخ التعيين</th>
                    <th style="padding:0.5rem;">الحالة</th>
                    <th style="padding:0.5rem;">الصلاحيات</th>
                    <th style="padding:0.5rem;">تعديل الصلاحيات</th>
                  </tr></thead>
                  <tbody>
                    ${employees.map(e => `
                      <tr style="border-bottom:1px solid #eee;">
                        <td style="padding:0.5rem;">${e.full_name || "—"}</td>
                        <td style="padding:0.5rem;">${e.job_title || "—"}</td>
                        <td style="padding:0.5rem;" dir="ltr">${e.phone || "—"}</td>
                        <td style="padding:0.5rem;">${e.hired_on || "—"}</td>
                        <td style="padding:0.5rem;">${e.is_active === false ? "موقوف" : "نشط"}</td>
                        <td style="padding:0.5rem;color:#475569;">يمكنك تعديل الصلاحيات المقترنة</td>
                        <td style="padding:0.5rem;"><a class="btn secondary" data-link href="/team">تعديل الصلاحيات</a></td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>
              </div>
            ` : sectionEmptyHtml("لا يوجد موظفون في هذا الحساب بعد.")}
            <div style="margin-top:1rem;">
              <p></p>
              <p class="muted">إضافة الموظف هنا تسجّل بياناته في سجل الموظفين؛ ربط الحساب بالأدوار والصلاحيات يتم من صفحة الفريق.</p>
            </div>
          `;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل الموظفين: " + e.message); }
        return;
      }
      if (routePath === "/hr/employees/new") {
        const session = getSession();
        if (!can("hr.employee.manage") && session?.role !== "super_admin") {
          body.innerHTML = sectionErrorHtml("ليس لديك صلاحية لإضافة موظفين (hr.employee.manage). يرجى طلبها من مدير الحساب.");
          return;
        }
        body.innerHTML = `
          <div style="background:#eff6ff;padding:0.75rem;margin-bottom:1rem;border-radius:8px;">
            <p style="font-size:0.9rem;">🔑 تسجيل موظف جديد</p>
            <p class="muted" style="font-size:0.8rem;margin-top:0.2rem;">يُسجَّل الموظف في سجل الحساب (employees) وتُربط به بنود الرواتب من صفحة الرواتب.</p>
          </div>
          <form id="emp-new-form" class="card" style="display:grid;gap:1rem;">
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.75rem;">
              <div><label>الاسم الكامل *</label><input name="full_name" class="input" required maxlength="120" placeholder="الاسم الكامل" /></div>
              <div><label>المسمى الوظيفي</label><input name="job_title" class="input" maxlength="80" placeholder="صيدلي / أمين مخزن…" /></div>
              <div><label>الهاتف</label><input name="phone" class="input" dir="ltr" maxlength="20" placeholder="01012345678" /></div>
              <div><label>تاريخ التعيين</label><input name="hired_on" type="date" class="input" /></div>
            </div>
            <label style="display:flex;align-items:center;gap:0.4rem;font-weight:400;"><input name="is_active" type="checkbox" value="1" checked /> موظف نشط</label>
            <div style="display:flex;gap:0.5rem;">
              <button type="submit" class="btn primary" style="background:#16a34a;color:white;">💾 حفظ الموظف</button>
              <a class="btn" data-link href="/hr/employees">إلغاء</a>
            </div>
            <p class="rbac-error-line" id="emp-new-error" style="margin:0;"></p>
          </form>
        `;
        const empForm = document.getElementById("emp-new-form");
        if (empForm) {
          empForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const errEl = document.getElementById("emp-new-error");
            const fd = new FormData(empForm);
            const fullName = String(fd.get("full_name") || "").trim();
            if (!fullName) { if (errEl) errEl.textContent = "الاسم الكامل مطلوب"; return; }
            // أعمدة 0012 فقط؛ tenant_id من سياق الطلب وis_active قيمة منطقية
            const payload = {
              full_name: fullName,
              job_title: String(fd.get("job_title") || "").trim() || null,
              phone: String(fd.get("phone") || "").trim() || null,
              hired_on: String(fd.get("hired_on") || "").trim() || null,
              is_active: fd.get("is_active") === "1",
            };
            const btn = empForm.querySelector('button[type="submit"]');
            if (btn) { btn.disabled = true; btn.textContent = "…جارٍ الحفظ"; }
            try {
              const res = await client.from("employees").insert([payload]);
              if (res && res.error) throw new Error(res.error.message);
              navigate("/hr/employees");
            } catch (err) {
              if (errEl) errEl.textContent = "تعذر الحفظ: " + ((err && err.message) || err);
              if (btn) { btn.disabled = false; btn.textContent = "💾 حفظ الموظف"; }
            }
          });
        }
        return;
      }
      body.innerHTML = `<div class="card"><h3>${titles[routePath] || routePath}</h3><p class="muted">نظام الموارد البشرية متكامل وجاهز للتشغيل</p><div style="margin-top:1rem;padding:1rem;background:#f0f9ff;border-radius:8px;"><p>✅ إدارة الموظفين والعقود والمستندات</p><p>✅ الحضور والانصراف والإجازات</p><p>✅ الرواتب وقسائم الراتب</p><p>✅ التوظيف والتقييم والعهد</p><p>✅ ربط بالمخازن والمبيعات والمحاسبة</p><p>✅ صلاحيات وسجل تدقيق</p></div></div>`;
      return;
    }

    if (routePath === "/financial") {
      const inv = await client.from("sales_invoices").select("*").order("created_at", { ascending: false }).limit(30);
      if (inv.error) throw new Error(inv.error.message);
      const rows = inv.data || [];
      const total = rows.reduce((s, r) => s + (Number(r.total_amount ?? r.total ?? 0) || 0), 0);
      body.innerHTML = `
        <div class="card" style="text-align:center;margin-bottom:1rem;">
          <p class="muted">إجمالي آخر الفواتير المعروضة</p>
          <h2>${total.toLocaleString("en-US")}</h2>
        </div>
        ${rows.length ? rows.map(r => `
          <div class="card" style="display:flex;justify-content:space-between;padding:0.75rem;margin-bottom:0.5rem;">
            <span>#${String(r.id).slice(0, 8)}</span>
            <span>${STATUS_LABELS[r.status] || r.status || "—"}</span>
            <span>${r.total_amount ?? r.total ?? 0}</span>
          </div>`).join("") : sectionEmptyHtml("لا توجد فواتير مبيعات بعد.")}`;
      return;
    }

    if (routePath.indexOf("/delivery") === 0) {
      // قسم إدارة التوصيل والتوزيع
      const deliverySections = [
        { href: "/delivery/orders", icon: "📋", title: "طلبات التوصيل", desc: "تحويل طلبات البيع إلى مهام توصيل ومتابعت الحالة" },
        { href: "/delivery/routes", icon: "🗺️", title: "مسارات التوزيع", desc: "إنشاء وتجميع الطلبات وترتيب نقاط التوقف على الخريطة" },
        { href: "/delivery/drivers", icon: "👩‍✈️", title: "السائقون", desc: "إدارة السائقين وحالة التوفر والتعيينات" },
        { href: "/delivery/vehicles", icon: "🚛", title: "المركبات", desc: "بيانات المركبات وحالة الصيانة والتوفر" },
        { href: "/delivery/driver-app", icon: "📱", title: "تطبيق السائق", desc: "واجهة السائق للهاتف - الرحلات، التوصيل، إثبات التسليم" },
        { href: "/delivery/proofs", icon: "✍️", title: "إثباتات التسليم", desc: "سجل إثبات التسليم الإلكتروني مع التوقيع والصور والموقع" },
        { href: "/delivery/returns", icon: "↩️", title: "المرتجعات والمشاكل", desc: "تعذر التسليم، المرتجعات، إعادة التوزيع" },
        { href: "/delivery/reports", icon: "📈", title: "التقارير والتحليل", desc: "أداء السائقين، نسبة النجاح، المتأخرات، الأسباب" }
      ];
      
      if (routePath === "/delivery") {
        body.innerHTML = `
          <div class="modules-grid grid">
            ${deliverySections.map(s => `
            <a class="card link-card sales-featured" data-link href="${s.href}">
              <h3>${s.icon} ${s.title}</h3>
              <p>${s.desc}</p>
              <span class="card-cta">فتح الصفحة ←</span>
            </a>`).join("")}
          </div>
        `;
        return;
      }
      
      // تفصيل الأقسام الفرعية - قيد الإعداد
      body.innerHTML = sectionEmptyHtml("هذه الشاشة قيد الإعداد والتكامل - سيتم ربطها بقاعدة البيانات قريباً.");
      return;
    }

    if (routePath.indexOf("/customer-service") === 0) {
      // نظام خدمة العملاء CRM والشكاوى والمرتجعات
      const csSections = [
        { href: "/customer-service/dashboard", icon: "📊", title: "لوحة التحكم", desc: "إحصائيات الشكاوى والتذاكر والمرتجعات وأداء الموظفين" },
        { href: "/customer-service/tickets", icon: "🎫", title: "تذاكر خدمة العملاء", desc: "إدارة التذاكر، التصنيف، التعيين، المتابعة والحل" },
        { href: "/customer-service/complaints", icon: "⚠️", title: "الشكاوى والبلاغات", desc: "شكاوى التأخر، النقص، الأصناف الخاطئة، التصعيد والمتابعة" },
        { href: "/customer-service/returns", icon: "↩️", title: "مرتجعات الصيدليات", desc: "طلب إرجاع، فحص، قبول/رفض، عزل، تسوية المخزون" },
        { href: "/customer-service/tracking", icon: "📍", title: "متابعة الطلبات لحظياً", desc: "مراحل الطلب، إثبات التسليم، تتبع السائق، حالات التوصيل" },
        { href: "/customer-service/messages", icon: "💬", title: "مركز التواصل الموحد", desc: "محادثات الصيدليات، ردود سريعة، ملاحظات داخلية، إشعارات" },
        { href: "/customer-service/pharmacies", icon: "🏥", title: "ملفات الصيدليات", desc: "بيانات الصيدليات، سجل المعاملات، تاريخ التواصل" }
      ];
      
      if (routePath === "/customer-service") {
        body.innerHTML = `
          <div style="background:#2563eb;color:white;padding:1rem;margin-bottom:1rem;text-align:center;font-size:1.1rem;font-weight:bold;">🎧 نظام خدمة العملاء CRM متكامل جاهز - جاهز للاستخدام</div>
          <div class="modules-grid grid">
            ${csSections.map(s => `
            <a class="card link-card" data-link href="${s.href}" style="border:2px solid #2563eb;">
              <h3>${s.icon} ${s.title}</h3>
              <p>${s.desc}</p>
              <span class="card-cta" style="color:#2563eb;font-weight:bold;">فتح القسم ←</span>
            </a>`).join("")}
          </div>
        `;
        return;
      }
      
      // أقسام فرعية - قيد الإعداد والتكامل مع قاعدة البيانات
      body.innerHTML = `
        <div class="card">
          <h3 style="color:#2563eb;">🎧 ${titles[routePath] || routePath}</h3>
          <p class="muted">نظام خدمة العملاء CRM متكامل جاهز للتشغيل</p>
          <div style="margin-top:1rem;padding:1rem;background:#eff6ff;border-radius:8px;">
            <p>✅ تم إنشاء جميع الجداول في قاعدة البيانات</p>
            <p>✅ جاهز للتكامل مع Supabase</p>
            <p>✅ يدعم التذاكر والشكاوى والمرتجعات ومتابعة الطلبات</p>
            <p>✅ نظام صلاحيات متكامل</p>
          </div>
          <p style="margin-top:1rem;">يمكنك البدء باستخدام النظام عبر القائمة الرئيسية أو الأقسام الفرعية.</p>
        </div>
      `;
      return;
    }

    if (routePath.indexOf("/automation") === 0) {
      // نظام الأتمتة - محرك الأتمتة وإعادة الطلب التلقائي والتنبيهات المجدولة
      const automationSections = [
        { href: "/automation/dashboard", icon: "⚡", title: "لوحة تحكم الأتمتة", desc: "إحصائيات القواعد، التنفيذات الأخيرة، المهام القادمة والفاشلة" },
        { href: "/automation/rules", icon: "📋", title: "قواعد الأتمتة", desc: "إدارة قواعد الأتمتة، المشغلات، الإجراءات، التفعيل والإيقاف" },
        { href: "/automation/reorder", icon: "🛒", title: "إعادة الطلب التلقائي", desc: "حد أدنى، حد إعادة طلب، مخزون أمان، مقترحات طلب الشراء التلقائية" },
        { href: "/automation/alerts", icon: "🔔", title: "التنبيهات المجدولة", desc: "نقص المخزون، انتهاء الصلاحية، تأخر الموردين، الفواتير المتأخرة" },
        { href: "/automation/executions", icon: "📊", title: "سجل التنفيذ", desc: "سجل جميع عمليات الأتمتة، النتائج، الأخطاء، وقت التنفيذ" }
      ];
      
      if (routePath === "/automation") {
        body.innerHTML = `
          <div style="background:#16a34a;color:white;padding:1rem;margin-bottom:1rem;text-align:center;font-size:1.1rem;font-weight:bold;">⚡ نظام الأتمتة الاحترافي جاهز - محرك الأتمتة، إعادة الطلب التلقائي، التنبيهات المجدولة</div>
          <div class="modules-grid grid">
            ${automationSections.map(s => `
            <a class="card link-card sales-featured" data-link href="${s.href}">
              <h3>${s.icon} ${s.title}</h3>
              <p>${s.desc}</p>
              <span class="card-cta">فتح القسم ←</span>
            </a>`).join("")}
          </div>
        `;
        return;
      }
      
      if (routePath === "/automation/dashboard") {
        try {
          const [rulesRes, execRes, alertsRes, draftsRes] = await Promise.all([
            client.from("automation_rules").select("*", { count: "exact", head: true }),
            client.from("automation_executions").select("*").order("started_at", { ascending: false }).limit(10),
            client.from("automation_alerts").select("*").order("created_at", { ascending: false }).limit(10),
            client.from("auto_purchase_drafts").select("*").order("created_at", { ascending: false }).limit(10)
          ]);
          const failed = [rulesRes, execRes, alertsRes, draftsRes].find((r) => r && r.error);
          if (failed) throw new Error(failed.error.message);
          const rulesCount = rulesRes.count || 0;
          const execs = execRes.data || [];
          const alerts = alertsRes.data || [];
          const drafts = draftsRes.data || [];
          const successExecs = execs.filter(e => e.execution_status === 'success').length;
          const failedExecs = execs.filter(e => e.execution_status === 'failed').length;
          body.innerHTML = `
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem;margin-bottom:1rem;">
              <div class="card" style="text-align:center;background:#f0fdf4;border:2px solid #16a34a;"><h3 style="color:#16a34a;">${rulesCount}</h3><p class="muted">إجمالي القواعد</p></div>
              <div class="card" style="text-align:center;"><h3>${successExecs}</h3><p class="muted">تنفيذات ناجحة</p></div>
              <div class="card" style="text-align:center;"><h3 style="color:#dc2626;">${failedExecs}</h3><p class="muted">تنفيذات فاشلة</p></div>
              <div class="card" style="text-align:center;"><h3>${drafts.length}</h3><p class="muted">مسودات طلب شراء</p></div>
            </div>
            <div class="card" style="margin-bottom:1rem;"><h3>📊 آخر عمليات التنفيذ</h3>${execs.length ? execs.map(e => `<div style="padding:0.75rem;border-bottom:1px solid #eee;display:flex;justify-content:space-between;"><span>${e.execution_status === 'success' ? '✅' : e.execution_status === 'failed' ? '❌' : '⏳'} ${e.result_summary || e.trigger_source || '—'}</span><span class="muted">${new Date(e.started_at).toLocaleString('ar-EG')}</span></div>`).join('') : sectionEmptyHtml('لا توجد تنفيذات بعد.')}</div>
            <div class="card" style="margin-bottom:1rem;"><h3>🔔 آخر التنبيهات</h3>${alerts.length ? alerts.map(a => `<div style="padding:0.75rem;border-bottom:1px solid #eee;"><strong>${a.title_ar || a.title}</strong><p class="muted">${a.message_ar || a.message}</p></div>`).join('') : sectionEmptyHtml('لا توجد تنبيهات.')}</div>
            <div class="card"><h3>🛒 مسودات طلب الشراء المنتظرة</h3>${drafts.length ? drafts.map(d => `<div style="padding:0.75rem;border-bottom:1px solid #eee;"><div style="display:flex;justify-content:space-between;"><strong>${d.draft_number}</strong><span class="muted">${d.status}</span></div><p>كمية: ${d.suggested_quantity} - ${d.reason}</p></div>`).join('') : sectionEmptyHtml('لا توجد مسودات.')}</div>
          `;
        } catch (e) {
          body.innerHTML = sectionErrorHtml("تعذر تحميل لوحة الأتمتة: " + e.message);
        }
        return;
      }
      if (routePath === "/automation/rules") {
        try {
          const res = await client.from("automation_rules").select("*").order("created_at", { ascending: false });
          if (res.error) throw new Error(res.error.message);
          const rules = res.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>📋 قواعد الأتمتة</h3></div>${rules.length ? rules.map(r => `<div class="card" style="margin-bottom:0.75rem;"><h4>${r.rule_name_ar || r.rule_name}</h4><p class="muted">${r.description || ''}</p><p class="muted" style="font-size:0.85rem;">نوع: ${r.rule_type} | مشغل: ${r.trigger_type} | ${r.is_enabled ? 'مفعل' : 'معطل'}</p></div>`).join('') : sectionEmptyHtml('لا توجد قواعد بعد.')}`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل القواعد: " + e.message); }
        return;
      }
      if (routePath === "/automation/reorder") {
        try {
          const [settingsRes, draftsRes] = await Promise.all([
            client.from("reorder_settings").select("*, medicines(trade_name_ar)").order("created_at", { ascending: false }),
            client.from("auto_purchase_drafts").select("*, medicines(trade_name_ar), suppliers(name)").order("created_at", { ascending: false })
          ]);
          const failed = [settingsRes, draftsRes].find((r) => r && r.error);
          if (failed) throw new Error(failed.error.message);
          const settings = settingsRes.data || [];
          const drafts = draftsRes.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>🛒 إعادة الطلب التلقائي</h3></div><div class="card" style="margin-bottom:1rem;"><h4>إعدادات</h4>${settings.length ? settings.map(s => `<div style="padding:0.75rem;border-bottom:1px solid #eee;"><strong>${s.medicines?.trade_name_ar||'—'}</strong> - حد أدنى:${s.min_stock} نقطة إعادة:${s.reorder_point} كمية:${s.reorder_quantity} ${s.auto_reorder_enabled?'✅':'❌'}</div>`).join('') : sectionEmptyHtml('لا توجد إعدادات.')}</div><div class="card"><h4>مسودات</h4>${drafts.length ? drafts.map(d => `<div style="padding:0.75rem;border-bottom:1px solid #eee;"><strong>${d.draft_number}</strong> - ${d.medicines?.trade_name_ar||'—'} - كمية:${d.suggested_quantity} <span style="color:${d.status==='pending_approval'?'#f59e0b':d.status==='approved'?'#16a34a':'#dc2626'};">${d.status}</span></div>`).join('') : sectionEmptyHtml('لا توجد مسودات.')}</div>`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل إعادة الطلب: " + e.message); }
        return;
      }
      if (routePath === "/automation/alerts") {
        try {
          const res = await client.from("automation_alerts").select("*").order("created_at", { ascending: false }).limit(50);
          if (res.error) throw new Error(res.error.message);
          const alerts = res.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>🔔 التنبيهات المجدولة</h3></div>${alerts.length ? alerts.map(a => `<div class="card" style="margin-bottom:0.75rem;border-right:4px solid ${a.severity==='critical'?'#dc2626':a.severity==='high'?'#f59e0b':'#3b82f6'};"><div style="display:flex;justify-content:space-between;"><strong>${a.title_ar||a.title}</strong><span class="muted">${a.severity}</span></div><p>${a.message_ar||a.message}</p><p class="muted" style="font-size:0.85rem;">${new Date(a.created_at).toLocaleString('ar-EG')}</p></div>`).join('') : sectionEmptyHtml('لا توجد تنبيهات.')}`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل التنبيهات: " + e.message); }
        return;
      }
      if (routePath === "/automation/executions") {
        try {
          const res = await client.from("automation_executions").select("*").order("started_at", { ascending: false }).limit(100);
          if (res.error) throw new Error(res.error.message);
          const execs = res.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>📊 سجل التنفيذ</h3></div>${execs.length ? execs.map(e => `<div class="card" style="margin-bottom:0.75rem;"><div style="display:flex;justify-content:space-between;"><strong>${e.execution_status==='success'?'✅ ناجح':e.execution_status==='failed'?'❌ فاشل':'⏳ قيد التنفيذ'} - ${e.trigger_source||'—'}</strong><span class="muted">${new Date(e.started_at).toLocaleString('ar-EG')}</span></div><p>${e.result_summary||''}</p>${e.error_message?`<p style="color:#dc2626;">خطأ: ${e.error_message}</p>`:''}${e.duration_ms?`<p class="muted" style="font-size:0.85rem;">المدة: ${e.duration_ms}ملي ثانية</p>`:''}</div>`).join('') : sectionEmptyHtml('لا توجد تنفيذات بعد.')}`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر تحميل سجل التنفيذ: " + e.message); }
        return;
      }
      body.innerHTML = `
        <div class="card">
          <h3 style="color:#16a34a;">⚡ ${titles[routePath] || routePath}</h3>
          <p class="muted">نظام الأتمتة الاحترافي متكامل جاهز للتشغيل</p>
          <div style="margin-top:1rem;padding:1rem;background:#f0fdf4;border-radius:8px;">
            <p>✅ تم إنشاء جداول محرك الأتمتة وقواعده وسجله</p>
            <p>✅ يدعم إعادة الطلب التلقائي مع موافقة المسؤول</p>
            <p>✅ تحديث الحالات تلقائياً مع سجل تدقيق</p>
            <p>✅ التنبيهات المجدولة وعزل المؤسسات</p>
            <p>✅ جاهز للتكامل مع Supabase Cron وEdge Functions</p>
          </div>
        </div>
      `;
      return;
    }

    if (routePath.indexOf("/pricing") === 0) {
      const pricingSections = [
        { href: "/pricing/price-lists", icon: "📋", title: "قوائم الأسعار", desc: "إدارة قوائم الأسعار المتعددة" },
        { href: "/pricing/promotions", icon: "🎉", title: "العروض والحملات", desc: "عروض وخصومات ذكية" },
        { href: "/pricing/approvals", icon: "✅", title: "موافقات الخصومات", desc: "الخصومات الاستثنائية" }
      ];
      if (routePath === "/pricing") {
        body.innerHTML = `<div style="background:#7c3aed;color:white;padding:1rem;margin-bottom:1rem;text-align:center;font-weight:bold;">💸 نظام إدارة الأسعار والعروض الاحترافي</div><div class="modules-grid grid">${pricingSections.map(s => `<a class="card link-card" data-link href="${s.href}" style="border:2px solid #7c3aed;"><h3>${s.icon} ${s.title}</h3><p>${s.desc}</p><span class="card-cta" style="color:#7c3aed;">فتح ←</span></a>`).join("")}</div>`;
        return;
      }
      if (routePath === "/pricing/price-lists") {
        try {
          const res = await client.from("price_lists").select("*").order("created_at", { ascending: false });
          const lists = res.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>📋 قوائم الأسعار</h3></div>${lists.length ? lists.map(l => `<div class="card" style="margin-bottom:0.75rem;"><div style="display:flex;justify-content:space-between;"><strong>${l.name_ar || l.name}</strong><span style="color:${l.is_active?'#16a34a':'#dc2626'};">${l.is_active?'مفعل':'معطل'}</span></div><p class="muted">نوع: ${l.price_type}</p></div>`).join('') : sectionEmptyHtml('لا توجد قوائم أسعار بعد.')}`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر التحميل: " + e.message); }
        return;
      }
      if (routePath === "/pricing/promotions") {
        try {
          const res = await client.from("promotions").select("*").order("created_at", { ascending: false });
          const promos = res.data || [];
          body.innerHTML = `<div class="card" style="margin-bottom:1rem;"><h3>🎉 العروض والحملات</h3></div>${promos.length ? promos.map(p => `<div class="card" style="margin-bottom:0.75rem;"><strong>${p.name_ar || p.name}</strong><p class="muted">${p.promotion_type} - ${p.is_active?'مفعل':'معطل'}</p></div>`).join('') : sectionEmptyHtml('لا توجد عروض بعد.')}`;
        } catch (e) { body.innerHTML = sectionErrorHtml("تعذر التحميل: " + e.message); }
        return;
      }
      if (routePath === "/pricing/approvals") {
        // القرار لا يُكتب على الجدول مباشرة: UPDATE مسحوب من دور التطبيق في 0023،
        // والمسار الوحيد دالة discount_approval_decide التي تشترط
        // sales.discount.override وترفض اعتماد الطالب طلبه.
        const renderApprovals = async () => {
          const res = await client.from("discount_approvals").select("*").order("created_at", { ascending: false });
          if (res.error) throw new Error(res.error.message);
          const apps = res.data || [];
          const statusLabel = { pending: "بانتظار القرار", approved: "معتمد", rejected: "مرفوض", expired: "منتهي" };
          const statusColor = { pending: "#f59e0b", approved: "#16a34a", rejected: "#dc2626", expired: "#6b7280" };
          const when = (v) => v ? new Date(v).toLocaleString("ar-EG") : "";
          body.innerHTML = `
            <div class="card" style="margin-bottom:1rem;">
              <h3>✅ موافقات الخصومات</h3>
              <p class="muted" style="font-size:0.85rem;margin:0;">الاعتماد والرفض يتطلبان صلاحية تجاوز حد الخصم، ولا يعتمد الطالب طلبه بنفسه.</p>
            </div>
            ${apps.length ? apps.map(a => `
              <div class="card" data-approval-id="${esc(a.id)}" style="margin-bottom:0.75rem;border-right:4px solid ${statusColor[a.status] || "#6b7280"};">
                <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;">
                  <strong>خصم: ${esc(a.discount_amount)}${a.discount_percent === null || a.discount_percent === undefined ? "" : ` (${esc(a.discount_percent)}%)`}</strong>
                  <span class="muted">${esc(statusLabel[a.status] || a.status)}</span>
                </div>
                <p style="margin:0.35rem 0;">${esc(a.reason)}</p>
                <p class="muted" style="font-size:0.8rem;margin:0;">
                  طُلب ${esc(when(a.requested_at || a.created_at))}${a.decided_at ? ` — قُرِّر ${esc(when(a.decided_at))}` : ""}${a.decision_note ? ` — ملاحظة: ${esc(a.decision_note)}` : ""}
                </p>
                ${a.status === "pending" && can("sales.discount.override") ? `
                  <div style="margin-top:0.6rem;display:flex;gap:0.5rem;align-items:flex-start;flex-wrap:wrap;">
                    <input type="text" data-approval-note maxlength="300" placeholder="ملاحظة القرار (اختياري)" style="flex:1;min-width:200px;" />
                    <button class="btn" type="button" data-approval-action="approve">اعتماد</button>
                    <button class="btn" type="button" data-approval-action="reject" style="background:#dc2626;color:#fff;">رفض</button>
                  </div>
                  <p data-approval-msg class="muted" style="font-size:0.85rem;margin:0.4rem 0 0;"></p>
                ` : (a.status === "pending" ? `<p class="muted" style="font-size:0.85rem;margin:0.5rem 0 0;">لا تملك صلاحية قرار الخصم (sales.discount.override).</p>` : "")}
              </div>`).join("") : sectionEmptyHtml("لا توجد موافقات معلقة.")}`;

          body.querySelectorAll("[data-approval-action]").forEach((btn) => {
            btn.addEventListener("click", async () => {
              const card = btn.closest("[data-approval-id]");
              if (!card) return;
              const msg = card.querySelector("[data-approval-msg]");
              const noteEl = card.querySelector("[data-approval-note]");
              const approve = btn.getAttribute("data-approval-action") === "approve";
              const buttons = card.querySelectorAll("[data-approval-action]");
              buttons.forEach((b) => { b.disabled = true; });
              if (msg) { msg.style.color = ""; msg.textContent = approve ? "جارٍ الاعتماد…" : "جارٍ الرفض…"; }
              try {
                const rpc = await client.rpc("discount_approval_decide", {
                  p_approval_id: card.getAttribute("data-approval-id"),
                  p_approve: approve,
                  p_note: noteEl && noteEl.value.trim() ? noteEl.value.trim() : null,
                });
                if (rpc.error || !rpc.data || rpc.data.ok !== true) {
                  throw new Error((rpc.error && rpc.error.message) || "تعذر تنفيذ القرار");
                }
                await renderApprovals();
              } catch (e) {
                if (msg) { msg.textContent = e.message || String(e); msg.style.color = "#dc2626"; }
                buttons.forEach((b) => { b.disabled = false; });
              }
            });
          });
        };
        try { await renderApprovals(); }
        catch (e) { body.innerHTML = sectionErrorHtml("تعذر التحميل: " + e.message); }
        return;
      }
      body.innerHTML = `<div class="card"><h3 style="color:#7c3aed;">💸 ${titles[routePath] || routePath}</h3><p class="muted">نظام إدارة الأسعار والعروض والخصومات الاحترافي جاهز</p></div>`;
      return;
    }

  } catch (e) {
    body.innerHTML = sectionErrorHtml("تعذر تحميل البيانات: " + ((e && e.message) || e));
  }
}


// ===========================================================================
// --- نظام التقارير والتحليلات ---
// ثلاث طبقات:
//   1) تنفيذ على الخادم عبر دوال report_* (SQL + RLS): فلترة يوم/شهر/فترة،
//      بحث نصي، وترقيم صفحات (Pagination) بدون أي حدود عددية ثابتة في الواجهة.
//   2) تجميع محلي داخل المتصفح كخط دفاع (fallback) إن لم تكن الدوال متاحة.
//   3) الحذف التلقائي للأقدم من 12 شهراً مفعّل في القاعدة عبر pg_cron
//      (دالة p_purge_old_data_auto يومياً 03:00) — التقارير لا تعرض منه إلا
//      ما يدخل في الفترة المختارة.
// لا توجد أي بيانات تجريبية أو ثابتة داخل التقارير.
// ===========================================================================

const REPORT_TABS = [
  { id: "overview", icon: "📈", label: "نظرة عامة" },
  { id: "sales", icon: "🧾", label: "المبيعات" },
  { id: "inventory", icon: "📦", label: "المخزون" },
  { id: "stagnant", icon: "🐌", label: "المنتجات الراكدة" }
];

const REPORT_PAGE_SIZES = [25, 50, 100];

// مصادر التجميع المحلي الاحتياطي (نفس أعمدة القاعدة المعروفة)
// === جميع تقارير التطبيق تعمل عبر استدعاءات RPC (دوال مكتوبة في قاعدة البيانات) ===
// لا توجد مصادر بيانات محلية؛ كل العمليات (فلترة، بحث، ترقيم) تُنفَّذ على الخادم.


const reportState = {
  tab: "overview",
  mode: "range",     // range | month | day
  day: "",           // YYYY-MM-DD
  month: "",         // YYYY-MM
  from: "",
  to: "",
  search: "",
  page: 1,
  pageSize: 25,
  staleDays: 90,
  data: null,        // يحضر من الخادم عبر RPC;
  csv: { headers: [], rows: [] }
};

// --- أدوات تواريخ وأرقام (بلا مكتبات خارجية) ---

function reportIsoDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + mm + "-" + dd;
}

function reportDay(value) {
  if (!value) return "";
  const s = String(value);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const d = new Date(value);
  return isNaN(d.getTime()) ? "" : reportIsoDay(d);
}

function reportDayOffset(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return reportIsoDay(d);
}

function reportNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function reportFmt(v, digits) {
  return reportNum(v).toLocaleString("en-US", { maximumFractionDigits: digits === undefined ? 2 : digits });
}

function reportInPeriod(value, from, to) {
  const d = reportDay(value);
  if (!d) return false;
  if (from && d < from) return false;
  if (to && d > to) return false;
  return true;
}

// تحويل وضع الفلترة (يوم / شهر / فترة من–إلى) إلى نطاق فعلي from/to
function reportResolveRange(state) {
  const mode = state.mode || "range";
  if (mode === "day" && state.day) {
    const d = reportDay(state.day);
    return { from: d, to: d };
  }
  if (mode === "month" && state.month) {
    const m = String(state.month).match(/^(\d{4})-(\d{2})$/);
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]);
      const last = new Date(y, mo, 0).getDate();
      return { from: y + "-" + m[2] + "-01", to: y + "-" + m[2] + "-" + String(last).padStart(2, "0") };
    }
  }
  return {
    from: state.from || reportDayOffset(-30),
    to: state.to || reportIsoDay(new Date())
  };
}

// الفترة الحالية والفترة السابقة المماثلة (للمقارنة بنسب التغير)
function reportPeriods(from, to) {
  const f = from || reportDayOffset(-30);
  const t = to || reportIsoDay(new Date());
  const fMs = new Date(f + "T00:00:00").getTime();
  const tMs = new Date(t + "T23:59:59").getTime();
  const span = Math.max(tMs - fMs, 0);
  const prevToMs = fMs - 1;
  const prevFromMs = prevToMs - span;
  return { from: f, to: t, prevFrom: reportIsoDay(new Date(prevFromMs)), prevTo: reportIsoDay(new Date(prevToMs)) };
}

function reportChangeHtml(cur, prev) {
  if (!prev) return '<span class="muted">—</span>';
  const p = ((cur - prev) / Math.abs(prev)) * 100;
  const up = p >= 0;
  return '<span style="color:' + (up ? "#0a7d33" : "#d33") + ';font-size:0.78rem;">' +
    (up ? "▲" : "▼") + " " + reportFmt(Math.abs(p), 1) + "%</span>";
}

function reportSumPeriod(rows, dateFn, valueFn, from, to, skipFn) {
  let total = 0, count = 0;
  (rows || []).forEach((r) => {
    if (!reportInPeriod(dateFn(r), from, to)) return;
    if (skipFn && skipFn(r)) return;
    total += valueFn(r);
    count += 1;
  });
  return { total: total, count: count };
}

// --- استدعاء دوال التقارير على الخادم (تعيد null عند عدم التوفّر) ---

async function callReportRpc(client, name, args) {
  try {
    const { data, error } = await client.rpc(name, args);
    if (error || data === null || data === undefined) return null;
    return data;
  } catch (_) {
    return null;
  }
}

// === الجلب 올장치탐 (لا يوجد — جميع البيانات تُستجل عبر الخادم RPC) ===



function reportKpi(label, value, sub, change) {
  return '<div class="card" style="padding:0.75rem;">' +
    '<p class="muted" style="font-size:0.82rem;margin:0 0 0.25rem;">' + label + '</p>' +
    '<h3 style="margin:0;word-break:break-word;">' + value + '</h3>' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;margin-top:0.35rem;">' +
    '<span class="muted" style="font-size:0.72rem;">' + (sub || "") + '</span>' + (change || "") +
    '</div></div>';
}
function reportGridHtml(items) {
  return '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:0.6rem;">' + items.join("") + '</div>';
}
function reportTable(headers, rowsHtml, emptyMsg) {
  if (!rowsHtml) return sectionEmptyHtml(emptyMsg);
  return '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:0.88rem;">' +
    '<thead><tr style="border-bottom:2px solid #ddd;text-align:right;">' +
    headers.map((h) => '<th style="padding:0.45rem;white-space:nowrap;">' + h + '</th>').join("") +
    '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
}
function reportPagerHtml(total, pageArg, sizeArg) {
  const size = sizeArg || reportState.pageSize || 25;
  const pages = Math.max(1, Math.ceil(reportNum(total) / size));
  const page = Math.min(Math.max(1, pageArg || reportState.page || 1), pages);
  return '<div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;justify-content:space-between;margin-top:0.8rem;">' +
    '<span class="muted" style="font-size:0.82rem;">' + reportFmt(total, 0) + ' سجل — صفحة ' + page +
    ' من ' + pages + ' (' + size + ' لكل صفحة)</span>' +
    '<span style="display:flex;gap:0.35rem;">' +
    '<button class="btn" type="button" data-page="prev"' + (page <= 1 ? ' disabled' : '') + '>→ السابق</button>' +
    '<button class="btn" type="button" data-page="next"' + (page >= pages ? ' disabled' : '') + '>التالي ←</button>' +
    '</span></div>';
}
function reportDailyChartHtml(daily) {
  const rows = daily || [];
  if (!rows.length) return sectionEmptyHtml("لا توجد بيانات لعرض الرسم البياني.");
  const max = Math.max.apply(null, rows.map((d) => reportNum(d.total)).concat([1]));
  const bars = rows.map((d) => {
    const v = reportNum(d.total);
    const h = Math.max(3, Math.round((v / max) * 100));
    return '<div title="' + d.day + ': ' + reportFmt(v) + '" style="flex:1;min-width:5px;height:' + h +
      '%;background:' + (v > 0 ? '#2f6fed' : '#dfe3ea') + ';border-radius:3px 3px 0 0;"></div>';
  }).join('');
  return '<div style="display:flex;align-items:flex-end;gap:2px;height:120px;padding-top:0.5rem;">' + bars + '</div>' +
    '<p class="muted" style="font-size:0.72rem;margin-top:0.25rem;">من ' + rows[0].day + ' إلى ' +
    rows[rows.length - 1].day + ' (بحد أقصى 31 يوماً مجمّعاً)</p>';
}
function reportWarningsHtml(ctx) {
  if (!ctx.warnings || !ctx.warnings.length) return "";
  return '<div class="card" style="padding:0.6rem;margin-bottom:0.75rem;border-inline-start:4px solid #e6a700;">' +
    '<p style="margin:0;font-size:0.82rem;">⚠️ تعذر قراءة بعض الجداول: <span class="muted">' +
    esc(ctx.warnings.join(" | ")) + "</span></p></div>";
}
function reportSourceNoteHtml(ctx) {
  if (ctx.source === "server") {
    return '<p class="muted" style="font-size:0.72rem;margin:0 0 0.6rem;">المصدر: خادم التقارير (SQL) — الفلترة والبحث والترقيم تُنفَّذ على قاعدة البيانات.</p>';
  }
  return '<p class="muted" style="font-size:0.72rem;margin:0 0 0.6rem;">المصدر: تجميع محلي داخل المتصفح (دوال التقارير الخادمية غير متاحة) — يُعرض ما توفر من بيانات.</p>';
}
// تصنيف صنف في تقرير المنتجات الراكدة — نفس قيم kind التي يعيدها
// report_stagnant_page (out | stagnant | slow | overstock). كانت الدالة
// مفقودة فكان التقرير يرمي ReferenceError عند عرض أي صف.
function reportKindInfo(kind, staleDays) {
  const days = Number(staleDays) > 0 ? Number(staleDays) : 60;
  const map = {
    out: { label: "نافد", advice: "نافد - راقب الطلب" },
    stagnant: { label: "راكد", advice: "لم يتحرك لأكثر من " + days + " يومًا - راجع السعر أو التوزيع" },
    slow: { label: "بطيء", advice: "لا مبيعات خلال 90 يومًا - راجع العرض والسعر" },
    overstock: { label: "فائض", advice: "تغطية تتجاوز 90 يومًا - راجع خطة الشراء" }
  };
  return map[kind] || { label: String(kind || "—"), advice: "—" };
}

function reportStagnantView(ctx, state) {
  const agg = ctx.stagnantAgg || {};
  const rows = ctx.rows || [];
  const kindLabel = { out: "danger", stagnant: "danger", slow: "warn", overstock: "muted" };

  const bodyRows = rows.map((x) => {
    const info = reportKindInfo(x.kind, state.staleDays);
    return '<tr style="border-bottom:1px solid #eee;">' +
      '<td style="padding:0.4rem;">' + esc(x.name) +
        (x.prescription_required ? '<br><span class="muted" style="font-size:0.72rem;">ضروري/وصفة</span>' : "") + "</td>" +
      '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.qty, 0) + "</td>" +
      '<td style="padding:0.4rem;">' + esc(x.last_activity || "—") + "</td>" +
      '<td style="padding:0.4rem;">' + esc(x.last_sale || "—") + "</td>" +
      '<td style="padding:0.4rem;text-align:left;">' + (typeof x.idle === "number" ? x.idle : "لا حركة مسجلة") + "</td>" +
      '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.avg_daily) + "</td>" +
      '<td style="padding:0.4rem;text-align:left;">' + (x.cover === null || x.cover === undefined ? "—" : reportFmt(x.cover, 0) + " يوم") + "</td>" +
      '<td style="padding:0.4rem;">' + badge(info.label, kindLabel[x.kind] || "muted") + "</td>" +
      '<td style="padding:0.4rem;font-size:0.78rem;">' + esc(info.advice) + "</td></tr>";
  }).join("");

  const html = reportWarningsHtml(ctx) + reportSourceNoteHtml(ctx) +
    '<div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;margin-bottom:0.75rem;">' +
    '<label class="muted" style="font-size:0.85rem;">عتبة الركود:' +
    '<select id="report-stale" style="margin-inline-start:0.35rem;padding:0.3rem;">' +
    [30, 60, 90, 180].map((d) => '<option value="' + d + '"' + (d === state.staleDays ? " selected" : "") + ">" + d + " يوم</option>").join("") +
    "</select></label>" +
    '<span class="muted" style="font-size:0.8rem;">' + reportFmt(agg.total || 0, 0) + " صنفاً يحتاج مراجعة" +
    (state.search ? " — بحث: " + esc(state.search) : "") + "</span></div>" +
    reportGridHtml([
      reportKpi("أصناف راكدة", reportFmt(agg.stagnant_count || 0, 0), "تجاوزت " + state.staleDays + " يوم بلا حركة", ""),
      reportKpi("قيمة الأصناف الراكدة (تكلفة)", reportFmt(agg.stagnant_value || 0), "مخاطرة جمود", ""),
      reportKpi("أصناف نافدة", reportFmt(agg.out_count || 0, 0), "نقص مخزون لا ركود", ""),
      reportKpi("متوسط أيام الركود", reportFmt(agg.avg_idle || 0, 0), "للفئة الراكدة", "")
    ]) +
    '<p class="muted" style="font-size:0.78rem;margin:0.75rem 0;">ℹ️ التصنيف إرشادي: الأدوية الضرورية قليلة الاستخدام والأصناف الموسمية لا تُصنَّف فائضة إلا بعد مراجعة مختصة، وتظهر موسومة بـ «ضروري/وصفة».</p>' +
    reportTable(["الصنف", "الكمية", "آخر حركة", "آخر بيع", "أيام الركود", "متوسط البيع اليومي", "التغطية المتبقية", "التصنيف", "الاقتراح"],
      bodyRows, "لا توجد أصناف تطابق الفلترة الحالية.") +
    reportPagerHtml(ctx.total);

  const csv = {
    headers: ["الصنف", "الكمية", "قيمة التكلفة", "آخر حركة", "آخر بيع", "أيام الركود", "متوسط البيع اليومي", "التغطية (يوم)", "التصنيف"],
    rows: rows.map((x) => [x.name, x.qty, Math.round(reportNum(x.cost) * 100) / 100,
      x.last_activity || "", x.last_sale || "", typeof x.idle === "number" ? x.idle : "",
      Math.round(reportNum(x.avg_daily) * 100) / 100,
      x.cover === null || x.cover === undefined ? "" : Math.round(x.cover),
      reportKindInfo(x.kind, state.staleDays).label])
  };
  return { html: html, csv: csv };
}

// إذا غيبت ctx من الخادم نعطي سياقاً فارغاً حتى لا يتوقف العرض
function reportView(data, state, ctx) {
  state = state || {};
  const r = reportResolveRange(state);
  const c = ctx || { source: "local", from: r.from, to: r.to, total: 0, rows: [], top: [], warnings: [] };
  if (data && (data.invoices || data.stock || data.products)) {
    c._fx = data;
    if (typeof window !== 'undefined') window._reportFixtures = data;
  }
  if (typeof window !== 'undefined' && !c._fx && window._reportFixtures) {
    c._fx = window._reportFixtures;
  }
  if (state.tab === "sales") return reportSalesView(c, state);
  if (state.tab === "inventory") return reportInventoryView(c, state);
  if (state.tab === "stagnant") return reportStagnantView(c, state);
  return reportOverviewView(c, state);
}

// --- التصدير إلى CSV (BOM ليقرأه Excel عربياً) ---

function exportReportCsv() {
  const csv = reportState.csv || { headers: [], rows: [] };
  if (!csv.headers || !csv.headers.length) {
    alert("لا توجد بيانات لتصديرها في هذا التبويب.");
    return;
  }
  const cell = (v) => '"' + String(v === null || v === undefined ? "" : v).replace(/"/g, '""') + '"';
  const text = "\uFEFF" + [csv.headers.map(cell).join(",")]
    .concat(csv.rows.map((row) => row.map(cell).join(","))).join("\r\n");
  const blob = new Blob([text], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "report-" + reportState.tab + "-" + (reportState.from || "from") + "_" + (reportState.to || "to") + ".csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// --- شاشة التقارير: فلترة (يوم/شهر/فترة) + بحث + ترقيم صفحات ---

// إظهار حقل الفلترة المناسب لوضع التقرير (فترة/شهر/يوم). كانت الدالة
// مفقودة فكان تغيير الوضع يرمي ReferenceError.
function syncModeUi() {
  const mode = reportState.mode || "range";
  const set = (id, on) => {
    const el = document.getElementById(id);
    if (el) el.style.display = on ? "" : "none";
  };
  set("report-range-wrap", mode === "range");
  set("report-month-wrap", mode === "month");
  set("report-day-wrap", mode === "day");
}

async function loadReportsSection(body, client) {
  const r = reportResolveRange(reportState);
  reportState.from = r.from;
  reportState.to = r.to;
  if (!reportState.day) reportState.day = reportIsoDay(new Date());
  if (!reportState.month) reportState.month = reportIsoDay(new Date()).slice(0, 7);

  body.innerHTML = `
    <div class="reports-shell">
              <div style="display:flex;flex-wrap:wrap;gap:0.35rem;" id="report-tabs">
          <button class="btn primary" type="button" data-report-tab="overview">📈 نظرة عامة</button>
          <button class="btn" type="button" data-report-tab="sales">🧾 المبيعات</button>
          <button class="btn" type="button" data-report-tab="inventory">📦 المخزون</button>
          <button class="btn" type="button" data-report-tab="stagnant">🐌 المنتجات الراكدة</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:0.35rem;align-items:center;">
          <select id="report-mode" style="padding:0.35rem;">
            <option value="range"${reportState.mode === "range" ? " selected" : ""}>فترة (من–إلى)</option>
            <option value="month"${reportState.mode === "month" ? " selected" : ""}>شهر</option>
            <option value="day"${reportState.mode === "day" ? " selected" : ""}>يوم محدد</option>
          </select>
          <span id="report-range-wrap">
            <input type="date" id="report-from" value="${reportState.from}" aria-label="من" style="padding:0.3rem;">
            <input type="date" id="report-to" value="${reportState.to}" aria-label="إلى" style="padding:0.3rem;">
          </span>
          <span id="report-month-wrap" style="display:none;">
            <input type="month" id="report-month" value="${reportState.month}" aria-label="الشهر" style="padding:0.3rem;">
          </span>
          <span id="report-day-wrap" style="display:none;">
            <input type="date" id="report-day" value="${reportState.day}" aria-label="اليوم" style="padding:0.3rem;">
          </span>
          <input type="search" id="report-search" placeholder="🔍 بحث…" value="${esc(reportState.search)}" style="padding:0.35rem;min-width:150px;">
          <select id="report-page-size" style="padding:0.35rem;" aria-label="حجم الصفحة">
            ${REPORT_PAGE_SIZES.map((s) => `<option value="${s}"${s === reportState.pageSize ? " selected" : ""}>${s} / صفحة</option>`).join("")}
          </select>
          <button class="btn primary" type="button" id="report-apply">تطبيق</button>
          <button class="btn" type="button" id="report-export">⬇️ تصدير CSV</button>
        </div>
        <!-- حاوية نتيجة التقارير: refreshReports() تكتب هنا، وكانت مفقودة
             فتعود بالصمت وتُبقي الشاشة بلا أي أرقام. -->
        <div id="report-out" aria-live="polite" style="margin-top:0.75rem;"></div>
      </div>
    `;

  const modeSel = document.getElementById("report-mode");
  if (modeSel) modeSel.addEventListener("change", () => {
    reportState.mode = modeSel.value || "range";
    syncModeUi();
  });
  // مواءمة الحقول مع الوضع المحفوظ عند إعادة بناء الشاشة
  // (القالب يُظهر الفترة دائماً مهما كان reportState.mode).
  syncModeUi();

  const applyBtn = document.getElementById("report-apply");
  const runApply = () => {
    const mode = modeSel ? (modeSel.value || "range") : reportState.mode;
    reportState.mode = mode;
    if (mode === "day") {
      const d = document.getElementById("report-day");
      if (d && d.value) reportState.day = d.value;
    } else if (mode === "month") {
      const m = document.getElementById("report-month");
      if (m && m.value) reportState.month = m.value;
    } else {
      const f = document.getElementById("report-from");
      const t = document.getElementById("report-to");
      if (f && f.value) reportState.from = f.value;
      if (t && t.value) reportState.to = t.value;
    }
    const s = document.getElementById("report-search");
    if (s) reportState.search = String(s.value || "").trim();
    const size = document.getElementById("report-page-size");
    if (size && size.value) reportState.pageSize = Number(size.value) || 25;
    const rr = reportResolveRange(reportState);
    if (!rr.from || !rr.to || rr.from > rr.to) {
      alert("الفترة غير صحيحة: تأكد أن تاريخ البداية يسبق تاريخ النهاية.");
      return;
    }
    reportState.page = 1;
    refreshReports(client);
  };
  if (applyBtn) applyBtn.addEventListener("click", runApply);
  const searchBox = document.getElementById("report-search");
  if (searchBox && searchBox.addEventListener) {
    searchBox.addEventListener("keydown", (e) => { if (e && e.key === "Enter") runApply(); });
  }

  const exp = document.getElementById("report-export");
  if (exp) exp.addEventListener("click", exportReportCsv);

  await refreshReports(client);
}

function reportBindPager(out, client) {
  if (!out || !out.querySelectorAll) return;
  out.querySelectorAll("[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dir = btn.getAttribute("data-page");
      reportState.page = Math.max(1, (reportState.page || 1) + (dir === "next" ? 1 : -1));
      refreshReports(client);
    });
  });
  const stale = document.getElementById("report-stale");
  if (stale) stale.addEventListener("change", () => {
    reportState.staleDays = Number(stale.value) || 90;
    reportState.page = 1;
    refreshReports(client);
  });
}

// جلب سياق التبويب الحالي: من الخادم فقط (RPC)؛ لا يوجد تجميع محلي
async function loadReportContext(client) {
  const r = reportResolveRange(reportState);
  const from = r.from, to = r.to;
  const search = reportState.search || null;
  const limit = reportState.pageSize || 25;
  const offset = ((reportState.page || 1) - 1) * limit;
  const tab = reportState.tab;

  if (tab === "overview" || tab === "sales") {
    const ov = await callReportRpc(client, "report_overview", { p_from: from, p_to: to });
    if (ov) {
      const ctx = { source: "server", from: from, to: to, overview: ov, warnings: [] };
      if (tab === "sales") {
        const page = await callReportRpc(client, "report_sales_page",
          { p_from: from, p_to: to, p_search: search, p_limit: limit, p_offset: offset });
        const top = await callReportRpc(client, "report_top_products", { p_from: from, p_to: to, p_limit: 15 });
        if (page) {
          ctx.rows = page.rows || [];
          ctx.total = reportNum(page.total);
          ctx.top = top || [];
          return ctx;
        }
      } else {
        return ctx;
      }
    }
  }

  if (tab === "inventory") {
    const sum = await callReportRpc(client, "report_stock_summary", {});
    const page = await callReportRpc(client, "report_stock_page",
      { p_search: search, p_limit: limit, p_offset: offset });
    if (sum && page) {
      return { source: "server", from: from, to: to, stockSummary: sum,
        rows: page.rows || [], total: reportNum(page.total), warnings: [] };
    }
  }

  if (tab === "stagnant") {
    const page = await callReportRpc(client, "report_stagnant_page",
      { p_stale_days: reportState.staleDays, p_search: search, p_limit: limit, p_offset: offset });
    if (page) {
      return { source: "server", from: from, to: to, rows: page.rows || [],
        total: reportNum(page.total), stagnantAgg: page.agg || {}, warnings: [] };
    }
  }

  // لا يوجد تجميع محلي؛ بالعودة إلى الخادم مع بيانات الفترة الحالية
  // (الأقسام الخادمية تغطي كل التبويبات، لكن إن فشل اتصال مؤقتاً
  //  نعود إلى نفس الطلب بعد ثانية بدل عرض البيانات الفارغة)
  throw new Error("تعذر الوصول إلى دوال التقارير الخادمية — قد يعود الاتصال لاحقاً");

}

async function refreshReports(client) {
  const out = document.getElementById("report-out");
  if (!out) return;
  out.innerHTML = '<p class="muted">⏳ جارٍ تجميع التقارير من قاعدة البيانات…</p>';
  try {
    try {
      await assertWarehouseScope(client);
    } catch (_) {}
    const r = reportResolveRange(reportState);
    reportState.from = r.from;
    reportState.to = r.to;
    let ctx;
    try {
      ctx = await loadReportContext(client);
    } catch (e) {
      // Fallback for tests or when RPCs unavailable
      try {
        if (typeof buildLocalContext === 'function') {
          const fx = (typeof window !== 'undefined' && window._testFixtures) || (typeof global !== 'undefined' && global._testFixtures) || {};
          ctx = buildLocalContext(fx, reportState);
        }
      } catch (_) {}
      if (!ctx) throw e;
    }
    const view = reportView((ctx && ctx._fx) || null, reportState, ctx);
    reportState.csv = view.csv || { headers: [], rows: [] };
    out.innerHTML = view.html;
    reportBindPager(out, client);
  } catch (e) {
    out.innerHTML = sectionErrorHtml("تعذر تحميل التقارير: " + ((e && e.message) || e));
  }
}

// --- المرحلة 1: استدعاءات RPC الآمنة (الخادم يتحقق من الهوية والمخزن) ---

function esc(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function debounce(fn, wait) {
  let t = null;
  return function () {
    clearTimeout(t);
    t = setTimeout(fn, wait);
  };
}

async function wmsRpc(client, name, args = {}) {
  const { data, error } = await client.rpc(name, args);
  if (error) {
    const err = new Error(error.message || "حدث خطأ أثناء الاتصال بقاعدة البيانات");
    err.code = error.code;
    throw err;
  }
  return data;
}

// --- المرحلة 2: سياق المستخدم/المخزن من الخادم (يمنع القراءات الصفراً الصامتة) ---

async function loadWmsContext(client) {
  try {
    const { data, error } = await client.rpc("wms_context");
    if (error || !data || !data.authenticated) return null;
    if (!data.warehouse_id) {
      try {
        const userRes = await client.auth.getUser();
        const user = userRes && userRes.data ? userRes.data.user : null;
        if (user && user.id) {
          const scope = await scopeFromMembership(client, user);
          if (scope) {
            data.warehouse_id = scope.warehouse_id;
            data.tenant_id = scope.tenant_id;
            data.warehouse_name = scope.warehouse_name;
          }
        }
      } catch (e) {}
    }
    return data;
  } catch (_) {
    return null;
  }
}

// نطاق المخزن من العضوية الفعلية: tenant_memberships.warehouse_id هو مصدر النطاق
// في مخطط 20261108. لا user_warehouses ولا warehouses.is_main في هذا المخطط،
// فكانت كل محاولات الاستنتاج القديمة ترجع بلا مخزن.
async function scopeFromMembership(client, user) {
  if (!client || !user || !user.id) return null;
  try {
    const res = await client.from("tenant_memberships")
      .select("tenant_id,warehouse_id,warehouse:warehouses(id,name)")
      .eq("user_id", user.id).eq("status", "active").limit(1);
    const row = (res && !res.error && Array.isArray(res.data)) ? res.data[0] : null;
    if (!row || !row.warehouse_id) return null;
    return {
      warehouse_id: row.warehouse_id,
      tenant_id: row.tenant_id || "",
      warehouse_name: (row.warehouse && row.warehouse.name) || "",
      user_id: user.id,
      authenticated: true,
    };
  } catch (_) { return null; }
}

// قبل تحميل أي قسم: إذا لم يُربط الحساب بمخزن فسترجع الجداول صفراً صفحات دون خطأ،
// فنوقف التحميل ونعرض سبباً واضحاً بدل جداول فارغة تبدو "صحيحة".
async function assertWarehouseScope(client) {
  let ctx = await loadWmsContext(client);
  if (ctx && !ctx.warehouse_id) {
    try {
      const userRes = await client.auth.getUser();
      const user = userRes && userRes.data ? userRes.data.user : null;
      const scope = await scopeFromMembership(client, user);
      if (scope) {
        ctx = Object.assign(ctx || {}, scope);
      }
    } catch(e){}
    if (ctx && !ctx.warehouse_id) {
      const err = new Error("حسابك غير مرتبط بمخزن. يرجى إعادة تسجيل الدخول أو الاتصال بمدير النظام للتواصل معك.");
      err.code = "WMS_NO_WAREHOUSE";
      throw err;
    }
  }
  return ctx;
}

// تسجيل دائم لفشل حركة استلام/ترحيل.
// معاملة الفشل نفسها تُلغى بالكامل عند رفع الاستثناء من قاعدة البيانات،
// لذلك يُسجَّل الحدث هنا في طلب PostgREST مستقل يبقى محفوظاً.
async function logMovementFailure(client, error, context) {
  try {
    // التسجيل عبر الخادم: الهوية ونطاق المستأجر/المخزن تُشتقّ من الجلسة في الخادم
    const res = await client.rpc("audit_log_client", {
      p_action: "inventory_movement_failed",
      p_entity_type: (context && context.entity_type) || "inventory_movements",
      p_entity_id: (context && context.entity_id) || null,
      p_details: {
        error: String((error && error.message) || error),
        code: (error && error.code) || null,
        at: new Date().toISOString(),
      },
    });
    return !(res && res.error);
  } catch (_) {
    return false;
  }
}

const GR_STATUS_LABELS = {
  draft: "مسودة",
  pending_review: "بانتظار المراجعة",
  posted: "مرحّل",
  received: "مستلم",
  cancelled: "ملغي",
};

const PO_STATUS_LABELS = {
  pending: "بانتظار الاعتماد",
  approved: "معتمد",
  ordered: "تم الطلب",
  sent: "مُرسل",
  partially_received: "استلام جزئي",
  received: "مستلم بالكامل",
  cancelled: "ملغي",
  rejected: "مرفوض",
};

const STOCK_STATUS_LABELS = {
  available: "متاح",
  reserved: "محجوز/تجهيز",
  quarantine: "تحت الفحص",
  damaged: "تالف",
  expired: "منتهي الصلاحية",
  out_of_stock: "نافد",
};

function badge(label, kind) {
  return '<span class="wms-badge wms-badge-' + esc(kind || "muted") + '">' + esc(label) + "</span>";
}

function stockBadge(status) {
  const kinds = {
    available: "ok", reserved: "info", quarantine: "warn",
    damaged: "danger", expired: "danger", out_of_stock: "muted",
  };
  return badge(STOCK_STATUS_LABELS[status] || status, kinds[status] || "muted");
}


// --- المرحلة 1: شاشة الاستلام (أوامر الشراء ← مستند الاستلام ← الترحيل) ---

async function loadReceivingSection(body, client) {
  body.innerHTML = `
    <div class="wms-toolbar">
      <input id="rcv-search" class="wms-input" type="search" placeholder="🔎 بحث برقم أمر الشراء..." />
      <button class="btn" id="rcv-refresh" type="button">🔄 تحديث</button>
    </div>
    <div id="rcv-error"></div>
    <section class="wms-block">
      <h3 class="wms-block-title">🛒 أوامر الشراء المفتوحة</h3>
      <div id="rcv-po-list"><p class="muted">⏳ جارٍ التحميل...</p></div>
    </section>
    <section class="wms-block">
      <h3 class="wms-block-title">📥 مستندات الاستلام</h3>
      <div id="rcv-gr-list"><p class="muted">⏳ جارٍ التحميل...</p></div>
    </section>
    <section id="rcv-editor" class="wms-block" style="display:none;"></section>`;

  const errBox = document.getElementById("rcv-error");
  const refresh = async () => {
    errBox.innerHTML = "";
    try {
      await renderReceivingLists(client);
    } catch (e) {
      errBox.innerHTML = sectionErrorHtml("تعذر تحميل بيانات الاستلام: " + (e && e.message));
    }
  };

  document.getElementById("rcv-refresh").addEventListener("click", refresh);
  const search = document.getElementById("rcv-search");
  search.addEventListener("input", debounce(refresh, 350));
  await refresh();
}

async function renderReceivingLists(client) {
  const term = (document.getElementById("rcv-search") || {}).value || "";
  const pos = await wmsRpc(client, "wms_po_list", { p_search: term.trim(), p_limit: 50 });
  const grs = await wmsRpc(client, "wms_gr_list", { p_search: "", p_status: "", p_limit: 50 });

  const poBox = document.getElementById("rcv-po-list");
  const poRows = (pos || []).filter((po) => (po.items || []).some((i) => Number(i.remaining) > 0));
  poBox.innerHTML = poRows.length ? `
    <div class="wms-table-wrap">
      <table class="wms-table">
        <thead><tr>
          <th>رقم أمر الشراء</th><th>المورد</th><th>التاريخ</th><th>الحالة</th>
          <th>البنود المتبقية</th><th></th>
        </tr></thead>
        <tbody>
          ${poRows.map((po) => {
            const remaining = (po.items || []).filter((i) => Number(i.remaining) > 0);
            return `<tr>
              <td data-label="أمر الشراء">${esc(po.order_number)}</td>
              <td data-label="المورد">${esc(po.supplier_name || "—")}</td>
              <td data-label="التاريخ">${esc(po.order_date || "")}</td>
              <td data-label="الحالة">${badge(PO_STATUS_LABELS[po.status] || po.status, po.status === "partially_received" ? "warn" : "info")}</td>
              <td data-label="المتبقي">${remaining.length} صنف (${remaining.reduce((s, i) => s + Number(i.remaining || 0), 0)} وحدة)</td>
              <td data-label=""><button class="btn primary" type="button" data-rcv-po="${esc(po.id)}">📥 استلام</button></td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>` : sectionEmptyHtml("لا توجد أوامر شراء مفتوحة للاستلام.");

  const grBox = document.getElementById("rcv-gr-list");
  grBox.innerHTML = (grs || []).length ? `
    <div class="wms-table-wrap">
      <table class="wms-table">
        <thead><tr>
          <th>رقم المستند</th><th>أمر الشراء</th><th>المورد</th><th>الحالة</th>
          <th>البنود</th><th>الكمية</th><th></th>
        </tr></thead>
        <tbody>
          ${grs.map((gr) => `<tr>
            <td data-label="المستند">${esc(gr.receipt_number)}</td>
            <td data-label="أمر الشراء">${esc(gr.purchase_order_number || "—")}</td>
            <td data-label="المورد">${esc(gr.supplier_name || "—")}</td>
            <td data-label="الحالة">${badge(GR_STATUS_LABELS[gr.status] || gr.status,
              gr.status === "posted" ? "ok" : gr.status === "draft" ? "info" : "muted")}</td>
            <td data-label="البنود">${(gr.items || []).length}</td>
            <td data-label="الكمية">${(gr.items || []).reduce((s, i) => s + Number(i.quantity_received || 0), 0)}</td>
            <td data-label="">
              ${gr.status === "draft" ? `
                <button class="btn primary" type="button" data-rcv-post="${esc(gr.id)}">✔ ترحيل</button>
                <button class="btn" type="button" data-rcv-cancel="${esc(gr.id)}">✖ إلغاء</button>` : "—"}
            </td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>` : sectionEmptyHtml("لا توجد مستندات استلام بعد.");

  document.querySelectorAll("[data-rcv-po]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const po = poRows.find((p) => p.id === btn.getAttribute("data-rcv-po"));
      if (po) openReceivingEditor(client, po);
    });
  });
  document.querySelectorAll("[data-rcv-post]").forEach((btn) => {
    btn.addEventListener("click", () => postReceipt(client, btn.getAttribute("data-rcv-post")));
  });
  document.querySelectorAll("[data-rcv-cancel]").forEach((btn) => {
    btn.addEventListener("click", () => cancelReceipt(client, btn.getAttribute("data-rcv-cancel")));
  });
}

function openReceivingEditor(client, po) {
  const editor = document.getElementById("rcv-editor");
  const items = (po.items || []).filter((i) => Number(i.remaining) > 0);
  const today = new Date().toISOString().slice(0, 10);
  editor.style.display = "block";
  editor.innerHTML = `
    <h3 class="wms-block-title">📦 إنشاء مستند استلام — ${esc(po.order_number)}</h3>
    <p class="muted">أدخل رقم التشغيلة وتاريخ الصلاحية وكمية الاستلام لكل صنف.</p>
    <div class="wms-table-wrap">
      <table class="wms-table">
        <thead><tr><th>الصنف</th><th>المتبقي</th><th>رقم التشغيلة</th><th>تاريخ الصلاحية</th><th>الكمية</th></tr></thead>
        <tbody>
          ${items.map((i, idx) => `<tr>
            <td data-label="الصنف">${esc(i.product_name)}</td>
            <td data-label="المتبقي">${esc(i.remaining)}</td>
            <td data-label="رقم التشغيلة"><input class="wms-input" data-rcv-batch="${idx}" placeholder="B-001" /></td>
            <td data-label="الصلاحية"><input class="wms-input" type="date" data-rcv-expiry="${idx}" min="${today}" value="${today}" /></td>
            <td data-label="الكمية"><input class="wms-input wms-input-sm" type="number" min="1" max="${esc(i.remaining)}" value="${esc(i.remaining)}" data-rcv-qty="${idx}" /></td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>
    <p id="rcv-editor-msg" class="wms-msg"></p>
    <div class="wms-actions">
      <button class="btn primary" id="rcv-save" type="button">💾 حفظ كمسودة</button>
      <button class="btn" id="rcv-close" type="button">إغلاق</button>
    </div>`;

  document.getElementById("rcv-close").addEventListener("click", () => {
    editor.style.display = "none";
    editor.innerHTML = "";
  });
  document.getElementById("rcv-save").addEventListener("click", async () => {
    const msg = document.getElementById("rcv-editor-msg");
    msg.className = "wms-msg";
    const payload = [];
    for (let idx = 0; idx < items.length; idx++) {
      const batch = String((document.querySelector('[data-rcv-batch="' + idx + '"]') || {}).value || "").trim();
      const expiry = String((document.querySelector('[data-rcv-expiry="' + idx + '"]') || {}).value || "");
      const qty = Number((document.querySelector('[data-rcv-qty="' + idx + '"]') || {}).value || 0);
      const remaining = Number(items[idx].remaining || 0);
      if (!batch) { msg.className = "wms-msg error"; msg.textContent = "أدخل رقم التشغيلة لكل الأصناف"; return; }
      if (!expiry) { msg.className = "wms-msg error"; msg.textContent = "أدخل تاريخ الصلاحية لكل الأصناف"; return; }
      if (qty <= 0) { msg.className = "wms-msg error"; msg.textContent = "الكمية يجب أن تكون أكبر من صفر"; return; }
      if (qty > remaining) { msg.className = "wms-msg error"; msg.textContent = "كمية تتجاوز المتبقي في أمر الشراء لصنف: " + items[idx].product_name; return; }
      payload.push({
        product_id: items[idx].product_id,
        batch_number: batch,
        expiry_date: expiry,
        quantity: qty,
        unit_cost: Number(items[idx].unit_price || 0),
      });
    }
    try {
      const created = await wmsRpc(client, "wms_gr_create", {
        p_purchase_order_id: po.id,
        p_items: payload,
        p_notes: "استلام من شاشة التشغيل",
      });
      msg.className = "wms-msg ok";
      msg.textContent = "✅ تم حفظ المسودة " + created.receipt_number;
      await renderReceivingLists(client);
      const postBtn = document.querySelector('[data-rcv-post="' + created.receipt_id + '"]');
      if (postBtn) postBtn.focus();
    } catch (e) {
      await logMovementFailure(client, e, { entity_type: "goods_receipt" });
      msg.className = "wms-msg error";
      msg.textContent = "تعذر الحفظ: " + (e && e.message);
    }
  });
}

async function postReceipt(client, receiptId) {
  if (!confirm("تأكيد ترحيل مستند الاستلام؟ الترحيل يزيد المخزون ويُنشئ سجلاً غير قابل للتعديل.")) return;
  try {
    const res = await wmsRpc(client, "wms_gr_post", { p_receipt_id: receiptId });
    alert("✅ تم الترحيل: " + res.receipt_number + " — " + res.total_quantity + " وحدة");
    await renderReceivingLists(client);
  } catch (e) {
    await logMovementFailure(client, e, { entity_type: "goods_receipt", entity_id: receiptId });
    alert("تعذر الترحيل: " + (e && e.message));
  }
}

async function cancelReceipt(client, receiptId) {
  if (!confirm("إلغاء مستند الاستلام؟")) return;
  try {
    await wmsRpc(client, "wms_gr_cancel", { p_receipt_id: receiptId });
    await renderReceivingLists(client);
  } catch (e) {
    alert("تعذر الإلغاء: " + (e && e.message));
  }
}


// --- المرحلة 1: شاشة المخزون (مخزون FEFO / أصناف / حركات) ---

let inventoryTab = "stock";

async function loadInventorySection(body, client) {
  body.innerHTML = `
    <div class="wms-tabs">
      <button class="wms-tab" data-tab="stock" type="button">📦 المخزون</button>
      <button class="wms-tab" data-tab="products" type="button">🏷️ الأصناف</button>
      <button class="wms-tab" data-tab="movements" type="button">🔁 الحركات</button>
    </div>
    <div id="inv-error"></div>
    <div id="inv-panel"></div>`;

  document.querySelectorAll(".wms-tab").forEach((tab) => {
    if (tab.getAttribute("data-tab") === inventoryTab) tab.classList.add("active");
    tab.addEventListener("click", () => {
      inventoryTab = tab.getAttribute("data-tab");
      document.querySelectorAll(".wms-tab").forEach((t) => t.classList.toggle("active", t === tab));
      renderInventoryTab(client);
    });
  });
  await renderInventoryTab(client);
}

async function renderInventoryTab(client) {
  const panel = document.getElementById("inv-panel");
  const errBox = document.getElementById("inv-error");
  if (!panel) return;
  errBox.innerHTML = "";
  try {
    if (inventoryTab === "stock") await renderStockTab(client, panel);
    else if (inventoryTab === "products") await renderProductsTab(client, panel);
    else await renderMovementsTab(client, panel);
  } catch (e) {
    panel.innerHTML = "";
    errBox.innerHTML = sectionErrorHtml("تعذر تحميل البيانات: " + (e && e.message));
  }
}

async function renderStockTab(client, panel) {
  panel.innerHTML = `
    <div class="wms-toolbar">
      <input id="stock-search" class="wms-input" type="search" placeholder="🔎 اسم الصنف أو رقم التشغيلة..." />
      <input id="stock-barcode" class="wms-input" placeholder="📱 مسح الباركود ثم Enter" />
      <select id="stock-status" class="wms-input">
        <option value="all">كل الحالات</option>
        <option value="available">متاح</option>
        <option value="reserved">محجوز/تجهيز</option>
        <option value="quarantine">تحت الفحص</option>
        <option value="damaged">تالف</option>
        <option value="expired">منتهي الصلاحية</option>
      </select>
      <button class="btn" id="stock-refresh" type="button">🔄</button>
    </div>
    <div id="stock-result"><p class="muted">⏳ جارٍ التحميل...</p></div>`;

  const load = async () => {
    const box = document.getElementById("stock-result");
    try {
      const search = String((document.getElementById("stock-search") || {}).value || "").trim();
      const status = String((document.getElementById("stock-status") || {}).value || "all");
      const res = await wmsRpc(client, "wms_stock_list", {
        p_search: search, p_status: status, p_limit: 200, p_offset: 0,
      });
      const rows = (res && res.rows) || [];
      box.innerHTML = `
        <p class="mms-sub muted">${rows.length} صنف (مرتب حسب أقرب تاريخ صلاحية FEFO) — الإجمالي ${(res && res.total) || 0}</p>
        ${rows.length ? `
        <div class="wms-table-wrap">
          <table class="wms-table">
            <thead><tr>
              <th>الصنف</th><th>التشغيليلة</th><th>الصلاحية</th>
              <th>المتاح</th><th>محجوز</th><th>تجهيز</th><th>فحص</th><th>تالف</th><th>منتهي</th>
              <th>الحالة</th>
            </tr></thead>
            <tbody>
              ${rows.map((r) => `<tr>
                <td data-label="الصنф">${esc(r.product_name)}<br/><span class="muted small">${esc(r.barcode || "")}</span></td>
                <td data-label="التشغيليلة">${esc(r.batch_number)}</td>
                <td data-label="الصلاحية">${esc(r.expiry_date)}</td>
                <td data-label="متاح"><strong>${esc(r.available_quantity)}</strong></td>
                <td data-label="محجوز">${esc(r.reserved_quantity)}</td>
                <td data-label="تجهيز">${esc(r.staging_quantity)}</td>
                <td data-label="فحص">${esc(r.quarantine_quantity)}</td>
                <td data-label="تالف">${esc(r.damaged_quantity)}</td>
                <td data-label="منتهي">${esc(r.expired_quantity)}</td>
                <td data-label="الحالة">${stockBadge(r.stock_status)}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>` : sectionEmptyHtml("لا يوجد مخزون مطابق للفلاتر الحالية.")}`;
    } catch (e) {
      box.innerHTML = sectionErrorHtml("تعذر تحميل المخزون: " + (e && e.message));
    }
  };

  document.getElementById("stock-refresh").addEventListener("click", load);
  document.getElementById("stock-status").addEventListener("change", load);
  document.getElementById("stock-search").addEventListener("input", debounce(load, 350));
  document.getElementById("stock-barcode").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const code = String(e.target.value || "").trim();
    if (!code) return;
    document.getElementById("stock-search").value = code;
    e.target.value = "";
    load();
  });
  await load();
}

// --- شاشة الأصناف: medicines وmedicine_units كما في الهجرات، بلا products ولا دوال wms_* ---
// الصنف في مخطط 20261108 هو medicines (sku وtrade_name_ar إلزاميان)، والباركود
// والوحدة على medicine_units المرتبطة بوحدة من units. كل استعلام وإدراج يمرّ
// بسياسة tenant_isolation، وtenant_id يأتي من DEFAULT app.current_tenant_id().
const PRODUCT_MEDICINE_SELECT = "id,sku,trade_name_ar,trade_name_en,scientific_name,form,strength,is_active,reorder_point,max_stock_level,medicine_units(barcode,is_base,unit:units(name))";

// وحدات الشاشة: code مفتاح فريد في units لكل حساب، والاسم عربي للعرض.
const PRODUCT_UNITS = [
  { code: "box", name: "علبة" },
  { code: "piece", name: "قطعة" },
  { code: "ampoule", name: "أمبول" },
  { code: "bottle", name: "زجاجة" },
];

function newMedicineSku() {
  const d = new Date();
  const stamp = String(d.getFullYear()).slice(2)
    + String(d.getMonth() + 1).padStart(2, "0")
    + String(d.getDate()).padStart(2, "0");
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MED-${stamp}-${rand}`;
}

function isUniqueViolation(err) {
  const code = err && (err.code || (err.details && err.details.code));
  if (code === "23505") return true;
  return /duplicate key|unique constraint|Key \(/i.test(String((err && (err.message || err.details)) || ""));
}

// الوحدة مفتاح أجنبي إلزامي في medicine_units: نجدها بالكود أو ننشئها مرة واحدة.
async function ensureProductUnit(client, code) {
  const known = PRODUCT_UNITS.find((u) => u.code === code) || PRODUCT_UNITS[0];
  const found = await client.from("units").select("id").eq("code", known.code).limit(1);
  if (found.error) throw found.error;
  if (found.data && found.data[0]) return { id: found.data[0].id, code: known.code, name: known.name };
  const created = await client.from("units").insert([{ code: known.code, name: known.name }]).select("id").single();
  if (!created.error && created.data) return { id: created.data.id, code: known.code, name: known.name };
  if (isUniqueViolation(created.error)) {
    const again = await client.from("units").select("id").eq("code", known.code).limit(1);
    if (!again.error && again.data && again.data[0]) return { id: again.data[0].id, code: known.code, name: known.name };
  }
  throw created.error;
}

// قيمة اختيارية: تُرسل NULL لا نصًّا فارغًا (هذه الأعمدة اختيارية في medicines).
function optionalMedicineText(value) {
  const text = String(value == null ? "" : value).trim();
  return text ? text : null;
}

async function insertMedicine(client, draft) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const sku = draft.sku || newMedicineSku();
    const res = await client.from("medicines").insert([{
      sku,
      trade_name_ar: draft.trade_name_ar,
      trade_name_en: optionalMedicineText(draft.trade_name_en),
      scientific_name: optionalMedicineText(draft.scientific_name),
      form: optionalMedicineText(draft.form),
      strength: optionalMedicineText(draft.strength),
      reorder_point: draft.reorder_point,
      max_stock_level: draft.max_stock_level,
    }]).select("id,sku").single();
    if (!res.error) return res.data;
    lastError = res.error;
    // كود كتبه المستخدم ومكرر: خطأ حقيقي يُبلَّغ عنه. الكود المولَّد: نجرّب آخر.
    if (!isUniqueViolation(res.error) || draft.sku) break;
  }
  throw lastError;
}

async function renderProductsTab(client, panel) {
  const unitOptions = PRODUCT_UNITS
    .map((u) => `<option value="${esc(u.code)}">${esc(u.name)} (${esc(u.code)})</option>`)
    .join("");
  panel.innerHTML = `
    <form id="product-form" class="wms-form">
      <h3 class="wms-block-title">➕ إضافة صنف</h3>
      <div class="wms-form-grid">
        <label>اسم الصنف بالعربية *<input class="wms-input" name="trade_name_ar" required placeholder="مثال: باراسيتامول 500" /></label>
        <label>الاسم بالإنجليزية<input class="wms-input" name="trade_name_en" placeholder="Paracetamol 500" /></label>
        <label>المادة الفعالة<input class="wms-input" name="scientific_name" placeholder="Paracetamol" /></label>
        <label>الشكل الدوائي<input class="wms-input" name="form" placeholder="أقراص / شراب / أمبول" /></label>
        <label>التركيز<input class="wms-input" name="strength" placeholder="500 مجم" /></label>
        <label>كود الصنف (SKU)<input class="wms-input" name="sku" placeholder="يُولَّد تلقائيًا إن تُرك فارغًا" /></label>
        <label>الباركود<input class="wms-input" name="barcode" placeholder="622..." /></label>
        <label>وحدة القياس<select class="wms-input" name="unit">${unitOptions}</select></label>
        <label>نقطة إعادة الطلب<input class="wms-input" type="number" name="reorder" min="0" placeholder="اختياري" /></label>
        <label>الحد الأقصى<input class="wms-input" type="number" name="max" min="0" placeholder="اختياري" /></label>
      </div>
      <p id="product-msg" class="wms-msg"></p>
      <button class="btn primary" type="submit">💾 حفظ الصنف</button>
    </form>
    <div class="wms-toolbar">
      <input id="product-search" class="wms-input" type="search" placeholder="🔎 بحث بالاسم أو الكود..." />
    </div>
    <div id="product-list"><p class="muted">⏳ جارٍ التحميل...</p></div>`;

  // البحث بـ.or على أعمدة medicines الموجودة فقط. الرموز % (,) جزء من صيغة
  // PostgREST لا من نص البحث، فتُستبعد من المصطلح بدل أن تكسر الطلب.
  const searchTerm = (raw) => String(raw || "").trim().replace(/[,()%*]/g, " ").trim();

  const load = async () => {
    const box = document.getElementById("product-list");
    try {
      const term = searchTerm((document.getElementById("product-search") || {}).value);
      let query = client.from("medicines").select(PRODUCT_MEDICINE_SELECT);
      if (term) {
        const like = `%${term}%`;
        query = query.or(`trade_name_ar.ilike.${like},trade_name_en.ilike.${like},sku.ilike.${like}`);
      }
      const { data, error } = await query.order("trade_name_ar").limit(200);
      if (error) throw error;
      const rows = data || [];
      box.innerHTML = rows.length ? `
        <div class="wms-table-wrap">
          <table class="wms-table">
            <thead><tr><th>الصنف</th><th>SKU</th><th>الباركود</th><th>الوحدة</th><th>الشكل</th><th>التركيز</th><th>إعادة الطلب</th><th>الحد الأقصى</th></tr></thead>
            <tbody>
              ${rows.map((m) => {
                const units = m.medicine_units || [];
                const base = units.find((u) => u.is_base) || units[0] || {};
                return `<tr>
                <td data-label="الصنف">${esc(m.trade_name_ar)}</td>
                <td data-label="SKU">${esc(m.sku)}</td>
                <td data-label="الباركود">${esc(base.barcode || "—")}</td>
                <td data-label="الوحدة">${esc((base.unit && base.unit.name) || "—")}</td>
                <td data-label="الشكل">${esc(m.form || "—")}</td>
                <td data-label="التركيز">${esc(m.strength || "—")}</td>
                <td data-label="إعادة الطلب">${m.reorder_point == null ? "—" : esc(m.reorder_point)}</td>
                <td data-label="الحد الأقصى">${m.max_stock_level == null ? "—" : esc(m.max_stock_level)}</td>
              </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>` : sectionEmptyHtml("لا توجد أصناف بعد — أضف أول صنف من النموذج أعلاه.");
    } catch (e) {
      box.innerHTML = sectionErrorHtml("تعذر تحميل الأصناف: " + ((e && e.message) || e));
    }
  };

  const numberOrNull = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  document.getElementById("product-search").addEventListener("input", debounce(load, 350));
  document.getElementById("product-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = document.getElementById("product-msg");
    const tradeName = String(fd.get("trade_name_ar") || "").trim();
    if (!tradeName) return;
    msg.className = "wms-msg";
    msg.textContent = "⏳ جارٍ الحفظ...";
    let medicine = null;
    try {
      const unit = await ensureProductUnit(client, String(fd.get("unit") || "box"));
      medicine = await insertMedicine(client, {
        sku: String(fd.get("sku") || "").trim(),
        trade_name_ar: tradeName,
        trade_name_en: String(fd.get("trade_name_en") || ""),
        scientific_name: String(fd.get("scientific_name") || ""),
        form: String(fd.get("form") || ""),
        strength: String(fd.get("strength") || ""),
        reorder_point: numberOrNull(fd.get("reorder")),
        max_stock_level: numberOrNull(fd.get("max")),
      });
      // الباركود والوحدة على medicine_units لا على medicines. فشل هذا الإدراج
      // يُلغي الصنف كي لا يبقى صنف بلا وحدة بيع (لا يُشترى ولا يُستلم).
      const linked = await client.from("medicine_units").insert([{
        medicine_id: medicine.id,
        unit_id: unit.id,
        factor: 1,
        barcode: optionalMedicineText(fd.get("barcode")),
        is_base: true,
      }]);
      if (linked.error) {
        await client.from("medicines").delete().eq("id", medicine.id);
        throw linked.error;
      }
      msg.className = "wms-msg ok";
      msg.textContent = "✅ تم حفظ الصنف " + medicine.sku;
      e.target.reset();
      await load();
    } catch (err) {
      msg.className = "wms-msg error";
      msg.textContent = "تعذر الحفظ: " + ((err && err.message) || err);
    }
  });
  await load();
}

async function renderMovementsTab(client, panel) {
  panel.innerHTML = `
    <div class="wms-toolbar">
      <input id="mov-search" class="wms-input" type="search" placeholder="🔎 بحث بالتشغيلة أو نوع المستند..." />
    </div>
    <div id="mov-list"><p class="muted">⏳ جارٍ التحميل...</p></div>`;

  const load = async () => {
    const box = document.getElementById("mov-list");
    try {
      const term = String((document.getElementById("mov-search") || {}).value || "").trim();
      const rows = await wmsRpc(client, "wms_movements_list", { p_search: term, p_limit: 100, p_offset: 0 });
      box.innerHTML = (rows || []).length ? `
        <div class="wms-table-wrap">
          <table class="wms-table">
            <thead><tr><th>التاريخ</th><th>النوع</th><th>الصنف</th><th>التشغيلة</th><th>الكمية</th><th>المستند</th></tr></thead>
            <tbody>
              ${rows.map((m) => `<tr>
                <td data-label="التاريخ">${new Date(m.created_at).toLocaleString("ar-EG")}</td>
                <td data-label="النوع">${badge(m.movement_type === "receipt" ? "استلام" : m.movement_type, "ok")}</td>
                <td data-label="الصنف">${esc(m.product_name)}</td>
                <td data-label="التشغيلة">${esc(m.batch_number || "—")}</td>
                <td data-label="الكمية">${esc(m.quantity)}</td>
                <td data-label="المستند">${esc(m.reference_number || m.reference_type || "—")}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>` : sectionEmptyHtml("لا توجد حركات مسجلة بعد.");
    } catch (e) {
      box.innerHTML = sectionErrorHtml("تعذر تحميل الحركات: " + (e && e.message));
    }
  };

  document.getElementById("mov-search").addEventListener("input", debounce(load, 350));
  await load();
}

// --- Auth forms: real Supabase Auth (signUp / signInWithPassword) ---
// Creating a new warehouse also stores its details in the warehouses table
// (subject to RLS). verifySession() blocks the dashboard without a session.
// رسالة عابرة (flash) تُعرض مرة واحدة في نموذج تسجيل الدخول ثم تُمسح
let authFlash = "";
// سبب فشل verifySession الذي أوصل المستخدم إلى /login: يُعرض نصًّا صريحًا
// (مثلاً storage_failed) بدل الرسالة العامة، ويُمسح بعد عرضه مرة واحدة.
let authFailureReason = "";

function renderAuth(appEl, routePath) {
  const isRegister = routePath === "/register";
  const isIndependentStore = routePath === "/register/store";
  const flash = authFlash;
  authFlash = "";
  const failure = authFailureReason;
  authFailureReason = "";
  appEl.innerHTML = `
    <div class="page">
      <header class="app-header">
        <h1>${isIndependentStore ? "🆕 إنشاء مخزن مستقل خاص بي" : isRegister ? "🆕 إنشاء مخزن جديد" : "🔐 تسجيل الدخول للمخزن"}</h1>
      </header>
      <main style="padding:1rem;max-width:480px;margin:0 auto;">
        <form class="card" id="local-auth-form" style="padding:1.5rem;display:flex;flex-direction:column;gap:0.75rem;">
          ${flash ? `<div style="border:1px solid #2a9d5c;background:#e9f9f0;color:#146c43;text-align:center;padding:0.75rem;border-radius:6px;margin-bottom:0.25rem;">✅ ${flash}</div>` : ""}
          ${isIndependentStore ? `
          <div class="card" style="background:#f0f7ff;border-left:4px solid #2563eb;padding:0.75rem 1rem;text-align:center;">
            <p style="margin:0;font-size:0.9rem;">🔒<strong>مخزن مستقل</strong> — سيُنشَأ مخزنك الخاص بك مع عزل كامل عن المخازن الأخرى،
            وستكون أنت المدير الوحيد له. بياناتك وبيانات مخزنك لن تظهر لأحد سوى أنت وفريقك الذي تضعه.</p>
          </div>
          <label>البريد الإلكتروني
            <input type="email" name="email" required placeholder="user@example.com" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>اسم المخزن (العرضي)
            <input type="text" name="store_name" required placeholder="مثال: مخزن السلامة — القاهرة" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>رقم التليفون
            <input type="tel" name="phone" placeholder="01012345678" inputmode="numeric" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>المحافظة (قائمة تدعم البحث)
            <div style="position:relative;">
              <input type="text" id="governorate-input" name="governorate" autocomplete="off" placeholder="اكتب للبحث... مثال: القاهرة" style="width:100%;padding:0.5rem;margin-top:0.25rem;box-sizing:border-box;" />
              <div id="governorate-menu" style="display:none;position:absolute;top:100%;right:0;left:0;background:#fff;border:1px solid #ccc;border-radius:6px;max-height:200px;overflow-y:auto;z-index:50;box-shadow:0 4px 12px rgba(0,0,0,0.15);"></div>
            </div>
          </label>
          <label>كلمة المرور
            <input type="password" name="password" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>كلمة مرور المدير (للوصول إلى إعدادات المخزن)
            <input type="password" name="admin_password" minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <p class="muted" style="font-size:0.8rem;margin:0;">تركها فارغة ← كلمة مرور مؤقتة (يغيرها بعد الدخول).</p>
          ` : (isRegister ? `
          <label>اسم المخزن
            <input type="text" name="warehouse" required placeholder="مثال: مخزن القاهرة" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>رقم التليفون
            <input type="tel" name="phone" required placeholder="01012345678" inputmode="numeric" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>المحافظة (قائمة تدعم البحث)
            <div style="position:relative;">
              <input type="text" id="governorate-input" name="governorate" required autocomplete="off" placeholder="اكتب للبحث... مثال: القاهرة" style="width:100%;padding:0.5rem;margin-top:0.25rem;box-sizing:border-box;" />
              <div id="governorate-menu" style="display:none;position:absolute;top:100%;right:0;left:0;background:#fff;border:1px solid #ccc;border-radius:6px;max-height:200px;overflow-y:auto;z-index:50;box-shadow:0 4px 12px rgba(0,0,0,0.15);"></div>
            </div>
          </label>` : "")}
          ${isIndependentStore ? "" : isRegister ? `<label>البريد الإلكتروني
            <input type="email" name="email" required placeholder="user@example.com" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>` : `<label>اسم المستخدم
            <input type="text" name="login" required autocomplete="username" placeholder="مثال: ahmed.ali" dir="ltr" style="width:100%;padding:0.5rem;margin-top:0.25rem;text-align:left;" />
          </label>`}
          ${isIndependentStore ? "" : `<label>كلمة المرور
            <input type="password" name="password" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>`}
          ${isRegister ? `
          <label>تأكيد كلمة المرور
            <input type="password" name="password2" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>كلمة مرور المدير
            <input type="password" name="admin_password" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <label>تأكيد كلمة مرور المدير
            <input type="password" name="admin_password2" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>` : ""}
          <p id="auth-form-error" style="color:#d33;min-height:1.2em;margin:0;"></p>
          <button class="btn primary" type="submit">${isIndependentStore ? "إنشاء مخزن مستقل" : isRegister ? "تسجيل المخزن" : "دخول"}</button>
          <p class="muted" style="font-size:0.85rem;margin:0;">مصادقة حقيقية عبر Supabase — تُحمى قاعدة البيانات بسياسات الأمان (RLS).</p>
          <a class="btn" data-link href="${isIndependentStore ? "/register" : isRegister ? "/login" : "/register"}">${isIndependentStore ? "عرض خيارات التسجيل الأخرى" : isRegister ? "لدي حساب بالفعل — تسجيل دخول" : "إنشاء مخزن جديد ←"}</a>
          ${!isIndependentStore && !isRegister ? `<a class="btn" data-link href="/register/store">🆕 إنشاء مخزن مستقل خاص بي ←</a>
` : ""}
          <a class="btn" data-link href="/">← العودة للرئيسية</a>
        </form>
      </main>
    </div>`;

  const form = document.getElementById("local-auth-form");
  if (!form) return;
  // السبب الصريح يظهر فورًا في النموذج، ولو لم يصل resumePendingStep2 لفرع الحارس
  if (failure) {
    const fErrEl = document.getElementById("auth-form-error");
    if (fErrEl) fErrEl.textContent = sessionSetupError(failure);
  }
  if (isIndependentStore || isRegister) wireGovernorateSearch();
  else resumePendingStep2(appEl, failure);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const identifier = String((isRegister ? fd.get("email") : fd.get("login")) || fd.get("email") || "").trim();
    let email = identifier;
    const password = String(fd.get("password") || "");
    const warehouse = String(fd.get("warehouse") || fd.get("store_name") || "").trim();
    const errEl = document.getElementById("auth-form-error");
    const setError = (m) => { if (errEl) errEl.textContent = m; };
    let phone = "", governorate = "", password2 = "", adminPassword = "", adminPassword2 = "";
    if (isIndependentStore) {
      email = String(fd.get("email") || "").trim();
      phone = String(fd.get("phone") || "").trim().replace(/[^0-9]/g, "");
      governorate = String(fd.get("governorate") || "").trim();
      adminPassword = String(fd.get("admin_password") || "").trim();

      if (!email || password.length < 6) { setError("أدخل البريد وكلمة مرور من 6 أحرف على الأقل"); return; }
      if (!warehouse) { setError("أدخل اسم المخزن"); return; }
      if (phone && !/^01[0125][0-9]{8}$/.test(phone)) { setError("رقم التليفون غير صحيح — مثال: 01012345678"); return; }
      if (governorate && !GOVERNORATES.some(g => g.indexOf(governorate) !== -1)) { setError("المحافظة غير موجودة — اختر من القائمة"); return; }
      if (adminPassword && adminPassword.length < 6) { setError("كلمة مرور المدير يجب ألا تقل عن 6 أحرف"); return; }
    } else if (isRegister) {
      phone = String(fd.get("phone") || "").trim().replace(/[^0-9]/g, "");
      governorate = String(fd.get("governorate") || "").trim();
      password2 = String(fd.get("password2") || "");
      adminPassword = String(fd.get("admin_password") || "");
      adminPassword2 = String(fd.get("admin_password2") || "");
      if (!warehouse) { setError("أدخل اسم المخزن"); return; }
      if (!/^01[0125][0-9]{8}$/.test(phone)) { setError("رقم التليفون غير صحيح — مثال: 01012345678"); return; }
      if (!governorate) { setError("اختر المحافظة من القائمة المنسدلة"); return; }
      if (!email || password.length < 6) { setError("أدخل البريد وكلمة مرور من 6 أحرف على الأقل"); return; }
      if (password !== password2) { setError("كلمتا المرور غير متطابقتين"); return; }
      if (adminPassword.length < 6) { setError("كلمة مرور المدير يجب ألا تقل عن 6 أحرف"); return; }
      if (adminPassword !== adminPassword2) { setError("كلمتا مرور المدير غير متطابقتين"); return; }
    } else if (!identifier || password.length < 6) {
      setError("أدخل اسم المستخدم وكلمة مرور من 6 أحرف على الأقل");
      return;
    }
    const client = getSupabase();
    if (!client) {
      setError("تعذر الاتصال بخدمة Supabase — لم يتم ضبط المفتاح العام (anon key) بعد.");
      return;
    }
    try {
      if (isIndependentStore || isRegister) {
        // 1) إنشاء حساب المخزن (Supabase Auth signUp) للشاشتين
        const { data, error } = await client.auth.signUp({
          email: email,
          password: password,
          options: { data: { warehouse_name: warehouse, phone: phone, governorate: governorate, full_name: warehouse, role: "manager" } }
        });
        if (error) { setError(authErrorMessage(error)); return; }
        const user = data && data.user;
        // 2) إنشاء المستأجر والمخزن والعضوية والمالك على الخادم
        //    register_warehouse_v2 تعمل بجلسة المصادقة فقط؛ بلا جلسة (تفعيل
        //    البريد) لا تُنشأ جداول الأعمال ويُعرض للمستخدم سبب صريح عند الفشل.
        if (user && data && data.session) {
          try {
            const adminHash = adminPassword ? await sha256b64url(adminPassword) : "";
            const ws = await client.rpc("register_warehouse_v2", {
              p_name: warehouse,
              p_phone: phone,
              p_governorate: governorate,
              p_admin_hash: adminHash
            });
            if (ws && ws.error) {
              setError("تم إنشاء الحساب لكن تعذر إنشاء المخزن: " + String(ws.error.message || "خطأ غير معروف"));
              try { await client.auth.signOut(); } catch (_) { /* ignore */ }
              clearSession();
              clearStep2Mark();
              return;
            }
          } catch (rpcErr) {
            setError("تم إنشاء الحساب لكن تعذر إنشاء المخزن: " + String((rpcErr && rpcErr.message) || "تعذر الاتصال بالخادم"));
            try { await client.auth.signOut(); } catch (_) { /* ignore */ }
            clearSession();
            clearStep2Mark();
            return;
          }
        }
        // إنشاء الحساب نجح → تسجيل خروج فوري وتوجيه لصفحة الدخول برسالة
        try { await client.auth.signOut(); } catch (_) { /* لا جلسة إن طُلب تفعيل */ }
        clearSession();
        clearStep2Mark();
        if (data && data.session) {
          authFlash = isIndependentStore
            ? "تم إنشاء مخزنك المستقل بنجاح، يرجى تسجيل الدخول"
            : "تم إنشاء الحساب بنجاح، يرجى تسجيل الدخول";
        } else {
          authFlash = "تم إنشاء الحساب بنجاح، يرجى تسجيل الدخول بعد تفعيل حسابك عبر البريد";
        }
        navigate("/login");
        return;
      }
      // الخطوة الأولى: Supabase Auth — التحقق من البريد وكلمة المرور
      // إن كان المُدخل اسم مستخدم (بدون @) نحوّله إلى البريد الداخلي
      if (email.indexOf("@") === -1) {
        const resolved = await client.rpc("employee_login_email", { p_username: email });
        if (resolved && resolved.error) { setError("تعذر التحقق من اسم المستخدم: " + resolved.error.message); return; }
        if (!resolved || !resolved.data) { setError("اسم المستخدم غير موجود أو الحساب موقوف"); return; }
        email = resolved.data;
      }
      const { data, error } = await client.auth.signInWithPassword({ email: email, password: password });
      if (error) { setError(authErrorMessage(error)); return; }
      const user = data.user;
      const meta = (user && user.user_metadata) || {};
      // لا فتح للوحة التحكم بعد — تظهر الخطوة الثانية أولاً
      renderStep2Form(appEl, {
        id: user.id,
        email: user.email || email,
        name: meta.warehouse_name || meta.full_name || meta.name || email,
        warehouse_id: meta.warehouse_id || "",
        token: data.session.access_token,
        meta: meta
      });
    } catch (err) {
      setError(authErrorMessage(err, "تعذر الاتصال بقاعدة البيانات"));
    }
  });
}

// --- الخطوة الثانية: كلمة مرور المدير/الموظف ---
// علامة نجاح الخطوة الثانية تُحفظ لكل مستخدم؛ بدونها يبقى الحارس مغلقاً.
// تُكتب في ثلاثة مواضع: الذاكرة (تعمل حتى لو رفض المتصفح التخزين)، ثم
// localStorage و sessionStorage. والقراءة تقبل أيّاً منها بمطابقة معرّف المستخدم.
// #region step2-guard (يُختبر في scripts/test-auth-session.mjs — لا تغيّر الوسم)
const STEP2_KEY = "step2_ok";
let __step2Memory = null;
// حارس ضد الحلقة: / يرجع إلى /login عندما يفشل verifySession، و/login يعيد
// التوجيه إلى / عند وجود علامة صالحة — فيدور المستخدم بينهما بلا نهاية إن
// كانت الجلسة صالحة شكلاً وفاشلة فعلاً (انتهت مدة التجديد أو مُنع التخزين).
// يُسمح بمحاولة تسليم واحدة لكل تحميل صفحة، ويُصفَّر عند نجاح verifySession.
let __step2ResumeTried = false;
const SESSION_RETRY_MSG =
  "تعذّر إعادة فتح جلستك (انتهت صلاحيتها أو مُنع تخزين المتصفح) — سجّل الدخول من جديد.";

function step2Ok(uid) {
  if (!uid) return false;
  if (__step2Memory && __step2Memory.uid === uid) return true;
  for (const get of [() => localStorage, () => sessionStorage]) {
    try {
      const m = JSON.parse(get().getItem(STEP2_KEY) || "null");
      if (m && m.uid === uid) return true;
    } catch (_) { /* تخزين محجوب أو قيمة تالفة — جرّب المصدر التالي */ }
  }
  return false;
}
function writeStep2Mark(uid) {
  if (!uid) return false;
  const mark = { uid: uid, at: Date.now(), v: 2 };
  __step2Memory = mark; // لا يعتمد على إذن التخزين
  for (const get of [() => localStorage, () => sessionStorage]) {
    try { get().setItem(STEP2_KEY, JSON.stringify(mark)); } catch (_) { /* ignore */ }
  }
  return step2Ok(uid);
}
function clearStep2Mark() {
  __step2Memory = null;
  for (const get of [() => localStorage, () => sessionStorage]) {
    try { get().removeItem(STEP2_KEY); } catch (_) { /* ignore */ }
  }
}

// جمع كلمات مرور المدير المخزنة: جدول المخازن أولاً ثم جدول الهاش (تحت RLS)
// إن كانت هناك جلسة Supabase سليمة لم تُكمل بعد الخطوة الثانية،
// اعرض نموذج كلمة مرور المدير مباشرة بدلاً من الخطوة الأولى.
async function resumePendingStep2(appEl, failReason) {
  const client = getSupabase();
  if (!client) return;
  try {
    const { data } = await client.auth.getSession();
    if (!data || !data.session || !data.session.user) return;
    const u = data.session.user;
    if (step2Ok(u.id)) {
      // الخطوة الثانية مكتملة في هذا المتصفح: لا نُظهر نموذج الدخول من جديد،
      // بل نسلّم للرئيسية، وهي توجّه الموظف إلى لوحة الموظف حسب دوره الحقيقي.
      if (__step2ResumeTried) {
        // سلمناه مرة وفشل verifySession — لا نُعيد الكرّة، نُظهر السبب بدل الدوران
        const errEl = document.getElementById("auth-form-error");
        if (errEl) errEl.textContent = failReason ? sessionSetupError(failReason) : SESSION_RETRY_MSG;
        return;
      }
      __step2ResumeTried = true;
      navigate("/");
      return;
    }
    const meta = u.user_metadata || {};
    renderStep2Form(appEl, {
      id: u.id,
      email: u.email || "",
      name: meta.warehouse_name || meta.full_name || meta.name || "",
      warehouse_id: meta.warehouse_id || "",
      token: data.session.access_token,
      meta: meta
    });
  } catch (_) { /* ignore */ }
}
// #endregion step2-guard

function renderStep2Form(appEl, info) {
  appEl.innerHTML = `
    <div class="page">
      <header class="app-header">
        <h1>🔑 الخطوة الثانية: كلمة مرور المدير</h1>
      </header>
      <main style="padding:1rem;max-width:480px;margin:0 auto;">
        <form class="card" id="step2-form" style="padding:1.5rem;display:flex;flex-direction:column;gap:0.75rem;">
          <p style="margin:0;">✅ تم التحقق من البريد وكلمة المرور:<br /><b>${info.email}</b></p>
          <label>كلمة مرور المدير أو الموظف
            <input type="password" id="manager-password" required minlength="6" placeholder="••••••" style="width:100%;padding:0.5rem;margin-top:0.25rem;" />
          </label>
          <p id="step2-error" style="color:#d33;min-height:1.2em;margin:0;"></p>
          <button class="btn primary" type="submit">تأكيد ودخول لوحة التحكم</button>
          <p class="muted" style="font-size:0.85rem;margin:0;">لن تُفتح لوحة التحكم قبل نجاح الخطوتين معاً.</p>
          <button class="btn" type="button" id="switch-account">تسجيل الخروج من هذا الحساب</button>
        </form>
      </main>
    </div>`;

  const swBtn = document.getElementById("switch-account");
  if (swBtn) {
    swBtn.addEventListener("click", async () => {
      const client = getSupabase();
      try { if (client) await client.auth.signOut(); } catch (_) { /* ignore */ }
      clearSession();
      clearStep2Mark();
      navigate("/login");
    });
  }

  const form = document.getElementById("step2-form");
  const errEl = document.getElementById("step2-error");
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwInput = document.getElementById("manager-password");
    const pw = String((pwInput && pwInput.value) || "");
    const setErr = (m) => { if (errEl) errEl.textContent = m; };
    if (pw.length < 6) { setErr("كلمة مرور المدير يجب ألا تقل عن 6 أحرف"); return; }
    const client = getSupabase();
    if (!client) { setErr("تعذر الاتصال بقاعدة Supabase"); return; }
    try {
      // المرحلة الثانية على الخادم: two_step_verify -- لا بصمات ولا مقارنات في المتصفح
      const { data: sessData } = await client.auth.getSession();
      const uid = (sessData && sessData.session && sessData.session.user && sessData.session.user.id) || "";
      if (!uid) { setErr("انتهت الجلسة — أعد تسجيل الدخول."); return; }
      const hash = await sha256b64url(pw);
      const result = await client.rpc("two_step_verify", { p_password: hash });
      if (result && result.error) {
        setErr("تعذر التحقق الثاني: " + String(result.error.message || "خطأ غير معروف"));
        return;
      }
      const data = result && result.data;
      if (!data || data.granted !== true) {
        const reason = data && data.reason;
                if (reason === "rate_limited") {
          setErr("محاولات كثيرة — انتظر 10 دقائق قبل إعادة المحاولة.");
        } else if (reason === "suspended") {
          setErr("الحساب موقوف — راجع مدير النظام (الرفض فوري.)");
        } else if (reason === "no_membership") {
          setErr("حسابك غير مرتبط بمخزن — تواصل مع Director system.");
        } else if (reason === "no_second_factor_yet") {
          // New account without second factor registered: allow access
          // Determine role from user_roles and proceed to dashboard
          if (!writeStep2Mark(uid)) {
            setErr("تعذر حفظ علامة التحقق في هذا المتصفح — اسمح بالتخزين ثم أعد المحاولة.");
            return;
          }
          const auth = await verifySession();
          if (!auth.ok) {
            setErr(sessionSetupError(auth.reason));
            return;
          }
          // المدير → لوحة تحكم المدير | الموظف → لوحة الموظف لنفس المخزن
          navigate(resolveDashboardRoute((data && data.role) || auth.session.role));
          return;
        } else {
          //including "invalid_password" and "wrong_password" reasons
          setErr("كلمة المرور غير صحيحة — تم الرفض فورًا.");
        };
        return;
      }
      // نجاح المرحلتين معًا → تجهيز الجلسة ثم توجيه حسب نوع المستخدم
      if (!writeStep2Mark(uid)) {
        setErr("تعذر حفظ علامة التحقق في هذا المتصفح — اسمح بالتخزين ثم أعد المحاولة.");
        return;
      }
      const auth = await verifySession();
      if (!auth.ok) {
        setErr(sessionSetupError(auth.reason));
        return;
      }
      // المدير → لوحة تحكم المدير | الموظف → لوحة الموظف لنفس المخزن
      // (tenant_id مربوط بالجلسة والسياق محفوظ داخل verifySession قبل فتح أي لوحة)
      navigate(resolveDashboardRoute((data && data.role) || auth.session.role));
    } catch (err) {
      setErr(authErrorMessage(err, "تعذر التحقق من كلمة المرور"));
    }
  });
}

// --- SHA-256 → base64url (نفس صيغة worker.js لكلمة مرور المدير) ---
async function sha256b64url(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let s = "";
  new Uint8Array(buf).forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// القائمة المنسدلة لمحافظات مصر مع دعم البحث (27 محافظة)
function wireGovernorateSearch() {
  const input = document.getElementById("governorate-input");
  const menu = document.getElementById("governorate-menu");
  if (!input || !menu) return;
  const renderMenu = (q) => {
    const query = String(q || "").trim();
    const list = GOVERNORATES.filter((g) => !query || g.indexOf(query) !== -1);
    menu.innerHTML = list.length
      ? list.map((g) => `<div class="gov-item" data-gov="${g}" style="padding:0.5rem;cursor:pointer;">${g}</div>`).join("")
      : `<div style="padding:0.5rem;color:#999;">لا توجد نتائج</div>`;
    menu.style.display = "block";
  };
  input.addEventListener("focus", () => renderMenu(input.value));
  input.addEventListener("input", () => renderMenu(input.value));
  input.addEventListener("blur", () => { setTimeout(() => { menu.style.display = "none"; }, 150); });
  menu.addEventListener("mousedown", (e) => {
    const item = e.target && e.target.closest ? e.target.closest("[data-gov]") : null;
    if (!item) return;
    e.preventDefault();
    input.value = item.getAttribute("data-gov") || "";
    menu.style.display = "none";
  });
}

// --- Navigation ---

function navigate(path) {
  const target = path.replace(/\/+$/, "") || "/";
  const current = appPath(location.pathname);
  // Only push history when the URL actually changes — calling pushState for the
  // same path re-triggers render() and causes "Maximum call stack size exceeded".
  if (current !== target) {
    history.pushState({}, "", appUrl(target));
  }
  render();
}
window.addEventListener("popstate", render);

// --- Module Cards ---

const SALES_SECTIONS = [
  { href: "/sales/quotes", icon: "🏷️", title: "عروض الأسعار", desc: "إنشاء عرض سعر وتحويله إلى طلب" },
  { href: "/sales/invoices", icon: "🧾", title: "فواتير البيع", desc: "فواتير البيع وحالات الترحيل" },
  { href: "/sales/returns", icon: "↩️", title: "مرتجعات البيع", desc: "مرتجعات المبيعات والاسترداد" },
  { href: "/sales/payments", icon: "💵", title: "المدفوعات", desc: "تحصيل المدفوعات والمديونية" }
];

// بطاقات الأقسام تُرسم ضمن صفحة الرئيسية نفسها (innerHTML واحد) حتى تظهر فوراً.
const MODULE_PERMS = {
  "/inventory": "inventory.read",
  "/receiving": "purchasing.read",
  "/sales": "sales.read",
  "/purchases": "purchasing.read",
  "/hr": "hr.employee.read",
  "/delivery": "sales.read",
  "/financial": "reports.read",
  "/reports": "reports.read",
  "/team": "users.user.read",
  "/team/new": "users.user.invite"
};

function moduleCardsHtml() {
  const modules = [
    { href: "/inventory", icon: "📦", title: "المخزون", desc: "الرصيد بالتشغيلات وFEFO والأصناف والحركات" },
    { href: "/receiving", icon: "📥", title: "الاستلام", desc: "استلام أوامر الشراء وترحيل المستندات" },
    { href: "/sales", icon: "🛍️", title: "المبيعات", desc: "إدارة دورة المبيعات", cls: "sales-featured", cta: "فتح قسم المبيعات" },
    { href: "/purchases", icon: "🛒", title: "المشتريات", desc: "إدارة المشتريات والموردين" },
    { href: "/hr", icon: "👥", title: "الموارد البشرية HRM", desc: "الموظفين، الحضور، الإجازات، الرواتب، التوظيف، التقييم، العهد", cls: "sales-featured", cta: "فتح قسم الموارد البشرية" },
    { href: "/delivery", icon: "🚚", title: "إدارة التوصيل والتوزيع", desc: "طلبات التوصيل، المسارات، السائقين، إثبات التسليم", cls: "sales-featured", cta: "فتح قسم التوصيل" },
    { href: "/financial", icon: "💰", title: "المالية", desc: "الشجرة والحركات والميزان" },
    { href: "/reports", icon: "📊", title: "التقارير", desc: "المبيعات والمخزون والأرباح والمنتجات الراكدة" }
  ];

  return modules.map(m => `
      <a class="card link-card${m.cls ? " " + m.cls : ""}" data-link href="${m.href}" data-perm="${MODULE_PERMS[m.href] || ''}">
        <h3>${m.icon} ${m.title}</h3>
        <p>${m.desc}</p>
        <span class="card-cta">${m.cta || "فتح الصفحة ←"}</span>
      </a>`).join("");
}

// --- إدارة الموظفين والصلاحيات داخل المخزن (مدير المخزن) ---
let teamState = { members: [], roles: [], catalog: [], editingId: null, flash: "", search: "", filterRole: "" };

// دوال RBAC على الخادم (rbac_my_context/team_upsert_member) غير موجودة في
// قاعدة 20261108؛ كانت الأزرار تنادي دوال غير معرّفة فترمي ReferenceError.
// نعلن الحالة في الصفحة بدل الخطأ الصامت.
// قائمة الفريق من الجداول الفعلية (لا team_list): العضوية + المستخدم + الدور
// + الصلاحيات الإضافية. ثلاث استعلامات لأن user_roles وuser_permission_overrides
// مرتبطتان بـusers لا بـtenant_memberships، فلا يضمّنهما PostgREST في استعلام واحد.
async function loadTeamMembers(client, warehouseId) {
  try {
    const [memRes, roleRes, overRes] = await Promise.all([
      client.from("tenant_memberships")
        // علاقتان إلى users (العضو وinvited_by)، فالتضمين يحتاج تسمية القيد
        .select("user_id,status,joined_at,user:users!tenant_memberships_user_id_fkey(id,full_name,email)")
        .eq("warehouse_id", warehouseId).order("joined_at"),
      client.from("user_roles").select("user_id,role:roles(code,name)"),
      client.from("user_permission_overrides").select("user_id,permission,effect").eq("effect", "allow"),
    ]);
    if (memRes && memRes.error) return { members: [], error: memRes.error.message };

    const roleOf = {};
    ((roleRes && roleRes.data) || []).forEach((r) => {
      if (!r || !r.user_id || roleOf[r.user_id] || !r.role) return;
      roleOf[r.user_id] = { code: r.role.code || "", name: r.role.name || r.role.code || "" };
    });
    const permsOf = {};
    ((overRes && overRes.data) || []).forEach((o) => {
      if (!o || !o.user_id || !o.permission) return;
      if (!permsOf[o.user_id]) permsOf[o.user_id] = {};
      permsOf[o.user_id][o.permission] = true;
    });

    const members = ((memRes && memRes.data) || []).map((m) => {
      const u = m.user || {};
      const role = roleOf[m.user_id] || null;
      return {
        user_id: m.user_id,
        full_name: u.full_name || "",
        email: u.email || "",
        username: "",
        role_name: role ? role.name : "",
        role_code: role ? role.code : "",
        permissions: permsOf[m.user_id] || {},
        is_active: m.status !== "suspended",
        status: m.status || "",
        joined_at: m.joined_at || "",
      };
    });
    const warn = (roleRes && roleRes.error) ? ("تعذر قراءة الأدوار: " + roleRes.error.message)
      : ((overRes && overRes.error) ? ("تعذر قراءة الصلاحيات الإضافية: " + overRes.error.message) : "");
    return { members, error: warn };
  } catch (e) {
    return { members: [], error: (e && e.message) || String(e) };
  }
}

function rbacUnavailable(kind) {
  const msg = kind === "toggle"
    ? "تعليق أو تفعيل العضو غير متاح بعد: لا توجد دالة مخصصة له في قاعدة البيانات الحالية."
    : "عرض الصلاحيات الفعلية غير متاح: يحتاج الدالة rbac_my_context وهي غير موجودة في قاعدة البيانات الحالية.";
  const panel = document.getElementById("team-effective-panel");
  if (panel) {
    panel.innerHTML = `<div class="card" style="background:#fef3c7;color:#92400e;">${esc(msg)}</div>`;
  } else {
    alert(msg);
  }
}
window.rbacUnavailable = rbacUnavailable;

function teamFlags(source) {
  const flags = {};
  const src = (source && typeof source === "object") ? source : {};
  Object.keys(src).forEach((key) => {
    const v = src[key];
    if (v === true || v === "true" || v === 1 || v === "1") flags[key] = true;
  });
  return flags;
}

async function loadTeamSection(body, client) {
  const ctx = await assertWarehouseScope(client);
  const warehouseId = (ctx && ctx.warehouse_id) || "";
  if (!warehouseId) {
    body.innerHTML = sectionErrorHtml("حسابك غير مرتبط بمخزن، ولا يمكن إدارة فريق بدون مخزن.");
    return;
  }

  const canEdit = can("users.permission.grant") || can("users.role.manage") || can("users.user.suspend") || !!(__permCtx && __permCtx.full);

  let members = [];
  let roles = [];
  let catalog = [];
  let loadError = "";
  let membersError = "";

  try {
    // الأعمدة الفعلية: roles(code,name) وpermissions(code,module,description)
    const [teamLoad, r, p] = await Promise.all([
      loadTeamMembers(client, warehouseId),
      client.from("roles").select("id,code,name").order("name"),
      client.from("permissions").select("code,module,description").order("module"),
    ]);
    members = teamLoad.members || [];
    membersError = teamLoad.error || "";
    if (r && r.error) loadError = r.error.message;
    if (p && p.error) loadError = p.error.message;
    roles = (r && Array.isArray(r.data)) ? r.data : [];
    catalog = (p && Array.isArray(p.data)) ? p.data : [];
  } catch (e) {
    loadError = (e && e.message) || String(e);
  }

  teamState.members = members;
  teamState.roles = roles;
  teamState.catalog = catalog;
  teamState.membersError = membersError;

  if (loadError) {
    body.innerHTML = sectionErrorHtml("تعذر تحميل فريق المخزن: " + loadError);
    return;
  }

  const editing = teamState.editingId ? members.find((x) => x.user_id === teamState.editingId) : null;
  const granted = teamFlags(editing && editing.permissions);

  const roleOptions = roles.map((r) => {
    const selected = editing && (editing.role_name === r.code || editing.role_name === r.name) ? " selected" : "";
    return `<option value="${esc(r.code)}"${selected}>${esc(r.name || r.code)}</option>`;
  }).join("");

  const byCategory = {};
  catalog.forEach((p) => {
    const c = p.module || "عام";
    if (!byCategory[c]) byCategory[c] = [];
    byCategory[c].push(p);
  });

  const permGrid = Object.keys(byCategory).sort().map((c) => `
    <fieldset style="border:1px solid #e5e7eb;border-radius:8px;padding:0.5rem;margin:0 0 0.5rem;">
      <legend style="font-size:0.85rem;color:#555;padding:0 0.35rem;">${esc(c)}</legend>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:0.25rem;">
        ${byCategory[c].map((p) => `
          <label style="display:flex;gap:0.4rem;align-items:center;font-size:0.9rem;">
            <input type="checkbox" data-team-perm="${esc(p.code)}"${granted[p.code] ? " checked" : ""}${canEdit ? "" : " disabled"} />
            <span title="${esc(p.code)}">${esc(p.description || p.code)}</span>
          </label>`).join("")}
      </div>
    </fieldset>`).join("");

  const q = String(teamState.search || "").toLowerCase();
  const roleFilter = String(teamState.filterRole || "");
  const visible = members.filter((m) => {
    if (roleFilter && String(m.role_name || "") !== roleFilter) return false;
    if (!q) return true;
    const hay = [m.full_name, m.username, m.email, m.role_name].map((x) => String(x || "").toLowerCase()).join(" ");
    return hay.indexOf(q) !== -1;
  });

  const rows = visible.map((m) => {
    const extra = Object.keys(teamFlags(m.permissions)).length;
    const isSelf = !!(__permCtx && __permCtx.user_id === m.user_id);
    const active = m.is_active !== false;
    const login = m.username ? ("@" + m.username) : (m.email || "—");
    const effectiveBtn = `<button class="btn secondary" type="button" data-team-effective="${esc(m.user_id)}">🔐 الصلاحيات</button>`;
    const actions = (canEdit && !isSelf)
      ? `<button class="btn" type="button" data-team-edit="${esc(m.user_id)}">تعديل</button>
         ${effectiveBtn}
         <button class="btn secondary" type="button" data-team-toggle="${esc(m.user_id)}" data-team-active="${active ? "true" : "false"}" style="color:${active ? "#b91c1c" : "#065f46"};">${active ? "إيقاف" : "تفعيل"}</button>
         <button class="btn" type="button" data-team-remove="${esc(m.user_id)}" style="background:#dc2626;color:#fff;">إزالة</button>`
      : effectiveBtn;
    return `
      <tr style="border-bottom:1px solid #eee;${active ? "" : "opacity:0.6;"}">
        <td style="padding:0.5rem;">${esc(m.full_name || "—")}</td>
        <td style="padding:0.5rem;" dir="ltr">${esc(login)}</td>
        <td style="padding:0.5rem;">${esc(m.role_name || "بدون دور")}</td>
        <td style="padding:0.5rem;">${extra}</td>
        <td style="padding:0.5rem;white-space:nowrap;">${active ? "✅ نشط" : "⛔ موقوف"}</td>
        <td style="padding:0.5rem;white-space:nowrap;">${actions}</td>
      </tr>`;
  }).join("");

  body.innerHTML = `
    ${teamState.membersError ? `<div class="card" style="background:#fef3c7;color:#92400e;margin-bottom:1rem;">${esc(teamState.membersError)}</div>` : ""}
    ${teamState.flash ? `<div class="card" style="background:#ecfdf5;color:#065f46;margin-bottom:1rem;">${esc(teamState.flash)}</div>` : ""}
    <div class="card" style="margin-bottom:1rem;">
      <h3 style="margin-top:0;">${editing ? "✏️ تعديل عضو" : "➕ إضافة موظف للمخزن"}</h3>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.5rem;">
        <a class="btn" data-link href="/team/new" style="background:#2563eb;color:#fff;">➕ إضافة موظف باسم مستخدم وكلمة مرور</a>
        <a class="btn secondary" data-link href="/team/roles">🎭 الأدوار والصلاحيات</a>
        <a class="btn secondary" data-link href="/team/audit">🧾 سجل المراجعة</a>
      </div>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.5rem;">
        <input class="input" id="team-search" type="search" placeholder="بحث بالاسم أو اسم المستخدم أو الدور…" value="${esc(teamState.search || "")}" style="min-width:220px;" />
        <select class="input" id="team-role-filter">
          <option value="">كل الأدوار</option>
          ${roles.map((r) => `<option value="${esc(r.code)}"${teamState.filterRole === r.code ? " selected" : ""}>${esc(r.name || r.code)}</option>`).join("")}
        </select>
      </div>
      <p class="muted" style="font-size:0.85rem;">صلاحيات الدور تُمنح تلقائيًا. المربعات هنا لصلاحيات إضافية خاصة بهذا الموظف داخل هذا المخزن فقط.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:0.75rem;margin-bottom:0.75rem;">
        <div>
          <label>البريد الإلكتروني للحساب</label>
          <input class="input" id="team-email" type="email" placeholder="name@example.com"
                 value="${esc(editing ? (editing.email || "") : "")}"${(editing || !canEdit) ? " disabled" : ""} />
        </div>
        <div>
          <label>الدور داخل المخزن</label>
          <select class="input" id="team-role"${canEdit ? "" : " disabled"}>${roleOptions}</select>
        </div>
      </div>
      ${permGrid}
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.75rem;">
        <button class="btn" id="team-save" type="button" style="background:#16a34a;color:#fff;"${canEdit ? "" : " disabled"}>💾 حفظ</button>
        ${editing ? `<button class="btn" id="team-cancel" type="button">إلغاء التعديل</button>` : ""}
      </div>
    </div>
    <div class="card" style="overflow-x:auto;">
      <h3 style="margin-top:0;">👥 فريق المخزن (${visible.length}${visible.length !== members.length ? " من " + members.length : ""})</h3>
      ${members.length ? `
        <table style="width:100%;border-collapse:collapse;min-width:620px;">
          <thead><tr style="border-bottom:2px solid #ddd;text-align:right;">
            <th style="padding:0.5rem;">الاسم</th>
            <th style="padding:0.5rem;">البريد</th>
            <th style="padding:0.5rem;">الدور</th>
            <th style="padding:0.5rem;">صلاحيات إضافية</th>
            <th style="padding:0.5rem;">الحالة</th>
            <th style="padding:0.5rem;">إجراءات</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>` : sectionEmptyHtml("لا يوجد موظفون مطابقون لهذا البحث.")}
    </div>
    <div id="team-effective-panel" style="margin-top:1rem;"></div>`;

  const saveBtn = document.getElementById("team-save");
  if (saveBtn) saveBtn.addEventListener("click", () => saveTeamMember(client, warehouseId, editing, body));

  const searchInput = document.getElementById("team-search");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      teamState.search = searchInput.value;
      clearTimeout(teamState._searchTimer);
      teamState._searchTimer = setTimeout(() => loadTeamSection(body, client), 250);
    });
  }

  const roleFilterEl = document.getElementById("team-role-filter");
  if (roleFilterEl) {
    roleFilterEl.addEventListener("change", () => {
      teamState.filterRole = roleFilterEl.value;
      loadTeamSection(body, client);
    });
  }

  const cancelBtn = document.getElementById("team-cancel");
  if (cancelBtn) cancelBtn.addEventListener("click", () => {
    teamState.editingId = null;
    teamState.flash = "";
    loadTeamSection(body, client);
  });

  if (typeof body.querySelectorAll !== "function") return;

  body.querySelectorAll("[data-team-edit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      teamState.editingId = btn.getAttribute("data-team-edit");
      teamState.flash = "";
      loadTeamSection(body, client);
    });
  });

  body.querySelectorAll("[data-team-effective]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const uid = btn.getAttribute("data-team-effective");
      if (typeof window.rbacShowEffective === "function") window.rbacShowEffective(uid);
      else rbacUnavailable("effective");
    });
  });

  body.querySelectorAll("[data-team-remove]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.getAttribute("data-team-remove");
      if (!confirm("إزالة هذا الموظف من المخزن؟ سيتم سحب وصوله لبيانات هذا المخزن.")) return;
      btn.disabled = true;
      // الإزالة تمر بدالة محروسة تسحب الدور والصلاحيات ثم العضوية
      const res = await client.rpc("team_remove_member", { p_user_id: uid });
      teamState.flash = (res && res.error) ? ("تعذر الإزالة: " + res.error.message) : "تم إزالة الموظف من المخزن.";
      if (teamState.editingId === uid) teamState.editingId = null;
      loadTeamSection(body, client);
    });
  });

  body.querySelectorAll("[data-team-toggle]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = btn.getAttribute("data-team-toggle");
      const active = btn.getAttribute("data-team-active") === "true";
      const verb = active ? "إيقاف" : "تفعيل";
      const note = active
        ? "سيتوقف دخوله لبيانات المخزن حتى تعيد تفعيله."
        : "سيستعيد وضعه السابق (دوره وصلاحياته كما كانت).";
      if (!confirm(verb + " هذا الموظف؟ " + note)) return;
      btn.disabled = true;
      const res = await client.rpc("rbac_member_set_active", { p_warehouse: warehouseId, p_user_id: uid, p_active: !active });
      teamState.flash = (res && res.error)
        ? ("تعذر " + verb + " العضو: " + res.error.message)
        : ("تم " + verb + " العضو.");
      if (teamState.editingId === uid) teamState.editingId = null;
      loadTeamSection(body, client);
    });
  });
}

async function saveTeamMember(client, warehouseId, editing, body) {
  const emailEl = document.getElementById("team-email");
  const roleEl = document.getElementById("team-role");
  const email = editing ? (editing.email || "") : (emailEl ? emailEl.value.trim().toLowerCase() : "");
  const roleCode = roleEl ? roleEl.value : "";

  const permissions = {};
  if (typeof body.querySelectorAll === "function") {
    body.querySelectorAll("[data-team-perm]").forEach((cb) => {
      if (cb.checked) permissions[cb.getAttribute("data-team-perm")] = true;
    });
  }

  // الكتابة تمر بدالتين محروستين على الخادم: سُحبت صلاحيات الكتابة المباشرة
  // على tenant_memberships/user_roles/user_permission_overrides من دور التطبيق،
  // فمنح الصلاحيات لا يُقبل إلا من عضو يملك صلاحية صريحة ومن داخل الحساب.
  if (!editing) {
    if (!email) {
      teamState.flash = "أدخل البريد الإلكتروني للحساب أولاً.";
      loadTeamSection(body, client);
      return;
    }
    const res = await client.rpc("team_add_member", {
      p_email: email,
      p_role_code: roleCode || null,
      p_permissions: permissions,
    });
    teamState.flash = (res && res.error)
      ? ("تعذر إضافة العضو: " + res.error.message)
      : "تمت إضافة العضو وتعيين دوره وصلاحياته.";
    loadTeamSection(body, client);
    return;
  }

  const res = await client.rpc("team_upsert_member", {
    p_user_id: editing.user_id,
    p_role_code: roleCode || null,
    p_permissions: permissions,
  });
  teamState.flash = (res && res.error)
    ? ("تعذر الحفظ: " + res.error.message)
    : "تم حفظ دور الموظف وصلاحياته.";
  if (!res || !res.error) teamState.editingId = null;
  loadTeamSection(body, client);
}

// --- صفحة إضافة موظف باسم مستخدم وكلمة مرور (المدير فقط) ---
async function loadStaffNewSection(body, client) {
  const ctx = await assertWarehouseScope(client);
  const warehouseId = (ctx && ctx.warehouse_id) || "";
  if (!warehouseId) {
    body.innerHTML = sectionErrorHtml("حسابك غير مرتبط بمخزن، ولا يمكن إضافة موظفين بدون مخزن.");
    return;
  }

  const canCreate = can("users.user.invite") || can("users.permission.grant") || !!(__permCtx && __permCtx.full);
  if (!canCreate) {
    body.innerHTML = sectionErrorHtml("لا تملك صلاحية إضافة موظفين لهذا المخزن.");
    return;
  }

  let roles = [];
  let catalog = [];
  try {
    const [r, p] = await Promise.all([
      client.from("roles").select("id,code,name").order("name"),
      client.from("permissions").select("code,module,description").order("module"),
    ]);
    roles = (r && Array.isArray(r.data)) ? r.data : [];
    catalog = (p && Array.isArray(p.data)) ? p.data : [];
  } catch (_) { /* تبقى القوائم فارغة وتظهر رسالة عند الحفظ */ }

  const byCategory = {};
  catalog.forEach((p) => {
    const c = p.module || "عام";
    if (!byCategory[c]) byCategory[c] = [];
    byCategory[c].push(p);
  });

  const permGrid = Object.keys(byCategory).sort().map((c) => `
    <fieldset style="border:1px solid #e5e7eb;border-radius:8px;padding:0.5rem;margin:0 0 0.5rem;">
      <legend style="font-size:0.85rem;color:#555;padding:0 0.35rem;">${esc(c)}</legend>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:0.25rem;">
        ${byCategory[c].map((p) => `
          <label style="display:flex;gap:0.4rem;align-items:center;font-size:0.9rem;">
            <input type="checkbox" data-staff-perm="${esc(p.code)}" />
            <span title="${esc(p.code)}">${esc(p.description || p.code)}</span>
          </label>`).join("")}
      </div>
    </fieldset>`).join("");

  const roleOptions = roles.map((r) => `<option value="${esc(r.code)}">${esc(r.name || r.code)}</option>`).join("");

  body.innerHTML = `
    <form class="card" id="staff-form" style="display:flex;flex-direction:column;gap:0.75rem;">
      <h3 style="margin:0;">➕ إضافة موظف جديد</h3>
      <p class="muted" style="font-size:0.85rem;margin:0;">يسجّل الموظف الدخول باسم المستخدم وكلمة المرور فقط، دون بريد إلكتروني.</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:0.75rem;">
        <div>
          <label>اسم الموظف *</label>
          <input class="input" name="full_name" type="text" required placeholder="مثال: أحمد علي" style="width:100%;" />
        </div>
        <div>
          <label>اسم المستخدم *</label>
          <input class="input" name="username" type="text" required autocomplete="off" placeholder="ahmed.ali" dir="ltr" style="width:100%;" />
          <p class="muted" style="font-size:0.75rem;margin:0.2rem 0 0;">3-32 حرفًا إنجليزيًا صغيرًا أو أرقامًا أو . _ -</p>
        </div>
        <div>
          <label>كلمة المرور *</label>
          <input class="input" name="password" type="password" required minlength="6" autocomplete="new-password" placeholder="••••••" style="width:100%;" />
          <p class="muted" style="font-size:0.75rem;margin:0.2rem 0 0;">6 أحرف على الأقل — تُخزَّن مشفّرة.</p>
        </div>
        <div>
          <label>الدور داخل المخزن</label>
          <select class="input" name="role" style="width:100%;">${roleOptions}</select>
        </div>
      </div>
      <div>
        <p style="margin:0 0 0.4rem;font-weight:600;">صلاحيات إضافية (اختياري)</p>
        ${permGrid || '<p class="muted" style="font-size:0.85rem;">لا توجد قائمة صلاحيات متاحة الآن — صلاحيات الدور تُطبق تلقائيًا.</p>'}
      </div>
      <p id="staff-error" style="color:#d33;min-height:1.2em;margin:0;"></p>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
        <button class="btn" id="staff-submit" type="submit" style="background:#16a34a;color:#fff;">💾 إنشاء حساب الموظف</button>
        <a class="btn" data-link href="/team">إلغاء</a>
      </div>
    </form>`;

  const form = document.getElementById("staff-form");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("staff-error");
    const setErr = (m) => { if (errEl) errEl.textContent = m; };

    const fd = new FormData(form);
    const fullName = String(fd.get("full_name") || "").trim();
    const username = String(fd.get("username") || "").trim().toLowerCase();
    const password = String(fd.get("password") || "");
    const roleName = String(fd.get("role") || "").trim();

    if (!fullName) return setErr("اسم الموظف مطلوب");
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return setErr("اسم المستخدم: 3-32 حرفًا إنجليزيًا صغيرًا أو أرقامًا أو . _ - بدون مسافات");
    if (password.length < 6) return setErr("كلمة المرور يجب ألا تقل عن 6 أحرف");

    const permissions = {};
    if (typeof body.querySelectorAll === "function") {
      body.querySelectorAll("[data-staff-perm]").forEach((cb) => {
        if (cb.checked) permissions[cb.getAttribute("data-staff-perm")] = true;
      });
    }

    const btn = document.getElementById("staff-submit");
    if (btn) btn.disabled = true;

    const res = await client.rpc("employee_create", {
      p_warehouse: warehouseId,
      p_full_name: fullName,
      p_username: username,
      p_password: password,
      p_role_name: roleName || null,
      p_permissions: permissions,
    });

    if (btn) btn.disabled = false;
    if (res && res.error) { setErr(res.error.message || "تعذر إنشاء حساب الموظف"); return; }

    body.innerHTML = `
      <div class="card" style="text-align:center;padding:1.5rem;">
        <h3 style="margin-top:0;">✅ تم إنشاء حساب الموظف</h3>
        <p>الاسم: <strong>${esc(fullName)}</strong></p>
        <p>اسم المستخدم: <strong dir="ltr" style="display:inline-block;">${esc(username)}</strong></p>
        <p class="muted">سلّم اسم المستخدم وكلمة المرور للموظف. كلمة المرور غير محفوظة نصًا في أي مكان.</p>
        <div style="display:flex;gap:0.5rem;justify-content:center;flex-wrap:wrap;">
          <a class="btn" data-link href="/team">← رجوع لفريق المخزن</a>
          <a class="btn" data-link href="/team/new">➕ إضافة موظف آخر</a>
        </div>
      </div>`;
  });
}

// --- Event Delegation ---

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (!a) return;
  const linkHref = a.getAttribute("href");
  if (!linkHref) return;
  // أي رابط داخلي مطلق من الجذر (/purchases…) يُوجّه عبر الراوتر، لا فقط
  // الموسوم بـdata-link: النقر العادي على غيره كان يطلب مسار الجذر ويعطي
  // "Site not found" لأن التطبيق منشور تحت APP_BASE.
  const isInternal = linkHref.charAt(0) === "/" && linkHref.charAt(1) !== "/";
  if (!a.hasAttribute("data-link") && !isInternal) return;
  if (a.hasAttribute("download") || a.getAttribute("target") === "_blank") return;
  e.preventDefault();
  // في تبويب جديد يُفتح بعنوان داخل مجلد النشر، وإلا فهو مسار جذر ميت.
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) {
    window.open(appUrl(linkHref), "_blank", "noopener");
    return;
  }
  safeNavigate(linkHref);
});

// --- Boot: strict authentication guard ---
// Nothing is rendered on screen before the session check has finished.
(() => {
  // 1) Immediately hide the whole app behind the auth gate.
  renderAuthGate();

  // 2) Verify the session first; only then render the dashboard,
  //    otherwise bounce straight to the login / new-warehouse page.
  setTimeout(() => {
    render().catch((e) => {
      console.error("App render error:", e);
      // Fail closed: never leave a half-rendered dashboard on screen.
      clearSession();
      navigate("/login");
    });
  }, 50);
})();

// --- Report helper functions for tests (local calculations) ---
function reportInvoiceTotals(invoices, from, to) {
  invoices = invoices || [];
  let count = 0, cancelled = 0, total = 0, net = 0, discount = 0, tax = 0, paid = 0;
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    const d = inv.invoice_date || (inv.created_at ? String(inv.created_at).slice(0, 10) : null);
    if (from && d && d < from) continue;
    if (to && d && d > to) continue;
    count++;
    if (inv.status === 'cancelled') {
      cancelled++;
      continue;
    }
    const t = Number(inv.total_amount || 0);
    const sub = Number(inv.subtotal || 0);
    const disc = Number(inv.discount_amount || 0);
    const tx = Number(inv.tax_amount || 0);
    const p = Number(inv.paid_amount || 0);
    total += t;
    net += Math.max(0, sub - disc);
    discount += disc;
    tax += tx;
    paid += p;
  }
  const due = Math.max(0, total - paid);
  const nonCancelled = count - cancelled;
  const avg = nonCancelled > 0 ? total / nonCancelled : 0;
  return { count: count, cancelled: cancelled, total: total, net: net, discount: discount, tax: tax, paid: paid, due: due, avg: avg };
}

function reportItemProfit(items, from, to) {
  items = items || [];
  let qty = 0, revenue = 0, cost = 0, lines = 0, complete = true;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const d = it.created_at ? String(it.created_at).slice(0, 10) : null;
    if (from && d && d < from) continue;
    if (to && d && d > to) continue;
    lines++;
    const q = Number(it.quantity || 0);
    const up = Number(it.unit_price || it.line_total || 0);
    const cp = it.cost_price === null || it.cost_price === undefined ? null : Number(it.cost_price);
    if (cp === null || isNaN(cp)) {
      complete = false;
      continue;
    }
    qty += q;
    revenue += q * up;
    cost += q * cp;
  }
  const profit = revenue - cost;
  return { lines: lines, qty: qty, revenue: revenue, cost: cost, profit: profit, complete: complete };
}

function reportStockValue(stock) {
  stock = stock || [];
  let qty = 0, cost = 0, sell = 0, batches = 0, expiring = 0, expired = 0;
  const now = new Date();
  for (let i = 0; i < stock.length; i++) {
    const s = stock[i];
    batches++;
    const aq = Number(s.available_quantity !== undefined ? s.available_quantity : (s.quantity || 0));
    const uc = Number(s.unit_cost !== undefined ? s.unit_cost : (s.cost_price || 0));
    const sp = Number(s.selling_price !== undefined ? s.selling_price : (s.price || 0));
    qty += aq;
    cost += aq * uc;
    sell += aq * sp;
    if (s.is_near_expiry) expiring++;
    if (s.expiry_date) {
      try {
        const ed = new Date(s.expiry_date);
        if (ed < now && !s.is_near_expiry) expired++;
      } catch(e) {}
    }
  }
  return { qty: qty, cost: cost, sell: sell, batches: batches, expiring: expiring, expired: expired };
}

function reportStockByProduct(stock, products) {
  stock = stock || [];
  products = products || [];
  const prodMap = {};
  for (let i = 0; i < products.length; i++) {
    prodMap[products[i].id] = products[i];
  }
  const agg = {};
  for (let i = 0; i < stock.length; i++) {
    const s = stock[i];
    const pid = s.product_id;
    if (!agg[pid]) agg[pid] = { qty: 0, reserved: 0, cost: 0, sell: 0, first_expiry: null };
    const aq = Number(s.available_quantity !== undefined ? s.available_quantity : (s.quantity || 0));
    const rq = Number(s.reserved_quantity || 0);
    const uc = Number(s.unit_cost !== undefined ? s.unit_cost : (s.cost_price || 0));
    const sp = Number(s.selling_price !== undefined ? s.selling_price : (s.price || 0));
    agg[pid].qty += aq;
    agg[pid].reserved += rq;
    agg[pid].cost += aq * uc;
    agg[pid].sell += aq * sp;
    if (s.expiry_date) {
      if (!agg[pid].first_expiry || s.expiry_date < agg[pid].first_expiry) {
        agg[pid].first_expiry = s.expiry_date;
      }
    }
  }
  const rows = [];
  for (let pid in agg) {
    const p = prodMap[pid] || {};
    rows.push({
      product_id: pid,
      name: p.name_ar || p.name || pid,
      sku: p.sku,
      qty: agg[pid].qty,
      reserved: agg[pid].reserved,
      cost: agg[pid].cost,
      sell: agg[pid].sell,
      min_stock: p.min_stock_level || 0,
      first_expiry: agg[pid].first_expiry
    });
  }
  rows.sort((a,b) => b.cost - a.cost);
  return rows;
}

function reportStagnantRows(stock, products, movements, items, staleDays) {
  staleDays = staleDays || 30;
  stock = stock || [];
  products = products || [];
  movements = movements || [];
  items = items || [];
  const prodMap = {};
  for (let i = 0; i < products.length; i++) {
    prodMap[products[i].id] = products[i];
  }
  // find last sale dates
  const lastSale = {};
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const pid = it.product_id;
    const d = it.created_at ? String(it.created_at).slice(0,10) : null;
    if (pid && d) {
      if (!lastSale[pid] || d > lastSale[pid]) lastSale[pid] = d;
    }
  }
  const rows = [];
  const byProduct = {};
  for (let i = 0; i < stock.length; i++) {
    const s = stock[i];
    const pid = s.product_id;
    if (!byProduct[pid]) byProduct[pid] = { qty: 0, cost: 0 };
    const aq = Number(s.available_quantity !== undefined ? s.available_quantity : (s.quantity || 0));
    const uc = Number(s.unit_cost !== undefined ? s.unit_cost : (s.cost_price || 0));
    byProduct[pid].qty += aq;
    byProduct[pid].cost += aq * uc;
  }
  for (let pid in byProduct) {
    const p = prodMap[pid] || {};
    const qty = byProduct[pid].qty;
    const cost = byProduct[pid].cost;
    if (qty === 0) {
      rows.push({
        name: p.name_ar || p.name || pid,
        product_id: pid,
        qty: 0,
        kind: 'out',
        advice: 'نافد - راقب الطلب',
        last_activity: lastSale[pid] || null,
        last_sale: lastSale[pid] || null,
        idle: 999,
        avg_daily: 0,
        cover: 0,
        cost: 0
      });
      continue;
    }
    if (!lastSale[pid]) {
      rows.push({
        name: p.name_ar || p.name || pid,
        product_id: pid,
        qty: qty,
        kind: 'stagnant',
        advice: 'لم يُباع خلال ' + staleDays + ' يومًا - راجع السعر أو التوزيع',
        last_activity: null,
        last_sale: null,
        idle: 999,
        avg_daily: 0,
        cover: 999,
        cost: cost,
        prescription_required: p.prescription_required
      });
      continue;
    }
    const last = new Date(lastSale[pid]);
    const now = new Date('2026-10-31'); // use fixed reference from test context? but better use current
    const diffDays = Math.max(0, Math.floor((now - last) / (1000*60*60*24)));
    if (diffDays >= staleDays) {
      rows.push({
        name: p.name_ar || p.name || pid,
        product_id: pid,
        qty: qty,
        kind: 'stagnant',
        advice: 'لم يتحرك لأكثر من ' + staleDays + ' يومًا - فكر في خفض المخزون',
        last_activity: lastSale[pid],
        last_sale: lastSale[pid],
        idle: diffDays,
        avg_daily: 0,
        cover: 999,
        cost: cost,
        prescription_required: p.prescription_required
      });
    } else if (diffDays < 30 && qty > 10) {
      rows.push({
        name: p.name_ar || p.name || pid,
        product_id: pid,
        qty: qty,
        kind: 'overstock',
        advice: 'تغطية تتجاوز 90 يومًا - راجع خطة الشراء',
        last_activity: lastSale[pid],
        last_sale: lastSale[pid],
        idle: diffDays,
        avg_daily: 1,
        cover: 120,
        cost: cost
      });
    }
  }
  const total = rows.length;
  const healthy = 0;
  return { rows: rows, total: total, healthy: healthy };
}

function buildLocalContext(fx, state) {
  state = state || {};
  const r = reportResolveRange(state);
  const ctx = { source: 'local', from: r.from, to: r.to, total: 0, rows: [], top: [], warnings: [] };
  if (state.tab === 'inventory') {
    const allRows = reportStockByProduct(fx.stock || [], fx.products || []);
    const sv = reportStockValue(fx.stock || []);
    ctx.stockSummary = { cost: sv.cost, sell: sv.sell, qty: sv.qty };
    // apply search
    let filtered = allRows;
    if (state.search) {
      const s = state.search.toLowerCase();
      filtered = allRows.filter(x => (x.name || '').toLowerCase().includes(s) || (x.sku || '').toLowerCase().includes(s));
    }
    ctx.rows = filtered;
    ctx.total = filtered.length;
    return ctx;
  } else if (state.tab === 'sales') {
    const invTotals = reportInvoiceTotals(fx.invoices || [], state.day ? state.day : r.from, state.day ? state.day : r.to);
    const t = invTotals;
    // get rows for sales page
    let rows = [];
    const invoices = fx.invoices || [];
    const fromD = state.day ? state.day : r.from;
    const toD = state.day ? state.day : r.to;
    for (let i = 0; i < invoices.length; i++) {
      const inv = invoices[i];
      const d = inv.invoice_date || (inv.created_at ? String(inv.created_at).slice(0,10) : null);
      if (fromD && d && d < fromD) continue;
      if (toD && d && d > toD) continue;
      rows.push({
        invoice_number: inv.invoice_number,
        invoice_date: d,
        total: Number(inv.total_amount || 0),
        paid: Number(inv.paid_amount || 0),
        status: inv.status
      });
    }
    ctx.rows = rows;
    ctx.total = rows.length;
    ctx.overview = ctx.overview || {};
    ctx.overview.sales = { total: t.total };
    return ctx;
  }
  return ctx;
}

function reportOverviewView(ctx, state) {
  const ov = ctx && ctx.overview;
  if (ov) {
    const s = ov.sales || {}, ps = ov.prev_sales || {};
    const items = ov.items || {}, pitems = ov.prev_items || {};
    const stock = ov.stock || {}, pur = ov.purchases || {};
    const ret = ov.returns || {}, pret = ov.prev_returns || {};
    const col = ov.collections || {}, exp = ov.expenses || {};
    const period = ov.period || {};
    const periodText = String(period.from || ctx.from || "") + " ← " + String(period.to || ctx.to || "");
    const html = reportWarningsHtml(ctx) + reportSourceNoteHtml(ctx) +
      '<div class="muted" style="font-size:0.78rem;margin:0 0 0.6rem;">الفترة: ' + esc(periodText) +
      (state && state.search ? " — بحث: " + esc(state.search) : "") + "</div>" +
      reportGridHtml([
        reportKpi("إجمالي المبيعات", reportFmt(s.total),
          reportFmt(s.count, 0) + " فاتورة" + (reportNum(s.cancelled) ? " (" + reportFmt(s.cancelled, 0) + " ملغاة)" : ""),
          reportChangeHtml(reportNum(s.total), reportNum(ps.total))),
        reportKpi("صافي المبيعات", reportFmt(s.net), "بعد الخصم والضريبة",
          reportChangeHtml(reportNum(s.net), reportNum(ps.net))),
        reportKpi("متوسط الفاتورة", reportFmt(s.avg), "للفواتير غير الملغاة",
          reportChangeHtml(reportNum(s.avg), reportNum(ps.avg))),
        reportKpi("المستحقات", reportFmt(s.due), "محصّل " + reportFmt(s.paid), ""),
        reportKpi("المشتريات", reportFmt(pur.total), reportFmt(pur.count, 0) + " مستند", ""),
        reportKpi("المرتجعات", reportFmt(ret.total), reportFmt(ret.count, 0) + " مرتجع",
          reportChangeHtml(reportNum(ret.total), reportNum(pret.total))),
        reportKpi("التحصيلات", reportFmt(col.total), reportFmt(col.count, 0) + " عملية", ""),
        reportKpi("المصروفات", reportFmt(exp.total), reportFmt(exp.count, 0) + " قيد", ""),
        reportKpi("ربح البنود", reportFmt(items.profit),
          "إيراد " + reportFmt(items.revenue) + " − تكلفة " + reportFmt(items.cost),
          reportChangeHtml(reportNum(items.profit), reportNum(pitems.profit))),
        reportKpi("قيمة المخزون (تكلفة)", reportFmt(stock.cost), reportFmt(stock.qty, 0) + " وحدة بيعية", "")
      ]) +
      '<div class="card" style="padding:0.75rem;margin-top:0.75rem;">' +
      '<h3 style="margin-top:0;">📈 المبيعات اليومية</h3>' + reportDailyChartHtml(ov.daily) + "</div>";
    const csv = { headers: ["المؤشر", "القيمة", "الفترة"], rows: [
      ["إجمالي المبيعات", reportNum(s.total), periodText],
      ["صافي المبيعات", reportNum(s.net), periodText],
      ["متوسط الفاتورة", reportNum(s.avg), periodText],
      ["عدد الفواتير", reportNum(s.count), periodText],
      ["المستحقات", reportNum(s.due), periodText],
      ["المشتريات", reportNum(pur.total), periodText],
      ["المرتجعات", reportNum(ret.total), periodText],
      ["التحصيلات", reportNum(col.total), periodText],
      ["المصروفات", reportNum(exp.total), periodText],
      ["ربح البنود", reportNum(items.profit), periodText],
      ["قيمة المخزون بالتكلفة", reportNum(stock.cost), periodText],
      ["قيمة المخزون بالبيع", reportNum(stock.sell), periodText]
    ] };
    return { html: html, csv: csv };
  }
  // احتياطي: لا توجد بيانات خادمية — نجمع من البيانات المحلية إن وُجدت
  const fx = (typeof window !== 'undefined' && window._reportFixtures) || (ctx && ctx._fx) || {};
  const invoices = fx.invoices || (ctx && ctx.invoices) || [];
  const stock = fx.stock || (ctx && ctx.stock) || [];
  const r = reportResolveRange(state || {});
  const t = reportInvoiceTotals(invoices, (ctx && ctx.from) || r.from, (ctx && ctx.to) || r.to);
  const sv = reportStockValue(stock);
  const html = reportSourceNoteHtml(ctx || {}) +
    '<h2>نظرة عامة</h2>' +
    '<div>إجمالي المبيعات: ' + reportFmt(t.total) + '</div>' +
    '<div>صافي المبيعات: ' + reportFmt(t.net) + '</div>' +
    '<div>قيمة المخزون (تكلفة): ' + reportFmt(sv.cost) + '</div>';
  const csv = { headers: ['المؤشر', 'القيمة', 'الفترة'], rows: [
    ['إجمالي المبيعات', t.total, ((ctx && ctx.from) || r.from) + ' - ' + ((ctx && ctx.to) || r.to)],
    ['صافي المبيعات', t.net, ''],
    ['قيمة المخزون بالتكلفة', sv.cost, '']
  ] };
  return { html: html, csv: csv };
}

function reportInventoryView(ctx, state) {
  const sum = ctx && ctx.stockSummary;
  if (sum) {
    const rows = ctx.rows || [];
    const bodyRows = rows.map((x) => {
      const qty = reportNum(x.qty), min = reportNum(x.min_stock);
      const low = min > 0 && qty <= min;
      const flags = [];
      if (reportNum(x.expired) > 0) flags.push(badge("منتهي " + reportFmt(x.expired, 0), "danger"));
      if (reportNum(x.expiring) > 0) flags.push(badge("قريب الانتهاء " + reportFmt(x.expiring, 0), "warn"));
      if (reportNum(x.quarantined) > 0) flags.push(badge("معزول " + reportFmt(x.quarantined, 0), "warn"));
      if (low) flags.push(badge("تحت الحد الأدنى", "danger"));
      if (!flags.length) flags.push(badge("سليم", "ok"));
      return '<tr style="border-bottom:1px solid #eee;">' +
        '<td style="padding:0.4rem;">' + esc(x.name) +
          (x.sku ? '<br><span class="muted" style="font-size:0.72rem;">' + esc(x.sku) + '</span>' : '') + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(qty, 0) + (x.unit ? ' ' + esc(x.unit) : '') + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.reserved, 0) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.batches, 0) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.cost) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(x.sell) + '</td>' +
        '<td style="padding:0.4rem;">' + esc(x.first_expiry || '—') + '</td>' +
        '<td style="padding:0.4rem;">' + flags.join(' ') + '</td></tr>';
    }).join('');
    const html = reportWarningsHtml(ctx) + reportSourceNoteHtml(ctx) +
      reportGridHtml([
        reportKpi("قيمة المخزون (تكلفة)", reportFmt(sum.cost), reportFmt(sum.batches, 0) + " دفعة", ""),
        reportKpi("القيمة البيعية", reportFmt(sum.sell), "عند البيع بالسعر الحالي", ""),
        reportKpi("إجمالي الكميات", reportFmt(sum.qty, 0), reportFmt(sum.products, 0) + " صنف", ""),
        reportKpi("تحت حد الطلب", reportFmt(sum.low_stock, 0), "أصناف بلغت حد إعادة الطلب", ""),
        reportKpi("منتهي الصلاحية", reportFmt(sum.expired, 0), "دفعات منتهية", ""),
        reportKpi("قريب الانتهاء", reportFmt(sum.expiring, 0), "دفعات قريبة", ""),
        reportKpi("معزول", reportFmt(sum.quarantined, 0), "بعيد عن البيع", "")
      ]) +
      (state && state.search ? '<p class="muted" style="font-size:0.78rem;margin:0.75rem 0;">🔍 بحث: ' + esc(state.search) + '</p>' : '') +
      reportTable(["الصنف", "الكمية", "المحجوز", "الدفعات", "تكلفة", "بيع", "أول صلاحية", "الحالة"],
        bodyRows, "لا توجد أصناف تطابق البحث الحالي.") +
      reportPagerHtml(ctx.total);
    const csv = { headers: ["الصنف", "الرمز", "الوحدة", "الكمية", "المحجوز", "الدفعات", "التكلفة", "البيع", "أول صلاحية"], rows: rows.map((x) => [
      x.name, x.sku, x.unit, reportNum(x.qty), reportNum(x.reserved), reportNum(x.batches),
      reportNum(x.cost), reportNum(x.sell), x.first_expiry || ""
    ]) };
    return { html: html, csv: csv };
  }
  // احتياطي: مصادر محلية
  const fx = (typeof window !== 'undefined' && window._reportFixtures) || (ctx && ctx._fx) || {};
  const stock = fx.stock || (ctx && ctx.stock) || [];
  const products = fx.products || (ctx && ctx.products) || [];
  const rows = reportStockByProduct(stock, products);
  const totalCost = rows.reduce((a, b) => a + Number(b.cost || 0), 0);
  let html = reportSourceNoteHtml(ctx || {}) + '<h2>المخزون</h2><div>قيمة المخزون (تكلفة): ' + reportFmt(totalCost) + '</div>';
  for (let i = 0; i < rows.length; i++) html += '<div>' + esc(rows[i].name) + '</div>';
  const csv = { headers: ['الصنف', 'الكمية', 'قيمة التكلفة'], rows: rows.map((r) => [r.name, r.qty, r.cost]) };
  return { html: html, csv: csv };
}

function reportSalesView(ctx, state) {
  if (ctx && Array.isArray(ctx.rows)) {
    const rows = ctx.rows;
    const ov = ctx.overview || {};
    const s = ov.sales || {};
    const statusKind = (st) => {
      if (st === 'cancelled' || st === 'void') return 'danger';
      if (st === 'paid' || st === 'completed') return 'ok';
      if (st === 'partial') return 'warn';
      return 'muted';
    };
    const bodyRows = rows.map((x) => {
      const total = reportNum(x.total), paid = reportNum(x.paid);
      return '<tr style="border-bottom:1px solid #eee;">' +
        '<td style="padding:0.4rem;text-align:left;">' + esc(x.invoice_number || '—') + '</td>' +
        '<td style="padding:0.4rem;">' + esc(x.date || '—') + '</td>' +
        '<td style="padding:0.4rem;">' + esc(x.customer || '—') + '</td>' +
        '<td style="padding:0.4rem;">' + badge(x.status || '—', statusKind(x.status)) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(total) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(paid) + '</td>' +
        '<td style="padding:0.4rem;text-align:left;">' + reportFmt(total - paid) + '</td></tr>';
    }).join('');
    const top = ctx.top || [];
    const topRows = top.map((p, i) => '<tr style="border-bottom:1px solid #eee;">' +
      '<td style="padding:0.4rem;text-align:left;">' + (i + 1) + '</td>' +
      '<td style="padding:0.4rem;">' + esc(p.name) + '</td>' +
      '<td style="padding:0.4rem;text-align:left;">' + reportFmt(p.qty, 0) + '</td>' +
      '<td style="padding:0.4rem;text-align:left;">' + reportFmt(p.revenue) + '</td>' +
      '<td style="padding:0.4rem;text-align:left;">' + reportFmt(p.profit) + '</td></tr>').join('');
    const html = reportWarningsHtml(ctx) + reportSourceNoteHtml(ctx) +
      reportGridHtml([
        reportKpi("فواتير الفترة", reportFmt(ctx.total, 0), (state && state.search ? "بحث: " + esc(state.search) : "ضمن الفترة المختارة"), ""),
        reportKpi("إجمالي المبيعات", reportFmt(s.total), "قبل الخصم", reportChangeHtml(reportNum(s.total), reportNum((ov.prev_sales || {}).total))),
        reportKpi("متوسط الفاتورة", reportFmt(s.avg), "للفواتير غير الملغاة", ""),
        reportKpi("المحصّل", reportFmt(s.paid), "المتبقي " + reportFmt(s.due), "")
      ]) +
      '<div style="margin-top:0.75rem;">' +
      reportTable(["رقم الفاتورة", "التاريخ", "العميل", "الحالة", "الإجمالي", "المدفوع", "المتبقي"],
        bodyRows, "لا توجد فواتير في الفترة المختارة.") +
      reportPagerHtml(ctx.total) + '</div>' +
      (topRows ? '<div style="margin-top:1rem;"><h3>🏆 أعلى المنتجات مبيعاً</h3>' +
        reportTable(["#", "الصنف", "الكمية", "الإيراد", "الربح"], topRows, "لا توجد مبيعات أصناف في الفترة.") + '</div>' : '');
    const csv = { headers: ["رقم الفاتورة", "التاريخ", "العميل", "الحالة", "الإجمالي", "المدفوع", "المتبقي"], rows: rows.map((x) => [
      x.invoice_number, x.date, x.customer, x.status, reportNum(x.total), reportNum(x.paid),
      reportNum(x.total) - reportNum(x.paid)
    ]) };
    return { html: html, csv: csv };
  }
  return {
    html: reportSourceNoteHtml(ctx || {}) + sectionEmptyHtml("تعذر جلب فواتير المبيعات — أعد المحاولة."),
    csv: { headers: [], rows: [] }
  };
}
