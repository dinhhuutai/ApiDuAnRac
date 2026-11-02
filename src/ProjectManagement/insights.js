// ProjectManagement/insights.js — theo dõi công việc (2026-11-02):
//   GET /people            nhân sự: ai đang làm việc gì của dự án nào (admin: mọi dự án · người giao việc: dự án mình giao)
//   GET /people/:userId    công việc + sơ đồ (mốc thời gian) + nhật ký thao tác của 1 người
//   GET /dashboard         dashboard công việc (admin: cả công ty · người giao: dự án mình giao + việc của mình · người nhận: việc của mình)
// Số liệu tính ở Node bằng dashboard.js (dữ liệu nhỏ — vài nghìn việc), lọc quyền ở SQL.
const express = require('express');
const { DateTime } = require('luxon');
const { sql, poolPromise } = require('../db');
const { profileApply } = require('../utils/orgProfile');
const C = require('./common');
const P = require('./rules');
const D = require('./dashboard');

const router = express.Router();
const { moduleUser, isAdmin, dt, d10, num, parseId, httpError, handleError, ok } = C;

const TASK_COLS = `t.taskId, t.projectId, p.name AS projectName, p.color AS projectColor, p.status AS projectStatus, t.title, t.status, t.priority,
  t.assigneeId, ua.fullName AS assigneeName, t.assignerId, ug.fullName AS assignerName,
  ${d10('t.expectedDate', 'expectedDate')}, ${d10('t.dueDate', 'dueDate')},
  ${dt('t.createdAt', 'createdAt')}, ${dt('t.acceptedAt', 'acceptedAt')}, ${dt('t.submittedAt', 'submittedAt')}, ${dt('t.doneAt', 'doneAt')},
  ${dt('t.lastActivityAt', 'lastActivityAt')}`;
const TASK_FROM = `FROM dbo.pj_Tasks t
  JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
  JOIN dbo.Users ua ON ua.userID = t.assigneeId JOIN dbo.Users ug ON ug.userID = t.assignerId`;
const VIEWER_ASSIGNER = (col) => `EXISTS (SELECT 1 FROM dbo.pj_Members va WHERE va.projectId = ${col} AND va.userId = @uid AND va.role = N'assigner')`;

const periodDays = (v, def) => Math.min(366, Math.max(7, parseInt(v, 10) || def));
const fromDate = (days) => DateTime.now().setZone('Asia/Ho_Chi_Minh').minus({ days: days - 1 }).toFormat('yyyy-MM-dd');
const rowOut = (t, today) => ({ ...t, overdue: P.isOverdue(t, today) });

async function isAssignerSomewhere(pool, uid) {
  const r = await pool.request().input('uid', sql.Int, uid).query(`SELECT TOP 1 1 AS x FROM dbo.pj_Members m JOIN dbo.pj_Projects p ON p.projectId = m.projectId AND p.isDeleted = 0
    WHERE m.userId = @uid AND m.role = N'assigner'`);
  return !!r.recordset[0];
}

/* ================================ NHÂN SỰ ================================ */

