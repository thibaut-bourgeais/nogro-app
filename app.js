"use strict";

// All data lives in localStorage on the phone. Use the backup export to keep a copy.
const STORAGE_KEY = "nogro.v1";
const REST_DEFAULT_S = 120;
const REPORT_HISTORY_SESSIONS = 12; // ~4-6 weeks at 2-3 sessions/week
const LONG_TERM_MONTHS = 6;
const MEASURES_IN_REPORT = 6;

// Sync config (incl. token) is kept apart so it never ends up in a backup export.
const SYNC_KEY = "nogro.sync";
const SYNC_DEBOUNCE_MS = 2000;
const SYNC_STALE_MS = 60 * 1000; // pull when the app comes back to the front, so the coach's evening changes arrive before any local edit

const defaultState = () => ({
  profile: { goals: "", level: "", constraints: "", schedule: "", equipment: "", heightCm: "", coach: "claude", sound: "on" },
  coachMemory: [], // long-term notes, rewritten by the coach on each plan import, editable by hand
  history: [], // finished sessions, oldest first
  measurements: [], // { id, date: "YYYY-MM-DD", weightKg, fatPct, muscleKg, bmrKcal, note }, oldest first
  exerciseLinks: {}, // lowercase exercise name -> free-exercise-db id
  food: { likes: "", dislikes: "", allergies: "", cooking: "", other: "" }, // meal-idea preferences
  meals: [], // meal ideas from the LLM: { id, name, type, portions, kcal, protein, prepMin, batch, ingredients, steps, tips, fav }
  shopping: [], // { text, done }
  foodProfile: { done: false, doneAt: "", answers: {} }, // questionnaire answers (see QUIZ)
  mealLog: [], // photographed meals: { id, date, time, note, photo, uploaded, est? } ; est is filled by the evening coach run
  dayNotes: {}, // "YYYY-MM-DD" -> coach comment on that day's nutrition
  deleted: [], // ids of deleted sessions, so a sync merge does not bring them back
  plan: null, // next session prescribed by the coach
  active: null, // session in progress (local only, not synced)
  updatedAt: 0, // epoch ms of the last change to synced data
  sectionAt: {}, // per-section epoch ms (see SECTIONS): the newer side wins section by section when merging
});

let state = load();
let lastCore = JSON.stringify(core(state));

// Sections that one side replaces as a whole on merge. Each has its own date so a change to one
// (say the coach's new plan) is never overwritten by an unrelated change to another on the phone.
const SECTIONS = ["profile", "coachMemory", "plan", "food", "meals", "shopping", "foodProfile"];
for (const k of SECTIONS) if (state.sectionAt[k] === undefined) state.sectionAt[k] = state.updatedAt || 0;
const sectionHash = Object.fromEntries(SECTIONS.map((k) => [k, JSON.stringify(state[k])]));
let sync = loadSync();
let view = state.active ? "workout" : "home";
let viewArg = null;
let rest = null; // { endAt: epoch ms, totalS: number }
let work = null; // running stopwatch: { ex, set, goAt: epoch ms, target: s }
let wkFocus = null; // index of the exercise shown in the workout view (null = first unfinished)
let wkSheet = null; // null | "list" | "menu": open bottom sheet in the workout view
let wakeLock = null;

// ---------- storage ----------

// The coach may write shopping lines as plain strings; the app stores { text, done }.
const shopItems = (list) =>
  (Array.isArray(list) ? list : [])
    .map((x) => (typeof x === "string" ? { text: x, done: false } : { text: String(x?.text ?? ""), done: Boolean(x?.done) }))
    .filter((x) => x.text.trim());

function normalize(s) {
  const d = defaultState();
  return { ...d, ...s, sectionAt: { ...(s.sectionAt || {}) }, shopping: shopItems(s.shopping), profile: { ...d.profile, ...s.profile }, food: { ...d.food, ...s.food }, foodProfile: { ...d.foodProfile, ...s.foodProfile } };
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? normalize(JSON.parse(raw)) : defaultState();
  } catch {
    return defaultState();
  }
}

// The part of the state that is synced to GitHub.
function core(s) {
  return {
    profile: s.profile,
    coachMemory: s.coachMemory,
    history: s.history,
    measurements: s.measurements,
    exerciseLinks: s.exerciseLinks,
    food: s.food,
    meals: s.meals,
    shopping: s.shopping,
    foodProfile: s.foodProfile,
    mealLog: s.mealLog,
    dayNotes: s.dayNotes,
    deleted: s.deleted,
    plan: s.plan,
  };
}

