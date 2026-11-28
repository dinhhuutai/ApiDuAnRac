// IncidentManagement/assets.js — danh mục thiết bị / máy: danh sách (kèm số sự cố đang mở), chi tiết + lịch sử sự cố,
// tra theo mã (quét QR), thêm / sửa (người xử lý + admin), xoá (admin, chỉ khi chưa có sự cố).
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, moduleAdmin, dt, parseId, httpError, handleError, ok, loadActor } = C;

const ASSET_COLS = `x.assetId, x.code, x.name, x.categoryId, c.name AS categoryName, c.icon AS categoryIcon, c.color AS categoryColor,
  x.location, x.departmentId, d.name AS departmentName, x.teamId, tm.name AS teamName, x.note, x.isActive,
  ${dt('x.createdAt', 'createdAt')}, ${dt('x.updatedAt', 'updatedAt')}`;
const ASSET_JOINS = `LEFT JOIN dbo.sc_Categories c ON c.categoryId = x.categoryId
  LEFT JOIN dbo.org_Departments d ON d.departmentId = x.departmentId
  LEFT JOIN dbo.sc_Teams tm ON tm.teamId = x.teamId`;
const likeEsc = (s) => s.replace(/[[%_]/g, (ch) => `[${ch}]`);

// ?q &categoryId &teamId &active=1|0|all
router.get('/assets', moduleUser, async (req, res) => {
  try {
    const q = req.query;
    const search = String(q.q || '').trim().slice(0, 100);
    const active = q.active === 'all' ? null : q.active === '0' ? 0 : 1;
    const pool = await poolPromise;
    const r = await pool.request()
      .input('q', sql.NVarChar(120), `%${likeEsc(search)}%`).input('hasQ', sql.Bit, !!search)
      .input('cat', sql.Int, parseId(q.categoryId)).input('team', sql.Int, parseId(q.teamId)).input('active', sql.Bit, active)
      .query(`
        SELECT TOP 2000 ${ASSET_COLS}, s.openCount, s.totalCount, ${dt('s.lastReportedAt', 'lastReportedAt')}
        FROM dbo.sc_Assets x ${ASSET_JOINS}
        OUTER APPLY (SELECT COUNT(CASE WHEN t.status IN (N'new', N'doing', N'paused') THEN 1 END) AS openCount,
                            COUNT(CASE WHEN t.status <> N'cancelled' THEN 1 END) AS totalCount, MAX(t.reportedAt) AS lastReportedAt
                     FROM dbo.sc_Tickets t WHERE t.assetId = x.assetId AND t.isDeleted = 0) s
        WHERE (@active IS NULL OR x.isActive = @active)
          AND (@cat IS NULL OR x.categoryId = @cat) AND (@team IS NULL OR x.teamId = @team)
          AND (@hasQ = 0 OR x.code LIKE @q OR x.name COLLATE Latin1_General_CI_AI LIKE @q OR x.location COLLATE Latin1_General_CI_AI LIKE @q)
        ORDER BY x.code`);
    ok(req, res, r.recordset.map((x) => ({ ...x, openCount: x.openCount || 0, totalCount: x.totalCount || 0 })));
  } catch (err) { handleError(res, err, 'GET /assets'); }
});

// tra theo mã (tem QR: /incident/new?asset=<code>) — ai có quyền module cũng dùng được để báo sự cố
router.get('/assets/code/:code', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('code', sql.NVarChar(50), String(req.params.code || '').trim().toUpperCase().slice(0, 50))
      .query(`SELECT ${ASSET_COLS} FROM dbo.sc_Assets x ${ASSET_JOINS} WHERE x.code = @code`);
    if (!r.recordset[0]) throw httpError(404, 'Không tìm thấy thiết bị theo mã này');
    ok(req, res, r.recordset[0]);
  } catch (err) { handleError(res, err, 'GET /assets/code/:code'); }
});