router.get('/people', moduleUser, async (req, res) => {
  try {
    const uid = req.user.userID;
    const admin = isAdmin(req);
    const pool = await poolPromise;
    if (!admin && !(await isAssignerSomewhere(pool, uid))) throw httpError(403, 'Chỉ quản trị hoặc người giao việc xem được trang nhân sự');
    const r = await pool.request().input('uid', sql.Int, uid).input('admin', sql.Bit, admin).query(`
      -- thành viên của các dự án trong phạm vi
      SELECT m.userId, u.fullName AS name, u.msnv, u.avatar, d.name AS dept, m.projectId, m.role,
             CAST(CASE WHEN u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1 THEN 1 ELSE 0 END AS bit) AS active
      FROM dbo.pj_Members m
      JOIN dbo.pj_Projects pr ON pr.projectId = m.projectId AND pr.isDeleted = 0
      JOIN dbo.Users u ON u.userID = m.userId
      ${profileApply('u')}
      LEFT JOIN dbo.org_Departments d ON d.departmentId = p.departmentId
      WHERE @admin = 1 OR ${VIEWER_ASSIGNER('m.projectId')};
      -- việc trong phạm vi: chưa xong + đã xong trong 30 ngày
      SELECT TOP 20000 ${TASK_COLS} ${TASK_FROM}
      WHERE t.isDeleted = 0 AND (@admin = 1 OR ${VIEWER_ASSIGNER('t.projectId')})
        AND (t.status IN (N'new', N'clarify', N'doing', N'submitted', N'revise') OR t.lastActivityAt >= DATEADD(day, -30, SYSDATETIME()));`);
    const today = P.today();
    const from = fromDate(30);
    const people = new Map();
    for (const m of r.recordsets[0]) {
      if (!people.has(m.userId)) people.set(m.userId, { userId: m.userId, name: m.name, msnv: m.msnv, avatar: m.avatar, dept: m.dept, active: !!m.active, projects: new Set(), assignerOf: 0 });
      const x = people.get(m.userId);
      x.projects.add(m.projectId);
      if (m.role === 'assigner') x.assignerOf++;
    }
    const tasks = r.recordsets[1].map((t) => rowOut(t, today));
    const order = { submitted: 0, clarify: 1, revise: 2, doing: 3, new: 4 };
    const rows = [...people.values()].map((x) => {
      const mine = tasks.filter((t) => t.assigneeId === x.userId);
      const open = mine.filter((t) => P.OPEN.includes(t.status))
        .sort((a, b) => (b.overdue - a.overdue) || (order[a.status] - order[b.status]) || String(a.dueDate || '9').localeCompare(String(b.dueDate || '9')));
      const last = mine.map((t) => t.lastActivityAt).filter(Boolean).sort().pop() || null;
      return {
        userId: x.userId, name: x.name, msnv: x.msnv, avatar: x.avatar, dept: x.dept, active: x.active,
        projectCount: x.projects.size, isAssigner: x.assignerOf > 0,
        open: open.length,
        pendingAccept: open.filter((t) => t.status === 'new' || t.status === 'clarify').length,
        doing: open.filter((t) => t.status === 'doing' || t.status === 'revise').length,
        waitingReview: open.filter((t) => t.status === 'submitted').length,
        overdue: open.filter((t) => t.overdue).length,
        doneRecent: mine.filter((t) => t.status === 'done' && t.doneAt && t.doneAt.slice(0, 10) >= from).length,
        lastActivityAt: last,
        current: open.slice(0, 3).map((t) => ({ taskId: t.taskId, title: t.title, status: t.status, dueDate: t.dueDate, overdue: t.overdue, priority: t.priority,
          projectId: t.projectId, projectName: t.projectName, projectColor: t.projectColor })),
      };
    }).sort((a, b) => (b.overdue - a.overdue) || (b.open - a.open) || String(a.name).localeCompare(String(b.name), 'vi'));
    ok(req, res, { rows, today, scope: admin ? 'company' : 'assigner' });
  } catch (err) { handleError(res, err, 'GET /people'); }
});

/* ================================ CÔNG VIỆC CỦA 1 NGƯỜI ================================ */

router.get('/people/:userId', moduleUser, async (req, res) => {
  try {
    const target = parseId(req.params.userId);
    if (!target) return res.status(400).json({ success: false, message: 'Mã nhân viên không hợp lệ' });
    const uid = req.user.userID;
    const admin = isAdmin(req);
    const days = periodDays(req.query.days, 90);
    const from = fromDate(days);
    const pool = await poolPromise;
    if (!admin && uid !== target) {
      const r0 = await pool.request().input('uid', sql.Int, uid).input('target', sql.Int, target).query(`
        SELECT TOP 1 1 AS x FROM dbo.pj_Members a JOIN dbo.pj_Members b ON b.projectId = a.projectId
        JOIN dbo.pj_Projects p ON p.projectId = a.projectId AND p.isDeleted = 0
        WHERE a.userId = @uid AND a.role = N'assigner' AND b.userId = @target`);
      if (!r0.recordset[0]) throw httpError(403, 'Bạn chỉ xem được công việc của thành viên trong dự án mình giao việc');
    }
    const scope = `(@admin = 1 OR @self = 1 OR ${VIEWER_ASSIGNER('t.projectId')})`;
    const r = await pool.request().input('uid', sql.Int, uid).input('target', sql.Int, target).input('admin', sql.Bit, admin)
      .input('self', sql.Bit, uid === target).input('from', sql.VarChar(10), from)
      .query(`
        SELECT u.userID AS userId, u.fullName AS name, u.msnv, u.avatar, d.name AS dept, tm.name AS team, jt.name AS jobTitle,
               CAST(CASE WHEN u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1 THEN 1 ELSE 0 END AS bit) AS active
        FROM dbo.Users u
        ${profileApply('u')}
        LEFT JOIN dbo.org_Departments d ON d.departmentId = p.departmentId
        LEFT JOIN dbo.org_Teams tm ON tm.teamId = p.teamId
        LEFT JOIN dbo.org_JobTitles jt ON jt.jobTitleId = p.jobTitleId
        WHERE u.userID = @target;

        SELECT m.projectId, pr.name, pr.color, pr.status, m.role
        FROM dbo.pj_Members m JOIN dbo.pj_Projects pr ON pr.projectId = m.projectId AND pr.isDeleted = 0
        WHERE m.userId = @target AND (@admin = 1 OR @self = 1 OR ${VIEWER_ASSIGNER('m.projectId')})
        ORDER BY pr.name;

        -- việc của người này: chưa xong, hoặc có hoạt động / được giao trong kỳ
        SELECT TOP 2000 ${TASK_COLS} ${TASK_FROM}
        WHERE t.isDeleted = 0 AND t.assigneeId = @target AND ${scope}
          AND (t.status IN (N'new', N'clarify', N'doing', N'submitted', N'revise')
               OR t.lastActivityAt >= CONVERT(datetime2, @from, 23) OR t.createdAt >= CONVERT(datetime2, @from, 23))
        ORDER BY t.createdAt;

        -- nhật ký thao tác: việc người này làm (cả khi họ là người giao) + việc người khác làm trên việc của họ
        SELECT TOP 500 e.eventId, e.taskId, e.userId, eu.fullName, e.kind, LEFT(e.body, 200) AS body, ${d10('e.dueDate', 'dueDate')},
               ${dt('e.createdAt', 'createdAt')}, t.title AS taskTitle, t.assigneeId, t.projectId, p.name AS projectName, p.color AS projectColor
        FROM dbo.pj_TaskEvents e
        JOIN dbo.pj_Tasks t ON t.taskId = e.taskId AND t.isDeleted = 0
        JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
        LEFT JOIN dbo.Users eu ON eu.userID = e.userId
        WHERE (t.assigneeId = @target OR e.userId = @target) AND e.createdAt >= CONVERT(datetime2, @from, 23)
          AND (@admin = 1 OR ${VIEWER_ASSIGNER('t.projectId')} OR (@self = 1 AND (t.assigneeId = @uid OR t.assignerId = @uid)))
        ORDER BY e.eventId DESC;`);
    const user = r.recordsets[0][0];
    if (!user) throw httpError(404, 'Không tìm thấy nhân viên');
    const today = P.today();
    const tasks = r.recordsets[2].map((t) => rowOut(t, today));
    const sum = D.summarize(tasks, { today, days, weeks: Math.min(26, Math.ceil(days / 7)) });
    ok(req, res, {
      user: { ...user, active: !!user.active },
      projects: r.recordsets[1],
      tasks,
      events: r.recordsets[3].map((e) => ({ ...e, eventId: num(e.eventId) })),
      kpi: sum.kpi, weekly: sum.weekly,
      today, from, days,
      canAssign: admin || uid !== target,
    });
  } catch (err) { handleError(res, err, 'GET /people/:userId'); }
});