function save() {
  const snap = JSON.stringify(core(state));
  if (snap !== lastCore) {
    lastCore = snap;
    const now = Date.now();
    state.updatedAt = now;
    // Date only the sections whose content really changed.
    for (const k of SECTIONS) {
      const h = JSON.stringify(state[k]);
      if (h !== sectionHash[k]) {
        sectionHash[k] = h;
        state.sectionAt[k] = now;
      }
    }
    scheduleSync();
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

navigator.storage?.persist?.();

// ---------- helpers ----------

const $ = (sel) => document.querySelector(sel);

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function num(v) {
  if (v === "" || v === null || v === undefined) return "";
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : "";
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
}

function isoDay(iso) {
  return iso.slice(0, 10);
}

// Timed sets store the duration in seconds in "reps".
function fmtSet(s, timed = false) {
  const rpe = s.rpe !== "" && s.rpe !== undefined ? `@${s.rpe}` : "";
  const hasKg = s.kg !== "" && s.kg !== undefined;
  if (timed) return `${hasKg ? `${s.kg}kg ` : ""}${s.reps} s${rpe}`;
  return `${hasKg ? `${s.kg}kg` : "PDC"}×${s.reps}${rpe}`;
}

const fmtSets = (ex) => (ex.sets || []).map((s) => fmtSet(s, ex.timed)).join(", ");

// BMI = kg / m². Returns "" when height or weight is missing.
function bmi(weightKg, heightCm = state.profile.heightCm) {
  const h = num(heightCm) / 100;
  return h && typeof weightKg === "number" ? Math.round((weightKg / (h * h)) * 10) / 10 : "";
}

function fmtMeasure(m) {
  const parts = [
    m.weightKg !== "" && `${m.weightKg} kg`,
    m.fatPct !== "" && `${m.fatPct} % MG`,
    m.muscleKg !== "" && `${m.muscleKg} kg muscle squelettique`,
    bmi(m.weightKg) !== "" && `IMC ${bmi(m.weightKg)}`,
    m.bmrKcal !== "" && `métabolisme de base ${m.bmrKcal} kcal`,
    m.note && m.note,
  ].filter(Boolean);
  return `- ${m.date} : ${parts.join(", ")}`;
}

function deaccent(s) {
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function sameName(a, b) {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// Built-in catalogue of common gym exercises, so a replacement is always one tap away.
// Names match the ones already used in the log; timed ones log seconds instead of reps.
const CATALOG = [
  "Développé couché barre", "Développé couché haltères", "Développé incliné barre", "Développé incliné haltères",
  "Écarté poulie vis-à-vis", "Dips", "Pompes",
  "Tirage vertical", "Tirage horizontal poulie", "Tractions", "Rowing barre", "Rowing haltère unilatéral", "Face pull",
  "Développé militaire barre", "Développé militaire haltères assis", "Élévations latérales haltères", "Oiseau haltères",
  "Curl biceps haltères", "Curl barre EZ", "Curl marteau", "Extension triceps poulie haute", "Barre au front",
  "Squat barre", "Goblet squat", "Presse", "Fentes haltères", "Squat bulgare", "Soulevé de terre",
  "Soulevé de terre roumain haltères", "Hip thrust", "Leg curl assis", "Leg extension", "Mollets debout machine",
  "Crunch poulie", "Relevé de jambes suspendu", "Gainage planche", "Vélo zone 2", "Rameur",
];
const CATALOG_TIMED = new Set(["gainage planche", "velo zone 2", "rameur"]);

// ---------- muscle groups & weekly volume ----------

// Radar axes: one per muscle, because the 10-16 sets target is per muscle.
const MUSCLE_GROUPS = ["Pectoraux", "Dos", "Épaules", "Biceps", "Triceps", "Quadriceps", "Ischios-fessiers", "Abdos"];
// Counted and reported, but no target and no radar axis.
const EXTRA_GROUPS = ["Mollets"];

// First matching rule wins, so specific names come before generic words
// ("mollets sur presse" before "presse", "relevé de jambes" before leg words, "face pull" before "pull").
// Weights: 1 = primary muscle, 0.5 = secondary muscle.
const MUSCLE_RULES = [
  [/gainage|planche|crunch|releve de jambes|abdo|roue abdominale|russian twist/, { Abdos: 1 }],
  [/\bvelo\b|\brameur\b|\btapis\b|elliptique|cardio|corde a sauter|\bmarche\b/, {}],
  [/face pull|oiseau|reverse fly/, { Épaules: 1, Dos: 0.5 }],
  [/developpe militaire|arnold|shoulder press|developpe epaules/, { Épaules: 1, Triceps: 0.5 }],
  [/elevation|epaule|shrug|trapeze/, { Épaules: 1 }],
  [/souleve de terre|deadlift|good morning/, { "Ischios-fessiers": 1, Dos: 0.5 }],
  [/mollet|calf/, { Mollets: 1 }],
  [/leg curl|ischio|hip thrust|fessier|glute|abducteur/, { "Ischios-fessiers": 1 }],
  [/leg extension/, { Quadriceps: 1 }],
  [/presse|squat|fente|leg press|step up|quadri|adducteur/, { Quadriceps: 1, "Ischios-fessiers": 0.5 }],
  [/ecarte|butterfly|pec deck|cable fly/, { Pectoraux: 1 }],
  [/developpe couche|developpe incline|developpe decline|pompe|dips|bench|pectoraux/, { Pectoraux: 1, Triceps: 0.5 }],
  [/tirage|rowing|traction|pull|lat |dos/, { Dos: 1, Biceps: 0.5 }],
  [/triceps|barre au front|kickback/, { Triceps: 1 }],
  [/curl|biceps|marteau/, { Biceps: 1 }],
];

// Returns { group: weight }, {} for cardio, or null when the name is not recognised.
function muscleGroups(name) {
  const n = ` ${deaccent(name)} `;
  for (const [re, groups] of MUSCLE_RULES) if (re.test(n)) return groups;
  return null;
}

// Local calendar day, as YYYY-MM-DD (startedAt is UTC).
function localDay(isoOrDate) {
  const d = new Date(isoOrDate);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDay(d);
}

// Effective sets per group over the `days` days ending on `endDay` (included).
// Warm-up sets (RPE ≤ 5) do not count; secondary muscles count half.
function weeklyVolume(endDay, days = 7) {
  const startDay = addDays(endDay, -(days - 1));
  const vol = Object.fromEntries([...MUSCLE_GROUPS, ...EXTRA_GROUPS].map((g) => [g, 0]));
  const unknown = new Set();
  let sessions = 0;
  for (const h of state.history) {
    const day = localDay(h.startedAt);
    if (day < startDay || day > endDay) continue;
    sessions++;
    for (const e of h.exercises) {
      const groups = muscleGroups(e.name);
      if (!groups) unknown.add(e.name);
      const sets = e.sets.filter((s) => !(typeof s.rpe === "number" && s.rpe <= 5)).length;
      for (const [g, w] of Object.entries(groups || {})) vol[g] += sets * w;
    }
  }
  // Weeks actually covered: the window may start before the first session.
  const first = state.history.length ? localDay(state.history[0].startedAt) : endDay;
  const from = first > startDay ? first : startDay;
  const coveredDays = Math.round((new Date(`${endDay}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86400000) + 1;
  const weeks = Math.max(1, coveredDays / 7);
  return { startDay, endDay, sessions, vol, weeks, unknown: [...unknown] };
}

const fmtDayShort = (day) => new Date(`${day}T12:00:00`).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });

function fmtVolume(v) {
  const f = (g) => `${g} ${Math.round(v.vol[g] * 10) / 10}`;
  return MUSCLE_GROUPS.map(f).join(" · ") + ` (hors cible : ${EXTRA_GROUPS.map(f).join(" · ")})` +
    (v.unknown.length ? `\n  (non classés : ${v.unknown.join(", ")})` : "");
}

// Known exercise names, most used first, then the catalogue. Key = name without case or accents.
function knownExercises() {
  const byKey = new Map();
  const add = (name, uses) => {
    const k = deaccent(name.trim());
    const cur = byKey.get(k) || { name: name.trim(), uses: 0 };
    cur.uses += uses;
    byKey.set(k, cur);
  };
  for (const h of state.history) for (const e of h.exercises) add(e.name, 1);
  if (state.plan) for (const e of state.plan.exercises) add(e.name, 0.5);
  for (const n of CATALOG) add(n, 0);
  return [...byKey.values()].sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name)).map((x) => x.name);
}

// Suggestions for the "add exercise" box: every query word must start a word of the name.
function exSuggestions(query) {
  const inWorkout = new Set((state.active?.exercises || []).map((e) => deaccent(e.name)));
  const words = deaccent(query).split(/[^a-z0-9]+/).filter(Boolean);
  const matches = (n) => {
    const nw = deaccent(n).split(/[^a-z0-9]+/);
    return words.every((w) => nw.some((x) => x.startsWith(w)));
  };
  // Exercises already in the workout are shown greyed, so a near-duplicate is never added by mistake.
  const already = words.length ? state.active.exercises.map((e) => e.name).filter(matches) : [];
  const hits = knownExercises()
    .filter((n) => !inWorkout.has(deaccent(n)))
    .filter(matches)
    .slice(0, 8);
  const exact = knownExercises().some((n) => deaccent(n) === deaccent(query.trim()));
  const fresh = query.trim() && !exact
    ? `<button class="suggest new" data-action="add-ex-name" data-name="${esc(query.trim())}">+ Nouvel exercice « ${esc(query.trim())} »</button>`
    : "";
  return (
    already.map((n) => `<span class="suggest done">${esc(n)} · déjà dans la séance</span>`).join("") +
    hits.map((n) => `<button class="suggest" data-action="add-ex-name" data-name="${esc(n)}">${esc(n)}</button>`).join("") +
    fresh
  );
}

function lastPerf(name) {
  for (let i = state.history.length - 1; i >= 0; i--) {
    const ex = state.history[i].exercises.find((e) => sameName(e.name, name));
    if (ex) return { date: state.history[i].startedAt, sets: ex.sets, timed: ex.timed, comment: ex.comment };
  }
  return null;
}

function go(v, arg = null) {
  wkSheet = null;
  barSheet = null;
  bodySheet = false;
  view = v;
  viewArg = arg;
  render();
  window.scrollTo(0, 0);
}

// ---------- workout logic ----------

function startWorkout(fromPlan) {
  const p = fromPlan ? state.plan : null;
  state.active = {
    id: Date.now().toString(36),
    name: p?.name || "Séance libre",
    startedAt: new Date().toISOString(),
    plan: p ? structuredClone(p) : null,
    exercises: p
      ? p.exercises.map((e) => ({
          name: e.name,
          restS: e.rest_s || REST_DEFAULT_S,
          note: e.notes || "",
          timed: Boolean(e.timed),
          sets: (e.sets || []).map((s) => ({ kg: s.kg ?? "", reps: s.reps ?? "", rpe: s.rpe ?? "", done: false })),
        }))
      : [],
  };
  wkFocus = null;
  save();
  go("workout");
}

function addExercise(name) {
  name = name.trim();
  if (!name) return;
  // Reuse the exact known spelling, so the coach sees one name per exercise.
  name = knownExercises().find((n) => deaccent(n) === deaccent(name)) || name;
  const prev = lastPerf(name);
  const seed = prev?.sets.at(-1);
  state.active.exercises.push({
    name,
    restS: REST_DEFAULT_S,
    note: "",
    timed: Boolean(prev?.timed ?? CATALOG_TIMED.has(deaccent(name))),
    sets: [{ kg: seed?.kg ?? "", reps: seed?.reps ?? "", rpe: "", done: false }],
  });
  wkFocus = state.active.exercises.length - 1;
  wkSheet = null;
  save();
  render();
  window.scrollTo(0, 0);
}

function finishWorkout(form) {
  const a = state.active;
  const exercises = a.exercises
    .map((e) => ({
      name: e.name,
      ...(e.timed ? { timed: true } : {}),
      ...(e.comment?.trim() ? { comment: e.comment.trim() } : {}),
      sets: e.sets.filter((s) => s.done && s.reps !== "").map(({ kg, reps, rpe }) => ({ kg, reps, rpe })),
    }))
    .filter((e) => e.sets.length);
  const session = {
    id: a.id,
    name: a.name,
    startedAt: a.startedAt,
    durationMin: Math.round((Date.now() - new Date(a.startedAt)) / 60000),
    plan: a.plan,
    exercises,
    feedback: {
      energy: form.energy.value,
      sessionRpe: form.sessionRpe.value,
      pain: form.pain.value.trim(),
      notes: form.notes.value.trim(),
    },
  };
  state.history.push(session);
  if (a.plan) state.plan = null;
  state.active = null;
  save();
  work = null;
  stopRest();
  releaseWakeLock();
  if (autoCoach()) {
    scheduleSync(0);
    return go("session", session.id);
  }
  go("report", session.id);
}

// ---------- rest timer ----------

// ---------- sound ----------
// Beeps are scheduled on the audio clock, so they stay on time even when timers are throttled.
// Output follows the phone's audio route (Bluetooth / wired headphones when connected).

let audioCtx = null;
let scheduledBeeps = [];

const soundOn = () => state.profile.sound !== "off";

function audio() {
  audioCtx ||= new AudioContext();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function beepAt(delayS, freqHz, durS) {
  const c = audio();
  const t = c.currentTime + Math.max(0, delayS);
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.frequency.value = freqHz;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.5, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + durS);
  osc.connect(gain).connect(c.destination);
  osc.start(t);
  osc.stop(t + durS + 0.05);
  scheduledBeeps.push(osc);
}

function cancelBeeps() {
  for (const o of scheduledBeeps) {
    try {
      o.stop();
    } catch {
      /* already stopped */
    }
  }
  scheduledBeeps = [];
}

// Short ticks at 3, 2, 1 s before the end, then a long high tone at the end.
function scheduleCountdown(endInS) {
  if (!soundOn()) return;
  for (const k of [3, 2, 1]) if (endInS - k > 0) beepAt(endInS - k, 660, 0.12);
  beepAt(endInS, 990, 0.6);
}

// ---------- rest timer & exercise stopwatch ----------
// One bar at a time: the stopwatch hides the rest timer while it runs.

const WORK_READY_S = 5; // countdown before a timed set, to get into position

function startRest(seconds) {
  rest = { endAt: Date.now() + seconds * 1000, totalS: seconds, buzzed: false };
  cancelBeeps();
  scheduleCountdown(seconds);
  tickBar();
}

function stopRest() {
  rest = null;
  cancelBeeps();
  tickBar();
}

function startWork(exIdx) {
  const e = state.active.exercises[exIdx];
  let setIdx = e.sets.findIndex((s) => !s.done);
  if (setIdx < 0) {
    const last = e.sets.at(-1);
    e.sets.push({ kg: last?.kg ?? "", reps: last?.reps ?? "", rpe: "", done: false });
    setIdx = e.sets.length - 1;
  }
  // A non-timed exercise has reps, not seconds: no target, and it becomes timed only once a set is saved.
  const target = e.timed ? num(e.sets[setIdx].reps) || 0 : 0;
  rest = null;
  work = { ex: exIdx, set: setIdx, goAt: Date.now() + WORK_READY_S * 1000, target, buzzed: false };
  cancelBeeps();
  scheduleCountdown(WORK_READY_S);
  if (target) scheduleCountdown(WORK_READY_S + target);
  tickBar();
}

function stopWork(save_ = true) {
  const w = work;
  work = null;
  cancelBeeps();
  if (!w) return tickBar();
  const elapsed = Math.round((Date.now() - w.goAt) / 1000);
  const e = state.active?.exercises[w.ex];
  if (save_ && e && elapsed > 0) {
    e.timed = true;
    Object.assign(e.sets[w.set], { reps: elapsed, done: true });
    save();
    render();
    return startRest(Number(e.restS) || REST_DEFAULT_S);
  }
  tickBar();
}

const fmtClock = (s) => `${s < 0 ? "+" : ""}${Math.floor(Math.abs(s) / 60)}:${String(Math.abs(s) % 60).padStart(2, "0")}`;

// Lets the fixed action button of the workout view stack above the rest bar.
function tickBar() {
  tickBarInner();
  document.body.classList.toggle("has-rest", !$("#rest").hidden);
}

function tickBarInner() {
  const el = $("#rest");
  if (work) {
    const sinceGo = Math.floor((Date.now() - work.goAt) / 1000);
    const name = state.active?.exercises[work.ex]?.name ?? "";
    const reached = work.target && sinceGo >= work.target;
    if (reached && !work.buzzed) {
      work.buzzed = true;
      navigator.vibrate?.([300, 150, 300]);
    }
    el.hidden = false;
    el.className = sinceGo < 0 ? "ready" : reached ? "reached" : "work";
    el.innerHTML = `
      <span class="time">${sinceGo < 0 ? `Prêt ${-sinceGo}` : fmtClock(sinceGo)}
        <small>${esc(name)} · série ${work.set + 1}${work.target ? ` · cible ${work.target} s` : ""}</small></span>
      <button class="small" data-action="work-cancel">✕</button>
      <button class="small" data-action="work-stop">Stop</button>`;
    return;
  }
  if (!rest) {
    el.hidden = true;
    return;
  }
  const left = Math.round((rest.endAt - Date.now()) / 1000);
  if (left <= 0 && !rest.buzzed) {
    rest.buzzed = true;
    navigator.vibrate?.([300, 150, 300]);
  }
  el.hidden = false;
  el.className = left < 0 ? "over" : "";
  el.innerHTML = `
    <span class="time">${fmtClock(left)}<small>Repos</small></span>
    <button class="small" data-action="rest-add" data-s="-15">−15</button>
    <button class="small" data-action="rest-add" data-s="15">+15</button>
    <button class="small" data-action="rest-stop">OK</button>`;
}

setInterval(tickBar, 250);

const fmtElapsed = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${m}:${String(s % 60).padStart(2, "0")}`;
};
setInterval(() => {
  const el = $("#wk-elapsed");
  if (el && state.active) el.textContent = fmtElapsed(Date.now() - new Date(state.active.startedAt));
}, 1000);

async function holdWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    wakeLock?.addEventListener("release", () => (wakeLock = null));
  } catch {
    /* not supported or denied: screen may sleep, nothing else breaks */
  }
}

function releaseWakeLock() {
  wakeLock?.release();
  wakeLock = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.active) holdWakeLock();
});

// ---------- GitHub sync ----------
// Stores core state as one JSON file in a private repo, through the Contents API.
// Merge rule: sessions are a union by id minus tombstones; profile and plan come from the newer side.

function loadSync() {
  try {
    return { path: "nogro-data.json", ...JSON.parse(localStorage.getItem(SYNC_KEY) || "{}") };
  } catch {
    return { path: "nogro-data.json" };
  }
}

function saveSync() {
  localStorage.setItem(SYNC_KEY, JSON.stringify(sync));
}

const syncEnabled = () => Boolean(sync.owner && sync.repo && sync.token);

// Per-device option: sessions go to the data repo through the normal sync and the 21:00 coach reads them there,
// so the copy/paste buttons are hidden. Needs sync to be configured, otherwise nothing would reach the coach.
const AUTO_KEY = "nogro.auto";
const autoCoach = () => syncEnabled() && localStorage.getItem(AUTO_KEY) === "1";

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function gh(method, body, accept = "application/vnd.github+json", filePath = sync.path) {
  const path = filePath.split("/").map(encodeURIComponent).join("/");
  return fetch(`https://api.github.com/repos/${encodeURIComponent(sync.owner)}/${encodeURIComponent(sync.repo)}/contents/${path}`, {
    method,
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${sync.token}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function ghError(res) {
  const msg = (await res.json().catch(() => ({}))).message || "";
  if (res.status === 401) return "Token invalide ou expiré (401).";
  if (res.status === 403) return `Accès refusé (403) : vérifie les droits Contents du token. ${msg}`;
  if (res.status === 404) return "Repo introuvable (404) : vérifie owner/repo et l'accès du token.";
  return `GitHub ${res.status} : ${msg}`;
}

async function fetchRemote() {
  const res = await gh("GET");
  if (res.status === 404) {
    // Missing file is normal on first sync; missing repo is reported by the PUT.
    return { sha: null, data: null };
  }
  if (!res.ok) throw new Error(await ghError(res));
  const meta = await res.json();
  let text;
  if (meta.encoding === "base64" && meta.content) {
    text = b64decode(meta.content);
  } else {
    // Files over 1 MB come back without content: read the raw media type instead.
    const raw = await gh("GET", null, "application/vnd.github.raw+json");
    if (!raw.ok) throw new Error(await ghError(raw));
    text = await raw.text();
  }
  const parsed = JSON.parse(text);
  return { sha: meta.sha, data: { ...normalize(parsed), noSectionDates: !parsed.sectionAt } };
}

function mergeRemote(remote) {
  const deleted = [...new Set([...state.deleted, ...remote.deleted])];
  const union = (remoteList, localList, dateKey) => {
    const byId = new Map();
    for (const x of [...remoteList, ...localList]) if (!deleted.includes(x.id)) byId.set(x.id, x);
    return [...byId.values()].sort((a, b) => a[dateKey].localeCompare(b[dateKey]));
  };
  state.history = union(remote.history, state.history, "startedAt");
  state.measurements = union(remote.measurements, state.measurements, "date");
  state.deleted = deleted;
  // Meal log: union by id; an entry the coach has analysed (est) wins over a pending one.
  const log = new Map();
  for (const x of [...state.mealLog, ...remote.mealLog]) {
    if (deleted.includes(x.id)) continue;
    const cur = log.get(x.id);
    if (!cur || x.est || !cur.est) log.set(x.id, cur && !x.est ? { ...x, uploaded: cur.uploaded || x.uploaded } : x);
  }
  state.mealLog = [...log.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  state.dayNotes = { ...state.dayNotes, ...remote.dayNotes };
  const remoteNewer = remote.updatedAt > state.updatedAt;
  // Per section: the side with the newer date wins. A remote file with no section dates (written before
  // this existed) counts as one date for everything. Equal dates keep the local copy.
  const rAt = remote.sectionAt || {};
  for (const k of SECTIONS) {
    const at = Number(remote.noSectionDates ? remote.updatedAt : rAt[k]) || 0;
    if (at > (state.sectionAt[k] || 0)) {
      state[k] = remote[k];
      state.sectionAt[k] = at;
      sectionHash[k] = JSON.stringify(state[k]);
    }
  }
  state.exerciseLinks = remoteNewer
    ? { ...state.exerciseLinks, ...remote.exerciseLinks }
    : { ...remote.exerciseLinks, ...state.exerciseLinks };
  save();
  // Do not re-render under the user's fingers during a workout.
  if (view !== "workout" && view !== "finish") render();
}

let syncTimer = null;
let syncing = false;
let syncAgain = false;

function scheduleSync(delay = SYNC_DEBOUNCE_MS) {
  if (!syncEnabled()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, delay);
}

async function runSync(retry = true) {
  if (!syncEnabled()) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  sync.status = "Synchro…";
  renderSyncStatus();
  try {
    const photoErr = await uploadPhotos();
    const { sha, data } = await fetchRemote();
    if (data) mergeRemote(data);
    if (!data || JSON.stringify(core(data)) !== JSON.stringify(core(state))) {
      const res = await gh("PUT", {
        message: `chore(data): sync ${new Date().toISOString()}`,
        content: b64encode(JSON.stringify({ version: 1, updatedAt: state.updatedAt, sectionAt: state.sectionAt, ...core(state) }, null, 1)),
        ...(sha ? { sha } : {}),
      });
      if ((res.status === 409 || res.status === 422) && retry) {
        // Remote changed between GET and PUT: merge again once.
        syncing = false;
        return await runSync(false);
      }
      if (!res.ok) throw new Error(await ghError(res));
    }
    sync.lastOk = Date.now();
    sync.status = photoErr;
  } catch (err) {
    sync.status = navigator.onLine ? `Erreur : ${err.message}` : "Hors ligne : synchro en attente.";
  } finally {
    syncing = false;
    saveSync();
    renderSyncStatus();
    if (syncAgain) {
      syncAgain = false;
      scheduleSync(500);
    }
  }
}

// Meal photos go to the repo as separate files; the evening coach run reads them from there.
async function uploadPhotos() {
  let changed = false;
  let failure = "";
  for (const e of state.mealLog) {
    const full = photoStore[e.id]?.full;
    if (e.uploaded || !full) continue;
    try {
      const res = await gh("PUT", { message: `chore(data): photo ${e.id}`, content: full.split(",")[1] }, undefined, e.photo);
      // 422 = the file already exists (an earlier upload went through).
      if (res.ok || res.status === 422) {
        e.uploaded = true;
        delete photoStore[e.id].full;
        changed = true;
      } else {
        throw new Error(await ghError(res));
      }
    } catch (err) {
      if (!navigator.onLine) break;
      failure = `Photo non envoyée : ${err.message}`;
    }
  }
  if (changed) {
    savePhotoStore();
    save();
  }
  return failure;
}

function syncStatusText() {
  if (!syncEnabled()) return "Synchro GitHub non configurée (données uniquement sur ce téléphone).";
  if (sync.status) return sync.status;
  if (sync.lastOk) return `Synchro OK · ${new Date(sync.lastOk).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}`;
  return "Synchro en attente.";
}

function renderSyncStatus() {
  const el = $("#sync-status");
  if (el) el.textContent = syncStatusText();
}

window.addEventListener("online", () => scheduleSync(0));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() - (sync.lastOk || 0) > SYNC_STALE_MS) scheduleSync(0);
});

// ---------- coach report / plan import ----------

const COACHES = {
  claude: { label: "Claude", url: "https://claude.ai/new" },
  gemini: { label: "Gemini", url: "https://gemini.google.com/app" },
  chatgpt: { label: "ChatGPT", url: "https://chatgpt.com/" },
};

const coach = () => COACHES[state.profile.coach] || COACHES.claude;

// Coaching method sent with every report, so any LLM in a fresh chat programs the same way.
const COACH_GUIDE = `
## Méthode
- Tu n'as pas d'autre mémoire que ce message. "Mémoire long terme" est ta mémoire : renvoie-la EN ENTIER dans
  "memory", mise à jour (cycle et semaine en cours, blessures, ce qui marche ou pas, préférences, décisions).
  Garde les points encore valides, retire les obsolètes, 15 points maximum.
- Seules les notes de la "Séance du jour" sont des demandes actuelles. Les notes des séances passées sont du contexte :
  une demande ponctuelle qu'elles contiennent ("demain", "ce week-end", "2 séances d'affilée") est expirée, ne la planifie pas.
  Date du jour : voir l'en-tête. Planifie la prochaine séance à partir de cette date.
  Ne recopie pas les mesures (poids, masse grasse) ni le détail des séances dans "memory" : le compte rendu les envoie déjà.
- "Volume" = séries effectives par muscle, calculées par l'app (échauffements exclus, muscle secondaire = 0,5).
  Sers-t'en pour viser 10 à 16 séries par muscle sur 7 jours et combler les muscles en retard. Mollets : pas de cible.
- Raisonne en cycles de 4 à 6 semaines : progression, puis une semaine de décharge (volume −40 %, RPE ≤ 7).
  Indique le cycle et la semaine dans "memory" et dans le "name" de la séance (ex. "C1 S3 · Full body A").
- Progression double : garde la charge tant que toutes les séries n'atteignent pas le haut de la fourchette de reps
  au RPE cible, puis monte (+2,5 kg aux barres et machines, +1 à 2 kg par haltère).
  Si le RPE réel dépasse la cible de 1,5 ou plus, ou si des reps manquent : garde ou baisse la charge.
- RPE cible : 7 à 8 sur les polyarticulaires, 8 à 9 sur l'isolation. Pas d'échec sur les polyarticulaires lourds.
- Volume par muscle et par semaine : 10 à 16 séries effectives. Répartis-le selon la fréquence du profil
  et les séances déjà faites cette semaine (voir dates de l'historique).
- Ordre : polyarticulaires lourds d'abord, isolation ensuite, gainage et cardio en fin de séance. Séance de 60 à 75 min.
- Douleur signalée : ne charge pas la zone, remplace l'exercice par une variante indolore, note-le dans "memory".
  Douleur articulaire aiguë ou qui persiste : recommande de consulter.
- Perte de gras : protège la force (garde les charges lourdes), ajoute 10 à 20 min de cardio en zone 2 en fin de séance.
  Commente la tendance du poids sur 2 à 3 semaines, pas sur une pesée isolée.
- Noms d'exercices : réutilise EXACTEMENT les noms de l'historique pour le même exercice. N'invente pas de nouveau
  nom pour un exercice déjà fait. Variante nouvelle = nom nouveau et explicite.
- Conventions : kg = charge par haltère pour les haltères, charge totale sinon. "kg" absent = poids de corps.
  Exercices chronométrés (gainage, cardio, isométrie) : "timed": true et "reps" = durée en SECONDES (12 min = 720).
  "rest_s" en secondes.
`;

const PLAN_FORMAT = `{
  "name": "Push A",
  "date": "YYYY-MM-DD",
  "notes": "Objectif de la séance en une phrase",
  "memory": ["Liste COMPLÈTE et à jour des points long terme, 15 max"],
  "exercises": [
    {
      "name": "Développé couché",
      "rest_s": 150,
      "notes": "Consigne technique ou de progression",
      "sets": [ { "kg": 60, "reps": 8, "rpe": 8 } ]
    },
    { "name": "Gainage planche", "timed": true, "rest_s": 45, "sets": [ { "reps": 45 } ] }
  ]
}`;

function sessionBlock(h) {
  const lines = [`### ${isoDay(h.startedAt)} — ${h.name} (${h.durationMin} min)`];
  for (const e of h.exercises) lines.push(`- ${e.name} : ${fmtSets(e)}${e.comment ? ` (ressenti : ${e.comment})` : ""}`);
  const f = h.feedback || {};
  const fb = [
    f.energy && `énergie ${f.energy}/5`,
    f.sessionRpe && `RPE séance ${f.sessionRpe}/10`,
    f.pain && `douleur : ${f.pain}`,
    f.notes && `notes : ${f.notes}`,
  ].filter(Boolean);
  if (fb.length) lines.push(`- Ressenti : ${fb.join(" ; ")}`);
  if (h.hr) lines.push(`- ${fmtHr(h.hr)}`);
  return lines.join("\n");
}

// Epley estimate; only for sets heavy enough to be meaningful.
function e1rm(s) {
  if (typeof s.kg !== "number" || typeof s.reps !== "number" || s.reps < 1 || s.reps > 12) return 0;
  return s.kg * (1 + s.reps / 30);
}

// Best e1RM per exercise in session `idx`, compared with all earlier sessions.
// No record the first time an exercise appears, nor for bodyweight or timed sets.
function sessionRecords(idx) {
  const h = state.history[idx];
  if (!h) return [];
  const out = [];
  for (const e of h.exercises) {
    if (e.timed) continue;
    const best = e.sets.reduce((a, s) => (e1rm(s) > e1rm(a) ? s : a), e.sets[0]);
    if (!e1rm(best)) continue;
    let before = 0;
    for (const p of state.history.slice(0, idx))
      for (const pe of p.exercises) if (sameName(pe.name, e.name) && !pe.timed) before = Math.max(before, ...pe.sets.map(e1rm));
    if (before && e1rm(best) > before) out.push({ name: e.name, set: best, e1rm: e1rm(best), before });
  }
  return out;
}

// Best estimated 1RM for an exercise over the finished sessions (0 if none).
function bestE1rm(name) {
  let best = 0;
  for (const h of state.history)
    for (const e of h.exercises) if (!e.timed && sameName(e.name, name)) best = Math.max(best, ...e.sets.map(e1rm));
  return best;
}

const fmtRecord = (r) => `${r.name} ${fmtSet(r.set)} (1RM estimé ${Math.round(r.e1rm)} kg, ancien ${Math.round(r.before)} kg)`;

// One line per exercise over the whole history: best estimated 1RM per month, last months only.
function longTermProgress(upTo) {
  const byEx = new Map();
  for (const h of state.history.slice(0, upTo + 1)) {
    const month = h.startedAt.slice(0, 7);
    for (const e of h.exercises) {
      const key = e.name.toLowerCase();
      const entry = byEx.get(key) || { name: e.name, sessions: 0, months: new Map() };
      entry.sessions++;
      const best = Math.max(0, ...e.sets.map(e1rm));
      if (best) entry.months.set(month, Math.max(entry.months.get(month) || 0, best));
      byEx.set(key, entry);
    }
  }
  return [...byEx.values()]
    .filter((x) => x.sessions >= 2)
    .sort((a, b) => b.sessions - a.sessions)
    .map((x) => {
      const months = [...x.months].slice(-LONG_TERM_MONTHS).map(([m, v]) => `${m} ${Math.round(v)}`);
      return `- ${x.name} (${x.sessions} séances)${months.length ? ` : ${months.join(" → ")}` : ""}`;
    });
}

function buildReport(session) {
  const p = state.profile;
  const idx = state.history.findIndex((h) => h.id === session.id);
  const past = state.history.slice(Math.max(0, idx - REPORT_HISTORY_SESSIONS), idx);

  const profile = [
    p.goals && `- Objectifs : ${p.goals}`,
    p.level && `- Niveau / expérience : ${p.level}`,
    p.schedule && `- Fréquence : ${p.schedule}`,
    p.equipment && `- Matériel : ${p.equipment}`,
    p.constraints && `- Contraintes / blessures : ${p.constraints}`,
    p.heightCm && `- Taille : ${p.heightCm} cm`,
  ].filter(Boolean);

  // First measurement as baseline, then the most recent ones.
  const ms = state.measurements;
  const shownMs = ms.length > MEASURES_IN_REPORT ? [ms[0], ...ms.slice(-(MEASURES_IN_REPORT - 1))] : ms;

  let planVsDone = "";
  if (session.plan) {
    const rows = session.plan.exercises.map((pe) => {
      const done = session.exercises.find((e) => sameName(e.name, pe.name));
      return `- ${pe.name} : prévu ${fmtSets(pe)} → fait ${done ? fmtSets(done) : "rien"}`;
    });
    const extra = session.exercises.filter((e) => !session.plan.exercises.some((pe) => sameName(pe.name, e.name)));
    for (const e of extra) rows.push(`- ${e.name} (hors plan) : ${fmtSets(e)}`);
    planVsDone = `\n## Prévu vs réalisé\n${rows.join("\n")}\n`;
  }

  const progress = longTermProgress(idx);
  const vol = weeklyVolume(localDay(session.startedAt));
  const records = sessionRecords(idx);

  const body = `Tu es mon coach de musculation. Analyse ma séance du jour et mon historique, puis planifie ma prochaine séance.
Date du jour : ${localDay(new Date())}.
${COACH_GUIDE}
## Format de réponse
1. Une analyse courte (5 lignes maximum) : ce qui a progressé, ce qui coince, la décision pour la suite.
2. La prochaine séance dans UN SEUL bloc \`\`\`json, à ce format :
${PLAN_FORMAT}
Contraintes JSON : JSON strict (pas de commentaires, pas de virgule finale), nombres sans unité,
une entrée par série dans "sets", "rpe" = RPE cible. Pas d'autre bloc de code dans la réponse.

## Profil
${profile.length ? profile.join("\n") : "- (non renseigné)"}

## Mesures corporelles
${shownMs.length ? shownMs.map(fmtMeasure).join("\n") : "- (aucune)"}

## Mémoire long terme
${state.coachMemory.length ? state.coachMemory.map((m) => `- ${m}`).join("\n") : "- (vide : à créer)"}

## Progression long terme (meilleur 1RM estimé par mois, kg)
${progress.length ? progress.join("\n") : "- (pas assez de données)"}

## Historique récent (du plus ancien au plus récent, séance du jour exclue)
${past.length ? past.map(sessionBlock).join("\n\n") : "(aucune séance précédente)"}
${planVsDone}
## Volume des 7 derniers jours (${fmtDayShort(vol.startDay)} – ${fmtDayShort(vol.endDay)}, ${vol.sessions} séances, séance du jour incluse)
Séries effectives par muscle (cible 10-16 par muscle) : ${fmtVolume(vol)}

## Séance du jour (la plus récente)
${sessionBlock(session)}
${records.length ? `- Records : ${records.map(fmtRecord).join(" ; ")}\n` : ""}`;
  // Last line lets the user check at a glance that the paste is complete.
  return `${body.trimEnd()}\n\n${reportEndMarker(idx + 1, body.length)}\n`;
}

// Mean weight over the `days` days ending on `endDay`, or null without a weigh-in.
function meanWeight(endDay, days = 7) {
  const startDay = addDays(endDay, -(days - 1));
  const ws = state.measurements.filter((m) => m.date >= startDay && m.date <= endDay && typeof m.weightKg === "number");
  return ws.length ? { kg: ws.reduce((a, m) => a + m.weightKg, 0) / ws.length, n: ws.length } : null;
}

// Weekly review: same response format as a session report, so the plan importer handles it.
function buildWeeklyReview(endDay = localDay(new Date())) {
  const prevEnd = addDays(endDay, -7);
  const vol = weeklyVolume(endDay);
  const volPrev = weeklyVolume(prevEnd);
  const w = meanWeight(endDay);
  const wPrev = meanWeight(prevEnd);
  const startDay = addDays(endDay, -6);
  const idxs = state.history.map((h, i) => i).filter((i) => {
    const d = localDay(state.history[i].startedAt);
    return d >= startDay && d <= endDay;
  });
  const week = idxs.map((i) => state.history[i]);
  const energies = week.map((h) => num(h.feedback?.energy)).filter((x) => x !== "");
  const records = idxs.flatMap(sessionRecords);
  const fmtW = (x) => (x ? `${x.kg.toFixed(1).replace(".", ",")} kg (${x.n} pesées)` : "pas de pesée");
  const delta = w && wPrev ? `${w.kg - wPrev.kg > 0 ? "+" : ""}${(w.kg - wPrev.kg).toFixed(1).replace(".", ",")} kg/semaine` : "non calculable";
  const p = state.profile;
  const plan = state.plan;

  const body = `Tu es mon coach de musculation. Fais le BILAN DE MA SEMAINE, ajuste le cycle, le volume et la nutrition,
puis planifie ma prochaine séance en tenant compte de ce bilan.
Date du jour : ${localDay(new Date())}.
${COACH_GUIDE}
## Format de réponse
1. Bilan (10 lignes maximum) : progression, volume par muscle vs cible, tendance du poids vs objectif, énergie.
2. Ajustements pour la semaine à venir : volume, répartition par muscle, et 2-3 conseils nutrition concrets.
3. La prochaine séance dans UN SEUL bloc \`\`\`json, au même format que d'habitude (avec "memory" mis à jour) :
${PLAN_FORMAT}
Contraintes JSON : JSON strict, nombres sans unité, une entrée par série dans "sets". Pas d'autre bloc de code.

## Profil
- Objectifs : ${p.goals || "(non renseigné)"}
${p.schedule ? `- Fréquence : ${p.schedule}\n` : ""}${p.constraints ? `- Contraintes : ${p.constraints}\n` : ""}
## Mémoire long terme
${state.coachMemory.length ? state.coachMemory.map((m) => `- ${m}`).join("\n") : "- (vide)"}

## Poids (moyennes sur 7 jours)
- ${fmtDayShort(startDay)} – ${fmtDayShort(endDay)} : ${fmtW(w)}
- 7 jours précédents : ${fmtW(wPrev)}
- Tendance : ${delta} (cible : −0,4 à −0,7 kg/semaine)
${state.measurements.length ? `- Dernière mesure complète : ${fmtMeasure(state.measurements.at(-1)).slice(2)}` : ""}

## Volume (séries effectives par muscle, échauffements exclus, muscle secondaire = 0,5 ; cible 10-16 par muscle)
- ${fmtDayShort(vol.startDay)} – ${fmtDayShort(vol.endDay)} (${vol.sessions} séances) : ${fmtVolume(vol)}
- 7 jours précédents (${volPrev.sessions} séances) : ${fmtVolume(volPrev)}

## Séances de la semaine
${week.length ? week.map(sessionBlock).join("\n\n") : "(aucune séance cette semaine)"}
- Énergie moyenne : ${energies.length ? `${(energies.reduce((a, x) => a + x, 0) / energies.length).toFixed(1)}/5` : "non renseignée"}
${records.length ? `- Records de la semaine : ${records.map(fmtRecord).join(" ; ")}` : "- Pas de record cette semaine"}

## Séance actuellement prévue (à ajuster ou remplacer)
${plan ? `### ${plan.name}\n${plan.exercises.map((e) => `- ${e.name} : ${fmtSets(e)}`).join("\n")}` : "(aucune)"}
`;
  return `${body.trimEnd()}\n\n${reportEndMarker(week.length, body.length)}\n`;
}

function reportEndMarker(sessions, chars) {
  return `— FIN DU COMPTE RENDU · ${sessions} séances · ${chars.toLocaleString("fr-FR")} caractères —`;
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`JSON invalide : ${err.message}`);
  }
}

// A full backup (has a history array) pasted instead of a plan.
const isBackup = (obj) => Array.isArray(obj.history);

function parsePlan(input) {
  let obj = typeof input === "string" ? extractJson(input) : input;
  // Accept a plan wrapped as { "plan": { ... } }, a frequent LLM variant.
  const memorySrc = obj.memory ?? obj.coachMemory;
  if (!Array.isArray(obj.exercises) && obj.plan?.exercises) obj = { ...obj.plan, memory: memorySrc };
  if (!Array.isArray(obj.exercises) || !obj.exercises.length) throw new Error("Le champ 'exercises' est absent ou vide.");
  for (const e of obj.exercises) {
    if (!e.name) throw new Error("Un exercice n'a pas de 'name'.");
    if (!Array.isArray(e.sets)) throw new Error(`L'exercice '${e.name}' n'a pas de 'sets'.`);
    e.sets = e.sets.map((s) => ({ kg: num(s.kg), reps: num(s.reps), rpe: num(s.rpe) }));
    e.rest_s = num(e.rest_s) || REST_DEFAULT_S;
    e.timed = Boolean(e.timed);
  }
  obj.name = obj.name || "Séance du coach";
  const memory = Array.isArray(obj.memory) ? obj.memory.map(String).map((m) => m.trim()).filter(Boolean) : null;
  delete obj.memory;
  return { plan: obj, memory };
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function download(filename, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------- views ----------

function tile(label, value, unit, delta = "") {
  return `<div class="tile"><div class="label">${label}</div>
    <div class="value">${value === "" ? "—" : esc(value)}<span class="unit">${unit}</span></div>
    ${delta ? `<div class="delta">${delta}</div>` : ""}</div>`;
}

// Signed difference vs. the first measurement, e.g. "−1.2 depuis le 01/11".
function deltaSince(key, unit) {
  const ms = state.measurements.filter((m) => typeof m[key] === "number");
  if (ms.length < 2) return "";
  const d = Math.round((ms.at(-1)[key] - ms[0][key]) * 10) / 10;
  const sign = d > 0 ? "+" : d < 0 ? "−" : "±";
  return `${sign}${Math.abs(d)}${unit} depuis le ${new Date(ms[0].date).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })}`;
}

// Latest coach comment on the day's meals (today, or one of the last 3 days). Long comments are folded to 2 lines.
let coachOpen = false;
function coachCard() {
  const today = localDay(new Date());
  const day = [0, 1, 2, 3].map((n) => addDays(today, -n)).find((d) => state.dayNotes[d]);
  if (!day) return "";
  const note = state.dayNotes[day];
  const done = state.mealLog.filter((e) => e.date === day && e.est);
  const totals = day !== today && done.length ? `${sumLog(done, "kcal")} kcal · ${sumLog(done, "protein")} g prot. estimés` : "";
  const label = day === today ? "aujourd'hui" : day === addDays(today, -1) ? "hier" : fmtDate(day);
  const long = note.length > 110;
  return `<div class="card">
    <div class="eyebrow">Le coach · ${label}</div>
    <p class="coach-note ${coachOpen || !long ? "open" : ""}">${esc(note)}</p>
    ${totals ? `<p class="muted" style="margin:0">${totals}</p>` : ""}
    ${long ? `<button class="link accent" data-action="coach-toggle">${coachOpen ? "Réduire" : "Lire la suite"}</button>` : ""}
  </div>`;
}

// Today's meals, newest last, with their estimate once the coach has analysed them.
function todayCard() {
  const today = localDay(new Date());
  const list = state.mealLog.filter((e) => e.date === today);
  if (!list.length) return "";
  const done = list.filter((e) => e.est);
  const totals = done.length ? `${sumLog(done, "kcal")} kcal · ${sumLog(done, "protein")} g prot.` : "";
  const row = (e) => {
    const thumb = photoStore[e.id]?.thumb;
    const est = e.est;
    return `<button class="meal-mini" data-action="go" data-view="food">
      <span class="thumb">${thumb ? `<img src="${thumb}" alt="">` : e.photo ? "🍽" : "✍"}</span>
      <span class="grow"><b>${esc(est?.name || e.note || "Repas")}</b><small>${est ? `Analysé${est.protein !== undefined ? ` · ${est.protein} g de protéines` : ""}` : e.uploaded ? "Envoyé · analyse ce soir vers 21 h" : syncEnabled() ? "Envoi en cours…" : "Synchro requise pour l'envoi"}</small></span>
      <span class="muted">${est?.kcal !== undefined ? `≈ ${est.kcal} kcal` : "en attente"}</span>
    </button>`;
  };
  return `<div class="card">
    <div class="spread"><div class="eyebrow">Aujourd'hui</div><span class="muted">${totals}</span></div>
    ${list.slice(-3).map(row).join("")}
  </div>`;
}

// Last 7 days of estimated intake. Only days with analysed meals count, so a day without photos is never read as "ate nothing".
function nutritionWeek() {
  const today = localDay(new Date());
  const days = [6, 5, 4, 3, 2, 1, 0]
    .map((n) => addDays(today, -n))
    .map((d) => {
      const done = state.mealLog.filter((e) => e.date === d && e.est);
      return { d, n: done.length, kcal: sumLog(done, "kcal"), protein: sumLog(done, "protein") };
    })
    .filter((x) => x.n);
  if (!days.length) return "";
  const past = days.filter((x) => x.d !== today);
  const avg = (k) => Math.round(past.reduce((t, x) => t + x[k], 0) / past.length);
  const max = Math.max(...days.map((x) => x.kcal), 1);
  return `<div class="card">
    <h2>Nutrition (7 jours)</h2>
    ${past.length ? `<p><strong>${avg("kcal")} kcal</strong> et <strong>${avg("protein")} g de protéines</strong> par jour en moyenne <span class="muted">(${past.length} jour${past.length > 1 ? "s" : ""} enregistré${past.length > 1 ? "s" : ""})</span></p>` : ""}
    ${days
      .map(
        (x) => `<div class="spread"><span class="muted">${x.d === today ? "Aujourd'hui" : fmtDate(x.d)}</span><span>${x.kcal} kcal · ${x.protein} g prot.</span></div>
        <div class="bar"><span style="width:${Math.round((x.kcal / max) * 100)}%"></span></div>`
      )
      .join("")}
    <p class="muted">Estimations du coach d'après tes photos. Les jours sans repas enregistré ne comptent pas.</p>
  </div>`;
}

function viewHome() {
  const plan = state.plan;
  const m = state.measurements.at(-1);
  const monthKey = new Date().toISOString().slice(0, 7);
  const monthCount = state.history.filter((h) => h.startedAt.startsWith(monthKey)).length;
  const hour = new Date().getHours();
  const hello = hour < 6 ? "Bonne nuit" : hour < 18 ? "Salut" : "Bonsoir";
  const today = localDay(new Date());
  const meals = state.mealLog.filter((e) => e.date === today);
  const pending = meals.filter((e) => !e.est).length;
  const short = (key, unit) => deltaSince(key, unit).split(" depuis")[0];
  const mini = (label, value, unit, delta) =>
    `<div class="mini"><div class="label">${label}</div><div class="value">${value === "" ? "—" : esc(value)}<span class="unit">${unit}</span></div><div class="delta">${delta || "&nbsp;"}</div></div>`;

  // Left tile: the workout. Right tile: the meal photo.
  let work;
  if (state.active) {
    work = `<div class="card act-tile live">
      <div class="eyebrow">Séance en cours</div>
      <h2>${esc(state.active.name)}</h2>
      <div class="muted">${state.active.exercises.filter(exDone).length} / ${state.active.exercises.length} exercices</div>
      <button class="primary block" data-action="go" data-view="workout">Reprendre</button>
    </div>`;
  } else if (plan && state.history.some((h) => h.name === plan.name && localDay(h.startedAt) === today)) {
    work = `<div class="card act-tile">
      <div class="eyebrow">Séance faite ✓</div>
      <h2>${esc(plan.name)}</h2>
      <div class="muted">${autoCoach() ? "Le coach prépare la suite ce soir vers 21 h." : "Envoie ton compte rendu au coach pour la suite."}</div>
      <button class="ghost block" data-action="start-plan">Refaire quand même</button>
    </div>`;
  } else if (plan) {
    work = `<div class="card hero act-tile">
      <div class="eyebrow">Séance</div>
      <h2>${esc(plan.name)}</h2>
      <div class="muted">${plan.exercises.length} exercices</div>
      <button class="primary block" data-action="start-plan">Démarrer</button>
    </div>`;
  } else {
    work = `<div class="card hero act-tile">
      <div class="eyebrow">Séance</div>
      <h2>Aucune séance planifiée</h2>
      <div class="muted">${autoCoach() ? "Le coach prépare la suivante ce soir." : "Importe un plan ou lance une séance libre."}</div>
      <button class="primary block" data-action="start-free">Séance libre</button>
    </div>`;
  }
  const food = `<div class="card act-tile">
    <div class="eyebrow">Repas</div>
    <h2>${meals.length ? `${meals.length} repas aujourd'hui` : "Aucun repas enregistré"}</h2>
    <div class="muted">${pending ? "Analyse du coach ce soir vers 21 h" : meals.length ? "Tout est analysé" : "Photographie ton prochain repas"}</div>
    <label class="btn ghost block" for="meal-cam">📷 Photo</label>
    <input id="meal-cam" type="file" accept="image/*" capture="environment" hidden data-action="meal-photo">
  </div>`;
  const links = [
    plan && !state.active ? `<button class="small ghost" data-action="start-free">Séance libre</button>` : "",
    autoCoach() ? "" : state.active ? "" : `<button class="small ghost" data-action="go" data-view="import">Importer un plan</button>`,
  ].join("");

  return `
    <div class="eyebrow">${new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}</div>
    <h1 class="lead">${hello}</h1>
    <div class="act-tiles">${work}${food}</div>
    ${links.trim() ? `<div class="row" style="margin:-2px 0 12px">${links}</div>` : ""}
    ${todayCard()}
    ${coachCard()}
    <div class="minis">
      ${mini("Poids", m?.weightKg ?? "", " kg", short("weightKg", " kg"))}
      ${mini("Masse grasse", m?.fatPct ?? "", " %", short("fatPct", " pt"))}
      ${mini("Séances", monthCount, "", "ce mois")}
    </div>
    <p id="sync-status" class="muted" style="margin-top:14px;text-align:center">${esc(syncStatusText())}</p>`;
}

// Single-series weight chart: 2px line, 8px dots, crosshair + tooltip on hover/touch.
function weightChart() {
  const pts = state.measurements.filter((m) => typeof m.weightKg === "number");
  if (pts.length < 2) return `<p class="muted">La courbe apparaît à partir de 2 pesées.</p>`;
  const W = 340, H = 170, L = 30, R = 8, T = 10, B = 22;
  const ts = pts.map((m) => new Date(m.date).getTime());
  const ws = pts.map((m) => m.weightKg);
  const t0 = Math.min(...ts), t1 = Math.max(...ts);
  const lo = Math.floor(Math.min(...ws) - 1), hi = Math.ceil(Math.max(...ws) + 1);
  const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R);
  const y = (w) => T + (1 - (w - lo) / (hi - lo)) * (H - T - B);
  const step = Math.max(1, Math.ceil((hi - lo) / 4));
  const ticks = [];
  for (let v = lo; v <= hi; v += step) ticks.push(v);
  const fmtD = (t) => new Date(t).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
  const data = pts.map((m, i) => ({ x: x(ts[i]), y: y(m.weightKg), label: `${fmtD(ts[i])} · ${m.weightKg} kg` }));
  return `
    <div class="chart" data-points='${esc(JSON.stringify(data))}' data-w="${W}">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Évolution du poids">
        ${ticks.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`).join("")}
        <text class="axis" x="${L}" y="${H - 6}">${fmtD(t0)}</text>
        <text class="axis" x="${W - R}" y="${H - 6}" text-anchor="end">${fmtD(t1)}</text>
        <polyline class="series" points="${data.map((p) => `${p.x},${p.y}`).join(" ")}"/>
        ${data.map((p) => `<circle class="dot" cx="${p.x}" cy="${p.y}" r="4"/>`).join("")}
        <line class="cross" y1="${T}" y2="${H - B}" visibility="hidden"/>
        <rect x="0" y="0" width="${W}" height="${H}" fill="transparent" data-hit/>
      </svg>
      <div class="tip" hidden></div>
    </div>`;
}

function chartHover(ev) {
  const chart = ev.target.closest(".chart");
  if (!chart) return;
  const svg = chart.querySelector("svg");
  const pts = JSON.parse(chart.dataset.points);
  const box = svg.getBoundingClientRect();
  const scale = box.width / Number(chart.dataset.w);
  const px = (ev.clientX - box.left) / scale;
  const p = pts.reduce((a, b) => (Math.abs(b.x - px) < Math.abs(a.x - px) ? b : a));
  const cross = chart.querySelector(".cross");
  cross.setAttribute("x1", p.x);
  cross.setAttribute("x2", p.x);
  cross.setAttribute("visibility", "visible");
  const tip = chart.querySelector(".tip");
  tip.hidden = false;
  tip.innerHTML = `<strong>${esc(p.label)}</strong>`;
  tip.style.left = `${Math.min(Math.max(p.x * scale, 70), box.width - 70)}px`;
  tip.style.top = `${p.y * scale}px`;
}

let bodySheet = false;
function viewBody() {
  const ms = [...state.measurements].reverse();
  const today = isoDay(new Date().toISOString());
  const last = state.measurements.at(-1);
  const stat = (label, key, unit, dUnit) => {
    const latest = [...state.measurements].reverse().find((m) => typeof m[key] === "number");
    const d = deltaSince(key, dUnit).replace(" depuis le ", " depuis ");
    return `<div class="mini"><div class="label">${label}</div><div class="value">${latest ? esc(latest[key]) : "—"}<span class="unit"> ${unit}</span></div><div class="delta">${d || "&nbsp;"}</div></div>`;
  };
  const sheet = bodySheet
    ? `<button class="sheet-bg" data-action="body-sheet" aria-label="Fermer"></button>
    <form data-form="measure" class="sheet-panel">
      <div class="grab"></div>
      <h2>Nouvelle mesure</h2>
      <div class="row">
        <div><label>Date</label><input name="date" type="date" value="${today}"></div>
        <div><label>Poids (kg)</label><input name="weightKg" inputmode="decimal" placeholder="${esc(last?.weightKg ?? "")}"></div>
      </div>
      <div class="row">
        <div><label>Masse grasse (%)</label><input name="fatPct" inputmode="decimal"></div>
        <div><label>Muscle (kg)</label><input name="muscleKg" inputmode="decimal"></div>
      </div>
      <div class="row">
        <div><label>Métabolisme (kcal)</label><input name="bmrKcal" inputmode="numeric"></div>
        <div><label>Note</label><input name="note" placeholder="à jeun, matin…"></div>
      </div>
      <button type="submit" class="primary block">Ajouter</button>
    </form>`
    : "";
  return `
    <div class="eyebrow">Suivi</div>
    <h1 class="lead">Corps</h1>
    <div class="minis two">${stat("Poids", "weightKg", "kg", " kg")}${stat("Masse grasse", "fatPct", "%", " pt")}</div>
    <div class="card">
      <div class="eyebrow">Poids</div>
      ${weightChart()}
    </div>
    ${nutritionWeek()}
    <button class="primary block" style="margin:0 0 10px" data-action="body-sheet">+ Ajouter une mesure</button>
    ${ms.length ? `<div class="eyebrow" style="margin:6px 0">Historique</div>` : ""}
    ${ms
      .map(
        (m) => `
      <div class="meas-row">
        <div class="grow"><strong>${new Date(m.date).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" })}</strong>
          <small>${esc(fmtMeasure(m).replace(/^- [\d-]+ : /, "").replace(/^[\d.,]+ kg, ?/, ""))}</small></div>
        <b>${m.weightKg !== "" ? esc(m.weightKg) + " kg" : ""}</b>
        <button class="small danger" data-action="del-measure" data-id="${m.id}" aria-label="Supprimer">✕</button>
      </div>`
      )
      .join("")}
    ${sheet}`;
}

// ---------- exercise database (free-exercise-db, public domain) ----------
// Pinned to a commit so cached files never go stale; the service worker caches them for offline use.

const EXDB_BASE = "https://cdn.jsdelivr.net/gh/yuhonas/free-exercise-db@f00c92c7dcf1216a928a52c3706c7ce8e2f71ed5/";
let exdb = null;
let exdbError = "";

function loadExdb() {
  if (exdb || exdbError) return;
  fetch(`${EXDB_BASE}dist/exercises.json`)
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((data) => (exdb = data))
    .catch((err) => (exdbError = `Base d'exercices indisponible (${err.message}). Réessaie avec du réseau.`))
    .finally(() => view === "exercise" && render());
}



// French gym vocabulary -> English words used by the database. Longest phrases first.
const FR_EN = [
  ["souleve de terre", "deadlift"], ["developpe couche", "bench press"], ["developpe incline", "incline press"],
  ["developpe militaire", "shoulder press"], ["tirage vertical", "lat pulldown"], ["tirage horizontal", "seated cable row"],
  ["elevations laterales", "lateral raise"], ["elevation laterale", "lateral raise"], ["presse a cuisses", "leg press"],
  ["releve de jambes", "leg raise"], ["squat bulgare", "split squat"], ["gainage planche", "plank"],
  ["developpe", "press"], ["couche", "bench"], ["halteres", "dumbbell"], ["haltere", "dumbbell"], ["barre", "barbell"],
  ["tirage", "pulldown"], ["rowing", "row"], ["unilateral", "one arm"], ["militaire", "shoulder"], ["assis", "seated"],
  ["debout", "standing"], ["pompes", "pushups"], ["planche", "plank"], ["gainage", "plank"], ["tractions", "pullups"],
  ["fentes", "lunge"], ["mollets", "calf raise"], ["poulie", "cable"], ["ecarte", "fly"], ["roumain", "romanian"],
  ["velo", "bicycling"], ["rameur", "rowing stationary"], ["oiseau", "reverse fly"], ["epaules", "shoulder"],
];
const STOP = new Set(["de", "du", "des", "a", "au", "la", "le", "les", "avec", "en", "et", "test", "zone", "2"]);

function tokens(s) {
  let t = deaccent(s);
  for (const [fr, en] of FR_EN) t = t.replaceAll(fr, en);
  return t.split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));
}

// Token overlap; prefix match counts so "pushup" finds "pushups".
function matchScore(q, name) {
  const n = tokens(name);
  let hits = 0;
  for (const w of q) if (n.some((x) => x === w || (w.length >= 4 && (x.startsWith(w) || w.startsWith(x))))) hits++;
  return hits ? hits * 2 - (n.length - hits) * 0.3 : 0;
}

function exdbResults(query) {
  if (!exdb) return "";
  const q = tokens(query);
  const hits = exdb
    .map((x) => ({ x, s: matchScore(q, x.name) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 12);
  if (!hits.length) return `<p class="muted">Aucun résultat. Essaie en anglais (ex. "bench press").</p>`;
  return hits
    .map(
      ({ x }) => `
      <button class="list-item exdb-hit" data-action="link-ex" data-id="${esc(x.id)}">
        <img src="${EXDB_BASE}exercises/${esc(x.images[0])}" alt="" loading="lazy" crossorigin="anonymous">
        <span><strong>${esc(x.name)}</strong><br><span class="muted">${esc(x.equipment || "—")} · ${esc(x.primaryMuscles.join(", "))}</span></span>
      </button>`
    )
    .join("");
}

const MUSCLES_FR = {
  abdominals: "abdos", chest: "pectoraux", shoulders: "épaules", triceps: "triceps", biceps: "biceps",
  lats: "grand dorsal", "middle back": "milieu du dos", "lower back": "lombaires", quadriceps: "quadriceps",
  hamstrings: "ischios", glutes: "fessiers", calves: "mollets", forearms: "avant-bras", traps: "trapèzes",
  adductors: "adducteurs", abductors: "abducteurs", neck: "cou",
};
const muscles = (list) => list.map((m) => MUSCLES_FR[m] || m).join(", ");

function viewExercise(arg) {
  const header = `
    <button class="small" data-action="ex-back">← Retour</button>
    <div class="eyebrow" style="margin-top:14px">Fiche exercice</div>
    <h1 class="lead">${esc(arg.name)}</h1>`;
  if (exdbError) return `${header}<p class="note">${esc(exdbError)}</p>`;
  if (!exdb) {
    loadExdb();
    return `${header}<p class="muted">Chargement de la base d'exercices…</p>`;
  }
  const ex = exdb.find((x) => x.id === state.exerciseLinks[arg.name.trim().toLowerCase()]);
  if (!ex || arg.search) {
    return `${header}
      <p class="muted">${ex ? "Choisis une autre fiche." : "Pas encore de fiche liée. Choisis la bonne, l'app s'en souviendra."}</p>
      <input id="exdb-q" value="${esc(arg.name)}" placeholder="Rechercher (FR ou EN)" autocomplete="off">
      <div id="exdb-results" style="margin-top:12px">${exdbResults(arg.name)}</div>`;
  }
  const img = (i) => `${EXDB_BASE}exercises/${esc(ex.images[i])}`;
  return `${header}
    <div class="exdb-anim">
      <img src="${img(0)}" alt="Position de départ" crossorigin="anonymous">
      ${ex.images[1] ? `<img class="end" src="${img(1)}" alt="Position d'arrivée" crossorigin="anonymous">` : ""}
    </div>
    <div class="card">
      <p><strong>${esc(ex.name)}</strong></p>
      <p class="muted">${esc(ex.equipment || "—")} · niveau ${esc(ex.level)} · ${esc(ex.mechanic || ex.category)}</p>
      <p>Muscles : <strong>${esc(muscles(ex.primaryMuscles))}</strong>${ex.secondaryMuscles.length ? ` · ${esc(muscles(ex.secondaryMuscles))}` : ""}</p>
    </div>
    <div class="card">
      <h2>Exécution</h2>
      <ol class="steps">${ex.instructions.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
    </div>
    <button class="block" data-action="ex-search">Ce n'est pas le bon exercice</button>`;
}

const RPE_SCALE = [
  ["10", "0", "Échec : impossible d'en faire une de plus"],
  ["9", "1", "Très dur, une seule de plus au maximum"],
  ["8", "2", "Dur, mais il en restait deux"],
  ["7", "3", "La charge bouge encore vite"],
  ["6", "4", "Effort modéré"],
  ["≤ 5", "5 +", "Échauffement"],
];

function showRpeHelp() {
  let d = $("#rpe-dialog");
  if (!d) {
    d = document.createElement("dialog");
    d.id = "rpe-dialog";
    d.innerHTML = `
      <h2>RPE : difficulté ressentie</h2>
      <p class="muted">Combien de reps propres tu aurais encore pu faire à la fin de la série ?</p>
      <table class="rpe">
        <tr><th>RPE</th><th>Reps en réserve</th><th></th></tr>
        ${RPE_SCALE.map(([r, rir, txt]) => `<tr><td><strong>${r}</strong></td><td>${rir}</td><td>${txt}</td></tr>`).join("")}
      </table>
      <p class="muted">Demi-points possibles : 8,5 = « peut-être 2, sûrement 1 ». Note-le juste après la série.
        Les RPE du plan sont des cibles : remplace-les par ton ressenti réel.
        RPE séance = à quel point la séance entière t'a vidé (1 à 10).</p>
      <button class="primary block" data-action="rpe-close">OK</button>`;
    // Tap on the backdrop closes it.
    d.addEventListener("click", (ev) => ev.target === d && d.close());
    document.body.append(d);
  }
  d.showModal();
}

// ---------- meal ideas (no tracking: the LLM proposes simple meals that fit the goal) ----------

const MEALS_FORMAT = `{
  "meals": [
    {
      "name": "Poulet riz brocoli sauce soja-miel",
      "type": "repas",
      "portions": 4,
      "kcal_per_portion": 600,
      "protein_g": 50,
      "prep_min": 25,
      "batch": true,
      "ingredients": ["800 g de blanc de poulet", "300 g de riz (cru)"],
      "steps": ["Cuire le riz", "Saisir le poulet en dés"],
      "tips": "Se garde 4 jours au frigo. Variante : remplacer le soja par du curry."
    }
  ],
  "shopping": ["800 g de blanc de poulet", "1 kg de riz"]
}`;

function buildFoodPrompt(craving) {
  const f = state.food;
  const m = state.measurements.at(-1);
  const favs = state.meals.filter((x) => x.fav).map((x) => `- ${x.name}`);
  const prefs = [
    f.likes && `- J'aime : ${f.likes}`,
    f.dislikes && `- Je n'aime pas / je ne mange pas : ${f.dislikes}`,
    f.allergies && `- Allergies / intolérances : ${f.allergies}`,
    f.cooking && `- Cuisine (temps, matériel, batch cooking) : ${f.cooking}`,
    f.other && `- Autre : ${f.other}`,
  ].filter(Boolean);
  return `Tu es mon coach nutrition. Je ne compte pas les calories et je ne veux pas de suivi : donne-moi des idées
de repas simples, qui collent à mon objectif sportif et à mes goûts. Je suis difficile : respecte strictement
mes "je n'aime pas". Le basique répétitif (poulet-riz, etc.) me va très bien : vise efficace et facile, pas gastronomique.

Règles :
- Riche en protéines (≥ 35 g par repas principal, ≥ 20 g par petit-déjeuner ou collation), adapté à une perte de gras sans perte de muscle.
- Ingrédients de supermarché courant, peu d'étapes. Privilégie les plats qui se préparent en grande quantité et se gardent 3-4 jours.
- 7 idées : 2 petits-déjeuners, 3 repas principaux (au moins 2 en batch de 4 portions), 2 collations.
- Ne répète pas mes favoris, mais propose des idées dans le même esprit.
- "shopping" = liste de courses regroupée pour préparer toutes les idées, quantités comprises.
- Valeurs nutritionnelles = estimations par portion.

Réponds avec UN SEUL bloc \`\`\`json à ce format (JSON strict, sans commentaires) :
${MEALS_FORMAT}
"type" vaut "petit-déj", "repas" ou "collation".

## Objectif et profil
${state.profile.goals ? `- ${state.profile.goals}` : "- (non renseigné)"}
${m ? fmtMeasure(m) : ""}

## Mémoire du coach (repères nutrition inclus)
${state.coachMemory.length ? state.coachMemory.map((x) => `- ${x}`).join("\n") : "- (vide)"}

## Mes goûts
${prefs.length ? prefs.join("\n") : "- (non renseignés)"}

## Mes favoris
${favs.length ? favs.join("\n") : "- (aucun)"}
${craving.trim() ? `\n## Envie du moment\n${craving.trim()}\n` : ""}`;
}

function importMeals(obj) {
  if (!Array.isArray(obj.meals) || !obj.meals.length) throw new Error("Le champ 'meals' est absent ou vide.");
  const fresh = obj.meals.map((x, i) => ({
    id: `meal${Date.now().toString(36)}${i}`,
    name: String(x.name || "Sans nom"),
    type: String(x.type || "repas"),
    portions: num(x.portions),
    kcal: num(x.kcal_per_portion ?? x.kcal),
    protein: num(x.protein_g ?? x.protein),
    prepMin: num(x.prep_min),
    batch: Boolean(x.batch),
    ingredients: Array.isArray(x.ingredients) ? x.ingredients.map(String) : [],
    steps: Array.isArray(x.steps) ? x.steps.map(String) : [],
    tips: x.tips ? String(x.tips) : "",
    fav: false,
  }));
  // Favourites survive a new batch of ideas; the rest is replaced.
  state.meals = [...state.meals.filter((x) => x.fav), ...fresh];
  if (Array.isArray(obj.shopping)) state.shopping = obj.shopping.map((text) => ({ text: String(text), done: false }));
}

const MEAL_TYPES = [
  ["petit-déj", "Petits-déjeuners"],
  ["repas", "Repas"],
  ["collation", "Collations"],
];

function mealCard(m) {
  const facts = [
    m.protein !== "" && `${m.protein} g prot.`,
    m.kcal !== "" && `~${m.kcal} kcal`,
    m.prepMin !== "" && `${m.prepMin} min`,
    m.batch && m.portions && `batch ${m.portions} portions`,
  ].filter(Boolean);
  return `
    <details class="card meal">
      <summary>
        <div class="spread">
          <strong>${esc(m.name)}</strong>
          <button class="small star ${m.fav ? "on" : ""}" data-action="meal-fav" data-id="${m.id}" aria-label="Favori">${m.fav ? "★" : "☆"}</button>
        </div>
        <div class="muted">${esc(facts.join(" · "))}</div>
      </summary>
      <h2 style="margin-top:12px">Ingrédients${m.portions ? ` (${esc(m.portions)} portions)` : ""}</h2>
      <ul class="steps">${m.ingredients.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
      <h2>Préparation</h2>
      <ol class="steps">${m.steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>
      ${m.tips ? `<p class="note">${esc(m.tips)}</p>` : ""}
      ${m.fav ? "" : `<button class="small danger" data-action="meal-del" data-id="${m.id}">Retirer</button>`}
    </details>`;
}

let foodTab = "journal";
function viewFood() {
  const left = state.shopping.filter((x) => !x.done).length;
  const tabs = [["journal", "Journal", 0], ["ideas", "Idées", 0], ["shop", "Courses", left]];
  return `
    <div class="eyebrow">Repas et idées</div>
    <h1 class="lead" style="margin-bottom:10px">Cuisine</h1>
    <div class="tabs3">${tabs.map(([k, l, n]) => `<button class="${foodTab === k ? "on" : ""}" data-action="food-tab" data-tab="${k}">${l}${n ? `<span class="badge">${n}</span>` : ""}</button>`).join("")}</div>
    ${foodTab === "ideas" ? viewIdeas() : foodTab === "shop" ? viewShop() : viewMealLog()}
    ${barSheetHtml()}`;
}

function viewFoodPrompt() {
  const f = state.food;
  const field = (name, label, placeholder) =>
    `<label>${label}</label><textarea name="${name}" style="min-height:64px" placeholder="${placeholder}">${esc(f[name])}</textarea>`;
  return `
    <button class="small" data-action="go" data-view="food">← Retour</button>
    <div class="eyebrow" style="margin-top:14px">Nouvelles idées</div>
    <h1 class="lead">Mes goûts</h1>
    <form data-form="food-prefs" class="card">
      ${field("likes", "J'aime", "Poulet, riz, pâtes, œufs, fromage blanc…")}
      ${field("dislikes", "Je n'aime pas / je ne mange pas", "Poisson, champignons, poivrons…")}
      ${field("allergies", "Allergies / intolérances", "Aucune")}
      ${field("cooking", "Cuisine", "20 min max en semaine, batch cooking le dimanche, airfryer…")}
      ${field("other", "Autre", "Budget, cantine le midi, pas de micro-ondes au boulot…")}
      <button type="submit" class="block">Enregistrer mes goûts</button>
    </form>
    <div class="card">
      <h2>1. Copier la demande</h2>
      <label>Envie du moment (optionnel)</label>
      <input name="craving" placeholder="Ex. un truc sucré pour le soir, du mexicain…">
      <button class="primary block" data-action="copy-food">Copier la demande</button>
      <a class="btn block" href="${coach().url}" target="_blank" rel="noopener">Ouvrir ${coach().label}</a>
    </div>
    <form data-form="food-import" class="card">
      <h2>2. Importer la réponse</h2>
      <textarea name="text" style="min-height:160px" placeholder="Colle ici toute la réponse"></textarea>
      <button type="submit" class="primary block">Importer les idées</button>
      <p id="food-error" class="note"></p>
    </form>
    <p class="muted">Les favoris ★ sont conservés quand tu importes de nouvelles idées.</p>`;
}

// ---------- food questionnaire ("grill-me"): one question at a time ----------

const QUIZ = [
  { id: "meals", q: "Combien de repas par jour, en vrai ?", type: "choice", options: ["2", "3", "3 + collations", "4 ou plus"] },
  { id: "breakfast", q: "Le petit-déj, c'est comment ?", type: "choice", options: ["Je le saute", "Rapide / léger", "Copieux", "Ça dépend des jours"] },
  { id: "lunch", q: "Le midi, tu manges où ?", type: "multi", options: ["Cantine", "Gamelle apportée", "Restaurant / snack", "À la maison", "Sur la route (déplacements)"] },
  { id: "dinner", q: "Et le soir ?", type: "choice", options: ["Tard, après le travail ou la séance", "À heure fixe", "En famille / en couple", "Très variable"] },
  { id: "time", q: "Combien de temps pour cuisiner en semaine ?", type: "choice", options: ["Moins de 15 min", "15 à 30 min", "30 à 45 min", "Plus, ça ne me dérange pas"] },
  { id: "batch", q: "Batch cooking (préparer pour plusieurs jours) ?", type: "choice", options: ["Oui, volontiers", "Pourquoi pas", "Non, plutôt au jour le jour"] },
  { id: "gear", q: "Quel matériel as-tu ?", type: "multi", options: ["Four", "Micro-ondes", "Airfryer", "Plaques", "Robot / blender", "Cuiseur à riz"] },
  { id: "diet", q: "Un régime particulier ?", type: "choice", options: ["Non, je mange de tout", "Végétarien", "Sans porc", "Autre (précise)"] },
  { id: "likes", q: "Tes aliments et plats préférés ?", type: "text", ph: "Poulet, riz, pâtes, œufs, fromage blanc…" },
  { id: "dislikes", q: "Ce que tu n'aimes pas ou ne manges pas ?", type: "text", ph: "Poisson, champignons, poivrons…" },
  { id: "allergies", q: "Allergies ou intolérances ?", type: "text", ph: "Aucune" },
  { id: "sweets", q: "Sucreries et grignotage ?", type: "choice", options: ["Rarement", "Un petit plaisir par jour", "Souvent, c'est mon point faible", "Surtout quand je suis fatigué ou stressé"] },
  { id: "drinks", q: "Que bois-tu au quotidien ?", type: "multi", options: ["Eau", "Café", "Thé", "Sodas / jus", "Alcool", "Boissons énergisantes"] },
  { id: "budget", q: "Budget courses ?", type: "choice", options: ["Serré", "Raisonnable", "Peu de limite"] },
  { id: "supps", q: "Compléments alimentaires ?", type: "text", ph: "Whey, créatine, rien…" },
  { id: "pain", q: "Qu'est-ce qui t'embête le plus dans l'alimentation aujourd'hui ?", type: "text", ph: "Manque de temps, envie de sucre le soir, ne sais pas quoi manger…" },
];
const QUIZ_COOKING = [["time", "Temps en semaine"], ["batch", "Batch cooking"], ["gear", "Matériel"]];
const QUIZ_OTHER = [
  ["meals", "Repas par jour"], ["breakfast", "Petit-déj"], ["lunch", "Midi"], ["dinner", "Soir"], ["diet", "Régime"],
  ["sweets", "Sucreries"], ["drinks", "Boissons"], ["budget", "Budget"], ["supps", "Compléments"], ["pain", "Ce qui l'embête"],
];

function quizText(id) {
  const a = state.foodProfile.answers;
  const base = Array.isArray(a[id]) ? a[id].join(", ") : a[id] || "";
  return [base, a[`${id}_more`]].filter(Boolean).join(" — ");
}

const quizJoin = (list) => list.map(([id, label]) => quizText(id) && `${label} : ${quizText(id)}`).filter(Boolean).join(" ; ");

// The answers feed the existing "Mes goûts" fields, so the meal prompt and the coach see them unchanged.
function finishQuiz() {
  const f = state.food;
  state.food = {
    likes: quizText("likes") || f.likes,
    dislikes: quizText("dislikes") || f.dislikes,
    allergies: quizText("allergies") || f.allergies,
    cooking: quizJoin(QUIZ_COOKING),
    other: quizJoin(QUIZ_OTHER),
  };
  state.foodProfile.done = true;
  state.foodProfile.doneAt = new Date().toISOString();
  save();
  go("food");
}

function viewFoodQuiz() {
  const i = Math.min(Math.max(viewArg?.i ?? 0, 0), QUIZ.length - 1);
  const q = QUIZ[i];
  const answers = state.foodProfile.answers;
  const a = answers[q.id];
  const picked = (o) => (q.type === "multi" ? (a || []).includes(o) : a === o);
  const body =
    q.type === "text"
      ? `<textarea data-quiz="${q.id}" style="min-height:110px" placeholder="${esc(q.ph)}">${esc(a || "")}</textarea>`
      : `<div class="suggest-list">${q.options
          .map((o) => `<button type="button" class="suggest ${picked(o) ? "picked" : ""}" data-action="quiz-pick" data-o="${esc(o)}">${esc(o)}</button>`)
          .join("")}</div>
        <label>Précision (optionnel)</label>
        <input data-quiz-extra="${q.id}" value="${esc(answers[`${q.id}_more`] || "")}">`;
  const last = i === QUIZ.length - 1;
  return `
    <button class="small" data-action="go" data-view="food">← Quitter</button>
    <div class="eyebrow" style="margin-top:14px">Question ${i + 1} sur ${QUIZ.length}</div>
    <div class="bar"><span style="width:${Math.round(((i + 1) / QUIZ.length) * 100)}%"></span></div>
    <h1 class="lead">${esc(q.q)}</h1>
    <div class="card">${body}</div>
    <div class="row">
      ${i > 0 ? `<button data-action="quiz-prev">Précédent</button>` : ""}
      <button class="primary" data-action="quiz-next">${last ? "Terminer" : "Suivant"}</button>
    </div>
    <p class="muted" style="text-align:center">Tu peux passer une question : « Suivant » sans rien répondre.</p>`;
}

// ---------- meal photos: uploaded to the data repo, analysed by the evening coach run ----------

const PHOTO_KEY = "nogro.photos"; // { entryId: { thumb, full? } } ; kept apart from synced state and from backups
let photoStore = (() => {
  try {
    return JSON.parse(localStorage.getItem(PHOTO_KEY) || "{}");
  } catch {
    return {};
  }
})();

function savePhotoStore() {
  try {
    localStorage.setItem(PHOTO_KEY, JSON.stringify(photoStore));
    return true;
  } catch {
    return false;
  }
}

async function photoVariants(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const make = (max, q) => {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", q);
  };
  const out = { full: make(1280, 0.8), thumb: make(200, 0.7) };
  bmp.close?.();
  return out;
}

async function addMealPhoto(file) {
  if (!file) return;
  try {
    const { full, thumb } = await photoVariants(file);
    const note = (prompt("Précision pour le coach (optionnel) : portion, sauce, boisson…", "") || "").trim();
    const now = new Date();
    const id = `f${now.getTime().toString(36)}`;
    const date = localDay(now);
    photoStore[id] = { thumb, full };
    if (!savePhotoStore()) throw new Error("stockage local plein");
    state.mealLog.push({
      id,
      date,
      time: now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
      createdAt: now.toISOString(),
      note,
      photo: `photos/${date}/${id}.jpg`,
      uploaded: false,
    });
    save();
    render();
    scheduleSync(0);
  } catch (err) {
    alert(`Photo impossible : ${err.message}`);
  }
}

const sumLog = (list, k) => Math.round(list.reduce((t, e) => t + (Number(e.est?.[k]) || 0), 0));

function logRow(e) {
  const thumb = photoStore[e.id]?.thumb;
  const est = e.est;
  const facts = est
    ? [
        est.kcal !== undefined && `~${est.kcal} kcal`,
        est.protein !== undefined && `${est.protein} g prot.`,
        est.carbs !== undefined && `${est.carbs} g gluc.`,
        est.fat !== undefined && `${est.fat} g lip.`,
      ]
        .filter(Boolean)
        .join(" · ")
    : e.uploaded
      ? "Envoyée, analyse ce soir vers 21 h"
      : syncEnabled()
        ? "Envoi en cours…"
        : "Synchro GitHub requise pour l'envoi";
  return `
    <div class="logrow">
      <div class="thumb">${thumb ? `<img src="${thumb}" alt="">` : e.photo ? "🍽" : "✍"}</div>
      <div class="grow">
        <strong>${esc(est?.name || e.note || "Repas")}</strong> <span class="muted">${esc(e.time)}</span>
        <div class="muted">${esc(facts)}</div>
        ${est?.comment ? `<div class="note">${esc(est.comment)}</div>` : ""}
        ${est && e.note ? `<div class="muted">Ta précision : ${esc(e.note)}</div>` : ""}
      </div>
      <button class="small danger" data-action="log-del" data-id="${e.id}" aria-label="Supprimer">✕</button>
    </div>`;
}

// ---------- Barcode (packaged food): Open Food Facts lookup, result added to the journal with its estimate ----------
let barSheet = null; // null | { status: "input" | "loading" | "found" | "missing" | "error", code, product }
const barPlugin = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.BarcodeScanner : null);

async function barLookup(code) {
  barSheet = { status: "loading", code };
  render();
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=product_name,brands,serving_quantity,serving_size,nutriments`;
    const r = await fetch(url);
    const j = await r.json();
    const n = j.product?.nutriments || {};
    const per = (k) => (typeof n[k] === "number" ? n[k] : Number(n[k]));
    const kcal = per("energy-kcal_100g");
    if (j.status !== 1 || !Number.isFinite(kcal)) {
      barSheet = { status: "missing", code };
    } else {
      const sq = Number(j.product.serving_quantity);
      barSheet = {
        status: "found",
        code,
        product: {
          name: [j.product.product_name, j.product.brands?.split(",")[0]].filter(Boolean).join(" · ") || "Produit",
          per100: { kcal, protein: per("proteins_100g") || 0, carbs: per("carbohydrates_100g") || 0, fat: per("fat_100g") || 0 },
          grams: Number.isFinite(sq) && sq > 0 ? Math.round(sq) : 100,
          servingLabel: j.product.serving_size || "",
        },
      };
    }
  } catch {
    barSheet = { status: "error", code };
  }
  render();
}

async function barScan() {
  const bs = barPlugin();
  if (!bs) return;
  try {
    const avail = await bs.isGoogleBarcodeScannerModuleAvailable();
    if (!avail.available) await bs.installGoogleBarcodeScannerModule();
    const res = await bs.scan({ formats: ["EAN_13", "EAN_8", "UPC_A", "UPC_E"] });
    const code = res.barcodes?.[0]?.rawValue;
    if (code) barLookup(code);
  } catch (e) {
    // Cancelled scans reject too: only report real failures.
    if (!/cancel/i.test(String(e?.message || e))) {
      barSheet = { status: "error", code: "" };
      render();
    }
  }
}

function barSheetHtml() {
  if (!barSheet) return "";
  const b = barSheet;
  const close = `<button class="sheet-bg" data-action="barcode-close" aria-label="Fermer"></button>`;
  const head = `<div class="grab"></div>`;
  let body;
  if (b.status === "loading") body = `<h2>Recherche…</h2><p class="muted">Code ${esc(b.code)}</p>`;
  else if (b.status === "found") {
    const p = b.product;
    body = `<h2>${esc(p.name)}</h2>
      <p class="muted">Pour 100 g : ${Math.round(p.per100.kcal)} kcal · ${Math.round(p.per100.protein)} g prot. · ${Math.round(p.per100.carbs)} g gluc. · ${Math.round(p.per100.fat)} g lip.${p.servingLabel ? ` · portion indiquée : ${esc(p.servingLabel)}` : ""}</p>
      <form data-form="barcode-add">
        <label>Quantité mangée (g)</label>
        <input id="bar-grams" name="grams" inputmode="decimal" value="${p.grams}" required>
        <p id="bar-preview" class="note">${barPreview(p, p.grams)}</p>
        <button type="submit" class="primary block">Ajouter au journal</button>
      </form>`;
  } else {
    body = `<h2>${b.status === "missing" ? "Produit introuvable" : b.status === "error" ? "Recherche impossible" : "Code-barres"}</h2>
      ${b.status === "missing" ? `<p class="muted">Ce produit n'est pas dans Open Food Facts, ou sans valeurs nutritionnelles. Décris-le à la place.</p>` : b.status === "error" ? `<p class="muted">Pas de connexion, ou le scan a échoué. Tu peux saisir le numéro à la main.</p>` : ""}
      ${barPlugin() ? `<button class="primary block" data-action="barcode-scan">Scanner un code-barres</button>` : ""}
      <form data-form="barcode-lookup">
        <label>Numéro du code-barres</label>
        <input name="code" inputmode="numeric" placeholder="3017620422003" required>
        <button type="submit" class="block">Chercher</button>
      </form>
      ${b.status === "missing" ? `<button class="block" data-action="barcode-text">Décrire le produit</button>` : ""}`;
  }
  return `${close}<div class="sheet-panel">${head}${body}</div>`;
}

const barPreview = (p, g) => {
  const f = (Number(String(g).replace(",", ".")) || 0) / 100;
  return `≈ ${Math.round(p.per100.kcal * f)} kcal · ${Math.round(p.per100.protein * f)} g de protéines`;
};

let mealTextOpen = false;

function viewMealLog() {
  const today = localDay(new Date());
  const totalsOf = (list) => {
    const done = list.filter((e) => e.est);
    return done.length ? `${sumLog(done, "kcal")} kcal · ${sumLog(done, "protein")} g prot.` : "";
  };
  const todayList = state.mealLog.filter((e) => e.date === today);
  const earlier = [...new Set(state.mealLog.map((e) => e.date))].filter((d) => d !== today).sort().reverse().slice(0, 6);
  const dayBlock = (d) => {
    const list = state.mealLog.filter((e) => e.date === d);
    const pend = list.filter((e) => !e.est).length;
    return `<details class="card day">
      <summary><span class="grow">${d === addDays(today, -1) ? "Hier" : fmtDate(d)}</span><span class="muted">${totalsOf(list) || "en attente"}${pend && totalsOf(list) ? ` (${pend} en attente)` : ""}</span></summary>
      ${state.dayNotes[d] ? `<p class="note">${esc(state.dayNotes[d])}</p>` : ""}
      ${list.map(logRow).join("")}
    </details>`;
  };
  return `
    ${
      state.foodProfile.done
        ? ""
        : `<div class="card"><h2>Questionnaire de départ</h2><p class="muted">${QUIZ.length} questions courtes pour que le coach connaisse tes habitudes, tes goûts et tes contraintes.</p><button class="primary block" data-action="quiz-start">Commencer</button></div>`
    }
    <div class="card hero">
      <label class="btn primary block" for="meal-cam" style="margin-top:0">📷 Prendre une photo</label>
      <input id="meal-cam" type="file" accept="image/*" capture="environment" hidden data-action="meal-photo">
      <div class="row" style="margin-top:8px">
        <label class="btn" for="meal-photo" style="flex:1">🖼 Galerie</label>
        <button style="flex:1" data-action="meal-text-toggle">✍ Décrire</button>
        <button style="flex:1" data-action="barcode-open">▮▯ Scan</button>
      </div>
      <input id="meal-photo" type="file" accept="image/*" hidden data-action="meal-photo">
      ${
        mealTextOpen
          ? `<form data-form="meal-text" style="margin-top:8px">
          <textarea name="text" style="min-height:72px" placeholder="Ex. 200 g de pâtes, steak haché, un peu de fromage râpé, un coca zéro" required></textarea>
          <button type="submit" class="block">Envoyer au coach</button>
        </form>`
          : ""
      }
      <p class="muted" style="margin:10px 0 0">Le coach estime les macros chaque soir vers 21 h.</p>
    </div>
    <div class="card">
      <div class="spread"><div class="eyebrow">Aujourd'hui</div><span class="muted">${totalsOf(todayList)}</span></div>
      ${state.dayNotes[today] ? `<p class="note">${esc(state.dayNotes[today])}</p>` : ""}
      ${todayList.length ? todayList.map(logRow).join("") : `<p class="muted">Rien pour l'instant.</p>`}
    </div>
    ${earlier.map(dayBlock).join("")}`;
}

let ideaFilter = "all";
function viewIdeas() {
  const kinds = [["all", "Tout"], ["repas", "Repas"], ["collation", "Collations"], ["fav", "★ Favoris"]];
  if (state.meals.some((m) => m.type === "petit-déj")) kinds.splice(1, 0, ["petit-déj", "Petits-déj"]);
  const chips = `<div class="chips">${kinds.map(([k, l]) => `<button class="${ideaFilter === k ? "on" : ""}" data-action="idea-filter" data-f="${k}">${l}</button>`).join("")}</div>`;
  const inType = (m, type) => m.type === type || (type === "repas" && !MEAL_TYPES.some(([t]) => t === m.type));
  const list =
    ideaFilter === "all"
      ? MEAL_TYPES.map(([type, label]) => {
          const l = state.meals.filter((m) => inType(m, type));
          return l.length ? `<div class="eyebrow" style="margin:14px 0 8px">${label}</div>${l.map(mealCard).join("")}` : "";
        }).join("")
      : state.meals.filter((m) => (ideaFilter === "fav" ? m.fav : inType(m, ideaFilter))).map(mealCard).join("");
  return `
    ${chips}
    ${list || `<div class="card"><p class="muted">${state.meals.length ? "Rien dans cette catégorie." : "Aucune idée pour l'instant. Renseigne tes goûts et demande des idées au coach."}</p></div>`}
    ${autoCoach() ? `<p class="note" style="margin-top:14px">Le coach du soir renouvelle les idées de repas tout seul.</p>` : `<button class="primary block" data-action="go" data-view="foodPrompt">Demander de nouvelles idées</button>`}
    <div class="row" style="margin-top:8px">
      <button class="small" style="flex:1" data-action="go" data-view="foodPrompt">Mes goûts</button>
      ${state.foodProfile.done ? `<button class="small" style="flex:1" data-action="quiz-start">Refaire le questionnaire</button>` : ""}
    </div>`;
}

function viewShop() {
  const shop = state.shopping;
  const done = shop.filter((x) => x.done).length;
  return `
    <div class="card">
      <div class="spread">
        <div><div class="big">${done} / ${shop.length}</div><div class="muted">articles cochés</div></div>
        <button class="small" data-action="shop-clear" ${done ? "" : "disabled"}>Retirer les cochés</button>
      </div>
      <div class="bar"><span style="width:${shop.length ? Math.round((done / shop.length) * 100) : 0}%;background:var(--ok)"></span></div>
    </div>
    <form data-form="shop-add" class="row" style="margin-bottom:12px">
      <input name="item" id="shop-item" placeholder="Ajouter un article…" autocomplete="off">
      <button type="submit" class="primary" style="flex:0" aria-label="Ajouter">+</button>
    </form>
    ${
      shop.length
        ? `<div class="card" style="padding:2px 14px">${shop
            .map((x, i) => `<button class="shop ${x.done ? "done" : ""}" data-action="shop-toggle" data-i="${i}"><span class="box">${x.done ? "✓" : ""}</span>${esc(x.text)}</button>`)
            .join("")}</div>`
        : `<p class="muted">La liste est vide : le coach la remplit chaque soir avec les idées de repas.</p>`
    }`;
}

const NAV = [
  ["home", "Accueil", '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'],
  ["history", "Historique", '<path d="M4 5h16M4 12h16M4 19h10"/>'],
  ["body", "Corps", '<path d="M3 17l5-6 4 4 8-9"/><path d="M15 6h5v5"/>'],
  ["food", "Cuisine", '<path d="M7 3v8a2 2 0 0 0 2 2v8M5 3v5M9 3v5M17 3c-2 2-2 6 0 8v10"/>'],
  ["settings", "Profil", '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4.5-6 8-6s7 2 8 6"/>'],
];

function navBar() {
  const section = { session: "history", report: "history", workout: "home", finish: "home", import: "home", importCheck: "home", foodPrompt: "food", foodQuiz: "food" }[view] || view;
  return `<nav class="tabs">${NAV.map(
    ([v, label, icon]) => `<button class="${section === v ? "on" : ""}" data-action="go" data-view="${v}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>${label}</button>`
  ).join("")}</nav>`;
}

// Workout view: one exercise at a time, a fixed action button, and two bottom sheets (exercise list, exercise menu).
const exDone = (x) => x.sets.length > 0 && x.sets.every((q) => q.done);

function wkIdx(a) {
  if (wkFocus !== null && wkFocus >= 0 && wkFocus < a.exercises.length) return wkFocus;
  const i = a.exercises.findIndex((x) => x.sets.some((q) => !q.done));
  return i < 0 ? Math.max(0, a.exercises.length - 1) : i;
}

const setsLabel = (x) => `${x.sets.length} × ${x.sets[0]?.reps === "" || x.sets[0]?.reps === undefined ? "?" : x.sets[0].reps}${x.timed ? " s" : ""}`;

function wkSheetHtml(a, i) {
  if (wkSheet === "menu") {
    const e = a.exercises[i];
    const item = (action, label, extra = "", cls = "") => `<button class="sheet-item ${cls}" data-action="${action}" data-ex="${i}" ${extra}>${label}</button>`;
    return `
      <button class="sheet-bg" data-action="wk-close" aria-label="Fermer"></button>
      <div class="sheet-panel">
        <div class="sheet-grip"></div>
        <div class="eyebrow">${esc(e.name)}</div>
        ${e.note ? `<p class="note" style="margin:6px 0">${esc(e.note)}</p>` : ""}
        ${item("ex-info", "Fiche de l'exercice", `data-name="${esc(e.name)}"`)}
        ${item("work-start", "Chronométrer une série")}
        ${item("ex-move", "Monter", `data-dir="-1" ${i === 0 ? "disabled" : ""}`)}
        ${item("ex-move", "Descendre", `data-dir="1" ${i === a.exercises.length - 1 ? "disabled" : ""}`)}
        <div class="sheet-item" style="cursor:default">
          <span style="flex:1">Repos entre séries</span>
          <button class="small" data-action="rest-set" data-ex="${i}" data-s="-15" aria-label="Moins 15 secondes">−</button>
          <span style="min-width:52px;text-align:center;font-variant-numeric:tabular-nums">${Number(e.restS) || REST_DEFAULT_S} s</span>
          <button class="small" data-action="rest-set" data-ex="${i}" data-s="15" aria-label="Plus 15 secondes">+</button>
        </div>
        <input class="ex-comment" data-field="comment" data-ex="${i}" value="${esc(e.comment ?? "")}" placeholder="Ressenti, gêne, réglage machine…" autocomplete="off" style="margin-top:10px">
        ${item("del-ex", "Retirer cet exercice", "", "danger")}
      </div>`;
  }
  if (wkSheet === "list" || !a.exercises.length) {
    const rows = a.exercises
      .map((x, k) => {
        const done = x.sets.filter((q) => q.done).length;
        return `
        <div class="wk-row ${k === i ? "cur" : ""}">
          <button class="wk-row-main" data-action="wk-focus" data-ex="${k}">
            <span class="dot ${exDone(x) ? "done" : k === i ? "cur" : ""}">${exDone(x) ? "✓" : ""}</span>
            <span class="grow">${esc(x.name)}</span><span class="muted">${done}/${x.sets.length}</span>
          </button>
          <span class="reorder">
            <button data-action="ex-move" data-ex="${k}" data-dir="-1" ${k === 0 ? "disabled" : ""} aria-label="Monter">▲</button>
            <button data-action="ex-move" data-ex="${k}" data-dir="1" ${k === a.exercises.length - 1 ? "disabled" : ""} aria-label="Descendre">▼</button>
          </span>
        </div>`;
      })
      .join("");
    return `
      <button class="sheet-bg" data-action="wk-close" aria-label="Fermer"></button>
      <div class="sheet-panel">
        <div class="sheet-grip"></div>
        <div class="spread"><h2 style="margin:0">Exercices</h2><button class="small" data-action="wk-close">Fermer</button></div>
        ${a.plan?.notes ? `<p class="note">${esc(a.plan.notes)}</p>` : ""}
        <div style="margin:8px 0">${rows}</div>
        <form data-form="add-ex" class="row">
          <input name="exName" id="ex-add" placeholder="Ajouter un exercice" autocomplete="off">
          <button type="submit" style="flex:0">+</button>
        </form>
        <div id="ex-suggest" class="suggest-list"></div>
        <button class="primary block" data-action="go" data-view="finish">Terminer la séance</button>
        <div class="row" style="margin-top:8px">
          <button class="ghost" data-action="rpe-help">Échelle RPE</button>
          <button class="danger" data-action="discard">Abandonner</button>
        </div>
      </div>`;
  }
  return "";
}

function viewWorkout() {
  const a = state.active;
  if (!a) return viewHome();
  holdWakeLock();
  const n = a.exercises.length;
  const i = wkIdx(a);
  const e = a.exercises[i];
  const segs = a.exercises
    .map((x, k) => `<button class="${exDone(x) ? "done" : ""} ${k === i ? "cur" : ""}" data-action="wk-focus" data-ex="${k}" aria-label="${esc(x.name)}"></button>`)
    .join("");
  const head = `
    <div class="wk-head">
      <div class="spread"><button class="link" data-action="go" data-view="home">‹ Accueil</button><span id="wk-elapsed" class="wk-time">${fmtElapsed(Date.now() - new Date(a.startedAt))}</span></div>
      <div class="spread" style="gap:10px">
        <input class="title-input" data-field="name" value="${esc(a.name)}" aria-label="Nom de la séance">
        <button class="small ghost" data-action="wk-list" style="flex:none">${n ? `Exo ${i + 1} / ${n} ▾` : "Exercices ▾"}</button>
      </div>
      ${n ? `<div class="segs">${segs}</div>` : ""}
    </div>`;
  if (!e) return `${head}<div class="card"><p class="muted">Aucun exercice : ajoute-en un.</p></div>${wkSheetHtml(a, 0)}`;

  const prev = lastPerf(e.name);
  const best = bestE1rm(e.name);
  const cur = e.sets.findIndex((q) => !q.done);
  const setsHtml = e.sets
    .map((q, j) => {
      const p = prev?.sets[j];
      const pr = q.done && !e.timed && best && e1rm(q) > best;
      return `
        <div class="set ${q.done ? "done" : ""} ${j === cur ? "cur" : ""}">
          <span class="num" ${pr ? 'title="Record"' : ""}>${pr ? "🏆" : j + 1}</span>
          <span class="prev">${p ? esc(prev.timed ? `${p.reps} s` : `${p.kg === "" || p.kg === undefined ? "" : p.kg}×${p.reps}`) : "—"}</span>
          <input inputmode="decimal" data-field="kg" data-ex="${i}" data-set="${j}" value="${esc(q.kg)}" aria-label="kg">
          <input inputmode="numeric" data-field="reps" data-ex="${i}" data-set="${j}" value="${esc(q.reps)}" aria-label="${e.timed ? "secondes" : "répétitions"}">
          <input inputmode="decimal" data-field="rpe" data-ex="${i}" data-set="${j}" value="${esc(q.rpe)}" aria-label="RPE">
          <button class="check" data-action="toggle-set" data-ex="${i}" data-set="${j}" aria-label="Valider la série ${j + 1}">✓</button>
        </div>`;
    })
    .join("");
  const nx = a.exercises.findIndex((x, k) => k > i && !exDone(x));
  const next = nx >= 0 ? a.exercises[nx] : null;

  // Primary action: validate the current set, start the stopwatch, or move on.
  let act;
  if (cur >= 0) {
    const q = e.sets[cur];
    const v = (x) => (x === "" || x === undefined ? "—" : x);
    act = e.timed
      ? `<button class="primary block" data-action="work-start" data-ex="${i}">Lancer le chrono · série ${cur + 1}</button>`
      : `<button class="primary block" data-action="toggle-set" data-ex="${i}" data-set="${cur}">✓ Valider la série ${cur + 1} · ${esc(v(q.kg))} kg × ${esc(v(q.reps))}</button>`;
  } else if (next) {
    act = `<button class="primary block" data-action="wk-focus" data-ex="${nx}">Exercice suivant</button>`;
  } else {
    act = `<button class="primary block" data-action="go" data-view="finish">Terminer la séance</button>`;
  }

  return `
    ${head}
    <div class="card wk-card">
      <div class="spread" style="gap:8px">
        <h2 style="flex:1;margin:0">${esc(e.name)}</h2>
        <button class="icon-btn" data-action="wk-menu" aria-label="Options de l'exercice">⋯</button>
      </div>
      ${e.note ? `<p class="note wk-note">${esc(e.note)}</p>` : ""}
      ${prev ? `<p class="muted" style="margin:6px 0 0">Dernière fois (${fmtDate(prev.date)}) : ${fmtSets(prev)}${prev.comment ? ` · « ${esc(prev.comment)} »` : ""}</p>` : ""}
      <div class="sets">
        <div class="set head"><span>#</span><span>Préc.</span><span>kg</span><span>${e.timed ? "sec" : "reps"}</span><button class="link-head" data-action="rpe-help">RPE ⓘ</button><span></span></div>
        ${setsHtml}
      </div>
      <div class="row" style="margin-top:10px">
        <button class="small" data-action="add-set" data-ex="${i}">+ Série</button>
        <button class="small" data-action="del-set" data-ex="${i}">− Série</button>
        <span class="muted" style="flex:1;text-align:right">Repos ${Number(e.restS) || REST_DEFAULT_S} s</span>
      </div>
      ${e.comment ? `<button class="link" data-action="wk-menu" style="margin-top:6px;text-align:left">Ressenti : ${esc(e.comment)}</button>` : ""}
    </div>
    ${next ? `<button class="wk-next" data-action="wk-focus" data-ex="${nx}"><span>Suivant</span><b>${esc(next.name)} · ${esc(setsLabel(next))}</b><span>›</span></button>` : ""}
    <div class="wk-spacer"></div>
    <div id="wk-act">${act}</div>
    ${wkSheetHtml(a, i)}`;
}

function viewFinish() {
  const a = state.active;
  if (!a) return viewHome();
  const doneSets = a.exercises.reduce((n, e) => n + e.sets.filter((s) => s.done).length, 0);
  const opts = (max) => `<option value="">—</option>` + Array.from({ length: max }, (_, i) => `<option>${i + 1}</option>`).join("");
  return `
    <h1>Fin de séance</h1>
    <p class="muted">${doneSets} séries validées. Seules les séries cochées ✓ sont enregistrées.</p>
    <form data-form="finish" class="card">
      <div class="row">
        <div><label>Énergie (1–5)</label><select name="energy">${opts(5)}</select></div>
        <div><label>RPE séance (1–10) <button type="button" class="link-head" data-action="rpe-help">ⓘ</button></label><select name="sessionRpe">${opts(10)}</select></div>
      </div>
      <label>Douleur / gêne (où, quand, intensité)</label>
      <textarea name="pain" placeholder="Rien à signaler"></textarea>
      <label>Notes pour le coach</label>
      <textarea name="notes" placeholder="Sommeil, stress, technique, envies pour la prochaine…"></textarea>
      <button type="submit" class="primary block">Enregistrer & générer le compte rendu</button>
    </form>
    <button class="block" data-action="go" data-view="workout">Retour à la séance</button>`;
}

// Text sent to the coach: a session report, or the weekly review when id is "weekly".
function reportText(id) {
  if (id === "weekly") return buildWeeklyReview();
  const session = state.history.find((h) => h.id === id);
  return session ? buildReport(session) : "";
}

function viewReport(id) {
  const weekly = id === "weekly";
  if (!weekly && !state.history.some((h) => h.id === id)) return viewHome();
  const idx = state.history.findIndex((h) => h.id === id);
  const records = weekly ? [] : sessionRecords(idx);
  return `
    <h1>${weekly ? "Bilan de la semaine" : "Compte rendu"}</h1>
    ${records.length ? `<div class="card hero"><h2>🏆 ${records.length} record${records.length > 1 ? "s" : ""}</h2>${records.map((r) => `<p>${esc(r.name)} : <strong>${esc(fmtSet(r.set))}</strong> <span class="muted">1RM estimé ${Math.round(r.e1rm)} kg (avant ${Math.round(r.before)})</span></p>`).join("")}</div>` : ""}
    <p class="muted">1. Copie le texte. 2. Colle-le dans ${coach().label}. 3. Copie sa réponse et importe-la ici.</p>
    <p class="note">Le texte collé doit finir par « — FIN DU COMPTE RENDU — ».${weekly ? "" : " La séance du jour est juste avant."}</p>
    <button class="primary block" data-action="copy-report" data-id="${id}">Copier le compte rendu</button>
    ${navigator.share ? `<button class="block" data-action="share-report" data-id="${id}">Partager vers une app…</button>` : ""}
    <a class="btn block" href="${coach().url}" target="_blank" rel="noopener">Ouvrir ${coach().label}</a>
    <button class="block" data-action="go" data-view="import">Importer la réponse du coach</button>
    <textarea readonly style="min-height:320px;margin-top:12px;font-size:13px">${esc(reportText(id))}</textarea>
    <button class="block" data-action="go" data-view="home">Accueil</button>`;
}

// Plan import check: catch names the coach wrote slightly differently from known ones,
// so history, records and volume stay on one name per exercise.
let pendingImport = null; // { plan, memory, suspects: [{ name, suggestion, use }] }

const nameWords = (n) => deaccent(n).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

// Share of words in common (prefix match, so "haltere" ~ "halteres"); 1 = same words.
function nameSimilarity(a, b) {
  const wa = nameWords(a), wb = nameWords(b);
  if (!wa.length || !wb.length) return 0;
  const hit = (w, list) => list.some((x) => x.startsWith(w) || w.startsWith(x));
  const common = wa.filter((w) => hit(w, wb)).length;
  return common / Math.max(wa.length, wb.length);
}

// Names used in the log first: they carry the history worth protecting.
function closestKnownName(name) {
  const used = new Set(state.history.flatMap((h) => h.exercises.map((e) => deaccent(e.name))));
  let best = null;
  for (const k of knownExercises()) {
    if (deaccent(k) === deaccent(name)) return { name: k, score: 1, exact: true };
    const score = nameSimilarity(name, k) + (used.has(deaccent(k)) ? 0.05 : 0);
    if (score >= 0.5 && (!best || score > best.score)) best = { name: k, score, exact: false };
  }
  return best;
}

// Default answer: same exercise when the coach's words are all in the known name ("Gainage" ->
// "Gainage planche"), or same word count with most words shared. A longer name is likely a variant.
function likelySame(name, known) {
  const wn = nameWords(name), wk = nameWords(known);
  const hit = (w, list) => list.some((x) => x.startsWith(w) || w.startsWith(x));
  return wn.every((w) => hit(w, wk)) || (wn.length === wk.length && nameSimilarity(name, known) >= 0.75);
}

function checkPlanNames(plan) {
  const suspects = [];
  for (const e of plan.exercises) {
    const m = closestKnownName(e.name);
    if (m?.exact) e.name = m.name; // same name, other case or accents: fix silently
    else if (m) suspects.push({ name: e.name, suggestion: m.name, use: likelySame(e.name, m.name) });
  }
  return suspects;
}

function applyImport({ plan, memory, suspects = [] }) {
  for (const s of suspects) if (s.use) for (const e of plan.exercises) if (e.name === s.name) e.name = s.suggestion;
  state.plan = plan;
  if (memory) state.coachMemory = memory;
  pendingImport = null;
  save();
  go("home");
}

function viewImportCheck() {
  if (!pendingImport) return viewImport();
  return `
    <div class="eyebrow">Import du plan</div>
    <h1 class="lead">Noms à vérifier</h1>
    <p class="muted">Ces exercices ressemblent à des exercices que tu connais déjà. Garder un seul nom par exercice
      préserve ton historique, tes records et le volume par muscle.</p>
    ${pendingImport.suspects
      .map(
        (s, i) => `
      <div class="card">
        <p class="muted">Le coach a écrit</p>
        <p><strong>${esc(s.name)}</strong></p>
        <div class="row" style="margin-top:8px">
          <button class="small ${s.use ? "primary" : ""}" data-action="suspect" data-i="${i}" data-use="1">Utiliser « ${esc(s.suggestion)} »</button>
          <button class="small ${s.use ? "" : "primary"}" data-action="suspect" data-i="${i}" data-use="0">Garder</button>
        </div>
      </div>`
      )
      .join("")}
    <button class="primary block" data-action="import-confirm">Valider l'import</button>
    <button class="block" data-action="import-cancel">Annuler</button>`;
}

function viewImport() {
  return `
    <h1>Importer un plan</h1>
    <p class="muted">Colle toute la réponse de ${coach().label}. Le bloc JSON est extrait automatiquement.</p>
    <form data-form="import" class="card">
      <textarea name="text" style="min-height:240px" placeholder="Colle ici la réponse du coach"></textarea>
      <button type="button" class="block" data-action="paste">Coller depuis le presse-papier</button>
      <button type="submit" class="primary block">Importer</button>
      <p id="import-error" class="note"></p>
    </form>
    ${state.plan ? `<p class="muted">Attention : remplace le plan actuel « ${esc(state.plan.name)} ».</p>` : ""}
    <button class="block" data-action="go" data-view="home">Annuler</button>`;
}

// History as a month calendar: one cell per day, sessions highlighted, tap to open.
let historyMode = (() => {
  try {
    return localStorage.getItem("nogro.historyMode") || "list";
  } catch {
    return "list";
  }
})();
let calMonth = localDay(new Date()).slice(0, 7); // "YYYY-MM"

function addMonths(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function calendarView() {
  const [y, m] = calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();
  const lead = (first.getDay() + 6) % 7; // Monday first
  const today = localDay(new Date());
  const byDay = new Map();
  for (const h of state.history) {
    const d = localDay(h.startedAt);
    byDay.set(d, [...(byDay.get(d) || []), h]);
  }
  const monthCount = state.history.filter((h) => localDay(h.startedAt).startsWith(calMonth)).length;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(`<span class="cal-cell empty"></span>`);
  for (let d = 1; d <= daysInMonth; d++) {
    const day = `${calMonth}-${String(d).padStart(2, "0")}`;
    const hs = byDay.get(day) || [];
    const cls = `cal-cell${hs.length ? " has" : ""}${day === today ? " today" : ""}`;
    cells.push(
      hs.length
        ? `<button class="${cls}" data-action="go" data-view="session" data-id="${hs[0].id}" title="${esc(hs.map((h) => h.name).join(" + "))}">${d}</button>`
        : `<span class="${cls}">${d}</span>`
    );
  }
  const title = first.toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  return `
    <div class="card">
      <div class="spread">
        <button class="small" data-action="cal-month" data-d="-1" aria-label="Mois précédent">‹</button>
        <strong style="text-transform:capitalize">${title}</strong>
        <button class="small" data-action="cal-month" data-d="1" aria-label="Mois suivant">›</button>
      </div>
      <p class="muted" style="text-align:center">${monthCount} séance${monthCount > 1 ? "s" : ""} ce mois-ci</p>
      <div class="cal">
        ${["L", "M", "M", "J", "V", "S", "D"].map((d) => `<span class="cal-head">${d}</span>`).join("")}
        ${cells.join("")}
      </div>
    </div>`;
}

// Radar of effective sets per muscle group. One series; the 10-16 target is a shaded ring.
let radarDays = 7;
const RADAR_LABEL = { "Ischios-fessiers": "Ischios/fess." }; // short labels so side axes fit at 340 px

function radarChart() {
  const today = localDay(new Date());
  const v = weeklyVolume(today, radarDays);
  const weeks = radarDays === 7 ? 1 : v.weeks;
  const vals = MUSCLE_GROUPS.map((g) => v.vol[g] / weeks);
  const W = 340, H = 320, cx = W / 2, cy = 162, R = 100;
  const max = Math.max(20, ...vals);
  const pt = (i, val) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / MUSCLE_GROUPS.length;
    const r = (val / max) * R;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const ring = (val) => MUSCLE_GROUPS.map((_, i) => pt(i, val).join(",")).join(" ");
  const poly = (val) => `M${MUSCLE_GROUPS.map((_, i) => pt(i, val).join(",")).join("L")}Z`;
  const fmt = (x) => (Math.round(x * 10) / 10).toString().replace(".", ",");
  const labels = MUSCLE_GROUPS.map((g, i) => {
    const [x, y] = pt(i, max * 1.2);
    const anchor = Math.abs(x - cx) < 4 ? "middle" : x > cx ? "start" : "end";
    const status = vals[i] < 10 ? "low" : vals[i] > 16 ? "high" : "ok";
    return `<text class="radar-label" x="${x}" y="${y}" text-anchor="${anchor}">
        <tspan x="${x}" dy="-0.2em">${RADAR_LABEL[g] || g}</tspan><tspan class="radar-val ${status}" x="${x}" dy="1.25em">${fmt(vals[i])}${status === "low" ? " ↓" : status === "high" ? " ↑" : ""}</tspan></text>`;
  }).join("");
  return `
    <div class="card">
      <div class="spread">
        <h2>Volume par muscle</h2>
        <span class="seg">
          <button class="small ${radarDays === 7 ? "on" : ""}" data-action="radar-days" data-days="7">7 jours</button>
          <button class="small ${radarDays === 28 ? "on" : ""}" data-action="radar-days" data-days="28">Moy. 4 sem.</button>
        </span>
      </div>
      <p class="muted">Séries effectives${radarDays === 7 ? "" : " par semaine"} (échauffements exclus, muscle secondaire = ½). Zone claire = cible 10 à 16 · ↓ sous la cible · ↑ au-dessus.</p>
      <svg class="radar" viewBox="0 0 ${W} ${H}" role="img" aria-label="Séries par groupe musculaire : ${MUSCLE_GROUPS.map((g, i) => `${g} ${fmt(vals[i])}`).join(", ")}">
        ${[5, 10, 15, 20].filter((r) => r <= max).map((r) => `<polygon class="radar-grid" points="${ring(r)}"/>`).join("")}
        ${MUSCLE_GROUPS.map((_, i) => `<line class="radar-grid" x1="${cx}" y1="${cy}" x2="${pt(i, max)[0]}" y2="${pt(i, max)[1]}"/>`).join("")}
        <path class="radar-target" d="${poly(16)} ${poly(10)}" fill-rule="evenodd"/>
        <polygon class="radar-area" points="${MUSCLE_GROUPS.map((_, i) => pt(i, vals[i]).join(",")).join(" ")}"/>
        ${vals.map((val, i) => `<circle class="radar-dot" cx="${pt(i, val)[0]}" cy="${pt(i, val)[1]}" r="4"><title>${MUSCLE_GROUPS[i]} : ${fmt(val)}</title></circle>`).join("")}
        ${labels}
      </svg>
      ${v.unknown.length ? `<p class="muted">Non classés : ${esc(v.unknown.join(", "))}</p>` : ""}
    </div>`;
}

function histRow(h) {
  const d = new Date(h.startedAt);
  const tons = h.exercises.reduce((t, e) => t + (e.sets || []).reduce((u, x) => u + (Number(x.kg) || 0) * (Number(x.reps) || 0), 0), 0);
  const meta = [`${h.exercises.length} exercice${h.exercises.length > 1 ? "s" : ""}`, h.durationMin ? `${h.durationMin} min` : "", tons >= 100 ? `${(Math.round(tons / 100) / 10).toString().replace(".", ",")} t` : ""].filter(Boolean).join(" · ");
  return `<button class="hist-row" data-action="go" data-view="session" data-id="${h.id}">
    <span class="hdate"><b>${String(d.getDate()).padStart(2, "0")}</b><small>${d.toLocaleDateString("fr-FR", { month: "short" }).replace(".", "")}</small></span>
    <span class="grow"><strong>${esc(h.name)}</strong><small>${meta}</small></span>
    <span class="muted">›</span>
  </button>`;
}

// Sessions grouped by week (Monday start), newest first.
function historyList() {
  const items = [...state.history].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!items.length) return `<p class="muted">Aucune séance.</p>`;
  const today = localDay(new Date());
  const monday = (iso) => {
    const dt = new Date(localDay(iso) + "T12:00:00");
    dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
    return localDay(dt);
  };
  const thisWeek = monday(today);
  const lastWeek = addDays(thisWeek, -7);
  const out = [];
  let cur = null;
  for (const h of items) {
    const w = monday(h.startedAt);
    if (w !== cur) {
      cur = w;
      const label = w === thisWeek ? "Cette semaine" : w === lastWeek ? "Semaine dernière" : `Semaine du ${fmtDate(w)}`;
      out.push(`<div class="eyebrow" style="margin:12px 0 6px">${label}</div>`);
    }
    out.push(histRow(h));
  }
  return out.join("");
}

function viewHistory() {
  const modes = [["list", "Liste"], ["calendar", "Calendrier"], ["volume", "Volume"]];
  const mode = modes.some(([k]) => k === historyMode) ? historyMode : "list";
  return `
    <div class="eyebrow">${state.history.length} séances</div>
    <h1 class="lead" style="margin-bottom:10px">Historique</h1>
    <div class="tabs3">${modes.map(([k, l]) => `<button class="${mode === k ? "on" : ""}" data-action="hist-mode" data-mode="${k}">${l}</button>`).join("")}</div>
    ${mode === "list" && !autoCoach() ? `<button class="block" style="margin:0 0 6px" data-action="go" data-view="report" data-id="weekly">Bilan de la semaine pour le coach</button>` : ""}
    ${mode === "calendar" ? calendarView() : mode === "volume" ? (state.history.length ? radarChart() : `<p class="muted">Le volume apparaît après ta première séance.</p>`) : historyList()}`;
}

function viewSession(id) {
  const h = state.history.find((x) => x.id === id);
  if (!h) return viewHistory();
  const f = h.feedback || {};
  return `
    <h1>${esc(h.name)}</h1>
    <p class="muted">${fmtDate(h.startedAt)} · ${h.durationMin} min${h.hr ? ` · FC moy ${h.hr.avg}, max ${h.hr.max}` : ""}</p>
    ${h.exercises
      .map((e) => `<div class="card"><h2>${esc(e.name)}</h2>${e.sets.map((s, i) => `<p>${i + 1}. ${fmtSet(s, e.timed)}</p>`).join("")}${e.comment ? `<p class="note">${esc(e.comment)}</p>` : ""}</div>`)
      .join("")}
    <div class="card">
      <p>Énergie : ${esc(f.energy || "—")}/5 · RPE séance : ${esc(f.sessionRpe || "—")}/10</p>
      ${f.pain ? `<p>Douleur : ${esc(f.pain)}</p>` : ""}
      ${f.notes ? `<p>Notes : ${esc(f.notes)}</p>` : ""}
    </div>
    ${autoCoach() ? `<p class="note">Cette séance part toute seule vers le coach du soir (synchro GitHub).</p>` : `<button class="primary block" data-action="go" data-view="report" data-id="${h.id}">Compte rendu pour le coach</button>`}
    <button class="block danger" data-action="del-session" data-id="${h.id}">Supprimer la séance</button>
    <button class="block" data-action="go" data-view="history">Retour</button>`;
}

// Health Connect (Android shell only). In a browser window.Capacitor is absent, so this is null and the UI stays hidden.
const healthPlugin = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.Health : null);

// ---------- Health Connect import: weigh-ins and heart-rate bands per session ----------
// Opt-in per device (flag kept outside the synced state). Everything here is a no-op in a browser.

const HEALTH_KEY = "nogro.health";
const HR_MIN_SAMPLES = 60; // fewer points than this and the summary would be noise: show nothing
const HR_BANDS = [["< 100", 0, 100], ["100-119", 100, 120], ["120-139", 120, 140], ["140-159", 140, 160], ["160+", 160, 999]];

function healthOn() {
  try {
    return Boolean(healthPlugin() && JSON.parse(localStorage.getItem(HEALTH_KEY) || "{}").on);
  } catch {
    return false;
  }
}

// Average, max and minutes per bpm band. Each sample counts until the next one, capped at 30 s.
function hrSummary(samples) {
  const s = samples.map((q) => ({ t: new Date(q.startDate).getTime(), v: q.value })).sort((a, b) => a.t - b.t);
  if (s.length < HR_MIN_SAMPLES) return null;
  const sec = HR_BANDS.map(() => 0);
  let total = 0;
  s.forEach((p, i) => {
    const dt = Math.min(i + 1 < s.length ? (s[i + 1].t - p.t) / 1000 : 5, 30);
    const b = HR_BANDS.findIndex(([, lo, hi]) => p.v >= lo && p.v < hi);
    if (b >= 0) {
      sec[b] += dt;
      total += dt;
    }
  });
  if (total < 300) return null;
  const v = s.map((p) => p.v);
  return {
    n: s.length,
    avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length),
    max: Math.max(...v),
    bandsMin: Object.fromEntries(HR_BANDS.map(([name], i) => [name, Math.round(sec[i] / 60)])),
  };
}

const fmtHr = (hr) => `FC montre : moy ${hr.avg}, max ${hr.max} bpm ; minutes par tranche de bpm : ${Object.entries(hr.bandsMin).map(([k, m]) => `${k} : ${m}`).join(", ")}`;

async function healthImportBody() {
  const H = healthPlugin();
  const end = new Date();
  const range = { startDate: new Date(end.getTime() - 60 * 86400000).toISOString(), endDate: end.toISOString() };
  const [w, f] = await Promise.all([
    H.readSamples({ dataType: "weight", ...range, limit: 300 }),
    H.readSamples({ dataType: "bodyFat", ...range, limit: 300 }),
  ]);
  // One weigh-in per local day: the first of the day.
  const firstPerDay = (samples) => {
    const m = new Map();
    for (const x of samples) {
      const d = localDay(new Date(x.startDate));
      if (!m.has(d) || x.startDate < m.get(d).startDate) m.set(d, x);
    }
    return m;
  };
  const fat = firstPerDay(f.samples);
  let changed = false;
  for (const [d, x] of firstPerDay(w.samples)) {
    const id = `hc${d}`;
    // A manual entry for the same day wins; a deleted import is not brought back.
    if (state.deleted.includes(id) || state.measurements.some((m) => m.date === d)) continue;
    state.measurements.push({
      id,
      date: d,
      weightKg: Math.round(x.value * 10) / 10,
      fatPct: fat.has(d) ? Math.round(fat.get(d).value * 10) / 10 : "",
      muscleKg: "",
      bmrKcal: "",
      note: "Samsung Health",
    });
    changed = true;
  }
  if (changed) state.measurements.sort((a, b) => a.date.localeCompare(b.date));
  return changed;
}

// Heart-rate summary for recent sessions, over the Nogro session window (the watch may run longer or not at all).
async function healthFillSessions() {
  const H = healthPlugin();
  let changed = false;
  const now = Date.now();
  for (const h of state.history.slice(-8)) {
    if (h.hr || h.hrFinal) continue;
    const t0 = new Date(h.startedAt);
    const t1 = new Date(t0.getTime() + (Number(h.durationMin) || 60) * 60000);
    if (t1.getTime() > now) continue;
    const r = await H.readSamples({ dataType: "heartRate", startDate: t0.toISOString(), endDate: t1.toISOString(), limit: 20000 });
    const sum = hrSummary(r.samples);
    if (sum) h.hr = sum;
    // Watch data can arrive late: retry for 3 days, then stop asking.
    else if (now - t1.getTime() > 3 * 86400000) h.hrFinal = true;
    else continue;
    changed = true;
  }
  return changed;
}

let healthBusy = false;
async function healthRefresh() {
  if (healthBusy || !healthOn()) return;
  healthBusy = true;
  try {
    const a = await healthImportBody();
    const b = await healthFillSessions();
    if (a || b) {
      save();
      if (view !== "workout" && view !== "finish") render();
    }
  } catch {
    /* Health Connect unavailable or access revoked: stay silent */
  } finally {
    healthBusy = false;
  }
}

async function healthEnable() {
  const H = healthPlugin();
  const st = await H.requestAuthorization({ read: ["weight", "bodyFat", "heartRate"], write: [] });
  if (!st.readAuthorized?.includes("weight")) return alert("Autorisation Santé refusée : l'import reste désactivé.");
  localStorage.setItem(HEALTH_KEY, JSON.stringify({ on: true }));
  render();
  healthRefresh();
}

async function healthTest(out) {
  const H = healthPlugin();
  const log = (t) => (out.textContent += `${t}\n`);
  out.textContent = "";
  try {
    const av = await H.isAvailable();
    log(`Disponibilité : ${JSON.stringify(av)}`);
    if (!av.available) return;
    const st = await H.requestAuthorization({ read: ["weight", "bodyFat", "heartRate", "workouts"], write: [] });
    log(`Autorisations : ${JSON.stringify(st)}`);
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 3600 * 1000);
    const range = { startDate: start.toISOString(), endDate: end.toISOString() };
    const w = await H.readSamples({ dataType: "weight", ...range, limit: 5 });
    log(`Poids (5 derniers) : ${JSON.stringify(w.samples)}`);
    const f = await H.readSamples({ dataType: "bodyFat", ...range, limit: 3 });
    log(`Graisse : ${JSON.stringify(f.samples)}`);
    // On Android the first page holds the OLDEST workouts of the window: follow the anchor to the end, then keep the newest.
    let wks = [];
    let anchor;
    for (let i = 0; i < 10; i++) {
      const page = await H.queryWorkouts({ ...range, limit: 50, ...(anchor ? { anchor } : {}) });
      wks = wks.concat(page.workouts || []);
      anchor = page.anchor;
      if (!anchor) break;
    }
    wks.sort((x, y) => y.startDate.localeCompare(x.startDate));
    log(`Séances de la montre (30 j) : ${wks.length}, les 6 plus récentes :`);
    for (const x of wks.slice(0, 6)) log(`- ${x.workoutType} ${x.startDate.slice(0, 16)} (${Math.round(x.duration / 60)} min)`);
    log("BPM pendant les 4 dernières séances Nogro :");
    for (const h of state.history.slice(-4)) {
      const t0 = new Date(h.startedAt);
      const t1 = new Date(t0.getTime() + (Number(h.durationMin) || 60) * 60000);
      const r = await H.readSamples({ dataType: "heartRate", startDate: t0.toISOString(), endDate: t1.toISOString(), limit: 20000 });
      const v = r.samples.map((q) => q.value);
      const stat = v.length ? `${v.length} mesures, min ${Math.min(...v)}, moy ${Math.round(v.reduce((m, n) => m + n, 0) / v.length)}, max ${Math.max(...v)}` : "aucune mesure";
      log(`- ${h.startedAt.slice(0, 16)} (${h.durationMin} min) ${h.name}: ${stat}`);
    }
    const hr = await H.readSamples({ dataType: "heartRate", startDate: new Date(end.getTime() - 24 * 3600 * 1000).toISOString(), endDate: end.toISOString(), limit: 5 });
    log(`BPM (24 h, 5 mesures) : ${JSON.stringify(hr.samples)}`);
  } catch (err) {
    log(`Erreur : ${err.message || err}`);
  }
}

let profOpen = new Set();
function profSec(key, title, sub, inner) {
  return `<details class="card acc" data-sec="${key}" ${profOpen.has(key) ? "open" : ""}><summary><span class="grow"><b>${title}</b><small>${sub}</small></span><span class="chev">›</span></summary><div class="acc-body">${inner}</div></details>`;
}

function viewSettings() {
  const p = state.profile;
  const F = 'form="profile-form"';
  const field = (name, label, placeholder, area = false) =>
    `<label>${label}</label>` +
    (area
      ? `<textarea ${F} name="${name}" placeholder="${placeholder}">${esc(p[name])}</textarea>`
      : `<input ${F} name="${name}" placeholder="${placeholder}" value="${esc(p[name])}">`);
  const save = `<button type="submit" ${F} class="primary block">Enregistrer</button>`;
  const profil = `
      ${field("goals", "Objectifs", "Ex. prise de force, hypertrophie haut du corps", true)}
      ${field("level", "Niveau / expérience", "Ex. 3 ans de muscu, DC 90 kg")}
      ${field("schedule", "Fréquence", "Ex. 4 séances / semaine, 1 h max")}
      ${field("equipment", "Matériel", "Ex. salle complète")}
      ${field("constraints", "Contraintes / blessures", "Ex. épaule gauche fragile", true)}
      ${field("heightCm", "Taille (cm)", "180")}
      ${save}`;
  const coach = `
      <label>IA coach</label>
      <select ${F} name="coach">${Object.entries(COACHES)
        .map(([k, c]) => `<option value="${k}" ${k === (p.coach || "claude") ? "selected" : ""}>${c.label}</option>`)
        .join("")}</select>
      <label>Mémoire long terme du coach (un point par ligne)</label>
      <textarea ${F} name="coachMemory" style="min-height:160px" placeholder="Mise à jour par le coach à chaque import de plan">${esc(state.coachMemory.join("\n"))}</textarea>
      ${save}
      <h2 style="margin-top:18px">Coach automatique</h2>

      <p class="muted">Tes séances et tes repas sont envoyés au dépôt de données par la synchro, et le coach de 21 h les analyse et prépare la suite. Plus de copier-coller : les boutons « compte rendu », « importer un plan » et « nouvelles idées » disparaissent.</p>
      ${
        syncEnabled()
          ? `<p class="note">${autoCoach() ? "Option activée : les boutons de copier-coller sont retirés." : "Option désactivée : tu gardes le copier-coller."}</p><button class="${autoCoach() ? "" : "primary "}block" data-action="auto-toggle">${autoCoach() ? "Revenir au copier-coller" : "Envoyer mes comptes rendus au coach du soir"}</button>`
          : `<p class="note">Configure d'abord la synchro GitHub (section « Synchro et santé ») : sans elle, rien n'arrive au coach.</p>`
      }
    `;
  const np = notifyPlugin();
  const app = `
      ${
        np
          ? `<label>Rappel du soir</label><p class="muted">Une notification chaque soir à 21 h 20, une fois le coach passé.</p><button class="${notifyOn() ? "" : "primary "}block" data-action="${notifyOn() ? "notify-off" : "notify-on"}">${notifyOn() ? "Désactiver le rappel" : "Activer le rappel du soir"}</button>`
          : ""
      }
      <label>Bips (fin de repos, chrono)</label>
      <select ${F} name="sound">
        <option value="on" ${p.sound !== "off" ? "selected" : ""}>Activés</option>
        <option value="off" ${p.sound === "off" ? "selected" : ""}>Désactivés</option>
      </select>
      ${save}`;
  const syncHtml = `    <form data-form="sync">
      <p class="muted">Copie les séances, le profil et le plan dans un repo <strong>privé</strong> après chaque changement.
        Token : GitHub → Settings → Developer settings → Fine-grained tokens. Accès au seul repo de données,
        permission <em>Contents : Read and write</em>.</p>
      <div class="row">
        <div><label>Owner</label><input name="owner" value="${esc(sync.owner)}" placeholder="ton-user" autocapitalize="off"></div>
        <div><label>Repo</label><input name="repo" value="${esc(sync.repo)}" placeholder="nogro-data" autocapitalize="off"></div>
      </div>
      <label>Fichier</label>
      <input name="path" value="${esc(sync.path)}" autocapitalize="off">
      <label>Token</label>
      <input name="token" type="password" value="${esc(sync.token)}" placeholder="github_pat_…" autocomplete="off">
      <button type="submit" class="primary block">Enregistrer & synchroniser</button>
      <p id="sync-status" class="muted">${esc(syncStatusText())}</p>
    </form>
`;
  const healthHtml = `
            
            <p class="muted">Importe automatiquement ton poids et ta masse grasse (Samsung Health), et résume pour le coach tes BPM pendant chaque séance (moyenne, maximum, temps par tranche). Lecture seule.</p>
            ${
              healthOn()
                ? `<p class="note">Import automatique activé.</p><button class="block" data-action="health-off">Désactiver l'import</button>`
                : `<button class="primary block" data-action="health-on">Activer l'import automatique</button>`
            }
            <button class="block" data-action="health-test">Tester la lecture (détails)</button>
            <pre id="health-out" class="muted" style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px"></pre>
          `;
  const backupHtml = `    <div>
      <p class="muted">Export JSON sans le token. La séance en cours n'est jamais synchronisée.</p>
      <button class="block" data-action="export">Exporter (JSON)</button>
      <label class="btn block" style="color:var(--text);font-size:16px;margin-top:8px">Importer une sauvegarde
        <input type="file" accept="application/json,.json" data-action="import-backup" hidden>
      </label>
    </div>`;
  const syncOk = syncEnabled();
  const hp = healthPlugin();
  const syncSub = `GitHub : ${syncOk ? "connecté" : "non configuré"}${hp ? ` · Health Connect : ${healthOn() ? "actif" : "inactif"}` : ""}`;
  return `
    <div class="eyebrow">Envoyé au coach dans chaque compte rendu</div>
    <h1 class="lead" style="margin-bottom:10px">Profil</h1>
    <form id="profile-form" data-form="profile"></form>
    ${profSec("profil", "Mon profil", "Objectifs, niveau, matériel, contraintes", profil)}
    ${profSec("coach", "Coach", `Coach automatique : ${autoCoach() ? "activé" : "désactivé"} · IA · mémoire`, coach)}
    ${profSec("sync", "Synchro et santé", syncSub, `<h2>Synchro GitHub</h2>${syncHtml}${hp ? `<h2 style="margin-top:18px">Santé (Health Connect)</h2>${healthHtml}` : ""}`)}
    ${profSec("backup", "Sauvegarde", "Exporter ou importer un fichier", backupHtml)}
    ${profSec("app", "Application", notifyPlugin() ? "Bips de repos, rappel du soir" : "Bips de repos", app)}`;
}

function render() {
  const views = {
    home: viewHome,
    workout: viewWorkout,
    finish: viewFinish,
    report: () => viewReport(viewArg),
    import: viewImport,
    importCheck: viewImportCheck,
    history: viewHistory,
    session: () => viewSession(viewArg),
    settings: viewSettings,
    body: viewBody,
    exercise: () => viewExercise(viewArg),
    food: viewFood,
    foodPrompt: viewFoodPrompt,
    foodQuiz: viewFoodQuiz,
  };
  $("#app").innerHTML = (views[view] || viewHome)() + navBar();
}

document.addEventListener("pointermove", chartHover);
// Show known exercises as soon as the "add exercise" box gets focus.
document.addEventListener("focusin", (ev) => {
  if (ev.target.id === "ex-add") $("#ex-suggest").innerHTML = exSuggestions(ev.target.value);
});
document.addEventListener("pointerdown", chartHover);

// ---------- events ----------

document.addEventListener("click", async (ev) => {
  const t = ev.target.closest("[data-action]");
  if (!t || t.tagName === "INPUT") return;
  // Any tap unlocks audio (browsers block sound until a user gesture).
  if (soundOn()) audio();
  const ex = Number(t.dataset.ex);
  const set = Number(t.dataset.set);
  const a = state.active;

  switch (t.dataset.action) {
    case "go":
      return go(t.dataset.view, t.dataset.id ?? null);
    case "start-plan":
      return startWorkout(true);
    case "start-free":
      return startWorkout(false);
    case "toggle-set": {
      const s = a.exercises[ex].sets[set];
      s.done = !s.done;
      wkFocus = ex; // stay on this exercise, so the last green set is seen before moving on
      save();
      render();
      if (s.done) startRest(Number(a.exercises[ex].restS) || REST_DEFAULT_S);
      return;
    }
    case "ex-move": {
      const to = ex + Number(t.dataset.dir);
      if (to < 0 || to >= a.exercises.length) return;
      const f = wkIdx(a);
      [a.exercises[ex], a.exercises[to]] = [a.exercises[to], a.exercises[ex]];
      wkFocus = f === ex ? to : f === to ? ex : f;
      // Keep a running stopwatch on the same exercise.
      if (work) work.ex = work.ex === ex ? to : work.ex === to ? ex : work.ex;
      save();
      return render();
    }
    case "add-ex-name":
      return addExercise(t.dataset.name);
    case "add-set": {
      const sets = a.exercises[ex].sets;
      const last = sets.at(-1);
      sets.push({ kg: last?.kg ?? "", reps: last?.reps ?? "", rpe: "", done: false });
      save();
      return render();
    }
    case "del-set":
      if (a.exercises[ex].sets.length > 1) a.exercises[ex].sets.pop();
      save();
      return render();
    case "del-ex":
      if (!confirm(`Supprimer ${a.exercises[ex].name} ?`)) return;
      const f = wkIdx(a);
      a.exercises.splice(ex, 1);
      wkFocus = Math.max(0, Math.min(f - (ex < f ? 1 : 0), a.exercises.length - 1));
      wkSheet = null;
      save();
      return render();
    case "discard":
      if (!confirm("Abandonner la séance ? Rien ne sera enregistré.")) return;
      state.active = null;
      work = null;
      wkFocus = null;
      save();
      stopRest();
      releaseWakeLock();
      return go("home");
    case "rest-add": {
      rest.endAt += Number(t.dataset.s) * 1000;
      rest.buzzed = rest.endAt <= Date.now();
      cancelBeeps();
      const left = (rest.endAt - Date.now()) / 1000;
      if (left > 0) scheduleCountdown(left);
      return tickBar();
    }
    case "notify-on":
      return notifySchedule().then((ok) => {
        if (ok) localStorage.setItem(NOTIFY_KEY, "1");
        else alert("Notification refusée : autorise-les dans les réglages Android de Nogro.");
        render();
      });
    case "notify-off":
      localStorage.removeItem(NOTIFY_KEY);
      notifyPlugin()?.cancel({ notifications: [{ id: 21 }] });
      return render();
    case "barcode-open":
      barSheet = { status: "input", code: "" };
      return render();
    case "barcode-close":
      barSheet = null;
      return render();
    case "barcode-scan":
      return barScan();
    case "barcode-text":
      barSheet = null;
      mealTextOpen = true;
      return render();
    case "food-tab":
      foodTab = t.dataset.tab;
      render();
      return window.scrollTo(0, 0);
    case "idea-filter":
      ideaFilter = t.dataset.f;
      return render();
    case "meal-text-toggle":
      mealTextOpen = !mealTextOpen;
      return render();
    case "coach-toggle":
      coachOpen = !coachOpen;
      return render();
    case "wk-focus":
      wkFocus = ex;
      wkSheet = null;
      render();
      return window.scrollTo(0, 0);
    case "wk-list":
      wkSheet = "list";
      return render();
    case "wk-menu":
      wkSheet = "menu";
      return render();
    case "prof-noop":
      return;
    case "body-sheet":
      bodySheet = !bodySheet;
      return render();
    case "wk-close":
      wkSheet = null;
      return render();
    case "rest-set": {
      const x = a.exercises[ex];
      x.restS = Math.max(15, (Number(x.restS) || REST_DEFAULT_S) + Number(t.dataset.s));
      save();
      return render();
    }
    case "work-start":
      wkSheet = null;
      return startWork(ex);
    case "work-stop":
      return stopWork(true);
    case "work-cancel":
      return stopWork(false);
    case "rest-stop":
      return stopRest();
    case "copy-report": {
      const ok = await copy(reportText(t.dataset.id));
      t.textContent = ok ? "Copié ✓" : "Échec : sélectionne le texte à la main";
      return;
    }
    case "share-report": {
      // Call share() before any await: Android drops the user gesture otherwise.
      navigator.share({ text: reportText(t.dataset.id) }).catch((err) => {
        if (err.name !== "AbortError") t.textContent = "Partage impossible : utilise Copier";
      });
      return;
    }
    case "paste":
      try {
        document.querySelector("[name=text]").value = await navigator.clipboard.readText();
      } catch {
        $("#import-error").textContent = "Accès au presse-papier refusé : colle à la main (appui long).";
      }
      return;
    case "meal-fav": {
      const m = state.meals.find((x) => x.id === t.dataset.id);
      m.fav = !m.fav;
      save();
      return render();
    }
    case "meal-del":
      state.meals = state.meals.filter((x) => x.id !== t.dataset.id);
      save();
      return render();
    case "shop-toggle":
      state.shopping[Number(t.dataset.i)].done = !state.shopping[Number(t.dataset.i)].done;
      save();
      return render();
    case "shop-clear":
      state.shopping = state.shopping.filter((x) => !x.done);
      save();
      return render();
    case "copy-food": {
      const ok = await copy(buildFoodPrompt(document.querySelector("[name=craving]")?.value || ""));
      t.textContent = ok ? "Copié ✓" : "Échec : sélectionne le texte à la main";
      return;
    }
    case "quiz-start":
      return go("foodQuiz", { i: 0 });
    case "quiz-pick": {
      const q = QUIZ[viewArg.i];
      const ans = state.foodProfile.answers;
      if (q.type === "multi") {
        const cur = ans[q.id] || [];
        ans[q.id] = cur.includes(t.dataset.o) ? cur.filter((x) => x !== t.dataset.o) : [...cur, t.dataset.o];
      } else {
        ans[q.id] = ans[q.id] === t.dataset.o ? "" : t.dataset.o;
      }
      save();
      return render();
    }
    case "quiz-prev":
      return go("foodQuiz", { i: viewArg.i - 1 });
    case "quiz-next":
      return viewArg.i + 1 < QUIZ.length ? go("foodQuiz", { i: viewArg.i + 1 }) : finishQuiz();
    case "log-del": {
      if (!confirm("Supprimer ce repas du journal ?")) return;
      state.mealLog = state.mealLog.filter((e) => e.id !== t.dataset.id);
      state.deleted.push(t.dataset.id);
      delete photoStore[t.dataset.id];
      savePhotoStore();
      save();
      return render();
    }
    case "auto-toggle":
      if (localStorage.getItem(AUTO_KEY) === "1") localStorage.removeItem(AUTO_KEY);
      else localStorage.setItem(AUTO_KEY, "1");
      return render();
    case "health-on":
      return healthEnable();
    case "health-off":
      localStorage.removeItem(HEALTH_KEY);
      return render();
    case "health-test":
      return healthTest($("#health-out"));
    case "rpe-help":
      return showRpeHelp();
    case "rpe-close":
      return $("#rpe-dialog").close();
    case "suspect":
      pendingImport.suspects[Number(t.dataset.i)].use = t.dataset.use === "1";
      return render();
    case "import-confirm":
      return applyImport(pendingImport);
    case "import-cancel":
      pendingImport = null;
      return go("import");
    case "hist-mode":
      historyMode = t.dataset.mode;
      try {
        localStorage.setItem("nogro.historyMode", historyMode);
      } catch {
        /* per-device preference only */
      }
      return render();
    case "cal-month":
      calMonth = addMonths(calMonth, Number(t.dataset.d));
      return render();
    case "radar-days":
      radarDays = Number(t.dataset.days);
      return render();
    case "ex-info":
      return go("exercise", { name: t.dataset.name, back: view, search: false, scroll: window.scrollY });
    case "ex-search":
      viewArg = { ...viewArg, search: true };
      return render();
    case "link-ex":
      state.exerciseLinks[viewArg.name.trim().toLowerCase()] = t.dataset.id;
      save();
      viewArg = { ...viewArg, search: false };
      return render();
    case "ex-back": {
      const y = viewArg.scroll || 0;
      go(viewArg.back || "home");
      return window.scrollTo(0, y);
    }
    case "del-measure":
      if (!confirm("Supprimer cette mesure ?")) return;
      state.measurements = state.measurements.filter((m) => m.id !== t.dataset.id);
      state.deleted.push(t.dataset.id);
      save();
      return render();
    case "del-session":
      if (!confirm("Supprimer définitivement cette séance ?")) return;
      state.history = state.history.filter((h) => h.id !== t.dataset.id);
      state.deleted.push(t.dataset.id);
      save();
      return go("history");
    case "export":
      return download(`nogro-backup-${isoDay(new Date().toISOString())}.json`, JSON.stringify(state, null, 2));
  }
});

document.addEventListener("input", (ev) => {
  const t = ev.target;
  if (t.id === "ex-add") {
    $("#ex-suggest").innerHTML = exSuggestions(t.value);
    return;
  }
  if (t.id === "exdb-q") {
    $("#exdb-results").innerHTML = exdbResults(t.value);
    return;
  }
  if (t.dataset.quiz) {
    state.foodProfile.answers[t.dataset.quiz] = t.value;
    return save();
  }
  if (t.dataset.quizExtra) {
    state.foodProfile.answers[`${t.dataset.quizExtra}_more`] = t.value;
    return save();
  }
  const field = t.dataset.field;
  if (!field || !state.active) return;
  if (field === "name") state.active.name = t.value;
  else if (field === "comment") state.active.exercises[Number(t.dataset.ex)].comment = t.value;
  else if (field === "restS") state.active.exercises[Number(t.dataset.ex)].restS = num(t.value);
  else state.active.exercises[Number(t.dataset.ex)].sets[Number(t.dataset.set)][field] = num(t.value);
  save();
});

document.addEventListener("change", (ev) => {
  const t = ev.target;
  if (t.dataset.action === "meal-photo") {
    const file = t.files[0];
    t.value = "";
    return addMealPhoto(file);
  }
  if (t.dataset.action !== "import-backup" || !t.files[0]) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!Array.isArray(data.history)) throw new Error("champ 'history' absent");
      if (!confirm(`Remplacer toutes les données par cette sauvegarde (${data.history.length} séances) ?`)) return;
      state = normalize(data);
      save();
      go("home");
    } catch (err) {
      alert(`Sauvegarde invalide : ${err.message}`);
    }
  };
  reader.readAsText(t.files[0]);
});

document.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const f = ev.target;
  switch (f.dataset.form) {
    case "add-ex":
      return addExercise(f.exName.value);
    case "finish":
      return finishWorkout(f);
    case "import":
      try {
        const obj = extractJson(f.text.value);
        if (isBackup(obj)) {
          const n = obj.history.length;
          if (!confirm(`C'est une sauvegarde complète (${n} séances, profil, mesures). Remplacer toutes les données ?`)) return;
          state = normalize(obj);
          save();
          return go("home");
        }
        const { plan, memory } = parsePlan(obj);
        const suspects = checkPlanNames(plan);
        if (!suspects.length) return applyImport({ plan, memory });
        pendingImport = { plan, memory, suspects };
        go("importCheck");
      } catch (err) {
        $("#import-error").textContent = err.message;
      }
      return;
    case "profile":
      state.profile = Object.fromEntries(Object.keys(defaultState().profile).map((k) => [k, f[k].value.trim()]));
      state.coachMemory = f.coachMemory.value.split("\n").map((m) => m.trim()).filter(Boolean);
      save();
      return go("home");
    case "barcode-lookup": {
      const code = f.code.value.replace(/\D/g, "");
      if (code.length < 6) return;
      return barLookup(code);
    }
    case "barcode-add": {
      const p = barSheet?.product;
      if (!p) return;
      const g = Number(String(f.grams.value).replace(",", "."));
      if (!(g > 0)) return;
      const k = g / 100;
      const now = new Date();
      state.mealLog.push({
        id: `f${now.getTime().toString(36)}`,
        date: localDay(now),
        time: now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
        createdAt: now.toISOString(),
        note: `${p.name} ${g} g`,
        photo: "",
        uploaded: true,
        // Already estimated from the label: the coach only analyses entries without est.
        est: {
          name: p.name.split(" · ")[0],
          kcal: Math.round(p.per100.kcal * k),
          protein: Math.round(p.per100.protein * k),
          carbs: Math.round(p.per100.carbs * k),
          fat: Math.round(p.per100.fat * k),
          comment: `Code-barres ${barSheet.code}, ${g} g (Open Food Facts)`,
        },
      });
      barSheet = null;
      save();
      render();
      return scheduleSync(0);
    }
    case "shop-add": {
      const v = f.item.value.trim();
      if (!v) return;
      state.shopping.push({ text: v, done: false });
      save();
      render();
      return $("#shop-item")?.focus();
    }
    case "meal-text": {
      const text = f.text.value.trim();
      if (!text) return;
      mealTextOpen = false;
      const now = new Date();
      state.mealLog.push({
        id: `f${now.getTime().toString(36)}`,
        date: localDay(now),
        time: now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }),
        createdAt: now.toISOString(),
        note: text,
        photo: "", // text-only entry: nothing to upload, the coach estimates from the description
        uploaded: true,
      });
      save();
      render();
      return scheduleSync(0);
    }
    case "food-prefs":
      state.food = Object.fromEntries(Object.keys(defaultState().food).map((k) => [k, f[k].value.trim()]));
      save();
      return go("foodPrompt");
    case "food-import":
      try {
        importMeals(extractJson(f.text.value));
        save();
        go("food");
      } catch (err) {
        $("#food-error").textContent = err.message;
      }
      return;
    case "measure": {
      const m = {
        id: `m${Date.now().toString(36)}`,
        date: f.date.value || isoDay(new Date().toISOString()),
        weightKg: num(f.weightKg.value),
        fatPct: num(f.fatPct.value),
        muscleKg: num(f.muscleKg.value),
        bmrKcal: num(f.bmrKcal.value),
        note: f.note.value.trim(),
      };
      if (m.weightKg === "" && m.fatPct === "" && m.muscleKg === "") return;
      state.measurements.push(m);
      state.measurements.sort((a, b) => a.date.localeCompare(b.date));
      bodySheet = false;
      save();
      return render();
    }
    case "sync":
      for (const k of ["owner", "repo", "path", "token"]) sync[k] = f[k].value.trim();
      sync.path ||= "nogro-data.json";
      sync.status = "";
      saveSync();
      return runSync();
  }
});

