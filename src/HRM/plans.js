// HRM/plans.js — phiếu tăng ca: danh sách, chi tiết, lập, sửa / gửi lại, thao tác
// (duyệt · từ chối · trả lại · huỷ · báo thực hiện · xác nhận · báo lại · bình luận · xoá).
// Mount trong HRM/index.js (prefix /api/hr). Luật ở rules.js.
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const P = require('./rules');

const router = express.Router();
const { moduleUser, dt, d10, num, parseId, httpError, handleError, ok, loadActor } = C;

const PCOLS = `p.planId, ${d10('p.workDate', 'workDate')}, p.departmentId, p.departmentName, p.teamId, p.teamName, p.note,
  p.createdBy, p.creatorName, p.status, p.currentStep, ${dt('p.submittedAt', 'submittedAt')}, ${dt('p.approvedAt', 'approvedAt')},
  ${dt('p.reportedAt', 'reportedAt')}, p.reportedBy, ${dt('p.confirmedAt', 'confirmedAt')}, p.confirmedBy, p.confirmNote,
  p.lineCount, p.plannedPeople, p.plannedHours, p.actualPeople, p.actualHours, p.actualQty,
  ${dt('p.createdAt', 'createdAt')}, ${dt('p.lastActivityAt', 'lastActivityAt')}, p.editCount`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const likeEsc = (s) => s.replace(/[[%_]/g, (c) => `[${c}]`);
const dec = (v) => (v === null || v === undefined ? null : Number(v));
const planOut = (p) => ({ ...p, code: P.code(p.planId), plannedHours: dec(p.plannedHours), actualHours: dec(p.actualHours) });

const { CONFIRMER_SQL, LEADER_SQL } = C;
const BOX_SQL = {
  all: '1 = 1',
  mine: 'p.createdBy = @uid',
  approve: `p.status = N'pending' AND EXISTS (SELECT 1 FROM dbo.hr_OtApprovals ap WHERE ap.planId = p.planId AND ap.userId = @uid
    AND ap.status = N'pending' AND ap.stepNo = p.currentStep)`,
  confirm: `p.status = N'reported' AND (@admin = 1 OR ${CONFIRMER_SQL})`,
  report: `p.status = N'approved' AND p.workDate <= CONVERT(date, @today, 23) AND (p.createdBy = @uid OR ${LEADER_SQL} OR ${CONFIRMER_SQL})`,
  worker: 'EXISTS (SELECT 1 FROM dbo.hr_OtWorkers ww WHERE ww.planId = p.planId AND ww.userId = @uid)',
};
const STATUS_SQL = {
  all: '1 = 1',
  open: `p.status IN (N'pending', N'returned', N'approved', N'reported')`,
  ...Object.fromEntries(P.STATUSES.map((s) => [s, `p.status = N'${s}'`])),
};

/* ================================ DANH SÁCH ================================ */

// ?box=all|mine|approve|confirm|report|worker &status=open|all|pending|… &from &to (ngày tăng ca) &departmentId &teamId &q &page &size
router.get('/plans', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const q = req.query;
    const box = BOX_SQL[q.box] ? q.box : 'all';
    const status = STATUS_SQL[q.status] ? q.status : 'all';
    const size = Math.min(2000, Math.max(1, parseInt(q.size, 10) || 30));
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const search = String(q.q || '').trim().slice(0, 100);
    const idMatch = /^(?:tc-?)?0*(\d{1,9})$/i.exec(search);
    const from = DATE_RE.test(q.from || '') ? q.from : null;
    const to = DATE_RE.test(q.to || '') ? q.to : null;

    const filters = ['p.isDeleted = 0', C.VIEW_SQL, BOX_SQL[box]];
    if (parseId(q.departmentId)) filters.push('p.departmentId = @dept');
    if (parseId(q.teamId)) filters.push('p.teamId = @team');
    if (from) filters.push('p.workDate >= CONVERT(date, @from, 23)');
    if (to) filters.push('p.workDate <= CONVERT(date, @to, 23)');
    if (search) {
      filters.push(`(${idMatch ? 'p.planId = @qid OR ' : ''}p.creatorName COLLATE Latin1_General_CI_AI LIKE @q
        OR p.teamName COLLATE Latin1_General_CI_AI LIKE @q OR p.departmentName COLLATE Latin1_General_CI_AI LIKE @q
        OR EXISTS (SELECT 1 FROM dbo.hr_OtLines ls WHERE ls.planId = p.planId AND (ls.itemCode LIKE @q OR ls.customer COLLATE Latin1_General_CI_AI LIKE @q
          OR ls.jobDesc COLLATE Latin1_General_CI_AI LIKE @q))
        OR EXISTS (SELECT 1 FROM dbo.hr_OtWorkers wq WHERE wq.planId = p.planId AND (wq.fullName COLLATE Latin1_General_CI_AI LIKE @q OR wq.msnv LIKE @q)))`);
    }
    const base = filters.join(' AND ');
    const r = await C.scopeInputs(pool.request(), a)
      .input('today', sql.VarChar(10), P.today())
      .input('dept', sql.Int, parseId(q.departmentId)).input('team', sql.Int, parseId(q.teamId))
      .input('from', sql.VarChar(10), from).input('to', sql.VarChar(10), to)
      .input('q', sql.NVarChar(120), `%${likeEsc(search)}%`).input('qid', sql.Int, idMatch ? Number(idMatch[1]) : null)
      .input('skip', sql.Int, (page - 1) * size).input('take', sql.Int, size)
      .query(`
        SELECT ${PCOLS},
          (SELECT STRING_AGG(CAST(ISNULL(l.itemCode, l.jobDesc) AS NVARCHAR(MAX)), N', ') WITHIN GROUP (ORDER BY l.seq)
             FROM dbo.hr_OtLines l WHERE l.planId = p.planId) AS items,
          (SELECT MIN(l.startTime) FROM dbo.hr_OtLines l WHERE l.planId = p.planId) AS startTime,
          (SELECT MAX(l.endTime) FROM dbo.hr_OtLines l WHERE l.planId = p.planId) AS endTime,
          (SELECT STRING_AGG(CAST(u.fullName AS NVARCHAR(MAX)), N', ') FROM dbo.hr_OtApprovals ap JOIN dbo.Users u ON u.userID = ap.userId
             WHERE ap.planId = p.planId AND ap.status = N'pending') AS waitingFor,
          COUNT(*) OVER () AS totalRows
        FROM dbo.hr_OtPlans p
        WHERE ${base} AND ${STATUS_SQL[status]}
        ORDER BY p.workDate DESC, p.planId DESC
        OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY;
        -- số liệu theo trạng thái: cùng phạm vi + bộ lọc (trừ trạng thái)
        SELECT p.status, COUNT(*) AS n FROM dbo.hr_OtPlans p WHERE ${base} GROUP BY p.status;`);
    const rows = r.recordsets[0];
    const summary = Object.fromEntries(P.STATUSES.map((s) => [s, 0]));
    for (const x of r.recordsets[1]) summary[x.status] = x.n;
    ok(req, res, {
      box, status, page, size,
      total: rows[0]?.totalRows || 0,
      rows: rows.map(({ totalRows, ...p }) => planOut(p)),
      summary,
    });
  } catch (err) { handleError(res, err, 'GET /plans'); }
});

