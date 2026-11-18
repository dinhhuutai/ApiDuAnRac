// RequestManagement/drafts.js — ĐỀ XUẤT LƯU TẠM (bảng rq_Drafts, sql/18). Mount: /api/rq/drafts
//
// Người gửi điền sẵn đề xuất → "Lưu tạm" (chưa gửi, không ai khác thấy, không có người duyệt / thông báo)
// → tới ngày mở ra bấm "Gửi đề xuất": frontend gọi POST /requests như bình thường kèm draftId, requests.js
// xoá bản lưu tạm trong CÙNG transaction tạo đề xuất. Lúc gửi mới kiểm tra đủ (trường bắt buộc, người duyệt…)
// — bản lưu tạm được phép điền dở.
//
//   GET    /drafts       danh sách của tôi (nhẹ: không kèm nội dung)
//   GET    /drafts/:id   1 bản đầy đủ (tệp kèm đường dẫn xem đã ký)
//   POST   /drafts       lưu tạm mới        { typeId, title, values, fieldTypes, priority, deadline, sendDate,
//   PUT    /drafts/:id   cập nhật            followerIds, pickedApprovers, attachments }
//   DELETE /drafts/:id   xoá
// Tệp đính kèm: đã tải lên server bk (PUT /files/upload), lưu kèm chữ ký `sig` (không hết hạn) để lúc gửi
// readAttachments kiểm lại như tệp vừa tải.
const express = require('express');
const { sql, poolPromise } = require('../db');
const C = require('./common');
const D = require('./definition');
const F = require('./files');

const router = express.Router();
const { moduleUser, dt, parseId, handleError, httpError, ok, getProfile } = C;

const MAX_DRAFTS = 100;       // mỗi người
const MAX_DATA = 300000;      // ký tự JSON nội dung / bản
const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Chưa chạy sql/18 → báo rõ thay vì "Lỗi máy chủ" */
function fail(res, err, where) {
  if (err?.number === 208 && /rq_Drafts/.test(err.message || '')) {
    return res.status(503).json({ success: false, message: 'Chưa tạo bảng lưu tạm — cần chạy sql/18_request_drafts.sql' });
  }
  return handleError(res, err, where);
}

const str = (v, max) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Nội dung client gửi → bản lưu tạm đã chuẩn hoá (không kiểm trường bắt buộc — được điền dở) */
function normalizeDraft(b, uid) {
  const values = isObj(b.values) ? b.values : {};
  const fieldTypes = {};
  if (isObj(b.fieldTypes)) {
    for (const [k, t] of Object.entries(b.fieldTypes).slice(0, 300)) if (KEY_RE.test(k) && typeof t === 'string') fieldTypes[k] = t.slice(0, 20);
  }
  const pickedApprovers = {};
  if (isObj(b.pickedApprovers)) {
    for (const [k, v] of Object.entries(b.pickedApprovers).slice(0, 30)) if (KEY_RE.test(k)) pickedApprovers[k] = D.ids(v, 50);
  }
  const att = Array.isArray(b.attachments) ? b.attachments : [];
  if (att.length > 50) throw new D.ValidationError('Tối đa 50 tệp đính kèm');
  const seen = new Set();
  const attachments = [];
  for (const f of att) {
    if (!F.verifyUpload(f, uid)) throw new D.ValidationError('Tệp đính kèm không hợp lệ hoặc chưa tải lên xong — vui lòng tải lại tệp');
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    attachments.push({
      key: f.key,
      name: String(f.name || 'tep').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 255),
      mime: String(f.mime || 'application/octet-stream').slice(0, 150),
      size: Number(f.size),
      sig: f.sig,
      hasThumb: !!f.hasThumb,
      width: Number.isInteger(f.width) ? f.width : null,
      height: Number.isInteger(f.height) ? f.height : null,
      fieldKey: KEY_RE.test(f.fieldKey || '') ? f.fieldKey : null,
    });
  }
  const data = {
    values,
    fieldTypes,
    priority: b.priority === 'high' ? 'high' : 'normal',
    deadline: D.isValidDate(b.deadline) ? b.deadline : null,
    followerIds: D.ids(b.followerIds, 50),
    pickedApprovers,
    attachments,
  };
  const json = JSON.stringify(data);
  if (json.length > MAX_DATA) throw new D.ValidationError('Bản lưu tạm quá lớn — bớt nội dung hoặc gửi luôn');
  return {
    title: str(b.title, 300) || null,
    sendDate: D.isValidDate(b.sendDate) ? b.sendDate : null,
    json,
  };
}

/** Mẫu còn dùng được và người này được gửi */
async function checkType(pool, typeId, uid) {
  const t = (await pool.request().input('tid', sql.Int, typeId).query(`
    SELECT typeId, audience FROM dbo.rq_Types WHERE typeId = @tid AND isDeleted = 0 AND isActive = 1`)).recordset[0];
  if (!t) throw httpError(404, 'Mẫu đề xuất không tồn tại hoặc đã ngừng dùng');
  const profile = await getProfile(pool, uid);
  if (!D.audienceAllows(t.audience, uid, profile)) throw httpError(403, 'Bạn không được gửi mẫu đề xuất này');
}