/* ================================ DASHBOARD ================================ */

router.get('/dashboard', moduleUser, async (req, res) => {
  try {
    const uid = req.user.userID;
    const admin = isAdmin(req);
    const days = periodDays(req.query.days, 30);
    const pid = parseId(req.query.projectId);
    const pool = await poolPromise;
    const scope = `(@admin = 1 OR t.assigneeId = @uid OR ${VIEWER_ASSIGNER('t.projectId')})`;
    const r = await pool.request().input('uid', sql.Int, uid).input('admin', sql.Bit, admin).input('pid', sql.Int, pid).query(`
      SELECT TOP 20000 ${TASK_COLS} ${TASK_FROM}
      WHERE t.isDeleted = 0 AND ${scope} AND (@pid IS NULL OR t.projectId = @pid);

      SELECT TOP 25 e.eventId, e.taskId, e.userId, eu.fullName, e.kind, LEFT(e.body, 160) AS body, ${dt('e.createdAt', 'createdAt')},
             t.title AS taskTitle, t.projectId, p.name AS projectName, p.color AS projectColor
      FROM dbo.pj_TaskEvents e
      JOIN dbo.pj_Tasks t ON t.taskId = e.taskId AND t.isDeleted = 0
      JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
      LEFT JOIN dbo.Users eu ON eu.userID = e.userId
      WHERE ${scope} AND (@pid IS NULL OR t.projectId = @pid)
      ORDER BY e.eventId DESC;

      SELECT pr.projectId, pr.name, pr.color, pr.status FROM dbo.pj_Projects pr
      WHERE pr.isDeleted = 0 AND (@admin = 1 OR EXISTS (SELECT 1 FROM dbo.pj_Members m WHERE m.projectId = pr.projectId AND m.userId = @uid))
      ORDER BY CASE pr.status WHEN N'active' THEN 0 WHEN N'paused' THEN 1 ELSE 2 END, pr.name;

      SELECT COUNT(*) AS n FROM dbo.pj_Members m JOIN dbo.pj_Projects pr ON pr.projectId = m.projectId AND pr.isDeleted = 0
      WHERE m.userId = @uid AND m.role = N'assigner';`);
    const assignerOf = r.recordsets[3][0]?.n || 0;
    const sum = D.summarize(r.recordsets[0], { days });
    ok(req, res, {
      ...sum,
      scope: admin ? 'company' : assignerOf ? 'assigner' : 'mine',
      projectId: pid,
      projects: r.recordsets[2],
      activity: r.recordsets[1].map((e) => ({ ...e, eventId: num(e.eventId) })),
    });
  } catch (err) { handleError(res, err, 'GET /dashboard'); }
});

module.exports = router;
