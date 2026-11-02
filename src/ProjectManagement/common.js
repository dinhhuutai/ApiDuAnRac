// ProjectManagement/common.js — hàm dùng chung của module 3 "Quản lý dự án"
const zlib = require('zlib');
const { sql, poolPromise } = require('../db');
const { requireModuleRole } = require('../middleware/moduleRole');
const { pushToUsers, later } = require('../RequestManagement/notify'); // Web Push dùng chung bảng push_subscriptions
const P = require('./rules');

const MODULE_ID = 3;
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
  if (err?.number === 207 && /expectedOutput/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Chưa thêm cột mới của Quản lý dự án — cần chạy sql/14_project_task_output.sql' });
  }
  if (err?.number >= 50000 && err?.number < 51000) {
    return res.status(409).json({ success: false, code: err.number, message: err.message });
  }
  if (err?.number === 208 && /pj_/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Chưa tạo bảng Quản lý dự án — cần chạy sql/13_project_management.sql' });
  }
  console.error(`❌ [pj] ${where}:`, err);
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

/**
 * Dự án + vai trò của người xem. Không được xem → 404.
 * @returns { project, role } — role: 'admin' | 'assigner' | 'assignee'
 */
async function loadProjectAccess(pool, projectId, uid, admin) {
  const r = await pool.request().input('pid', sql.Int, projectId).input('uid', sql.Int, uid).query(`
    SELECT p.projectId, p.name, p.status, m.role AS memberRole
    FROM dbo.pj_Projects p
    LEFT JOIN dbo.pj_Members m ON m.projectId = p.projectId AND m.userId = @uid
    WHERE p.projectId = @pid AND p.isDeleted = 0`);
  const p = r.recordset[0];
  const role = p ? P.projectRole({ isAdmin: admin, memberRole: p.memberRole }) : null;
  if (!role) throw httpError(404, 'Không tìm thấy dự án hoặc bạn không thuộc dự án này');
  return { project: p, role };
}

/** Công việc + vai trò của người xem trong dự án. Người được giao chỉ xem việc của mình. */
async function loadTaskAccess(pool, taskId, uid, admin) {
  const r = await pool.request().input('tid', sql.Int, taskId).input('uid', sql.Int, uid).query(`
    SELECT t.taskId, t.projectId, t.title, t.status, t.assigneeId, t.assignerId, ${d10('t.dueDate', 'dueDate')}, p.name AS projectName,
           m.role AS memberRole
    FROM dbo.pj_Tasks t
    JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
    LEFT JOIN dbo.pj_Members m ON m.projectId = t.projectId AND m.userId = @uid
    WHERE t.taskId = @tid AND t.isDeleted = 0`);
  const t = r.recordset[0];
  const role = t ? P.projectRole({ isAdmin: admin, memberRole: t.memberRole }) : null;
  if (!t || !role || (!P.canAssign(role) && t.assigneeId !== uid)) throw httpError(404, 'Không tìm thấy công việc hoặc bạn không được xem');
  return { task: t, role };
}

/**
 * Thông báo trong ứng dụng (pj_Notifications) + Web Push. Gọi trong later() — không làm hỏng thao tác chính.
 * @param n { userIds, actorId, kind, projectId, taskId, title, body }
 */
async function notify(n) {
  const list = P.ids(n.userIds).filter((id) => id !== n.actorId);
  if (!list.length) return;
  const title = String(n.title || '').slice(0, 300);
  const body = n.body ? String(n.body).slice(0, 500) : null;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(list))
      .input('kind', sql.NVarChar(30), n.kind)
      .input('pid', sql.Int, n.projectId || null)
      .input('tid', sql.Int, n.taskId || null)
      .input('actor', sql.Int, n.actorId || null)
      .input('title', sql.NVarChar(300), title)
      .input('body', sql.NVarChar(500), body)
      .query(`
        INSERT INTO dbo.pj_Notifications (userId, projectId, taskId, actorId, kind, title, body)
        SELECT CAST([value] AS INT), @pid, @tid, @actor, @kind, @title, @body FROM OPENJSON(@ids)`);
  } catch (e) {
    console.error('❌ [pj] notify:', e.message);
  }
  pushToUsers(list, {
    title, body: body || '', tag: n.taskId ? `pj-${n.taskId}` : `pj-${n.kind}`,
    // đường dẫn trang (frontend config.routes: project, projectView = /project/p/:id, projectTask = /project/task/:id)
    // tin trao đổi trong việc → mở sẵn khung chat
    url: n.taskId ? `/project/task/${n.taskId}${['comment', 'mention'].includes(n.kind) ? '?chat=1' : ''}` : n.projectId ? `/project/p/${n.projectId}` : '/project',
  });
}

module.exports = {
  MODULE_ID, moduleUser, moduleAdmin, isAdmin, dt, d10, num, parseId, httpError, handleError, ok,
  loadProjectAccess, loadTaskAccess, notify, later,
};