/* ================================ CHI TIẾT ================================ */

async function loadPlan(pool, id) {
  const r = await pool.request().input('id', sql.Int, id).query(`
    SELECT ${PCOLS}, ur.fullName AS reportedByName, uc.fullName AS confirmedByName
    FROM dbo.hr_OtPlans p LEFT JOIN dbo.Users ur ON ur.userID = p.reportedBy LEFT JOIN dbo.Users uc ON uc.userID = p.confirmedBy
    WHERE p.planId = @id AND p.isDeleted = 0;
    SELECT l.lineId, l.seq, l.customer, l.itemCode, l.fabricColor, l.fabricSize, l.printColor, l.printTimes, l.orderQty, l.receivedQty,
           l.remainingQty, l.outputPerHour, l.startTime, l.endTime, l.unitName, l.jobDesc, l.requiredPeople, l.plannedHours, l.note,
           l.actualStart, l.actualEnd, l.actualHours, l.actualPeople, l.actualQty, l.managerNote
    FROM dbo.hr_OtLines l WHERE l.planId = @id ORDER BY l.seq;
    SELECT w.workerId, w.lineId, w.userId, w.msnv, w.fullName, w.attended, w.actualHours, u.avatar
    FROM dbo.hr_OtWorkers w LEFT JOIN dbo.Users u ON u.userID = w.userId WHERE w.planId = @id ORDER BY w.workerId;
    SELECT a.id, a.stepNo, a.userId, a.status, a.note, ${dt('a.actedAt', 'actedAt')}, u.fullName, u.avatar
    FROM dbo.hr_OtApprovals a JOIN dbo.Users u ON u.userID = a.userId WHERE a.planId = @id ORDER BY a.stepNo, a.id;`);
  const plan = r.recordsets[0][0];
  if (!plan) return null;
  return {
    plan: planOut(plan),
    lines: r.recordsets[1].map((l) => ({ ...l, plannedHours: dec(l.plannedHours), actualHours: dec(l.actualHours) })),
    workers: r.recordsets[2].map((w) => ({ ...w, actualHours: dec(w.actualHours) })),
    approvals: r.recordsets[3].map((x) => ({ ...x, stepName: P.stepName(x.stepNo) })),
  };
}

