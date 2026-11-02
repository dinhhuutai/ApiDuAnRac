// ProjectManagement/collab.js — phần dùng chung của 1 dự án (2026-11-02):
//   Thông tin chung: thành viên đăng bài (tiêu đề / nội dung / tệp) — GET/POST /projects/:id/posts · PUT/DELETE /posts/:id
//   Trò chuyện:      tin nhắn + tệp + @nhắc tên — GET/POST /projects/:id/messages · DELETE /messages/:id · POST /projects/:id/messages/read
//   Tệp:             mọi tệp của dự án (đặc tả, bài đăng, trò chuyện, công việc) — GET /projects/:id/files
// Ai xem: thành viên dự án + admin module 3 (loadProjectAccess). Người được giao chỉ thấy tệp công việc của mình.
// Không WebSocket: trang trò chuyện hỏi tin mới (?after=) vài giây/lần khi đang mở.
const express = require('express');
const { sql, poolPromise } = require('../db');
const F = require('../RequestManagement/files');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, isAdmin, dt, num, parseId, httpError, handleError, ok, loadProjectAccess } = C;

const FILE_COLS = `f.fileId, f.storageKey, f.fileName, f.mimeType, f.sizeBytes, f.hasThumb, f.width, f.height, f.uploadedBy, ${dt('f.createdAt', 'createdAt')}`;
const FILES_JSON = `OPENJSON(@files) WITH ([key] NVARCHAR(200) '$.key', name NVARCHAR(255) '$.name', mime NVARCHAR(150) '$.mime',
  size BIGINT '$.size', hasThumb BIT '$.hasThumb', width INT '$.width', height INT '$.height') j`;
const insertFiles = (col, idVar) => `
  INSERT INTO dbo.pj_Files (storageKey, fileName, mimeType, sizeBytes, hasThumb, width, height, projectId, ${col}, uploadedBy)
  SELECT j.[key], j.name, j.mime, j.size, ISNULL(j.hasThumb, 0), j.width, j.height, @pid, ${idVar}, @uid FROM ${FILES_JSON};`;
const fileRow = (f) => F.fileOut({ ...f, fileId: num(f.fileId) });
const groupFiles = (rows, key) => {
  const m = new Map();
  for (const f of rows) {
    const k = num(f[key]);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(fileRow(f));
  }
  return m;
};
const short = (s, n = 120) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

async function memberIds(pool, pid) {
  const r = await pool.request().input('pid', sql.Int, pid).query('SELECT userId FROM dbo.pj_Members WHERE projectId = @pid');
  return r.recordset.map((x) => x.userId);
}
const actorName = async (pool, uid) => (await pool.request().input('uid', sql.Int, uid).query('SELECT fullName FROM dbo.Users WHERE userID = @uid')).recordset[0]?.fullName || 'Ai đó';

/* ================================ THÔNG TIN CHUNG ================================ */

async function loadPosts(pool, pid, { postId = null } = {}) {
  const r = await pool.request().input('pid', sql.Int, pid).input('post', sql.BigInt, postId).query(`
    SELECT TOP 300 po.postId, po.userId, u.fullName, u.avatar, po.title, po.body, po.isPinned,
           ${dt('po.createdAt', 'createdAt')}, ${dt('po.updatedAt', 'updatedAt')}
    FROM dbo.pj_Posts po JOIN dbo.Users u ON u.userID = po.userId
    WHERE po.projectId = @pid AND po.isDeleted = 0 AND (@post IS NULL OR po.postId = @post)
    ORDER BY po.isPinned DESC, po.postId DESC;
    SELECT ${FILE_COLS}, f.postId FROM dbo.pj_Files f
    JOIN dbo.pj_Posts po ON po.postId = f.postId AND po.isDeleted = 0
    WHERE po.projectId = @pid AND (@post IS NULL OR po.postId = @post) ORDER BY f.fileId;`);
  const files = groupFiles(r.recordsets[1], 'postId');
  return r.recordsets[0].map((p) => ({ ...p, postId: num(p.postId), isPinned: !!p.isPinned, files: files.get(num(p.postId)) || [] }));
}
const canManagePost = (post, uid, role) => post.userId === uid || P.canAssign(role);

router.get('/projects/:id/posts', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const rows = await loadPosts(pool, pid);
    ok(req, res, { rows: rows.map((p) => ({ ...p, canEdit: canManagePost(p, uid, role) })), canPost: true });
  } catch (err) { handleError(res, err, 'GET /projects/:id/posts'); }
});

