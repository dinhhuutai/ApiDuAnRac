// HRM/common.js — hàm dùng chung của module 20 "Nhân sự (HRM)"
const zlib = require('zlib');
const { sql, poolPromise } = require('../db');
const { requireModuleRole } = require('../middleware/moduleRole');
const { pushToUsers, later } = require('../RequestManagement/notify'); // Web Push dùng chung bảng push_subscriptions
const P = require('./rules');

const MODULE_ID = 20;
const moduleUser = requireModuleRole(MODULE_ID, ['user', 'admin']);
const moduleAdmin = requireModuleRole(MODULE_ID, ['admin']);
const isAdmin = (req) => req.moduleRole === 'admin';

/** Cột DATETIME2 → 'YYYY-MM-DDTHH:mm:ss' giờ VN (không múi giờ) */
const dt = (col, alias) => `CONVERT(varchar(19), ${col}, 126) AS ${alias}`;
/** Cột DATE → 'YYYY-MM-DD' */
const d10 = (col, alias) => `CONVERT(varchar(10), ${col}, 23) AS ${alias}`;
const num = (v) => (v === null || v === undefined ? null : Number(v));

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

function handleError(res, err, where) {
  if (err instanceof P.ValidationError || [400, 403, 404, 409, 422, 429, 503].includes(err?.status)) {
    return res.status(err.status || 400).json({ success: false, message: err.message });
  }
  if (err?.number >= 50000 && err?.number < 51000) {
    return res.status(409).json({ success: false, code: err.number, message: err.message });
  }
  if (err?.number === 2627 || err?.number === 2601) {
    return res.status(409).json({ success: false, message: 'Bị trùng — đã có trong danh sách' });
  }
  if (err?.number === 208 && /hr_/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Chưa tạo bảng module Nhân sự — cần chạy sql/22_hrm_overtime.sql' });
  }
  if (err?.number === 547 && /CK_hr_OtApprovers_step/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Cơ sở dữ liệu chưa có cấp "Tổ trưởng" — cần chạy sql/23_hrm_four_levels.sql' });
  }
  console.error(`❌ [hr] ${where}:`, err);
  return res.status(500).json({ success: false, message: 'Lỗi máy chủ, vui lòng thử lại' });
}

/** JSON { success, data } — nén gzip khi > 2 KB (API không có middleware nén) */
function ok(req, res, data) {
  const body = JSON.stringify({ success: true, data });
  res.set('Cache-Control', 'no-store');
  if (body.length > 2048 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Encoding', 'gzip');
    res.set('Vary', 'Accept-Encoding');
    return res.end(zlib.gzipSync(body, { level: 6 }));
  }
  res.type('application/json').send(body);
}

/** Người thao tác: admin module 20 + phạm vi duyệt (hr_OtApprovers) → rules.actorOf */
async function loadActor(pool, req) {
  const r = await pool.request().input('uid', sql.Int, req.user.userID)
    .query('SELECT stepNo, departmentId FROM dbo.hr_OtApprovers WHERE userId = @uid');
  return P.actorOf({ userId: req.user.userID, isAdmin: isAdmin(req), scopes: r.recordset });
}

/**
 * Điều kiện SQL "được xem phiếu p" (cần @uid, @admin, @all, @depts) — cùng luật với rules.canView.
 */
const VIEW_SQL = `(@admin = 1 OR @all = 1 OR p.createdBy = @uid
  OR p.departmentId IN (SELECT CAST([value] AS INT) FROM OPENJSON(@depts))
  OR EXISTS (SELECT 1 FROM dbo.hr_OtApprovals ax WHERE ax.planId = p.planId AND ax.userId = @uid)
  OR EXISTS (SELECT 1 FROM dbo.hr_OtWorkers wx WHERE wx.planId = p.planId AND wx.userId = @uid))`;

/**
 * @uid là người xác nhận kết quả của phiếu p (cần @uid) — cùng luật với rules.confirmerIds:
 * người duyệt cấp quản lý (từ cấp MANAGER_STEP) thấp nhất không phải người lập; không có thì cấp thấp nhất không phải người lập.
 */
const CONFIRMER_SQL = `EXISTS (SELECT 1 FROM dbo.hr_OtApprovals ac WHERE ac.planId = p.planId AND ac.userId = @uid AND ac.userId <> p.createdBy
  AND ac.stepNo = COALESCE(
    (SELECT MIN(b.stepNo) FROM dbo.hr_OtApprovals b WHERE b.planId = p.planId AND b.userId <> p.createdBy AND b.stepNo >= ${P.MANAGER_STEP}),
    (SELECT MIN(b.stepNo) FROM dbo.hr_OtApprovals b WHERE b.planId = p.planId AND b.userId <> p.createdBy)))`;
/** @uid là tổ trưởng (cấp 1) của phiếu p — rules.leaderIds */
const LEADER_SQL = `EXISTS (SELECT 1 FROM dbo.hr_OtApprovals al WHERE al.planId = p.planId AND al.userId = @uid AND al.stepNo = 1)`;

/** Gắn tham số phạm vi xem vào request */
const scopeInputs = (request, a) => request
  .input('uid', sql.Int, a.userId).input('admin', sql.Bit, a.isAdmin).input('all', sql.Bit, a.scopeAll)
  .input('depts', sql.NVarChar(1000), JSON.stringify(a.deptIds));

/**
 * Thông báo trong ứng dụng (hr_Notifications) + Web Push. Gọi trong later() — không làm hỏng thao tác chính.
 * Chỉ gửi cho người còn làm việc và CÓ quyền module 20 (người không có quyền bấm vào cũng không mở được).
 * @param n { userIds, actorId, kind, planId, title, body }
 */
async function notify(n) {
  let list = P.ids(n.userIds).filter((id) => id !== n.actorId);
  if (!list.length) return;
  const title = String(n.title || '').slice(0, 300);
  const body = n.body ? String(n.body).slice(0, 500) : null;
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(list)).input('mid', sql.Int, MODULE_ID)
      .input('kind', sql.NVarChar(30), n.kind).input('pid', sql.Int, n.planId || null)
      .input('actor', sql.Int, n.actorId || null).input('title', sql.NVarChar(300), title).input('body', sql.NVarChar(500), body)
      .query(`
        DECLARE @to TABLE (userId INT PRIMARY KEY);
        INSERT INTO @to (userId)
        SELECT DISTINCT u.userID FROM OPENJSON(@ids) j
        JOIN dbo.Users u ON u.userID = CAST(j.[value] AS INT) AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1
        JOIN dbo.UserModules um ON um.userId = u.userID AND um.moduleId = @mid;
        INSERT INTO dbo.hr_Notifications (userId, planId, actorId, kind, title, body)
        SELECT userId, @pid, @actor, @kind, @title, @body FROM @to;
        SELECT userId FROM @to;`);
    list = r.recordset.map((x) => x.userId);
  } catch (e) {
    console.error('❌ [hr] notify:', e.message);
  }
  if (!list.length) return;
  // đường dẫn trang (frontend config.routes.hrOtView = /hrm/ot/:id)
  pushToUsers(list, { title, body: body || '', tag: n.planId ? `hr-${n.planId}` : `hr-${n.kind}`, url: n.planId ? `/hrm/ot/${n.planId}` : '/hrm' });
}

module.exports = {
  MODULE_ID, moduleUser, moduleAdmin, isAdmin, dt, d10, num, parseId, httpError, handleError, ok,
  loadActor, VIEW_SQL, CONFIRMER_SQL, LEADER_SQL, scopeInputs, notify, later,
};