const LIST_COLS = `d.draftId, d.typeId, t.name AS typeName, t.icon, t.color, d.title,
  CONVERT(varchar(10), d.sendDate, 23) AS sendDate, ${dt('d.createdAt', 'createdAt')}, ${dt('d.updatedAt', 'updatedAt')},
  CAST(CASE WHEN t.isDeleted = 0 AND t.isActive = 1 THEN 1 ELSE 0 END AS BIT) AS typeActive`;

router.get('/', moduleUser, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('uid', sql.Int, req.user.userID).query(`
      SELECT ${LIST_COLS},
        ISNULL((SELECT COUNT(*) FROM OPENJSON(d.data, '$.attachments')), 0) AS fileCount
      FROM dbo.rq_Drafts d JOIN dbo.rq_Types t ON t.typeId = d.typeId
      WHERE d.userId = @uid
      ORDER BY CASE WHEN d.sendDate IS NULL THEN 1 ELSE 0 END, d.sendDate, d.updatedAt DESC;
      SELECT CONVERT(varchar(10), CAST(SYSDATETIME() AS date), 23) AS today;`);
    ok(req, res, { rows: r.recordsets[0], today: r.recordsets[1][0]?.today });
  } catch (err) { fail(res, err, 'GET /drafts'); }
});

router.get('/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản lưu tạm không hợp lệ' });
    const pool = await poolPromise;
    const d = (await pool.request().input('id', sql.Int, id).input('uid', sql.Int, req.user.userID).query(`
      SELECT ${LIST_COLS}, d.data
      FROM dbo.rq_Drafts d JOIN dbo.rq_Types t ON t.typeId = d.typeId
      WHERE d.draftId = @id AND d.userId = @uid`)).recordset[0];
    if (!d) return res.status(404).json({ success: false, message: 'Không tìm thấy bản lưu tạm (có thể đã gửi hoặc đã xoá)' });
    const data = D.parseJson(d.data, {});
    delete d.data;
    const attachments = (Array.isArray(data.attachments) ? data.attachments : []).map((f) => {
      const isImage = /^image\//i.test(f.mime || '');
      return {
        ...f,
        url: F.fileUrl(f.key),
        thumbUrl: isImage ? F.fileUrl(f.key, { thumb: !!f.hasThumb }) : null,
      };
    });
    ok(req, res, { ...d, ...data, attachments });
  } catch (err) { fail(res, err, 'GET /drafts/:id'); }
});

router.post('/', moduleUser, async (req, res) => {
  try {
    const b = req.body || {};
    const uid = req.user.userID;
    const typeId = parseId(b.typeId);
    if (!typeId) throw new D.ValidationError('Chưa chọn mẫu đề xuất');
    const pool = await poolPromise;
    await checkType(pool, typeId, uid);
    const n = normalizeDraft(b, uid);
    const r = await pool.request()
      .input('uid', sql.Int, uid).input('tid', sql.Int, typeId)
      .input('title', sql.NVarChar(300), n.title).input('sendDate', sql.VarChar(10), n.sendDate)
      .input('data', sql.NVarChar(sql.MAX), n.json).input('max', sql.Int, MAX_DRAFTS)
      .query(`
        IF (SELECT COUNT(*) FROM dbo.rq_Drafts WHERE userId = @uid) >= @max
          THROW 50130, N'Bạn đã có quá nhiều bản lưu tạm — gửi hoặc xoá bớt trước', 1;
        INSERT INTO dbo.rq_Drafts (userId, typeId, title, sendDate, data)
        VALUES (@uid, @tid, @title, CONVERT(date, @sendDate, 23), @data);
        SELECT CAST(SCOPE_IDENTITY() AS INT) AS draftId;`);
    ok(req, res, { draftId: r.recordset[0].draftId });
  } catch (err) { fail(res, err, 'POST /drafts'); }
});

router.put('/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản lưu tạm không hợp lệ' });
    const uid = req.user.userID;
    const n = normalizeDraft(req.body || {}, uid);
    const pool = await poolPromise;
    const r = await pool.request()
      .input('id', sql.Int, id).input('uid', sql.Int, uid)
      .input('title', sql.NVarChar(300), n.title).input('sendDate', sql.VarChar(10), n.sendDate)
      .input('data', sql.NVarChar(sql.MAX), n.json)
      .query(`
        UPDATE dbo.rq_Drafts SET title = @title, sendDate = CONVERT(date, @sendDate, 23), data = @data, updatedAt = SYSDATETIME()
        WHERE draftId = @id AND userId = @uid;
        SELECT @@ROWCOUNT AS n;`);
    if (!r.recordset[0].n) return res.status(404).json({ success: false, message: 'Không tìm thấy bản lưu tạm (có thể đã gửi hoặc đã xoá)' });
    ok(req, res, { draftId: id });
  } catch (err) { fail(res, err, 'PUT /drafts/:id'); }
});

router.delete('/:id', moduleUser, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Mã bản lưu tạm không hợp lệ' });
    const pool = await poolPromise;
    await pool.request().input('id', sql.Int, id).input('uid', sql.Int, req.user.userID)
      .query('DELETE FROM dbo.rq_Drafts WHERE draftId = @id AND userId = @uid;');
    ok(req, res, { draftId: id, deleted: true });
  } catch (err) { fail(res, err, 'DELETE /drafts/:id'); }
});

module.exports = router;
module.exports.normalizeDraft = normalizeDraft; // tools/e2e-request.js: API giả kiểm payload bằng hàm thật