router.post('/projects/:id/posts', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { project, role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    const def = P.normalizePost(req.body, { fileCount: files.length });
    // ghim bài: chỉ người giao việc / quản trị
    const pinned = def.isPinned && P.canAssign(role);
    const r = await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, uid)
      .input('title', sql.NVarChar(300), def.title).input('body', sql.NVarChar(sql.MAX), def.body).input('pinned', sql.Bit, pinned)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRAN;
        DECLARE @post BIGINT;
        INSERT INTO dbo.pj_Posts (projectId, userId, title, body, isPinned) VALUES (@pid, @uid, @title, @body, @pinned);
        SET @post = SCOPE_IDENTITY();
        ${insertFiles('postId', '@post')}
        COMMIT;
        SELECT @post AS postId;`);
    const postId = num(r.recordset[0].postId);
    const [post] = await loadPosts(pool, pid, { postId });
    ok(req, res, { ...post, canEdit: true });
    C.later(async () => {
      const name = await actorName(pool, uid);
      await C.notify({
        userIds: await memberIds(pool, pid), actorId: uid, kind: 'post', projectId: pid,
        title: `${name} thêm thông tin vào dự án "${project.name}"`, body: short(def.title || def.body || `${files.length} tệp đính kèm`),
      });
    });
  } catch (err) { handleError(res, err, 'POST /projects/:id/posts'); }
});

async function loadPostAccess(pool, postId, uid, admin) {
  const r = await pool.request().input('post', sql.BigInt, postId).query('SELECT postId, projectId, userId FROM dbo.pj_Posts WHERE postId = @post AND isDeleted = 0');
  const post = r.recordset[0];
  if (!post) throw httpError(404, 'Không tìm thấy bài thông tin');
  const { role } = await loadProjectAccess(pool, post.projectId, uid, admin);
  if (!canManagePost(post, uid, role)) throw httpError(403, 'Chỉ người đăng hoặc người giao việc được sửa / xoá');
  return { post, role };
}

router.put('/posts/:id', moduleUser, async (req, res) => {
  try {
    const postId = parseId(req.params.id);
    if (!postId) return res.status(400).json({ success: false, message: 'Mã bài không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { post, role } = await loadPostAccess(pool, postId, uid, isAdmin(req));
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    const keep = P.ids(req.body?.keepFileIds, 200);
    const def = P.normalizePost(req.body, { fileCount: files.length + keep.length });
    await pool.request().input('post', sql.BigInt, postId).input('pid', sql.Int, post.projectId).input('uid', sql.Int, uid)
      .input('title', sql.NVarChar(300), def.title).input('body', sql.NVarChar(sql.MAX), def.body)
      .input('pinned', sql.Bit, P.canAssign(role) ? def.isPinned : null)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('keep', sql.NVarChar(sql.MAX), JSON.stringify(keep))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRAN;
        UPDATE dbo.pj_Posts SET title = @title, body = @body, isPinned = ISNULL(@pinned, isPinned), updatedAt = SYSDATETIME()
        WHERE postId = @post AND isDeleted = 0;
        DELETE FROM dbo.pj_Files WHERE postId = @post AND fileId NOT IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@keep));
        ${insertFiles('postId', '@post')}
        COMMIT;`);
    const [out] = await loadPosts(pool, post.projectId, { postId });
    ok(req, res, { ...out, canEdit: true });
  } catch (err) { handleError(res, err, 'PUT /posts/:id'); }
});

router.delete('/posts/:id', moduleUser, async (req, res) => {
  try {
    const postId = parseId(req.params.id);
    if (!postId) return res.status(400).json({ success: false, message: 'Mã bài không hợp lệ' });
    const pool = await poolPromise;
    await loadPostAccess(pool, postId, req.user.userID, isAdmin(req));
    await pool.request().input('post', sql.BigInt, postId).query('UPDATE dbo.pj_Posts SET isDeleted = 1, updatedAt = SYSDATETIME() WHERE postId = @post');
    ok(req, res, { postId, deleted: true });
  } catch (err) { handleError(res, err, 'DELETE /posts/:id'); }
});

/* ================================ TRÒ CHUYỆN ================================ */

const MSG_SELECT = `
  SELECT ms.messageId, ms.userId, u.fullName, u.avatar, ms.body, ms.replyToId, ms.mentions, ms.isDeleted, ${dt('ms.createdAt', 'createdAt')},
         rp.userId AS replyUserId, ru.fullName AS replyName, rp.body AS replyBody, rp.isDeleted AS replyDeleted
  FROM dbo.pj_Messages ms
  JOIN @ids x ON x.messageId = ms.messageId
  JOIN dbo.Users u ON u.userID = ms.userId
  LEFT JOIN dbo.pj_Messages rp ON rp.messageId = ms.replyToId
  LEFT JOIN dbo.Users ru ON ru.userID = rp.userId
  ORDER BY ms.messageId;
  SELECT ${FILE_COLS}, f.messageId FROM dbo.pj_Files f JOIN @ids x ON x.messageId = f.messageId ORDER BY f.fileId;`;

