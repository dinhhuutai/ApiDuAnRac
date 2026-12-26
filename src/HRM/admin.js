// HRM/admin.js — admin module 20 (MỌI route ở đây đều qua moduleAdmin = UserModules.role 'admin' của module 20):
// danh sách người duyệt tăng ca từng cấp (theo phòng / mọi phòng). Trang tổng quan: report.js GET /admin/dashboard.
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleAdmin, dt, parseId, httpError, handleError, ok, MODULE_ID } = C;

router.get('/admin/approvers', moduleAdmin, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT a.approverId, a.stepNo, a.departmentId, d.name AS departmentName, a.userId, u.fullName, u.msnv, u.avatar,
             CAST(CASE WHEN u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1 THEN 1 ELSE 0 END AS BIT) AS isActive, ${dt('a.createdAt', 'createdAt')}
      FROM dbo.hr_OtApprovers a JOIN dbo.Users u ON u.userID = a.userId LEFT JOIN dbo.org_Departments d ON d.departmentId = a.departmentId
      ORDER BY a.stepNo, CASE WHEN a.departmentId IS NULL THEN 0 ELSE 1 END, d.sortOrder, d.name, u.fullName`);
    ok(req, res, r.recordset.map((x) => ({ ...x, stepName: P.stepName(x.stepNo) })));
  } catch (err) { handleError(res, err, 'GET /admin/approvers'); }
});

// { stepNo: 1|2|3|4, departmentId: số | null (mọi phòng), userIds: [] } — người chưa có quyền module 20 được cấp 'user'
router.post('/admin/approvers', moduleAdmin, async (req, res) => {
  try {
    const stepNo = Number(req.body?.stepNo);
    if (!P.STEP_NOS.includes(stepNo)) throw new P.ValidationError('Chọn cấp duyệt');
    const departmentId = P.idOrNull(req.body?.departmentId);
    const userIds = P.ids(req.body?.userIds, 50);
    if (!userIds.length) throw new P.ValidationError('Chọn người duyệt');
    const pool = await poolPromise;
    const r = await pool.request()
      .input('step', sql.TinyInt, stepNo).input('dept', sql.Int, departmentId).input('ids', sql.NVarChar(sql.MAX), JSON.stringify(userIds))
      .input('uid', sql.Int, req.user.userID).input('mid', sql.Int, MODULE_ID)
      .query(`
        SET XACT_ABORT ON;
        IF @dept IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.org_Departments WHERE departmentId = @dept)
          THROW 50320, N'Không tìm thấy phòng ban', 1;
        DECLARE @u TABLE (userId INT PRIMARY KEY);
        INSERT INTO @u SELECT DISTINCT u.userID FROM OPENJSON(@ids) j JOIN dbo.Users u ON u.userID = CAST(j.[value] AS INT) AND u.isDeleted = 0;
        BEGIN TRAN;
        INSERT INTO dbo.hr_OtApprovers (stepNo, departmentId, userId, createdBy)
        SELECT @step, @dept, x.userId, @uid FROM @u x
        WHERE NOT EXISTS (SELECT 1 FROM dbo.hr_OtApprovers a WHERE a.stepNo = @step AND a.userId = x.userId
          AND ((@dept IS NULL AND a.departmentId IS NULL) OR a.departmentId = @dept));
        DECLARE @added INT = @@ROWCOUNT;
        INSERT INTO dbo.UserModules (userId, moduleId, role)
        SELECT x.userId, @mid, N'user' FROM @u x
        WHERE NOT EXISTS (SELECT 1 FROM dbo.UserModules um WHERE um.userId = x.userId AND um.moduleId = @mid);
        COMMIT;
        SELECT @added AS added;`);
    ok(req, res, { added: r.recordset[0]?.added || 0 });
  } catch (err) { handleError(res, err, 'POST /admin/approvers'); }
});

router.delete('/admin/approvers/:id', moduleAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) throw httpError(400, 'Mã không hợp lệ');
    const pool = await poolPromise;
    const r = await pool.request().input('id', sql.Int, id).query('DELETE FROM dbo.hr_OtApprovers WHERE approverId = @id');
    if (!r.rowsAffected[0]) throw httpError(404, 'Không tìm thấy — tải lại trang');
    // phiếu đang chờ người này duyệt vẫn giữ người cũ (bản chụp lúc gửi); phiếu mới không chọn được người này nữa
    ok(req, res, { removed: true });
  } catch (err) { handleError(res, err, 'DELETE /admin/approvers/:id'); }
});

module.exports = router;