// The Android shell (Capacitor) ships its files, so only a normal browser needs the service worker.
const isNative = Boolean(window.Capacitor?.isNativePlatform?.());

if ("serviceWorker" in navigator && !isNative) {
  // Reload once when a new deploy takes control, so the phone never runs a stale version.
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => hadController && location.reload());
  navigator.serviceWorker.register("sw.js").then((reg) => {
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && reg.update());
  });
}

render();
runSync();
healthRefresh();
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && healthRefresh());

// Remember which Profil sections are open across re-renders.
document.addEventListener(
  "toggle",
  (ev) => {
    const d = ev.target;
    if (d?.matches?.("details.acc[data-sec]")) d.open ? profOpen.add(d.dataset.sec) : profOpen.delete(d.dataset.sec);
  },
  true
);

// Barcode sheet: update the estimate while the quantity is typed.
document.addEventListener("input", (ev) => {
  if (ev.target?.id === "bar-grams" && barSheet?.product) {
    const el = $("#bar-preview");
    if (el) el.textContent = barPreview(barSheet.product, ev.target.value);
  }
});

// ---------- Evening reminder (Android shell only): a daily local notification after the coach's 21:00 run ----------
const NOTIFY_KEY = "nogro.notify";
const notifyPlugin = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.LocalNotifications : null);
const notifyOn = () => localStorage.getItem(NOTIFY_KEY) === "1";

