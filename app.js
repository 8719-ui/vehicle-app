// 車両管理アプリ PWA 本体
// - Google Identity Services でログインし、IDトークンを Apps Script Webアプリへ送る
// - ログイン成功時にサーバーが端末セッション（14日間有効）を発行するので、
//   次回からはログイン画面なしで入れる。IDトークン自体は約1時間で切れるが、
//   セッションが切れた後は One Tap（auto_select）で再ログインを速くする。
// - 車両データは端末に保存しない。localStorage に置くのは文字サイズ設定と、
//   セッショントークン・有効期限内のIDトークン・ログイン用メールアドレスの
//   ヒントだけ。端末を他人と共用する場合は、設定からログアウトすること
//   （サーバー側セッションも無効化され、端末の保存も消える）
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

// 通知タイミングの選択肢（サーバー側 NOTIFY_BUCKETS と同じ並び）
const NOTIFY_TIMINGS = [
  { value: "30", label: "30日前" },
  { value: "14", label: "14日前" },
  { value: "7", label: "7日前" },
  { value: "1", label: "前日" },
  { value: "overdue", label: "期限切れ" }
];

// 通知タイミング配列を正規化する（未設定は全部ON、未知の値は落とす）
function normalizeNotificationTimings(timings) {
  if (!Array.isArray(timings)) return NOTIFY_TIMINGS.map((t) => t.value);
  return NOTIFY_TIMINGS.map((t) => t.value).filter((v) => timings.indexOf(v) !== -1);
}

// IDトークン（JWT）の有効期限をミリ秒で返す。読めなければ null
function idTokenExpiryMs(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(decodeURIComponent(escape(atob(padded))));
    return payload.exp ? Number(payload.exp) * 1000 : null;
  } catch (e) {
    return null;
  }
}

// 保存したIDトークンがまだ使えるか（期限の60秒前からは使わない）
function isIdTokenUsable(token, nowMs) {
  const exp = idTokenExpiryMs(token);
  if (!exp) return false;
  return exp > (nowMs || Date.now()) + 60000;
}

// 保存した端末セッションが使えそうか（形式が正しく、期限が未来）。
// 期限が分からない場合はサーバーに判定させるため、形式だけで通す。
// 最終判定はサーバー側（無効化・期限切れは AUTH で返る）。
function isSessionTokenUsable(token, expiresAtIso, nowMs) {
  if (!/^[0-9a-f]{64}$/.test(String(token || ""))) return false;
  if (!expiresAtIso) return true;
  const exp = Date.parse(expiresAtIso);
  if (isNaN(exp)) return true;
  return exp > (nowMs || Date.now());
}


