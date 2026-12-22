// 車両管理アプリ PWA 本体
// - Google Identity Services でログインし、IDトークンを Apps Script Webアプリへ送る
// - 車両データは端末に保存しない（localStorage は文字サイズ設定のみ）
// - 権限判定・限定車両の出し分け・編集用リンクの発行はすべてサーバー側で行う
"use strict";

/* ============ 純粋関数（tests/ からも検証する） ============ */

function parseDateOnly(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function toDateOnlyString(date) {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return y + "-" + mo + "-" + d;
}

function todayOnly(now) {
  const t = now ? new Date(now) : new Date();
  return new Date(t.getFullYear(), t.getMonth(), t.getDate());
}

// 期限まであと何日か（当日=0、過ぎていれば負）
function daysUntil(dueDate, now) {
  const due = parseDateOnly(dueDate);
  if (!due) return null;
  return Math.round((due - todayOnly(now)) / 86400000);
}

function remainingLabel(dueDate, now) {
  const d = daysUntil(dueDate, now);
  if (d === null) return "";
  if (d < 0) return "期限切れ（" + Math.abs(d) + "日過ぎ）";
  if (d === 0) return "今日が期限";
  return "あと" + d + "日";
}

function urgencyClass(dueDate, now) {
  const d = daysUntil(dueDate, now);
  if (d === null) return "";
  if (d < 0) return "overdue";
  if (d <= 30) return "soon";
  return "";
}

function formatDateJa(value) {
  const d = parseDateOnly(value);
  if (!d) return value || "";
  const dow = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
  return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日（" + dow + "）";
}

function formatDateShort(value) {
  const d = parseDateOnly(value);
  if (!d) return value || "";
  return (d.getMonth() + 1) + "月" + d.getDate() + "日";
}

// ナンバープレートの下4桁（例: "品川 400 あ 12-34" -> "12-34"）
function plateLast4(plate) {
  const digits = String(plate || "").replace(/[^0-9]/g, "");
  if (digits.length < 4) return String(plate || "");
  const last = digits.slice(-4);
  return last.slice(0, 2) + "-" + last.slice(2);
}

// 車種 + 下4桁の表示名（同じ車種が複数台あっても区別できる）
function vehicleLabel(vehicle) {
  if (!vehicle) return "";
  return (vehicle.model || "車両") + " " + plateLast4(vehicle.plate);
}

function normalizeSearchText(s) {
  return String(s || "").toLowerCase().replace(/[\s\-ー]/g, "");
}

// 所属先・置場・検索語で車両を絞り込む（検索は下4桁の数字だけでも当たる）
function filterVehicles(vehicles, filters) {
  const f = filters || {};
  const q = normalizeSearchText(f.query);
  return (vehicles || []).filter((v) => {
    if (f.affiliation && v.affiliation !== f.affiliation) return false;
    if (f.place && v.place !== f.place) return false;
    if (!q) return true;
    const hay = normalizeSearchText(
      [v.model, v.plate, plateLast4(v.plate), v.affiliation, v.place, v.assignee].join(" ")
    );
    return hay.indexOf(q) !== -1;
  });
}

function uniqueValues(items, key) {
  const seen = {};
  const out = [];
  (items || []).forEach((item) => {
    const v = item && item[key];
    if (v && !seen[v]) { seen[v] = true; out.push(v); }
  });
  return out.sort();
}

// 期限順に並べる（期限日が早い順、同日は予約時刻順）
function sortSchedules(schedules) {
  return (schedules || []).slice().sort((a, b) => {
    if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    const at = a.reservationTime || "99:99";
    const bt = b.reservationTime || "99:99";
    return at < bt ? -1 : at > bt ? 1 : 0;
  });
}

function summarize(schedules, now) {
  const s = { overdue: 0, within30: 0, within90: 0 };
  (schedules || []).forEach((sc) => {
    const d = daysUntil(sc.dueDate, now);
    if (d === null) return;
    if (d < 0) s.overdue += 1;
    else if (d <= 30) { s.within30 += 1; s.within90 += 1; }
    else if (d <= 90) s.within90 += 1;
  });
  return s;
}

// カレンダー1日分の表示材料（期限と予約を分ける）
function calendarDayItems(schedules, dateStr) {
  const deadlines = [];
  const reservations = [];
  (schedules || []).forEach((sc) => {
    if (sc.dueDate === dateStr) deadlines.push(sc);
    if (sc.reservationDate === dateStr) reservations.push(sc);
  });
  reservations.sort((a, b) => String(a.reservationTime || "").localeCompare(String(b.reservationTime || "")));
  return { deadlines: deadlines, reservations: reservations };
}

// 月カレンダーのマス一覧（日曜始まり、42マス）
function calendarCells(year, month) {
  const first = new Date(year, month - 1, 1);
  const start = new Date(year, month - 1, 1 - first.getDay());
  const cells = [];
  for (let i = 0; i < 42; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    cells.push({ date: toDateOnlyString(d), day: d.getDate(), inMonth: d.getMonth() === month - 1 });
  }
  return cells;
}

// 完了日から標準間隔（月）で次回期限の候補を出す
function addMonths(dateStr, months) {
  const d = parseDateOnly(dateStr);
  if (!d || !months) return "";
  const day = d.getDate();
  const result = new Date(d.getFullYear(), d.getMonth() + Number(months), 1);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDay));
  return toDateOnlyString(result);
}