function messagesOut(r) {
  const files = groupFiles(r.recordsets[1], 'messageId');
  return r.recordsets[0].map((m) => {
    const id = num(m.messageId);
    let mentions = [];
    try { mentions = m.mentions ? JSON.parse(m.mentions) : []; } catch { mentions = []; }
    return {
      messageId: id, userId: m.userId, fullName: m.fullName, avatar: m.avatar, createdAt: m.createdAt, isDeleted: !!m.isDeleted,
      body: m.isDeleted ? null : m.body, mentions,
      files: m.isDeleted ? [] : files.get(id) || [],
      reply: m.replyToId ? { messageId: num(m.replyToId), userId: m.replyUserId, fullName: m.replyName, body: m.replyDeleted ? null : short(m.replyBody, 140) } : null,
    };
  });
}

// ?after=<id> → tin mới hơn (hỏi định kỳ) · ?before=<id> → 40 tin cũ hơn · không có → 40 tin gần nhất
router.get('/projects/:id/messages', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const after = parseId(req.query.after);
    const before = parseId(req.query.before);
    const r = await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, uid)
      .input('after', sql.BigInt, after).input('before', sql.BigInt, before)
      .query(`
        DECLARE @ids TABLE (messageId BIGINT PRIMARY KEY);
        IF @after IS NOT NULL
          INSERT INTO @ids SELECT TOP 200 messageId FROM dbo.pj_Messages WHERE projectId = @pid AND messageId > @after ORDER BY messageId;
        ELSE
          INSERT INTO @ids SELECT TOP 40 messageId FROM dbo.pj_Messages
          WHERE projectId = @pid AND (@before IS NULL OR messageId < @before) ORDER BY messageId DESC;
        ${MSG_SELECT}
        SELECT ISNULL((SELECT lastReadId FROM dbo.pj_ChatReads WHERE projectId = @pid AND userId = @uid), 0) AS lastReadId,
               CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.pj_Messages WHERE projectId = @pid
                 AND messageId < ISNULL((SELECT MIN(messageId) FROM @ids), 0)) THEN 1 ELSE 0 END AS bit) AS hasMore;`);
    const rows = messagesOut(r);
    const meta = r.recordsets[2][0] || {};
    ok(req, res, { rows, lastReadId: num(meta.lastReadId) || 0, hasMore: !after && !!meta.hasMore });
  } catch (err) { handleError(res, err, 'GET /projects/:id/messages'); }
});

