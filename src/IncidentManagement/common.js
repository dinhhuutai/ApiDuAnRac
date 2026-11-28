// IncidentManagement/common.js — hàm dùng chung của module 19 "Quản lý sự cố"
const zlib = require('zlib');
const { sql, poolPromise } = require('../db');
const { requireModuleRole } = require('../middleware/moduleRole');
const { pushToUsers, later } = require('../RequestManagement/notify'); // Web Push dùng chung bảng push_subscriptions
const P = require('./rules');

const MODULE_ID = 19;
const moduleUser = requireModuleRole(MODULE_ID, ['user', 'admin']);
const moduleAdmin = requireModuleRole(MODULE_ID, ['admin']);
const isAdmin = (req) => req.moduleRole === 'admin';

/** Cột DATETIME2 → 'YYYY-MM-DDTHH:mm:ss' giờ VN (không múi giờ) */
const dt = (col, alias) => `CONVERT(varchar(19), ${col}, 126) AS ${alias}`;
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
    return res.status(409).json({ success: false, message: 'Bị trùng — mã / tên này đã có' });
  }
  if (err?.number === 208 && /sc_/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Chưa tạo bảng Quản lý sự cố — cần chạy sql/20_incident_management.sql' });
  }
  console.error(`❌ [sc] ${where}:`, err);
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

/** Người thao tác: admin module + nhóm xử lý mình thuộc (nhóm đang hoạt động) → rules.actorOf */
async function loadActor(pool, req) {
  const r = await pool.request().input('uid', sql.Int, req.user.userID).query(`
    SELECT m.teamId, m.isLead FROM dbo.sc_TeamMembers m JOIN dbo.sc_Teams t ON t.teamId = m.teamId AND t.isActive = 1
    WHERE m.userId = @uid`);
  return P.actorOf({ userId: req.user.userID, isAdmin: isAdmin(req), teams: r.recordset });
}

/**
 * Người nhận thông báo sự cố mới của 1 nhóm: trưởng nhóm (nhóm chưa có trưởng → mọi thành viên).
 * Sự cố chưa có nhóm (người báo để trống) → trưởng của MỌI nhóm đang hoạt động (cùng quy tắc), để người đúng việc nhận / chuyển nhóm;
 * chưa nhóm nào có người → admin module 19.
 */
async function teamLeads(pool, teamId) {
  if (!teamId) {
    const r = await pool.request().input('mid', sql.Int, MODULE_ID).query(`
      SELECT DISTINCT m.userId FROM dbo.sc_TeamMembers m
      JOIN dbo.sc_Teams t ON t.teamId = m.teamId AND t.isActive = 1
      JOIN dbo.Users u ON u.userID = m.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1
      WHERE m.isLead = 1 OR NOT EXISTS (SELECT 1 FROM dbo.sc_TeamMembers x WHERE x.teamId = m.teamId AND x.isLead = 1);
      SELECT um.userId FROM dbo.UserModules um JOIN dbo.Users u ON u.userID = um.userId
      WHERE um.moduleId = @mid AND um.role = N'admin' AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1;`);
    const leads = r.recordsets[0].map((x) => x.userId);
    return leads.length ? leads : r.recordsets[1].map((x) => x.userId);
  }
  const r = await pool.request().input('tid', sql.Int, teamId).query(`
    SELECT m.userId, m.isLead FROM dbo.sc_TeamMembers m JOIN dbo.Users u ON u.userID = m.userId
    WHERE m.teamId = @tid AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1`);
  const leads = r.recordset.filter((x) => x.isLead).map((x) => x.userId);
  return leads.length ? leads : r.recordset.map((x) => x.userId);
}

/** Mã hiển thị: 12 → SC-0012 */
const code = (id) => `SC-${String(id).padStart(4, '0')}`;

/**
 * Thông báo trong ứng dụng (sc_Notifications) + Web Push. Gọi trong later() — không làm hỏng thao tác chính.
 * @param n { userIds, actorId, kind, ticketId, title, body }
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
      .input('tid', sql.Int, n.ticketId || null)
      .input('actor', sql.Int, n.actorId || null)
      .input('title', sql.NVarChar(300), title)
      .input('body', sql.NVarChar(500), body)
      .query(`
        INSERT INTO dbo.sc_Notifications (userId, ticketId, actorId, kind, title, body)
        SELECT CAST([value] AS INT), @tid, @actor, @kind, @title, @body FROM OPENJSON(@ids)`);
  } catch (e) {
    console.error('❌ [sc] notify:', e.message);
  }
  // đường dẫn trang (frontend config.routes.incidentView = /incident/t/:id)
  pushToUsers(list, { title, body: body || '', tag: n.ticketId ? `sc-${n.ticketId}` : `sc-${n.kind}`, url: n.ticketId ? `/incident/t/${n.ticketId}` : '/incident' });
}

module.exports = {
  MODULE_ID, moduleUser, moduleAdmin, isAdmin, dt, num, parseId, httpError, handleError, ok,
  loadActor, teamLeads, code, notify, later,
};
