// =====================================================================================
// rbac-pages.js — شاشات نظام الصلاحيات المؤسسي (تُحمَّل قبل app.js)
//   /team/roles : إدارة الأدوار + مصفوفة الصلاحيات + مراجعة التغييرات قبل الحفظ
//   /team/audit : سجل المراجعة
//   مساعدات مشتركة لصفحة الفريق (الصلاحيات الفعلية ومصدرها)
// كل العمليات الحقيقية تمر عبر دوال قاعدة البيانات (RPC) التي تفرض الصلاحيات على الخادم.
// =====================================================================================

// --------------------------- ترميز آمن محلي ---------------------------
// مستقل عن app.js حتى تعمل المساعدات النقية في الاختبارات وفي أي ترتيب تحميل.
const rbacEscMap = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function rbacEsc(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/[&<>"']/g, (ch) => rbacEscMap[ch]);
}

// --------------------------- مساعدات نقية (قابلة للاختبار) ---------------------------

// تطبيع اسم الصلاحية: read→view، write/adjust→update، transfer→create
function rbacNormalizePerm(perm) {
  if (!perm) return "";
  const p = String(perm).trim();
  const dot = p.indexOf(".");
  if (dot < 0) return p;
  const mod = p.slice(0, dot);
  const act = p.slice(dot + 1);
  const map = { read: "view", write: "update", adjust: "update", transfer: "create" };
  return mod + "." + (map[act] || act);
}

// هل يحقق الدور الصلاحية المطلوبة؟ (manage تشمل كل عمليات الوحدة)
function rbacRoleHas(perms, perm) {
  const wanted = rbacNormalizePerm(perm);
  const list = (perms || []).map((p) => String(p)).map((p) => rbacNormalizePerm(p));
  if (list.indexOf(wanted) !== -1) return true;
  const mod = wanted.slice(0, wanted.lastIndexOf("."));
  if (mod && list.indexOf(mod + ".manage") !== -1) return true;
  return false;
}

// فرق الصلاحيات بين الحالة الأصلية والجديدة (لمراجعة التغييرات قبل الحفظ)
function rbacDiffPermissions(before, after) {
  const b = {};
  const a = {};
  (before || []).forEach((p) => { b[rbacNormalizePerm(p)] = true; });
  (after || []).forEach((p) => { a[rbacNormalizePerm(p)] = true; });
  const added = Object.keys(a).filter((k) => !b[k]).sort();
  const removed = Object.keys(b).filter((k) => !a[k]).sort();
  return { added, removed, changed: added.length + removed.length > 0 };
}

// تجميع الكتالوج (من الخادم) حسب الوحدة مع الحفاظ على الترتيب
function rbacGroupCatalog(catalog) {
  const groups = [];
  const index = {};
  (catalog || []).forEach((g) => {
    if (!g || !g.module) return;
    const key = g.module;
    if (!index[key]) {
      index[key] = { module: key, module_ar: g.module_ar || g.module, actions: [] };
      groups.push(index[key]);
    }
    (g.actions || []).forEach((a) => index[key].actions.push(a));
  });
  return groups;
}

// كل أسماء الصلاحيات في الكتالوج
function rbacAllPermissions(groups) {
  const out = [];
  (groups || []).forEach((g) => (g.actions || []).forEach((a) => out.push(a.name)));
  return out;
}

// ----------------------------- حالة الصفحة -----------------------------------------
const rbacState = {
  roles: [],
  catalog: [],
  editingId: null,
  selected: {},
  baseline: {},
  flash: "",
  error: "",
  search: "",
  panel: "",      // "" | "matrix" | "review"
  busy: false,
};

function rbacRoleById(id) {
  return (rbacState.roles || []).find((r) => r.id === id) || null;
}

function rbacSelectedArray() {
  return Object.keys(rbacState.selected).filter((k) => rbacState.selected[k]).sort();
}

function rbacMatrixHtml(groups, selected, disabled, attr) {
  const attrName = attr || "data-rbac-perm";
  return groups.map((g) => {
    const allOn = g.actions.every((a) => selected[a.name]);
    const anyOn = g.actions.some((a) => selected[a.name]);
    const stateCls = allOn ? "on" : (anyOn ? "partial" : "off");
    return `
    <section class="rbac-module" data-module="${rbacEsc(g.module)}">
      <header class="rbac-module-head">
        <label class="rbac-module-title">
          <input type="checkbox" data-rbac-module="${rbacEsc(g.module)}"${allOn ? " checked" : ""}${disabled ? " disabled" : ""} />
          <strong>${rbacEsc(g.module_ar)}</strong>
          <span class="rbac-count" data-state="${stateCls}">${g.actions.filter((a) => selected[a.name]).length}/${g.actions.length}</span>
        </label>
      </header>
      <div class="rbac-actions">
        ${g.actions.map((a) => `
          <label class="rbac-action${selected[a.name] ? " checked" : ""}">
            <input type="checkbox" ${attrName}="${rbacEsc(a.name)}"${selected[a.name] ? " checked" : ""}${disabled ? " disabled" : ""} />
            <span>${rbacEsc(a.label || a.action)}</span>
          </label>`).join("")}
      </div>
    </section>`;
  }).join("");
}

function rbacSelectedFromDom(root) {
  const perms = {};
  if (!root || typeof root.querySelectorAll !== "function") return perms;
  let nodes = [];
  try { nodes = root.querySelectorAll("[data-rbac-perm]") || []; } catch (_) { nodes = []; }
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].checked) perms[nodes[i].getAttribute("data-rbac-perm")] = true;
  }
  return perms;
}

