// ProjectManagement/projects.js — dự án: danh sách, chi tiết (thành viên + số việc), tạo/sửa/xoá (admin module 3), danh bạ
// Mount trong ProjectManagement/index.js (prefix /api/pj).
const express = require('express');
const { sql, poolPromise } = require('../db');
const { profileApply } = require('../utils/orgProfile');
const F = require('../RequestManagement/files');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, moduleAdmin, isAdmin, dt, d10, num, parseId, handleError, ok, loadProjectAccess } = C;

const OPEN_SQL = `N'new', N'clarify', N'doing', N'submitted', N'revise'`;
// thống kê việc theo dự án / theo người — 1 lần quét pj_Tasks
const statsCols = (where) => `
  SELECT COUNT(CASE WHEN t.status <> N'cancelled' THEN 1 END) AS total,
         COUNT(CASE WHEN t.status IN (${OPEN_SQL}) THEN 1 END) AS openCount,
         COUNT(CASE WHEN t.status IN (N'new', N'clarify') THEN 1 END) AS pendingAccept,
         COUNT(CASE WHEN t.status IN (N'doing', N'revise') THEN 1 END) AS doing,
         COUNT(CASE WHEN t.status IN (N'clarify', N'submitted') THEN 1 END) AS waiting,
         COUNT(CASE WHEN t.status IN (N'doing', N'revise') AND t.dueDate < CONVERT(date, @today, 23) THEN 1 END) AS overdue,
         COUNT(CASE WHEN t.status = N'done' THEN 1 END) AS done
  FROM dbo.pj_Tasks t WHERE t.isDeleted = 0 AND ${where}`;
/** Số tin nhắn trò chuyện của người khác sau tin cuối @uid đã đọc (pj_ChatReads) — cột chatUnread */
const chatUnreadSql = (pidCol) => `
  SELECT COUNT(*) AS chatUnread FROM dbo.pj_Messages msg
  WHERE msg.projectId = ${pidCol} AND msg.isDeleted = 0 AND msg.userId <> @uid
    AND msg.messageId > ISNULL((SELECT r.lastReadId FROM dbo.pj_ChatReads r WHERE r.projectId = ${pidCol} AND r.userId = @uid), 0)`;
const statOut = (s) => ({
  total: s.total || 0, open: s.openCount || 0, pendingAccept: s.pendingAccept || 0, doing: s.doing || 0,
  waiting: s.waiting || 0, overdue: s.overdue || 0, done: s.done || 0,
});

/* ================================ DANH BẠ ================================ */
// Mọi nhân viên đang hoạt động (chọn thành viên dự án — thêm vào dự án là tự có quyền module). Nhớ 60 giây.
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

/* ================================ DANH SÁCH ================================ */

