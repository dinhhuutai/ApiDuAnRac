// IncidentManagement/admin.js — cài đặt (admin module 19): nhóm xử lý + thành viên (trưởng nhóm), loại sự cố → nhóm mặc định.
// Không xoá nhóm / loại (sự cố cũ còn tham chiếu) — tắt bằng isActive.
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleAdmin, parseId, handleError, ok } = C;

const MEMBERS_JSON = `OPENJSON(@members) WITH (userId INT '$.userId', isLead BIT '$.isLead') j`;

async function saveTeam(req, res, id) {
  const def = P.normalizeTeam(req.body);
  const pool = await poolPromise;
  const r = await pool.request()
    .input('id', sql.Int, id).input('name', sql.NVarChar(100), def.name).input('description', sql.NVarChar(500), def.description)
    .input('color', sql.NVarChar(20), def.color).input('sort', sql.Int, def.sortOrder).input('active', sql.Bit, def.isActive)
    .input('members', sql.NVarChar(sql.MAX), JSON.stringify(def.members))
    .query(`
      SET XACT_ABORT ON;
      IF EXISTS (SELECT 1 FROM dbo.sc_Teams WHERE name = @name AND (@id IS NULL OR teamId <> @id))
        THROW 50230, N'Tên nhóm đã có', 1;
      IF EXISTS (SELECT 1 FROM ${MEMBERS_JSON} WHERE NOT EXISTS (SELECT 1 FROM dbo.Users u WHERE u.userID = j.userId AND u.isDeleted = 0))
        THROW 50231, N'Có thành viên không còn tài khoản — tải lại trang', 1;
      BEGIN TRAN;
      DECLARE @tid INT = @id;
      IF @tid IS NULL
      BEGIN
        INSERT INTO dbo.sc_Teams (name, description, color, sortOrder, isActive) VALUES (@name, @description, @color, @sort, @active);
        SET @tid = SCOPE_IDENTITY();
      END
      ELSE
      BEGIN
        UPDATE dbo.sc_Teams SET name = @name, description = @description, color = @color, sortOrder = @sort, isActive = @active WHERE teamId = @tid;
        IF @@ROWCOUNT = 0 THROW 50232, N'Không tìm thấy nhóm', 1;
      END
      DELETE FROM dbo.sc_TeamMembers WHERE teamId = @tid AND userId NOT IN (SELECT j.userId FROM ${MEMBERS_JSON});
      UPDATE m SET isLead = ISNULL(j.isLead, 0) FROM dbo.sc_TeamMembers m JOIN ${MEMBERS_JSON} ON j.userId = m.userId WHERE m.teamId = @tid;
      INSERT INTO dbo.sc_TeamMembers (teamId, userId, isLead)
      SELECT @tid, j.userId, ISNULL(j.isLead, 0) FROM ${MEMBERS_JSON}
      WHERE NOT EXISTS (SELECT 1 FROM dbo.sc_TeamMembers m WHERE m.teamId = @tid AND m.userId = j.userId);
      -- thành viên nhóm xử lý chưa có quyền module 19 → cấp 'user' (để vào được module)
      INSERT INTO dbo.UserModules (userId, moduleId, role)
      SELECT j.userId, 19, N'user' FROM ${MEMBERS_JSON}
      WHERE NOT EXISTS (SELECT 1 FROM dbo.UserModules um WHERE um.userId = j.userId AND um.moduleId = 19);
      COMMIT;
      SELECT @tid AS teamId;`);
  ok(req, res, { teamId: r.recordset[0].teamId });
}

router.post('/admin/teams', moduleAdmin, async (req, res) => {
  try { await saveTeam(req, res, null); } catch (err) { handleError(res, err, 'POST /admin/teams'); }
});
router.put('/admin/teams/:id', moduleAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã nhóm không hợp lệ' });
    await saveTeam(req, res, id);
  } catch (err) { handleError(res, err, 'PUT /admin/teams/:id'); }
});

async function saveCategory(req, res, id) {
  const def = P.normalizeCategory(req.body);
  const pool = await poolPromise;
  const r = await pool.request()
    .input('id', sql.Int, id).input('name', sql.NVarChar(100), def.name).input('icon', sql.NVarChar(40), def.icon)
    .input('color', sql.NVarChar(20), def.color).input('team', sql.Int, def.defaultTeamId)
    .input('sort', sql.Int, def.sortOrder).input('active', sql.Bit, def.isActive)
    .query(`
      SET XACT_ABORT ON;
      IF EXISTS (SELECT 1 FROM dbo.sc_Categories WHERE name = @name AND (@id IS NULL OR categoryId <> @id))
        THROW 50233, N'Tên loại sự cố đã có', 1;
      IF @team IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.sc_Teams WHERE teamId = @team)
        THROW 50234, N'Không tìm thấy nhóm xử lý', 1;
      IF @id IS NULL
      BEGIN
        INSERT INTO dbo.sc_Categories (name, icon, color, defaultTeamId, sortOrder, isActive) VALUES (@name, @icon, @color, @team, @sort, @active);
        SELECT CAST(SCOPE_IDENTITY() AS INT) AS categoryId;
      END
      ELSE
      BEGIN
        UPDATE dbo.sc_Categories SET name = @name, icon = @icon, color = @color, defaultTeamId = @team, sortOrder = @sort, isActive = @active
        WHERE categoryId = @id;
        IF @@ROWCOUNT = 0 THROW 50235, N'Không tìm thấy loại sự cố', 1;
        SELECT @id AS categoryId;
      END`);
  ok(req, res, { categoryId: r.recordset[0].categoryId });
}

router.post('/admin/categories', moduleAdmin, async (req, res) => {
  try { await saveCategory(req, res, null); } catch (err) { handleError(res, err, 'POST /admin/categories'); }
});
router.put('/admin/categories/:id', moduleAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã loại không hợp lệ' });
    await saveCategory(req, res, id);
  } catch (err) { handleError(res, err, 'PUT /admin/categories/:id'); }
});

module.exports = router;