// 種類ごとの色と小さなアイコン。行の高さを増やさないよう、本文と同程度以下の
// インラインSVGで表示し、色だけに頼らず種類名の文字も必ず併記する。
const TYPE_VISUALS = {
  "車検": { key: "inspection", color: "#2456a6", bg: "#e7eefb",
    paths: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="m9 14 2 2 4-4"/>' },
  "自賠責": { key: "compulsory", color: "#0f766e", bg: "#e2f2ef",
    paths: '<path d="M12 3 5 5v6c0 4.6 3 8.1 7 10 4-1.9 7-5.4 7-10V5Z"/><path d="m9 12 2 2 4-4"/>' },
  "任意保険": { key: "insurance", color: "#6d4fa1", bg: "#efe9f8",
    paths: '<path d="M12 3a8 8 0 0 1 8 8H4a8 8 0 0 1 8-8Z"/><path d="M12 11v6a3 3 0 0 0 6 0"/>' },
  "法定点検": { key: "check", color: "#9a5b13", bg: "#fbf0dd",
    paths: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.2 2.2M16.2 16.2l2.2 2.2M18.4 5.6l-2.2 2.2M7.8 16.2l-2.2 2.2"/>' },
  "オイル交換": { key: "oil", color: "#8a5a00", bg: "#fff1cf",
    paths: '<path d="M12 3c3.2 4 6 7.2 6 10.2A6 6 0 0 1 6 13.2C6 10.2 8.8 7 12 3Z"/>' },
  "タイヤ交換": { key: "tire", color: "#374151", bg: "#e8ebef",
    paths: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3"/><path d="M12 3.5V9M12 15v5.5M3.5 12H9M15 12h5.5"/>' },
  "バッテリー交換": { key: "battery", color: "#177245", bg: "#e4f3e9",
    paths: '<rect x="3" y="8" width="16" height="9" rx="2"/><path d="M21 11v3M11 9.5 8.8 13h2.4L9.5 16.5"/>' },
  "その他": { key: "other", color: "#5b6b7c", bg: "#edf1f5",
    paths: '<path d="M4 4h7l9 9-7 7-9-9Z"/><circle cx="8" cy="8" r="1.4"/>' }
};

function typeVisual(type) {
  return TYPE_VISUALS[String(type || "").trim()] || TYPE_VISUALS["その他"];
}

function typeIconSvg(type, extraClass) {
  const visual = typeVisual(type);
  return '<svg class="type-icon' + (extraClass ? " " + extraClass : "") +
    '" viewBox="0 0 24 24" aria-hidden="true" focusable="false" ' +
    'fill="none" stroke="' + visual.color + '" stroke-width="1.9" ' +
    'stroke-linecap="round" stroke-linejoin="round">' + visual.paths + "</svg>";
}

// アイコン＋種類名。背景色は淡く、文字色は通常の本文色のままにする。
function typeLabelHtml(type) {
  const visual = typeVisual(type);
  return '<span class="type-label" style="--type-color:' + visual.color +
    ';--type-bg:' + visual.bg + '">' + typeIconSvg(type) +
    '<span>' + escapeHtml(type || "その他") + "</span></span>";
}


// 予定追加フォームの車両選択肢。限定車両は権限がある人だけに出し、
// 同じ車種でも車種＋ナンバー下4桁（＋所属先／置場）で区別できる形にする。
function scheduleVehicleOptions(vehicles, user) {
  const canLimited = !!(user && user.limited);
  return (vehicles || [])
    .filter((v) => v && v.vehicleId && (v.visibility !== "limited" || canLimited))
    .slice()
    .sort((a, b) =>
      String(a.affiliation || "").localeCompare(String(b.affiliation || ""), "ja") ||
      String(a.model || "").localeCompare(String(b.model || ""), "ja") ||
      String(a.plate || "").localeCompare(String(b.plate || ""), "ja"))
    .map((v) => ({
      vehicleId: v.vehicleId,
      label: vehicleLabel(v) + "（" + (v.affiliation || "所属先未設定") + "／" +
        (v.place || "置場未設定") + (v.visibility === "limited" ? "・限定" : "") + "）",
      visibility: v.visibility || "normal"
    }));
}

// 予定追加の入力を検証し、送信用に整える。問題があれば error に文言を入れる。
function validateScheduleDraft(draft) {
  const d = draft || {};
  const value = {
    vehicleId: String(d.vehicleId || "").trim(),
    type: String(d.type || "").trim(),
    dueDate: String(d.dueDate || "").trim(),
    reservationDate: String(d.reservationDate || "").trim(),
    reservationTime: String(d.reservationTime || "").trim(),
    reservationNote: String(d.reservationNote || "").trim(),
    intervalMonths: d.intervalMonths === "" || d.intervalMonths === null || d.intervalMonths === undefined
      ? "" : Number(d.intervalMonths)
  };
  const dateOk = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x) && !!parseDateOnly(x) &&
    toDateOnlyString(parseDateOnly(x)) === x;
  if (!value.vehicleId) return { error: "車両を選んでください。" };
  if (!value.type) return { error: "種類を選んでください。" };
  if (!dateOk(value.dueDate)) return { error: "期限日を入れてください。" };
  if (value.reservationDate && !dateOk(value.reservationDate)) {
    return { error: "対応予定日が正しくありません。" };
  }
  if (!value.reservationDate && (value.reservationTime || value.reservationNote)) {
    return { error: "予約の時刻・予約先を入れる場合は、対応予定日も入れてください。" };
  }
  if (value.reservationTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.reservationTime)) {
    return { error: "予約の時刻が正しくありません。" };
  }
  if (value.intervalMonths !== "" &&
      (!Number.isInteger(value.intervalMonths) || value.intervalMonths < 1 || value.intervalMonths > 120)) {
    return { error: "標準間隔は1〜120か月で入れてください。" };
  }
  return { value: value };
}

// 同一車両・同種類・同期限日の既存予定を探す（送信前の重複チェック用。
// 最終判定はサーバー側でも行う）
function findDuplicateScheduleDraft(schedules, draft) {
  if (!draft) return null;
  return (schedules || []).find((sc) =>
    sc.vehicleId === draft.vehicleId &&
    String(sc.type || "").trim() === String(draft.type || "").trim() &&
    String(sc.dueDate || "") === String(draft.dueDate || "")) || null;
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
    addMonths, escapeHtml, scheduleVehicleOptions, validateScheduleDraft,
    findDuplicateScheduleDraft, TYPE_VISUALS, typeVisual, typeIconSvg, typeLabelHtml,
    NOTIFY_TIMINGS, normalizeNotificationTimings,
    idTokenExpiryMs, isIdTokenUsable, isSessionTokenUsable
  };
}