/** Phiếu + kiểm quyền xem; không thấy → 404 */
async function loadVisible(pool, req, a) {
  const id = parseId(req.params.id);
  if (!id) throw httpError(400, 'Mã phiếu không hợp lệ');
  const x = await loadPlan(pool, id);
  if (!x || !P.canView(x.plan, a, x.approvals, x.workers)) throw httpError(404, 'Không tìm thấy phiếu tăng ca hoặc bạn không được xem');
  return x;
}

router.get('/plans/:id', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const x = await loadVisible(pool, req, a);
    const r = await pool.request().input('id', sql.Int, x.plan.planId).query(`
      SELECT e.eventId, e.userId, u.fullName, u.avatar, e.kind, e.stepNo, e.body, ${dt('e.createdAt', 'createdAt')}
      FROM dbo.hr_OtEvents e LEFT JOIN dbo.Users u ON u.userID = e.userId WHERE e.planId = @id ORDER BY e.eventId;`);
    ok(req, res, {
      ...x.plan,
      lines: x.lines.map((l) => ({ ...l, workers: x.workers.filter((w) => w.lineId === l.lineId) })),
      approvals: x.approvals,
      events: r.recordset.map((e) => ({ ...e, eventId: num(e.eventId), stepName: e.stepNo ? P.stepName(e.stepNo) : null })),
      actions: P.allowedActions(x.plan, a, x.approvals),
      confirmerIds: P.confirmerIds(x.approvals, x.plan.createdBy),
      now: P.now(),
    });
  } catch (err) { handleError(res, err, 'GET /plans/:id'); }
});

/* ============================ NGƯỜI DUYỆT CHỌN ĐƯỢC ============================ */

// ?departmentId → [{ stepNo, name, users: [{ userId, fullName, msnv, avatar, departmentName, scope: 'dept' | 'all' }] }]
// Danh sách của mỗi cấp = người admin cài cho phòng đó + người cài cho "mọi phòng" (rules.candidates).
router.get('/approver-options', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const dept = parseId(req.query.departmentId);
    const r = await pool.request().input('dept', sql.Int, dept).query(`
      SELECT a.stepNo, a.departmentId, a.userId, u.fullName, u.msnv, u.avatar
      FROM dbo.hr_OtApprovers a JOIN dbo.Users u ON u.userID = a.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1
      WHERE a.departmentId IS NULL OR a.departmentId = @dept`);
    const cand = P.candidates(r.recordset, dept);
    const byId = new Map(r.recordset.map((x) => [x.userId, x]));
    ok(req, res, P.STEPS.map((s) => ({
      ...s,
      users: cand[s.stepNo].map((id) => {
        const x = byId.get(id);
        const own = r.recordset.some((y) => y.userId === id && Number(y.stepNo) === s.stepNo && y.departmentId != null);
        return { userId: id, fullName: x.fullName, msnv: x.msnv, avatar: x.avatar, scope: own ? 'dept' : 'all' };
      }),
    })));
  } catch (err) { handleError(res, err, 'GET /approver-options'); }
});

/* ================================ LẬP / SỬA ================================ */

const LINES_JSON = `OPENJSON(@lines) WITH (seq INT '$.seq', customer NVARCHAR(100) '$.customer', itemCode NVARCHAR(100) '$.itemCode',
  fabricColor NVARCHAR(100) '$.fabricColor', fabricSize NVARCHAR(100) '$.fabricSize', printColor NVARCHAR(100) '$.printColor',
  printTimes INT '$.printTimes', orderQty INT '$.orderQty', receivedQty INT '$.receivedQty', remainingQty INT '$.remainingQty',
  outputPerHour INT '$.outputPerHour', startTime CHAR(5) '$.startTime', endTime CHAR(5) '$.endTime', unitName NVARCHAR(100) '$.unitName',
  jobDesc NVARCHAR(300) '$.jobDesc', requiredPeople INT '$.requiredPeople', plannedHours DECIMAL(5,2) '$.plannedHours', note NVARCHAR(500) '$.note') j`;
