// Phase 99: print-ready documents (Admission form + Transfer
// Certificate). Browser print window — school printer par seedha.
const esc = (v) => String(v ?? "—").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (d) => {
  if (!d) return "—";
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? "—" : dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};

function openPrint(title, bodyHtml) {
  const w = window.open("", "_blank");
  if (!w) return false;
  w.document.write(`<!DOCTYPE html><html><head><title>${esc(title)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: Georgia, 'Times New Roman', serif; color: #111; margin: 0; }
  .sheet { border: 2px solid #0a2436; padding: 28px 34px; }
  .head { text-align: center; border-bottom: 2px solid #0a2436; padding-bottom: 12px; margin-bottom: 6px; }
  .head img { width: 64px; height: 64px; object-fit: contain; }
  .school { font-size: 26px; font-weight: bold; letter-spacing: .4px; }
  .addr { font-size: 13px; color: #444; }
  .doc { text-align: center; font-size: 19px; font-weight: bold; text-decoration: underline; margin: 14px 0 4px; }
  .meta { display: flex; justify-content: space-between; font-size: 13px; margin: 8px 0 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 15px; }
  td { padding: 7px 8px; border-bottom: 1px dotted #999; vertical-align: top; }
  td.k { width: 42%; color: #333; }
  td.v { font-weight: bold; }
  .sign { display: flex; justify-content: space-between; margin-top: 56px; font-size: 14px; }
  .sign div { text-align: center; }
  .line { border-top: 1px solid #111; padding-top: 5px; min-width: 170px; }
  .note { font-size: 12px; color: #555; margin-top: 18px; }
</style></head><body>${bodyHtml}
<script>window.onload = () => setTimeout(() => window.print(), 250);<\/script>
</body></html>`);
  w.document.close();
  return true;
}

function head(school) {
  return `<div class="head">
    ${school.logoUrl ? `<img src="${esc(school.logoUrl)}" alt="" />` : ""}
    <div class="school">${esc(school.name || "School")}</div>
    ${school.address ? `<div class="addr">${esc(school.address)}</div>` : ""}
    ${school.phone ? `<div class="addr">Phone: ${esc(school.phone)}</div>` : ""}
  </div>`;
}

const row = (k, v) => `<tr><td class="k">${esc(k)}</td><td class="v">${esc(v)}</td></tr>`;

export function printAdmissionForm(school, s, classLabel) {
  const father = s.fatherName || s.guardian?.name;
  const body = `<div class="sheet">${head(school)}
    <div class="doc">ADMISSION FORM</div>
    <div class="meta"><span>Admission No: <b>${esc(s.admissionNo)}</b></span><span>Date: <b>${fmt(new Date())}</b></span></div>
    <table>
      ${row("Student Name", s.fullName)}
      ${row("Class", classLabel)}
      ${row("Roll No", s.rollNo)}
      ${row("Date of Birth", fmt(s.dateOfBirth))}
      ${row("Gender", s.gender)}
      ${row("Blood Group", s.bloodGroup)}
      ${row("Father's Name", father)}
      ${row("Mother's Name", s.motherName)}
      ${row("Guardian Mobile", s.guardian?.phone)}
      ${row("Address", s.address)}
    </table>
    <p class="note">I confirm that the above details are correct. I agree to follow the school rules and pay the fees on time.</p>
    <div class="sign">
      <div><div class="line">Parent / Guardian Signature</div></div>
      <div><div class="line">Principal Signature &amp; Seal</div></div>
    </div>
  </div>`;
  return openPrint(`Admission Form — ${s.fullName}`, body);
}

