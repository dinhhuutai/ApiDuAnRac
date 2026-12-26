// HRM/report.js — tổng hợp tăng ca (quản lý: theo ngày / tổ / nhân viên + chi tiết để xuất Excel) và "Tăng ca của tôi".
// Tính ở Node bằng rules.summarize (phiếu đã báo thực hiện → số thực tế, còn lại → số kế hoạch).
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, moduleAdmin, dt, d10, parseId, httpError, handleError, ok, loadActor } = C;
const dec = (v) => (v === null || v === undefined ? null : Number(v));

/** Khoảng ngày từ query (mặc định: tháng này), tối đa 366 ngày */
function range(q) {
  const t = P.today();
  const from = P.ymd(q.from) || `${t.slice(0, 7)}-01`;
  const to = P.ymd(q.to) || P.addDays(P.addDays(`${t.slice(0, 7)}-01`, 32).slice(0, 7) + '-01', -1);
  if (to < from) throw new P.ValidationError('Ngày kết thúc phải sau ngày bắt đầu');
  if (P.addDays(from, 366) < to) throw new P.ValidationError('Chỉ tổng hợp tối đa 1 năm mỗi lần');
  return { from, to };
}

// ?from&to &departmentId &teamId &include=counted|all (all: cả phiếu đang chờ duyệt / bị trả lại)
router.get('/report', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    if (!a.isManager) throw httpError(403, 'Chỉ admin module Nhân sự và người duyệt tăng ca xem được tổng hợp');
    const { from, to } = range(req.query);
    const statuses = req.query.include === 'all' ? ['pending', 'returned', ...P.COUNTED] : P.COUNTED;
    const r = await C.scopeInputs(pool.request(), a)
      .input('from', sql.VarChar(10), from).input('to', sql.VarChar(10), to)
      .input('st', sql.NVarChar(400), JSON.stringify(statuses))
      .input('dept', sql.Int, parseId(req.query.departmentId)).input('team', sql.Int, parseId(req.query.teamId))
      .query(`
        DECLARE @p TABLE (planId INT PRIMARY KEY);
        INSERT INTO @p (planId)
        SELECT TOP (5000) p.planId FROM dbo.hr_OtPlans p
        WHERE p.isDeleted = 0 AND p.workDate >= CONVERT(date, @from, 23) AND p.workDate <= CONVERT(date, @to, 23)
          AND p.status IN (SELECT CAST([value] AS NVARCHAR(12)) FROM OPENJSON(@st))
          AND (@admin = 1 OR @all = 1 OR p.departmentId IN (SELECT CAST([value] AS INT) FROM OPENJSON(@depts)))
          AND (@dept IS NULL OR p.departmentId = @dept) AND (@team IS NULL OR p.teamId = @team)
        ORDER BY p.workDate, p.planId;
        SELECT p.planId, ${d10('p.workDate', 'workDate')}, p.departmentId, p.departmentName, p.teamId, p.teamName, p.creatorName, p.status,
               p.plannedPeople, p.plannedHours, p.actualPeople, p.actualHours, p.actualQty, ${dt('p.confirmedAt', 'confirmedAt')}
        FROM dbo.hr_OtPlans p JOIN @p x ON x.planId = p.planId ORDER BY p.workDate, p.planId;
        SELECT l.lineId, l.planId, l.seq, l.customer, l.itemCode, l.fabricColor, l.fabricSize, l.printColor, l.printTimes, l.orderQty,
               l.receivedQty, l.remainingQty, l.outputPerHour, l.startTime, l.endTime, l.unitName, l.jobDesc, l.requiredPeople, l.plannedHours,
               l.note, l.actualStart, l.actualEnd, l.actualHours, l.actualPeople, l.actualQty, l.managerNote
        FROM dbo.hr_OtLines l JOIN @p x ON x.planId = l.planId ORDER BY l.planId, l.seq;
        SELECT w.workerId, w.lineId, w.planId, w.userId, w.msnv, w.fullName, w.attended, w.actualHours
        FROM dbo.hr_OtWorkers w JOIN @p x ON x.planId = w.planId;`);
    const plans = r.recordsets[0].map((p) => ({ ...p, code: P.code(p.planId), plannedHours: dec(p.plannedHours), actualHours: dec(p.actualHours) }));
    const lines = r.recordsets[1].map((l) => ({ ...l, plannedHours: dec(l.plannedHours), actualHours: dec(l.actualHours) }));
    const workers = r.recordsets[2].map((w) => ({ ...w, actualHours: dec(w.actualHours) }));
    ok(req, res, {
      from, to, include: req.query.include === 'all' ? 'all' : 'counted', truncated: plans.length >= 5000,
      ...P.summarize(plans, lines, workers),
      plans, lines, workers,
    });
  } catch (err) { handleError(res, err, 'GET /report'); }
});