function rbacApplyModuleToggle(root, moduleName, checked) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const boxes = root.querySelectorAll('[data-rbac-perm]') || [];
  for (let i = 0; i < boxes.length; i++) {
    const name = boxes[i].getAttribute("data-rbac-perm") || "";
    if (name.indexOf(moduleName + ".") === 0) boxes[i].checked = !!checked;
  }
}

// ------------------------------ شاشة الأدوار ---------------------------------------
async function loadRolesSection(body, client) {
  const ctx = await assertWarehouseScope(client);
  const warehouseId = (ctx && ctx.warehouse_id) || "";
  if (!warehouseId) {
    body.innerHTML = sectionErrorHtml("حسابك غير مرتبط بمخزن، ولا يمكن إدارة الأدوار بدون مخزن.");
    return;
  }

  const canEdit = can("users.role.manage") || can("users.permission.grant") || !!(__permCtx && __permCtx.full);

  // القراءة من الجداول الفعلية: roles(code,name,is_system) وrole_permissions
  // وpermissions(code,module,description) وuser_roles — لا rbac_catalog ولا
  // rbac_roles_list في هذا المخطط.
  let rolesRes;
  let linksRes;
  let catalogRes;
  let membersRes;
  try {
    const results = await Promise.all([
      client.from("roles").select("id,code,name,is_system").order("name"),
      client.from("role_permissions").select("role_id,permission"),
      client.from("permissions").select("code,module,description").order("module"),
      client.from("user_roles").select("role_id"),
    ]);
    [rolesRes, linksRes, catalogRes, membersRes] = results;
    for (let i = 0; i < results.length; i++) {
      if (results[i] && results[i].error) throw results[i].error;
    }
  } catch (e) {
    body.innerHTML = sectionErrorHtml("تعذر تحميل الأدوار: " + ((e && e.message) || e));
    return;
  }

  const permsByRole = {};
  ((linksRes && linksRes.data) || []).forEach((l) => {
    if (!l || !l.role_id || !l.permission) return;
    if (!permsByRole[l.role_id]) permsByRole[l.role_id] = [];
    permsByRole[l.role_id].push(l.permission);
  });
  const membersByRole = {};
  ((membersRes && membersRes.data) || []).forEach((m) => {
    if (!m || !m.role_id) return;
    membersByRole[m.role_id] = (membersByRole[m.role_id] || 0) + 1;
  });

  rbacState.roles = ((rolesRes && rolesRes.data) || []).map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name || r.code,
    name_ar: r.name || r.code,
    description: "",
    is_system: !!r.is_system,
    permissions: permsByRole[r.id] || [],
    members: membersByRole[r.id] || 0,
  }));
  // كتالوج الصلاحيات: كل صف صلاحية = خيار واحد، والمجموعة هي module
  rbacState.catalog = ((catalogRes && catalogRes.data) || []).map((p) => ({
    module: p.module || "عام",
    module_ar: p.module || "عام",
    actions: [{ name: p.code, label: p.description || p.code, action: p.description || p.code }],
  }));

  const groups = rbacGroupCatalog(rbacState.catalog);
  const editing = rbacState.editingId ? rbacRoleById(rbacState.editingId) : null;

  const rows = rbacState.roles.filter((r) => {
    if (!rbacState.search) return true;
    const q = rbacState.search.toLowerCase();
    return String(r.name).toLowerCase().indexOf(q) !== -1
      || String(r.code || "").toLowerCase().indexOf(q) !== -1
      || String(r.name_ar || "").indexOf(rbacState.search) !== -1;
  }).map((r) => {
    const permsCount = (r.permissions || []).length;
    const isEditing = rbacState.editingId === r.id;
    return `
      <tr class="${isEditing ? "rbac-row-editing" : ""}">
        <td>${rbacEsc(r.name)}${r.is_system ? ' <span class="rbac-badge">نظامي</span>' : ""}</td>
        <td dir="ltr" style="font-family:monospace;font-size:0.8rem;">${rbacEsc(r.code)}</td>
        <td>${permsCount}</td>
        <td>${r.members || 0}</td>
        <td style="white-space:nowrap;">
          <button class="btn secondary" type="button" data-rbac-edit="${rbacEsc(r.id)}">تعديل</button>
          <button class="btn secondary" type="button" data-rbac-copy="${rbacEsc(r.id)}">نسخ</button>
          <button class="btn secondary" type="button" data-rbac-delete="${rbacEsc(r.id)}" style="color:#b91c1c;">حذف</button>
        </td>
      </tr>`;
  }).join("");

  body.innerHTML = `
    ${rbacState.flash ? `<div class="card rbac-flash">${rbacEsc(rbacState.flash)}</div>` : ""}
    ${rbacState.error ? `<div class="card rbac-error">${rbacEsc(rbacState.error)}</div>` : ""}

    <div class="card" style="margin-bottom:1rem;">
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;justify-content:space-between;">
        <h3 style="margin:0;">🎭 الأدوار والصلاحيات</h3>
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
          <input class="input" id="rbac-search" type="search" placeholder="بحث عن دور…" value="${rbacEsc(rbacState.search)}" style="min-width:180px;" />
          <button class="btn" type="button" id="rbac-new" style="background:#2563eb;color:#fff;"${canEdit ? "" : " disabled"}>➕ دور جديد</button>
          <a class="btn secondary" data-link href="/team">👥 الموظفون</a>
          <a class="btn secondary" data-link href="/team/audit">🧾 سجل المراجعة</a>
        </div>
      </div>
      <p class="muted" style="font-size:0.85rem;margin:0.5rem 0 0;">
        أدوار النظام محمية من الحذف وإعادة التسمية. لا يمكنك منح صلاحية لا تملكها، ولا تعديل دور يمنح صلاحيات أعلى من صلاحياتك.
      </p>
    </div>

    <div class="card" style="overflow-x:auto;margin-bottom:1rem;">
      <table class="rbac-table">
        <thead><tr><th>الدور</th><th>المعرّف</th><th>عدد الصلاحيات</th><th>الموظفون</th><th>إجراءات</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="muted" style="padding:1rem;">لا توجد أدوار مطابقة.</td></tr>`}</tbody>
      </table>
    </div>

    <div id="rbac-editor">${editing || rbacState.editingId === "new" ? rbacEditorHtml(groups, editing, canEdit) : ""}</div>`;

  const searchEl = document.getElementById("rbac-search");
  if (searchEl) {
    searchEl.addEventListener("input", () => {
      rbacState.search = searchEl.value;
      rbacState.flash = "";
      loadRolesSection(body, client);
    });
  }

  const newBtn = document.getElementById("rbac-new");
  if (newBtn) newBtn.addEventListener("click", () => rbacStartNew());

  if (typeof body.querySelectorAll !== "function") return;

  body.querySelectorAll("[data-rbac-edit]").forEach((btn) => {
    btn.addEventListener("click", () => rbacStartEdit(btn.getAttribute("data-rbac-edit"), body, client));
  });
  body.querySelectorAll("[data-rbac-copy]").forEach((btn) => {
    btn.addEventListener("click", () => rbacCopyRole(btn.getAttribute("data-rbac-copy"), body, client));
  });
  body.querySelectorAll("[data-rbac-delete]").forEach((btn) => {
    btn.addEventListener("click", () => rbacDeleteRole(btn.getAttribute("data-rbac-delete"), body, client));
  });

  rbacBindEditor(body, client, groups, editing);
}

function rbacEditorHtml(groups, editing, canEdit) {
  const isNew = !editing;
  const selected = rbacState.selected || {};
  const all = rbacAllPermissions(groups);
  const selectedArr = rbacSelectedArray();
  const diff = rbacDiffPermissions(Object.keys(rbacState.baseline || {}), selectedArr);
  const code = editing ? (editing.code || "") : "";
  const name = editing ? (editing.name || "") : "";

  const systemLocked = !!(editing && editing.is_system);
  const labelOf = {};
  groups.forEach((g) => (g.actions || []).forEach((a) => { labelOf[a.name] = (g.module_ar || g.module) + " — " + (a.label || a.action); }));

  return `
    <form class="card" id="rbac-form">
      <h3 style="margin-top:0;">${isNew ? "➕ دور جديد" : "✏️ تعديل الدور: " + rbacEsc(editing.name || editing.code)}</h3>
      ${systemLocked ? `<p class="rbac-warn">هذا دور نظامي: يمكن تعديل صلاحياته بواسطة مالك المخزن فقط، ولا يمكن تغيير اسمه أو حذفه.</p>` : ""}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0.75rem;">
        <div>
          <label>رمز الدور (إنجليزي) *</label>
          <input class="input" id="rbac-name" type="text" dir="ltr" value="${rbacEsc(code)}" placeholder="sales_rep"
                 ${systemLocked ? "readonly" : ""}${canEdit ? "" : " disabled"} />
        </div>
        <div>
          <label>الاسم المعروض (عربي)</label>
          <input class="input" id="rbac-name-ar" type="text" value="${rbacEsc(name)}" placeholder="مندوب مبيعات"${canEdit ? "" : " disabled"} />
        </div>
      </div>

      <div class="rbac-toolbar">
        <button class="btn secondary" type="button" id="rbac-all">تحديد الكل (${all.length})</button>
        <button class="btn secondary" type="button" id="rbac-none">إلغاء التحديد</button>
        <span class="rbac-summary" id="rbac-summary">${selectedArr.length} صلاحية محددة${diff.changed ? " — " + diff.added.length + " إضافة / " + diff.removed.length + " سحب" : ""}</span>
      </div>

      <p class="muted" style="margin:0.25rem 0 0.5rem;font-size:0.8rem;">تُعرض هنا الصلاحيات المطبقة فعليًا على الخادم فقط.</p>

      <div class="rbac-matrix">${rbacMatrixHtml(groups, selected, !canEdit)}</div>

      <div id="rbac-review"></div>

      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.75rem;">
        <button class="btn" id="rbac-review-btn" type="button" style="background:#0f766e;color:#fff;"${canEdit ? "" : " disabled"}>🔍 مراجعة التغييرات</button>
        <button class="btn" id="rbac-save" type="submit" style="background:#16a34a;color:#fff;"${canEdit ? "" : " disabled"}>💾 حفظ</button>
        <button class="btn secondary" id="rbac-cancel" type="button">إلغاء</button>
      </div>
      <p id="rbac-form-error" class="rbac-error-line"></p>
    </form>`;
}

function rbacSyncSelection(body) {
  rbacState.selected = rbacSelectedFromDom(body);
  const summary = document.getElementById("rbac-summary");
  if (summary) {
    const diff = rbacDiffPermissions(Object.keys(rbacState.baseline || {}), rbacSelectedArray());
    summary.textContent = rbacSelectedArray().length + " صلاحية محددة" +
      (diff.changed ? " — " + diff.added.length + " إضافة / " + diff.removed.length + " سحب" : "");
  }
}

function rbacBindEditor(body, client, groups, editing) {
  const form = document.getElementById("rbac-form");
  if (!form) return;

  if (typeof body.querySelectorAll === "function") {
    body.querySelectorAll("[data-rbac-perm]").forEach((cb) => {
      cb.addEventListener("change", () => rbacSyncSelection(body));
    });
    body.querySelectorAll("[data-rbac-module]").forEach((cb) => {
      cb.addEventListener("change", () => {
        rbacApplyModuleToggle(body, cb.getAttribute("data-rbac-module"), cb.checked);
        rbacSyncSelection(body);
      });
    });
  }

  const allBtn = document.getElementById("rbac-all");
  if (allBtn) allBtn.addEventListener("click", () => {
    const all = rbacAllPermissions(groups);
    const sel = {};
    all.forEach((n) => { sel[n] = true; });
    rbacState.selected = sel;
    rbacState.panel = "";
    rbacState.editingId = editing ? editing.id : "new";
    loadRolesSection(body, client);
  });

  const noneBtn = document.getElementById("rbac-none");
  if (noneBtn) noneBtn.addEventListener("click", () => {
    rbacState.selected = {};
    rbacState.panel = "";
    rbacState.editingId = editing ? editing.id : "new";
    loadRolesSection(body, client);
  });

  const reviewBtn = document.getElementById("rbac-review-btn");
  if (reviewBtn) reviewBtn.addEventListener("click", () => {
    rbacSyncSelection(body);
    rbacRenderReview(groups);
  });

  const cancelBtn = document.getElementById("rbac-cancel");
  if (cancelBtn) cancelBtn.addEventListener("click", () => {
    rbacState.editingId = null;
    rbacState.selected = {};
    rbacState.baseline = {};
    rbacState.panel = "";
    loadRolesSection(body, client);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    rbacSyncSelection(body);
    const errEl = document.getElementById("rbac-form-error");
    const setErr = (m) => { if (errEl) errEl.textContent = m; };

    const nameEl = document.getElementById("rbac-name");
    const nameArEl = document.getElementById("rbac-name-ar");
    const code = (nameEl ? nameEl.value : "").trim().toLowerCase();
    const name = (nameArEl ? nameArEl.value : "").trim();

    if (!code) return setErr("رمز الدور مطلوب");
    if (!/^[a-z][a-z0-9._-]{1,40}$/.test(code)) {
      return setErr("رمز الدور: يبدأ بحرف إنجليزي ويحتوي حروفًا صغيرة/أرقامًا/ . _ - فقط (2-41 حرفًا)");
    }

    const saveBtn = document.getElementById("rbac-save");
    if (saveBtn) saveBtn.disabled = true;

    // الكتالوج يعرض الصلاحيات المطبقة فقط؛ نحتفظ بأي صلاحية قديمة غير معروضة
    // حتى لا يؤدي الحفظ إلى سحبها بصمت من الدور.
    const displayed = {};
    (groups || []).forEach((g) => (g.actions || []).forEach((a) => { displayed[a.name] = true; }));
    const hiddenKept = (editing && Array.isArray(editing.permissions) ? editing.permissions : [])
      .filter((p) => p && !displayed[p]);
    const payloadPerms = Array.from(new Set(rbacSelectedArray().concat(hiddenKept))).sort();

    const res = await client.rpc("team_role_upsert", {
      p_role_id: editing ? editing.id : null,
      p_code: code,
      p_name: name || code,
      p_permissions: payloadPerms,
    });

    if (saveBtn) saveBtn.disabled = false;

    if (res && res.error) { setErr(res.error.message || "تعذر حفظ الدور"); return; }

    rbacState.flash = "تم حفظ الدور «" + (name || code) + "» بصلاحياته.";
    rbacState.error = "";
    rbacState.editingId = null;
    rbacState.selected = {};
    rbacState.baseline = {};
    loadRolesSection(body, client);
  });
}

function rbacRenderReview(groups) {
  const box = document.getElementById("rbac-review");
  if (!box) return;
  const diff = rbacDiffPermissions(Object.keys(rbacState.baseline || {}), rbacSelectedArray());
  const labelOf = {};
  groups.forEach((g) => (g.actions || []).forEach((a) => { labelOf[a.name] = (g.module_ar || g.module) + " — " + (a.label || a.action); }));

  if (!diff.changed) {
    box.innerHTML = `<div class="rbac-review-box"><p class="muted" style="margin:0;">لا توجد تغييرات مقارنة بالصلاحيات الحالية.</p></div>`;
    return;
  }

  box.innerHTML = `
    <div class="rbac-review-box">
      <p style="margin:0 0 0.4rem;font-weight:600;">مراجعة التغييرات قبل الحفظ (${diff.added.length} إضافة / ${diff.removed.length} سحب)</p>
      ${diff.added.length ? `<div style="margin-bottom:0.4rem;"><strong>ستُمنح:</strong> ${diff.added.map((p) => `<span class="rbac-chip add">${rbacEsc(labelOf[p] || p)}</span>`).join(" ")}</div>` : ""}
      ${diff.removed.length ? `<div><strong>ستُسحب:</strong> ${diff.removed.map((p) => `<span class="rbac-chip remove">${rbacEsc(labelOf[p] || p)}</span>`).join(" ")}</div>` : ""}
    </div>`;
}

function rbacStartNew() {
  rbacState.editingId = "new";
  rbacState.selected = {};
  rbacState.baseline = {};
  rbacState.flash = "";
  rbacState.error = "";
  const body = document.getElementById("section-body");
  if (body) loadRolesSection(body, getSupabase());
}

function rbacStartEdit(roleId, body, client) {
  const role = rbacRoleById(roleId);
  if (!role) return;
  rbacState.editingId = role.id;
  const sel = {};
  (role.permissions || []).forEach((p) => { sel[rbacNormalizePerm(p)] = true; });
  rbacState.selected = sel;
  rbacState.baseline = Object.assign({}, sel);
  rbacState.flash = "";
  rbacState.error = "";
  loadRolesSection(body, client);
}

function rbacCopyRole(roleId, body, client) {
  const role = rbacRoleById(roleId);
  if (!role) return;
  const base = (role.code || role.name) + "_copy";
  const code = prompt("رمز الدور الجديد (إنجليزي):", base);
  if (!code) return;
  const name = prompt("الاسم المعروض (عربي):", (role.name || role.code) + " (نسخة)") || code;
  (async () => {
    const res = await client.rpc("team_role_duplicate", {
      p_role_id: roleId, p_code: code, p_name: name,
    });
    rbacState.flash = (res && res.error) ? "" : "تم نسخ الدور إلى «" + name + "».";
    rbacState.error = (res && res.error) ? ("تعذر النسخ: " + res.error.message) : "";
    loadRolesSection(body, client);
  })();
}

function rbacDeleteRole(roleId, body, client) {
  const role = rbacRoleById(roleId);
  if (!role) return;
  if (!confirm("حذف الدور «" + (role.name_ar || role.name) + "»؟ لا يمكن حذف دور مرتبط بموظفين.")) return;
  (async () => {
    const res = await client.rpc("team_role_delete", { p_role_id: roleId });
    rbacState.flash = (res && res.error) ? "" : "تم حذف الدور «" + (role.name_ar || role.name) + "».";
    rbacState.error = (res && res.error) ? ("تعذر الحذف: " + res.error.message) : "";
    if (rbacState.editingId === roleId) rbacState.editingId = null;
    loadRolesSection(body, client);
  })();
}

// ------------------------------ سجل المراجعة ----------------------------------------
// الجدول الفعلي: audit_logs(actor_user_id, action, entity_type, entity_id,
// before_state, after_state, created_at) — بلا warehouse_id وبلا new_values/actor_name.
// القراءة بدالتين محروستين بـaudit.read، فالحجب يقع على الخادم لا في المتصفح.
const auditState = { rows: [], actions: [], action: "", limit: 200, error: "", loaded: false };

const AUDIT_ACTION_LABELS = {
  "team.member.add": "إضافة عضو",
  "team.member.upsert": "تعديل عضو",
  "team.member.remove": "إزالة عضو",
  "team.member.status": "تعليق/تفعيل عضو",
  "team.role.upsert": "حفظ دور",
  "team.role.duplicate": "نسخ دور",
  "team.role.delete": "حذف دور",
};

function auditActionLabel(action) {
  if (!action) return "—";
  return AUDIT_ACTION_LABELS[action] || action;
}

// ملخّص عربي من after_state/before_state بدل new_values غير الموجود
function auditDetailText(row) {
  const after = (row && row.after_state) || {};
  const before = (row && row.before_state) || {};
  const parts = [];
  if (Array.isArray(after.permissions)) parts.push("الصلاحيات: " + after.permissions.length);
  if (after.role_code) parts.push("الدور: " + after.role_code);
  if (after.code) parts.push("الرمز: " + after.code);
  if (after.name) parts.push("الاسم: " + after.name);
  if (after.status) parts.push("الحالة: " + after.status);
  if (after.email) parts.push("البريد: " + after.email);
  if (!parts.length) {
    const src = Object.keys(after).length ? after : before;
    const keys = Object.keys(src || {});
    if (keys.length) parts.push(keys.slice(0, 6).join("، "));
  }
  if (!parts.length && row && row.entity_id) parts.push("المعرّف: " + String(row.entity_id).slice(0, 8));
  return parts.join(" — ") || "—";
}

async function loadAuditSection(body, client) {
  let rowsRes;
  let actionsRes;
  try {
    const results = await Promise.all([
      client.rpc("team_audit_list", {
        p_action: auditState.action || null, p_limit: auditState.limit, p_offset: 0,
      }),
      client.rpc("team_audit_actions", {}),
    ]);
    [rowsRes, actionsRes] = results;
    if (rowsRes && rowsRes.error) throw rowsRes.error;
  } catch (e) {
    body.innerHTML = sectionErrorHtml("تعذر تحميل سجل المراجعة: " + ((e && e.message) || e));
    return;
  }

  auditState.rows = Array.isArray(rowsRes && rowsRes.data) ? rowsRes.data : [];
  auditState.actions = (Array.isArray(actionsRes && actionsRes.data) ? actionsRes.data : [])
    .map((r) => ({ action: (r && r.action) || "", n: Number((r && r.n) || 0) }))
    .filter((r) => r.action);
  auditState.error = (actionsRes && actionsRes.error) ? (actionsRes.error.message || "") : "";
  auditState.loaded = true;

  const rows = auditState.rows.map((r) => `
      <tr>
        <td style="white-space:nowrap;">${rbacEsc(String(r.created_at || "").slice(0, 19).replace("T", " "))}</td>
        <td>${rbacEsc(auditActionLabel(r.action))}</td>
        <td>${rbacEsc(r.actor_name || "—")}</td>
        <td dir="ltr">${rbacEsc(r.entity_type || "—")}</td>
        <td>${rbacEsc(auditDetailText(r))}</td>
      </tr>`).join("");

  body.innerHTML = `
    <div class="card" style="margin-bottom:1rem;">
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;justify-content:space-between;">
        <h3 style="margin:0;">🧾 سجل المراجعة</h3>
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
          <select class="input" id="audit-action">
            <option value="">كل العمليات</option>
            ${auditState.actions.map((a) => `<option value="${rbacEsc(a.action)}"${auditState.action === a.action ? " selected" : ""}>${rbacEsc(auditActionLabel(a.action))} (${a.n})</option>`).join("")}
          </select>
          <button class="btn secondary" type="button" id="audit-refresh">🔄 تحديث</button>
          <a class="btn secondary" data-link href="/team">👥 الموظفون</a>
          <a class="btn secondary" data-link href="/team/roles">🎭 الأدوار</a>
        </div>
      </div>
      <p class="muted" style="font-size:0.85rem;margin:0.5rem 0 0;">
        السجل محمي من التعديل والحذف في قاعدة البيانات، ويُقرأ بصلاحية audit.read داخل حسابك.
        ${auditState.rows.length ? `يُعرض ${auditState.rows.length} سجل (بحد أقصى ${auditState.limit}).` : ""}
      </p>
      ${auditState.error ? `<p class="rbac-error-line">${rbacEsc(auditState.error)}</p>` : ""}
    </div>
    <div class="card" style="overflow-x:auto;">
      ${auditState.rows.length ? `
      <table class="rbac-table">
        <thead><tr><th>الوقت</th><th>العملية</th><th>المستخدم</th><th>الكيان</th><th>تفاصيل</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<p class="muted" style="padding:1rem;">لا توجد عمليات مسجلة بعد.</p>`}
    </div>`;

  const sel = document.getElementById("audit-action");
  if (sel) sel.addEventListener("change", () => {
    auditState.action = sel.value;
    loadAuditSection(body, client);
  });

  const refresh = document.getElementById("audit-refresh");
  if (refresh) refresh.addEventListener("click", () => loadAuditSection(body, client));
}

// ------------------- إجراءات الفريق: عرض الصلاحيات الفعلية وإيقاف/تفعيل ---------------
async function rbacShowEffective(userId) {
  const client = getSupabase();
  const panel = document.getElementById("team-effective-panel");
  if (!client || !panel) return;
  panel.innerHTML = `<div class="card"><p class="muted">⏳ جارٍ حساب الصلاحيات الفعلية…</p></div>`;
  const ctx = await assertWarehouseScope(client);
  const html = await rbacMemberPanelHtml(client, (ctx && ctx.warehouse_id) || "", userId);
  panel.innerHTML = `<div class="card"><h3 style="margin-top:0;">🔐 الصلاحيات الفعلية ومصدرها</h3>${html}</div>`;
  if (panel.scrollIntoView) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function rbacToggleMember(userId, active) {
  const client = getSupabase();
  const body = document.getElementById("section-body");
  if (!client || !body) return;
  const label = active ? "تفعيل" : "إيقاف";
  if (!confirm(label + " حساب هذا الموظف؟ الإيقاف يمنع الدخول ويسحب كل صلاحياته في هذا المخزن.")) return;
  const ctx = await assertWarehouseScope(client);
  const res = await client.rpc("rbac_member_set_active", {
    p_warehouse: (ctx && ctx.warehouse_id) || "",
    p_user_id: userId,
    p_active: !!active,
  });
  teamState.flash = (res && res.error)
    ? ("تعذر " + label + ": " + res.error.message)
    : ("تم " + label + " الحساب في هذا المخزن.");
  loadTeamSection(body, client);
}

// ------------------- لوحة الصلاحيات الفعلية لعضو (مع المصدر) -----------------------
async function rbacMemberPanelHtml(client, warehouseId, userId) {
  try {
    const res = await client.rpc("rbac_member_get", { p_warehouse: warehouseId, p_user_id: userId });
    if (res && res.error) throw res.error;
    const data = res && res.data ? res.data : {};
    const eff = Array.isArray(data.effective) ? data.effective : [];
    const sourceLabel = (s) => (s === "direct" ? "منح مباشر" : s === "owner" ? "مالك المخزن" : String(s || "").replace("role:", "دور: "));
    if (!eff.length) return `<p class="muted">لا توجد صلاحيات فعلية لهذا العضو.</p>`;
    return `
      <div class="rbac-effective">
        <p style="margin:0 0 0.5rem;"><strong>${eff.length}</strong> صلاحية فعلية</p>
        <table class="rbac-table" style="font-size:0.85rem;">
          <thead><tr><th>الصلاحية</th><th>المصدر</th></tr></thead>
          <tbody>${eff.map((e) => `<tr><td dir="ltr" style="font-family:monospace;">${rbacEsc(e.permission)}</td><td>${rbacEsc(sourceLabel(e.source))}</td></tr>`).join("")}</tbody>
        </table>
      </div>`;
  } catch (e) {
    return `<p class="rbac-error-line">تعذر تحميل الصلاحيات: ${rbacEsc((e && e.message) || e)}</p>`;
  }
}
