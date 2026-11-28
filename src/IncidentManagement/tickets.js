// IncidentManagement/tickets.js — sự cố: danh sách + số liệu, chi tiết + lịch sử, báo / ghi hộ, sửa, thao tác
// (nhận · giao · tạm dừng · tiếp tục · xử lý xong · xác nhận / đóng · mở lại · huỷ · bình luận).
// Mount trong IncidentManagement/index.js (prefix /api/sc). Luật ở rules.js.
const express = require('express');
const { sql, poolPromise } = require('../db');
const F = require('../RequestManagement/files');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, dt, num, parseId, httpError, handleError, ok, loadActor } = C;

const COLS = `t.ticketId, t.title, t.categoryId, c.name AS categoryName, c.icon AS categoryIcon, c.color AS categoryColor,
  t.assetId, a.code AS assetCode, a.name AS assetName, t.location, t.impact, t.priority, t.source,
  t.reporterId, COALESCE(ur.fullName, t.reporterName) AS reporterName, t.reporterContact, t.createdBy,
  t.teamId, tm.name AS teamName, tm.color AS teamColor, t.assigneeId, ua.fullName AS assigneeName, t.status,
  ${dt('t.reportedAt', 'reportedAt')}, ${dt('t.dueAt', 'dueAt')}, ${dt('t.acceptedAt', 'acceptedAt')},
  ${dt('t.resolvedAt', 'resolvedAt')}, ${dt('t.closedAt', 'closedAt')}, ${dt('t.lastActivityAt', 'lastActivityAt')},
  t.fileCount, t.eventCount`;
const JOINS = `LEFT JOIN dbo.sc_Categories c ON c.categoryId = t.categoryId
  LEFT JOIN dbo.sc_Assets a ON a.assetId = t.assetId
  LEFT JOIN dbo.sc_Teams tm ON tm.teamId = t.teamId
  LEFT JOIN dbo.Users ur ON ur.userID = t.reporterId
  LEFT JOIN dbo.Users ua ON ua.userID = t.assigneeId`;
const OPEN_SQL = `N'new', N'doing', N'paused'`;
const STATUS_SQL = {
  open: `t.status IN (${OPEN_SQL})`,
  new: `t.status = N'new'`,
  doing: `t.status IN (N'doing', N'paused')`,
  resolved: `t.status = N'resolved'`,
  closed: `t.status = N'closed'`,
  cancelled: `t.status = N'cancelled'`,
  overdue: `t.status IN (${OPEN_SQL}) AND t.dueAt < SYSDATETIME()`,
  all: '1 = 1',
};
const VIEWS = ['all', 'team', 'mine', 'reported'];
const MY_TEAMS = `(SELECT CAST([value] AS INT) FROM OPENJSON(@teams))`;
// sắp xếp: chưa xong trước (khẩn cấp → thấp), rồi chờ xác nhận, rồi đã xong; cùng nhóm thì mới báo trước
const ORDER = `ORDER BY CASE WHEN t.status IN (${OPEN_SQL}) THEN 0 WHEN t.status = N'resolved' THEN 1 ELSE 2 END,
  CASE WHEN t.status IN (${OPEN_SQL}) THEN CASE t.priority WHEN N'urgent' THEN 0 WHEN N'high' THEN 1 WHEN N'normal' THEN 2 ELSE 3 END ELSE 0 END,
  t.reportedAt DESC, t.ticketId DESC`;

