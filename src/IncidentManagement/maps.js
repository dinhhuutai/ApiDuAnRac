// IncidentManagement/maps.js — bản đồ xưởng dạng lưới ô (sql/21): danh sách, xem + màu thiết bị theo sự cố, hỏi màu định kỳ,
// tạo / lưu (người xử lý + admin; kiểm version — 2 người sửa cùng lúc thì người lưu sau phải tải lại), xoá (admin).
// Màu: rules.assetTone — đỏ (còn sự cố chưa xong) · vàng (chờ xác nhận) · xanh (không có sự cố) · xám (ngừng dùng).
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, moduleAdmin, dt, parseId, httpError, handleError, ok, loadActor } = C;

const notReady = (err) => err?.number === 208 && /sc_Maps/.test(err.message || '');
const fail = (res, err, where) => (notReady(err)
  ? res.status(503).json({ success: false, message: 'Chưa tạo bảng bản đồ — cần chạy sql/21_incident_maps.sql' })
  : handleError(res, err, where));

/**
 * Thiết bị đặt trên 1 bản đồ + sự cố chưa hoàn tất của chúng → { [assetId]: { …thiết bị, tone, open, waiting, tickets } }
 * Người không xử lý: không trả nội dung sự cố của người khác (chỉ màu + số lượng).
 */
async function mapStatus(pool, mapId, a) {
  const r = await pool.request().input('id', sql.Int, mapId).input('uid', sql.Int, a.userId).query(`
    DECLARE @ids TABLE (assetId INT PRIMARY KEY);
    INSERT INTO @ids (assetId)
    SELECT DISTINCT s.assetId FROM dbo.sc_Maps m
    CROSS APPLY OPENJSON(m.data, '$.shapes') WITH (assetId INT '$.assetId') s
    WHERE m.mapId = @id AND s.assetId IS NOT NULL;
    SELECT x.assetId, x.code, x.name, x.location, x.isActive, c.name AS categoryName, c.icon AS categoryIcon, c.color AS categoryColor
    FROM dbo.sc_Assets x JOIN @ids i ON i.assetId = x.assetId LEFT JOIN dbo.sc_Categories c ON c.categoryId = x.categoryId;
    SELECT t.assetId, t.ticketId, t.title, t.status, t.priority, t.reporterId, t.createdBy, t.assigneeId,
           ${dt('t.reportedAt', 'reportedAt')}, ${dt('t.dueAt', 'dueAt')}, ua.fullName AS assigneeName
    FROM dbo.sc_Tickets t JOIN @ids i ON i.assetId = t.assetId LEFT JOIN dbo.Users ua ON ua.userID = t.assigneeId
    WHERE t.isDeleted = 0 AND t.status IN (N'new', N'doing', N'paused', N'resolved')
    ORDER BY CASE t.priority WHEN N'urgent' THEN 0 WHEN N'high' THEN 1 WHEN N'normal' THEN 2 ELSE 3 END, t.reportedAt;`);
  const at = P.now();
  const byAsset = new Map();
  for (const t of r.recordsets[1]) {
    if (!byAsset.has(t.assetId)) byAsset.set(t.assetId, []);
    byAsset.get(t.assetId).push(t);
  }
  const out = {};
  for (const x of r.recordsets[0]) {
    const list = byAsset.get(x.assetId) || [];
    out[x.assetId] = {
      ...x,
      tone: P.assetTone(x, list),
      open: list.filter((t) => P.OPEN.includes(t.status)).length,
      waiting: list.filter((t) => t.status === 'resolved').length,
      tickets: list.filter((t) => P.canView(t, a)).map((t) => ({
        ticketId: t.ticketId, code: C.code(t.ticketId), title: t.title, status: t.status, priority: t.priority,
        reportedAt: t.reportedAt, dueAt: t.dueAt, assigneeName: t.assigneeName, overdue: P.isOverdue(t, at),
      })),
    };
  }
  return out;
}

