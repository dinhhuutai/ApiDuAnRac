// HRM/report.js — tổng hợp tăng ca (quản lý: theo ngày / tổ / nhân viên + chi tiết để xuất Excel) và "Tăng ca của tôi".
// Tính ở Node bằng rules.summarize (phiếu đã báo thực hiện → số thực tế, còn lại → số kế hoạch).
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, dt, d10, parseId, httpError, handleError, ok, loadActor } = C;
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