/** Phạm vi danh sách theo người xem. Người không xử lý: chỉ sự cố mình báo / nhập / được giao. */
function scopeSql(view, a) {
  if (!a.isHandler) return '(t.reporterId = @uid OR t.createdBy = @uid OR t.assigneeId = @uid)';
  switch (view) {
    case 'team': return `(t.teamId IN ${MY_TEAMS} OR t.assigneeId = @uid)`;
    case 'mine': return 't.assigneeId = @uid';
    case 'reported': return '(t.reporterId = @uid OR t.createdBy = @uid)';
    default: return '1 = 1';
  }
}
const likeEsc = (s) => s.replace(/[[%_]/g, (c) => `[${c}]`);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const rowOut = (t, at) => ({ ...t, code: C.code(t.ticketId), overdue: P.isOverdue(t, at), onTime: P.onTime(t) });

/* ================================ DANH SÁCH ================================ */

// ?view=all|team|mine|reported &status=open|new|doing|resolved|closed|cancelled|overdue|all
// &categoryId &teamId &assetId &priority &from &to (ngày báo) &q &page &size
router.get('/tickets', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const q = req.query;
    const view = a.isHandler ? (VIEWS.includes(q.view) ? q.view : a.teamIds.length ? 'team' : 'all') : 'reported';
    const status = STATUS_SQL[q.status] ? q.status : 'open';
    const size = Math.min(2000, Math.max(1, parseInt(q.size, 10) || 30)); // xuất Excel: tối đa 2000
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const search = String(q.q || '').trim().slice(0, 100);
    const idMatch = /^(?:sc-?)?0*(\d{1,9})$/i.exec(search);

    const filters = ['t.isDeleted = 0', scopeSql(view, a)];
    if (parseId(q.categoryId)) filters.push('t.categoryId = @cat');
    if (parseId(q.teamId)) filters.push('t.teamId = @team');
    if (q.teamId === 'none') filters.push('t.teamId IS NULL');
    if (parseId(q.assetId)) filters.push('t.assetId = @asset');
    if (P.PRIORITIES.includes(q.priority)) filters.push('t.priority = @priority');
    if (DATE_RE.test(q.from || '')) filters.push('t.reportedAt >= CONVERT(datetime2, @from, 23)');
    if (DATE_RE.test(q.to || '')) filters.push('t.reportedAt < DATEADD(day, 1, CONVERT(datetime2, @to, 23))');
    const base = filters.join(' AND ');
    const searchSql = search
      ? `AND (${idMatch ? 't.ticketId = @qid OR ' : ''}t.title COLLATE Latin1_General_CI_AI LIKE @q OR t.description COLLATE Latin1_General_CI_AI LIKE @q
          OR t.location COLLATE Latin1_General_CI_AI LIKE @q OR t.reporterName COLLATE Latin1_General_CI_AI LIKE @q
          OR ur.fullName COLLATE Latin1_General_CI_AI LIKE @q OR ua.fullName COLLATE Latin1_General_CI_AI LIKE @q
          OR a.code LIKE @q OR a.name COLLATE Latin1_General_CI_AI LIKE @q)`
      : '';

    const r = await pool.request()
      .input('uid', sql.Int, a.userId).input('teams', sql.NVarChar(1000), JSON.stringify(a.teamIds))
      .input('cat', sql.Int, parseId(q.categoryId)).input('team', sql.Int, parseId(q.teamId)).input('asset', sql.Int, parseId(q.assetId))
      .input('priority', sql.NVarChar(10), q.priority || null)
      .input('from', sql.VarChar(10), DATE_RE.test(q.from || '') ? q.from : null).input('to', sql.VarChar(10), DATE_RE.test(q.to || '') ? q.to : null)
      .input('q', sql.NVarChar(120), `%${likeEsc(search)}%`).input('qid', sql.Int, idMatch ? Number(idMatch[1]) : null)
      .input('skip', sql.Int, (page - 1) * size).input('take', sql.Int, size)
      .query(`
        SELECT ${COLS}, LEFT(t.description, 300) AS descPreview, LEFT(t.resolution, 300) AS resolutionPreview, COUNT(*) OVER () AS totalRows
        FROM dbo.sc_Tickets t ${JOINS}
        WHERE ${base} AND ${STATUS_SQL[status]} ${searchSql}
        ${ORDER}
        OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY;
        -- số liệu đầu trang: cùng phạm vi + bộ lọc (trừ trạng thái, ô tìm)
        SELECT COUNT(*) AS total,
               COUNT(CASE WHEN t.status IN (${OPEN_SQL}) THEN 1 END) AS openCount,
               COUNT(CASE WHEN t.status = N'new' THEN 1 END) AS newCount,
               COUNT(CASE WHEN t.status IN (N'doing', N'paused') THEN 1 END) AS doingCount,
               COUNT(CASE WHEN t.status IN (${OPEN_SQL}) AND t.dueAt < SYSDATETIME() THEN 1 END) AS overdue,
               COUNT(CASE WHEN t.status = N'resolved' THEN 1 END) AS resolvedCount,
               COUNT(CASE WHEN t.status = N'closed' THEN 1 END) AS closedCount,
               COUNT(CASE WHEN t.status = N'cancelled' THEN 1 END) AS cancelledCount,
               COUNT(CASE WHEN t.status = N'closed' AND t.closedAt >= CAST(CAST(SYSDATETIME() AS date) AS datetime2) THEN 1 END) AS closedToday
        FROM dbo.sc_Tickets t WHERE ${base};`);
    const at = P.now();
    const rows = r.recordsets[0];
    const s = r.recordsets[1][0] || {};
    ok(req, res, {
      view, status, page, size,
      total: rows[0]?.totalRows || 0,
      rows: rows.map(({ totalRows, ...t }) => rowOut(t, at)),
      summary: {
        total: s.total || 0, open: s.openCount || 0, new: s.newCount || 0, doing: s.doingCount || 0, overdue: s.overdue || 0,
        resolved: s.resolvedCount || 0, closed: s.closedCount || 0, cancelled: s.cancelledCount || 0, closedToday: s.closedToday || 0,
      },
    });
  } catch (err) { handleError(res, err, 'GET /tickets'); }
});