router.get('/maps', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT m.mapId, m.name, m.description, m.cols, m.rows, m.sortOrder, ${dt('ISNULL(m.updatedAt, m.createdAt)', 'updatedAt')}
      FROM dbo.sc_Maps m WHERE m.isDeleted = 0 ORDER BY m.sortOrder, m.name`);
    ok(req, res, r.recordset);
  } catch (err) { fail(res, err, 'GET /maps'); }
});

router.get('/maps/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản đồ không hợp lệ' });
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const r = await pool.request().input('id', sql.Int, id).query(`
      SELECT m.mapId, m.name, m.description, m.cols, m.rows, m.sortOrder, m.data, m.version, ${dt('ISNULL(m.updatedAt, m.createdAt)', 'updatedAt')},
             u.fullName AS updatedByName
      FROM dbo.sc_Maps m LEFT JOIN dbo.Users u ON u.userID = ISNULL(m.updatedBy, m.createdBy)
      WHERE m.mapId = @id AND m.isDeleted = 0`);
    const m = r.recordset[0];
    if (!m) throw httpError(404, 'Không tìm thấy bản đồ');
    let data = { cells: [], shapes: [] };
    try { data = JSON.parse(m.data); } catch { /* dữ liệu hỏng → bản đồ trống */ }
    ok(req, res, { ...m, data, status: await mapStatus(pool, id, a), canEdit: a.isHandler, canDelete: a.isAdmin, now: P.now() });
  } catch (err) { fail(res, err, 'GET /maps/:id'); }
});

// chỉ màu + sự cố (trang xem hỏi lại 30 giây / lần) — nhẹ, không gửi lại hình vẽ
router.get('/maps/:id/status', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản đồ không hợp lệ' });
    const pool = await poolPromise;
    ok(req, res, { status: await mapStatus(pool, id, await loadActor(pool, req)), now: P.now() });
  } catch (err) { fail(res, err, 'GET /maps/:id/status'); }
});

async function saveMap(req, res, id) {
  const pool = await poolPromise;
  const a = await loadActor(pool, req);
  if (!a.isHandler) throw httpError(403, 'Chỉ người xử lý (thành viên nhóm xử lý) hoặc quản trị được sửa bản đồ');
  const def = P.normalizeMap(req.body);
  const version = Number.isInteger(req.body?.version) ? req.body.version : null;
  if (id && !version) throw httpError(400, 'Thiếu phiên bản bản đồ — tải lại trang');
  const r = await pool.request()
    .input('id', sql.Int, id).input('uid', sql.Int, a.userId).input('version', sql.Int, version)
    .input('name', sql.NVarChar(100), def.name).input('description', sql.NVarChar(500), def.description)
    .input('cols', sql.Int, def.cols).input('rows', sql.Int, def.rows).input('sort', sql.Int, def.sortOrder)
    .input('data', sql.NVarChar(sql.MAX), def.data)
    .query(`
      SET XACT_ABORT ON;
      IF @id IS NULL
      BEGIN
        INSERT INTO dbo.sc_Maps (name, description, cols, rows, sortOrder, data, createdBy) VALUES (@name, @description, @cols, @rows, @sort, @data, @uid);
        SELECT CAST(SCOPE_IDENTITY() AS INT) AS mapId, 1 AS version;
      END
      ELSE
      BEGIN
        UPDATE dbo.sc_Maps SET name = @name, description = @description, cols = @cols, rows = @rows, sortOrder = @sort, data = @data,
          version = version + 1, updatedBy = @uid, updatedAt = SYSDATETIME()
        WHERE mapId = @id AND isDeleted = 0 AND version = @version;
        IF @@ROWCOUNT = 0
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM dbo.sc_Maps WHERE mapId = @id AND isDeleted = 0) THROW 50241, N'Không tìm thấy bản đồ', 1;
          THROW 50242, N'Bản đồ vừa được người khác lưu — tải lại trang để xem bản mới (hình bạn vừa vẽ chưa được lưu)', 1;
        END
        SELECT @id AS mapId, (SELECT version FROM dbo.sc_Maps WHERE mapId = @id) AS version;
      END`);
  ok(req, res, r.recordset[0]);
}

router.post('/maps', moduleUser, async (req, res) => {
  try { await saveMap(req, res, null); } catch (err) { fail(res, err, 'POST /maps'); }
});
router.put('/maps/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản đồ không hợp lệ' });
    await saveMap(req, res, id);
  } catch (err) { fail(res, err, 'PUT /maps/:id'); }
});

router.delete('/maps/:id', moduleAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản đồ không hợp lệ' });
    const pool = await poolPromise;
    await pool.request().input('id', sql.Int, id).input('uid', sql.Int, req.user.userID)
      .query('UPDATE dbo.sc_Maps SET isDeleted = 1, updatedBy = @uid, updatedAt = SYSDATETIME() WHERE mapId = @id');
    ok(req, res, { deleted: true });
  } catch (err) { fail(res, err, 'DELETE /maps/:id'); }
});

module.exports = router;