/* ============================ TỔNG QUAN (CHỈ ADMIN) ============================ */

const hoursSince = (iso, nowIso) => (iso ? Math.max(0, P.round2((Date.parse(nowIso) - Date.parse(iso)) / 3600000)) : null);

// ?from&to &departmentId — toàn công ty (admin không giới hạn phòng). Giờ công: phiếu đã duyệt trở đi (đã báo → số thực tế).
router.get('/admin/dashboard', moduleAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    const { from, to } = range(req.query);
    const today = P.today();
    const r = await pool.request()
      .input('from', sql.VarChar(10), from).input('to', sql.VarChar(10), to).input('today', sql.VarChar(10), today)
      .input('dept', sql.Int, parseId(req.query.departmentId)).input('st', sql.NVarChar(400), JSON.stringify(P.COUNTED))
      .query(`
        DECLARE @all TABLE (planId INT PRIMARY KEY);
        INSERT INTO @all (planId)
        SELECT TOP (5000) p.planId FROM dbo.hr_OtPlans p
        WHERE p.isDeleted = 0 AND p.workDate >= CONVERT(date, @from, 23) AND p.workDate <= CONVERT(date, @to, 23)
          AND (@dept IS NULL OR p.departmentId = @dept)
        ORDER BY p.workDate, p.planId;
        DECLARE @p TABLE (planId INT PRIMARY KEY);
        INSERT INTO @p (planId)
        SELECT p.planId FROM dbo.hr_OtPlans p JOIN @all x ON x.planId = p.planId
        WHERE p.status IN (SELECT CAST([value] AS NVARCHAR(12)) FROM OPENJSON(@st));
        -- 0: mọi phiếu trong kỳ (đếm trạng thái)
        SELECT p.planId, ${d10('p.workDate', 'workDate')}, p.departmentId, p.departmentName, p.teamId, p.teamName, p.creatorName, p.status,
               p.currentStep, p.plannedPeople, p.plannedHours, p.actualPeople, p.actualHours, p.actualQty,
               ${dt('p.submittedAt', 'submittedAt')}, ${dt('p.reportedAt', 'reportedAt')}
        FROM dbo.hr_OtPlans p JOIN @all x ON x.planId = p.planId;
        -- 1, 2: dòng + người của phiếu được tính
        SELECT l.lineId, l.planId, l.requiredPeople, l.plannedHours, l.actualPeople, l.actualHours, l.actualQty
        FROM dbo.hr_OtLines l JOIN @p x ON x.planId = l.planId;
        SELECT w.workerId, w.lineId, w.planId, w.userId, w.msnv, w.fullName, w.attended, w.actualHours
        FROM dbo.hr_OtWorkers w JOIN @p x ON x.planId = w.planId;
        -- 3: phiếu đang chờ duyệt (MỌI ngày tăng ca — việc tồn đọng không phụ thuộc kỳ) + người đang giữ
        SELECT p.planId, ${d10('p.workDate', 'workDate')}, p.departmentName, p.teamName, p.creatorName, p.currentStep, ap.userId, u.fullName,
               ${dt(`COALESCE((SELECT MAX(b.actedAt) FROM dbo.hr_OtApprovals b WHERE b.planId = p.planId AND b.status = N'approved'), p.submittedAt)`, 'waitSince')}
        FROM dbo.hr_OtPlans p
        JOIN dbo.hr_OtApprovals ap ON ap.planId = p.planId AND ap.status = N'pending' AND ap.stepNo = p.currentStep
        JOIN dbo.Users u ON u.userID = ap.userId
        WHERE p.isDeleted = 0 AND p.status = N'pending' AND (@dept IS NULL OR p.departmentId = @dept);
        -- 4: đã tăng ca nhưng chưa báo thực hiện / đã báo chưa xác nhận (mọi ngày)
        SELECT p.planId, ${d10('p.workDate', 'workDate')}, p.departmentName, p.teamName, p.creatorName, p.status, ${dt('p.reportedAt', 'reportedAt')}
        FROM dbo.hr_OtPlans p
        WHERE p.isDeleted = 0 AND (@dept IS NULL OR p.departmentId = @dept)
          AND ((p.status = N'approved' AND p.workDate < CONVERT(date, @today, 23)) OR p.status = N'reported')
        ORDER BY p.workDate;`);
    const [allPlans, lines, workers, pend, follow] = r.recordsets;
    const nowIso = P.now();
    const plans = allPlans.map((p) => ({ ...p, code: P.code(p.planId), plannedHours: dec(p.plannedHours), actualHours: dec(p.actualHours) }));
    const counted = plans.filter((p) => P.COUNTED.includes(p.status));
    const sum = P.summarize(counted,
      lines.map((l) => ({ ...l, plannedHours: dec(l.plannedHours), actualHours: dec(l.actualHours) })),
      workers.map((w) => ({ ...w, actualHours: dec(w.actualHours) })));
    const status = Object.fromEntries(P.STATUSES.map((s) => [s, 0]));
    plans.forEach((p) => { status[p.status]++; });
    // theo phòng (gộp các tổ)
    const dept = new Map();
    for (const t of sum.byTeam) {
      const k = t.departmentId;
      if (!dept.has(k)) dept.set(k, { departmentId: k, departmentName: t.departmentName, plans: 0, people: 0, manHours: 0, plannedManHours: 0 });
      const d = dept.get(k);
      d.plans += t.plans; d.people += t.people; d.manHours += t.manHours; d.plannedManHours += t.plannedManHours;
    }
    const byDepartment = [...dept.values()].map((d) => ({ ...d, manHours: P.round2(d.manHours), plannedManHours: P.round2(d.plannedManHours) }))
      .sort((a, b) => b.manHours - a.manHours);
    // phiếu chờ duyệt: theo người đang giữ
    const pendingPlans = pend.map((x) => ({ ...x, code: P.code(x.planId), stepName: P.stepName(x.currentStep), waitHours: hoursSince(x.waitSince, nowIso) }))
      .sort((a, b) => (b.waitHours || 0) - (a.waitHours || 0));
    const hold = new Map();
    for (const x of pendingPlans) {
      if (!hold.has(x.userId)) hold.set(x.userId, { userId: x.userId, fullName: x.fullName, plans: 0, maxWaitHours: 0, steps: new Set() });
      const h = hold.get(x.userId);
      h.plans++; h.maxWaitHours = Math.max(h.maxWaitHours, x.waitHours || 0); h.steps.add(x.stepName);
    }
    ok(req, res, {
      from, to, today, truncated: allPlans.length >= 5000,
      totals: { ...sum.totals, all: plans.length },
      status,
      byDay: sum.byDay,
      byDepartment,
      topEmployees: sum.byEmployee.slice(0, 10),
      pending: {
        plans: pendingPlans.length,
        byApprover: [...hold.values()].map((h) => ({ ...h, steps: [...h.steps] })).sort((a, b) => b.plans - a.plans || b.maxWaitHours - a.maxWaitHours),
        list: pendingPlans.slice(0, 50),
      },
      notReported: follow.filter((x) => x.status === 'approved').map((x) => ({ ...x, code: P.code(x.planId) })),
      notConfirmed: follow.filter((x) => x.status === 'reported').map((x) => ({ ...x, code: P.code(x.planId), waitHours: hoursSince(x.reportedAt, nowIso) })),
    });
  } catch (err) { handleError(res, err, 'GET /admin/dashboard'); }
});