/* ================================ CHI TIẾT ================================ */

const FILE_COLS = `f.fileId, f.storageKey, f.fileName, f.mimeType, f.sizeBytes, f.hasThumb, f.width, f.height, f.eventId, f.uploadedBy,
  ${dt('f.createdAt', 'createdAt')}`;

async function loadTicket(pool, id) {
  const r = await pool.request().input('id', sql.Int, id).query(`
    SELECT ${COLS}, t.description, t.resolution, ${dt('t.createdAt', 'createdAt')}, ${dt('t.updatedAt', 'updatedAt')},
           uc.fullName AS createdByName, ur.phone AS reporterPhone, a.location AS assetLocation
    FROM dbo.sc_Tickets t ${JOINS} LEFT JOIN dbo.Users uc ON uc.userID = t.createdBy
    WHERE t.ticketId = @id AND t.isDeleted = 0`);
  return r.recordset[0] || null;
}

router.get('/tickets/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã sự cố không hợp lệ' });
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const t = await loadTicket(pool, id);
    if (!t || !P.canView(t, a)) throw httpError(404, 'Không tìm thấy sự cố hoặc bạn không được xem');
    const r = await pool.request().input('id', sql.Int, id).query(`
      SELECT e.eventId, e.userId, u.fullName, u.avatar, e.kind, e.body, e.meta, ${dt('e.createdAt', 'createdAt')}
      FROM dbo.sc_TicketEvents e LEFT JOIN dbo.Users u ON u.userID = e.userId
      WHERE e.ticketId = @id ORDER BY e.eventId;
      SELECT ${FILE_COLS} FROM dbo.sc_Files f WHERE f.ticketId = @id ORDER BY f.fileId;`);
    const files = r.recordsets[1].map((f) => ({ ...F.fileOut({ ...f, fileId: num(f.fileId) }), eventId: num(f.eventId) }));
    const byEvent = new Map();
    for (const f of files) {
      if (!f.eventId) continue;
      if (!byEvent.has(f.eventId)) byEvent.set(f.eventId, []);
      byEvent.get(f.eventId).push(f);
    }
    ok(req, res, {
      ...rowOut(t, P.now()),
      files: files.filter((f) => !f.eventId), // ảnh lúc báo
      events: r.recordsets[0].map((e) => ({ ...e, eventId: num(e.eventId), files: byEvent.get(num(e.eventId)) || [] })),
      actions: P.allowedActions(t, a),
      canHandle: P.canHandle(t, a),
      isReporter: P.isReporter(t, a),
      now: P.now(),
    });
  } catch (err) { handleError(res, err, 'GET /tickets/:id'); }
});

/* ================================ BÁO / GHI HỘ ================================ */

const FILES_JSON = `OPENJSON(@files) WITH ([key] NVARCHAR(200) '$.key', name NVARCHAR(255) '$.name', mime NVARCHAR(150) '$.mime',
  size BIGINT '$.size', hasThumb BIT '$.hasThumb', width INT '$.width', height INT '$.height') j`;