const WORKERS_JSON = `OPENJSON(@workers) WITH (seq INT '$.seq', userId INT '$.userId', msnv NVARCHAR(50) '$.msnv', fullName NVARCHAR(150) '$.fullName') w`;

/** Kiểm phòng / tổ / người + ghi dòng, người, người duyệt của phiếu @pid (trong transaction) */
const CHECK_SQL = `
  IF NOT EXISTS (SELECT 1 FROM dbo.org_Departments WHERE departmentId = @dept AND isActive = 1)
    THROW 50301, N'Phòng ban không còn dùng — tải lại trang', 1;
  IF @team IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.org_Teams WHERE teamId = @team AND departmentId = @dept)
    THROW 50302, N'Tổ không thuộc phòng ban đã chọn', 1;
  IF EXISTS (SELECT 1 FROM ${WORKERS_JSON} WHERE w.userId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Users u WHERE u.userID = w.userId AND u.isDeleted = 0))
    THROW 50303, N'Có nhân viên không còn trong hệ thống — tải lại trang', 1;`;
const WRITE_SQL = `
  INSERT INTO dbo.hr_OtLines (planId, seq, customer, itemCode, fabricColor, fabricSize, printColor, printTimes, orderQty, receivedQty,
    remainingQty, outputPerHour, startTime, endTime, unitName, jobDesc, requiredPeople, plannedHours, note)
  SELECT @pid, j.seq, j.customer, j.itemCode, j.fabricColor, j.fabricSize, j.printColor, j.printTimes, j.orderQty, j.receivedQty,
    j.remainingQty, j.outputPerHour, j.startTime, j.endTime, j.unitName, j.jobDesc, j.requiredPeople, j.plannedHours, j.note FROM ${LINES_JSON};
  INSERT INTO dbo.hr_OtWorkers (lineId, planId, userId, msnv, fullName)
  SELECT l.lineId, @pid, w.userId, COALESCE(u.msnv, w.msnv), COALESCE(u.fullName, w.fullName)
  FROM ${WORKERS_JSON} JOIN dbo.hr_OtLines l ON l.planId = @pid AND l.seq = w.seq LEFT JOIN dbo.Users u ON u.userID = w.userId;
  IF EXISTS (SELECT 1 FROM OPENJSON(@approvals) WITH (userId INT '$.userId') x
             WHERE NOT EXISTS (SELECT 1 FROM dbo.Users u WHERE u.userID = x.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1))
    THROW 50304, N'Người duyệt đã chọn không còn làm việc — tải lại trang rồi chọn lại', 1;
  INSERT INTO dbo.hr_OtApprovals (planId, stepNo, userId, status, note, actedAt)
  SELECT @pid, x.stepNo, x.userId, x.status, CASE WHEN x.self = 1 THEN N'Người lập phiếu' END, CASE WHEN x.self = 1 THEN SYSDATETIME() END
  FROM OPENJSON(@approvals) WITH (stepNo TINYINT '$.stepNo', userId INT '$.userId', status NVARCHAR(10) '$.status', self BIT '$.self') x;`;

/** Người duyệt đang cài (chỉ người còn làm việc) — dùng chung cho lập phiếu và danh sách chọn */
const APPROVERS_SQL = `SELECT a.stepNo, a.departmentId, a.userId FROM dbo.hr_OtApprovers a
  JOIN dbo.Users u ON u.userID = a.userId AND u.isDeleted = 0 AND ISNULL(u.isActive, 0) = 1`;

/** Chuẩn hoá phiếu + quy trình duyệt (người lập chọn 1 người mỗi cấp: body.approvers) → tham số chung của lập / sửa */
// creatorId: người lập (cấp người lập tự chọn mình = tự ký) — khác người thao tác khi admin sửa hộ
async function prepare(pool, req, a, creatorId = a.userId) {
  const def = P.normalizePlan(req.body);
  const r = await pool.request().query(APPROVERS_SQL);
  const flow = P.resolveFlow(r.recordset, def.departmentId, creatorId, req.body?.approvers);
  const approvals = P.approvalRows(flow);
  const totals = P.planTotals(def.lines);
  const workers = def.lines.flatMap((l) => l.workers.map((w) => ({ seq: l.seq, ...w })));
  const status = flow.steps.length ? 'pending' : 'approved'; // người lập tự ký mọi cấp → duyệt luôn
  const request = pool.request()
    .input('uid', sql.Int, a.userId).input('workDate', sql.VarChar(10), def.workDate)
    .input('dept', sql.Int, def.departmentId).input('team', sql.Int, def.teamId).input('note', sql.NVarChar(1000), def.note)
    .input('status', sql.NVarChar(12), status).input('step', sql.TinyInt, flow.steps[0]?.stepNo || null)
    .input('lineCount', sql.Int, totals.lineCount).input('people', sql.Int, totals.plannedPeople).input('hours', sql.Decimal(10, 2), totals.plannedHours)
    .input('lines', sql.NVarChar(sql.MAX), JSON.stringify(def.lines.map(({ workers: _w, ...l }) => l)))
    .input('workers', sql.NVarChar(sql.MAX), JSON.stringify(workers))
    .input('approvals', sql.NVarChar(sql.MAX), JSON.stringify(approvals));
  return { def, flow, approvals, status, request };
}