async function notifySchedule() {
  const ln = notifyPlugin();
  if (!ln) return false;
  const perm = await ln.requestPermissions();
  if (perm.display !== "granted") return false;
  await ln.cancel({ notifications: [{ id: 21 }] });
  await ln.schedule({
    notifications: [
      {
        id: 21,
        title: "Nogro",
        body: "Le coach a fait son bilan : repas analysés, plan à jour.",
        schedule: { on: { hour: 21, minute: 20 }, allowWhileIdle: true },
      },
    ],
  });
  return true;
}
if (notifyOn() && notifyPlugin()) notifySchedule().catch(() => {});

// ---------- Home screen widget (Android shell only): each button opens a way to log a meal ----------
const quickAddPlugin = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.QuickAdd : null);

async function quickPhoto(qa, path) {
  if (!path) return; // cancelled
  try {
    const res = await fetch(window.Capacitor.convertFileSrc(path));
    await addMealPhoto(await res.blob());
  } finally {
    qa.clearPhoto();
  }
}

async function quickAdd(qa, action) {
  foodTab = "journal";
  mealTextOpen = action === "text";
  go("food");
  if (action === "text") {
    $('[data-form="meal-text"] textarea')?.focus();
    return qa.showKeyboard();
  }
  if (action === "scan") return barScan();
  if (action === "photo") return quickPhoto(qa, (await qa.takePhoto({})).path);
}

async function quickAddInit() {
  const qa = quickAddPlugin();
  if (!qa) return;
  const fail = (err) => alert(`Ajout rapide impossible : ${err.message}`);
  // A photo is left over when Android closed the app behind the camera: log it before listening to the widget.
  await qa
    .pendingPhoto({})
    .then((p) => quickPhoto(qa, p.path))
    .catch(fail);
  qa.addListener("quickAdd", ({ action }) => quickAdd(qa, action).catch(fail));
}
quickAddInit();