const insertFiles = (eventVar) => `
  INSERT INTO dbo.sc_Files (storageKey, fileName, mimeType, sizeBytes, hasThumb, width, height, ticketId, eventId, uploadedBy)
  SELECT j.[key], j.name, j.mime, j.size, ISNULL(j.hasThumb, 0), j.width, j.height, @tid, ${eventVar}, @uid FROM ${FILES_JSON};`;
const SOURCE_TEXT = { zalo: 'Zalo', phone: 'điện thoại', direct: 'báo trực tiếp', email: 'email', other: 'kênh khác' };

router.post('/tickets', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const def = P.normalizeTicket(req.body, a, { fullName: req.user.fullName });
    const files = F.readAttachments(req.body?.attachments, a.userId, { max: 10 });
    const onBehalf = def.reporterId !== a.userId;
    const meta = def.source !== 'web' ? `Ghi hộ · qua ${SOURCE_TEXT[def.source]}` : onBehalf ? 'Ghi hộ' : null;
    const r = await pool.request()
      .input('uid', sql.Int, a.userId)
      .input('title', sql.NVarChar(300), def.title).input('description', sql.NVarChar(sql.MAX), def.description)
      .input('cat', sql.Int, def.categoryId).input('asset', sql.Int, def.assetId).input('location', sql.NVarChar(200), def.location)
      .input('impact', sql.NVarChar(10), def.impact).input('priority', sql.NVarChar(10), def.priority).input('source', sql.NVarChar(10), def.source)
      .input('rid', sql.Int, def.reporterId).input('rname', sql.NVarChar(150), def.reporterName).input('rcontact', sql.NVarChar(150), def.reporterContact)
      .input('teamIn', sql.Int, def.teamId).input('assignee', sql.Int, def.assigneeId).input('status', sql.NVarChar(10), def.status)
      .input('reported', sql.VarChar(19), def.reportedAt).input('due', sql.VarChar(19), P.dueAt(def.reportedAt, def.priority))
      .input('resolution', sql.NVarChar(4000), def.resolution).input('meta', sql.NVarChar(400), meta)
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('fileCount', sql.Int, files.length)
      .query(`
        SET XACT_ABORT ON;
        IF NOT EXISTS (SELECT 1 FROM dbo.sc_Categories WHERE categoryId = @cat AND isActive = 1)
          THROW 50210, N'Loại sự cố không còn dùng — tải lại trang', 1;
        IF @asset IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.sc_Assets WHERE assetId = @asset)
          THROW 50211, N'Không tìm thấy thiết bị', 1;
        IF @rid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Users WHERE userID = @rid AND isDeleted = 0)
          THROW 50212, N'Không tìm thấy người báo', 1;
        IF @assignee IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Users WHERE userID = @assignee AND isDeleted = 0 AND ISNULL(isActive, 0) = 1)
          THROW 50213, N'Người xử lý không còn làm việc', 1;
        -- nhóm xử lý: người xử lý chọn > nhóm của thiết bị > nhóm mặc định của loại sự cố
        DECLARE @team INT = (SELECT teamId FROM dbo.sc_Teams WHERE teamId = @teamIn AND isActive = 1);
        IF @team IS NULL SELECT @team = s.teamId FROM dbo.sc_Assets x JOIN dbo.sc_Teams s ON s.teamId = x.teamId AND s.isActive = 1 WHERE x.assetId = @asset;
        IF @team IS NULL SELECT @team = s.teamId FROM dbo.sc_Categories x JOIN dbo.sc_Teams s ON s.teamId = x.defaultTeamId AND s.isActive = 1 WHERE x.categoryId = @cat;
        BEGIN TRAN;
        DECLARE @tid INT;
        INSERT INTO dbo.sc_Tickets (title, description, categoryId, assetId, location, impact, priority, source,
          reporterId, reporterName, reporterContact, createdBy, teamId, assigneeId, status, reportedAt, dueAt,
          acceptedAt, resolvedAt, closedAt, resolution, fileCount, eventCount)
        VALUES (@title, @description, @cat, @asset, @location, @impact, @priority, @source,
          @rid, ISNULL(@rname, (SELECT fullName FROM dbo.Users WHERE userID = @rid)), @rcontact, @uid, @team, @assignee, @status,
          CONVERT(datetime2, @reported, 126), CONVERT(datetime2, @due, 126),
          CASE WHEN @assignee IS NOT NULL THEN SYSDATETIME() END,
          CASE WHEN @status = N'closed' THEN SYSDATETIME() END, CASE WHEN @status = N'closed' THEN SYSDATETIME() END,
          @resolution, @fileCount, CASE WHEN @status = N'closed' THEN 2 ELSE 1 END);
        SET @tid = SCOPE_IDENTITY();
        INSERT INTO dbo.sc_TicketEvents (ticketId, userId, kind, meta) VALUES (@tid, @uid, N'create', @meta);
        IF @status = N'closed' INSERT INTO dbo.sc_TicketEvents (ticketId, userId, kind, body) VALUES (@tid, @uid, N'resolve', @resolution);
        ${insertFiles('NULL')}
        COMMIT;
        SELECT @tid AS ticketId, @team AS teamId, (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName;`);
    const { ticketId, teamId, actorName } = r.recordset[0];
    ok(req, res, { ticketId, code: C.code(ticketId) });
    C.later(async () => {
      const ref = `${C.code(ticketId)} · ${def.title}`;
      const t = { reporterId: def.reporterId, assigneeId: def.assigneeId };
      if (def.status !== 'closed') {
        const leads = await C.teamLeads(pool, teamId);
        await C.notify({
          userIds: P.notifyTargets(t, 'create', { actorId: a.userId, teamLeads: leads }), actorId: a.userId, kind: def.assigneeId ? 'assign' : 'create', ticketId,
          title: def.assigneeId ? `${actorName || 'Ai đó'} giao sự cố cho bạn` : `Sự cố mới: ${def.reporterName || actorName || ''}`.trim(), body: ref,
        });
      }
      // ghi hộ người có tài khoản → báo cho họ biết đã ghi nhận (và họ xác nhận khi xong)
      if (onBehalf && def.reporterId) {
        await C.notify({
          userIds: [def.reporterId], actorId: a.userId, kind: 'create', ticketId,
          title: def.status === 'closed' ? `${actorName || 'Bộ phận xử lý'} đã ghi nhận và xử lý xong sự cố bạn báo` : `${actorName || 'Bộ phận xử lý'} đã ghi nhận sự cố bạn báo`,
          body: ref,
        });
      }
    });
  } catch (err) { handleError(res, err, 'POST /tickets'); }
});