/** Thông báo người duyệt đang tới lượt (hoặc người lập + người tăng ca khi đã duyệt luôn) */
async function notifyAfterSubmit(pool, planId, a, kind, prep, actorName) {
  const ref = `${P.code(planId)} · ngày ${prep.def.workDate.split('-').reverse().join('/')}`;
  if (prep.status === 'approved') {
    await notifyWorkers(pool, planId, a.userId, `Bạn có lịch tăng ca ngày ${prep.def.workDate.split('-').reverse().join('/')}`, ref);
    return;
  }
  const first = prep.approvals.filter((x) => x.status === 'pending').map((x) => x.userId);
  await C.notify({ userIds: first, actorId: a.userId, kind, planId, title: `${actorName || 'Ai đó'} ${P.ACTION_TEXT[kind]}`, body: ref });
}

async function notifyWorkers(pool, planId, actorId, title, body) {
  const r = await pool.request().input('id', sql.Int, planId).query('SELECT DISTINCT userId FROM dbo.hr_OtWorkers WHERE planId = @id AND userId IS NOT NULL');
  await C.notify({ userIds: r.recordset.map((x) => x.userId), actorId, kind: 'schedule', planId, title, body });
}

router.post('/plans', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const prep = await prepare(pool, req, a);
    const skippedText = prep.flow.self.length ? `Người lập tự ký cấp: ${prep.flow.self.map((s) => s.name).join(', ')}` : null;
    const r = await prep.request.input('evBody', sql.NVarChar(1000), skippedText).query(`
      SET XACT_ABORT ON;
      ${CHECK_SQL}
      BEGIN TRAN;
      DECLARE @pid INT;
      INSERT INTO dbo.hr_OtPlans (workDate, departmentId, departmentName, teamId, teamName, note, createdBy, creatorName, status, currentStep,
        approvedAt, lineCount, plannedPeople, plannedHours)
      VALUES (CONVERT(date, @workDate, 23), @dept, (SELECT name FROM dbo.org_Departments WHERE departmentId = @dept),
        @team, (SELECT name FROM dbo.org_Teams WHERE teamId = @team), @note, @uid, (SELECT fullName FROM dbo.Users WHERE userID = @uid),
        @status, @step, CASE WHEN @status = N'approved' THEN SYSDATETIME() END, @lineCount, @people, @hours);
      SET @pid = SCOPE_IDENTITY();
      ${WRITE_SQL}
      INSERT INTO dbo.hr_OtEvents (planId, userId, kind, body) VALUES (@pid, @uid, N'create', @evBody);
      COMMIT;
      SELECT @pid AS planId, (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName;`);
    const { planId, actorName } = r.recordset[0];
    ok(req, res, { planId, code: P.code(planId), status: prep.status });
    C.later(() => notifyAfterSubmit(pool, planId, a, 'create', prep, actorName));
  } catch (err) { handleError(res, err, 'POST /plans'); }
});

