<script setup>
import { computed, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { api, session, friendlyError, fmtDate, myRole } from "../api.js";
import { usePager, matchStatus } from "../composables/usePager.js";
import Pager from "../components/Pager.vue";
import StudentCard from "../components/StudentCard.vue";
import { printAdmissionForm, printTC } from "../printDocs.js";

const sid = session.schoolId;
const loading = ref(true);
const tab = ref("students");
const students = ref([]);
const teachers = ref([]);
const classrooms = ref([]);
const subjects = ref([]);
const years = ref([]);
const memberships = ref([]);
const guardians = ref([]);
const msg = ref("");
const schoolName = ref("Smart Campus");
const schoolInfo = ref({ name: "Smart Campus" });

const emptyStudent = () => ({
  admissionNo: "", fullName: "", classroomId: "", academicYearId: "", rollNo: "", photoUrl: "",
  gender: "", dateOfBirth: "", fatherName: "", motherName: "", address: "",
});
const newStudent = ref(emptyStudent());
// Phase 60: list pehle, form baad me — Add student form toggle ke peeche.
const showAdd = ref(false);
function photoToDataUrl(e, apply) {
  const file = e.target.files?.[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const scale = Math.min(1, 256 / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    apply(canvas.toDataURL("image/jpeg", 0.85));
    URL.revokeObjectURL(img.src);
  };
  img.src = URL.createObjectURL(file);
}
function onStudentPhoto(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const scale = Math.min(1, 256 / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    newStudent.value.photoUrl = canvas.toDataURL("image/jpeg", 0.85);
    URL.revokeObjectURL(img.src);
  };
  img.src = URL.createObjectURL(file);
}
// Phase 60: Quick admission — student + parent EK submit me
// (pehle 3 alag forms bharne padte thay).
const quick = ref({ admissionNo: "", fullName: "", classroomId: "", parentName: "", parentPhone: "" });
const quickBusy = ref(false);
async function quickAdmission() {
  quickBusy.value = true;
  try {
    const s = await api(`/schools/${sid}/students`, { method: "POST", body: { admissionNo: quick.value.admissionNo, fullName: quick.value.fullName, classroomId: quick.value.classroomId || undefined, academicYearId: years.value[0]?.id } });
    if (s.status !== 201) { note(s); return; }
    const studentId = s.json.student.id;
    if (quick.value.parentName.trim()) {
      const g = await api(`/schools/${sid}/guardians`, { method: "POST", body: { fullName: quick.value.parentName, phone: quick.value.parentPhone || undefined } });
      if (g.status === 201) {
        await api(`/schools/${sid}/students/${studentId}/guardians`, { method: "POST", body: { guardianId: g.json.guardian.id, isPrimary: true } });
        msg.value = `Admission done — ${quick.value.fullName} added and parent ${quick.value.parentName} linked.`;
      } else {
        msg.value = `Student added, but the parent could not be saved (${g.json?.error || g.status}). Link the parent below.`;
      }
    } else {
      msg.value = "Student added.";
    }
    quick.value = { admissionNo: "", fullName: "", classroomId: "", parentName: "", parentPhone: "" };
    load();
  } finally { quickBusy.value = false; }
}
// Edit student (Phase 27): the same detail fields as Add, PATCHed
// via /schools/:id/students/:studentId. Phase 29 WS6: classroomId
// changes are audited class transfers and admissionNo is now
// correctable on the same endpoint (409 ADMISSION_NO_TAKEN when
// another student already has it) — parent login IDs derived
// from the old admission number do NOT change automatically.
const editing = ref(null);
function startEdit(s) {
  editing.value = {
    id: s.id,
    admissionNo: s.admissionNo,
    fullName: s.fullName || "",
    classroomId: s.classroomId || "",
    rollNo: s.rollNo || "",
    photoUrl: s.photoUrl || "",
    gender: s.gender || "",
    dateOfBirth: s.dateOfBirth ? String(s.dateOfBirth).slice(0, 10) : "",
    fatherName: s.fatherName || s.guardian?.name || "",
    motherName: s.motherName || "",
    address: s.address || "",
    // Phase 86: parent ka mobile yahi se — yahi OTP login ki
    // whitelist hai.
    parentPhone: s.guardian?.phone || "",
    parentPhoneWas: s.guardian?.phone || "",
  };
  editCardUid.value = "";
  editCardMsg.value = "";
  loadEditCards();
}
const editCards = ref([]);
const editCardUid = ref("");
const editCardMsg = ref("");
async function loadEditCards() {
  editCards.value = [];
  if (!editing.value) return;
  const r = await api(`/schools/${sid}/students/${editing.value.id}/cards`);
  if (r.status === 200) editCards.value = (r.json.cards || []).filter((c) => c.kind === "NFC");
}
async function linkEditCard() {
  editCardMsg.value = "";
  const r = await api(`/schools/${sid}/nfc-cards`, { method: "POST", body: { studentId: editing.value.id, uid: editCardUid.value } });
  if (r.status === 201 || r.status === 200) {
    editCardMsg.value = r.json.alreadyLinked
      ? "This card is already linked to this student."
      : `RFID card ••••${r.json.card.uidLast4} linked — it will sync to the gate machine automatically.`;
    editCardUid.value = "";
    loadEditCards();
    if (nfcStudentId.value === editing.value.id) loadNfcCards();
  } else {
    editCardMsg.value = friendlyError(r.json?.error) || `Could not link the card (${r.json?.error || r.status}).`;
  }
}
async function revokeEditCard(id) {
  await api(`/schools/${sid}/cards/${id}/revoke`, { method: "POST", body: { reason: "revoked from edit form" } });
  editCardMsg.value = "Card revoked — it will no longer work at the gate machine.";
  loadEditCards();
  if (editing.value && nfcStudentId.value === editing.value.id) loadNfcCards();
}
const editSaving = ref(false);
const editErr = ref("");
async function saveEdit() {
  const e = editing.value;
  editErr.value = "";
  editSaving.value = true;
  try {
    const { id, parentPhone, parentPhoneWas, ...rest } = e;
    const body = { ...rest, admissionNo: (e.admissionNo || "").trim() };
    const r = await api(`/schools/${sid}/students/${id}`, { method: "PATCH", body });
    if (r.status === 200) {
      // Phase 86: parent mobile badla/dala ho to guardian par
      // save karo — wahi number OTP login ki whitelist hai.
      const digits = String(parentPhone || "").replace(/\D/g, "").slice(-10);
      if (digits && digits !== String(parentPhoneWas || "").replace(/\D/g, "").slice(-10)) {
        const g = await api(`/schools/${sid}/students/${id}/guardian-phone`, {
          method: "PATCH",
          body: { phone: digits, fullName: e.fatherName || e.motherName || undefined },
        });
        if (g.status !== 200 && g.status !== 201) {
          editErr.value = `Student saved, but the parent mobile was not (${g.json?.error || g.status}).`;
          load();
          return;
        }
      }
      msg.value = `${e.fullName} updated.`;
      editing.value = null;
      load();
    } else {
      // 409 ADMISSION_NO_TAKEN lands here — shown inline in the form.
      editErr.value = friendlyError(r.json?.error) || `Error ${r.status}`;
    }
  } finally {
    editSaving.value = false;
  }
}
const newTeacher = ref({ phone: "", fullName: "", displayName: "", address: "", guardianName: "" });
const newHelper = ref({ fullName: "", phone: "", designation: "Staff" });
const assign = ref({ teacherId: "", classroomId: "", subjectId: "", academicYearId: "" });
const incharge = ref({ teacherId: "", classroomId: "", academicYearId: "", effectiveFrom: "" });

async function load() {
  loading.value = true;
  try {
  const [s, t, c, sub, y, m, g] = await Promise.all([
    api(`/schools/${sid}/students`),
    api(`/schools/${sid}/teachers`),
    api(`/schools/${sid}/classrooms`),
    api(`/schools/${sid}/subjects`),
    api(`/schools/${sid}/academic-years`),
    api(`/schools/${sid}/users`),
    api(`/schools/${sid}/guardians`),
  ]);
  students.value = s.json.students || [];
  teachers.value = t.json.teachers || [];
  classrooms.value = c.json.classrooms || [];
  subjects.value = sub.json.subjects || [];
  years.value = y.json.academicYears || [];
  memberships.value = m.json.memberships || [];
  guardians.value = g.json.guardians || [];
  } finally {
    loading.value = false;
  }
}
// Phase 67: REMOVE — school admin ke paas People page se hi
// student / teacher / parent / staff ko remove karne ka rasta
// (ab tak sirf owner Console me tha — shakir ki shikayat).
// Member remove soft hai (reason darj + login band); student
// remove = status INACTIVE (record rehta hai).
const canManage = ["SCHOOL_ADMIN", "PRINCIPAL"].includes(myRole());
const memberList = computed(() => memberships.value.filter((m) => m.status === "ACTIVE" && ["STAFF", "PARENT"].includes(m.role)));
const pRemoveTarget = ref(null);
const pRemoveReason = ref("LEFT_SCHOOL");
const pRemoveNote = ref("");
const pRemoveBusy = ref(false);
const pRemoveError = ref("");
const P_REASONS = [
  { v: "LEFT_SCHOOL", label: "Left the school" },
  { v: "RESIGNED", label: "Resigned" },
  { v: "DUPLICATE", label: "Duplicate ID" },
  { v: "OTHER", label: "Other (note required)" },
];
function openMemberRemove(m) {
  pRemoveTarget.value = m; pRemoveReason.value = "LEFT_SCHOOL";
  pRemoveNote.value = ""; pRemoveError.value = "";
}
async function confirmMemberRemove() {
  if (!pRemoveTarget.value || pRemoveBusy.value) return;
  if (pRemoveReason.value === "OTHER" && !pRemoveNote.value.trim()) {
    pRemoveError.value = "A note is required for Other.";
    return;
  }
  pRemoveBusy.value = true; pRemoveError.value = "";
  try {
    const r = await api(`/schools/${sid}/users/${pRemoveTarget.value.id}`, {
      method: "DELETE",
      body: { reason: pRemoveReason.value, note: pRemoveNote.value.trim() || undefined },
    });
    if (!r.ok) {
      pRemoveError.value = r.json?.error === "CANNOT_REMOVE_SELF" ? "You cannot remove yourself." : "Remove failed — please try again.";
      return;
    }
    pRemoveTarget.value = null;
    await load();
  } finally { pRemoveBusy.value = false; }
}
function removeTeacher(t) {
  const m = memberships.value.find((x) => x.id === t.membershipId);
  if (m) openMemberRemove(m);
}
// Phase 70: number par WhatsApp link — school admin ek click
// me kisi ko bhi message kar sake (shakir ki ask).
const pWaHref = (phone, name) => {
  let d = String(phone || "").replace(/\D/g, "");
  if (!d) return null;
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = "91" + d;
  const text = `Namaste ${name || ""} ji, aapke school ki taraf se message hai.`;
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
};
const teacherWa = (t) => {
  const m = memberships.value.find((x) => x.id === t.membershipId);
  return pWaHref(m?.user?.phone, t.displayName);
};
// Phase 99: TC + admission form print (student card se hi).
const tcTarget = ref(null);
const tcForm = ref({ leavingDate: "", reason: "", conduct: "Good", duesClear: true });
const tcBusy = ref(false);
const tcConfirm = ref(false);
const tcError = ref("");
function openTc(s) {
  tcTarget.value = s;
  tcError.value = "";
  tcConfirm.value = false;
  tcForm.value = { leavingDate: new Date().toISOString().slice(0, 10), reason: "", conduct: "Good", duesClear: true };
}
async function issueTc() {
  const s = tcTarget.value;
  tcBusy.value = true; tcError.value = "";
  const r = await api(`/schools/${sid}/students/${s.id}/tc`, { method: "POST", body: { ...tcForm.value } });
  tcBusy.value = false;
  if (r.status === 201) {
    printTC(schoolInfo.value, s, r.json.tc);
    tcTarget.value = null;
    msg.value = `TC ${r.json.tc.tcNo} issued for ${s.fullName}.`;
    load();
  } else if (r.json?.error === "TC_ALREADY_ISSUED") {
    const g = await api(`/schools/${sid}/students/${s.id}/tc`);
    if (g.json?.tc) { printTC(schoolInfo.value, s, g.json.tc); tcTarget.value = null; }
    else tcError.value = `TC already issued (${r.json.tcNo}).`;
  } else tcError.value = r.json?.error === "DB_UPDATE_NEEDED"
    ? "Run Apply database updates in the owner Console first."
    : "TC could not be issued. Please try again.";
}
async function undoTc(s) {
  if (!confirm(`Cancel TC for ${s.fullName} and make the student ACTIVE again?`)) return;
  const r = await api(`/schools/${sid}/students/${s.id}/tc`, { method: "DELETE" });
  if (r.ok) { msg.value = `TC cancelled — ${s.fullName} is active again.`; load(); }
  else msg.value = "TC could not be cancelled.";
}
async function removeStudentRow(s) {
  if (!confirm(`Remove ${s.fullName} from the school list? The record stays.`)) return;
  const r = await api(`/schools/${sid}/students/${s.id}`, { method: "PATCH", body: { status: "INACTIVE" } });
  if (r.ok) await load();
}
const route = useRoute();
onMounted(async () => {
  const sres = await api(`/schools/${sid}`).catch(() => null);
  if (sres?.json?.school?.name) {
    schoolName.value = sres.json.school.name;
    schoolInfo.value = sres.json.school;
  }
  await load();
  // Phase 38: dashboard se click karke aane par seedha sahi jagah —
  // ?tab=teachers&q=<name> teacher ko filter karke, ?class=<id>
  // us class ke students (parents ke saath) dikhata hai.
  const q = route.query || {};
  if (q.tab === "teachers") tab.value = "teachers";
  if (q.class) stuClass.value = String(q.class);
  if (q.q) {
    if (tab.value === "teachers") teacherQuery.value = String(q.q);
    else stuQuery.value = String(q.q);
  }
});

function note(r, okText) {
  msg.value = r.status < 300 ? okText : (friendlyError(r.json?.error) || `Error ${r.status}`);
  if (r.status < 300) load();
}

async function addStudent() {
  const body = {
    ...newStudent.value,
    academicYearId: newStudent.value.academicYearId || years.value[0]?.id,
    classroomId: newStudent.value.classroomId || undefined,
    gender: newStudent.value.gender || undefined,
    dateOfBirth: newStudent.value.dateOfBirth || undefined,
  };
  note(await api(`/schools/${sid}/students`, { method: "POST", body }), "Student added.");
  newStudent.value = emptyStudent();
}
async function addTeacher() {
  // Phase 86: teacher = naam + mobile bas. Login mobile OTP se,
  // ID/password banta hi nahi.
  const u = await api(`/schools/${sid}/users`, {
    method: "POST",
    body: { fullName: newTeacher.value.fullName, phone: newTeacher.value.phone, role: "TEACHER" },
  });
  if (u.status !== 201) return note(u);
  const p = await api(`/schools/${sid}/teachers`, {
    method: "POST",
    body: { membershipId: u.json.membership.id, displayName: newTeacher.value.displayName || newTeacher.value.fullName },
  });
  if (p.status === 201 && (newTeacher.value.address || newTeacher.value.guardianName)) {
    await api(`/schools/${sid}/teachers/${p.json.teacher.id}/detail`, {
      method: "PATCH",
      body: { address: newTeacher.value.address, guardianName: newTeacher.value.guardianName },
    });
  }
  note(p, "Teacher added — login is by mobile OTP.");
  newTeacher.value = { phone: "", fullName: "", displayName: "", address: "", guardianName: "" };
  load();
}
// Phase 96: staff helper — login/access nahi, sirf naam + detail.
// Attendance machine PIN se lagegi (neeche fingerprint wala hissa).
async function addHelper() {
  const r = await api(`/schools/${sid}/staff-helpers`, { method: "POST", body: { ...newHelper.value } });
  note(r, "Staff added — now set their fingerprint PIN below.");
  if (r.status === 201) { newHelper.value = { fullName: "", phone: "", designation: "Staff" }; load(); }
}
const detailEditFor = ref(null);
const detailDraft = ref({ address: "", guardianName: "" });
async function saveTeacherDesignation(t) {
  const r = await api(`/schools/${sid}/teachers/${t.id}/detail`, { method: "PATCH", body: { designation: detailDraft.value.designation || null } });
  if (r.status === 200) { t.designation = detailDraft.value.designation || null; phoneMsg.value = `Designation saved for ${t.displayName}.`; }
  else phoneMsg.value = "Designation could not be saved.";
}
async function saveTeacherDob(t) {
  const r = await api(`/schools/${sid}/teachers/${t.id}/detail`, { method: "PATCH", body: { dateOfBirth: detailDraft.value.dateOfBirth || null } });
  if (r.status === 200) { t.dateOfBirth = detailDraft.value.dateOfBirth; phoneMsg.value = `Date of birth saved for ${t.displayName}.`; }
  else phoneMsg.value = "Date of birth could not be saved — run Apply database updates in the owner Console first.";
}
async function saveTeacherPhoto(t, dataUrl) {
  const r = await api(`/schools/${sid}/teachers/${t.id}/detail`, { method: "PATCH", body: { photoUrl: dataUrl } });
  if (r.status === 200) { t.photoUrl = dataUrl; phoneMsg.value = `Photo saved for ${t.displayName}.`; }
  else phoneMsg.value = "Photo could not be saved.";
}
async function saveDetailPin(t) {
  const r = await api(`/schools/${sid}/staff-device-pin`, { method: "POST", body: { teacherProfileId: t.id, pin: detailDraft.value.pin } });
  if (r.status === 201 || r.status === 200) {
    phoneMsg.value = `Fingerprint PIN set for ${t.displayName}. Enrol on the gate machine under the same PIN.`;
    detailDraft.value.pin = ""; load();
  } else phoneMsg.value = friendlyError(r.json?.error) || "PIN could not be set — use 8-10 digits, not used by anyone else.";
}
async function saveDetailIncharge(t) {
  const r = await api(`/schools/${sid}/class-incharge`, { method: "POST", body: { teacherId: t.id, classroomId: detailDraft.value.inchargeClassId, academicYearId: years.value[0]?.id, effectiveFrom: new Date().toISOString().slice(0, 10) } });
  if (r.status === 201) { phoneMsg.value = `${t.displayName} is now class incharge.`; load(); }
  else phoneMsg.value = "Incharge could not be saved.";
}
async function saveDetail(t) {
  const r = await api(`/schools/${sid}/teachers/${t.id}/detail`, { method: "PATCH", body: { ...detailDraft.value } });
  if (r.status === 200) {
    t.address = r.json.address; t.guardianName = r.json.guardianName;
    detailEditFor.value = null; phoneMsg.value = "Detail saved.";
  } else phoneMsg.value = r.json?.error === "DB_UPDATE_NEEDED"
    ? "Run Apply database updates in the owner Console first, then save the detail."
    : "Detail could not be saved.";
}
async function doAssign() {
  note(await api(`/schools/${sid}/teacher-assignments`, { method: "POST", body: { ...assign.value, academicYearId: assign.value.academicYearId || years.value[0]?.id } }), "Assignment saved.");
}
async function doIncharge() {
  note(await api(`/schools/${sid}/class-incharge`, { method: "POST", body: { ...incharge.value, academicYearId: incharge.value.academicYearId || years.value[0]?.id, effectiveFrom: incharge.value.effectiveFrom || new Date().toISOString().slice(0, 10) } }), "Class incharge saved.");
}
async function revokeCard(id) {
  note(await api(`/schools/${sid}/cards/${id}/revoke`, { method: "POST", body: { reason: "from web" } }), "Card revoked.");
}
// RFID cards (Phase 74/78): the student's printed ID card IS the RFID card.
// The office types the card UID once; the gate reader then taps it for
// entry/exit and parents get the in-app alert, exactly like a QR scan.
const nfcStudentId = ref("");
const nfcUid = ref("");
const nfcCards = ref([]);
const nfcMsg = ref("");
async function loadNfcCards() {
  nfcCards.value = [];
  if (!nfcStudentId.value) return;
  const r = await api(`/schools/${sid}/students/${nfcStudentId.value}/cards`);
  if (r.status === 200) nfcCards.value = (r.json.cards || []).filter((c) => c.kind === "NFC");
}
async function linkNfc() {
  nfcMsg.value = "";
  const r = await api(`/schools/${sid}/nfc-cards`, { method: "POST", body: { studentId: nfcStudentId.value, uid: nfcUid.value } });
  if (r.status === 201 || r.status === 200) {
    nfcMsg.value = r.json.alreadyLinked
      ? "This card is already linked to this student."
      : `RFID card ••••${r.json.card.uidLast4} linked. It will sync to the gate machine automatically. Any older card of this student is now replaced and will not work.`;
    nfcUid.value = "";
    loadNfcCards();
  } else {
    nfcMsg.value = friendlyError(r.json?.error) || `Could not link the card (${r.json?.error || r.status}).`;
  }
}
// Phase 154: bulk RFID linking — class chuno, har bacche ke saamne
// card number likho, ek Save me sab link.
const showBulkCards = ref(false);
const bulkClass = ref("");
const bulkOnlyUnlinked = ref(false);
const bulkRows = computed(() => students.value
  .filter((s) => s.status === "ACTIVE")
  .filter((s) => !bulkClass.value || s.classroomId === bulkClass.value)
  .filter((s) => !bulkOnlyUnlinked.value || !s.cardLast4)
  .slice()
  .sort((a, b) => className(a.classroomId).localeCompare(className(b.classroomId), undefined, { numeric: true }) || a.fullName.localeCompare(b.fullName)));
const bulkCards = ref({});
const bulkBusy = ref(false);
const bulkResult = ref("");
async function saveBulkCards() {
  const entries = Object.entries(bulkCards.value).filter(([, v]) => String(v || "").trim());
  if (!entries.length) { bulkResult.value = "Type at least one card number first."; return; }
  bulkBusy.value = true;
  let ok = 0; const failed = [];
  for (const [studentId, uid] of entries) {
    const r = await api(`/schools/${sid}/nfc-cards`, { method: "POST", body: { studentId, uid: String(uid).trim() } });
    if (r.status === 201 || r.status === 200) { ok++; delete bulkCards.value[studentId]; }
    else {
      const st = students.value.find((x) => x.id === studentId);
      failed.push(`${st?.fullName || studentId}: ${friendlyError(r.json?.error) || r.json?.error || r.status}`);
    }
  }
  bulkBusy.value = false;
  bulkResult.value = `${ok} card(s) linked.` + (failed.length ? ` Failed — ${failed.join("; ")}` : "");
  load();
}
const fpTeacherId = ref("");
const fpPin = ref("");
const fpCards = ref([]);
const fpMsg = ref("");
async function loadFpCards() {
  fpCards.value = [];
  if (!fpTeacherId.value) return;
  const r = await api(`/schools/${sid}/teachers/${fpTeacherId.value}/cards`);
  if (r.status === 200) fpCards.value = (r.json.cards || []).filter((c) => c.kind === "NFC");
}
async function saveFpPin() {
  fpMsg.value = "";
  const r = await api(`/schools/${sid}/staff-device-pin`, { method: "POST", body: { teacherProfileId: fpTeacherId.value, pin: fpPin.value } });
  if (r.status === 201 || r.status === 200) {
    fpMsg.value = r.json.alreadySet
      ? "This PIN is already set for this teacher."
      : `Fingerprint PIN ••••${r.json.card.uidLast4} set. Enrol this teacher's fingerprint on the gate machine under the same PIN — entry will be marked automatically.`;
    fpPin.value = "";
    loadFpCards(); load();
  } else {
    fpMsg.value = friendlyError(r.json?.error) || `Could not set the PIN (${r.json?.error || r.status}). Use 8-10 digits, not used by anyone else.`;
  }
}
async function pinFromMobileAll() {
  const r = await api(`/schools/${sid}/staff-pin-from-mobile`, { method: "POST", body: {} });
  fpMsg.value = r.status === 200
    ? `${r.json.set} teachers/staff PINs set to their mobile number. Enrol the fingerprint on the machine under the same number.`
    : "PIN could not be set.";
  load();
}
async function revokeFp(id) {
  await api(`/schools/${sid}/cards/${id}/revoke`, { method: "POST", body: { reason: "fingerprint PIN revoked from web" } });
  fpMsg.value = "Fingerprint PIN revoked — this PIN will no longer mark entry.";
  loadFpCards();
}
async function revokeNfc(id) {
  await api(`/schools/${sid}/cards/${id}/revoke`, { method: "POST", body: { reason: "nfc lost/revoked from web" } });
  nfcMsg.value = "RFID card revoked — it will no longer work at the gate machine.";
  loadNfcCards();
}
function className(id) {
  const c = classrooms.value.find((x) => x.id === id);
  return c ? `${c.name}${c.section ? "-" + c.section : ""}` : "—";
}

// --- Scale-ready list controls (search + filters + 25/page pager) ----
// Students: search matches name / admission no / roll no AND the
// linked guardians' name+phone+email (built from the guardians fetch,
// which carries studentLinks) — no API change needed.
const stuQuery = ref("");
const stuClass = ref("");
const stuStatus = ref(""); // "" all | ACTIVE | INACTIVE
const stuMissing = ref(""); // Phase 115: missing-data filter
const guardianTextByStudent = computed(() => {
  const map = {};
  for (const g of guardians.value) {
    for (const l of g.studentLinks || []) {
      map[l.studentId] = `${map[l.studentId] || ""} ${g.fullName} ${g.phone || ""} ${g.email || ""}`.trim();
    }
  }
  return map;
});
const filteredStudents = computed(() => {
  const q = stuQuery.value.trim().toLowerCase();
  return students.value.filter((s) => {
    if (q && !`${s.fullName} ${s.admissionNo} ${s.rollNo || ""} ${guardianTextByStudent.value[s.id] || ""}`.toLowerCase().includes(q)) return false;
    if (stuClass.value && s.classroomId !== stuClass.value) return false;
    if (!matchStatus(s.status, stuStatus.value)) return false;
    if (stuMissing.value === "card" && s.cardLast4) return false;
    if (stuMissing.value === "cardLinked" && !s.cardLast4) return false;
    if (stuMissing.value === "dob" && s.dateOfBirth) return false;
    if (stuMissing.value === "mother" && s.motherName) return false;
    if (stuMissing.value === "father" && (s.fatherName || s.guardian?.name)) return false;
    if (stuMissing.value === "address" && s.address) return false;
    if (stuMissing.value === "mobile" && s.guardian?.phone) return false;
    if (stuMissing.value === "photo" && s.photoUrl) return false;
    return true;
  });
});
const stuPager = usePager(filteredStudents, 25);
watch([stuQuery, stuClass, stuStatus, stuMissing], () => stuPager.reset());

// Teachers tab: search by name (a school has ~15–20 teachers, so a
// filter is enough there — no pager needed).
const teacherQuery = ref("");
const filteredTeachers = computed(() => {
  const list = teachers.value.filter((t) => t.role !== "STAFF");
  const q = teacherQuery.value.trim().toLowerCase();
  if (!q) return list;
  return list.filter((t) => t.displayName.toLowerCase().includes(q));
});
const helpers = computed(() => teachers.value.filter((t) => t.role === "STAFF"));

// Phase 86: teacher ka mobile hi uski login chabi hai (OTP) —
// card par hi dikhe aur wahi se badle, kahin aur dhundna na pade.
const phoneEditFor = ref(null);
const phoneDraft = ref("");
const phoneMsg = ref("");
async function saveTeacherPhone(t) {
  const digits = phoneDraft.value.replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) { phoneMsg.value = "Enter a 10-digit mobile number."; return; }
  const r = await api(`/schools/${sid}/users/${t.membershipId}`, { method: "PATCH", body: { phone: digits } });
  if (r.status === 200) {
    t.phone = digits;
    phoneEditFor.value = null;
    phoneMsg.value = `${t.displayName} mobile saved — OTP login will use this number.`;
  } else {
    phoneMsg.value = `Could not save (${r.json?.error || r.status}).`;
  }
}

// Phase 87: teacher ke dono raste — fingerprint PIN bhi, RFID
// card bhi. School jo best lage wo use kare.
const cardEditFor = ref(null);
const cardDraft = ref("");
async function saveTeacherCard(t) {
  const digits = cardDraft.value.replace(/\D/g, "");
  if (digits.length < 6) { phoneMsg.value = "Enter the full number printed on the card."; return; }
  const r = await api(`/schools/${sid}/staff-card`, { method: "POST", body: { teacherProfileId: t.id, cardNo: digits } });
  if (r.status === 200 || r.status === 201) {
    t.cardLast4 = digits.slice(-4);
    cardEditFor.value = null;
    phoneMsg.value = `${t.displayName} card linked — it will sync to the gate machine for entry/exit taps.`;
  } else if (r.json?.error === "DB_UPDATE_NEEDED") {
    phoneMsg.value = "Run the Database Update in the owner Console first, then link the card.";
  } else if (r.json?.error === "CARD_IN_USE") {
    phoneMsg.value = "This card number is already linked to someone else.";
  } else {
    phoneMsg.value = `Card could not be linked (${r.json?.error || r.status}).`;
  }
}
function printTeacherCards(list) {
  const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const session = years.value[0]?.name || "";
  const cards = list.map((t) => {
    const subjects = [...new Set((t.classAssignments || []).map((a) => a.subject?.name).filter(Boolean))].join(", ");
    const roleLine = t.designation || (subjects ? `${subjects.toUpperCase()} - TEACHER` : "TEACHER");
    const initials = t.displayName.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    return `<div class="card">
      <div class="head">
        <div class="school fit2" data-min="10">${esc((schoolInfo.value.cardSchoolName || schoolName.value).toUpperCase())}</div>
        ${schoolInfo.value.address ? `<div class="addr fit2" data-min="7">${esc(schoolInfo.value.address.toUpperCase())}</div>` : ""}
      </div>
      <div class="wave"></div>
      <div class="mid">
        ${t.photoUrl ? `<img class="photo" src="${esc(t.photoUrl)}">` : `<div class="photo initials">${esc(initials)}</div>`}
        <div class="side">
          ${schoolInfo.value.logoUrl ? `<img class="logo" src="${esc(schoolInfo.value.logoUrl)}">` : ""}
          ${session ? `<div class="session">SESSION -<br>${esc(session)}</div>` : ""}
        </div>
      </div>
      <div class="name fit">${esc(t.displayName.toUpperCase())}</div>
      <div class="role fit">${esc(roleLine.toUpperCase())}</div>
      ${t.phone ? `<div class="mob">Mob.: ${esc(t.phone)}</div>` : ""}
      <div class="footwave"></div>
    </div>`;
  }).join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>ID Cards — ${esc(schoolName.value)}</title>
  <style>
    *{box-sizing:border-box} body{font-family:Arial,Helvetica,sans-serif;margin:12px;display:flex;flex-wrap:wrap;gap:14px;background:#fff}
    .card{width:204px;height:324px;border:1px solid #999;border-radius:10px;overflow:hidden;position:relative;background:#f2f2f4;page-break-inside:avoid;text-align:center}
    .head{background:#4a0d0d;color:#fff;padding:34px 6px 8px}
    .school{font-weight:900;font-size:14.5px;line-height:1.2;letter-spacing:.2px}
    .addr{color:#ffd54d;font-size:8.5px;font-weight:700;margin-top:4px;line-height:1.3}
    .wave{height:10px;background:linear-gradient(to right,#f5820b,#ff9d2e);border-radius:0 0 50% 50%/0 0 100% 100%;margin-top:-6px}
    .mid{display:flex;justify-content:space-between;align-items:flex-start;padding:6px 12px 0}
    .photo{width:88px;height:104px;object-fit:cover;border:1.5px solid #888;background:#e2e8f0}
    .initials{display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:900;color:#4a0d0d}
    .side{width:80px;padding-top:6px}
    .logo{width:64px;height:64px;object-fit:contain;mix-blend-mode:multiply}
    .session{color:#d61f26;font-weight:900;font-size:11px;margin-top:5px;line-height:1.3}
    .name{color:#d61f26;font-weight:900;font-size:19px;margin-top:6px;padding:0 4px;line-height:1.15}
    .role{color:#0a8a4a;font-weight:900;font-size:13.5px;margin-top:2px;padding:0 4px}
    .mob{font-weight:900;font-size:14.5px;margin-top:3px;color:#111}
    .footwave{position:absolute;left:0;right:0;bottom:0;height:24px;background:linear-gradient(to right,#f5820b 0 18%,#4a0d0d 45%);border-radius:50% 50% 0 0/100% 100% 0 0}
    @media print{body{margin:0}}
  </style></head><body>${cards}<script>
function fitAll(){document.querySelectorAll('.fit').forEach(function(el){var size=parseFloat(getComputedStyle(el).fontSize);el.style.whiteSpace='nowrap';while(el.scrollWidth>el.clientWidth&&size>6){size-=0.5;el.style.fontSize=size+'px';}});document.querySelectorAll('.fit2').forEach(function(el){var size=parseFloat(getComputedStyle(el).fontSize);var min=parseFloat(el.dataset.min||8);el.style.whiteSpace='normal';while(size>min){var lh=parseFloat(getComputedStyle(el).lineHeight)||size*1.25;if(el.scrollHeight<=lh*2+2&&el.scrollWidth<=el.clientWidth)break;size-=0.5;el.style.fontSize=size+'px';}});}
window.onload=function(){fitAll();setTimeout(function(){window.print();},150);};
<\/script></body></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  window.open(url, "_blank");
}

async function fillFatherNames() {
  const r = await api(`/schools/${sid}/students/father-from-guardian`, { method: "POST", body: {} });
  msg.value = r.status === 200 ? `${r.json.filled} students\u2019 father name filled from guardian.` : "Father name could not be filled.";
  load();
}
function printStudentCards(list) {
  const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const session = years.value[0]?.name || "";
  const roman = (cls) => {
    const m = String(cls || "").match(/^(\d+)/);
    if (!m) return String(cls || "").split("-")[0].toUpperCase();
    const r = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];
    return r[Number(m[1])] || m[1];
  };
  const dob = (d) => d ? new Date(d).toLocaleDateString("en-GB").replace(/\//g, ".") : "";
  const cards = list.map((s) => {
    const father = s.fatherName || s.guardian?.name || "";
    const initials = s.fullName.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    return `<div class="card">
      ${session ? `<div class="session">Session -${esc(session)}</div>` : ""}
      ${s.photoUrl ? `<img class="photo" src="${esc(s.photoUrl)}">` : `<div class="photo initials">${esc(initials)}</div>`}
      <div class="nameband fit">${esc(s.fullName.toUpperCase())}</div>
      <div class="cls">${esc(roman(className(s.classroomId)))}</div>
      <div class="flabel">Father's / Name & Address</div>
      ${father ? `<div class="father fit2" data-min="9.5">MR. ${esc(father.replace(/^mr\.?\s*/i, "").toUpperCase())}</div>` : ""}
      ${s.address ? `<div class="addr fit2" data-min="9">${esc(s.address.toUpperCase())}</div>` : ""}
      <div class="bottom">
        <div>${s.dateOfBirth ? `<div class="dob">D.O.B.: ${esc(dob(s.dateOfBirth))}</div>` : ""}${s.guardian?.phone ? `<div class="mob">Mob.: ${esc(s.guardian.phone)}</div>` : ""}</div>
        <div class="sign"><div class="sig">Principal</div><div>Principal Sign.</div></div>
      </div>
    </div>`;
  }).join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Student ID Cards — ${esc(schoolName.value)}</title>
  <style>
    *{box-sizing:border-box} body{font-family:Arial,Helvetica,sans-serif;margin:12px;display:flex;flex-wrap:wrap;gap:14px;background:#fff}
    .card{width:204px;height:324px;border:1px solid #999;overflow:hidden;background:#e6f7f7;page-break-inside:avoid;text-align:center;display:flex;flex-direction:column;padding-top:34px}
    .session{color:#e600c8;font-weight:800;font-size:11px;flex-shrink:0}
    .photo{width:82px;height:96px;flex-shrink:0;object-fit:cover;border:2px solid #00c8d7;margin:8px auto 0;display:block;background:#e2e8f0}
    .initials{display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900;color:#0000cc}
    .nameband{background:#0000e6;color:#fff;font-weight:900;font-size:17.5px;padding:5px 4px;margin-top:8px;overflow:hidden;line-height:1.35;flex-shrink:0}
    .cls{color:#e600c8;font-weight:900;font-size:16.5px;margin-top:3px;flex-shrink:0;line-height:1.3}
    .flabel{color:#00b8c9;font-size:8.5px;font-weight:700}
    .father{color:#0000cc;font-weight:900;font-size:12.5px;margin-top:2px;padding:0 5px;line-height:1.25}
    .addr{font-size:11.5px;margin-top:1px;padding:0 5px;line-height:1.25}
    .bottom{margin-top:auto;padding:2px 10px 8px;flex-shrink:0;display:flex;justify-content:space-between;align-items:flex-end;text-align:left}
    .dob{color:#d61f26;font-weight:800;font-size:9.5px}
    .mob{color:#0000cc;font-weight:900;font-size:11.5px}
    .sign{text-align:center;color:#d61f26;font-size:8px}
    .sig{font-family:cursive;color:#0a8a4a;font-size:13px}
    @media print{body{margin:0}}
  </style></head><body>${cards}<script>
function fitAll(){document.querySelectorAll('.fit').forEach(function(el){var size=parseFloat(getComputedStyle(el).fontSize);el.style.whiteSpace='nowrap';while(el.scrollWidth>el.clientWidth&&size>6){size-=0.5;el.style.fontSize=size+'px';}});document.querySelectorAll('.fit2').forEach(function(el){var size=parseFloat(getComputedStyle(el).fontSize);var min=parseFloat(el.dataset.min||8);el.style.whiteSpace='normal';while(size>min){var lh=parseFloat(getComputedStyle(el).lineHeight)||size*1.25;if(el.scrollHeight<=lh*2+2&&el.scrollWidth<=el.clientWidth)break;size-=0.5;el.style.fontSize=size+'px';}});}
window.onload=function(){fitAll();setTimeout(function(){window.print();},150);};
<\/script></body></html>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  window.open(url, "_blank");
}

// Phase 38: alag Guardians tab khatam — child aur parents EK hi
// view me hain. Har student card par uske father/mother/guardian
// ka naam + mobile pehle se dikhta hai, aur students search
// guardian ke naam/phone par bhi match karta hai (upar dekho).
// Guardians ka data ab bhi load hota hai — add/link forms aur
// search text ke liye, jo Students tab ke andar hi hain.
</script>

<template>
  <div>
    <h1 class="text-xl font-bold mb-3">Students & Staff</h1>
    <p v-if="msg" class="card mb-3 !py-2 text-sm">{{ msg }}</p>


    <div class="flex gap-2 mb-4">
      <button class="btn" :class="tab === 'students' ? 'btn-primary' : 'btn-ghost'" @click="tab = 'students'">Students & Parents<span v-if="!loading"> ({{ students.length }})</span></button>
      <button class="btn" :class="tab === 'teachers' ? 'btn-primary' : 'btn-ghost'" @click="tab = 'teachers'">Teachers & Staff<span v-if="!loading"> ({{ teachers.length }})</span></button>
    </div>
    <p v-if="tab === 'students'" class="text-sm text-slate-500 mb-4 -mt-2">Every student card shows the child together with their parents — father, mother, guardian name and mobile are on the same card. Search also matches a parent's name or mobile number.</p>

    <div v-if="tab === 'students'">
      <div class="flex flex-wrap gap-2 items-center mb-4">
        <button type="button" class="btn btn-primary" @click="showAdd = !showAdd">{{ showAdd ? "✕ Close form" : "＋ Add student" }}</button>
        <span class="text-xs text-slate-400">New admission? Use <b>Quick admission</b> below — student and parent in one go.</span>
      </div>
      <form v-if="showAdd" class="card grid md:grid-cols-4 gap-3 mb-4" @submit.prevent="addStudent">
        <div><label class="label">Admission No</label><input v-model="newStudent.admissionNo" required class="input" /></div>
        <div><label class="label">Full name</label><input v-model="newStudent.fullName" required class="input" /></div>
        <div><label class="label">Roll No (optional)</label><input v-model="newStudent.rollNo" class="input" /></div>
        <div><label class="label">Photo (optional)</label>
          <div class="flex items-center gap-2">
            <img v-if="newStudent.photoUrl" :src="newStudent.photoUrl" class="w-9 h-9 rounded-full object-cover border" alt="" />
            <label class="btn btn-ghost !py-2 cursor-pointer">{{ newStudent.photoUrl ? "Change photo" : "Add photo" }}<input type="file" accept="image/*" class="hidden" @change="onStudentPhoto" /></label>
            <button v-if="newStudent.photoUrl" type="button" class="text-xs text-rose-600 underline" @click="newStudent.photoUrl = ''">Remove</button>
          </div></div>
        <div><label class="label">Class</label>
          <select v-model="newStudent.classroomId" class="input"><option value="">—</option><option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option></select></div>
        <div><label class="label">Gender (optional)</label>
          <select v-model="newStudent.gender" class="input"><option value="">—</option><option>Male</option><option>Female</option><option>Other</option></select></div>
        <div><label class="label">Date of birth (optional)</label><input v-model="newStudent.dateOfBirth" type="date" class="input" /></div>
        <div><label class="label">Father name (optional)</label><input v-model="newStudent.fatherName" class="input" /></div>
        <div><label class="label">Mother name (optional)</label><input v-model="newStudent.motherName" class="input" /></div>
        <div class="md:col-span-2"><label class="label">Address (optional)</label><input v-model="newStudent.address" class="input" /></div>
        <div class="flex items-end"><button class="btn btn-primary w-full">Add student</button></div>
      </form>
      <form v-if="editing" class="card grid md:grid-cols-4 gap-3 mb-4 !border-brand-300" @submit.prevent="saveEdit">
        <div class="md:col-span-4 font-bold">Edit student</div>
        <div><label class="label">Admission No</label><input v-model="editing.admissionNo" required class="input" /></div>
        <div class="md:col-span-2"><label class="label">📱 Parent mobile (OTP is sent to this number)</label><input v-model="editing.parentPhone" type="tel" inputmode="numeric" maxlength="13" class="input !text-lg font-semibold" placeholder="10-digit mobile number" /></div>
        <div><label class="label">Full name</label><input v-model="editing.fullName" required class="input" /></div>
        <div><label class="label">Roll No</label><input v-model="editing.rollNo" class="input" /></div>
        <div><label class="label">Photo</label><div class="flex items-center gap-2"><img v-if="editing.photoUrl" :src="editing.photoUrl" class="w-10 h-12 rounded object-cover border" alt="" /><label class="btn btn-ghost !py-2 cursor-pointer">{{ editing.photoUrl ? "Change photo" : "Upload photo" }}<input type="file" accept="image/*" class="hidden" @change="photoToDataUrl($event, (d) => editing.photoUrl = d)" /></label><button v-if="editing.photoUrl" type="button" class="text-xs text-rose-600 underline" @click="editing.photoUrl = ''">Remove</button></div></div>
        <div><label class="label">Class</label>
          <select v-model="editing.classroomId" class="input"><option value="">—</option><option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option></select></div>
        <div><label class="label">Gender</label>
          <select v-model="editing.gender" class="input"><option value="">—</option><option>Male</option><option>Female</option><option>Other</option></select></div>
        <div><label class="label">Date of birth</label><input v-model="editing.dateOfBirth" type="date" class="input" /></div>
        <div><label class="label">Father name</label><input v-model="editing.fatherName" class="input" /></div>
        <div><label class="label">Mother name</label><input v-model="editing.motherName" class="input" /></div>
        <div class="md:col-span-2"><label class="label">Address</label><input v-model="editing.address" class="input" /></div>
        <div class="flex items-end gap-2">
          <button class="btn btn-primary flex-1" :disabled="editSaving">{{ editSaving ? "Saving…" : "Save changes" }}</button>
          <button type="button" class="btn btn-ghost flex-1" :disabled="editSaving" @click="editing = null">Cancel</button>
        </div>
        <p v-if="editErr" class="md:col-span-4 text-sm text-red-700">Error: {{ editErr }}</p>
        <div class="md:col-span-4 border-t border-slate-100 pt-3">
          <div class="font-semibold text-sm mb-1">🪪 RFID card (gate machine)</div>
          <div v-if="editCards.length" class="space-y-1 mb-2">
            <div v-for="c in editCards" :key="c.id" class="flex flex-wrap gap-2 items-center text-sm border rounded-lg px-3 py-2">
              <span>Card ••••{{ c.uidLast4 }}</span>
              <span class="badge" :class="c.status === 'ACTIVE' ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ c.status }}</span>
              <button v-if="c.status === 'ACTIVE'" type="button" class="btn btn-ghost !py-1 text-xs !text-rose-600 ml-auto" @click="revokeEditCard(c.id)">Revoke</button>
            </div>
          </div>
          <p v-else class="text-sm text-slate-400 mb-2">No RFID card linked yet.</p>
          <div class="flex flex-wrap gap-2 items-center">
            <input v-model="editCardUid" class="input !w-64" placeholder="Card number (printed on the card)" />
            <button type="button" class="btn btn-ghost" :disabled="!editCardUid" @click="linkEditCard">Link card</button>
          </div>
          <p class="text-xs text-slate-400 mt-1">Linking a new card replaces the old one. The number syncs to the gate machine automatically.</p>
          <p v-if="editCardMsg" class="text-sm mt-1 text-slate-600">{{ editCardMsg }}</p>
        </div>
      </form>
      <div class="card mb-4 flex flex-wrap gap-2 items-center">
        <input v-model="stuQuery" class="input flex-1 min-w-[200px]" placeholder="Search student, admission no, guardian name / phone…" />
        <select v-model="stuClass" class="input !w-auto">
          <option value="">All classes</option>
          <option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option>
        </select>
        <select v-model="stuStatus" class="input !w-auto">
          <option value="">All status</option>
          <option value="ACTIVE">Active</option>
          <option value="INACTIVE">Inactive</option>
          <option value="LEFT">Left (TC issued)</option>
        </select>
        <select v-model="stuMissing" class="input !w-auto">
          <option value="">Missing data: all</option>
          <option value="card">🪪 RFID card not linked</option>
          <option value="cardLinked">🪪 RFID card linked</option>
          <option value="mobile">📱 Mobile missing</option>
          <option value="dob">🎂 Date of birth missing</option>
          <option value="mother">Mother name missing</option>
          <option value="father">Father name missing</option>
          <option value="address">Address missing</option>
          <option value="photo">Photo missing</option>
        </select>
        <span v-if="stuMissing" class="text-sm font-semibold text-slate-600">{{ filteredStudents.length }} student(s)</span>
        <button v-if="filteredStudents.length" type="button" class="btn btn-ghost !py-1.5 text-xs" @click="printStudentCards(filteredStudents)">🖨 Print ID cards ({{ filteredStudents.length }})</button>
        <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="fillFatherNames">👨 Fill father name from guardian</button>
        <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="showBulkCards = !showBulkCards">🪪 Link RFID cards (bulk)</button>
      </div>
      <div v-if="showBulkCards" class="card mb-4">
        <div class="font-semibold text-sm mb-1">🪪 Link RFID cards — one class at a time</div>
        <p class="text-sm text-slate-500 mb-3">Pick a class, type each student's card number, then press Save all. Students whose card is already linked show it here — type a new number only to replace it.</p>
        <div class="flex flex-wrap items-center gap-2 mb-3">
          <select v-model="bulkClass" class="input !w-auto">
            <option value="">All classes</option>
            <option v-for="c in classrooms" :key="c.id" :value="c.id">Class {{ c.name }}{{ c.section ? "-" + c.section : "" }}</option>
          </select>
          <label class="flex items-center gap-1.5 text-sm"><input type="checkbox" v-model="bulkOnlyUnlinked" /> Only not linked</label>
          <span class="text-sm text-slate-500">{{ bulkRows.length }} student(s)</span>
        </div>
        <div class="max-h-[480px] overflow-auto border border-slate-200 rounded-xl">
          <table class="w-full text-sm">
            <thead class="bg-slate-50 sticky top-0"><tr><th class="text-left px-3 py-2">Student</th><th class="text-left px-3 py-2">Class</th><th class="text-left px-3 py-2">Card number</th></tr></thead>
            <tbody>
              <tr v-for="s in bulkRows" :key="s.id" class="border-t border-slate-100">
                <td class="px-3 py-1.5 font-medium">{{ s.fullName }} <span class="text-slate-400">({{ s.admissionNo }})</span></td>
                <td class="px-3 py-1.5">{{ className(s.classroomId) }}</td>
                <td class="px-3 py-1.5"><input v-model="bulkCards[s.id]" class="input !py-1.5" inputmode="numeric" :placeholder="s.cardLast4 ? 'Linked ••••' + s.cardLast4 : 'Type card number'" /></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="flex items-center gap-3 mt-3">
          <button type="button" class="btn btn-primary" :disabled="bulkBusy" @click="saveBulkCards">{{ bulkBusy ? "Saving…" : "Save all cards" }}</button>
          <span v-if="bulkResult" class="text-sm">{{ bulkResult }}</span>
        </div>
      </div>
      <datalist id="designation-options"><option value="Teacher" /><option value="Senior Teacher" /><option value="Assistant Teacher" /><option value="Co-ordinator" /><option value="Computer Operator" /><option value="Principal" /><option value="Vice Principal" /><option value="P.T. Teacher" /><option value="Office Staff" /></datalist>
      <div v-if="loading" class="card text-slate-500 animate-pulse mb-4">Loading students…</div>
      <div v-else-if="filteredStudents.length" class="grid sm:grid-cols-2 gap-3">
        <StudentCard v-for="s in stuPager.pageItems.value" :key="s.id" :student="s" :class-label="className(s.classroomId)">
          <template #actions>
            <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="startEdit(s)">Edit details</button>
            <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="printAdmissionForm(schoolInfo, s, className(s.classroomId))">🖨 Admission form</button>
            <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="printStudentCards([s])">🪪 ID card</button>
            <button v-if="canManage && s.status === 'ACTIVE'" type="button" class="btn btn-ghost !py-1.5 text-xs" @click="openTc(s)">🎓 Issue TC</button>
            <button v-if="canManage && s.status === 'LEFT'" type="button" class="btn btn-ghost !py-1.5 text-xs" @click="undoTc(s)">↩ Cancel TC</button>
            <button v-if="canManage" type="button" class="btn btn-ghost !py-1.5 text-xs !text-rose-600" @click="removeStudentRow(s)">Remove</button>
          </template>
        </StudentCard>
      </div>
      <p v-else class="card text-sm text-slate-400">{{ students.length ? "No students match — try a different search or filter." : "No students yet." }}</p>
      <div v-if="!loading" class="mt-3">
        <Pager :page="stuPager.page.value" :total-pages="stuPager.totalPages.value" :from="stuPager.from.value" :to="stuPager.to.value" :total="stuPager.total.value" @update:page="stuPager.page.value = $event" />
      </div>

      <div class="card mb-4">
        <div class="font-semibold text-sm mb-1">🪪 RFID card — link a student's card (gate machine)</div>
        <p class="text-sm text-slate-500 mb-2">The student's printed ID card is itself the RFID card. Type the number printed on the card once here — it syncs to the gate machine automatically. After that, the student just taps the card on the machine for entry &amp; exit, and parents get the alert in the app. Linking a new card replaces the student's old card.</p>
        <div class="flex flex-wrap gap-2 items-center">
          <select v-model="nfcStudentId" class="input !w-64" @change="loadNfcCards">
            <option value="">— Select student —</option>
            <option v-for="s in students" :key="s.id" :value="s.id">{{ s.fullName }} ({{ s.admissionNo }})</option>
          </select>
          <input v-model="nfcUid" class="input !w-56" placeholder="Card number (printed on the card)" />
          <button type="button" class="btn btn-primary" :disabled="!nfcStudentId || !nfcUid" @click="linkNfc">Link RFID card</button>
        </div>
        <p v-if="nfcMsg" class="text-sm mt-2">{{ nfcMsg }}</p>
        <div v-if="nfcStudentId && nfcCards.length" class="mt-2 space-y-1">
          <div v-for="c in nfcCards" :key="c.id" class="flex flex-wrap gap-2 items-center text-sm border rounded-lg px-3 py-2">
            <span class="font-medium">NFC ••••{{ c.uidLast4 || "????" }}</span>
            <span class="badge" :class="c.status === 'ACTIVE' ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ c.status }}</span>
            <span class="text-slate-500">Issued {{ fmtDate(c.issuedAt) }}<span v-if="c.lastUsedAt"> · Last used {{ fmtDate(c.lastUsedAt) }}</span></span>
            <button v-if="c.status === 'ACTIVE'" type="button" class="btn btn-ghost !py-1 ml-auto" @click="revokeNfc(c.id)">Revoke (lost)</button>
          </div>
        </div>
        <p v-else-if="nfcStudentId" class="text-sm text-slate-400 mt-2">No NFC card linked to this student yet.</p>
      </div>

      <!-- Phase 93: parent automatic judta hai (bacche ke record me
           guardian naam+mobile = OTP login). Purane manual
           Add/Link parent box shakir ke kehne par hataye. -->
      <form class="card grid md:grid-cols-3 gap-3 mb-4 !border-brand-300" @submit.prevent="quickAdmission">
        <div class="md:col-span-3 font-semibold">⚡ Quick admission — student + parent in one go</div>
        <div><label class="label">Admission No</label><input v-model="quick.admissionNo" required class="input" /></div>
        <div><label class="label">Student name</label><input v-model="quick.fullName" required class="input" /></div>
        <div><label class="label">Class</label><select v-model="quick.classroomId" class="input"><option value="">—</option><option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option></select></div>
        <div><label class="label">Parent name</label><input v-model="quick.parentName" class="input" /></div>
        <div><label class="label">Parent mobile</label><input v-model="quick.parentPhone" class="input" /></div>
        <div class="flex items-end"><button class="btn btn-primary w-full" :disabled="quickBusy">{{ quickBusy ? "Saving…" : "Admit student" }}</button></div>
      </form>
    </div>

    <div v-if="tab === 'teachers'">
      <form class="card grid md:grid-cols-4 gap-3 mb-4" @submit.prevent="addTeacher">
        <div class="md:col-span-4 font-semibold">Add teacher <span class="text-sm font-normal text-slate-500">— login is by mobile OTP.</span></div>
        <div><label class="label">Full name</label><input v-model="newTeacher.fullName" required class="input" /></div>
        <div><label class="label">📱 Mobile number (OTP login)</label><input v-model="newTeacher.phone" type="tel" inputmode="numeric" maxlength="13" required class="input" placeholder="10-digit mobile" /></div>
        <div><label class="label">Display name (parents see)</label><input v-model="newTeacher.displayName" class="input" /></div>
        <div><label class="label">Father / Husband name</label><input v-model="newTeacher.guardianName" class="input" /></div>
        <div class="md:col-span-2"><label class="label">Address</label><input v-model="newTeacher.address" class="input" /></div>
        <div class="flex items-end"><button class="btn btn-primary w-full">Add teacher</button></div>
      </form>
      <p v-if="phoneMsg" class="card mb-4 !py-2 text-sm text-brand-700">{{ phoneMsg }}</p>

      <div class="grid md:grid-cols-2 gap-4 mb-4">
        <form class="card grid gap-3" @submit.prevent="doAssign">
          <div class="font-semibold">Assign teacher → class + subject</div>
          <select v-model="assign.teacherId" required class="input"><option value="">Teacher…</option><option v-for="t in teachers.filter(x => x.role !== 'STAFF')" :key="t.id" :value="t.id">{{ t.displayName }}</option></select>
          <select v-model="assign.classroomId" required class="input"><option value="">Class…</option><option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option></select>
          <select v-model="assign.subjectId" required class="input"><option value="">Subject…</option><option v-for="s in subjects" :key="s.id" :value="s.id">{{ s.name }}</option></select>
          <button class="btn btn-primary">Save assignment</button>
        </form>
        <form class="card grid gap-3" @submit.prevent="doIncharge">
          <div class="font-semibold">Class incharge</div>
          <select v-model="incharge.teacherId" required class="input"><option value="">Teacher…</option><option v-for="t in teachers.filter(x => x.role !== 'STAFF')" :key="t.id" :value="t.id">{{ t.displayName }}</option></select>
          <select v-model="incharge.classroomId" required class="input"><option value="">Class…</option><option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option></select>
          <input v-model="incharge.effectiveFrom" type="date" class="input" />
          <button class="btn btn-primary">Save incharge</button>
        </form>
      </div>

      <div class="card mb-4">
        <div class="flex flex-wrap gap-2">
          <input v-model="teacherQuery" class="input flex-1 min-w-[200px]" placeholder="Search teacher by name…" />
          <button v-if="canManage && teachers.length" type="button" class="btn btn-ghost" @click="printTeacherCards(teachers)">🖨 Print all ID cards</button>
        </div>
        <p v-if="loading" class="text-sm text-slate-400 mt-2 animate-pulse">Loading teachers…</p>
        <p v-else-if="!filteredTeachers.length" class="text-sm text-slate-400 mt-2">{{ teachers.length ? "No teachers match your search." : "No teachers yet." }}</p>
      </div>
      <div class="grid md:grid-cols-2 gap-3">
        <div v-for="t in filteredTeachers" :key="t.id" class="card">
          <div class="flex items-start gap-3">
            <div class="font-semibold">{{ t.displayName }}</div>
            <span class="badge ml-auto" :class="t.isVisibleToParents ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ t.isVisibleToParents ? "Visible to parents" : "Hidden" }}</span>
          </div>
          <div class="text-sm text-slate-500 mt-1">
            <span v-for="a in t.classAssignments" :key="a.id" class="mr-2">{{ className(a.classroomId) }} · {{ a.subject?.name }}</span>
            <span v-if="!t.classAssignments?.length">No assignments yet</span>
          </div>
          <div class="text-sm text-brand-700" v-if="t.inchargeAssignments?.length">Incharge: {{ t.inchargeAssignments.map(a => className(a.classroomId)).join(", ") }}</div>
          <div class="text-sm mt-1">
            <span v-if="t.phone">📱 <b>{{ t.phone }}</b> <span class="text-slate-400">(OTP login)</span></span>
            <span v-else class="text-amber-700 font-semibold">📱 No mobile added — needed for OTP login</span>
          </div>
          <div v-if="canManage && phoneEditFor === t.id" class="flex flex-wrap gap-2 items-center mt-2">
            <input v-model="phoneDraft" type="tel" inputmode="numeric" maxlength="13" class="input !w-48" placeholder="10-digit mobile" />
            <button type="button" class="btn btn-primary !py-1.5" @click="saveTeacherPhone(t)">Save mobile</button>
            <button type="button" class="btn btn-ghost !py-1.5" @click="phoneEditFor = null">Cancel</button>
          </div>
          <div v-if="t.guardianName || t.address" class="text-sm text-slate-500 mt-1">
            <span v-if="t.guardianName">Father/Husband: <b class="text-slate-700">{{ t.guardianName }}</b></span>
            <span v-if="t.address" class="block">🏠 {{ t.address }}</span>
          </div>
          <div v-if="canManage && detailEditFor === t.id" class="grid gap-2 mt-2">
            <label class="label">📷 Photo (for ID card)</label>
            <div class="flex items-center gap-2"><img v-if="t.photoUrl" :src="t.photoUrl" class="w-10 h-12 rounded object-cover border" alt="" /><label class="btn btn-ghost !py-1.5 cursor-pointer">{{ t.photoUrl ? "Change photo" : "Upload photo" }}<input type="file" accept="image/*" class="hidden" @change="photoToDataUrl($event, (d) => saveTeacherPhoto(t, d))" /></label></div>
            <label class="label">👆 Fingerprint PIN (gate machine)</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.pin" class="input" inputmode="numeric" maxlength="10" :placeholder="t.pinLast4 ? 'PIN set — mobile number ••••' + t.pinLast4 : 'PIN (8-10 digits)'" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" :disabled="!detailDraft.pin" @click="saveDetailPin(t)">Set PIN</button>
            </div>
            <label class="label">🏫 Class incharge</label>
            <div class="flex gap-2">
              <select v-model="detailDraft.inchargeClassId" class="input">
                <option value="">— No class —</option>
                <option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option>
              </select>
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" :disabled="!detailDraft.inchargeClassId" @click="saveDetailIncharge(t)">Save incharge</button>
            </div>
            <label class="label">🏷 Designation (shown on ID card)</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.designation" class="input" list="designation-options" placeholder="Teacher" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" @click="saveTeacherDesignation(t)">Save</button>
            </div>
            <label class="label">🎂 Date of birth</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.dateOfBirth" type="date" class="input" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" @click="saveTeacherDob(t)">Save DOB</button>
            </div>
            <input v-model="detailDraft.guardianName" class="input" placeholder="Father / Husband name" />
            <input v-model="detailDraft.address" class="input" placeholder="Address" />
            <div class="flex gap-2">
              <button type="button" class="btn btn-primary !py-1.5" @click="saveDetail(t)">Save detail</button>
              <button type="button" class="btn btn-ghost !py-1.5" @click="detailEditFor = null">Cancel</button>
            </div>
          </div>
          <div class="text-sm mt-1 flex flex-wrap gap-x-3">
            <span v-if="t.pinLast4">👆 Fingerprint PIN ••••{{ t.pinLast4 }}</span>
            <span v-else class="text-slate-400">👆 Fingerprint PIN not set</span>
            <span v-if="t.cardLast4">🪪 Card ••••{{ t.cardLast4 }}</span>
            <span v-else class="text-slate-400">🪪 Card not linked</span>
          </div>
          <div v-if="canManage && cardEditFor === t.id" class="flex flex-wrap gap-2 items-center mt-2">
            <input v-model="cardDraft" type="text" inputmode="numeric" maxlength="12" class="input !w-52" placeholder="Number printed on the card" />
            <button type="button" class="btn btn-primary !py-1.5" @click="saveTeacherCard(t)">Link card</button>
            <button type="button" class="btn btn-ghost !py-1.5" @click="cardEditFor = null">Cancel</button>
          </div>
          <button v-if="canManage && phoneEditFor !== t.id" class="btn btn-ghost mt-3 !py-1.5" @click="phoneEditFor = t.id; phoneDraft = t.phone || ''; phoneMsg = ''">📱 {{ t.phone ? "Change mobile" : "Add mobile" }}</button>
          <button v-if="canManage && cardEditFor !== t.id" class="btn btn-ghost mt-3 !py-1.5 ml-2" @click="cardEditFor = t.id; cardDraft = ''; phoneMsg = ''">🪪 {{ t.cardLast4 ? "Change card" : "Link card" }}</button>
          <button v-if="canManage && detailEditFor !== t.id" class="btn btn-ghost mt-3 !py-1.5 ml-2" @click="detailEditFor = t.id; detailDraft = { address: t.address || '', guardianName: t.guardianName || '', pin: t.pinLast4 && t.phone ? t.phone : '', designation: t.designation || '', dateOfBirth: t.dateOfBirth ? String(t.dateOfBirth).slice(0, 10) : '', inchargeClassId: t.inchargeAssignments?.[0]?.classroomId || '' }">✏️ Detail</button>
          <button v-if="canManage" class="btn btn-ghost mt-3 !py-1.5 ml-2" @click="printTeacherCards([t])">🖨 ID card</button>
          <button v-if="canManage" class="btn btn-ghost mt-3 !py-1.5 !text-rose-600 ml-2" @click="removeTeacher(t)">🗑 Remove teacher</button>
          <a v-if="teacherWa(t)" :href="teacherWa(t)" target="_blank" rel="noopener" class="btn btn-ghost mt-3 !py-1.5 !text-emerald-600 ml-2">💬 WhatsApp</a>
        </div>
      </div>

      <!-- Phase 96: staff helpers — login nahi, sirf attendance -->
      <form class="card grid md:grid-cols-4 gap-3 mb-4 mt-4" @submit.prevent="addHelper">
        <div class="md:col-span-4 font-semibold">Add staff <span class="text-sm font-normal text-slate-500">— attendance by fingerprint PIN on the gate machine.</span></div>
        <div><label class="label">Full name</label><input v-model="newHelper.fullName" required class="input" /></div>
        <div><label class="label">📱 Mobile number</label><input v-model="newHelper.phone" type="tel" inputmode="numeric" maxlength="13" class="input" placeholder="10-digit mobile" /></div>
        <div><label class="label">Role</label><select v-model="newHelper.designation" class="input"><option>Staff</option><option>Assistant</option><option>Office Staff</option><option>Driver</option><option>Guard</option><option>Cleaner</option></select></div>
        <div class="flex items-end"><button class="btn btn-primary w-full">Add staff</button></div>
      </form>
      <div v-if="helpers.length" class="grid md:grid-cols-2 gap-3 mb-4">
        <div v-for="t in helpers" :key="t.id" class="card">
          <div class="flex items-start gap-3">
            <div class="font-semibold">{{ t.displayName }}</div>
            <span class="badge ml-auto bg-slate-100 text-slate-500">{{ t.designation || "Staff" }}</span>
          </div>
          <div v-if="t.guardianName || t.address" class="text-sm text-slate-500 mt-1">
            <span v-if="t.guardianName">Father/Husband: <b class="text-slate-700">{{ t.guardianName }}</b></span>
            <span v-if="t.address" class="block">🏠 {{ t.address }}</span>
          </div>
          <div v-if="t.phone" class="text-sm mt-1">📱 <b>{{ t.phone }}</b></div>
          <div class="text-sm mt-1 flex flex-wrap gap-x-3">
            <span v-if="t.pinLast4">👆 Fingerprint PIN ••••{{ t.pinLast4 }}</span>
            <span v-else class="text-amber-700 font-semibold">👆 PIN not set</span>
            <span v-if="t.cardLast4">🪪 Card ••••{{ t.cardLast4 }}</span>
          </div>
          <div v-if="canManage && detailEditFor === t.id" class="grid gap-2 mt-2">
            <label class="label">📷 Photo (for ID card)</label>
            <div class="flex items-center gap-2"><img v-if="t.photoUrl" :src="t.photoUrl" class="w-10 h-12 rounded object-cover border" alt="" /><label class="btn btn-ghost !py-1.5 cursor-pointer">{{ t.photoUrl ? "Change photo" : "Upload photo" }}<input type="file" accept="image/*" class="hidden" @change="photoToDataUrl($event, (d) => saveTeacherPhoto(t, d))" /></label></div>
            <label class="label">👆 Fingerprint PIN (gate machine)</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.pin" class="input" inputmode="numeric" maxlength="10" :placeholder="t.pinLast4 ? 'PIN set — mobile number ••••' + t.pinLast4 : 'PIN (8-10 digits)'" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" :disabled="!detailDraft.pin" @click="saveDetailPin(t)">Set PIN</button>
            </div>
            <label class="label">🏫 Class incharge</label>
            <div class="flex gap-2">
              <select v-model="detailDraft.inchargeClassId" class="input">
                <option value="">— No class —</option>
                <option v-for="c in classrooms" :key="c.id" :value="c.id">{{ c.name }}-{{ c.section }}</option>
              </select>
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" :disabled="!detailDraft.inchargeClassId" @click="saveDetailIncharge(t)">Save incharge</button>
            </div>
            <label class="label">🏷 Designation (shown on ID card)</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.designation" class="input" list="designation-options" placeholder="Teacher" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" @click="saveTeacherDesignation(t)">Save</button>
            </div>
            <label class="label">🎂 Date of birth</label>
            <div class="flex gap-2">
              <input v-model="detailDraft.dateOfBirth" type="date" class="input" />
              <button type="button" class="btn btn-primary !py-1.5 shrink-0" @click="saveTeacherDob(t)">Save DOB</button>
            </div>
            <input v-model="detailDraft.guardianName" class="input" placeholder="Father / Husband name" />
            <input v-model="detailDraft.address" class="input" placeholder="Address" />
            <div class="flex gap-2">
              <button type="button" class="btn btn-primary !py-1.5" @click="saveDetail(t)">Save detail</button>
              <button type="button" class="btn btn-ghost !py-1.5" @click="detailEditFor = null">Cancel</button>
            </div>
          </div>
          <button v-if="canManage && detailEditFor !== t.id" class="btn btn-ghost mt-3 !py-1.5" @click="detailEditFor = t.id; detailDraft = { address: t.address || '', guardianName: t.guardianName || '', pin: t.pinLast4 && t.phone ? t.phone : '', designation: t.designation || '', dateOfBirth: t.dateOfBirth ? String(t.dateOfBirth).slice(0, 10) : '', inchargeClassId: t.inchargeAssignments?.[0]?.classroomId || '' }">✏️ Detail</button>
          <button v-if="canManage" class="btn btn-ghost mt-3 !py-1.5 !text-rose-600 ml-2" @click="removeTeacher(t)">🗑 Remove</button>
        </div>
      </div>

      <div class="card mb-4 mt-4">
        <div class="font-semibold text-sm mb-1">👆 Staff fingerprint — gate machine PIN</div>
        <p class="text-sm text-slate-500 mb-2">The PIN is the mobile number — it is set automatically when a teacher/staff member is added. Enrol the fingerprint <b>on the machine under the same mobile number</b>; attendance is marked only when the fingerprint matches.</p>
        <div class="flex flex-wrap gap-2 items-center">
          <select v-model="fpTeacherId" class="input !w-64" @change="loadFpCards">
            <option value="">— Select teacher / staff —</option>
            <option v-for="t in teachers" :key="t.id" :value="t.id">{{ t.displayName }}</option>
          </select>
          <input v-model="fpPin" class="input !w-44" inputmode="numeric" maxlength="10" placeholder="PIN (8-10 digits)" />
          <button type="button" class="btn btn-primary" :disabled="!fpTeacherId || !fpPin" @click="saveFpPin">Set PIN</button>
          <button type="button" class="btn btn-ghost" @click="pinFromMobileAll">📱 Set all PINs = mobile number</button>
        </div>
        <p v-if="fpMsg" class="text-sm mt-2" :class="fpMsg.includes('set.') || fpMsg.includes('already') ? 'text-emerald-600' : 'text-rose-600'">{{ fpMsg }}</p>
        <div v-if="fpTeacherId && fpCards.length" class="mt-2 space-y-1">
          <div v-for="c in fpCards" :key="c.id" class="flex flex-wrap gap-2 items-center text-sm border rounded-lg px-3 py-2">
            <span>👆 PIN ••••{{ c.uidLast4 }}</span>
            <span class="badge" :class="c.status === 'ACTIVE' ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ c.status }}</span>
            <button v-if="c.status === 'ACTIVE'" type="button" class="btn btn-ghost !py-1 text-xs !text-rose-600 ml-auto" @click="revokeFp(c.id)">Revoke</button>
          </div>
        </div>
        <p v-else-if="fpTeacherId" class="text-sm text-slate-400 mt-2">No fingerprint PIN set for this teacher yet.</p>
        <div class="mt-3 pt-3 border-t border-slate-100">
          <div class="text-sm font-semibold mb-2">PIN status for all teachers — {{ teachers.filter(x => x.pinLast4).length }} set, {{ teachers.filter(x => !x.pinLast4).length }} remaining</div>
          <div class="flex flex-wrap gap-1.5">
            <span v-for="t in teachers" :key="t.id" class="text-xs px-2 py-1 rounded-full" :class="t.pinLast4 ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ t.displayName }} {{ t.pinLast4 ? '👆 ••••' + t.pinLast4 : '— no PIN' }}</span>
          </div>
        </div>
      </div>

      <!-- Phase 67: Staff & Parents ki logins — remove yahi se -->
      <div v-if="canManage" class="card mt-4">
        <div class="font-semibold mb-1">Logins — Staff &amp; Parents</div>
        <p class="text-sm text-slate-500 mb-2">To stop someone's login, press Remove — the reason is recorded and login stops immediately.</p>
        <div v-for="m in memberList" :key="m.id" class="flex flex-wrap items-center gap-2 py-2 border-b border-slate-50 last:border-0">
          <span class="font-semibold text-sm">{{ m.user?.fullName || "—" }}</span>
          <span class="badge bg-slate-100 text-slate-600">{{ m.role }}</span>
          <span class="text-sm text-slate-500">{{ m.user?.email || "" }}</span>
          <span v-if="m.role === 'PARENT' && m.children?.length" class="text-xs text-slate-400">🎓 {{ m.children.map((c) => c.name).join(", ") }}</span>
          <a v-if="pWaHref(m.user?.phone, m.user?.fullName)" :href="pWaHref(m.user?.phone, m.user?.fullName)" target="_blank" rel="noopener" class="inline-flex items-center px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[11px] font-bold ml-auto">💬 WhatsApp</a>
          <button type="button" class="btn btn-ghost !py-1.5 text-xs !text-rose-600" :class="pWaHref(m.user?.phone, m.user?.fullName) ? '' : 'ml-auto'" @click="openMemberRemove(m)">🗑 Remove</button>
        </div>
        <p v-if="!memberList.length" class="text-sm text-slate-400">No active staff/parent logins found.</p>
      </div>
    </div>

    <!-- Phase 99: TC modal -->
    <div v-if="tcTarget" class="fixed inset-0 z-40 bg-black/50 flex items-end sm:items-center justify-center p-3" @click.self="tcTarget = null">
      <div class="bg-white rounded-2xl w-full max-w-md p-4 text-left">
        <h2 class="font-extrabold">🎓 Transfer Certificate — {{ tcTarget.fullName }}</h2>
        <p class="text-sm text-slate-500 mt-1">Class {{ className(tcTarget.classroomId) }} · Adm {{ tcTarget.admissionNo }}. Issuing the TC marks the student as LEFT.</p>
        <label class="label mt-3">Date of leaving</label>
        <input v-model="tcForm.leavingDate" type="date" class="input" />
        <label class="label mt-2">Reason for leaving</label>
        <input v-model="tcForm.reason" class="input" placeholder="e.g. Family shifted" />
        <label class="label mt-2">Conduct</label>
        <select v-model="tcForm.conduct" class="input">
          <option>Excellent</option><option>Good</option><option>Satisfactory</option>
        </select>
        <label class="flex items-center gap-2 text-sm mt-3"><input type="checkbox" v-model="tcForm.duesClear" /> All fees / dues clear</label>
        <p v-if="tcError" class="text-sm text-rose-600 font-semibold mt-2">{{ tcError }}</p>
        <div v-if="!tcConfirm" class="flex gap-2 mt-4">
          <button type="button" class="btn btn-ghost" @click="tcTarget = null">Cancel</button>
          <button type="button" class="btn btn-primary flex-1" @click="tcConfirm = true">Continue →</button>
        </div>
        <div v-else class="mt-4 rounded-xl bg-rose-50 border border-rose-200 p-3">
          <div class="font-bold text-rose-700">⚠️ Are you sure?</div>
          <p class="text-sm text-rose-600 mt-1">TC will be issued for <b>{{ tcTarget.fullName }}</b> (Class {{ className(tcTarget.classroomId) }}, Adm {{ tcTarget.admissionNo }}). The student will be marked <b>LEFT</b> and removed from the active list.</p>
          <div class="flex gap-2 mt-3">
            <button type="button" class="btn btn-ghost flex-1" @click="tcConfirm = false">← Back</button>
            <button type="button" class="btn flex-1 !bg-rose-600 text-white" :disabled="tcBusy" @click="issueTc">{{ tcBusy ? "Issuing…" : "Yes, Issue TC" }}</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Phase 67: member remove modal -->
    <div v-if="pRemoveTarget" class="fixed inset-0 z-40 bg-black/50 flex items-end sm:items-center justify-center p-3" @click.self="pRemoveTarget = null">
      <div class="bg-white rounded-2xl w-full max-w-md p-4 text-left">
        <h2 class="font-extrabold">Remove {{ pRemoveTarget.user?.fullName || "member" }}?</h2>
        <p class="text-sm text-slate-500 mt-1">{{ pRemoveTarget.role }} · {{ pRemoveTarget.user?.email || "" }}<br />Login stops immediately on removal. The record stays.</p>
        <label class="label mt-3">Reason</label>
        <select v-model="pRemoveReason" class="input">
          <option v-for="r in P_REASONS" :key="r.v" :value="r.v">{{ r.label }}</option>
        </select>
        <label class="label mt-2">Note <span v-if="pRemoveReason === 'OTHER'">(required)</span></label>
        <input v-model="pRemoveNote" class="input" type="text" placeholder="Any note…" />
        <p v-if="pRemoveError" class="text-sm text-rose-600 font-semibold mt-2">{{ pRemoveError }}</p>
        <div class="flex gap-2 mt-4">
          <button type="button" class="btn btn-ghost" @click="pRemoveTarget = null">Cancel</button>
          <button type="button" class="btn !bg-rose-600 text-white" :disabled="pRemoveBusy" @click="confirmMemberRemove">{{ pRemoveBusy ? "Removing…" : "🗑 Remove" }}</button>
        </div>
      </div>
    </div>

  </div>
</template>