/* ================================ SỬA (người xử lý) ================================ */

const EDIT_COLS = {
  title: ['title', sql.NVarChar(300)],
  description: ['description', sql.NVarChar(sql.MAX)],
  categoryId: ['categoryId', sql.Int],
  assetId: ['assetId', sql.Int],
  location: ['location', sql.NVarChar(200)],
  impact: ['impact', sql.NVarChar(10)],
  priority: ['priority', sql.NVarChar(10)],
  source: ['source', sql.NVarChar(10)],
  reporterId: ['reporterId', sql.Int],
  reporterName: ['reporterName', sql.NVarChar(150)],
  reporterContact: ['reporterContact', sql.NVarChar(150)],
  resolution: ['resolution', sql.NVarChar(4000)],
};
const EDIT_LABEL = {
  title: 'tóm tắt', description: 'mô tả', categoryId: 'loại', assetId: 'thiết bị', location: 'vị trí', impact: 'mức ảnh hưởng',
  priority: 'ưu tiên', source: 'nguồn báo', reporterId: 'người báo', reporterName: 'người báo', reporterContact: 'liên hệ',
  reportedAt: 'thời gian báo', resolution: 'kết quả xử lý',
};

router.put('/tickets/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã sự cố không hợp lệ' });
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const t = await loadTicket(pool, id);
    if (!t || !P.canView(t, a)) throw httpError(404, 'Không tìm thấy sự cố');
    if (!P.allowedActions(t, a).includes('edit')) throw httpError(403, 'Chỉ người xử lý của nhóm được sửa sự cố');
    const files = F.readAttachments(req.body?.attachments, a.userId, { max: 10 });
    const def = P.normalizeEdit(req.body, { allowEmpty: files.length > 0 || Array.isArray(req.body?.keepFileIds) });
    const keep = P.ids(req.body?.keepFileIds, 200);
    const request = pool.request().input('tid', sql.Int, id).input('uid', sql.Int, a.userId);
    const sets = [];
    for (const [k, [col, type]] of Object.entries(EDIT_COLS)) {
      if (def[k] === undefined) continue;
      request.input(`v_${k}`, type, def[k]);
      sets.push(`${col} = @v_${k}`);
    }
    // ưu tiên / lúc báo đổi → tính lại hạn xử lý
    const reportedAt = def.reportedAt || t.reportedAt;
    const priority = def.priority || t.priority;
    if (def.reportedAt) { request.input('v_reported', sql.VarChar(19), def.reportedAt); sets.push('reportedAt = CONVERT(datetime2, @v_reported, 126)'); }
    if (def.reportedAt || def.priority) { request.input('v_due', sql.VarChar(19), P.dueAt(reportedAt, priority)); sets.push('dueAt = CONVERT(datetime2, @v_due, 126)'); }
    const changed = [...new Set(Object.keys(def).map((k) => EDIT_LABEL[k]).filter(Boolean))];
    // keepFileIds gửi lên = danh sách ảnh lúc báo còn giữ (ảnh khác bị bỏ); không gửi = giữ nguyên ảnh cũ
    const prune = Array.isArray(req.body?.keepFileIds);
    const fileChange = prune || files.length > 0;
    await request
      .input('meta', sql.NVarChar(400), `Sửa ${[...changed, ...(fileChange ? ['ảnh'] : [])].join(', ')}`.slice(0, 400))
      .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('keep', sql.NVarChar(sql.MAX), JSON.stringify(keep))
      .input('prune', sql.Bit, prune)
      .query(`
        SET XACT_ABORT ON;
        BEGIN TRAN;
        UPDATE dbo.sc_Tickets SET ${sets.length ? `${sets.join(', ')}, ` : ''}updatedAt = SYSDATETIME(), lastActivityAt = SYSDATETIME(), eventCount = eventCount + 1
        WHERE ticketId = @tid AND isDeleted = 0;
        IF @prune = 1
          DELETE FROM dbo.sc_Files WHERE ticketId = @tid AND eventId IS NULL AND fileId NOT IN (SELECT CAST([value] AS BIGINT) FROM OPENJSON(@keep));
        ${insertFiles('NULL')}
        UPDATE dbo.sc_Tickets SET fileCount = (SELECT COUNT(*) FROM dbo.sc_Files WHERE ticketId = @tid) WHERE ticketId = @tid;
        INSERT INTO dbo.sc_TicketEvents (ticketId, userId, kind, meta) VALUES (@tid, @uid, N'edit', @meta);
        COMMIT;`);
    ok(req, res, { ticketId: id });
  } catch (err) { handleError(res, err, 'PUT /tickets/:id'); }
});