router.put('/plans/:id', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const a = await loadActor(pool, req);
    const x = await loadVisible(pool, req, a);
    if (!P.allowedActions(x.plan, a, x.approvals).includes('edit')) {
      throw httpError(409, 'Phiếu đã có người duyệt / đã xử lý — không sửa được nữa. Tải lại trang.');
    }
    // phiếu của người khác (admin sửa hộ): quy trình vẫn tính theo NGƯỜI LẬP; @uid = người thao tác (lịch sử)
    const prep = await prepare(pool, req, a, x.plan.createdBy);
    const kind = x.plan.status === 'returned' ? 'resubmit' : 'edit';
    await prep.request
      .input('pid', sql.Int, x.plan.planId).input('expected', sql.NVarChar(12), x.plan.status).input('kind', sql.NVarChar(12), kind)
      .query(`
        SET XACT_ABORT ON;
        ${CHECK_SQL}
        BEGIN TRAN;
        UPDATE dbo.hr_OtPlans SET workDate = CONVERT(date, @workDate, 23), departmentId = @dept,
          departmentName = (SELECT name FROM dbo.org_Departments WHERE departmentId = @dept), teamId = @team,
          teamName = (SELECT name FROM dbo.org_Teams WHERE teamId = @team), note = @note, status = @status, currentStep = @step,
          approvedAt = CASE WHEN @status = N'approved' THEN SYSDATETIME() END, submittedAt = SYSDATETIME(),
          lineCount = @lineCount, plannedPeople = @people, plannedHours = @hours,
          updatedAt = SYSDATETIME(), lastActivityAt = SYSDATETIME(), editCount = editCount + 1
        WHERE planId = @pid AND isDeleted = 0 AND status = @expected
          AND (@expected <> N'pending' OR NOT EXISTS (SELECT 1 FROM dbo.hr_OtApprovals ax WHERE ax.planId = @pid
            AND ax.status IN (N'approved', N'rejected', N'returned') AND ax.userId <> dbo.hr_OtPlans.createdBy));
        IF @@ROWCOUNT = 0 THROW 50310, N'Phiếu vừa có người duyệt hoặc thay đổi — tải lại trang', 1;
        DELETE FROM dbo.hr_OtLines WHERE planId = @pid;   -- xoá dây chuyền hr_OtWorkers
        DELETE FROM dbo.hr_OtApprovals WHERE planId = @pid;
        ${WRITE_SQL}
        INSERT INTO dbo.hr_OtEvents (planId, userId, kind) VALUES (@pid, @uid, @kind);
        COMMIT;`);
    ok(req, res, { planId: x.plan.planId, status: prep.status });
    const actorName = req.user.fullName;
    C.later(() => notifyAfterSubmit(pool, x.plan.planId, a, kind === 'resubmit' ? 'resubmit' : 'create', prep, actorName));
  } catch (err) { handleError(res, err, 'PUT /plans/:id'); }
});

/* ================================ THAO TÁC ================================ */
// Express 5: không regex trong path → đăng ký từng thao tác. Mỗi thao tác = 1 transaction; chỉ đổi khi trạng thái
// vẫn đúng như lúc kiểm (2 người bấm cùng lúc → người sau được báo "vừa thay đổi").

const CHANGED = `THROW 50311, N'Phiếu vừa được người khác cập nhật — tải lại trang rồi thử lại', 1;`;

