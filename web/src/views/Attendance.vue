<script setup>
import { computed, onMounted, ref } from "vue";
import { api, session, myRole, currentUser, fmtDate, friendlyError } from "../api.js";

const sid = session.schoolId;
const role = myRole();
const date = ref(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }));
const tab = ref("students");
const loading = ref(true);
const rows = ref([]);
const staffRows = ref([]);
const corrections = ref([]);
const audits = ref([]);
const msg = ref("");
const canDecide = ["SCHOOL_ADMIN", "PRINCIPAL"].includes(role);
const classes = ref([]);
const classFilter = ref("");
const summary = computed(() => {
  const list = tab.value === "students" ? rows.value : staffRows.value;
  return {
    total: list.filter((r) => r.status !== "NOT_MARKED").length,
    present: list.filter((r) => r.status === "PRESENT").length,
    late: list.filter((r) => r.status === "LATE").length,
    absent: list.filter((r) => r.status === "ABSENT").length,
    flagged: list.filter((r) => r.reviewFlag).length,
  };
});
// Students register: class filter + name/admission search, arranged
// CLASS-WISE (Phase 80, shakir's ask): classes in natural order
// (1-A, 1-B, 2-A … 10-A), students A–Z inside each class, a header row
// per class and the class on every row — so the whole school reads like
// a paper register without touching the class filter. The summary cards
// above always count the FULL day.
const attQuery = ref("");
// Phase 161: count cards are filters. Click Present/Late/Absent/
// Flagged/Marked to see only those people (class-wise); click the
// same card again to clear. Works with class filter + search, and
// on the staff tab too.
const statusFilter = ref("");
function toggleStatusFilter(key) {
  statusFilter.value = statusFilter.value === key ? "" : key;
}
function matchStatus(r) {
  if (!statusFilter.value) return true;
  if (statusFilter.value === "MARKED") return r.status !== "NOT_MARKED";
  if (statusFilter.value === "FLAGGED") return !!r.reviewFlag;
  return r.status === statusFilter.value;
}
const visibleRows = computed(() => {
  let list = rows.value;
  if (classFilter.value) list = list.filter((r) => r.student?.classroomId === classFilter.value);
  list = list.filter(matchStatus);
  const q = attQuery.value.trim().toLowerCase();
  if (q) list = list.filter((r) => `${r.student?.fullName || ""} ${r.student?.admissionNo || ""}`.toLowerCase().includes(q));
  return list;
});
const visibleStaffRows = computed(() => staffRows.value.filter(matchStatus));
const groupedRows = computed(() => {
  const sortedClasses = [...classes.value].sort((a, b) => {
    const na = parseInt(a.name, 10);
    const nb = parseInt(b.name, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
    if (!Number.isNaN(na) && Number.isNaN(nb)) return -1;
    if (Number.isNaN(na) && !Number.isNaN(nb)) return 1;
    const byName = String(a.name).localeCompare(String(b.name));
    if (byName) return byName;
    return String(a.section || "").localeCompare(String(b.section || ""));
  });
  const rank = new Map(sortedClasses.map((c, i) => [c.id, i]));
  const labelOf = (cid) => {
    const c = classes.value.find((x) => x.id === cid);
    return c ? `${c.name}${c.section ? `-${c.section}` : ""}` : "";
  };
  const byClass = new Map();
  for (const r of visibleRows.value) {
    const cid = r.student?.classroomId || "";
    if (!byClass.has(cid)) byClass.set(cid, []);
    byClass.get(cid).push(r);
  }
  return [...byClass.entries()]
    .map(([cid, list]) => ({
      cid,
      label: labelOf(cid),
      rows: [...list].sort((a, b) => (a.student?.fullName || "").localeCompare(b.student?.fullName || "")),
    }))
    .sort((a, b) => (rank.get(a.cid) ?? 9999) - (rank.get(b.cid) ?? 9999));
});

async function load() {
  loading.value = true;
  try {
    const [a, b] = await Promise.all([
      api(`/schools/${sid}/attendance/students?date=${date.value}`),
      api(`/schools/${sid}/attendance/staff?date=${date.value}`),
    ]);
    rows.value = a.json.attendance || [];
    staffRows.value = b.json.attendance || [];
    // Phase 59: correction requests ki list (admin = saari,
    // teacher = sirf apni) — Approve/Reject yahi se hota hai.
    const co = await api(`/schools/${sid}/attendance/corrections`).catch(() => null);
    corrections.value = co?.json?.corrections || [];
    if (!classes.value.length) {
      const c = await api(`/schools/${sid}/classrooms`);
      classes.value = c.json.classrooms || [];
    }
    if (canDecide) {
      const au = await api(`/schools/${sid}/attendance/audit`);
      audits.value = (au.json.audit || []).slice(0, 10);
    }
  } finally {
    loading.value = false;
  }
}
onMounted(load);

const corrForm = ref({ entityId: "", reason: "", status: "" });
async function requestCorrection() {
  const r = await api(`/schools/${sid}/attendance/corrections`, {
    method: "POST",
    body: {
      entityType: "StudentAttendance",
      entityId: corrForm.value.entityId,
      reason: corrForm.value.reason,
      proposedChanges: { status: corrForm.value.status },
    },
  });
  msg.value = r.status === 201 ? "Correction requested. A principal/admin must approve it." : (friendlyError(r.json.error) || `Error ${r.status}`);
  corrForm.value = { entityId: "", reason: "", status: "" };
}
async function decide(id, decision) {
  const r = await api(`/schools/${sid}/attendance/corrections/${id}/decide`, { method: "POST", body: { decision } });
  msg.value = r.status === 200 ? `Request ${decision.toLowerCase()}.` : (friendlyError(r.json.error) || `Error ${r.status}`);
  load();
}
function fmt(t) {
  if (!t) return "—";
  return new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
}
function statusLabel(s) {
  return { NOT_MARKED: "Not marked", ON_LEAVE: "On leave", HALF_DAY: "Half day" }[s] || s;
}
function statusBadge(s) {
  return {
    PRESENT: "bg-green-100 text-green-700",
    LATE: "bg-amber-100 text-amber-700",
    ABSENT: "bg-red-100 text-red-700",
    ON_LEAVE: "bg-blue-100 text-blue-700",
    HALF_DAY: "bg-purple-100 text-purple-700",
  }[s] || "bg-slate-100 text-slate-600";
}
// Attendance history (Phase 75 + 159): student = class first, then
// only that class's students; teacher = select teacher. Whole class
// history downloads as CSV in one click.
const histMode = ref("student");
const histClassId = ref("");
const histStudents = ref([]);
const histStudentId = ref("");
const histTeachers = ref([]);
const histTeacherId = ref("");
const histFrom = ref("");
const histTo = ref("");
const hist = ref(null);
const histMsg = ref("");
const histClassStudents = computed(() =>
  histClassId.value ? histStudents.value.filter((x) => x.classroomId === histClassId.value) : []
);
const histPerson = computed(() => hist.value?.student || hist.value?.teacher || null);
onMounted(async () => {
  const [r, t] = await Promise.all([
    api(`/schools/${sid}/students`).catch(() => null),
    api(`/schools/${sid}/teachers`).catch(() => null),
  ]);
  histStudents.value = r?.json?.students || [];
  histTeachers.value = t?.json?.teachers || [];
});
function histSetMode(m) { histMode.value = m; hist.value = null; histMsg.value = ""; }
function histClassChanged() { histStudentId.value = ""; hist.value = null; histMsg.value = ""; }
function dayStr(d) { return d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); }
async function loadHist() {
  histMsg.value = "";
  hist.value = null;
  const q = new URLSearchParams();
  if (histFrom.value) q.set("from", histFrom.value);
  if (histTo.value) q.set("to", histTo.value);
  let path = "";
  if (histMode.value === "teacher") {
    if (!histTeacherId.value) { histMsg.value = "Select a teacher first."; return; }
    path = `/schools/${sid}/teachers/${histTeacherId.value}/attendance-history?${q}`;
  } else {
    if (!histClassId.value) { histMsg.value = "Select a class first."; return; }
    if (!histStudentId.value) { histMsg.value = "Select a student first."; return; }
    path = `/schools/${sid}/students/${histStudentId.value}/attendance-history?${q}`;
  }
  const r = await api(path);
  if (r.status !== 200) { histMsg.value = friendlyError(r.json?.error) || "History could not be loaded."; return; }
  hist.value = r.json;
  histFrom.value = r.json.from;
  histTo.value = r.json.to;
}
async function downloadClassHist() {
  histMsg.value = "";
  if (!histClassId.value) { histMsg.value = "Select a class first."; return; }
  const q = new URLSearchParams();
  if (histFrom.value) q.set("from", histFrom.value);
  if (histTo.value) q.set("to", histTo.value);
  const res = await fetch(`/schools/${sid}/classrooms/${histClassId.value}/attendance-history.csv?${q}`, {
    headers: { authorization: `Bearer ${session.accessToken}`, "x-school-id": sid },
  }).catch(() => null);
  if (!res?.ok) { histMsg.value = "Class history could not be downloaded."; return; }
  const c = classes.value.find((x) => x.id === histClassId.value);
  const label = c ? `${c.name}${c.section ? "-" + c.section : ""}` : "class";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await res.blob());
  a.download = `class-${label}-attendance-history.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function histQuick(kind) {
  const now = new Date();
  histTo.value = dayStr(now);
  if (kind === "month") {
    const d = new Date(now.getFullYear(), now.getMonth(), 1);
    histFrom.value = d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  } else if (kind === "3m") {
    const d = new Date(now); d.setMonth(d.getMonth() - 3);
    histFrom.value = dayStr(d);
  } else {
    const d = new Date(now); d.setFullYear(d.getFullYear() - 1);
    histFrom.value = dayStr(d);
  }
  loadHist();
}
function monthLabel(m) {
  return new Date(`${m}-02T00:00:00`).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}
</script>

<template>
  <div>
    <h1 class="text-2xl font-extrabold mb-3">Attendance register</h1>
    <p v-if="msg" class="card mb-3 !py-2 text-sm">{{ msg }}</p>
    <div class="flex flex-wrap gap-2 items-center mb-4">
      <input type="date" v-model="date" class="input !w-auto" @change="load" />
      <button class="btn" :class="tab === 'students' ? 'btn-primary' : 'btn-ghost'" @click="tab = 'students'">Students<span v-if="!loading"> ({{ rows.length }})</span></button>
      <button class="btn" :class="tab === 'staff' ? 'btn-primary' : 'btn-ghost'" @click="tab = 'staff'">Staff<span v-if="!loading"> ({{ staffRows.length }})</span></button>
      <button class="btn btn-ghost" @click="load">Refresh</button>
      <select v-if="tab === 'students'" v-model="classFilter" class="input !w-auto">
        <option value="">All classes</option>
        <option v-for="c in classes" :key="c.id" :value="c.id">Class {{ c.name }}<span v-if="c.section">-{{ c.section }}</span></option>
      </select>
      <input v-if="tab === 'students'" v-model="attQuery" class="input flex-1 min-w-[180px]" placeholder="Search student by name or admission no…" />
    </div>

    <div class="grid grid-cols-2 md:grid-cols-5 gap-3 mb-2">
      <button type="button" class="card !py-3 text-center cursor-pointer transition" :class="statusFilter === 'MARKED' ? '!ring-2 !ring-slate-700 bg-slate-50' : ''" @click="toggleStatusFilter('MARKED')"><div class="text-xl font-extrabold">{{ loading ? "…" : summary.total }}</div><div class="text-[11px] font-semibold text-slate-500">MARKED</div></button>
      <button type="button" class="card !py-3 text-center cursor-pointer transition" :class="statusFilter === 'PRESENT' ? '!ring-2 !ring-emerald-600 bg-emerald-50' : ''" @click="toggleStatusFilter('PRESENT')"><div class="text-xl font-extrabold text-emerald-600">{{ loading ? "…" : summary.present }}</div><div class="text-[11px] font-semibold text-slate-500">PRESENT</div></button>
      <button type="button" class="card !py-3 text-center cursor-pointer transition" :class="statusFilter === 'LATE' ? '!ring-2 !ring-amber-500 bg-amber-50' : ''" @click="toggleStatusFilter('LATE')"><div class="text-xl font-extrabold text-amber-600">{{ loading ? "…" : summary.late }}</div><div class="text-[11px] font-semibold text-slate-500">LATE</div></button>
      <button type="button" class="card !py-3 text-center cursor-pointer transition" :class="statusFilter === 'ABSENT' ? '!ring-2 !ring-rose-600 bg-rose-50' : ''" @click="toggleStatusFilter('ABSENT')"><div class="text-xl font-extrabold text-rose-600">{{ loading ? "…" : summary.absent }}</div><div class="text-[11px] font-semibold text-slate-500">ABSENT</div></button>
      <button type="button" class="card !py-3 text-center cursor-pointer transition" :class="statusFilter === 'FLAGGED' ? '!ring-2 !ring-orange-500 bg-orange-50' : ''" @click="toggleStatusFilter('FLAGGED')"><div class="text-xl font-extrabold text-orange-500">{{ loading ? "…" : summary.flagged }}</div><div class="text-[11px] font-semibold text-slate-500">FLAGGED ⚠</div></button>
    </div>
    <p class="text-xs text-slate-400 mb-4">
      <template v-if="statusFilter">Showing only {{ statusFilter.toLowerCase() }} — <button type="button" class="font-bold text-brand-700 underline" @click="statusFilter = ''">Show all</button></template>
      <template v-else>Tap a card above to see only those students.</template>
    </p>

    <div v-if="tab === 'students'" class="card !p-0 overflow-x-auto">
      <table class="w-full text-sm mtable">
        <thead><tr class="text-left text-slate-500 border-b"><th class="p-3">Student</th><th class="p-3">Status</th><th class="p-3">Entry</th><th class="p-3">Exit</th><th class="p-3">Flags</th></tr></thead>
        <tbody>
          <template v-for="g in groupedRows" :key="g.cid || 'noclass'">
            <tr class="bg-slate-50 border-b">
              <td colspan="5" class="p-3 font-bold text-slate-700">Class {{ g.label || "— (no class)" }}<span class="text-slate-400 font-medium text-xs ml-2">{{ g.rows.length }} students · {{ g.rows.filter((x) => x.status === "PRESENT").length }} present · {{ g.rows.filter((x) => x.status === "LATE").length }} late</span></td>
            </tr>
            <tr v-for="r in g.rows" :key="r.id || r.studentId" class="border-b last:border-0">
              <td class="p-3 font-medium">{{ r.student?.fullName }} <span class="text-slate-400">({{ r.student?.admissionNo }})</span><span v-if="g.label" class="chip bg-sky-50 text-sky-700 text-xs ml-1.5">{{ g.label }}</span></td>
              <td class="p-3"><span class="badge" :class="statusBadge(r.status)">{{ statusLabel(r.status) }}</span></td>
              <td class="p-3">{{ fmt(r.entryAt) }}</td><td class="p-3">{{ fmt(r.exitAt) }}</td>
              <td class="p-3 text-amber-600">{{ r.reviewFlag || "" }}</td>
            </tr>
          </template>
          <tr v-if="loading"><td class="p-3 text-slate-500 animate-pulse" colspan="5">Loading attendance…</td></tr>
          <tr v-else-if="!rows.length"><td class="p-3 text-slate-500" colspan="5">No students in this school yet.</td></tr>
          <tr v-else-if="!visibleRows.length"><td class="p-3 text-slate-500" colspan="5">No students match this filter.</td></tr>
        </tbody>
      </table>
    </div>

    <div v-if="tab === 'staff'" class="card !p-0 overflow-x-auto">
      <table class="w-full text-sm mtable">
        <thead><tr class="text-left text-slate-500 border-b"><th class="p-3">Staff</th><th class="p-3">Status</th><th class="p-3">Check-in</th><th class="p-3">Check-out</th><th class="p-3">Flags</th></tr></thead>
        <tbody>
          <tr v-for="r in visibleStaffRows" :key="r.id" class="border-b last:border-0">
            <td class="p-3 font-medium">{{ r.teacherProfile?.displayName }}</td>
            <td class="p-3"><span class="badge" :class="statusBadge(r.status)">{{ r.status }}</span></td>
            <td class="p-3">{{ fmt(r.checkInAt) }}</td><td class="p-3">{{ fmt(r.checkOutAt) }}</td>
            <td class="p-3 text-amber-600">{{ r.reviewFlag || "" }}</td>
          </tr>
          <tr v-if="loading"><td class="p-3 text-slate-500 animate-pulse" colspan="5">Loading attendance…</td></tr>
          <tr v-else-if="!staffRows.length"><td class="p-3 text-slate-500" colspan="5">No staff attendance for this date yet.</td></tr>
          <tr v-else-if="!visibleStaffRows.length"><td class="p-3 text-slate-500" colspan="5">No staff match this filter.</td></tr>
        </tbody>
      </table>
    </div>

    <form class="card mt-4 grid md:grid-cols-4 gap-3" @submit.prevent="requestCorrection">
      <div class="md:col-span-4 font-semibold">Request a correction</div>
      <select v-model="corrForm.entityId" required class="input">
        <option value="">Attendance record…</option>
        <option v-for="r in rows.filter((x) => x.id)" :key="r.id" :value="r.id">{{ r.student?.fullName }} — {{ statusLabel(r.status) }}</option>
      </select>
      <select v-model="corrForm.status" required class="input">
        <option value="">New status…</option>
        <option>PRESENT</option><option>LATE</option><option>ABSENT</option><option>ON_LEAVE</option><option>HALF_DAY</option>
      </select>
      <input v-model="corrForm.reason" required class="input" placeholder="Reason (required, audited)" />
      <button class="btn btn-primary">Submit request</button>
      <p class="md:col-span-4 text-xs text-slate-400">A school admin or principal approves requests in the list below. You cannot approve your own request.</p>
    </form>

    <!-- Phase 59: correction requests + Approve/Reject (pehle ye
         screen hi nahi thi — decide() code me tha, button nahi) -->
    <div v-if="corrections.length" class="card mt-4">
      <div class="font-semibold mb-2">Correction requests
        <span v-if="corrections.filter((c) => c.status === 'PENDING').length" class="chip bg-amber-100 text-amber-700 ml-1">{{ corrections.filter((c) => c.status === 'PENDING').length }} waiting</span>
      </div>
      <div v-for="c in corrections" :key="c.id" class="py-2.5 border-b border-slate-100 last:border-0">
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <span class="font-semibold">{{ c.personName || "Record" }}</span>
          <span class="text-slate-400">{{ c.localDate ? fmtDate(c.localDate) : "" }}</span>
          <span class="badge" :class="statusBadge(c.currentStatus)">{{ statusLabel(c.currentStatus || "") }}</span>
          <span class="text-slate-400">→</span>
          <span class="badge" :class="statusBadge(c.proposedChanges?.status)">{{ statusLabel(c.proposedChanges?.status || "") }}</span>
          <span class="ml-auto text-xs font-bold px-2 py-1 rounded-full" :class="c.status === 'PENDING' ? 'bg-amber-50 text-amber-600' : c.status === 'APPROVED' ? 'bg-emerald-50 text-emerald-600' : 'bg-rose-50 text-rose-600'">{{ c.status }}</span>
        </div>
        <div class="text-xs text-slate-500 mt-1">{{ c.reason }} <span class="text-slate-400">· asked by {{ c.requestedByName || "staff" }}</span></div>
        <div v-if="canDecide && c.status === 'PENDING' && c.requestedByUserId !== currentUser()?.id" class="flex gap-2 mt-2">
          <button class="btn btn-primary !py-1.5 flex-1" @click="decide(c.id, 'APPROVED')">Approve</button>
          <button class="btn btn-ghost !py-1.5 flex-1 text-red-600" @click="decide(c.id, 'REJECTED')">Reject</button>
        </div>
        <div v-else-if="c.status === 'PENDING'" class="text-xs text-slate-400 mt-1.5">Waiting for an admin/principal to decide.</div>
      </div>
    </div>

    <div v-if="canDecide && audits.length" class="card mt-4">
      <div class="font-semibold mb-2">Recent correction audit</div>
      <div v-for="a in audits" :key="a.id" class="text-sm py-1.5 border-b border-slate-100 last:border-0">
        {{ a.action }} · {{ a.entityType }} · {{ a.reason || "" }}
        <span class="text-slate-400">{{ new Date(a.createdAt).toLocaleString("en-IN") }}</span>
      </div>
    </div>

    <div class="card mt-4">
      <div class="font-semibold mb-1">📅 Attendance history</div>
      <p class="text-sm text-slate-500 mb-3">Student or teacher — full record for a month, or your own dates, up to one year back.</p>
      <div class="flex gap-2 mb-3">
        <button type="button" class="btn flex-1 sm:flex-none" :class="histMode === 'student' ? 'btn-primary' : 'btn-ghost'" @click="histSetMode('student')">Student</button>
        <button type="button" class="btn flex-1 sm:flex-none" :class="histMode === 'teacher' ? 'btn-primary' : 'btn-ghost'" @click="histSetMode('teacher')">Teacher</button>
      </div>
      <div class="flex flex-wrap gap-2 items-center mb-3">
        <template v-if="histMode === 'student'">
          <select v-model="histClassId" class="input !w-48 text-base" @change="histClassChanged">
            <option value="">— Select class —</option>
            <option v-for="c in classes" :key="c.id" :value="c.id">Class {{ c.name }}<span v-if="c.section">-{{ c.section }}</span></option>
          </select>
          <select v-model="histStudentId" class="input !w-64 text-base" :disabled="!histClassId">
            <option value="">{{ histClassId ? "— Select student —" : "Select class first" }}</option>
            <option v-for="s in histClassStudents" :key="s.id" :value="s.id">{{ s.fullName }} ({{ s.admissionNo }})</option>
          </select>
        </template>
        <select v-else v-model="histTeacherId" class="input !w-64 text-base">
          <option value="">— Select teacher —</option>
          <option v-for="t in histTeachers" :key="t.id" :value="t.id">{{ t.displayName }}</option>
        </select>
        <button type="button" class="btn btn-ghost !py-1.5" @click="histQuick('month')">This month</button>
        <button type="button" class="btn btn-ghost !py-1.5" @click="histQuick('3m')">Last 3 months</button>
        <button type="button" class="btn btn-ghost !py-1.5" @click="histQuick('year')">Full year</button>
        <input v-model="histFrom" type="date" class="input !w-40" />
        <span class="text-slate-400 text-sm">to</span>
        <input v-model="histTo" type="date" class="input !w-40" />
        <button type="button" class="btn btn-primary !py-1.5" @click="loadHist">Show</button>
        <button v-if="histMode === 'student'" type="button" class="btn btn-ghost !py-1.5" :disabled="!histClassId" @click="downloadClassHist">⬇ Whole class history (CSV)</button>
      </div>
      <p v-if="histMsg" class="text-sm text-rose-600 mb-2">{{ histMsg }}</p>
      <template v-if="hist">
        <div class="flex flex-wrap gap-2 mb-3">
          <span class="chip bg-slate-100 text-slate-700">{{ histPerson?.fullName }} · {{ histPerson?.classLabel || "—" }}</span>
          <span class="chip bg-brand-50 text-brand-700 font-bold">{{ hist.summary.percentage ?? "–" }}% attendance</span>
          <span class="chip bg-green-100 text-green-700">Present {{ hist.summary.present }}</span>
          <span class="chip bg-amber-100 text-amber-700">Late {{ hist.summary.late }}</span>
          <span class="chip bg-red-100 text-red-700">Absent {{ hist.summary.absent }}</span>
          <span class="chip bg-blue-100 text-blue-700">Leave {{ hist.summary.onLeave }}</span>
          <span class="chip bg-purple-100 text-purple-700">Half day {{ hist.summary.halfDay }}</span>
          <span class="chip bg-slate-100 text-slate-500">{{ hist.summary.marked }} days marked</span>
        </div>
        <div v-if="hist.months.length" class="mb-3">
          <div v-for="m in hist.months" :key="m.month" class="flex flex-wrap gap-2 items-center text-sm py-1.5 border-b border-slate-100 last:border-0">
            <span class="font-semibold w-24">{{ monthLabel(m.month) }}</span>
            <span class="font-bold" :class="m.percentage >= 75 ? 'text-emerald-600' : 'text-rose-600'">{{ m.percentage ?? "–" }}%</span>
            <span class="text-slate-500">Present {{ m.present }} · Late {{ m.late }} · Absent {{ m.absent }} · Leave {{ m.onLeave }} · Half {{ m.halfDay }}</span>
          </div>
        </div>
        <div class="max-h-80 overflow-y-auto">
          <div v-for="d in hist.days" :key="d.localDate" class="flex flex-wrap gap-2 items-center text-sm py-1.5 border-b border-slate-100 last:border-0">
            <span class="w-28">{{ fmtDate(d.localDate) }}</span>
            <span class="badge" :class="statusBadge(d.status)">{{ statusLabel(d.status) }}</span>
            <span v-if="d.entryAt" class="text-slate-500">In {{ fmt(d.entryAt) }}</span>
            <span v-if="d.exitAt" class="text-slate-500">Out {{ fmt(d.exitAt) }}</span>
            <span v-if="d.isEarlyExit" class="text-xs text-amber-600">early exit</span>
          </div>
          <p v-if="!hist.days.length" class="text-sm text-slate-400 py-2">No attendance marked in this period.</p>
        </div>
      </template>
    </div>
  </div>
</template>