// Tăng ca của tôi: ?from&to — các lần tôi được chọn đích danh
router.get('/me/overtime', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const { from, to } = range(req.query);
    const r = await pool.request().input('uid', sql.Int, req.user.userID).input('from', sql.VarChar(10), from).input('to', sql.VarChar(10), to)
      .query(`
        SELECT w.workerId, w.attended, w.actualHours, p.planId, ${d10('p.workDate', 'workDate')}, p.status, p.departmentName, p.teamName,
               l.itemCode, l.customer, l.jobDesc, l.startTime, l.endTime, l.plannedHours, l.actualStart, l.actualEnd, l.actualHours AS lineActualHours
        FROM dbo.hr_OtWorkers w
        JOIN dbo.hr_OtLines l ON l.lineId = w.lineId
        JOIN dbo.hr_OtPlans p ON p.planId = w.planId
        WHERE w.userId = @uid AND p.isDeleted = 0 AND p.status IN (N'pending', N'approved', N'reported', N'confirmed')
          AND p.workDate >= CONVERT(date, @from, 23) AND p.workDate <= CONVERT(date, @to, 23)
        ORDER BY p.workDate DESC, l.startTime;`);
    let hours = 0;
    let planned = 0;
    const days = new Set();
    const rows = r.recordset.map((x) => {
      const actual = P.ACTUAL.includes(x.status);
      const h = actual
        ? (x.attended === false ? 0 : dec(x.actualHours ?? x.lineActualHours ?? x.plannedHours))
        : dec(x.plannedHours);
      if (P.COUNTED.includes(x.status)) {
        planned += dec(x.plannedHours) || 0;
        if (h > 0) { hours += h; days.add(x.workDate); }
      }
      return { ...x, code: P.code(x.planId), plannedHours: dec(x.plannedHours), hours: h, isActual: actual };
    });
    ok(req, res, { from, to, rows, totals: { hours: P.round2(hours), plannedHours: P.round2(planned), days: days.size } });
  } catch (err) { handleError(res, err, 'GET /me/overtime'); }
});

module.exports = router;