router.get('/projects', moduleUser, async (req, res) => {
  try {
    const uid = req.user.userID;
    const pool = await poolPromise;
    const r = await pool.request()
      .input('uid', sql.Int, uid).input('isAdmin', sql.Bit, isAdmin(req))
      .input('all', sql.Bit, req.query.status === 'all').input('today', sql.VarChar(10), P.today())
      .query(`
        SELECT p.projectId, p.name, p.code, p.status, p.color, ${d10('p.startDate', 'startDate')}, ${d10('p.endDate', 'endDate')},
               m.role AS memberRole,
               (SELECT COUNT(*) FROM dbo.pj_Members x WHERE x.projectId = p.projectId) AS memberCount,
               s.total, s.openCount, s.pendingAccept, s.doing, s.waiting, s.overdue, s.done,
               my.total AS myTotal, my.openCount AS myOpen, my.pendingAccept AS myPendingAccept, my.doing AS myDoing,
               my.waiting AS myWaiting, my.overdue AS myOverdue, my.done AS myDone, cu.chatUnread
        FROM dbo.pj_Projects p
        LEFT JOIN dbo.pj_Members m ON m.projectId = p.projectId AND m.userId = @uid
        OUTER APPLY (${statsCols('t.projectId = p.projectId')}) s
        OUTER APPLY (${statsCols('t.projectId = p.projectId AND t.assigneeId = @uid')}) my
        OUTER APPLY (${chatUnreadSql('p.projectId')}) cu
        WHERE p.isDeleted = 0 AND (@isAdmin = 1 OR m.userId IS NOT NULL) AND (@all = 1 OR p.status <> N'archived')
        ORDER BY CASE p.status WHEN N'active' THEN 0 WHEN N'paused' THEN 1 WHEN N'done' THEN 2 ELSE 3 END, p.projectId DESC`);
    ok(req, res, r.recordset.map((p) => {
      const role = P.projectRole({ isAdmin: isAdmin(req), memberRole: p.memberRole });
      return {
        projectId: p.projectId, name: p.name, code: p.code, status: p.status, color: p.color, startDate: p.startDate, endDate: p.endDate,
        role, memberCount: p.memberCount, chatUnread: p.memberRole ? p.chatUnread || 0 : 0,
        // người được giao chỉ thấy số việc của mình
        stats: P.canAssign(role) ? statOut(p) : null,
        mine: statOut({ total: p.myTotal, openCount: p.myOpen, pendingAccept: p.myPendingAccept, doing: p.myDoing, waiting: p.myWaiting, overdue: p.myOverdue, done: p.myDone }),
      };
    }));
  } catch (err) { handleError(res, err, 'GET /projects'); }
});

/* ================================ CHI TIẾT ================================ */

// Tệp "đặc tả" của dự án (form tạo/sửa dự án) — không gồm tệp của công việc / bài thông tin / tin nhắn
const SPEC_FILES = 'f.taskId IS NULL AND f.postId IS NULL AND f.messageId IS NULL';

