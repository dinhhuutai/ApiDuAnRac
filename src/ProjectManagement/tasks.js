// ProjectManagement/tasks.js — công việc: danh sách, giao việc, chi tiết + dòng thời gian, sửa, thao tác
// (hỏi lại · trả lời · xác nhận + hạn · bình luận · nộp kết quả · duyệt · yêu cầu làm lại · huỷ · mở lại).
// Mount trong ProjectManagement/index.js (prefix /api/pj). Luật trạng thái ở rules.js.
const express = require('express');
const { sql, poolPromise } = require('../db');
const F = require('../RequestManagement/files');
const C = require('./common');
const P = require('./rules');
const A = require('./aiExtract');

const router = express.Router();
const { moduleUser, isAdmin, dt, d10, num, parseId, httpError, handleError, ok, loadProjectAccess, loadTaskAccess } = C;

const TASK_COLS = `t.taskId, t.projectId, t.title, t.status, t.priority, t.assigneeId, t.assignerId, t.expectedOutput,
  LEFT(t.description, 300) AS notePreview,
  ${d10('t.expectedDate', 'expectedDate')}, ${d10('t.dueDate', 'dueDate')},
  ${dt('t.createdAt', 'createdAt')}, ${dt('t.lastActivityAt', 'lastActivityAt')}, ${dt('t.acceptedAt', 'acceptedAt')},
  ${dt('t.submittedAt', 'submittedAt')}, ${dt('t.doneAt', 'doneAt')},
  t.eventCount, t.fileCount, ua.fullName AS assigneeName, ug.fullName AS assignerName`;
// cột "Kết quả" của danh sách: lần nộp cuối / lý do huỷ
const RESULT_COLS = `res.resultKind, res.resultBody, res.resultHasLinks`;
const RESULT_APPLY = `OUTER APPLY (SELECT TOP 1 e.kind AS resultKind, LEFT(e.body, 300) AS resultBody,
    CAST(CASE WHEN e.links IS NULL THEN 0 ELSE 1 END AS bit) AS resultHasLinks
  FROM dbo.pj_TaskEvents e WHERE e.taskId = t.taskId AND e.kind IN (N'submit', N'cancel') ORDER BY e.eventId DESC) res`;
const OPEN_SQL = `N'new', N'clarify', N'doing', N'submitted', N'revise'`;

/** Việc chưa xong giữa 1 người giao và 1 người nhận trong dự án (giao tuần tự — rules.blockingTask) */
async function findBlocking(pool, { projectId, assignerId, assigneeId, exceptTaskId = null }) {
  const r = await pool.request().input('pid', sql.Int, projectId).input('giver', sql.Int, assignerId)
    .input('assignee', sql.Int, assigneeId).input('except', sql.Int, exceptTaskId)
    .query(`
      SELECT TOP 1 t.taskId, t.title, t.status, u.fullName AS assigneeName
      FROM dbo.pj_Tasks t JOIN dbo.Users u ON u.userID = t.assigneeId
      WHERE t.projectId = @pid AND t.assignerId = @giver AND t.assigneeId = @assignee AND t.isDeleted = 0
        AND t.status IN (${OPEN_SQL}) AND (@except IS NULL OR t.taskId <> @except)
      ORDER BY t.taskId`);
  return r.recordset[0] || null;
}
// kiểm lại trong transaction (2 người bấm cùng lúc) — khoá khoảng (dự án, người giao, người nhận) tới khi COMMIT
const BLOCK_GUARD = (exceptVar) => `
  IF EXISTS (SELECT 1 FROM dbo.pj_Tasks WITH (UPDLOCK, HOLDLOCK)
             WHERE projectId = @pid AND assignerId = @giver AND assigneeId = @assignee AND isDeleted = 0
               AND status IN (${OPEN_SQL}) AND taskId <> ${exceptVar})
    THROW 50142, N'Người nhận còn việc bạn giao chưa xong — hoàn thành hoặc huỷ việc đó trước khi giao việc tiếp theo', 1;`;