export function printTC(school, s, tc) {
  const father = s.fatherName || s.guardian?.name;
  const body = `<div class="sheet">${head(school)}
    <div class="doc">TRANSFER CERTIFICATE</div>
    <div class="meta"><span>TC No: <b>${esc(tc.tcNo)}</b></span><span>Date of Issue: <b>${fmt(new Date())}</b></span></div>
    <p style="font-size:15px">This is to certify that the following student studied in this school and has now left. The details are as per school records:</p>
    <table>
      ${row("Student Name", s.fullName)}
      ${row("Admission No", s.admissionNo)}
      ${row("Father's Name", father)}
      ${row("Mother's Name", s.motherName)}
      ${row("Date of Birth", fmt(s.dateOfBirth))}
      ${row("Class Last Studied", tc.classLabel)}
      ${row("Date of Admission", fmt(s.createdAt))}
      ${row("Date of Leaving", fmt(tc.leavingDate))}
      ${row("Reason for Leaving", tc.reason)}
      ${row("Conduct", tc.conduct)}
      ${row("Fees / Dues", tc.duesClear ? "All dues clear" : "Dues pending")}
    </table>
    <div class="sign">
      <div><div class="line">Class Teacher</div></div>
      <div><div class="line">Principal Signature &amp; Seal</div></div>
    </div>
  </div>`;
  return openPrint(`Transfer Certificate — ${s.fullName}`, body);
}

// Phase 100: marksheet — ek student ya poori class (har sheet
// alag page). Pass rule 33%; promoted line next class ke saath.
export function marksheetHtml(school, classroom, s, nextClassLabel) {
  const o = s.overall;
  const rows = s.rows.map((r) => `<tr>
    <td>${esc(r.subjectName)} <span style="color:#666;font-size:12px">(${esc(r.examName)})</span></td>
    <td style="text-align:center">${esc(r.maxMarks)}</td>
    <td style="text-align:center;font-weight:bold">${esc(r.marksObtained)}</td>
    <td style="text-align:center">${esc(r.percentage)}%</td>
    <td style="text-align:center">${esc(r.grade)}</td></tr>`).join("");
  const result = !o ? "—" : o.pass
    ? (nextClassLabel ? `PASS — Promoted to Class ${nextClassLabel}` : "PASS")
    : "FAIL — Repeat in same class";
  return `<div class="sheet" style="page-break-after:always">${head(school)}
    <div class="doc">MARKSHEET</div>
    <div class="meta"><span>Class: <b>${esc(classroom.name)}${classroom.section ? "-" + esc(classroom.section) : ""}</b></span><span>Adm No: <b>${esc(s.admissionNo)}</b></span></div>
    <table>
      ${row("Student Name", s.fullName)}
      ${row("Father's Name", s.fatherName)}
      ${row("Mother's Name", s.motherName)}
      ${s.rollNo ? row("Roll No", s.rollNo) : ""}
    </table>
    <table style="margin-top:16px">
      <tr style="background:#0a2436;color:#fff"><td><b>Subject</b></td><td style="text-align:center"><b>Max</b></td><td style="text-align:center"><b>Obtained</b></td><td style="text-align:center"><b>%</b></td><td style="text-align:center"><b>Grade</b></td></tr>
      ${rows || '<tr><td colspan="5">No marks entered yet.</td></tr>'}
      ${o ? `<tr style="font-weight:bold;background:#eef4f8"><td>Total</td><td style="text-align:center">${esc(o.totalMax)}</td><td style="text-align:center">${esc(o.totalObtained)}</td><td style="text-align:center">${esc(o.percentage)}%</td><td style="text-align:center">${esc(o.grade)}</td></tr>` : ""}
    </table>
    <table style="margin-top:14px">
      ${s.rank ? row("Class Rank", s.rank) : ""}
      ${s.attendancePct !== null && s.attendancePct !== undefined ? row("Attendance", `${s.attendancePct}%`) : ""}
      ${row("Result", result)}
    </table>
    <div class="sign">
      <div><div class="line">Class Teacher</div></div>
      <div><div class="line">Principal Signature &amp; Seal</div></div>
    </div>
  </div>`;
}

export function printMarksheets(school, classroom, students, nextClassLabel) {
  const body = students.map((s) => marksheetHtml(school, classroom, s, nextClassLabel)).join("");
  return openPrint(`Marksheets — Class ${classroom.name}`, body);
}