const SQL_BY_ACTION = {
  approve: `
    UPDATE dbo.hr_OtApprovals SET status = N'approved', note = @note, actedAt = SYSDATETIME()
    WHERE planId = @pid AND userId = @uid AND stepNo = @step AND status = N'pending'
      AND EXISTS (SELECT 1 FROM dbo.hr_OtPlans WHERE planId = @pid AND isDeleted = 0 AND status = N'pending' AND currentStep = @step);
    IF @@ROWCOUNT = 0 ${CHANGED}
    UPDATE dbo.hr_OtApprovals SET status = N'skipped' WHERE planId = @pid AND stepNo = @step AND status = N'pending';
    -- cấp tiếp theo còn chờ (cấp người lập đã tự ký thì bỏ qua)
    SET @next = (SELECT MIN(stepNo) FROM dbo.hr_OtApprovals WHERE planId = @pid AND stepNo > @step AND status = N'waiting');
    IF @next IS NOT NULL
    BEGIN
      UPDATE dbo.hr_OtApprovals SET status = N'pending' WHERE planId = @pid AND stepNo = @next AND status = N'waiting';
      UPDATE dbo.hr_OtPlans SET currentStep = @next, lastActivityAt = SYSDATETIME() WHERE planId = @pid;
    END
    ELSE
      UPDATE dbo.hr_OtPlans SET status = N'approved', currentStep = NULL, approvedAt = SYSDATETIME(), lastActivityAt = SYSDATETIME() WHERE planId = @pid;`,
  reject: null, // = decide (bên dưới)
  return: null,
  cancel: `
    UPDATE dbo.hr_OtPlans SET status = N'cancelled', currentStep = NULL, lastActivityAt = SYSDATETIME()
    WHERE planId = @pid AND isDeleted = 0 AND status = @expected;
    IF @@ROWCOUNT = 0 ${CHANGED}
    UPDATE dbo.hr_OtApprovals SET status = N'skipped' WHERE planId = @pid AND status IN (N'pending', N'waiting');`,
  report: `
    UPDATE dbo.hr_OtPlans SET status = N'reported', reportedAt = SYSDATETIME(), reportedBy = @uid, confirmedAt = NULL, confirmedBy = NULL,
      actualPeople = @aPeople, actualHours = @aHours, actualQty = @aQty, lastActivityAt = SYSDATETIME()
    WHERE planId = @pid AND isDeleted = 0 AND status = @expected;
    IF @@ROWCOUNT = 0 ${CHANGED}
    UPDATE l SET actualStart = j.actualStart, actualEnd = j.actualEnd, actualHours = j.actualHours, actualPeople = j.actualPeople, actualQty = j.actualQty
    FROM dbo.hr_OtLines l JOIN OPENJSON(@rLines) WITH (lineId INT '$.lineId', actualStart CHAR(5) '$.actualStart', actualEnd CHAR(5) '$.actualEnd',
      actualHours DECIMAL(5,2) '$.actualHours', actualPeople INT '$.actualPeople', actualQty INT '$.actualQty') j ON j.lineId = l.lineId
    WHERE l.planId = @pid;
    UPDATE w SET attended = j.attended, actualHours = j.actualHours
    FROM dbo.hr_OtWorkers w JOIN OPENJSON(@rWorkers) WITH (workerId INT '$.workerId', attended BIT '$.attended', actualHours DECIMAL(5,2) '$.actualHours') j
      ON j.workerId = w.workerId
    WHERE w.planId = @pid;`,
  confirm: `
    UPDATE dbo.hr_OtPlans SET status = N'confirmed', confirmedAt = SYSDATETIME(), confirmedBy = @uid, confirmNote = @note, lastActivityAt = SYSDATETIME()
    WHERE planId = @pid AND isDeleted = 0 AND status = N'reported';
    IF @@ROWCOUNT = 0 ${CHANGED}
    UPDATE l SET managerNote = j.note
    FROM dbo.hr_OtLines l JOIN OPENJSON(@lineNotes) WITH (lineId INT '$.lineId', note NVARCHAR(300) '$.note') j ON j.lineId = l.lineId
    WHERE l.planId = @pid;`,
  unconfirm: `
    UPDATE dbo.hr_OtPlans SET status = N'approved', confirmedAt = NULL, confirmedBy = NULL, confirmNote = NULL, lastActivityAt = SYSDATETIME()
    WHERE planId = @pid AND isDeleted = 0 AND status = @expected;
    IF @@ROWCOUNT = 0 ${CHANGED}`,
  comment: `
    UPDATE dbo.hr_OtPlans SET lastActivityAt = SYSDATETIME() WHERE planId = @pid AND isDeleted = 0;`,
  delete: `
    UPDATE dbo.hr_OtPlans SET isDeleted = 1, lastActivityAt = SYSDATETIME() WHERE planId = @pid AND isDeleted = 0;
    IF @@ROWCOUNT = 0 ${CHANGED}`,
};
// từ chối / trả lại: người đang tới lượt
const decide = (planStatus, apprStatus) => `
    UPDATE dbo.hr_OtApprovals SET status = N'${apprStatus}', note = @note, actedAt = SYSDATETIME()
    WHERE planId = @pid AND userId = @uid AND stepNo = @step AND status = N'pending'
      AND EXISTS (SELECT 1 FROM dbo.hr_OtPlans WHERE planId = @pid AND isDeleted = 0 AND status = N'pending' AND currentStep = @step);
    IF @@ROWCOUNT = 0 ${CHANGED}
    UPDATE dbo.hr_OtApprovals SET status = N'skipped' WHERE planId = @pid AND status IN (N'pending', N'waiting');
    UPDATE dbo.hr_OtPlans SET status = N'${planStatus}', currentStep = NULL, lastActivityAt = SYSDATETIME() WHERE planId = @pid;`;
SQL_BY_ACTION.reject = decide('rejected', 'rejected');
SQL_BY_ACTION.return = decide('returned', 'returned');