/** Ai được @nhắc trong bình luận của 1 việc: người nhận, người giao, mọi người giao việc của dự án */
async function mentionableOf(pool, task) {
  const r = await pool.request().input('pid', sql.Int, task.projectId).query(`
    SELECT m.userId AS id, u.fullName AS name, u.avatar FROM dbo.pj_Members m JOIN dbo.Users u ON u.userID = m.userId
    WHERE m.projectId = @pid AND (m.role = N'assigner' OR m.userId IN (${Number(task.assigneeId)}, ${Number(task.assignerId)}))`);
  const out = r.recordset;
  for (const [id, name] of [[task.assigneeId, task.assigneeName], [task.assignerId, task.assignerName]]) {
    if (id && !out.some((x) => x.id === id)) out.push({ id, name: name || `#${id}`, avatar: null });
  }
  return out;
}
const TASK_JOINS = `JOIN dbo.Users ua ON ua.userID = t.assigneeId JOIN dbo.Users ug ON ug.userID = t.assignerId`;
const STATUS_FILTER = {
  open: `t.status IN (N'new', N'clarify', N'doing', N'submitted', N'revise')`,
  done: `t.status = N'done'`,
  cancelled: `t.status = N'cancelled'`,
  closed: `t.status IN (N'done', N'cancelled')`,
  all: '1 = 1',
};
const ORDER = `ORDER BY CASE t.status WHEN N'clarify' THEN 0 WHEN N'submitted' THEN 1 WHEN N'revise' THEN 2 WHEN N'new' THEN 3
  WHEN N'doing' THEN 4 WHEN N'done' THEN 5 ELSE 6 END, CASE WHEN t.priority = N'high' THEN 0 ELSE 1 END,
  ISNULL(t.dueDate, '9999-12-31'), t.lastActivityAt DESC`;

const today = () => P.today();
const rowOut = (t, now) => ({ ...t, overdue: P.isOverdue(t, now) });

/* ================================ DANH SÁCH ================================ */

// Việc trong 1 dự án. Người giao: lọc theo thành viên (assigneeId). Người được giao: chỉ việc của mình.
router.get('/projects/:id/tasks', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    const assignee = P.canAssign(role) ? parseId(req.query.assigneeId) : uid;
    const status = STATUS_FILTER[req.query.status] ? req.query.status : 'all';
    const r = await pool.request().input('pid', sql.Int, pid).input('assignee', sql.Int, assignee).query(`
      SELECT ${TASK_COLS}, ${RESULT_COLS} FROM dbo.pj_Tasks t ${TASK_JOINS} ${RESULT_APPLY}
      WHERE t.projectId = @pid AND t.isDeleted = 0 AND (@assignee IS NULL OR t.assigneeId = @assignee) AND ${STATUS_FILTER[status]}
      ${ORDER}`);
    const now = today();
    ok(req, res, { role, rows: r.recordset.map((t) => rowOut(t, now)) });
  } catch (err) { handleError(res, err, 'GET /projects/:id/tasks'); }
});