async function projectDetail(pool, projectId, uid, admin) {
  const { role } = await loadProjectAccess(pool, projectId, uid, admin);
  const r = await pool.request().input('pid', sql.Int, projectId).input('uid', sql.Int, uid).input('today', sql.VarChar(10), P.today()).query(`
    SELECT p.projectId, p.name, p.code, p.description, p.goals, p.status, p.color,
           ${d10('p.startDate', 'startDate')}, ${d10('p.endDate', 'endDate')}, ${dt('p.createdAt', 'createdAt')}, u.fullName AS createdByName,
           (SELECT COUNT(*) FROM dbo.pj_Posts po WHERE po.projectId = p.projectId AND po.isDeleted = 0) AS postCount,
           cu.chatUnread
    FROM dbo.pj_Projects p LEFT JOIN dbo.Users u ON u.userID = p.createdBy
    OUTER APPLY (${chatUnreadSql('p.projectId')}) cu
    WHERE p.projectId = @pid;

    -- cur = việc chưa xong "nổi bật" nhất của thành viên (đang làm gì); blk = việc @uid giao người này chưa xong (giao tuần tự)
    SELECT m.userId, u.fullName AS name, u.msnv, u.avatar, m.role, d.name AS dept,
           CAST(CASE WHEN u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1 THEN 1 ELSE 0 END AS bit) AS active,
           s.total, s.openCount, s.pendingAccept, s.doing, s.waiting, s.overdue, s.done,
           cur.taskId AS curTaskId, cur.title AS curTitle, cur.status AS curStatus, ${d10('cur.dueDate', 'curDueDate')},
           blk.taskId AS blkTaskId, blk.title AS blkTitle, blk.status AS blkStatus
    FROM dbo.pj_Members m
    JOIN dbo.Users u ON u.userID = m.userId
    ${profileApply('u')}
    LEFT JOIN dbo.org_Departments d ON d.departmentId = p.departmentId
    OUTER APPLY (${statsCols('t.projectId = m.projectId AND t.assigneeId = m.userId')}) s
    OUTER APPLY (
      SELECT TOP 1 t.taskId, t.title, t.status, t.dueDate FROM dbo.pj_Tasks t
      WHERE t.projectId = m.projectId AND t.assigneeId = m.userId AND t.isDeleted = 0 AND t.status IN (${OPEN_SQL})
      ORDER BY CASE WHEN t.status IN (N'doing', N'revise') THEN 0 WHEN t.status = N'submitted' THEN 1 ELSE 2 END, ISNULL(t.dueDate, '9999-12-31'), t.taskId) cur
    OUTER APPLY (
      SELECT TOP 1 t.taskId, t.title, t.status FROM dbo.pj_Tasks t
      WHERE t.projectId = m.projectId AND t.assigneeId = m.userId AND t.assignerId = @uid AND t.isDeleted = 0 AND t.status IN (${OPEN_SQL})
      ORDER BY t.taskId) blk
    WHERE m.projectId = @pid
    ORDER BY CASE m.role WHEN N'assigner' THEN 0 ELSE 1 END, u.fullName;

    SELECT f.fileId, f.storageKey, f.fileName, f.mimeType, f.sizeBytes, f.hasThumb, f.width, f.height, f.uploadedBy, ${dt('f.createdAt', 'createdAt')}
    FROM dbo.pj_Files f WHERE f.projectId = @pid AND ${SPEC_FILES} ORDER BY f.fileId;`);
  const p = r.recordsets[0][0];
  const assigner = P.canAssign(role);
  const isMember = r.recordsets[1].some((m) => m.userId === uid);
  return {
    ...p,
    chatUnread: isMember ? p.chatUnread || 0 : 0,
    role,
    // người được giao: thấy người giao việc + chính mình, không thấy số việc của người khác
    members: r.recordsets[1]
      .filter((m) => assigner || m.role === 'assigner' || m.userId === uid)
      .map(({ total, openCount, pendingAccept, doing, waiting, overdue, done, curTaskId, curTitle, curStatus, curDueDate, blkTaskId, blkTitle, blkStatus, ...m }) => {
        const seeWork = assigner || m.userId === uid;
        return {
          ...m, active: !!m.active,
          stats: seeWork ? statOut({ total, openCount, pendingAccept, doing, waiting, overdue, done }) : null,
          current: seeWork && curTaskId ? { taskId: curTaskId, title: curTitle, status: curStatus, dueDate: curDueDate } : null,
          blockedBy: assigner && blkTaskId ? { taskId: blkTaskId, title: blkTitle, status: blkStatus } : null,
        };
      }),
    // danh sách @nhắc tên trong trò chuyện = mọi thành viên (kể cả người được giao khác)
    mentionable: r.recordsets[1].map((m) => ({ id: m.userId, name: m.name, avatar: m.avatar })),
    files: r.recordsets[2].map((f) => F.fileOut({ ...f, fileId: num(f.fileId) })),
    permissions: { manage: admin, assign: assigner, member: isMember },
  };
}

router.get('/projects/:id', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    ok(req, res, await projectDetail(await poolPromise, pid, req.user.userID, isAdmin(req)));
  } catch (err) { handleError(res, err, 'GET /projects/:id'); }
});

/* ================================ TẠO / SỬA (admin) ================================ */
// Thành viên chưa có quyền module 3 → tự cấp quyền 'user' (để vào được module). Tệp đặc tả: tải lên qua PUT /files/upload.
const MEMBERS_JSON = `OPENJSON(@members) WITH (userId INT '$.userId', role NVARCHAR(20) '$.role') j`;
const FILES_JSON = `OPENJSON(@files) WITH ([key] NVARCHAR(200) '$.key', name NVARCHAR(255) '$.name', mime NVARCHAR(150) '$.mime',
  size BIGINT '$.size', hasThumb BIT '$.hasThumb', width INT '$.width', height INT '$.height') j`;