async function act(req, res, action) {
  const pool = await poolPromise;
  const a = await loadActor(pool, req);
  const x = await loadVisible(pool, req, a);
  const p = x.plan;
  if (!P.allowedActions(p, a, x.approvals).includes(action)) {
    throw httpError(409, 'Không thực hiện được thao tác này ở trạng thái hiện tại — tải lại trang');
  }
  const note = P.str(req.body?.note, 1000) || null;
  if (P.needNote(action) && !note) throw new P.ValidationError(action === 'comment' ? 'Nhập nội dung bình luận' : 'Nhập lý do');
  const request = pool.request()
    .input('pid', sql.Int, p.planId).input('uid', sql.Int, a.userId).input('expected', sql.NVarChar(12), p.status)
    .input('step', sql.TinyInt, p.currentStep).input('note', sql.NVarChar(1000), note).input('kind', sql.NVarChar(12), action);
  let report = null;
  if (action === 'report') {
    report = P.normalizeReport(req.body, x.lines, x.workers);
    request.input('rLines', sql.NVarChar(sql.MAX), JSON.stringify(report.lines))
      .input('rWorkers', sql.NVarChar(sql.MAX), JSON.stringify(report.workers))
      .input('aPeople', sql.Int, report.totals.actualPeople).input('aHours', sql.Decimal(10, 2), report.totals.actualHours)
      .input('aQty', sql.Int, report.totals.actualQty);
  }
  if (action === 'confirm') {
    const known = new Set(x.lines.map((l) => l.lineId));
    const raw = req.body?.lineNotes && typeof req.body.lineNotes === 'object' ? req.body.lineNotes : {};
    const lineNotes = Object.entries(raw).map(([k, v]) => ({ lineId: Number(k), note: P.str(v, 300) || null })).filter((l) => known.has(l.lineId));
    request.input('lineNotes', sql.NVarChar(sql.MAX), JSON.stringify(lineNotes));
  }
  const r = await request.query(`
    SET XACT_ABORT ON;
    DECLARE @next TINYINT;
    BEGIN TRAN;
    ${SQL_BY_ACTION[action]}
    INSERT INTO dbo.hr_OtEvents (planId, userId, kind, stepNo, body)
    VALUES (@pid, @uid, @kind, CASE WHEN @kind IN (N'approve', N'reject', N'return') THEN @step END, @note);
    COMMIT;
    SELECT @next AS nextStep, (SELECT fullName FROM dbo.Users WHERE userID = @uid) AS actorName,
      (SELECT status FROM dbo.hr_OtPlans WHERE planId = @pid) AS status;`);
  const out = r.recordset[0] || {};
  ok(req, res, { planId: p.planId, status: out.status });

  C.later(async () => {
    const actor = out.actorName || 'Ai đó';
    const ref = `${P.code(p.planId)} · ${p.teamName || p.departmentName} · ngày ${p.workDate.split('-').reverse().join('/')}${note ? ` — "${note.replace(/\s+/g, ' ').slice(0, 100)}"` : ''}`;
    const involved = [p.createdBy, ...x.approvals.map((y) => y.userId)];
    const send = (userIds, title, kind = action) => C.notify({ userIds, actorId: a.userId, kind, planId: p.planId, title, body: ref });
    switch (action) {
      case 'approve':
        if (out.nextStep) {
          const r2 = await pool.request().input('id', sql.Int, p.planId).input('s', sql.TinyInt, out.nextStep)
            .query(`SELECT userId FROM dbo.hr_OtApprovals WHERE planId = @id AND stepNo = @s AND status = N'pending'`);
          await send(r2.recordset.map((y) => y.userId), `${actor} đã duyệt — phiếu tăng ca cần bạn duyệt (${P.stepName(out.nextStep)})`);
        } else {
          await send([p.createdBy], `${actor} đã duyệt xong phiếu tăng ca`);
          await notifyWorkers(pool, p.planId, a.userId, `Bạn có lịch tăng ca ngày ${p.workDate.split('-').reverse().join('/')}`, ref);
        }
        break;
      case 'reject': case 'return': case 'confirm': case 'unconfirm':
        await send([p.createdBy, p.reportedBy], `${actor} ${P.ACTION_TEXT[action]}`);
        break;
      case 'report':
        await send(P.confirmerIds(x.approvals, p.createdBy), `${actor} ${P.ACTION_TEXT.report}`);
        break;
      case 'cancel':
        await send(involved, `${actor} ${P.ACTION_TEXT.cancel}`);
        if (p.status === 'approved') await notifyWorkers(pool, p.planId, a.userId, `Huỷ lịch tăng ca ngày ${p.workDate.split('-').reverse().join('/')}`, ref);
        break;
      case 'comment':
        await send(involved, `${actor} ${P.ACTION_TEXT.comment}`);
        break;
      default:
    }
  });
}

for (const action of P.ACTIONS) {
  router.post(`/plans/:id/${action}`, moduleUser, async (req, res) => {
    try { await act(req, res, action); } catch (err) { handleError(res, err, `POST /plans/:id/${action}`); }
  });
}

module.exports = router;