function escapeHtml(s) {
  return String(s === null || s === undefined ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    parseDateOnly, toDateOnlyString, daysUntil, remainingLabel, urgencyClass,
    formatDateJa, formatDateShort, plateLast4, vehicleLabel, filterVehicles,
    uniqueValues, sortSchedules, summarize, calendarDayItems, calendarCells,
    addMonths, escapeHtml
  };
}

/* ============ ブラウザ側アプリ ============ */
if (typeof document !== "undefined") {
  const CONFIG = window.VEHICLE_APP_CONFIG || {};
  const state = {
    idToken: null,       // メモリ内のみ。保存しない
    user: null,
    vehicles: [],
    schedules: [],
    history: [],
    types: [],
    view: "deadlines",
    calYear: null,
    calMonth: null,
    selectedDate: toDateOnlyString(new Date()),
    filters: { affiliation: "", place: "", query: "" },
    busy: false          // 保存系アクションの二重送信防止
  };

  const appEl = document.getElementById("app");
  const headerEl = document.getElementById("appHeader");
  const headerMetaEl = document.getElementById("headerMeta");
  const tabBarEl = document.getElementById("tabBar");
  const dialogRoot = document.getElementById("dialogRoot");

  /* 文字サイズ（端末に保存するのはこれだけ） */
  function applyFontSize(size) {
    const valid = ["standard", "large", "xlarge"].indexOf(size) !== -1 ? size : "standard";
    document.documentElement.setAttribute("data-fontsize", valid);
    try { localStorage.setItem("vehicleAppFontSize", valid); } catch (e) { /* 保存できなくても動かす */ }
    return valid;
  }
  function currentFontSize() {
    try { return localStorage.getItem("vehicleAppFontSize") || "standard"; } catch (e) { return "standard"; }
  }
  applyFontSize(currentFontSize());

  function isEditor() { return state.user && state.user.role === "editor"; }
  function vehicleById(id) { return state.vehicles.find((v) => v.vehicleId === id) || null; }
  function scheduleById(id) { return state.schedules.find((s) => s.scheduleId === id) || null; }

  /* API通信: text/plain でPOSTし、プリフライトを避ける */
  async function api(action, payload) {
    if (!state.idToken) throw new Error("ログインが必要です");
    const res = await fetch(CONFIG.API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: action, idToken: state.idToken, payload: payload || {} })
    });
    if (!res.ok) throw new Error("通信に失敗しました（" + res.status + "）");
    const json = await res.json();
    if (!json.ok) {
      const err = new Error(json.error || "処理に失敗しました");
      err.code = json.code || "";
      err.email = json.email || "";
      throw err;
    }
    return json.data;
  }

  async function reload() {
    const data = await api("bootstrap");
    state.user = data.user;
    state.vehicles = data.vehicles || [];
    state.schedules = data.schedules || [];
    state.history = data.history || [];
    state.types = data.types || [];
  }

  /* ---------- ログイン画面 ---------- */
  function renderLogin(message, isError) {
    headerEl.hidden = true;
    tabBarEl.hidden = true;
    appEl.innerHTML =
      '<section class="card login-card"><h1>車両管理</h1>' +
      '<p class="step"><span class="step-num">1</span>管理者にGmailアドレスを申請してください</p>' +
      '<p class="step"><span class="step-num">2</span>利用OKの通知を受けたら、以下からGoogleアカウントでログインします</p>' +
      '<div id="googleButton" class="google-button"></div>' +
      '<p class="message' + (isError ? " error" : "") + '" role="status">' + escapeHtml(message || "") + "</p></section>";
    initGoogleButton();
  }

  function renderUnregistered(email) {
    headerEl.hidden = true;
    tabBarEl.hidden = true;
    appEl.innerHTML =
      '<section class="card login-card"><h1>車両管理</h1>' +
      '<div class="notice info">このGoogleアカウント（' + escapeHtml(email || "") + "）はまだ利用登録されていません。</div>" +
      '<p class="step"><span class="step-num">1</span>管理者にGmailアドレスを申請してください</p>' +
      '<p class="step"><span class="step-num">2</span>利用OKの通知を受けたら、以下からGoogleアカウントでログインします</p>' +
      '<div id="googleButton" class="google-button"></div></section>';
    initGoogleButton();
  }

  function initGoogleButton() {
    const el = document.getElementById("googleButton");
    if (!el) return;
    if (!CONFIG.GOOGLE_CLIENT_ID || CONFIG.GOOGLE_CLIENT_ID.indexOf("YOUR_") === 0) {
      el.innerHTML = '<p class="message error">設定が未完了です。管理者に連絡してください（config.js のクライアントID）。</p>';
      return;
    }
    const tryInit = () => {
      if (!window.google || !google.accounts || !google.accounts.id) { setTimeout(tryInit, 300); return; }
      google.accounts.id.initialize({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        callback: onCredential,
        auto_select: false
      });
      google.accounts.id.renderButton(el, { theme: "outline", size: "large", text: "signin_with", locale: "ja", width: 320 });
    };
    tryInit();
  }

  async function onCredential(response) {
    state.idToken = response.credential;
    renderLogin("ログイン確認中です…");
    try {
      await reload();
      showApp();
    } catch (err) {
      if (err.code === "UNREGISTERED") {
        renderUnregistered(err.email || "");
      } else {
        state.idToken = null;
        renderLogin(err.message, true);
      }
    }
  }

  function showApp() {
    headerEl.hidden = false;
    tabBarEl.hidden = false;
    const now = new Date();
    if (!state.calYear) { state.calYear = now.getFullYear(); state.calMonth = now.getMonth() + 1; }
    render();
  }

  function updateHeader() {
    const roleLabel = isEditor()
      ? (state.user.limited ? "編集者（限定含む）" : "編集者")
      : "閲覧者";
    headerMetaEl.textContent =
      formatDateJa(toDateOnlyString(new Date())) + "　表示中 " + state.vehicles.length + "台　" + roleLabel;
    tabBarEl.querySelectorAll("button").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-view") === state.view);
    });
  }

  /* ---------- 共通部品 ---------- */
  function scheduleCard(sc) {
    const v = vehicleById(sc.vehicleId);
    const reserved = sc.reservationDate
      ? '<span class="badge reserved">◆ 予約済み ' + escapeHtml(formatDateShort(sc.reservationDate)) +
        (sc.reservationTime ? " " + escapeHtml(sc.reservationTime) : "") + "</span>"
      : "";
    const limited = v && v.visibility === "limited" ? '<span class="badge limited">限定</span>' : "";
    return '<button type="button" class="item-card" data-schedule="' + escapeHtml(sc.scheduleId) + '">' +
      '<span class="item-row"><span class="item-main">' +
      '<span class="item-title">' + escapeHtml(v ? v.model : "車両") +
      ' <span class="plate-last4">' + escapeHtml(plateLast4(v && v.plate)) + "</span>　" +
      escapeHtml(sc.type) + "</span>" +
      '<span class="item-sub">' + escapeHtml(v ? v.affiliation + "／" + v.place : "") +
      (limited || reserved ? "　" + limited + reserved : "") + "</span>" +
      '</span><span class="due">' +
      '<span class="due-date">' + escapeHtml(formatDateShort(sc.dueDate)) + "</span>" +
      '<span class="remaining ' + urgencyClass(sc.dueDate) + '">' + escapeHtml(remainingLabel(sc.dueDate)) + "</span>" +
      "</span></span></button>";
  }

  function bindScheduleCards(root) {
    root.querySelectorAll("[data-schedule]").forEach((el) => {
      el.addEventListener("click", () => openScheduleDetail(el.getAttribute("data-schedule")));
    });
  }

  function openDialog(html) {
    dialogRoot.innerHTML =
      '<div class="dialog-backdrop"><div class="dialog" role="dialog" aria-modal="true">' + html + "</div></div>";
    const backdrop = dialogRoot.querySelector(".dialog-backdrop");
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop && !state.busy) closeDialog(); });
    return dialogRoot.querySelector(".dialog");
  }
  function closeDialog() { dialogRoot.innerHTML = ""; }

  function showNotice(title, body) {
    const dlg = openDialog("<h2>" + escapeHtml(title) + "</h2><p>" + escapeHtml(body) + "</p>" +
      '<div class="btn-row"><button type="button" class="btn primary" id="noticeOk">閉じる</button></div>');
    dlg.querySelector("#noticeOk").addEventListener("click", closeDialog);
  }

  // 保存中はダイアログ内のボタンを無効化し、連打・再送で二重登録されないようにする
  function setBusy(busy, triggerButton) {
    state.busy = busy;
    dialogRoot.querySelectorAll("button").forEach((b) => { b.disabled = busy; });
    if (triggerButton) {
      if (busy) {
        triggerButton.dataset.originalText = triggerButton.textContent;
        triggerButton.textContent = "処理中…";
      } else if (triggerButton.dataset.originalText) {
        triggerButton.textContent = triggerButton.dataset.originalText;
        delete triggerButton.dataset.originalText;
      }
    }
  }

  // エラーは入力中の画面を残したまま、その画面の上部に出す
  function showDialogError(title, body) {
    const dlg = dialogRoot.querySelector(".dialog");
    if (!dlg) { showNotice(title, body); return; }
    let box = dlg.querySelector(".dialog-error");
    if (!box) {
      box = document.createElement("div");
      box.className = "notice error dialog-error";
      box.setAttribute("role", "alert");
      dlg.insertBefore(box, dlg.firstChild);
    }
    box.textContent = title + "：" + body;
    box.scrollIntoView({ block: "nearest" });
  }

  async function runAction(fn, triggerButton) {
    if (state.busy) return; // 処理中の再クリックは無視する
    setBusy(true, triggerButton);
    try {
      await fn();
      await reload();
      closeDialog();
      render();
    } catch (err) {
      if (err.code === "FORBIDDEN") showDialogError("権限がありません", err.message);
      else if (err.code === "DUPLICATE") showDialogError("重複しています", err.message);
      else showDialogError("エラー", err.message);
    } finally {
      setBusy(false, triggerButton);
    }
  }

  /* ---------- 期限一覧 ---------- */
  function renderDeadlines() {
    const sum = summarize(state.schedules);
    const sorted = sortSchedules(state.schedules);
    let html = '<div class="summary">' +
      '<div class="summary-item overdue"><div>期限切れ</div><div class="num">' + sum.overdue + "件</div></div>" +
      '<div class="summary-item soon"><div>30日以内</div><div class="num">' + sum.within30 + "件</div></div>" +
      '<div class="summary-item"><div>90日以内</div><div class="num">' + sum.within90 + "件</div></div></div>";
    html += '<h2 class="list-heading">期限順一覧</h2>';
    if (!sorted.length) html += '<p class="empty">登録されている期限はありません。</p>';
    html += '<div class="list">' + sorted.map(scheduleCard).join("") + "</div>";
    appEl.innerHTML = html;
    bindScheduleCards(appEl);
  }

  /* ---------- カレンダー ---------- */
  function renderCalendar() {
    const cells = calendarCells(state.calYear, state.calMonth);
    const todayStr = toDateOnlyString(new Date());
    let html = '<section class="card"><div class="cal-head">' +
      '<button type="button" class="btn" id="calPrev">‹ 前月</button>' +
      '<div class="cal-title">' + state.calYear + "年" + state.calMonth + "月</div>" +
      '<button type="button" class="btn" id="calNext">次月 ›</button></div>';
    html += '<div class="cal-grid">' + ["日", "月", "火", "水", "木", "金", "土"]
      .map((d) => '<div class="cal-dow">' + d + "</div>").join("");
    cells.forEach((cell) => {
      const items = calendarDayItems(state.schedules, cell.date);
      let marks = "";
      items.deadlines.slice(0, 2).forEach((sc) => {
        const v = vehicleById(sc.vehicleId);
        marks += '<span class="cal-mark deadline">●' + escapeHtml(plateLast4(v && v.plate)) + " " + escapeHtml(sc.type) + "</span>";
      });
      if (items.deadlines.length > 2) {
        marks += '<span class="cal-mark deadline">●他' + (items.deadlines.length - 2) + "件</span>";
      }
      items.reservations.slice(0, 2).forEach((sc) => {
        marks += '<span class="cal-mark reservation">◆' + escapeHtml(sc.reservationTime || "") + "</span>";
      });
      if (items.reservations.length > 2) {
        marks += '<span class="cal-mark reservation">◆他' + (items.reservations.length - 2) + "件</span>";
      }
      html += '<button type="button" class="cal-cell' + (cell.inMonth ? "" : " outside") +
        (cell.date === todayStr ? " today" : "") + (cell.date === state.selectedDate ? " selected" : "") +
        '" data-date="' + cell.date + '"><span class="cal-day">' + cell.day + "</span>" + marks + "</button>";
    });
    html += "</div>";
    html += '<p class="cal-legend"><span class="deadline">●</span> 期限　<span class="reservation">◆</span> 対応予定（予約・時刻付き）</p></section>';

    const day = calendarDayItems(state.schedules, state.selectedDate);
    html += "<h2>" + escapeHtml(formatDateJa(state.selectedDate)) + "</h2>";
    html += "<h3>◆ 対応予定（予約）</h3>";
    if (!day.reservations.length) html += '<p class="empty">この日の対応予定はありません。</p>';
    html += '<div class="list">' + day.reservations.map((sc) => {
      const v = vehicleById(sc.vehicleId);
      return '<button type="button" class="item-card" data-schedule="' + escapeHtml(sc.scheduleId) + '">' +
        '<span class="item-title">' + escapeHtml(sc.reservationTime || "時刻未定") + "　" +
        escapeHtml(v ? v.model : "車両") + ' <span class="plate-last4">' +
        escapeHtml(plateLast4(v && v.plate)) + "</span>　" + escapeHtml(sc.type) + "</span>" +
        '<span class="item-sub">' + escapeHtml(sc.reservationNote || "") + "</span></button>";
    }).join("") + "</div>";
    html += "<h3>● 期限</h3>";
    if (!day.deadlines.length) html += '<p class="empty">この日が期限の予定はありません。</p>';
    html += '<div class="list">' + day.deadlines.map(scheduleCard).join("") + "</div>";

    appEl.innerHTML = html;
    document.getElementById("calPrev").addEventListener("click", () => moveMonth(-1));
    document.getElementById("calNext").addEventListener("click", () => moveMonth(1));
    appEl.querySelectorAll("[data-date]").forEach((el) => {
      el.addEventListener("click", () => { state.selectedDate = el.getAttribute("data-date"); renderCalendar(); updateHeader(); });
    });
    bindScheduleCards(appEl);
  }
  function moveMonth(delta) {
    const d = new Date(state.calYear, state.calMonth - 1 + delta, 1);
    state.calYear = d.getFullYear();
    state.calMonth = d.getMonth() + 1;
    renderCalendar();
    updateHeader();
  }

  /* ---------- 車両一覧・詳細 ---------- */
  function renderVehicles() {
    const affiliations = uniqueValues(state.vehicles, "affiliation");
    const places = uniqueValues(state.vehicles, "place");
    const f = state.filters;
    const list = filterVehicles(state.vehicles, f);
    let html = "<h2>車両一覧（" + list.length + "台）</h2>";
    html += '<div class="filter-row">' +
      '<input type="search" id="filterQuery" placeholder="車種・ナンバー下4桁で検索" value="' + escapeHtml(f.query) + '">' +
      '<select id="filterAffiliation"><option value="">所属先：すべて</option>' +
      affiliations.map((a) => '<option' + (a === f.affiliation ? " selected" : "") + ">" + escapeHtml(a) + "</option>").join("") + "</select>" +
      '<select id="filterPlace"><option value="">置場：すべて</option>' +
      places.map((p) => '<option' + (p === f.place ? " selected" : "") + ">" + escapeHtml(p) + "</option>").join("") + "</select></div>";
    if (isEditor()) html += '<button type="button" class="btn primary block" id="addVehicle">＋ 車両を登録する</button>';
    if (!list.length) html += '<p class="empty">条件に合う車両はありません。</p>';
    html += '<div class="list">' + list.map((v) => {
      const next = sortSchedules(state.schedules.filter((s) => s.vehicleId === v.vehicleId))[0];
      return '<button type="button" class="item-card" data-vehicle="' + escapeHtml(v.vehicleId) + '">' +
        '<span class="item-row"><span class="item-main">' +
        '<span class="item-title">' + escapeHtml(v.model) + ' <span class="plate-last4">' + escapeHtml(plateLast4(v.plate)) + "</span></span>" +
        '<span class="item-sub">' + escapeHtml(v.plate) + "　" + escapeHtml(v.affiliation) + "／" + escapeHtml(v.place) +
        (v.visibility === "limited" ? '　<span class="badge limited">限定</span>' : "") + "</span>" +
        '</span><span class="due">' + (next
          ? '<span class="item-sub">次の期限 ' + escapeHtml(next.type) + '</span>' +
            '<span class="due-date">' + escapeHtml(formatDateShort(next.dueDate)) + "</span>" +
            '<span class="remaining ' + urgencyClass(next.dueDate) + '">' + escapeHtml(remainingLabel(next.dueDate)) + "</span>"
          : '<span class="item-sub">期限なし</span>') +
        "</span></span></button>";
    }).join("") + "</div>";
    appEl.innerHTML = html;
    const rerender = () => { renderVehicles(); updateHeader(); };
    document.getElementById("filterQuery").addEventListener("input", (e) => { state.filters.query = e.target.value; rerenderKeepFocus(); });
    document.getElementById("filterAffiliation").addEventListener("change", (e) => { state.filters.affiliation = e.target.value; rerender(); });
    document.getElementById("filterPlace").addEventListener("change", (e) => { state.filters.place = e.target.value; rerender(); });
    appEl.querySelectorAll("[data-vehicle]").forEach((el) => {
      el.addEventListener("click", () => openVehicleDetail(el.getAttribute("data-vehicle")));
    });
    const addBtn = document.getElementById("addVehicle");
    if (addBtn) addBtn.addEventListener("click", openVehicleForm);
  }
  function rerenderKeepFocus() {
    const pos = document.getElementById("filterQuery").selectionStart;
    renderVehicles();
    updateHeader();
    const el = document.getElementById("filterQuery");
    el.focus();
    try { el.setSelectionRange(pos, pos); } catch (e) { /* noop */ }
  }

  function openVehicleDetail(vehicleId) {
    const v = vehicleById(vehicleId);
    if (!v) return;
    const schedules = sortSchedules(state.schedules.filter((s) => s.vehicleId === vehicleId));
    const history = state.history.filter((h) => h.vehicleId === vehicleId).slice(0, 10);
    let html = "<h2>" + escapeHtml(v.model) + ' <span class="plate-last4">' + escapeHtml(plateLast4(v.plate)) + "</span></h2>";
    html += '<table class="detail-table">' +
      row("ナンバープレート", v.plate) + row("所属先", v.affiliation) + row("置場", v.place) +
      row("担当者", v.assignee || "—") + row("使用状況", v.status || "—") +
      row("公開範囲", v.visibility === "limited" ? "限定（許可された人のみ）" : "全員") + "</table>";
    html += "<h3>期限・対応予定</h3>";
    html += schedules.length
      ? '<div class="list">' + schedules.map(scheduleCard).join("") + "</div>"
      : '<p class="empty">登録されている期限はありません。</p>';
    if (history.length) {
      html += "<h3>最近の整備履歴</h3>" + history.map((h) =>
        "<p>" + escapeHtml(formatDateShort(h.completedDate)) + "　" + escapeHtml(h.type) +
        (h.vendor ? "　" + escapeHtml(h.vendor) : "") + "</p>").join("");
    }
    if (isEditor()) {
      const toLimited = v.visibility !== "limited";
      html += '<div class="btn-row"><button type="button" class="btn" id="toggleVisibility">' +
        (toLimited ? "限定車両に切り替える" : "全員表示に戻す") + "</button>" +
        '<button type="button" class="btn danger" id="deleteVehicle">この車両を削除する</button></div>';
    }
    html += '<div class="btn-row"><button type="button" class="btn primary" id="closeDetail">閉じる</button></div>';
    const dlg = openDialog(html);
    bindScheduleCards(dlg);
    dlg.querySelector("#closeDetail").addEventListener("click", closeDialog);
    const toggle = dlg.querySelector("#toggleVisibility");
    if (toggle) {
      toggle.addEventListener("click", () => {
        const toLimited = v.visibility !== "limited";
        const warn = toLimited && !state.user.limited
          ? "限定に切り替えると、あなた自身もこの車両を見られなくなります。よろしいですか？"
          : toLimited
            ? "この車両を限定表示にします。許可された人以外には一覧・カレンダー・通知のいずれにも出なくなります。よろしいですか？"
            : "この車両を全員表示に戻します。よろしいですか？";
        const confirmDlg = openDialog("<h2>公開範囲の切り替え</h2><p>" + escapeHtml(warn) + "</p>" +
          '<div class="btn-row"><button type="button" class="btn" id="cancelToggle">やめる</button>' +
          '<button type="button" class="btn primary" id="doToggle">切り替える</button></div>');
        confirmDlg.querySelector("#cancelToggle").addEventListener("click", () => openVehicleDetail(vehicleId));
        confirmDlg.querySelector("#doToggle").addEventListener("click", (e) =>
          runAction(() => api("updateVisibility", { vehicleId: vehicleId, visibility: toLimited ? "limited" : "normal" }), e.currentTarget));
      });
    }
    const deleteBtn = dlg.querySelector("#deleteVehicle");
    if (deleteBtn) {
      deleteBtn.addEventListener("click", () => {
        const confirmDlg = openDialog("<h2>車両の削除</h2><p>" +
          escapeHtml(v.model + "　" + v.plate) + " を削除します。" +
          "この車両の期限・対応予定（" + schedules.length + "件）と整備履歴も一緒に消え、元に戻せません。よろしいですか？</p>" +
          '<div class="btn-row"><button type="button" class="btn" id="keepVehicle">やめる</button>' +
          '<button type="button" class="btn danger" id="doDeleteVehicle">削除する</button></div>');
        confirmDlg.querySelector("#keepVehicle").addEventListener("click", () => openVehicleDetail(vehicleId));
        confirmDlg.querySelector("#doDeleteVehicle").addEventListener("click", (e) =>
          runAction(() => api("deleteVehicle", { vehicleId: vehicleId }), e.currentTarget));
      });
    }
  }
  function row(label, value) {
    return "<tr><th>" + escapeHtml(label) + "</th><td>" + escapeHtml(value || "") + "</td></tr>";
  }

  /* ---------- 予定詳細・完了・予約 ---------- */
  function openScheduleDetail(scheduleId) {
    const sc = scheduleById(scheduleId);
    if (!sc) return;
    const v = vehicleById(sc.vehicleId);
    let html = "<h2>" + escapeHtml(vehicleLabel(v)) + "　" + escapeHtml(sc.type) + "</h2>";
    html += '<table class="detail-table">' +
      row("車両", (v ? v.model + "　" + v.plate : "")) +
      row("所属先／置場", v ? v.affiliation + "／" + v.place : "") +
      row("期限", formatDateJa(sc.dueDate) + "（" + remainingLabel(sc.dueDate) + "）") +
      row("前回実施日", sc.lastDoneDate ? formatDateJa(sc.lastDoneDate) : "—") +
      row("対応予定（予約）", sc.reservationDate
        ? formatDateJa(sc.reservationDate) + (sc.reservationTime ? " " + sc.reservationTime : "") +
          (sc.reservationNote ? "　" + sc.reservationNote : "")
        : "未予約") +
      "</table>";
    if (isEditor()) {
      html += '<button type="button" class="btn primary block" id="completeBtn">完了登録</button>' +
        '<button type="button" class="btn block" id="reservationBtn">' +
        (sc.reservationDate ? "予約を変更・取消する" : "予約を登録する") + "</button>" +
        '<button type="button" class="btn danger block" id="deleteScheduleBtn">この予定（期限）を削除する</button>';
    }
    html += '<div class="btn-row"><button type="button" class="btn" id="closeSchedule">閉じる</button></div>';
    const dlg = openDialog(html);
    dlg.querySelector("#closeSchedule").addEventListener("click", closeDialog);
    const completeBtn = dlg.querySelector("#completeBtn");
    if (completeBtn) completeBtn.addEventListener("click", () => openCompleteForm(sc));
    const reservationBtn = dlg.querySelector("#reservationBtn");
    if (reservationBtn) reservationBtn.addEventListener("click", () => openReservationForm(sc));
    const deleteBtn = dlg.querySelector("#deleteScheduleBtn");
    if (deleteBtn) {
      deleteBtn.addEventListener("click", () => {
        const confirmDlg = openDialog("<h2>予定の削除</h2><p>" +
          escapeHtml(vehicleLabel(v) + "　" + sc.type + "（期限 " + formatDateJa(sc.dueDate) + "）") +
          " を削除します。" + (sc.reservationDate ? "対応予定（予約）も一緒に消えます。" : "") +
          "元に戻せません。よろしいですか？</p>" +
          '<div class="btn-row"><button type="button" class="btn" id="keepSchedule">やめる</button>' +
          '<button type="button" class="btn danger" id="doDeleteSchedule">削除する</button></div>');
        confirmDlg.querySelector("#keepSchedule").addEventListener("click", () => openScheduleDetail(scheduleId));
        confirmDlg.querySelector("#doDeleteSchedule").addEventListener("click", (e) =>
          runAction(() => api("deleteSchedule", { scheduleId: scheduleId }), e.currentTarget));
      });
    }
  }

  function openCompleteForm(sc) {
    const today = toDateOnlyString(new Date());
    const suggested = sc.intervalMonths ? addMonths(today, sc.intervalMonths) : "";
    const dlg = openDialog("<h2>完了登録</h2><p>" + escapeHtml(vehicleLabel(vehicleById(sc.vehicleId))) +
      "　" + escapeHtml(sc.type) + "</p>" +
      field("完了日", '<input type="date" id="completedDate" value="' + today + '" required>') +
      field("次回期限（書類の正確な日付を入れてください）",
        '<input type="date" id="nextDueDate" value="' + escapeHtml(suggested) + '" required>') +
      (suggested ? '<p class="message">標準間隔（' + escapeHtml(sc.intervalMonths) + "か月）からの候補を表示しています。</p>" : "") +
      field("費用（任意・円）", '<input type="number" id="cost" min="0" inputmode="numeric">') +
      field("業者（任意）", '<input type="text" id="vendor">') +
      '<div class="btn-row"><button type="button" class="btn" id="backBtn">戻る</button>' +
      '<button type="button" class="btn primary" id="saveComplete">保存する</button></div>');
    dlg.querySelector("#backBtn").addEventListener("click", () => openScheduleDetail(sc.scheduleId));
    dlg.querySelector("#saveComplete").addEventListener("click", (e) => {
      const completedDate = dlg.querySelector("#completedDate").value;
      const nextDueDate = dlg.querySelector("#nextDueDate").value;
      if (!completedDate || !nextDueDate) { showDialogError("入力不足", "完了日と次回期限を入れてください。"); return; }
      runAction(() => api("completeSchedule", {
        scheduleId: sc.scheduleId, completedDate: completedDate, nextDueDate: nextDueDate,
        cost: dlg.querySelector("#cost").value, vendor: dlg.querySelector("#vendor").value
      }), e.currentTarget);
    });
  }

  function openReservationForm(sc) {
    const dlg = openDialog("<h2>対応予定（予約）</h2><p>" + escapeHtml(vehicleLabel(vehicleById(sc.vehicleId))) +
      "　" + escapeHtml(sc.type) + "（期限 " + escapeHtml(formatDateShort(sc.dueDate)) + "）</p>" +
      field("対応予定日", '<input type="date" id="reservationDate" value="' + escapeHtml(sc.reservationDate || "") + '" required>') +
      field("時刻", '<input type="time" id="reservationTime" value="' + escapeHtml(sc.reservationTime || "") + '">') +
      field("予約先・メモ", '<input type="text" id="reservationNote" value="' + escapeHtml(sc.reservationNote || "") + '" placeholder="例: ○○自動車">') +
      '<div class="btn-row"><button type="button" class="btn" id="backBtn">戻る</button>' +
      '<button type="button" class="btn primary" id="saveReservation">保存する</button></div>' +
      (sc.reservationDate
        ? '<button type="button" class="btn danger block" id="cancelReservation">予約を取り消す</button>' : ""));
    dlg.querySelector("#backBtn").addEventListener("click", () => openScheduleDetail(sc.scheduleId));
    dlg.querySelector("#saveReservation").addEventListener("click", (e) => {
      const date = dlg.querySelector("#reservationDate").value;
      if (!date) { showDialogError("入力不足", "対応予定日を入れてください。"); return; }
      runAction(() => api("saveReservation", {
        scheduleId: sc.scheduleId, reservationDate: date,
        reservationTime: dlg.querySelector("#reservationTime").value,
        reservationNote: dlg.querySelector("#reservationNote").value
      }), e.currentTarget);
    });
    const cancelBtn = dlg.querySelector("#cancelReservation");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        const confirmDlg = openDialog("<h2>予約の取消</h2><p>この予約を取り消します。よろしいですか？</p>" +
          '<div class="btn-row"><button type="button" class="btn" id="keepBtn">やめる</button>' +
          '<button type="button" class="btn danger" id="doCancel">取り消す</button></div>');
        confirmDlg.querySelector("#keepBtn").addEventListener("click", () => openReservationForm(sc));
        confirmDlg.querySelector("#doCancel").addEventListener("click", (e) =>
          runAction(() => api("cancelReservation", { scheduleId: sc.scheduleId }), e.currentTarget));
      });
    }
  }

  function field(label, inputHtml) {
    return '<label class="field"><span>' + escapeHtml(label) + "</span>" + inputHtml + "</label>";
  }

  /* ---------- 車両登録 ---------- */
  function openVehicleForm() {
    const typeOptions = state.types.map((t) => "<option>" + escapeHtml(t) + "</option>").join("");
    const dlg = openDialog("<h2>車両を登録する</h2>" +
      field("所属先", '<input type="text" id="vAffiliation" required>') +
      field("置場", '<input type="text" id="vPlace" required>') +
      field("車種・車両名", '<input type="text" id="vModel" placeholder="例: ハイエース" required>') +
      field("ナンバープレート", '<input type="text" id="vPlate" placeholder="例: 品川 400 あ 12-34" required>') +
      field("担当者（任意）", '<input type="text" id="vAssignee">') +
      '<label class="field"><span>公開範囲</span><span class="radio-row">' +
      '<label><input type="radio" name="vVisibility" value="normal" checked>全員</label>' +
      '<label><input type="radio" name="vVisibility" value="limited">限定</label></span></label>' +
      "<h3>最初の期限</h3>" +
      field("種類", '<select id="sType">' + typeOptions + "</select>") +
      field("期限日", '<input type="date" id="sDueDate">') +
      field("標準間隔（月・任意）", '<input type="number" id="sInterval" min="1" max="120">') +
      '<p class="message">期限は後からスプレッドシートで追加できます。種類が一覧にない場合は、管理者が設定シートへ追加してください。</p>' +
      '<div class="btn-row"><button type="button" class="btn" id="cancelVehicle">やめる</button>' +
      '<button type="button" class="btn primary" id="saveVehicle">登録する</button></div>');
    dlg.querySelector("#cancelVehicle").addEventListener("click", closeDialog);
    dlg.querySelector("#saveVehicle").addEventListener("click", (e) => {
      const vehicle = {
        affiliation: dlg.querySelector("#vAffiliation").value.trim(),
        place: dlg.querySelector("#vPlace").value.trim(),
        model: dlg.querySelector("#vModel").value.trim(),
        plate: dlg.querySelector("#vPlate").value.trim(),
        assignee: dlg.querySelector("#vAssignee").value.trim(),
        visibility: dlg.querySelector('input[name="vVisibility"]:checked').value
      };
      if (!vehicle.affiliation || !vehicle.place || !vehicle.model || !vehicle.plate) {
        showDialogError("入力不足", "所属先・置場・車種・ナンバープレートを入れてください。");
        return;
      }
      const dueDate = dlg.querySelector("#sDueDate").value;
      const schedules = dueDate ? [{
        type: dlg.querySelector("#sType").value, dueDate: dueDate,
        intervalMonths: dlg.querySelector("#sInterval").value
      }] : [];
      runAction(() => api("createVehicle", { vehicle: vehicle, schedules: schedules }), e.currentTarget);
    });
  }

  /* ---------- 設定 ---------- */
  function renderSettings() {
    const size = currentFontSize();
    const sizeRadio = (value, label) =>
      '<label><input type="radio" name="fontSize" value="' + value + '"' +
      (size === value ? " checked" : "") + ">" + label + "</label>";
    let html = "<h2>設定</h2>";
    html += '<section class="card settings-section"><h3>文字サイズ</h3>' +
      '<div class="radio-row">' + sizeRadio("standard", "標準") + sizeRadio("large", "大") + sizeRadio("xlarge", "特大") + "</div>" +
      "<p>期限はこの大きさで表示されます。あと30日（例）</p></section>";
    html += '<section class="card settings-section"><h3>期限の通知</h3>' +
      '<div class="toggle-row"><span>メール通知を受け取る</span>' +
      '<span class="switch"><input type="checkbox" id="notificationToggle"' +
      (state.user.notification ? " checked" : "") + '><span class="track"></span></span></div>' +
      "<p>期限の30日前・14日前・7日前・前日と、期限切れのときにGmailへ送ります。</p></section>";
    if (isEditor()) {
      html += '<section class="card settings-section"><h3>編集用入口</h3>' +
        "<p>スプレッドシートを直接開く入口です。</p>" +
        '<button type="button" class="btn block" id="editNormal">通常車両用スプレッドシート</button>' +
        '<button type="button" class="btn block" id="editLimited">限定車両用スプレッドシート</button></section>';
    }
    html += '<section class="card settings-section"><h3>はじめての方へ</h3>' +
      "<p>1. 管理者にGmailアドレスを申請してください</p>" +
      "<p>2. 利用OKの通知を受けたら、Googleアカウントでログインします</p>" +
      "<p>ホーム画面への追加（任意）: Androidはブラウザのメニューから「アプリをインストール」、" +
      "iPhoneは共有メニューから「ホーム画面に追加」を選ぶと、アイコンから開けるようになります。</p></section>";
    html += '<section class="card settings-section"><h3>ログイン中</h3>' +
      "<p>" + escapeHtml(state.user.name || "") + "（" + escapeHtml(state.user.email) + "）</p>" +
      '<button type="button" class="btn block" id="logoutBtn">ログアウト</button></section>';
    appEl.innerHTML = html;

    appEl.querySelectorAll('input[name="fontSize"]').forEach((el) => {
      el.addEventListener("change", () => { applyFontSize(el.value); renderSettings(); updateHeader(); });
    });
    document.getElementById("notificationToggle").addEventListener("change", async (e) => {
      const enabled = e.target.checked;
      if (state.busy) { e.target.checked = !enabled; return; }
      state.busy = true;
      e.target.disabled = true;
      try {
        await api("setNotification", { enabled: enabled });
        state.user.notification = enabled;
      } catch (err) {
        e.target.checked = !enabled;
        showNotice("エラー", err.message);
      } finally {
        state.busy = false;
        e.target.disabled = false;
      }
    });
    if (isEditor()) {
      document.getElementById("editNormal").addEventListener("click", () => openEditLink("normal"));
      document.getElementById("editLimited").addEventListener("click", () => openEditLink("limited"));
    }
    document.getElementById("logoutBtn").addEventListener("click", () => {
      state.idToken = null;
      state.user = null;
      state.vehicles = [];
      state.schedules = [];
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
      renderLogin("ログアウトしました。");
    });
  }

  // 編集用リンクはサーバーが権限を確認してから返す（URLをフロントに書かない）
  async function openEditLink(target) {
    if (state.busy) return;
    state.busy = true;
    const win = window.open("", "_blank");
    try {
      const data = await api("getEditLink", { target: target });
      if (win) win.location.href = data.url;
      else window.location.href = data.url;
    } catch (err) {
      if (win) win.close();
      if (err.code === "FORBIDDEN") showNotice("権限がありません", err.message);
      else showNotice("エラー", err.message);
    } finally {
      state.busy = false;
    }
  }

  /* ---------- 画面切替 ---------- */
  function render() {
    updateHeader();
    if (state.view === "calendar") renderCalendar();
    else if (state.view === "vehicles") renderVehicles();
    else if (state.view === "settings") renderSettings();
    else renderDeadlines();
  }
  tabBarEl.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => { state.view = b.getAttribute("data-view"); render(); window.scrollTo(0, 0); });
  });

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => { /* 登録できなくても通常のWebとして動く */ });
    });
  }

  renderLogin("");
}