/* ============ ブラウザ側アプリ ============ */
if (typeof document !== "undefined") {
  const CONFIG = window.VEHICLE_APP_CONFIG || {};
  const state = {
    idToken: null,       // 有効期限（約1時間）内だけ端末にも保存する
    sessionToken: null,  // サーバー発行の端末セッション（14日間ログイン保持）
    sessionExpiresAt: "", // セッションの有効期限（ISO文字列、設定画面の表示用）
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

  /* ログイン状態の保存（車両データは保存しない） */
  const TOKEN_KEY = "vehicleAppIdToken";
  const SESSION_KEY = "vehicleAppSessionToken";
  const SESSION_EXP_KEY = "vehicleAppSessionExpiresAt";
  const HINT_KEY = "vehicleAppLoginHint";
  function saveIdToken(token) {
    try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* 保存できなくても動かす */ }
  }
  function loadIdToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  }
  function saveSession(token, expiresAt) {
    state.sessionToken = token;
    if (expiresAt) state.sessionExpiresAt = expiresAt;
    try {
      localStorage.setItem(SESSION_KEY, token);
      if (expiresAt) localStorage.setItem(SESSION_EXP_KEY, expiresAt);
    } catch (e) { /* 保存できなくても動かす */ }
  }
  function loadSession() {
    try {
      return {
        token: localStorage.getItem(SESSION_KEY) || "",
        expiresAt: localStorage.getItem(SESSION_EXP_KEY) || ""
      };
    } catch (e) { return { token: "", expiresAt: "" }; }
  }
  // セッションだけ消す（メールアドレスのヒントは One Tap 用に残す）
  function clearSavedSession() {
    state.sessionToken = null;
    state.sessionExpiresAt = "";
    try {
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(SESSION_EXP_KEY);
    } catch (e) { /* noop */ }
  }
  function clearSavedLogin() {
    clearSavedSession();
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(HINT_KEY);
    } catch (e) { /* noop */ }
  }
  function saveLoginHint(email) {
    try { if (email) localStorage.setItem(HINT_KEY, email); } catch (e) { /* noop */ }
  }
  function loadLoginHint() {
    try { return localStorage.getItem(HINT_KEY) || ""; } catch (e) { return ""; }
  }

  function isEditor() { return state.user && state.user.role === "editor"; }
  function vehicleById(id) { return state.vehicles.find((v) => v.vehicleId === id) || null; }
  function scheduleById(id) { return state.schedules.find((s) => s.scheduleId === id) || null; }

  /* API通信: text/plain でPOSTし、プリフライトを避ける。
     認証は端末セッション（14日）を優先し、無ければIDトークン（約1時間）を使う。 */
  async function api(action, payload) {
    if (!state.sessionToken && !state.idToken) throw new Error("ログインが必要です");
    const usedSession = !!state.sessionToken;
    const res = await fetch(CONFIG.API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: action,
        sessionToken: state.sessionToken || undefined,
        idToken: state.idToken || undefined,
        payload: payload || {}
      })
    });
    if (!res.ok) throw new Error("通信に失敗しました（" + res.status + "）");
    const json = await res.json();
    if (!json.ok) {
      if (json.code === "AUTH") {
        // 期限切れ・無効化された保存は残さない（ヒントは One Tap 用に残す）
        if (usedSession) clearSavedSession();
        else { try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* noop */ } }
      }
      if (json.code === "UNREGISTERED") clearSavedLogin();
      const err = new Error(json.error || "処理に失敗しました");
      err.code = json.code || "";
      err.email = json.email || "";
      throw err;
    }
    // bootstrap で新しいセッションが発行されたら保存する（次回からログイン不要）
    if (json.data && json.data.sessionToken) {
      saveSession(json.data.sessionToken, json.data.sessionExpiresAt || "");
    } else if (json.data && json.data.sessionExpiresAt) {
      state.sessionExpiresAt = json.data.sessionExpiresAt;
      try { localStorage.setItem(SESSION_EXP_KEY, json.data.sessionExpiresAt); } catch (e) { /* noop */ }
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

  // ログイン確認中の表示（ボタンは出さず、待ち状態だと分かるようにする）
  function renderChecking(message) {
    headerEl.hidden = true;
    tabBarEl.hidden = true;
    appEl.innerHTML =
      '<section class="card login-card"><h1>車両管理</h1>' +
      '<p class="checking"><span class="spinner" aria-hidden="true"></span>' +
      escapeHtml(message || "ログイン確認中です…お待ちください") + "</p></section>";
  }

  let gisInitialized = false;
  function initGoogleButton() {
    const el = document.getElementById("googleButton");
    if (!el) return;
    if (!CONFIG.GOOGLE_CLIENT_ID || CONFIG.GOOGLE_CLIENT_ID.indexOf("YOUR_") === 0) {
      el.innerHTML = '<p class="message error">設定が未完了です。管理者に連絡してください（config.js のクライアントID）。</p>';
      return;
    }
    const tryInit = () => {
      if (!window.google || !google.accounts || !google.accounts.id) { setTimeout(tryInit, 300); return; }
      if (!gisInitialized) {
        const hint = loadLoginHint();
        google.accounts.id.initialize({
          client_id: CONFIG.GOOGLE_CLIENT_ID,
          callback: onCredential,
          // 前回ログインした端末では、One Tapで自動選択して再ログインを速くする
          auto_select: !!hint,
          login_hint: hint || undefined,
          cancel_on_tap_outside: false
        });
        gisInitialized = true;
      }
      google.accounts.id.renderButton(el, { theme: "outline", size: "large", text: "signin_with", locale: "ja", width: 320 });
      // 前回ログイン済みの端末では One Tap も出して、押す手間を減らす
      if (loadLoginHint()) {
        try { google.accounts.id.prompt(); } catch (e) { /* 出なくてもボタンで入れる */ }
      }
    };
    tryInit();
  }

  async function onCredential(response) {
    // 別アカウントで入り直す場合に備え、古いセッションは捨ててIDトークンで認証する
    // （成功すれば bootstrap で新しいセッションが発行される）
    clearSavedSession();
    state.idToken = response.credential;
    saveIdToken(state.idToken);
    renderChecking("ログイン確認中です…お待ちください");
    try {
      await reload();
      saveLoginHint(state.user && state.user.email);
      showApp();
    } catch (err) {
      state.idToken = null;
      if (err.code === "UNREGISTERED") {
        clearSavedLogin();
        renderUnregistered(err.email || "");
      } else {
        renderLogin(err.message, true);
      }
    }
  }

  // 起動時: まず端末セッション（14日）で入り、無ければ保存したIDトークン
  // （約1時間）を試す。どちらも使えなければ通常のログイン画面を出す。
  async function restoreSession() {
    const session = loadSession();
    if (isSessionTokenUsable(session.token, session.expiresAt)) {
      state.sessionToken = session.token;
      state.sessionExpiresAt = session.expiresAt || "";
      renderChecking("ログイン確認中です…お待ちください");
      try {
        await reload();
        saveLoginHint(state.user && state.user.email);
        showApp();
        return;
      } catch (err) {
        if (err.code === "UNREGISTERED") {
          clearSavedLogin();
          renderUnregistered(err.email || "");
          return;
        }
        if (err.code === "AUTH") {
          // 期限切れ・無効化されたセッションは消して、通常ログインへ戻す
          // （api 側でも消しているが、念のためここでも確実に消す）
          clearSavedSession();
          renderLogin("ログイン保持の期限が切れました。もう一度ログインしてください。");
          return;
        }
        // 通信エラー等ではセッションを消さず、次回開いたときに再試行できるようにする
        state.sessionToken = null;
        renderLogin(err.message, true);
        return;
      }
    }
    if (session.token) clearSavedSession(); // 期限切れ・形式違いの保存は残さない
    const saved = loadIdToken();
    if (!saved || !isIdTokenUsable(saved)) {
      if (saved) { try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* noop */ } }
      renderLogin("");
      return;
    }
    state.idToken = saved;
    renderChecking("ログイン確認中です…お待ちください");
    try {
      await reload();
      saveLoginHint(state.user && state.user.email);
      showApp();
    } catch (err) {
      state.idToken = null;
      if (err.code === "UNREGISTERED") {
        clearSavedLogin();
        renderUnregistered(err.email || "");
      } else if (err.code === "AUTH") {
        renderLogin("ログインの有効期限が切れました。もう一度ログインしてください。");
      } else {
        // 通信エラー等ではトークンを消さず、再試行できるようにする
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
    const visual = typeVisual(sc.type);
    return '<button type="button" class="item-card schedule-card" style="--type-color:' + visual.color +
      '" data-schedule="' + escapeHtml(sc.scheduleId) + '">' +
      '<span class="item-row"><span class="item-main">' +
      '<span class="item-title">' + escapeHtml(v ? v.model : "車両") +
      ' <span class="plate-last4">' + escapeHtml(plateLast4(v && v.plate)) + "</span>　" +
      typeLabelHtml(sc.type) + "</span>" +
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
    if (isEditor()) {
      html += '<button type="button" class="btn primary add-schedule-fab" id="addScheduleBtn">＋ 予定を追加</button>';
    }
    appEl.innerHTML = html;
    bindScheduleCards(appEl);
    const addBtn = document.getElementById("addScheduleBtn");
    if (addBtn) addBtn.addEventListener("click", () => openScheduleForm({ dueDate: toDateOnlyString(new Date()) }));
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
      .map((d, i) => '<div class="cal-dow' + (i === 0 ? " sun" : i === 6 ? " sat" : "") + '">' + d + "</div>").join("");
    cells.forEach((cell) => {
      const items = calendarDayItems(state.schedules, cell.date);
      let marks = "";
      items.deadlines.slice(0, 1).forEach((sc) => {
        const v = vehicleById(sc.vehicleId);
        const visual = typeVisual(sc.type);
        marks += '<span class="cal-mark deadline" style="--type-color:' + visual.color + '">' +
          typeIconSvg(sc.type, "cal-type-icon") + escapeHtml(plateLast4(v && v.plate)) + " " + escapeHtml(sc.type) + "</span>";
      });
      if (items.deadlines.length > 1) {
        marks += '<span class="cal-mark deadline">●他' + (items.deadlines.length - 1) + "件</span>";
      }
      items.reservations.slice(0, 1).forEach((sc) => {
        marks += '<span class="cal-mark reservation">◆' + escapeHtml(sc.reservationTime || "") + "</span>";
      });
      if (items.reservations.length > 1) {
        marks += '<span class="cal-mark reservation">◆他' + (items.reservations.length - 1) + "件</span>";
      }
      const dow = parseDateOnly(cell.date).getDay();
      html += '<button type="button" class="cal-cell' + (cell.inMonth ? "" : " outside") +
        (dow === 0 ? " sun" : dow === 6 ? " sat" : "") +
        (items.deadlines.length ? " has-deadline" : "") +
        (items.reservations.length ? " has-reservation" : "") +
        (cell.date === todayStr ? " today" : "") + (cell.date === state.selectedDate ? " selected" : "") +
        '" data-date="' + cell.date + '"><span class="cal-day">' + cell.day + "</span>" + marks + "</button>";
    });
    html += "</div>";
    html += '<p class="cal-legend"><span class="deadline">●</span> 期限（アイコンと色は種類）　<span class="reservation">◆</span> 対応予定（予約・時刻付き）</p></section>';

    const day = calendarDayItems(state.schedules, state.selectedDate);
    html += '<div class="day-heading"><h2>' + escapeHtml(formatDateJa(state.selectedDate)) + "</h2>" +
      (isEditor()
        ? '<button type="button" class="btn primary add-schedule-day" id="addScheduleDayBtn">＋ この日に予定追加</button>'
        : "") + "</div>";
    html += "<h3>◆ 対応予定（予約）</h3>";
    if (!day.reservations.length) html += '<p class="empty">この日の対応予定はありません。</p>';
    html += '<div class="list">' + day.reservations.map((sc) => {
      const v = vehicleById(sc.vehicleId);
      const visual = typeVisual(sc.type);
    return '<button type="button" class="item-card schedule-card" style="--type-color:' + visual.color +
      '" data-schedule="' + escapeHtml(sc.scheduleId) + '">' +
        '<span class="item-title">' + escapeHtml(sc.reservationTime || "時刻未定") + "　" +
        escapeHtml(v ? v.model : "車両") + ' <span class="plate-last4">' +
        escapeHtml(plateLast4(v && v.plate)) + "</span>　" + typeLabelHtml(sc.type) + "</span>" +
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
    const addDayBtn = document.getElementById("addScheduleDayBtn");
    if (addDayBtn) {
      addDayBtn.addEventListener("click", () => openScheduleForm({ dueDate: state.selectedDate }));
    }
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
          ? '<span class="item-sub">次の期限 ' + typeLabelHtml(next.type) + '</span>' +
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
    if (isEditor()) {
      html += '<button type="button" class="btn primary block" id="addScheduleForVehicle">＋ この車両に予定を追加</button>';
    }
    if (history.length) {
      html += "<h3>最近の整備履歴</h3>" + history.map((h) =>
        "<p>" + escapeHtml(formatDateShort(h.completedDate)) + "　" + typeLabelHtml(h.type) +
        (h.vendor ? "　" + escapeHtml(h.vendor) : "") + "</p>").join("");
    }
    if (isEditor()) {
      const toLimited = v.visibility !== "limited";
      // ほとんど押さない・誤押しが危ない操作は、折りたたみ内に小さく収める
      html += '<details class="more-actions"><summary>その他の操作</summary>' +
        '<div class="more-actions-body">' +
        '<button type="button" class="btn small" id="toggleVisibility">' +
        (toLimited ? "限定車両に切り替える" : "全員表示に戻す") + "</button>" +
        '<button type="button" class="btn small danger" id="deleteVehicle">この車両を削除する</button>' +
        "</div></details>";
    }
    html += '<div class="btn-row"><button type="button" class="btn primary" id="closeDetail">閉じる</button></div>';
    const dlg = openDialog(html);
    bindScheduleCards(dlg);
    dlg.querySelector("#closeDetail").addEventListener("click", closeDialog);
    const addScheduleBtn = dlg.querySelector("#addScheduleForVehicle");
    if (addScheduleBtn) {
      addScheduleBtn.addEventListener("click", () =>
        openScheduleForm({ vehicleId: vehicleId, dueDate: toDateOnlyString(new Date()) }));
    }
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
    let html = "<h2>" + escapeHtml(vehicleLabel(v)) + "　" + typeLabelHtml(sc.type) + "</h2>";
    html += '<table class="detail-table">' +
      row("車両", (v ? v.model + "　" + v.plate : "")) +
      row("所属先／置場", v ? v.affiliation + "／" + v.place : "") +
      "<tr><th>種類</th><td>" + typeLabelHtml(sc.type) + "</td></tr>" +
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


  /* ---------- 予定（期限）追加 ---------- */
  function openScheduleForm(initial) {
    if (!isEditor()) return;
    const init = initial || {};
    const options = scheduleVehicleOptions(state.vehicles, state.user);
    if (!options.length) {
      showNotice("予定を追加できません", "先に「車両」画面から車両を登録してください。");
      return;
    }
    const types = state.types && state.types.length ? state.types : Object.keys(TYPE_VISUALS);
    const selectedVehicleId = options.some((o) => o.vehicleId === init.vehicleId)
      ? init.vehicleId : options[0].vehicleId;
    const vehicleOptions = options.map((o) =>
      '<option value="' + escapeHtml(o.vehicleId) + '"' +
      (o.vehicleId === selectedVehicleId ? " selected" : "") + ">" + escapeHtml(o.label) + "</option>"
    ).join("");
    const typeOptions = types.map((t) => "<option>" + escapeHtml(t) + "</option>").join("");
    const dlg = openDialog("<h2>予定を追加する</h2>" +
      field("車両（車種＋ナンバー下4桁）", '<select id="newScheduleVehicle">' + vehicleOptions + "</select>") +
      '<label class="field"><span>種類</span><span class="type-select-row">' +
      '<select id="newScheduleType">' + typeOptions + '</select><span id="newScheduleTypePreview">' +
      typeLabelHtml(types[0]) + "</span></span></label>" +
      field("期限日", '<input type="date" id="newScheduleDueDate" value="' +
        escapeHtml(init.dueDate || toDateOnlyString(new Date())) + '" required>') +
      "<h3>対応予定（予約・任意）</h3>" +
      field("対応予定日", '<input type="date" id="newScheduleReservationDate">') +
      field("時刻（任意）", '<input type="time" id="newScheduleReservationTime">') +
      field("予約先・メモ（任意）", '<input type="text" id="newScheduleReservationNote" placeholder="例: ○○自動車">') +
      field("標準間隔（月・任意）", '<input type="number" id="newScheduleInterval" min="1" max="120" inputmode="numeric">') +
      '<p class="message">予約を入れない場合は、対応予定日は空のままで大丈夫です。</p>' +
      '<div class="btn-row"><button type="button" class="btn" id="cancelSchedule">やめる</button>' +
      '<button type="button" class="btn primary" id="saveSchedule">追加する</button></div>');
    const typeSelect = dlg.querySelector("#newScheduleType");
    typeSelect.addEventListener("change", () => {
      dlg.querySelector("#newScheduleTypePreview").innerHTML = typeLabelHtml(typeSelect.value);
    });
    dlg.querySelector("#cancelSchedule").addEventListener("click", closeDialog);
    dlg.querySelector("#saveSchedule").addEventListener("click", (e) => {
      const checked = validateScheduleDraft({
        vehicleId: dlg.querySelector("#newScheduleVehicle").value,
        type: typeSelect.value,
        dueDate: dlg.querySelector("#newScheduleDueDate").value,
        reservationDate: dlg.querySelector("#newScheduleReservationDate").value,
        reservationTime: dlg.querySelector("#newScheduleReservationTime").value,
        reservationNote: dlg.querySelector("#newScheduleReservationNote").value,
        intervalMonths: dlg.querySelector("#newScheduleInterval").value
      });
      if (checked.error) { showDialogError("入力不足", checked.error); return; }
      if (findDuplicateScheduleDraft(state.schedules, checked.value)) {
        showDialogError("重複しています",
          "同じ車両・同じ種類・同じ期限日の予定がすでにあります。重複する予定は先に削除してください。");
        return;
      }
      runAction(() => api("createSchedule", checked.value), e.currentTarget);
    });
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
      '<p class="message">期限は後から「期限」画面やカレンダーの「予定を追加」から追加できます。種類が一覧にない場合は、管理者が設定シートへ追加してください。</p>' +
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
    const timings = normalizeNotificationTimings(state.user.notificationTimings);
    html += '<section class="card settings-section"><h3>期限の通知</h3>' +
      '<div class="toggle-row"><span>メール通知を受け取る</span>' +
      '<span class="switch"><input type="checkbox" id="notificationToggle"' +
      (state.user.notification ? " checked" : "") + '><span class="track"></span></span></div>' +
      '<p class="message">受け取るタイミングを選べます（期限切れは、過ぎている間は毎朝送ります）。</p>' +
      '<div class="timing-list">' +
      NOTIFY_TIMINGS.map((t) =>
        '<label class="timing-item"><input type="checkbox" class="notificationTiming" value="' + t.value + '"' +
        (timings.indexOf(t.value) !== -1 ? " checked" : "") +
        (state.user.notification ? "" : " disabled") + "><span>" + t.label + "</span></label>"
      ).join("") +
      "</div></section>";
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
      '<p class="message">この端末では14日間ログインが保持されます' +
      (state.sessionExpiresAt
        ? "（" + escapeHtml(formatDateShort(toDateOnlyString(new Date(state.sessionExpiresAt)))) + "まで）"
        : "") +
      "。共用端末では、使い終わったらログアウトしてください。</p>" +
      '<button type="button" class="btn block" id="logoutBtn">ログアウト</button></section>';
    appEl.innerHTML = html;

    appEl.querySelectorAll('input[name="fontSize"]').forEach((el) => {
      el.addEventListener("change", () => { applyFontSize(el.value); renderSettings(); updateHeader(); });
    });
    const saveNotificationSettings = async (revert) => {
      if (state.busy) { revert(); return; }
      const enabled = document.getElementById("notificationToggle").checked;
      const selected = Array.prototype.map.call(
        appEl.querySelectorAll(".notificationTiming:checked"), (el) => el.value);
      state.busy = true;
      const controls = appEl.querySelectorAll("#notificationToggle, .notificationTiming");
      controls.forEach((el) => { el.disabled = true; });
      try {
        await api("setNotification", { enabled: enabled, timings: selected });
        state.user.notification = enabled;
        state.user.notificationTimings = normalizeNotificationTimings(selected);
      } catch (err) {
        revert();
        showNotice("エラー", err.message);
      } finally {
        state.busy = false;
        renderSettings();
        updateHeader();
      }
    };
    document.getElementById("notificationToggle").addEventListener("change", (e) => {
      const enabled = e.target.checked;
      saveNotificationSettings(() => { e.target.checked = !enabled; });
    });
    appEl.querySelectorAll(".notificationTiming").forEach((el) => {
      el.addEventListener("change", () => {
        const checked = el.checked;
        saveNotificationSettings(() => { el.checked = !checked; });
      });
    });
    if (isEditor()) {
      document.getElementById("editNormal").addEventListener("click", () => openEditLink("normal"));
      document.getElementById("editLimited").addEventListener("click", () => openEditLink("limited"));
    }
    document.getElementById("logoutBtn").addEventListener("click", async (e) => {
      if (state.busy) return;
      state.busy = true;
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = "ログアウト中…";
      try {
        // サーバー側セッションも無効化する。失敗しても端末側の保存は必ず消す
        if (state.sessionToken) await api("logout");
      } catch (err) { /* 通信失敗でもログアウト自体は進める */ }
      state.busy = false;
      clearSavedLogin();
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

  restoreSession();
}