function projectInputs(rq, def, uid) {
  return rq
    .input('uid', sql.Int, uid)
    .input('name', sql.NVarChar(200), def.name)
    .input('code', sql.NVarChar(30), def.code)
    .input('description', sql.NVarChar(sql.MAX), def.description)
    .input('goals', sql.NVarChar(sql.MAX), def.goals)
    .input('startDate', sql.VarChar(10), def.startDate)
    .input('endDate', sql.VarChar(10), def.endDate)
    .input('status', sql.NVarChar(20), def.status)
    .input('color', sql.NVarChar(20), def.color)
    .input('members', sql.NVarChar(sql.MAX), JSON.stringify(def.members));
}

const GRANT_SQL = `
  -- thành viên còn hoạt động + chưa có quyền module 3 → cấp quyền 'user'
  INSERT INTO dbo.UserModules (userId, moduleId, role)
  SELECT j.userId, ${C.MODULE_ID}, N'user' FROM ${MEMBERS_JSON}
  JOIN dbo.Users u ON u.userID = j.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1
  WHERE NOT EXISTS (SELECT 1 FROM dbo.UserModules um WHERE um.userId = j.userId AND um.moduleId = ${C.MODULE_ID});`;

const CHECK_MEMBERS_SQL = `
  IF EXISTS (SELECT 1 FROM ${MEMBERS_JSON} WHERE NOT EXISTS (SELECT 1 FROM dbo.Users u WHERE u.userID = j.userId AND u.isDeleted = 0))
    THROW 50131, N'Có thành viên không còn trong danh sách nhân viên', 1;`;

router.post('/projects', moduleAdmin, async (req, res) => {
  try {
    const def = P.normalizeProject(req.body);
    const uid = req.user.userID;
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    const pool = await poolPromise;
    const r = await projectInputs(pool.request(), def, uid)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files))
      .query(`
        SET XACT_ABORT ON;
        ${CHECK_MEMBERS_SQL}
        BEGIN TRAN;
        DECLARE @pid INT;
        INSERT INTO dbo.pj_Projects (name, code, description, goals, startDate, endDate, status, color, createdBy)
        VALUES (@name, @code, @description, @goals, CONVERT(date, @startDate, 23), CONVERT(date, @endDate, 23), @status, @color, @uid);
        SET @pid = SCOPE_IDENTITY();
        INSERT INTO dbo.pj_Members (projectId, userId, role, addedBy) SELECT @pid, j.userId, j.role, @uid FROM ${MEMBERS_JSON};
        INSERT INTO dbo.pj_Files (storageKey, fileName, mimeType, sizeBytes, hasThumb, width, height, projectId, uploadedBy)
        SELECT j.[key], j.name, j.mime, j.size, ISNULL(j.hasThumb, 0), j.width, j.height, @pid, @uid FROM ${FILES_JSON};
        ${GRANT_SQL}
        COMMIT;
        SELECT @pid AS projectId;`);
    const projectId = r.recordset[0].projectId;
    ok(req, res, { projectId });
    C.later(() => C.notify({
      userIds: def.members.map((m) => m.userId), actorId: uid, kind: 'member', projectId,
      title: `Bạn được thêm vào dự án "${def.name}"`, body: 'Mở module Quản lý dự án để xem',
    }));
  } catch (err) { handleError(res, err, 'POST /projects'); }
});

