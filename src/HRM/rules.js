// HRM/rules.js — Module 20 "Nhân sự (HRM)", chức năng Tăng ca: kiểm dữ liệu phiếu, giờ, quy trình duyệt, thao tác được phép, tổng hợp.
// Không truy cập DB — kiểm thử ở tools/hr-unit.js. Frontend có bản mô tả nhãn + cách tính giờ ở pagesHrm/shared/meta.js.
//
// Theo mẫu giấy "BẢNG KẾ HOẠCH TĂNG CA" (IQ-THLA-TH-019.B2):
//   Lập phiếu (1 ngày · 1 phòng / tổ; mỗi dòng = 1 mã hàng) — nhân viên tăng ca: chọn đích danh HOẶC chỉ ghi số người
//   Duyệt 4 cấp như 4 ô ký của mẫu giấy (sql/23): 1 Tổ trưởng → 2 Trưởng bộ phận → 3 TP Sản xuất → 4 Lãnh đạo.
//     Admin cài DANH SÁCH người từng cấp (theo phòng hoặc "mọi phòng"); người lập CHỌN 1 người mỗi cấp trong danh sách.
//     Người lập tự chọn chính mình ở 1 cấp (vd tổ trưởng tự lập) → cấp đó coi như đã ký luôn.
//   pending ──duyệt lần lượt từng cấp──► approved
//   pending ──reject──► rejected (hết) · ──return──► returned ──sửa & gửi lại──► pending (duyệt lại từ đầu)
//   approved ──report (từ ngày tăng ca: giờ thật, SL thực hiện, ai có mặt)──► reported ──confirm (quản lý)──► confirmed
//   reported/confirmed ──unconfirm (quản lý: "báo lại")──► approved
//   pending/returned/approved ──cancel──► cancelled
const { DateTime } = require('luxon');

class ValidationError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

const STATUSES = ['pending', 'approved', 'reported', 'confirmed', 'returned', 'rejected', 'cancelled'];
/** Phiếu tính vào tổng hợp (mặc định): đã duyệt trở đi */
const COUNTED = ['approved', 'reported', 'confirmed'];
/** Đã báo thực hiện → tổng hợp lấy số thực tế */
const ACTUAL = ['reported', 'confirmed'];
const STEPS = [
  { stepNo: 1, name: 'Tổ trưởng' },
  { stepNo: 2, name: 'Trưởng bộ phận' },
  { stepNo: 3, name: 'TP Sản xuất' },
  { stepNo: 4, name: 'Lãnh đạo' },
];
const STEP_NOS = STEPS.map((s) => s.stepNo);
/** Cấp từ đó trở lên là "quản lý": xem phiếu của phòng / tổng hợp, xác nhận kết quả. Tổ trưởng (cấp 1) chỉ xem phiếu mình duyệt. */
const MANAGER_STEP = 2;
const stepName = (n) => STEPS.find((s) => s.stepNo === Number(n))?.name || `Cấp ${n}`;

const LIMITS = { lines: 50, workersPerLine: 200, maxHours: 16, pastDays: 7, futureDays: 60 };