/* ================================ THAO TÁC ================================ */
// Express 5: không regex trong path → đăng ký từng thao tác. Mỗi thao tác = 1 transaction; chỉ đổi khi trạng thái
// vẫn đúng như lúc kiểm (2 người bấm "Nhận xử lý" cùng lúc → người sau được báo "vừa thay đổi").

const STAMP_COLS = ['acceptedAt', 'resolvedAt', 'closedAt']; // chỉ các cột này mới được ghép vào SQL

async function act(req, res, action) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Mã sự cố không hợp lệ' });
  const pool = await poolPromise;
  const a = await loadActor(pool, req);
  const t = await loadTicket(pool, id);
  if (!t || !P.canView(t, a)) throw httpError(404, 'Không tìm thấy sự cố');
  if (!P.allowedActions(t, a).includes(action)) throw httpError(409, 'Không thực hiện được thao tác này ở trạng thái hiện tại — tải lại trang');
  const files = F.readAttachments(req.body?.attachments, a.userId, { max: 10 });
  const r0 = P.applyAction(t, action, { ...req.body, fileCount: files.length }, a);
  const sets = [];
  for (const c of r0.stamps) if (STAMP_COLS.includes(c)) sets.push(c === 'acceptedAt' ? 'acceptedAt = ISNULL(acceptedAt, SYSDATETIME())' : `${c} = SYSDATETIME()`);
  for (const c of r0.clear) if (STAMP_COLS.includes(c)) sets.push(`${c} = NULL`);
  if (r0.resolution) sets.push('resolution = @resolution');
  const r = await pool.request()
    .input('tid', sql.Int, id).input('uid', sql.Int, a.userId)
    .input('expected', sql.NVarChar(10), t.status).input('status', sql.NVarChar(10), r0.status)
    .input('assignee', sql.Int, r0.assigneeId).input('team', sql.Int, r0.teamId)
    .input('kind', sql.NVarChar(20), r0.kind).input('body', sql.NVarChar(4000), r0.body)
    .input('resolution', sql.NVarChar(4000), r0.resolution || null)
    .input('isAssign', sql.Bit, action === 'assign')
    .input('files', sql.NVarChar(sql.MAX), JSON.stringify(files)).input('fileCount', sql.Int, files.length)
    .query(`
      SET XACT_ABORT ON;
      IF @assignee IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Users WHERE userID = @assignee AND isDeleted = 0 AND ISNULL(isActive, 0) = 1)
        THROW 50213, N'Người xử lý không còn làm việc', 1;
      IF @team IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.sc_Teams WHERE teamId = @team)
        THROW 50214, N'Không tìm thấy nhóm xử lý', 1;
      DECLARE @meta NVARCHAR(400) = CASE WHEN @isAssign = 1 THEN CONCAT(N'→ ',
        ISNULL((SELECT fullName FROM dbo.Users WHERE userID = @assignee), N'chưa chọn người'),
        ISNULL(N' · nhóm ' + (SELECT name FROM dbo.sc_Teams WHERE teamId = @team), N'')) END;
      BEGIN TRAN;
      UPDATE dbo.sc_Tickets
      SET status = @status, assigneeId = @assignee, teamId = @team${sets.map((s) => `, ${s}`).join('')},
          lastActivityAt = SYSDATETIME(), eventCount = eventCount + 1, fileCount = fileCount + @fileCount
      WHERE ticketId = @tid AND isDeleted = 0 AND status = @expected;
      IF @@ROWCOUNT = 0 THROW 50215, N'Sự cố vừa được người khác cập nhật — tải lại trang rồi thử lại', 1;
      DECLARE @eid BIGINT;
      INSERT INTO dbo.sc_TicketEvents (ticketId, userId, kind, body, meta) VALUES (@tid, @uid, @kind, @body, @meta);
      SET @eid = SCOPE_IDENTITY();
      ${insertFiles('@eid')}
      COMMIT;
      SELECT (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName;`);
  ok(req, res, { ticketId: id, status: r0.status });
  const actor = r.recordset[0]?.actorName || 'Ai đó';
  const after = { ...t, status: r0.status, assigneeId: r0.assigneeId, teamId: r0.teamId };
  C.later(async () => {
    const needLeads = ['assign', 'reopen'].includes(r0.kind) && !r0.assigneeId;
    const leads = needLeads ? await C.teamLeads(pool, r0.teamId) : [];
    const targets = P.notifyTargets(after, r0.kind, { actorId: a.userId, prevAssigneeId: action === 'assign' ? t.assigneeId : null, teamLeads: leads });
    const snippet = `${C.code(id)} · ${t.title}${r0.body ? ` — "${r0.body.replace(/\s+/g, ' ').slice(0, 100)}"` : ''}`;
    // được giao → câu riêng cho người nhận
    if (action === 'assign' && r0.assigneeId && r0.assigneeId !== a.userId) {
      await C.notify({ userIds: [r0.assigneeId], actorId: a.userId, kind: 'assign', ticketId: id, title: `${actor} giao sự cố cho bạn`, body: snippet });
    }
    const rest = targets.filter((x) => !(action === 'assign' && x === r0.assigneeId));
    const title = r0.kind === 'resolve' && r0.status === 'resolved'
      ? `${actor} đã xử lý xong sự cố bạn báo — vui lòng kiểm tra và xác nhận`
      : `${actor} ${P.ACTION_TEXT[r0.kind]}`;
    await C.notify({ userIds: rest, actorId: a.userId, kind: r0.kind, ticketId: id, title, body: snippet });
  });
}

for (const action of P.ACTIONS) {
  router.post(`/tickets/:id/${action}`, moduleUser, async (req, res) => {
    try { await act(req, res, action); } catch (err) { handleError(res, err, `POST /tickets/:id/${action}`); }
  });
}

module.exports = router;