router.put('/projects/:id', moduleAdmin, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const def = P.normalizeProject(req.body);
    const uid = req.user.userID;
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    const keep = P.ids(req.body?.keepFileIds, 200);
    const pool = await poolPromise;
    const r = await projectInputs(pool.request(), def, uid)
      .input('pid', sql.Int, pid)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files))
      .input('keep', sql.NVarChar(sql.MAX), JSON.stringify(keep))
      .query(`
        SET XACT_ABORT ON;
        ${CHECK_MEMBERS_SQL}
        BEGIN TRAN;
        IF NOT EXISTS (SELECT 1 FROM dbo.pj_Projects WITH (UPDLOCK, HOLDLOCK) WHERE projectId = @pid AND isDeleted = 0)
          THROW 50132, N'Không tìm thấy dự án', 1;
        -- bỏ thành viên còn việc chưa xong → chặn (người đó sẽ không mở được việc của mình nữa)
        DECLARE @busy NVARCHAR(200) = (
          SELECT TOP 1 CONCAT(u.fullName, N' còn ', COUNT(*), N' việc chưa xong') FROM dbo.pj_Tasks t JOIN dbo.Users u ON u.userID = t.assigneeId
          WHERE t.projectId = @pid AND t.isDeleted = 0 AND t.status IN (${OPEN_SQL})
            AND t.assigneeId NOT IN (SELECT j.userId FROM ${MEMBERS_JSON})
          GROUP BY u.fullName);
        IF @busy IS NOT NULL BEGIN
          DECLARE @msg NVARCHAR(400) = CONCAT(N'Không bỏ được thành viên: ', @busy, N' — huỷ hoặc hoàn tất các việc đó trước');
          THROW 50133, @msg, 1;
        END
        UPDATE dbo.pj_Projects
        SET name = @name, code = @code, description = @description, goals = @goals,
            startDate = CONVERT(date, @startDate, 23), endDate = CONVERT(date, @endDate, 23), status = @status, color = @color,
            updatedBy = @uid, updatedAt = SYSDATETIME()
        WHERE projectId = @pid;
        DELETE FROM dbo.pj_Members WHERE projectId = @pid AND userId NOT IN (SELECT j.userId FROM ${MEMBERS_JSON});
        UPDATE m SET role = j.role FROM dbo.pj_Members m JOIN ${MEMBERS_JSON} ON j.userId = m.userId WHERE m.projectId = @pid AND m.role <> j.role;
        DECLARE @added TABLE (userId INT);
        INSERT INTO dbo.pj_Members (projectId, userId, role, addedBy)
        OUTPUT INSERTED.userId INTO @added
        SELECT @pid, j.userId, j.role, @uid FROM ${MEMBERS_JSON}
        WHERE NOT EXISTS (SELECT 1 FROM dbo.pj_Members m WHERE m.projectId = @pid AND m.userId = j.userId);
        DELETE f FROM dbo.pj_Files f WHERE f.projectId = @pid AND ${SPEC_FILES}
          AND f.fileId NOT IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@keep));
        INSERT INTO dbo.pj_Files (storageKey, fileName, mimeType, sizeBytes, hasThumb, width, height, projectId, uploadedBy)
        SELECT j.[key], j.name, j.mime, j.size, ISNULL(j.hasThumb, 0), j.width, j.height, @pid, @uid FROM ${FILES_JSON};
        ${GRANT_SQL}
        COMMIT;
        SELECT userId FROM @added;`);
    ok(req, res, { projectId: pid });
    const added = r.recordset.map((x) => x.userId);
    C.later(() => C.notify({ userIds: added, actorId: uid, kind: 'member', projectId: pid, title: `Bạn được thêm vào dự án "${def.name}"`, body: 'Mở module Quản lý dự án để xem' }));
  } catch (err) { handleError(res, err, 'PUT /projects/:id'); }
});

// Xoá mềm (admin). Công việc vẫn còn trong DB, không hiện nữa.
router.delete('/projects/:id', moduleAdmin, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const pool = await poolPromise;
    const r = await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, req.user.userID).query(`
      UPDATE dbo.pj_Projects SET isDeleted = 1, updatedBy = @uid, updatedAt = SYSDATETIME() WHERE projectId = @pid AND isDeleted = 0;
      UPDATE dbo.pj_Notifications SET isRead = 1 WHERE projectId = @pid AND isRead = 0;`);
    if (!r.rowsAffected[0]) return res.status(404).json({ success: false, message: 'Không tìm thấy dự án' });
    ok(req, res, { projectId: pid, deleted: true });
  } catch (err) { handleError(res, err, 'DELETE /projects/:id'); }
});

module.exports = router;
module.exports.projectDetail = projectDetail;