const ZONE = 'Asia/Ho_Chi_Minh';
const str = (v, max) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
const strOrNull = (v, max) => str(v, max) || null;
const nowVn = () => DateTime.now().setZone(ZONE);
const now = () => nowVn().toFormat("yyyy-MM-dd'T'HH:mm:ss");
const today = () => nowVn().toFormat('yyyy-MM-dd');
const ids = (arr, max = 500) =>
  [...new Set((Array.isArray(arr) ? arr : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
const idOrNull = (v) => {
  const n = Number(v);
  return v !== null && v !== '' && v !== undefined && Number.isInteger(n) && n > 0 ? n : null;
};
const round2 = (x) => Math.round(x * 100) / 100;

/** Số nguyên ≥ 0 (cho phép "1.200" / "1,200" kiểu VN) hoặc null; sai → lỗi */
function qty(v, label, max = 100000000) {
  if (v === undefined || v === null || v === '') return null;
  const s = typeof v === 'number' ? String(v) : String(v).trim().replace(/[.,\s](?=\d{3}(\D|$))/g, '');
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new ValidationError(`${label}: phải là số nguyên từ 0 đến ${max.toLocaleString('vi-VN')}`);
  return n;
}

/** 'H:mm' / 'HH:mm' / 'HHhmm' → 'HH:mm' hoặc null */
function hm(v) {
  const m = /^(\d{1,2})\s*[:hH.]\s*(\d{2})?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2] || 0);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
/** Số giờ từ bắt đầu tới kết thúc ('HH:mm'); kết thúc ≤ bắt đầu = qua đêm. Làm tròn 2 số lẻ. */
function hoursBetween(start, end) {
  const a = hm(start);
  const b = hm(end);
  if (!a || !b) return null;
  const d = (minutes(b) - minutes(a) + 1440) % 1440;
  return round2(d / 60);
}

/** 'YYYY-MM-DD' hợp lệ hoặc null */
function ymd(v) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = DateTime.fromISO(s, { zone: ZONE });
  return d.isValid && d.year >= 2020 && d.year <= 2100 ? s : null;
}
const addDays = (s, n) => DateTime.fromISO(s, { zone: ZONE }).plus({ days: n }).toFormat('yyyy-MM-dd');

/* ============================ PHIẾU ============================ */

function normalizeWorkers(list, lineNo) {
  const out = [];
  const seen = new Set();
  for (const w of Array.isArray(list) ? list : []) {
    const userId = idOrNull(w?.userId);
    const fullName = str(w?.fullName, 150);
    if (!fullName && !userId) continue;
    const key = userId ? `u${userId}` : `n${fullName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ userId, msnv: strOrNull(w?.msnv, 50), fullName: fullName || `#${userId}` });
  }
  if (out.length > LIMITS.workersPerLine) throw new ValidationError(`Dòng ${lineNo}: tối đa ${LIMITS.workersPerLine} người`);
  return out;
}

function normalizeLine(x, i) {
  const n = i + 1;
  const startTime = hm(x?.startTime);
  const endTime = hm(x?.endTime);
  if (!startTime || !endTime) throw new ValidationError(`Dòng ${n}: nhập giờ bắt đầu và kết thúc (vd 17:00 – 20:00)`);
  const plannedHours = hoursBetween(startTime, endTime);
  if (!(plannedHours > 0) || plannedHours > LIMITS.maxHours) {
    throw new ValidationError(`Dòng ${n}: thời gian tăng ca phải từ vài phút tới ${LIMITS.maxHours} giờ (đang là ${plannedHours} giờ)`);
  }
  const itemCode = strOrNull(x?.itemCode, 100);
  const jobDesc = strOrNull(x?.jobDesc, 300);
  if (!itemCode && !jobDesc) throw new ValidationError(`Dòng ${n}: nhập mã hàng hoặc công việc`);
  const workers = normalizeWorkers(x?.workers, n);
  const asked = qty(x?.requiredPeople, `Dòng ${n} — số người yêu cầu`, 1000);
  const requiredPeople = workers.length || asked || 0;
  if (!requiredPeople) throw new ValidationError(`Dòng ${n}: chọn nhân viên tăng ca hoặc nhập số người yêu cầu`);
  return {
    seq: n,
    customer: strOrNull(x?.customer, 100),
    itemCode,
    fabricColor: strOrNull(x?.fabricColor, 100),
    fabricSize: strOrNull(x?.fabricSize, 100),
    printColor: strOrNull(x?.printColor, 100),
    printTimes: qty(x?.printTimes, `Dòng ${n} — số lần in`, 1000),
    orderQty: qty(x?.orderQty, `Dòng ${n} — SL đơn`),
    receivedQty: qty(x?.receivedQty, `Dòng ${n} — SL nhận`),
    remainingQty: qty(x?.remainingQty, `Dòng ${n} — SL tồn`),
    outputPerHour: qty(x?.outputPerHour, `Dòng ${n} — KHSX`),
    startTime,
    endTime,
    plannedHours,
    unitName: strOrNull(x?.unitName, 100),
    jobDesc,
    requiredPeople,
    note: strOrNull(x?.note, 500),
    workers,
  };
}

/**
 * Kiểm + chuẩn hoá phiếu gửi lên.
 * @returns { workDate, departmentId, teamId, note, lines: [...] }
 */
function normalizePlan(body, { todayYmd = today() } = {}) {
  const workDate = ymd(body?.workDate);
  if (!workDate) throw new ValidationError('Chọn ngày tăng ca');
  if (workDate < addDays(todayYmd, -LIMITS.pastDays)) throw new ValidationError(`Chỉ đăng ký bù được tăng ca trong ${LIMITS.pastDays} ngày gần đây`);
  if (workDate > addDays(todayYmd, LIMITS.futureDays)) throw new ValidationError(`Chỉ đăng ký trước tối đa ${LIMITS.futureDays} ngày`);
  const departmentId = idOrNull(body?.departmentId);
  if (!departmentId) throw new ValidationError('Chọn phòng ban');
  const raw = Array.isArray(body?.lines) ? body.lines : [];
  if (!raw.length) throw new ValidationError('Phiếu phải có ít nhất 1 dòng');
  if (raw.length > LIMITS.lines) throw new ValidationError(`Tối đa ${LIMITS.lines} dòng / phiếu`);
  const lines = raw.map(normalizeLine);
  return { workDate, departmentId, teamId: idOrNull(body?.teamId), note: strOrNull(body?.note, 1000), lines };
}

/** Khoá người: userId hoặc tên (người không có tài khoản) */
const personKey = (w) => (w.userId ? `u${w.userId}` : `n${String(w.fullName || '').toLowerCase()}`);

/**
 * Số tổng kế hoạch của phiếu. Người = người đích danh (không trùng giữa các dòng) + "số người yêu cầu" của dòng không chọn người.
 * Giờ công = Σ người × giờ của từng dòng.
 */
function planTotals(lines) {
  const named = new Set();
  let unnamed = 0;
  let hours = 0;
  for (const l of lines) {
    const ws = l.workers || [];
    if (ws.length) ws.forEach((w) => named.add(personKey(w)));
    else unnamed += l.requiredPeople || 0;
    hours += (ws.length || l.requiredPeople || 0) * (l.plannedHours || 0);
  }
  return { lineCount: lines.length, plannedPeople: named.size + unnamed, plannedHours: round2(hours) };
}

/* ============================ QUY TRÌNH DUYỆT ============================ */

/**
 * Danh sách người chọn được ở từng cấp cho 1 phòng = người cài riêng cho phòng đó (lên trước) + người cài cho "mọi phòng".
 * @param rows [{ stepNo, departmentId (null = mọi phòng), userId }] — chỉ người còn làm việc
 * @returns { [stepNo]: [userId, …] }
 */
function candidates(rows, departmentId) {
  const out = {};
  for (const s of STEPS) {
    const mine = rows.filter((r) => Number(r.stepNo) === s.stepNo && r.departmentId != null && Number(r.departmentId) === Number(departmentId));
    const all = rows.filter((r) => Number(r.stepNo) === s.stepNo && r.departmentId == null);
    out[s.stepNo] = ids([...mine, ...all].map((r) => r.userId));
  }
  return out;
}

/** body.approvers: [{ stepNo, userId }] hoặc { [stepNo]: userId } → { [stepNo]: userId } */
function normalizePicks(v) {
  const out = {};
  const list = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.entries(v).map(([stepNo, userId]) => ({ stepNo, userId })) : [];
  for (const x of list) {
    const n = Number(x?.stepNo);
    const u = idOrNull(x?.userId);
    if (STEP_NOS.includes(n) && u) out[n] = u;
  }
  return out;
}

/**
 * Quy trình duyệt của phiếu theo người lập đã chọn: mỗi cấp đúng 1 người, phải nằm trong danh sách của cấp đó.
 * Người lập chọn chính mình → cấp đó tự ký (self). Cấp chưa cài ai → lỗi (admin phải cài).
 * @param rows   hr_OtApprovers còn hiệu lực
 * @param picks  body.approvers
 * @returns { steps: [{ stepNo, name, userIds: [id] }] (cần duyệt), self: [{ stepNo, name, userId }] (người lập tự ký) }
 */
function resolveFlow(rows, departmentId, creatorId, picks) {
  const cand = candidates(rows, departmentId);
  const chosen = normalizePicks(picks);
  const steps = [];
  const self = [];
  for (const s of STEPS) {
    if (!cand[s.stepNo].length) {
      throw new ValidationError(`Chưa cài người duyệt cấp "${s.name}" cho phòng này — báo admin module Nhân sự (Trang quản trị → Người duyệt)`);
    }
    const u = chosen[s.stepNo];
    if (!u) throw new ValidationError(`Chọn người duyệt cấp "${s.name}"`);
    if (!cand[s.stepNo].includes(u)) {
      throw new ValidationError(`Người được chọn ở cấp "${s.name}" không có trong danh sách người duyệt của phòng này — tải lại trang rồi chọn lại`);
    }
    if (u === Number(creatorId)) self.push({ stepNo: s.stepNo, name: s.name, userId: u });
    else steps.push({ stepNo: s.stepNo, name: s.name, userIds: [u] });
  }
  return { steps, self };
}

/** Dòng hr_OtApprovals cần tạo: cấp người lập tự ký = 'approved'; cấp cần duyệt đầu tiên 'pending', sau đó 'waiting' */
function approvalRows(flow) {
  const first = flow.steps[0]?.stepNo;
  return [
    ...(flow.self || []).map((x) => ({ stepNo: x.stepNo, userId: x.userId, status: 'approved', self: true })),
    ...flow.steps.flatMap((s) => s.userIds.map((userId) => ({ stepNo: s.stepNo, userId, status: s.stepNo === first ? 'pending' : 'waiting', self: false }))),
  ].sort((a, b) => a.stepNo - b.stepNo);
}

/* ============================ VAI TRÒ + THAO TÁC ============================ */

/**
 * @param x { userId, isAdmin, scopes: [{ stepNo, departmentId }] } — scopes = dòng hr_OtApprovers của người này
 * Quản lý (xem tổng hợp, xem mọi phiếu trong phạm vi) = admin module 20 hoặc người duyệt; phạm vi "mọi phòng" = admin / người duyệt mọi phòng.
 */
function actorOf({ userId, isAdmin, scopes = [] }) {
  const mgr = scopes.filter((s) => Number(s.stepNo) >= MANAGER_STEP); // tổ trưởng không có phạm vi phòng
  const all = !!isAdmin || mgr.some((s) => s.departmentId == null);
  scopes = mgr;
  return {
    userId: Number(userId),
    isAdmin: !!isAdmin,
    isManager: !!isAdmin || scopes.length > 0,
    scopeAll: all,
    deptIds: all ? [] : ids(scopes.map((s) => s.departmentId)),
  };
}

/**
 * Người xác nhận kết quả = người duyệt cấp quản lý thấp nhất (thường là Trưởng bộ phận) mà KHÔNG phải người lập
 * (không ai tự xác nhận báo cáo của mình); phiếu không có ai → chỉ admin. Cùng luật với SQL CONFIRMER_SQL (plans.js, index.js).
 */
function confirmerIds(approvals, createdBy) {
  const others = (approvals || []).filter((a) => Number(a.userId) !== Number(createdBy));
  if (!others.length) return [];
  const mgr = others.filter((a) => Number(a.stepNo) >= MANAGER_STEP);
  const pool = mgr.length ? mgr : others;
  const min = Math.min(...pool.map((a) => Number(a.stepNo)));
  return ids(pool.filter((a) => Number(a.stepNo) === min).map((a) => a.userId));
}
/** Tổ trưởng của phiếu (cấp 1) — báo thực hiện được như người lập */
const leaderIds = (approvals) => ids((approvals || []).filter((a) => Number(a.stepNo) === 1).map((a) => a.userId));

/**
 * @param p          phiếu { status, createdBy, departmentId, currentStep, workDate }
 * @param a          actorOf(...)
 * @param approvals  [{ stepNo, userId, status }]
 * @param workers    [{ userId }]
 */
function canView(p, a, approvals = [], workers = []) {
  return a.isAdmin || a.scopeAll || Number(p.createdBy) === a.userId || a.deptIds.includes(Number(p.departmentId))
    || approvals.some((x) => Number(x.userId) === a.userId) || workers.some((w) => Number(w.userId) === a.userId);
}

const ACTIONS = ['approve', 'reject', 'return', 'cancel', 'report', 'confirm', 'unconfirm', 'comment', 'delete'];

function allowedActions(p, a, approvals = [], { todayYmd = today() } = {}) {
  const out = [];
  const creator = Number(p.createdBy) === a.userId;
  const confirmer = a.isAdmin || confirmerIds(approvals, p.createdBy).includes(a.userId);
  const leader = leaderIds(approvals).includes(a.userId);
  const myTurn = p.status === 'pending'
    && approvals.some((x) => Number(x.userId) === a.userId && x.status === 'pending' && Number(x.stepNo) === Number(p.currentStep));
  if (myTurn) out.push('approve', 'reject', 'return');
  // chưa ai duyệt (cấp người lập tự ký không tính)
  const untouched = !approvals.some((x) => ['approved', 'rejected', 'returned'].includes(x.status) && Number(x.userId) !== Number(p.createdBy));
  if ((creator || a.isAdmin) && (p.status === 'returned' || (p.status === 'pending' && untouched))) out.push('edit');
  if ((creator || a.isAdmin) && ['pending', 'returned', 'approved'].includes(p.status)) out.push('cancel');
  const started = String(p.workDate || '') <= todayYmd;
  if (['approved', 'reported'].includes(p.status) && started && (creator || leader || confirmer)) out.push('report');
  if (p.status === 'reported' && confirmer) out.push('confirm');
  if (['reported', 'confirmed'].includes(p.status) && confirmer) out.push('unconfirm');
  out.push('comment');
  if (a.isAdmin || (creator && ['cancelled', 'rejected', 'returned'].includes(p.status))) out.push('delete');
  return out;
}

/** Ý kiến bắt buộc khi từ chối / trả lại / huỷ / báo lại / bình luận */
function needNote(action) {
  return ['reject', 'return', 'cancel', 'unconfirm', 'comment'].includes(action);
}

/* ============================ BÁO THỰC HIỆN ============================ */

/**
 * @param body  { lines: [{ lineId, actualStart, actualEnd, actualPeople, actualQty }], workers: [{ workerId, attended, actualHours }] }
 * @param lines dòng hiện có (DB): [{ lineId, seq, startTime, endTime, requiredPeople }]
 * @param workers người hiện có (DB): [{ workerId, lineId, userId, fullName }]
 * @returns { lines: [...], workers: [...], totals: { actualPeople, actualHours, actualQty } }
 */
function normalizeReport(body, lines, workers) {
  const inLines = new Map((Array.isArray(body?.lines) ? body.lines : []).map((x) => [Number(x?.lineId), x]));
  const inWorkers = new Map((Array.isArray(body?.workers) ? body.workers : []).map((x) => [Number(x?.workerId), x]));
  const outLines = [];
  const outWorkers = [];
  const present = new Set();
  let unnamed = 0;
  let hours = 0;
  let qtySum = 0;
  let hasQty = false;
  for (const l of lines) {
    const x = inLines.get(Number(l.lineId)) || {};
    const n = l.seq;
    const actualStart = hm(x.actualStart) || l.startTime;
    const actualEnd = hm(x.actualEnd) || l.endTime;
    const lh = hoursBetween(actualStart, actualEnd);
    if (lh > LIMITS.maxHours) throw new ValidationError(`Dòng ${n}: giờ thực tế quá ${LIMITS.maxHours} giờ`);
    const ws = workers.filter((w) => Number(w.lineId) === Number(l.lineId));
    let people;
    if (ws.length) {
      people = 0;
      for (const w of ws) {
        const y = inWorkers.get(Number(w.workerId)) || {};
        const attended = y.attended !== false && y.attended !== 0 && y.attended !== '0';
        let h = 0;
        if (attended) {
          h = y.actualHours === undefined || y.actualHours === null || y.actualHours === '' ? lh : Number(y.actualHours);
          if (!(h >= 0) || h > LIMITS.maxHours) throw new ValidationError(`Dòng ${n} — ${w.fullName}: số giờ không hợp lệ`);
          h = round2(h);
          people++;
          present.add(personKey(w));
        }
        hours += h;
        outWorkers.push({ workerId: Number(w.workerId), attended, actualHours: h });
      }
    } else {
      people = qty(x.actualPeople, `Dòng ${n} — số người thực tế`, 1000);
      if (people === null) people = l.requiredPeople || 0;
      unnamed += people;
      hours += people * lh;
    }
    const aq = qty(x.actualQty, `Dòng ${n} — SL thực hiện`);
    if (aq !== null) { qtySum += aq; hasQty = true; }
    outLines.push({ lineId: Number(l.lineId), actualStart, actualEnd, actualHours: lh, actualPeople: people, actualQty: aq });
  }
  return {
    lines: outLines,
    workers: outWorkers,
    totals: { actualPeople: present.size + unnamed, actualHours: round2(hours), actualQty: hasQty ? qtySum : null },
  };
}

/* ============================ TỔNG HỢP ============================ */

/**
 * Tổng hợp tăng ca. Phiếu đã báo thực hiện → số thực tế; còn lại → số kế hoạch.
 * @param plans   [{ planId, workDate, departmentId, departmentName, teamId, teamName, status }]
 * @param lines   [{ lineId, planId, requiredPeople, plannedHours, actualPeople, actualHours, actualQty, orderQty }]
 * @param workers [{ workerId, lineId, planId, userId, msnv, fullName, attended, actualHours }]
 * @returns { totals, byDay, byTeam, byEmployee }
 */
function summarize(plans, lines, workers) {
  const planOf = new Map(plans.map((p) => [Number(p.planId), p]));
  const wByLine = new Map();
  for (const w of workers) {
    const k = Number(w.lineId);
    if (!wByLine.has(k)) wByLine.set(k, []);
    wByLine.get(k).push(w);
  }
  const totals = { plans: plans.length, lines: 0, people: 0, manHours: 0, actualQty: 0, plannedManHours: 0 };
  const byDay = new Map();
  const byTeam = new Map();
  const byEmp = new Map();
  const peopleOfPlan = new Map(); // planId → Set người (đích danh) + số không tên
  const bump = (map, key, init, fn) => { if (!map.has(key)) map.set(key, init()); fn(map.get(key)); };

  for (const l of lines) {
    const p = planOf.get(Number(l.planId));
    if (!p) continue;
    const actual = ACTUAL.includes(p.status);
    const ws = wByLine.get(Number(l.lineId)) || [];
    const lh = Number(actual ? l.actualHours ?? l.plannedHours : l.plannedHours) || 0;
    let people = 0;
    let mh = 0;
    const planned = (ws.length || Number(l.requiredPeople) || 0) * (Number(l.plannedHours) || 0);
    if (!peopleOfPlan.has(p.planId)) peopleOfPlan.set(p.planId, { named: new Set(), unnamed: 0 });
    const pp = peopleOfPlan.get(p.planId);
    if (ws.length) {
      for (const w of ws) {
        const attended = actual ? w.attended !== false && w.attended !== 0 : true;
        const h = actual ? (attended ? Number(w.actualHours ?? lh) || 0 : 0) : Number(l.plannedHours) || 0;
        if (attended) { people++; pp.named.add(personKey(w)); }
        mh += h;
        const ek = personKey(w);
        bump(byEmp, ek, () => ({ key: ek, userId: w.userId || null, msnv: w.msnv || null, fullName: w.fullName, departmentName: p.departmentName,
          teamName: p.teamName, days: new Set(), shifts: 0, absent: 0, hours: 0, plannedHours: 0 }), (e) => {
          e.plannedHours += Number(l.plannedHours) || 0;
          if (attended) { e.days.add(p.workDate); e.shifts++; e.hours += h; } else e.absent++;
        });
      }
    } else {
      people = Number(actual ? l.actualPeople ?? l.requiredPeople : l.requiredPeople) || 0;
      mh = people * lh;
      pp.unnamed += people;
    }
    const q = actual ? Number(l.actualQty) || 0 : 0;
    totals.lines++;
    totals.manHours += mh;
    totals.plannedManHours += planned;
    totals.actualQty += q;
    bump(byDay, p.workDate, () => ({ workDate: p.workDate, plans: new Set(), lines: 0, people: 0, manHours: 0, actualQty: 0 }), (d) => {
      d.plans.add(p.planId); d.lines++; d.people += people; d.manHours += mh; d.actualQty += q;
    });
    const tk = `${p.departmentId}|${p.teamId || ''}`;
    bump(byTeam, tk, () => ({ key: tk, departmentId: p.departmentId, departmentName: p.departmentName, teamId: p.teamId || null, teamName: p.teamName || null,
      plans: new Set(), days: new Set(), lines: 0, people: 0, manHours: 0, plannedManHours: 0, actualQty: 0 }), (t) => {
      t.plans.add(p.planId); t.days.add(p.workDate); t.lines++; t.people += people; t.manHours += mh; t.plannedManHours += planned; t.actualQty += q;
    });
  }
  for (const v of peopleOfPlan.values()) totals.people += v.named.size + v.unnamed;
  const fin = (o) => ({ ...o, manHours: round2(o.manHours), ...(o.plannedManHours !== undefined ? { plannedManHours: round2(o.plannedManHours) } : {}) });
  return {
    totals: { ...totals, manHours: round2(totals.manHours), plannedManHours: round2(totals.plannedManHours) },
    byDay: [...byDay.values()].map((d) => fin({ ...d, plans: d.plans.size })).sort((a, b) => a.workDate.localeCompare(b.workDate)),
    byTeam: [...byTeam.values()].map((t) => fin({ ...t, plans: t.plans.size, days: t.days.size }))
      .sort((a, b) => String(a.departmentName).localeCompare(String(b.departmentName), 'vi') || String(a.teamName || '').localeCompare(String(b.teamName || ''), 'vi')),
    byEmployee: [...byEmp.values()].map((e) => ({ ...e, days: e.days.size, hours: round2(e.hours), plannedHours: round2(e.plannedHours) }))
      .sort((a, b) => b.hours - a.hours || String(a.fullName).localeCompare(String(b.fullName), 'vi')),
  };
}

/* ============================ THÔNG BÁO ============================ */

const ACTION_TEXT = {
  create: 'gửi phiếu tăng ca cần bạn duyệt',
  resubmit: 'đã sửa và gửi lại phiếu tăng ca',
  approve: 'đã duyệt phiếu tăng ca',
  reject: 'từ chối phiếu tăng ca',
  return: 'trả lại phiếu tăng ca để sửa',
  cancel: 'huỷ phiếu tăng ca',
  report: 'đã báo thực hiện tăng ca — cần bạn xác nhận',
  confirm: 'đã xác nhận kết quả tăng ca',
  unconfirm: 'yêu cầu báo lại kết quả tăng ca',
  comment: 'bình luận phiếu tăng ca',
};

/** Mã hiển thị: 12 → TC-0012 */
const code = (id) => `TC-${String(id).padStart(4, '0')}`;

module.exports = {
  ValidationError, STATUSES, COUNTED, ACTUAL, STEPS, STEP_NOS, MANAGER_STEP, LIMITS, ACTIONS, ACTION_TEXT,
  stepName, str, now, today, ids, idOrNull, round2, qty, hm, hoursBetween, ymd, addDays,
  normalizePlan, planTotals, personKey, candidates, normalizePicks, resolveFlow, approvalRows, actorOf, confirmerIds, leaderIds, canView, allowedActions, needNote,
  normalizeReport, summarize, code,
};
