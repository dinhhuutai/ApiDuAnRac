// ProjectManagement — Module 3 "Quản lý dự án" (làm lại 2026-11-01 thay "Quản lý công việc" cũ; bảng pj_*, sql/13)
// Mount: app.use('/api/pj', require('./ProjectManagement'))
//   /api/pj/me/bootstrap · /me/pulse          vai trò, con số huy hiệu (polling 60 giây khi tab mở)
//   /api/pj/notifications[/read]               thông báo trong ứng dụng (+ Web Push gửi từ common.notify)
//   /api/pj/files/upload                       tải tệp lên server bk (dùng chung đường lưu tệp của module 18; xem tệp qua /api/rq/f)
//   /api/pj/directory · /projects*             → projects.js (tạo/sửa/xoá dự án: admin module 3)
//   /api/pj/projects/:id/tasks · /tasks*       → tasks.js (giao tuần tự: còn việc chưa xong → chưa giao tiếp được)
//   /api/pj/projects/:id/ai/extract            → tasks.js + aiExtract.js (dán đoạn văn → tách trường form giao việc; cần ANTHROPIC_API_KEY)
//   /api/pj/projects/:id/{posts,messages,files} · /posts/:id · /messages/:id → collab.js (thông tin chung, trò chuyện, tệp)
//   /api/pj/people[/:userId] · /dashboard     → insights.js (nhân sự + sơ đồ công việc từng người, dashboard)
// Dữ liệu cũ của "Quản lý công việc" (bảng cv_*) giữ nguyên trong DB; code cũ đã xoá 2026-11-02.
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { sql, poolPromise } = require('../db');
const F = require('../RequestManagement/files');
const C = require('./common');
const P = require('./rules');
const A = require('./aiExtract');

const router = express.Router();
const { moduleUser, isAdmin, dt, num, handleError, ok } = C;

router.use(requireAuth);

router.put('/files/upload', moduleUser, (req, res) => F.proxyUpload(req, res, req.user.userID));

async function pulse(pool, uid) {
  const r = await pool.request().input('uid', sql.Int, uid).input('today', sql.VarChar(10), P.today()).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.pj_Tasks t JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
        WHERE t.isDeleted = 0 AND t.assigneeId = @uid AND t.status IN (N'new', N'revise')) AS todo,
      (SELECT COUNT(*) FROM dbo.pj_Tasks t JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
        WHERE t.isDeleted = 0 AND t.assigneeId = @uid AND t.status IN (N'doing', N'revise') AND t.dueDate < CONVERT(date, @today, 23)) AS overdue,
      (SELECT COUNT(*) FROM dbo.pj_Tasks t JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
        WHERE t.isDeleted = 0 AND t.status IN (N'clarify', N'submitted')
          AND (t.assignerId = @uid OR EXISTS (SELECT 1 FROM dbo.pj_Members m WHERE m.projectId = t.projectId AND m.userId = @uid AND m.role = N'assigner'))) AS waiting,
      (SELECT COUNT(*) FROM dbo.pj_Notifications WHERE userId = @uid AND isRead = 0) AS unread,
      (SELECT ISNULL(MAX(notificationId), 0) FROM dbo.pj_Notifications WHERE userId = @uid) AS lastNotificationId,
      (SELECT COUNT(*) FROM dbo.pj_Members WHERE userId = @uid AND role = N'assigner') AS assignerOf,
      -- tin nhắn trò chuyện mới (của người khác) ở các dự án mình là thành viên
      (SELECT COUNT(*) FROM dbo.pj_Messages msg
        JOIN dbo.pj_Members mm ON mm.projectId = msg.projectId AND mm.userId = @uid
        JOIN dbo.pj_Projects p ON p.projectId = msg.projectId AND p.isDeleted = 0
        LEFT JOIN dbo.pj_ChatReads cr ON cr.projectId = msg.projectId AND cr.userId = @uid
        WHERE msg.isDeleted = 0 AND msg.userId <> @uid AND msg.messageId > ISNULL(cr.lastReadId, 0)) AS chatUnread`);
  const x = r.recordset[0] || {};
  return {
    todo: x.todo || 0, overdue: x.overdue || 0, waiting: x.waiting || 0, unread: x.unread || 0, chatUnread: x.chatUnread || 0,
    lastNotificationId: num(x.lastNotificationId) || 0, isAssigner: (x.assignerOf || 0) > 0,
  };
}

router.get('/me/bootstrap', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    ok(req, res, {
      me: { userId: req.user.userID, fullName: req.user.fullName, isAdmin: isAdmin(req) },
      counts: await pulse(pool, req.user.userID),
      files: F.clientConfig(),
      ai: A.enabled(),
      today: P.today(),
    });
  } catch (err) { handleError(res, err, 'GET /me/bootstrap'); }
});

router.get('/me/pulse', moduleUser, async (req, res) => {
  try { ok(req, res, await pulse(await poolPromise, req.user.userID)); } catch (err) { handleError(res, err, 'GET /me/pulse'); }
});

router.get('/notifications', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('uid', sql.Int, req.user.userID).input('limit', sql.Int, Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30)))
      .query(`
        SELECT TOP (@limit) n.notificationId, n.kind, n.projectId, n.taskId, n.title, n.body, n.isRead, ${dt('n.createdAt', 'createdAt')},
               a.fullName AS actorName, a.avatar AS actorAvatar
        FROM dbo.pj_Notifications n LEFT JOIN dbo.Users a ON a.userID = n.actorId
        WHERE n.userId = @uid ORDER BY n.notificationId DESC`);
    ok(req, res, r.recordset.map((n) => ({ ...n, notificationId: num(n.notificationId) })));
  } catch (err) { handleError(res, err, 'GET /notifications'); }
});

router.post('/notifications/read', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    await pool.request().input('uid', sql.Int, req.user.userID).input('all', sql.Bit, req.body?.all === true)
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(P.ids(req.body?.ids, 200)))
      .input('tid', sql.Int, Number.isInteger(req.body?.taskId) ? req.body.taskId : null)
      // projectId + kinds: vd. mở tab Trò chuyện → đánh dấu đã đọc các thông báo @nhắc trong trò chuyện của dự án đó
      .input('pid', sql.Int, Number.isInteger(req.body?.projectId) ? req.body.projectId : null)
      .input('kinds', sql.NVarChar(400), JSON.stringify((Array.isArray(req.body?.kinds) ? req.body.kinds : []).map(String).slice(0, 10)))
      .query(`
        UPDATE dbo.pj_Notifications SET isRead = 1
        WHERE userId = @uid AND isRead = 0
          AND (@all = 1 OR taskId = @tid OR notificationId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@ids))
               OR (projectId = @pid AND taskId IS NULL AND kind IN (SELECT [value] FROM OPENJSON(@kinds))))`);
    ok(req, res, { done: true });
  } catch (err) { handleError(res, err, 'POST /notifications/read'); }
});

router.use('/', require('./projects'));
router.use('/', require('./tasks'));
router.use('/', require('./collab'));
router.use('/', require('./insights'));

module.exports = router;