router.post('/projects/:id/messages', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { project } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const files = F.readAttachments(req.body?.attachments, uid, { max: 10 });
    const def = P.normalizeMessage(req.body, { fileCount: files.length });
    const members = await memberIds(pool, pid);
    const mentioned = P.mentionTargets(req.body?.mentionIds, members, uid);
    const r = await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, uid)
      .input('body', sql.NVarChar(4000), def.body).input('reply', sql.BigInt, def.replyToId)
      .input('mentions', sql.NVarChar(1000), mentioned.length ? JSON.stringify(mentioned) : null)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRAN;
        DECLARE @mid BIGINT;
        INSERT INTO dbo.pj_Messages (projectId, userId, body, replyToId, mentions)
        VALUES (@pid, @uid, @body, (SELECT messageId FROM dbo.pj_Messages WHERE messageId = @reply AND projectId = @pid), @mentions);
        SET @mid = SCOPE_IDENTITY();
        ${insertFiles('messageId', '@mid')}
        -- tin của mình coi như đã đọc
        MERGE dbo.pj_ChatReads WITH (HOLDLOCK) AS d
        USING (SELECT @pid AS projectId, @uid AS userId) s ON d.projectId = s.projectId AND d.userId = s.userId
        WHEN MATCHED THEN UPDATE SET lastReadId = @mid, readAt = SYSDATETIME()
        WHEN NOT MATCHED THEN INSERT (projectId, userId, lastReadId) VALUES (@pid, @uid, @mid);
        COMMIT;
        DECLARE @ids TABLE (messageId BIGINT PRIMARY KEY);
        INSERT INTO @ids VALUES (@mid);
        ${MSG_SELECT}`);
    const [msg] = messagesOut(r);
    ok(req, res, msg);
    if (mentioned.length) {
      C.later(() => C.notify({
        userIds: mentioned, actorId: uid, kind: 'mention_chat', projectId: pid,
        title: `${msg.fullName} nhắc bạn trong trò chuyện dự án "${project.name}"`, body: short(def.body || `${files.length} tệp đính kèm`),
      }));
    }
  } catch (err) { handleError(res, err, 'POST /projects/:id/messages'); }
});

router.delete('/messages/:id', moduleUser, async (req, res) => {
  try {
    const mid = parseId(req.params.id);
    if (!mid) return res.status(400).json({ success: false, message: 'Mã tin nhắn không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const m = (await pool.request().input('mid', sql.BigInt, mid).query('SELECT messageId, projectId, userId FROM dbo.pj_Messages WHERE messageId = @mid AND isDeleted = 0')).recordset[0];
    if (!m) throw httpError(404, 'Không tìm thấy tin nhắn');
    await loadProjectAccess(pool, m.projectId, uid, isAdmin(req));
    if (m.userId !== uid && !isAdmin(req)) throw httpError(403, 'Chỉ người gửi được thu hồi tin nhắn');
    await pool.request().input('mid', sql.BigInt, mid).query('UPDATE dbo.pj_Messages SET isDeleted = 1 WHERE messageId = @mid');
    ok(req, res, { messageId: mid, deleted: true });
  } catch (err) { handleError(res, err, 'DELETE /messages/:id'); }
});

router.post('/projects/:id/messages/read', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    const last = Number(req.body?.lastId);
    if (!pid || !Number.isSafeInteger(last) || last < 0) return res.status(400).json({ success: false, message: 'Dữ liệu không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    await loadProjectAccess(pool, pid, uid, isAdmin(req));
    await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, uid).input('last', sql.BigInt, last).query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      MERGE dbo.pj_ChatReads WITH (HOLDLOCK) AS d
      USING (SELECT @pid AS projectId, @uid AS userId) s ON d.projectId = s.projectId AND d.userId = s.userId
      WHEN MATCHED AND d.lastReadId < @last THEN UPDATE SET lastReadId = @last, readAt = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (projectId, userId, lastReadId) VALUES (@pid, @uid, @last);
      UPDATE dbo.pj_Notifications SET isRead = 1 WHERE userId = @uid AND projectId = @pid AND kind = N'mention_chat' AND isRead = 0;
      COMMIT;`);
    ok(req, res, { lastReadId: last });
  } catch (err) { handleError(res, err, 'POST /projects/:id/messages/read'); }
});

/* ================================ TỆP CỦA DỰ ÁN ================================ */
// source: info (tệp đặc tả lúc tạo/sửa dự án) · post (bài thông tin) · chat (trò chuyện) · task (công việc: lúc giao / lần nộp / bình luận)

router.get('/projects/:id/files', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const r = await pool.request().input('pid', sql.Int, pid).input('uid', sql.Int, uid).input('all', sql.Bit, P.canAssign(role)).query(`
      SELECT TOP 2000 ${FILE_COLS}, u.fullName AS uploaderName,
             f.taskId, t.title AS taskTitle, t.assigneeId, f.eventId, e.kind AS eventKind, f.postId, po.title AS postTitle, f.messageId,
             CASE WHEN f.messageId IS NOT NULL THEN 'chat' WHEN f.postId IS NOT NULL THEN 'post' WHEN f.taskId IS NOT NULL THEN 'task' ELSE 'info' END AS source
      FROM dbo.pj_Files f
      LEFT JOIN dbo.pj_Tasks t ON t.taskId = f.taskId
      LEFT JOIN dbo.pj_TaskEvents e ON e.eventId = f.eventId
      LEFT JOIN dbo.pj_Posts po ON po.postId = f.postId
      LEFT JOIN dbo.pj_Messages ms ON ms.messageId = f.messageId
      LEFT JOIN dbo.Users u ON u.userID = f.uploadedBy
      WHERE (f.projectId = @pid OR t.projectId = @pid)
        AND (f.taskId IS NULL OR (t.isDeleted = 0 AND (@all = 1 OR t.assigneeId = @uid)))
        AND (f.postId IS NULL OR po.isDeleted = 0)
        AND (f.messageId IS NULL OR ms.isDeleted = 0)
      ORDER BY f.fileId DESC`);
    ok(req, res, {
      rows: r.recordsets[0].map((f) => ({
        ...fileRow(f), source: f.source, uploaderName: f.uploaderName,
        taskId: f.taskId, taskTitle: f.taskTitle, eventKind: f.eventKind || (f.taskId ? 'assign' : null),
        postId: num(f.postId), postTitle: f.postTitle, messageId: num(f.messageId),
      })),
    });
  } catch (err) { handleError(res, err, 'GET /projects/:id/files'); }
});

module.exports = router;