// chi tiết + lịch sử sự cố (người báo thường chỉ thấy sự cố của mình trong lịch sử)
router.get('/assets/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã thiết bị không hợp lệ' });
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const r = await pool.request().input('id', sql.Int, id).input('uid', sql.Int, a.userId).input('handler', sql.Bit, a.isHandler).query(`
      SELECT ${ASSET_COLS}, uc.fullName AS createdByName FROM dbo.sc_Assets x ${ASSET_JOINS} LEFT JOIN dbo.Users uc ON uc.userID = x.createdBy
      WHERE x.assetId = @id;
      SELECT TOP 200 t.ticketId, t.title, t.status, t.priority, t.impact, ${dt('t.reportedAt', 'reportedAt')}, ${dt('t.dueAt', 'dueAt')},
             ${dt('t.resolvedAt', 'resolvedAt')}, ${dt('t.closedAt', 'closedAt')}, LEFT(t.resolution, 300) AS resolutionPreview,
             ua.fullName AS assigneeName, COALESCE(ur.fullName, t.reporterName) AS reporterName
      FROM dbo.sc_Tickets t LEFT JOIN dbo.Users ua ON ua.userID = t.assigneeId LEFT JOIN dbo.Users ur ON ur.userID = t.reporterId
      WHERE t.assetId = @id AND t.isDeleted = 0 AND (@handler = 1 OR t.reporterId = @uid OR t.createdBy = @uid OR t.assigneeId = @uid)
      ORDER BY t.reportedAt DESC;
      -- bản đồ có đặt thiết bị này (chưa chạy sql/21 thì bỏ qua)
      IF OBJECT_ID(N'dbo.sc_Maps', N'U') IS NOT NULL
        EXEC sp_executesql N'SELECT m.mapId, m.name FROM dbo.sc_Maps m
          WHERE m.isDeleted = 0 AND EXISTS (SELECT 1 FROM OPENJSON(m.data, ''$.shapes'') WITH (assetId INT ''$.assetId'') s WHERE s.assetId = @id)
          ORDER BY m.sortOrder, m.name', N'@id INT', @id = @id;
      ELSE SELECT TOP 0 CAST(NULL AS INT) AS mapId, CAST(NULL AS NVARCHAR(100)) AS name;`);
    const asset = r.recordsets[0][0];
    if (!asset) throw httpError(404, 'Không tìm thấy thiết bị');
    const at = P.now();
    ok(req, res, {
      ...asset,
      tickets: r.recordsets[1].map((t) => ({ ...t, code: C.code(t.ticketId), overdue: P.isOverdue(t, at), onTime: P.onTime(t) })),
      maps: r.recordsets[2] || [],
      canEdit: a.isHandler,
    });
  } catch (err) { handleError(res, err, 'GET /assets/:id'); }
});

async function saveAsset(req, res, id) {
  const pool = await poolPromise;
  const a = await loadActor(pool, req);
  if (!a.isHandler) throw httpError(403, 'Chỉ người xử lý (thành viên nhóm xử lý) hoặc quản trị được sửa danh mục thiết bị');
  const def = P.normalizeAsset(req.body);
  const r = await pool.request()
    .input('id', sql.Int, id).input('uid', sql.Int, a.userId)
    .input('code', sql.NVarChar(50), def.code).input('name', sql.NVarChar(200), def.name)
    .input('cat', sql.Int, def.categoryId).input('location', sql.NVarChar(200), def.location)
    .input('dept', sql.Int, def.departmentId).input('team', sql.Int, def.teamId)
    .input('note', sql.NVarChar(2000), def.note).input('active', sql.Bit, def.isActive)
    .query(`
      SET XACT_ABORT ON;
      IF EXISTS (SELECT 1 FROM dbo.sc_Assets WHERE code = @code AND (@id IS NULL OR assetId <> @id))
        THROW 50220, N'Mã thiết bị này đã có — chọn mã khác', 1;
      IF @id IS NULL
      BEGIN
        INSERT INTO dbo.sc_Assets (code, name, categoryId, location, departmentId, teamId, note, isActive, createdBy)
        VALUES (@code, @name, @cat, @location, @dept, @team, @note, @active, @uid);
        SELECT CAST(SCOPE_IDENTITY() AS INT) AS assetId;
      END
      ELSE
      BEGIN
        UPDATE dbo.sc_Assets SET code = @code, name = @name, categoryId = @cat, location = @location, departmentId = @dept,
          teamId = @team, note = @note, isActive = @active, updatedBy = @uid, updatedAt = SYSDATETIME()
        WHERE assetId = @id;
        IF @@ROWCOUNT = 0 THROW 50221, N'Không tìm thấy thiết bị', 1;
        SELECT @id AS assetId;
      END`);
  ok(req, res, { assetId: r.recordset[0].assetId });
}

router.post('/assets', moduleUser, async (req, res) => {
  try { await saveAsset(req, res, null); } catch (err) { handleError(res, err, 'POST /assets'); }
});
router.put('/assets/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã thiết bị không hợp lệ' });
    await saveAsset(req, res, id);
  } catch (err) { handleError(res, err, 'PUT /assets/:id'); }
});

// xoá hẳn: chỉ thiết bị chưa có sự cố nào (đã có → "Ngừng sử dụng" để giữ lịch sử)
router.delete('/assets/:id', moduleAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã thiết bị không hợp lệ' });
    const pool = await poolPromise;
    await pool.request().input('id', sql.Int, id).query(`
      SET XACT_ABORT ON;
      IF EXISTS (SELECT 1 FROM dbo.sc_Tickets WHERE assetId = @id)
        THROW 50222, N'Thiết bị đã có sự cố — không xoá được, hãy chuyển sang "Ngừng sử dụng" để giữ lịch sử', 1;
      DELETE FROM dbo.sc_Assets WHERE assetId = @id;`);
    ok(req, res, { deleted: true });
  } catch (err) { handleError(res, err, 'DELETE /assets/:id'); }
});

module.exports = router;
