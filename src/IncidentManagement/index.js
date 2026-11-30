// IncidentManagement — Module 19 "Quản lý sự cố" (2026-11-28; bảng sc_*, sql/20)
// Mount: app.use('/api/sc', require('./IncidentManagement'))
//   /api/sc/me/bootstrap · /me/pulse        vai trò (admin / người xử lý + nhóm), loại sự cố, nhóm xử lý + thành viên, phòng ban,
//                                           con số huy hiệu (polling 60 giây khi tab mở)
//   /api/sc/directory                       danh bạ nhân viên đang làm việc (chọn người báo / người xử lý / thành viên nhóm)
//   /api/sc/notifications[/read]            thông báo trong ứng dụng (+ Web Push gửi từ common.notify)
//   /api/sc/files/upload                    tải ảnh / tệp lên server bk — kho RIÊNG D:\THLA\QuanLySuCo (files.js, từ 2026-11-30)
//   /api/sc/f?k=&e=&s=                      xem / tải tệp bằng đường dẫn có chữ ký (thẻ <img> không gửi token) — không cần đăng nhập
//   /api/sc/files/health                    kiểm tra API → kho tệp sự cố trên server bk (không cần đăng nhập)
//   /api/sc/tickets*                        → tickets.js (danh sách + số liệu, chi tiết, báo / ghi hộ, sửa, thao tác)
//   /api/sc/assets*                         → assets.js (thiết bị: danh sách, chi tiết + lịch sử, tra mã QR, thêm / sửa / xoá)
//   /api/sc/maps*                           → maps.js (bản đồ xưởng dạng lưới: xem + màu thiết bị theo sự cố, vẽ / lưu; sql/21)
//   /api/sc/admin/{teams,categories}*       → admin.js (admin module 19)
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { sql, poolPromise } = require('../db');
const { profileApply } = require('../utils/orgProfile');
const F = require('./files');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, dt, num, handleError, ok, loadActor } = C;

// trước requireAuth: đường dẫn xem tệp tự mang chữ ký + hạn; health không lộ địa chỉ server bk
router.get('/f', (req, res) => F.proxyView(req, res));
router.get('/files/health', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await F.checkServer());
  } catch (err) {
    console.error('❌ [sc] GET /files/health:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ' });
  }
});

router.use(requireAuth);

router.put('/files/upload', moduleUser, (req, res) => F.proxyUpload(req, res, req.user.userID));

const MY_TEAMS = `(SELECT CAST([value] AS INT) FROM OPENJSON(@teams))`;
async function pulse(pool, a) {
  const r = await pool.request().input('uid', sql.Int, a.userId).input('teams', sql.NVarChar(1000), JSON.stringify(a.teamIds))
    .input('admin', sql.Bit, a.isAdmin).input('handler', sql.Bit, a.isHandler)
    .query(`
      SELECT
        -- chưa ai nhận, thuộc nhóm của tôi (admin: tất cả; sự cố chưa có nhóm: mọi người xử lý)
        (SELECT COUNT(*) FROM dbo.sc_Tickets t WHERE t.isDeleted = 0 AND t.status = N'new' AND @handler = 1
          AND (@admin = 1 OR t.teamId IN ${MY_TEAMS} OR t.teamId IS NULL)) AS unassigned,
        (SELECT COUNT(*) FROM dbo.sc_Tickets t WHERE t.isDeleted = 0 AND t.assigneeId = @uid AND t.status IN (N'doing', N'paused')) AS mine,
        (SELECT COUNT(*) FROM dbo.sc_Tickets t WHERE t.isDeleted = 0 AND t.status IN (N'new', N'doing', N'paused') AND t.dueAt < SYSDATETIME()
          AND (t.assigneeId = @uid OR (t.status = N'new' AND @handler = 1 AND (@admin = 1 OR t.teamId IN ${MY_TEAMS} OR t.teamId IS NULL)))) AS overdue,
        (SELECT COUNT(*) FROM dbo.sc_Tickets t WHERE t.isDeleted = 0 AND t.status = N'resolved' AND t.reporterId = @uid) AS toConfirm,
        (SELECT COUNT(*) FROM dbo.sc_Tickets t WHERE t.isDeleted = 0 AND t.status IN (N'new', N'doing', N'paused')
          AND (t.reporterId = @uid OR t.createdBy = @uid)) AS myReportsOpen,
        (SELECT COUNT(*) FROM dbo.sc_Notifications WHERE userId = @uid AND isRead = 0) AS unread,
        (SELECT ISNULL(MAX(notificationId), 0) FROM dbo.sc_Notifications WHERE userId = @uid) AS lastNotificationId`);
  const x = r.recordset[0] || {};
  return {
    unassigned: x.unassigned || 0, mine: x.mine || 0, overdue: x.overdue || 0, toConfirm: x.toConfirm || 0,
    myReportsOpen: x.myReportsOpen || 0, unread: x.unread || 0, lastNotificationId: num(x.lastNotificationId) || 0,
  };
}