// Việc trên mọi dự án: all = mọi việc tôi quản lý (admin / người giao việc của dự án) · mine = việc tôi được giao ·
// waiting = chờ tôi trả lời / duyệt · assigned = việc tôi đã giao. Kèm danh sách dự án (lọc + chọn dự án khi giao việc).
router.get('/tasks', moduleUser, async (req, res) => {
  try {
    const uid = req.user.userID;
    const scope = ['all', 'mine', 'waiting', 'assigned'].includes(req.query.scope) ? req.query.scope : 'mine';
    const status = STATUS_FILTER[req.query.status] ? req.query.status : scope === 'waiting' ? 'all' : 'open';
    const managed = `(@admin = 1 OR EXISTS (SELECT 1 FROM dbo.pj_Members m WHERE m.projectId = t.projectId AND m.userId = @uid AND m.role = N'assigner'))`;
    const where = {
      all: `(${managed} OR t.assigneeId = @uid)`,
      mine: 't.assigneeId = @uid',
      // việc tôi giao, hoặc việc trong dự án tôi là người giao việc, đang chờ người giao xử lý
      waiting: `t.status IN (N'clarify', N'submitted') AND (t.assignerId = @uid OR EXISTS (SELECT 1 FROM dbo.pj_Members m
                 WHERE m.projectId = t.projectId AND m.userId = @uid AND m.role = N'assigner'))`,
      assigned: 't.assignerId = @uid',
    }[scope];
    const admin = isAdmin(req);
    const pool = await poolPromise;
    const r = await pool.request().input('uid', sql.Int, uid).input('admin', sql.Bit, admin).input('pid', sql.Int, parseId(req.query.projectId)).query(`
      SELECT TOP 300 ${TASK_COLS}, ${RESULT_COLS}, p.name AS projectName, p.color AS projectColor
      FROM dbo.pj_Tasks t ${TASK_JOINS}
      JOIN dbo.pj_Projects p ON p.projectId = t.projectId AND p.isDeleted = 0
      ${RESULT_APPLY}
      WHERE t.isDeleted = 0 AND ${where} AND ${STATUS_FILTER[status]} AND (@pid IS NULL OR t.projectId = @pid)
      ${ORDER};
      SELECT pr.projectId, pr.name, pr.status, mm.role AS memberRole
      FROM dbo.pj_Projects pr LEFT JOIN dbo.pj_Members mm ON mm.projectId = pr.projectId AND mm.userId = @uid
      WHERE pr.isDeleted = 0 AND (@admin = 1 OR mm.userId IS NOT NULL)
      ORDER BY pr.name;`);
    const now = today();
    ok(req, res, {
      scope,
      rows: r.recordsets[0].map((t) => rowOut(t, now)),
      projects: r.recordsets[1].map((x) => ({
        projectId: x.projectId, name: x.name, status: x.status,
        canAssign: P.canAssign(P.projectRole({ isAdmin: admin, memberRole: x.memberRole })) && ['active', 'paused'].includes(x.status),
      })),
    });
  } catch (err) { handleError(res, err, 'GET /tasks'); }
});

/* ================================ AI TÁCH TRƯỜNG ================================ */

// Dán đoạn văn giao việc → điền sẵn form. Không tạo việc — người giao xem lại rồi mới bấm giao.
router.post('/projects/:id/ai/extract', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    if (!P.canAssign(role)) throw httpError(403, 'Chỉ người giao việc của dự án dùng được');
    const r = await pool.request().input('pid', sql.Int, pid).query(`
      SELECT m.userId AS id, u.fullName AS name FROM dbo.pj_Members m JOIN dbo.Users u ON u.userID = m.userId
      WHERE m.projectId = @pid AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1`);
    ok(req, res, await A.extractTask({ text: req.body?.text, members: r.recordset, userId: uid }));
  } catch (err) { handleError(res, err, 'POST /projects/:id/ai/extract'); }
});

/* ================================ GIAO VIỆC ================================ */

const FILES_JSON = `OPENJSON(@files) WITH ([key] NVARCHAR(200) '$.key', name NVARCHAR(255) '$.name', mime NVARCHAR(150) '$.mime',
  size BIGINT '$.size', hasThumb BIT '$.hasThumb', width INT '$.width', height INT '$.height') j`;
const insertFiles = (eventVar) => `
  INSERT INTO dbo.pj_Files (storageKey, fileName, mimeType, sizeBytes, hasThumb, width, height, taskId, eventId, uploadedBy)
  SELECT j.[key], j.name, j.mime, j.size, ISNULL(j.hasThumb, 0), j.width, j.height, @tid, ${eventVar}, @uid FROM ${FILES_JSON};`;

