// HRM — Module 20 "Nhân sự (HRM)" (2026-12-07; bảng hr_*, sql/22). Chức năng đầu tiên: TĂNG CA.
// Mount: app.use('/api/hr', require('./HRM'))
//   /api/hr/me/bootstrap · /me/pulse     vai trò (admin / người duyệt + phạm vi), hồ sơ phòng / tổ, phòng ban + tổ, cấp duyệt,
//                                        con số huy hiệu (polling 60 giây khi tab mở)
//   /api/hr/directory                    danh bạ nhân viên đang làm việc (chọn người tăng ca) — kèm phòng / tổ
//   /api/hr/notifications[/read]         thông báo trong ứng dụng (+ Web Push gửi từ common.notify)
//   /api/hr/plans*                       → plans.js (danh sách, chi tiết, lập, sửa / gửi lại, duyệt, báo thực hiện, xác nhận…)
//   /api/hr/report · /me/overtime        → report.js (tổng hợp cho quản lý · tăng ca của tôi)
//   /api/hr/admin/approvers*             → admin.js (admin module 20: người duyệt từng cấp)
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { sql, poolPromise } = require('../db');
const { profileApply } = require('../utils/orgProfile');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, dt, num, handleError, ok, loadActor } = C;

router.use(requireAuth);

const CONFIRMER = `ac.stepNo = (SELECT MIN(b.stepNo) FROM dbo.hr_OtApprovals b WHERE b.planId = p.planId)`;
async function pulse(pool, a) {
  const r = await pool.request().input('uid', sql.Int, a.userId).input('admin', sql.Bit, a.isAdmin).input('today', sql.VarChar(10), P.today())
    .query(`
      SELECT
        (SELECT COUNT(*) FROM dbo.hr_OtPlans p WHERE p.isDeleted = 0 AND p.status = N'pending' AND EXISTS (
          SELECT 1 FROM dbo.hr_OtApprovals ap WHERE ap.planId = p.planId AND ap.userId = @uid AND ap.status = N'pending' AND ap.stepNo = p.currentStep)) AS toApprove,
        (SELECT COUNT(*) FROM dbo.hr_OtPlans p WHERE p.isDeleted = 0 AND p.status = N'reported' AND (@admin = 1 OR EXISTS (
          SELECT 1 FROM dbo.hr_OtApprovals ac WHERE ac.planId = p.planId AND ac.userId = @uid AND ${CONFIRMER}))) AS toConfirm,
        (SELECT COUNT(*) FROM dbo.hr_OtPlans p WHERE p.isDeleted = 0 AND p.status = N'approved' AND p.workDate <= CONVERT(date, @today, 23)
          AND (p.createdBy = @uid OR EXISTS (SELECT 1 FROM dbo.hr_OtApprovals ac WHERE ac.planId = p.planId AND ac.userId = @uid AND ${CONFIRMER}))) AS toReport,
        (SELECT COUNT(*) FROM dbo.hr_OtPlans p WHERE p.isDeleted = 0 AND p.status = N'returned' AND p.createdBy = @uid) AS returned,
        (SELECT COUNT(*) FROM dbo.hr_Notifications WHERE userId = @uid AND isRead = 0) AS unread,
        (SELECT ISNULL(MAX(notificationId), 0) FROM dbo.hr_Notifications WHERE userId = @uid) AS lastNotificationId`);
  const x = r.recordset[0] || {};
  return {
    toApprove: x.toApprove || 0, toConfirm: x.toConfirm || 0, toReport: x.toReport || 0, returned: x.returned || 0,
    unread: x.unread || 0, lastNotificationId: num(x.lastNotificationId) || 0,
  };
}

router.get('/me/bootstrap', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const r = await pool.request().input('uid', sql.Int, a.userId).query(`
      SELECT departmentId, name, code FROM dbo.org_Departments WHERE isActive = 1 ORDER BY sortOrder, name;
      SELECT teamId, departmentId, name, code FROM dbo.org_Teams WHERE isActive = 1 ORDER BY sortOrder, name;
      SELECT p.departmentId, p.teamId FROM dbo.Users u ${profileApply('u')} WHERE u.userID = @uid;`);
    const prof = r.recordsets[2][0] || {};
    ok(req, res, {
      me: {
        userId: a.userId, fullName: req.user.fullName, isAdmin: a.isAdmin, isManager: a.isManager, scopeAll: a.scopeAll, deptIds: a.deptIds,
        departmentId: prof.departmentId || null, teamId: prof.teamId || null,
      },
      counts: await pulse(pool, a),
      departments: r.recordsets[0],
      teams: r.recordsets[1],
      steps: P.STEPS,
      limits: P.LIMITS,
      now: P.now(),
    });
  } catch (err) { handleError(res, err, 'GET /me/bootstrap'); }
});

router.get('/me/pulse', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    ok(req, res, await pulse(pool, await loadActor(pool, req)));
  } catch (err) { handleError(res, err, 'GET /me/pulse'); }
});

// Danh bạ: nhân viên đang làm việc + phòng / tổ (chọn người tăng ca theo tổ). Nhớ 60 giây.
let dirCache = { at: 0, data: null };
router.get('/directory', moduleUser, async (req, res) => {
  try {
    if (!dirCache.data || Date.now() - dirCache.at > 60000) {
      const pool = await poolPromise;
      const r = await pool.request().query(`
        SELECT u.userID AS id, u.fullName AS name, u.msnv, u.avatar, p.departmentId, p.teamId, d.name AS dept, t.name AS team
        FROM dbo.Users u
        ${profileApply('u')}
        LEFT JOIN dbo.org_Departments d ON d.departmentId = p.departmentId
        LEFT JOIN dbo.org_Teams t ON t.teamId = p.teamId
        WHERE u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1
        ORDER BY u.fullName`);
      dirCache = { at: Date.now(), data: r.recordset };
    }
    ok(req, res, dirCache.data);
  } catch (err) { handleError(res, err, 'GET /directory'); }
});

router.get('/notifications', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('uid', sql.Int, req.user.userID).input('limit', sql.Int, Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30)))
      .query(`
        SELECT TOP (@limit) n.notificationId, n.kind, n.planId, n.title, n.body, n.isRead, ${dt('n.createdAt', 'createdAt')},
               a.fullName AS actorName, a.avatar AS actorAvatar
        FROM dbo.hr_Notifications n LEFT JOIN dbo.Users a ON a.userID = n.actorId
        WHERE n.userId = @uid ORDER BY n.notificationId DESC`);
    ok(req, res, r.recordset.map((n) => ({ ...n, notificationId: num(n.notificationId) })));
  } catch (err) { handleError(res, err, 'GET /notifications'); }
});

router.post('/notifications/read', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    await pool.request().input('uid', sql.Int, req.user.userID).input('all', sql.Bit, req.body?.all === true)
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(P.ids(req.body?.ids, 200)))
      .input('pid', sql.Int, Number.isInteger(req.body?.planId) ? req.body.planId : null)
      .query(`
        UPDATE dbo.hr_Notifications SET isRead = 1
        WHERE userId = @uid AND isRead = 0
          AND (@all = 1 OR planId = @pid OR notificationId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@ids)))`);
    ok(req, res, { done: true });
  } catch (err) { handleError(res, err, 'POST /notifications/read'); }
});

router.use('/', require('./plans'));
router.use('/', require('./report'));
router.use('/', require('./admin'));

module.exports = router;