router.get('/me/bootstrap', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const r = await pool.request().input('admin', sql.Bit, a.isAdmin).query(`
      SELECT categoryId, name, icon, color, defaultTeamId, sortOrder, isActive FROM dbo.sc_Categories
      WHERE isActive = 1 OR @admin = 1 ORDER BY sortOrder, name;
      SELECT teamId, name, description, color, sortOrder, isActive FROM dbo.sc_Teams ORDER BY sortOrder, name;
      SELECT m.teamId, m.userId, m.isLead, u.fullName AS name, u.avatar FROM dbo.sc_TeamMembers m
      JOIN dbo.Users u ON u.userID = m.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1 ORDER BY u.fullName;
      SELECT departmentId, name FROM dbo.org_Departments WHERE isActive = 1 ORDER BY sortOrder, name;`);
    const members = r.recordsets[2];
    ok(req, res, {
      me: { userId: a.userId, fullName: req.user.fullName, isAdmin: a.isAdmin, isHandler: a.isHandler, teamIds: a.teamIds, leadTeamIds: a.leadTeamIds },
      counts: await pulse(pool, a),
      categories: r.recordsets[0],
      teams: r.recordsets[1].map((t) => ({ ...t, members: members.filter((m) => m.teamId === t.teamId).map(({ teamId, ...m }) => m) })),
      departments: r.recordsets[3],
      sla: P.SLA_HOURS,
      files: F.clientConfig(),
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

// Danh bạ: mọi nhân viên đang hoạt động (chọn người báo khi ghi hộ, người xử lý, thành viên nhóm). Nhớ 60 giây.
let dirCache = { at: 0, data: null };
router.get('/directory', moduleUser, async (req, res) => {
  try {
    if (!dirCache.data || Date.now() - dirCache.at > 60000) {
      const pool = await poolPromise;
      const r = await pool.request().query(`
        SELECT u.userID AS id, u.fullName AS name, u.msnv, u.avatar, d.name AS dept
        FROM dbo.Users u
        ${profileApply('u')}
        LEFT JOIN dbo.org_Departments d ON d.departmentId = p.departmentId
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
        SELECT TOP (@limit) n.notificationId, n.kind, n.ticketId, n.title, n.body, n.isRead, ${dt('n.createdAt', 'createdAt')},
               a.fullName AS actorName, a.avatar AS actorAvatar
        FROM dbo.sc_Notifications n LEFT JOIN dbo.Users a ON a.userID = n.actorId
        WHERE n.userId = @uid ORDER BY n.notificationId DESC`);
    ok(req, res, r.recordset.map((n) => ({ ...n, notificationId: num(n.notificationId) })));
  } catch (err) { handleError(res, err, 'GET /notifications'); }
});

router.post('/notifications/read', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    await pool.request().input('uid', sql.Int, req.user.userID).input('all', sql.Bit, req.body?.all === true)
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(P.ids(req.body?.ids, 200)))
      .input('tid', sql.Int, Number.isInteger(req.body?.ticketId) ? req.body.ticketId : null)
      .query(`
        UPDATE dbo.sc_Notifications SET isRead = 1
        WHERE userId = @uid AND isRead = 0
          AND (@all = 1 OR ticketId = @tid OR notificationId IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@ids)))`);
    ok(req, res, { done: true });
  } catch (err) { handleError(res, err, 'POST /notifications/read'); }
});

router.use('/', require('./tickets'));
router.use('/', require('./assets'));
router.use('/', require('./maps'));
router.use('/', require('./admin'));

module.exports = router;