router.post('/projects/:id/tasks', moduleUser, async (req, res) => {
  try {
    const pid = parseId(req.params.id);
    if (!pid) return res.status(400).json({ success: false, message: 'Mã dự án không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { project, role } = await loadProjectAccess(pool, pid, uid, isAdmin(req));
    if (!P.canAssign(role)) throw httpError(403, 'Chỉ người giao việc của dự án được giao việc');
    const def = P.normalizeTask(req.body);
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    // giao tuần tự: còn việc mình giao người này chưa xong → chưa giao tiếp được
    const busy = await findBlocking(pool, { projectId: pid, assignerId: uid, assigneeId: def.assigneeId });
    if (busy) throw httpError(409, P.busyMessage(busy, busy.assigneeName));
    const r = await pool.request()
      .input('pid', sql.Int, pid).input('uid', sql.Int, uid).input('giver', sql.Int, uid).input('assignee', sql.Int, def.assigneeId)
      .input('title', sql.NVarChar(300), def.title).input('description', sql.NVarChar(sql.MAX), def.description)
      .input('output', sql.NVarChar(2000), def.expectedOutput)
      .input('expected', sql.VarChar(10), def.expectedDate).input('priority', sql.NVarChar(10), def.priority)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('fileCount', sql.Int, files.length)
      .query(`
        SET XACT_ABORT ON;
        IF NOT EXISTS (SELECT 1 FROM dbo.pj_Members WHERE projectId = @pid AND userId = @assignee)
          THROW 50141, N'Người nhận việc không thuộc dự án này', 1;
        BEGIN TRAN;
        ${BLOCK_GUARD('0')}
        DECLARE @tid INT;
        INSERT INTO dbo.pj_Tasks (projectId, title, description, expectedOutput, assignerId, assigneeId, priority, expectedDate, fileCount, eventCount)
        VALUES (@pid, @title, @description, @output, @uid, @assignee, @priority, CONVERT(date, @expected, 23), @fileCount, 1);
        SET @tid = SCOPE_IDENTITY();
        INSERT INTO dbo.pj_TaskEvents (taskId, userId, kind) VALUES (@tid, @uid, N'assign');
        ${insertFiles('NULL')}
        COMMIT;
        SELECT @tid AS taskId, (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName;`);
    const { taskId, actorName } = r.recordset[0];
    ok(req, res, { taskId });
    C.later(() => C.notify({
      userIds: [def.assigneeId], actorId: uid, kind: 'assign', projectId: pid, taskId,
      title: `${actorName || 'Người giao việc'} giao việc cho bạn`, body: `${project.name}: ${def.title}`,
    }));
  } catch (err) { handleError(res, err, 'POST /projects/:id/tasks'); }
});

/* ================================ CHI TIẾT ================================ */

const FILE_COLS = `f.fileId, f.storageKey, f.fileName, f.mimeType, f.sizeBytes, f.hasThumb, f.width, f.height, f.eventId, f.uploadedBy,
  ${dt('f.createdAt', 'createdAt')}`;

router.get('/tasks/:id', moduleUser, async (req, res) => {
  try {
    const tid = parseId(req.params.id);
    if (!tid) return res.status(400).json({ success: false, message: 'Mã công việc không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { role } = await loadTaskAccess(pool, tid, uid, isAdmin(req));
    const r = await pool.request().input('tid', sql.Int, tid).query(`
      SELECT ${TASK_COLS}, t.description, ${dt('t.updatedAt', 'updatedAt')},
             p.name AS projectName, p.color AS projectColor, p.status AS projectStatus
      FROM dbo.pj_Tasks t ${TASK_JOINS} JOIN dbo.pj_Projects p ON p.projectId = t.projectId
      WHERE t.taskId = @tid;
      SELECT e.eventId, e.userId, u.fullName, u.avatar, e.kind, e.body, e.links, ${d10('e.dueDate', 'dueDate')}, ${dt('e.createdAt', 'createdAt')}
      FROM dbo.pj_TaskEvents e LEFT JOIN dbo.Users u ON u.userID = e.userId
      WHERE e.taskId = @tid ORDER BY e.eventId;
      SELECT ${FILE_COLS} FROM dbo.pj_Files f WHERE f.taskId = @tid ORDER BY f.fileId;`);
    const t = r.recordsets[0][0];
    // người giao xem việc đã xong/huỷ: còn việc khác chưa xong với người nhận này không (nút "Giao việc tiếp theo")
    const assigner = P.canAssign(role);
    const nextBlock = assigner && !P.OPEN.includes(t.status)
      ? await findBlocking(pool, { projectId: t.projectId, assignerId: uid, assigneeId: t.assigneeId, exceptTaskId: t.taskId })
      : null;
    const mentionable = await mentionableOf(pool, t);
    const files = r.recordsets[2].map((f) => ({ ...F.fileOut({ ...f, fileId: num(f.fileId) }), eventId: num(f.eventId) }));
    const byEvent = new Map();
    for (const f of files) {
      if (!f.eventId) continue;
      if (!byEvent.has(f.eventId)) byEvent.set(f.eventId, []);
      byEvent.get(f.eventId).push(f);
    }
    ok(req, res, {
      ...rowOut(t, today()),
      role,
      files: files.filter((f) => !f.eventId), // tệp lúc giao việc
      events: r.recordsets[1].map((e) => {
        const id = num(e.eventId);
        let links = [];
        try { links = e.links ? JSON.parse(e.links) : []; } catch { links = []; }
        return { ...e, eventId: id, links, files: byEvent.get(id) || [] };
      }),
      actions: P.allowedActions(t, { userId: uid, role }),
      mentionable,
      next: assigner ? { canAssign: !P.OPEN.includes(t.status) && !nextBlock, blockedBy: nextBlock ? { taskId: nextBlock.taskId, title: nextBlock.title, status: nextBlock.status } : null } : null,
      today: today(),
    });
  } catch (err) { handleError(res, err, 'GET /tasks/:id'); }
});

/* ================================ SỬA (người giao) ================================ */

router.put('/tasks/:id', moduleUser, async (req, res) => {
  try {
    const tid = parseId(req.params.id);
    if (!tid) return res.status(400).json({ success: false, message: 'Mã công việc không hợp lệ' });
    const uid = req.user.userID;
    const pool = await poolPromise;
    const { task, role } = await loadTaskAccess(pool, tid, uid, isAdmin(req));
    if (!P.canAssign(role)) throw httpError(403, 'Chỉ người giao việc được sửa công việc');
    const def = P.normalizeTask(req.body, { partial: true });
    const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
    const keep = P.ids(req.body?.keepFileIds, 200);
    await pool.request()
      .input('tid', sql.Int, tid).input('uid', sql.Int, uid)
      .input('title', sql.NVarChar(300), def.title || task.title).input('description', sql.NVarChar(sql.MAX), def.description)
      .input('output', sql.NVarChar(2000), def.expectedOutput)
      .input('expected', sql.VarChar(10), def.expectedDate).input('priority', sql.NVarChar(10), def.priority)
      .input('note', sql.NVarChar(4000), String(req.body?.note || '').trim().slice(0, 4000) || null)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('keep', sql.NVarChar(sql.MAX), JSON.stringify(keep))
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRAN;
        UPDATE dbo.pj_Tasks SET title = @title, description = @description, expectedOutput = @output, expectedDate = CONVERT(date, @expected, 23), priority = @priority,
          updatedAt = SYSDATETIME(), lastActivityAt = SYSDATETIME(), eventCount = eventCount + 1
        WHERE taskId = @tid AND isDeleted = 0;
        DELETE FROM dbo.pj_Files WHERE taskId = @tid AND eventId IS NULL
          AND fileId NOT IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@keep));
        ${insertFiles('NULL')}
        UPDATE dbo.pj_Tasks SET fileCount = (SELECT COUNT(*) FROM dbo.pj_Files WHERE taskId = @tid) WHERE taskId = @tid;
        INSERT INTO dbo.pj_TaskEvents (taskId, userId, kind, body) VALUES (@tid, @uid, N'edit', @note);
        COMMIT;`);
    ok(req, res, { taskId: tid });
    C.later(() => C.notify({
      userIds: P.notifyTargets(task, 'edit', uid), actorId: uid, kind: 'edit', projectId: task.projectId, taskId: tid,
      title: `Công việc "${def.title || task.title}" vừa được sửa`, body: task.projectName,
    }));
  } catch (err) { handleError(res, err, 'PUT /tasks/:id'); }
});

/* ================================ THAO TÁC ================================ */
// Express 5: không regex trong path → đăng ký từng thao tác. Mỗi thao tác = 1 transaction; chỉ đổi khi trạng thái
// vẫn đúng như lúc kiểm (2 người bấm cùng lúc → người sau được báo "vừa thay đổi").

async function act(req, res, action) {
  const tid = parseId(req.params.id);
  if (!tid) return res.status(400).json({ success: false, message: 'Mã công việc không hợp lệ' });
  const uid = req.user.userID;
  const pool = await poolPromise;
  const { task, role } = await loadTaskAccess(pool, tid, uid, isAdmin(req));
  if (!P.allowedActions(task, { userId: uid, role }).includes(action)) {
    throw httpError(409, 'Không thực hiện được thao tác này ở trạng thái hiện tại — tải lại trang');
  }
  const files = F.readAttachments(req.body?.attachments, uid, { max: 20 });
  const r0 = P.applyAction(task, action, { ...req.body, fileCount: files.length });
  // mở lại việc đã xong/huỷ: không được thành 2 việc chưa xong giữa cùng người giao – người nhận (giao tuần tự)
  if (action === 'reopen') {
    const busy = await findBlocking(pool, { projectId: task.projectId, assignerId: task.assignerId, assigneeId: task.assigneeId, exceptTaskId: tid });
    if (busy) throw httpError(409, `Không mở lại được: ${busy.assigneeName} đang có việc "${busy.title}" chưa xong cùng người giao này`);
  }
  // @nhắc tên trong bình luận: chỉ người xem được việc này
  const mentioned = action === 'comment' && Array.isArray(req.body?.mentionIds) && req.body.mentionIds.length
    ? P.mentionTargets(req.body.mentionIds, (await mentionableOf(pool, task)).map((x) => x.id), uid) : [];
  // mốc thời gian theo thao tác (cột cố định trong rules.js — không lấy từ người dùng); mở lại → bỏ mốc hoàn thành
  const sets = [];
  if (r0.stamp) sets.push(`${r0.stamp} = SYSDATETIME()`);
  if (action === 'reopen') sets.push('doneAt = NULL');
  const stamp = sets.map((s) => `, ${s}`).join('');
  const r = await pool.request()
    .input('tid', sql.Int, tid).input('uid', sql.Int, uid)
    .input('pid', sql.Int, task.projectId).input('giver', sql.Int, task.assignerId).input('assignee', sql.Int, task.assigneeId)
    .input('expected', sql.NVarChar(20), task.status).input('status', sql.NVarChar(20), r0.status)
    .input('kind', sql.NVarChar(20), r0.kind).input('body', sql.NVarChar(4000), r0.body)
    .input('links', sql.NVarChar(sql.MAX), r0.links.length ? JSON.stringify(r0.links) : null)
    .input('due', sql.VarChar(10), r0.dueDate || null)
    .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('fileCount', sql.Int, files.length)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      ${action === 'reopen' ? BLOCK_GUARD('@tid') : ''}
      UPDATE dbo.pj_Tasks
      SET status = @status, dueDate = ISNULL(CONVERT(date, @due, 23), dueDate)${stamp},
          lastActivityAt = SYSDATETIME(), eventCount = eventCount + 1, fileCount = fileCount + @fileCount
      WHERE taskId = @tid AND isDeleted = 0 AND status = @expected;
      IF @@ROWCOUNT = 0 THROW 50140, N'Công việc vừa được người khác cập nhật — tải lại trang rồi thử lại', 1;
      DECLARE @eid BIGINT;
      INSERT INTO dbo.pj_TaskEvents (taskId, userId, kind, body, links, dueDate)
      VALUES (@tid, @uid, @kind, @body, @links, CONVERT(date, @due, 23));
      SET @eid = SCOPE_IDENTITY();
      ${insertFiles('@eid')}
      COMMIT;
      SELECT (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName;`);
  ok(req, res, { taskId: tid, status: r0.status });
  const actor = r.recordset[0]?.actorName || 'Ai đó';
  const due = r0.dueDate ? ` · hạn ${r0.dueDate.split('-').reverse().join('/')}` : '';
  const snippet = `${task.title}${r0.body ? ` — "${r0.body.replace(/\s+/g, ' ').slice(0, 100)}"` : ''}`;
  C.later(async () => {
    if (mentioned.length) {
      await C.notify({ userIds: mentioned, actorId: uid, kind: 'mention', projectId: task.projectId, taskId: tid, title: `${actor} nhắc bạn trong công việc`, body: snippet });
    }
    await C.notify({
      userIds: P.notifyTargets(task, action, uid).filter((id) => !mentioned.includes(id)), actorId: uid, kind: action, projectId: task.projectId, taskId: tid,
      title: `${actor} ${P.ACTION_TEXT[action]}${due}`, body: snippet,
    });
  });
}

for (const action of P.ACTIONS) {
  router.post(`/tasks/:id/${action}`, moduleUser, async (req, res) => {
    try { await act(req, res, action); } catch (err) { handleError(res, err, `POST /tasks/:id/${action}`); }
  });
}

module.exports = router;
