// IncidentManagement/rules.js — Module 19 "Quản lý sự cố": vai trò, trạng thái, thao tác được phép, kiểm dữ liệu, hạn xử lý.
// Không truy cập DB — kiểm thử ở tools/sc-unit.js. Frontend có bản mô tả nhãn ở pagesIncident/shared/meta.js.
//
// Ai làm gì:
//   - Mọi người có quyền module: báo sự cố, xem sự cố mình báo / được giao, bình luận, xác nhận đã xong, mở lại.
//   - Người xử lý = thành viên 1 nhóm xử lý (sc_TeamMembers): xem mọi sự cố, ghi hộ sự cố người khác báo qua Zalo / điện thoại…
//     (nguồn, tên người báo, lúc báo), nhận / giao / tạm dừng / xử lý xong / đóng / huỷ sự cố của NHÓM MÌNH (hoặc sự cố chưa có nhóm).
//   - Admin module 19: như người xử lý của mọi nhóm + cài đặt nhóm, loại sự cố.
//
// Vòng đời (new ⇔ chưa có người xử lý):
//   new ──accept / assign──► doing ──pause(+lý do)──► paused ──resume──► doing
//   new/doing/paused ──resolve(+kết quả)──► resolved (người báo có tài khoản, không phải chính người xử lý → chờ xác nhận)
//                                          └────► closed  (ghi hộ / tự báo tự xử lý → hoàn tất luôn)
//   resolved ──close──► closed (người báo: "xác nhận" · người xử lý: "đóng không chờ xác nhận")
//   resolved/closed/cancelled ──reopen(+lý do)──► doing (còn người xử lý) | new
//   new/doing/paused ──cancel(+lý do)──► cancelled (người xử lý; người báo tự rút khi chưa ai nhận)
//   comment: mọi lúc
const { DateTime } = require('luxon');

class ValidationError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

const STATUSES = ['new', 'doing', 'paused', 'resolved', 'closed', 'cancelled'];
const OPEN = ['new', 'doing', 'paused'];
const IMPACTS = ['one', 'dept', 'many', 'stop'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const SOURCES = ['web', 'zalo', 'phone', 'direct', 'email', 'other'];
/** Hạn xử lý tính từ lúc báo (giờ đồng hồ, chưa trừ giờ nghỉ) */
const SLA_HOURS = { urgent: 4, high: 8, normal: 24, low: 72 };
/** Người báo chọn mức ảnh hưởng — ưu tiên mặc định suy ra từ đó (người xử lý đổi được) */
const IMPACT_PRIORITY = { stop: 'urgent', many: 'high', dept: 'normal', one: 'normal' };
const INITIAL = ['new', 'doing', 'closed']; // người xử lý ghi hộ: chưa làm / đang làm / đã xong

const ZONE = 'Asia/Ho_Chi_Minh';
const str = (v, max) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
const nowVn = () => DateTime.now().setZone(ZONE);
const fmt = (d) => d.toFormat("yyyy-MM-dd'T'HH:mm:ss");
const now = () => fmt(nowVn());
const today = () => nowVn().toFormat('yyyy-MM-dd');
const ids = (arr, max = 500) =>
  [...new Set((Array.isArray(arr) ? arr : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
const idOrNull = (v) => {
  const n = Number(v);
  return v !== null && v !== '' && Number.isInteger(n) && n > 0 ? n : null;
};

/** 'YYYY-MM-DDTHH:mm[:ss]' giờ VN → chuẩn 'YYYY-MM-DDTHH:mm:ss' hoặc null */
function parseLocal(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(s || '').trim());
  if (!m) return null;
  const d = DateTime.fromISO(`${m[1]}T${m[2]}:${m[3]}:${m[4] || '00'}`, { zone: ZONE });
  return d.isValid && d.year >= 2000 && d.year <= 2100 ? fmt(d) : null;
}

/** Hạn xử lý = lúc báo + SLA theo ưu tiên */
function dueAt(reportedAt, priority) {
  const base = parseLocal(reportedAt);
  if (!base) return null;
  return fmt(DateTime.fromISO(base, { zone: ZONE }).plus({ hours: SLA_HOURS[priority] || SLA_HOURS.normal }));
}

/** Quá hạn: chưa xử lý xong mà đã qua hạn */
const isOverdue = (t, at = now()) => !!t.dueAt && OPEN.includes(t.status) && t.dueAt < at;
/** Xử lý đúng hạn? null = chưa xong / không có hạn */
const onTime = (t) => (t.resolvedAt && t.dueAt ? t.resolvedAt <= t.dueAt : null);

/** Tóm tắt = dòng đầu của mô tả, tối đa 150 ký tự */
function summarize(text) {
  const line = String(text || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
  return line.length > 150 ? `${line.slice(0, 147).trimEnd()}…` : line;
}

/* ============================ NGƯỜI THAO TÁC ============================ */

/**
 * @param x { userId, isAdmin, teams: [{ teamId, isLead }] }
 * @returns { userId, isAdmin, teamIds, leadTeamIds, isHandler }
 */
function actorOf({ userId, isAdmin, teams = [] }) {
  const teamIds = ids(teams.map((t) => t.teamId));
  return {
    userId,
    isAdmin: !!isAdmin,
    teamIds,
    leadTeamIds: ids(teams.filter((t) => t.isLead).map((t) => t.teamId)),
    isHandler: !!isAdmin || teamIds.length > 0,
  };
}

/** Xem được sự cố: admin / người xử lý (mọi sự cố) · người báo · người nhập · người được giao */
function canView(t, a) {
  return a.isHandler || t.reporterId === a.userId || t.createdBy === a.userId || t.assigneeId === a.userId;
}

/** Xử lý được sự cố này: admin · người đang được giao · thành viên nhóm của sự cố · sự cố chưa có nhóm thì mọi người xử lý */
function canHandle(t, a) {
  if (a.isAdmin || (t.assigneeId && t.assigneeId === a.userId)) return true;
  if (t.teamId) return a.teamIds.includes(t.teamId);
  return a.isHandler;
}
const isReporter = (t, a) => (!!t.reporterId && t.reporterId === a.userId) || (!t.reporterId && t.createdBy === a.userId);

const ACTIONS = ['accept', 'assign', 'pause', 'resume', 'resolve', 'close', 'reopen', 'cancel', 'comment'];

/** Thao tác người xem được làm (+ 'edit') */
function allowedActions(t, a) {
  if (!canView(t, a)) return [];
  const s = t.status;
  const out = new Set(['comment']);
  if (canHandle(t, a)) {
    if (s === 'new') out.add('accept');
    if (OPEN.includes(s)) { out.add('assign'); out.add('resolve'); out.add('cancel'); }
    if (s === 'doing') out.add('pause');
    if (s === 'paused') out.add('resume');
    if (s === 'resolved') out.add('close');
    if (['resolved', 'closed', 'cancelled'].includes(s)) out.add('reopen');
    out.add('edit');
  }
  if (isReporter(t, a)) {
    if (s === 'resolved') { out.add('close'); out.add('reopen'); }
    if (s === 'closed') out.add('reopen');
    if (s === 'new') out.add('cancel'); // rút lại khi chưa ai nhận
  }
  return ACTIONS.concat('edit').filter((x) => out.has(x));
}

/**
 * Kiểm + tính kết quả 1 thao tác.
 * @param t      sự cố { status, assigneeId, teamId, reporterId, createdBy, acceptedAt }
 * @param action tên thao tác
 * @param input  { body, assigneeId, teamId, fileCount }
 * @param a      actorOf(...)
 * @returns { status, kind, body, assigneeId, teamId, stamps: ['acceptedAt'|'resolvedAt'|'closedAt'], clear: [...], resolution? }
 */
function applyAction(t, action, input = {}, a) {
  const body = str(input.body, 4000) || null;
  const files = Number(input.fileCount) || 0;
  const r = { status: t.status, kind: action, body, assigneeId: t.assigneeId || null, teamId: t.teamId || null, stamps: [], clear: [] };
  const firstTouch = () => { if (!t.acceptedAt) r.stamps.push('acceptedAt'); };
  switch (action) {
    case 'accept':
      r.status = 'doing';
      r.assigneeId = a.userId;
      firstTouch();
      break;
    case 'assign': {
      const assigneeId = idOrNull(input.assigneeId);
      const teamId = input.teamId === undefined ? r.teamId : idOrNull(input.teamId);
      if (!assigneeId && teamId === r.teamId) throw new ValidationError('Chọn người xử lý hoặc nhóm khác');
      r.teamId = teamId;
      r.assigneeId = assigneeId;
      if (assigneeId) {
        if (t.status === 'new') r.status = 'doing';
        firstTouch();
      } else {
        r.status = 'new'; // chuyển sang nhóm khác, chưa chọn người → nhóm mới tự nhận
      }
      break;
    }
    case 'pause':
      if (!body) throw new ValidationError('Ghi lý do tạm dừng (vd: chờ linh kiện)');
      r.status = 'paused';
      break;
    case 'resume':
      r.status = 'doing';
      break;
    case 'resolve': {
      if (!body) throw new ValidationError('Ghi kết quả xử lý / nguyên nhân');
      r.assigneeId = t.assigneeId || a.userId;
      const needConfirm = !!t.reporterId && t.reporterId !== a.userId && t.reporterId !== r.assigneeId;
      r.status = needConfirm ? 'resolved' : 'closed';
      r.resolution = body;
      firstTouch();
      r.stamps.push('resolvedAt');
      if (!needConfirm) r.stamps.push('closedAt');
      break;
    }
    case 'close':
      r.status = 'closed';
      r.kind = isReporter(t, a) ? 'confirm' : 'close';
      r.stamps.push('closedAt');
      break;
    case 'reopen':
      if (!body) throw new ValidationError('Ghi lý do mở lại (vẫn còn lỗi gì?)');
      r.status = t.assigneeId ? 'doing' : 'new';
      r.clear.push('resolvedAt', 'closedAt');
      break;
    case 'cancel':
      if (!body) throw new ValidationError('Ghi lý do huỷ (vd: trùng sự cố, không phải sự cố)');
      r.status = 'cancelled';
      r.stamps.push('closedAt');
      break;
    case 'comment':
      if (!body && !files) throw new ValidationError('Bình luận đang trống');
      break;
    default:
      throw new ValidationError('Thao tác không hợp lệ');
  }
  return r;
}

/* ============================ TẠO / SỬA ============================ */

/**
 * Thân tạo sự cố → dữ liệu đã chuẩn hoá.
 * Người báo thường: chỉ loại, thiết bị / vị trí, mô tả, mức ảnh hưởng (ưu tiên suy ra, người báo = chính mình, lúc báo = bây giờ).
 * Người xử lý ghi hộ: thêm nguồn, người báo (chọn người hoặc ghi tên), lúc báo, nhóm, người xử lý, ưu tiên, tình trạng ban đầu.
 * @param b       thân request
 * @param a       actorOf(...)
 * @param opts    { fullName } tên người tạo (người báo thường)
 */
function normalizeTicket(b, a, { fullName = '' } = {}) {
  const description = str(b?.description, 8000);
  if (!description) throw new ValidationError('Mô tả sự cố');
  const categoryId = idOrNull(b?.categoryId);
  if (!categoryId) throw new ValidationError('Chọn loại sự cố');
  const impact = IMPACTS.includes(b?.impact) ? b.impact : 'one';
  const out = {
    title: str(b?.title, 300) || summarize(description),
    description,
    categoryId,
    assetId: idOrNull(b?.assetId),
    location: str(b?.location, 200) || null,
    impact,
    priority: IMPACT_PRIORITY[impact],
    source: 'web',
    reporterId: a.userId,
    reporterName: str(fullName, 150) || null,
    reporterContact: str(b?.reporterContact, 150) || null,
    reportedAt: now(),
    // nhóm xử lý: người báo TỰ CHỌN hoặc để trống ("không rõ" → trưởng các nhóm nhận thông báo, ai đúng việc thì nhận / chuyển nhóm).
    // KHÔNG tự gắn theo loại / thiết bị (người dùng 2026-11-28: gắn tự động chưa chắc đúng) — nhóm của loại / thiết bị chỉ là gợi ý ở form.
    teamId: idOrNull(b?.teamId),
    assigneeId: null,
    status: 'new',
    resolution: null,
  };
  if (!a.isHandler) return out;

  out.priority = PRIORITIES.includes(b?.priority) ? b.priority : out.priority;
  out.source = SOURCES.includes(b?.source) ? b.source : 'web';
  // người báo: chọn người có tài khoản, hoặc ghi tên (báo qua Zalo / điện thoại…); không ghi gì → chính mình
  const reporterId = idOrNull(b?.reporterId);
  const reporterName = str(b?.reporterName, 150);
  if (reporterId) { out.reporterId = reporterId; out.reporterName = reporterName || null; }
  else if (reporterName) { out.reporterId = null; out.reporterName = reporterName; }
  if (b?.reportedAt) {
    const at = parseLocal(b.reportedAt);
    if (!at) throw new ValidationError('Thời gian báo không hợp lệ');
    if (at > fmt(nowVn().plus({ minutes: 5 }))) throw new ValidationError('Thời gian báo không được sau hiện tại');
    out.reportedAt = at;
  }
  const initial = INITIAL.includes(b?.initialStatus) ? b.initialStatus : 'new';
  out.assigneeId = idOrNull(b?.assigneeId);
  if (initial !== 'new' && !out.assigneeId) out.assigneeId = a.userId; // "đang làm" / "đã xong" mà chưa chọn ai → chính mình
  out.status = out.assigneeId ? 'doing' : 'new';
  if (initial === 'closed') {
    out.resolution = str(b?.resolution, 4000);
    if (!out.resolution) throw new ValidationError('Sự cố đã xử lý xong: ghi kết quả xử lý');
    out.status = 'closed';
  }
  return out;
}

/**
 * Sửa sự cố (người xử lý): chỉ các trường gửi lên. Không đổi trạng thái / người xử lý (dùng thao tác).
 * @param opts { allowEmpty } — true khi chỉ đổi ảnh (không trường nào đổi vẫn hợp lệ)
 */
function normalizeEdit(b, { allowEmpty = false } = {}) {
  const out = {};
  if (b?.description !== undefined) {
    out.description = str(b.description, 8000);
    if (!out.description) throw new ValidationError('Mô tả sự cố');
  }
  if (b?.title !== undefined) out.title = str(b.title, 300) || summarize(out.description || '');
  if (b?.categoryId !== undefined) {
    out.categoryId = idOrNull(b.categoryId);
    if (!out.categoryId) throw new ValidationError('Chọn loại sự cố');
  }
  if (b?.assetId !== undefined) out.assetId = idOrNull(b.assetId);
  if (b?.location !== undefined) out.location = str(b.location, 200) || null;
  if (b?.impact !== undefined) {
    if (!IMPACTS.includes(b.impact)) throw new ValidationError('Mức ảnh hưởng không hợp lệ');
    out.impact = b.impact;
  }
  if (b?.priority !== undefined) {
    if (!PRIORITIES.includes(b.priority)) throw new ValidationError('Mức ưu tiên không hợp lệ');
    out.priority = b.priority;
  }
  if (b?.source !== undefined) {
    if (!SOURCES.includes(b.source)) throw new ValidationError('Nguồn báo không hợp lệ');
    out.source = b.source;
  }
  if (b?.reporterId !== undefined || b?.reporterName !== undefined) {
    out.reporterId = idOrNull(b?.reporterId);
    out.reporterName = str(b?.reporterName, 150) || null;
    if (!out.reporterId && !out.reporterName) throw new ValidationError('Ghi tên người báo');
  }
  if (b?.reporterContact !== undefined) out.reporterContact = str(b.reporterContact, 150) || null;
  if (b?.reportedAt !== undefined) {
    out.reportedAt = parseLocal(b.reportedAt);
    if (!out.reportedAt) throw new ValidationError('Thời gian báo không hợp lệ');
    if (out.reportedAt > fmt(nowVn().plus({ minutes: 5 }))) throw new ValidationError('Thời gian báo không được sau hiện tại');
  }
  if (b?.resolution !== undefined) out.resolution = str(b.resolution, 4000) || null;
  if (!Object.keys(out).length && !allowEmpty) throw new ValidationError('Không có gì thay đổi');
  return out;
}

/* ============================ CÀI ĐẶT ============================ */

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ICONS = ['monitor', 'wifi', 'app', 'printer', 'cog', 'zap', 'droplets', 'wind', 'building', 'shield', 'truck', 'flame', 'wrench', 'sparkles', 'help'];

function normalizeTeam(b) {
  const name = str(b?.name, 100);
  if (!name) throw new ValidationError('Nhập tên nhóm');
  const members = [];
  const seen = new Set();
  for (const m of Array.isArray(b?.members) ? b.members : []) {
    const userId = idOrNull(m?.userId);
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    members.push({ userId, isLead: m?.isLead === true });
  }
  if (members.length > 200) throw new ValidationError('Tối đa 200 thành viên mỗi nhóm');
  return {
    name,
    description: str(b?.description, 500) || null,
    color: COLOR_RE.test(b?.color || '') ? b.color : null,
    sortOrder: Number.isInteger(b?.sortOrder) ? b.sortOrder : 0,
    isActive: b?.isActive !== false,
    members,
  };
}

function normalizeCategory(b) {
  const name = str(b?.name, 100);
  if (!name) throw new ValidationError('Nhập tên loại sự cố');
  return {
    name,
    icon: ICONS.includes(b?.icon) ? b.icon : 'help',
    color: COLOR_RE.test(b?.color || '') ? b.color : null,
    defaultTeamId: idOrNull(b?.defaultTeamId),
    sortOrder: Number.isInteger(b?.sortOrder) ? b.sortOrder : 0,
    isActive: b?.isActive !== false,
  };
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,49}$/;
function normalizeAsset(b) {
  const code = str(b?.code, 50).toUpperCase();
  if (!CODE_RE.test(code)) throw new ValidationError('Mã thiết bị: chữ, số, dấu - _ . / (không dấu cách, tối đa 50 ký tự)');
  const name = str(b?.name, 200);
  if (!name) throw new ValidationError('Nhập tên thiết bị');
  return {
    code,
    name,
    categoryId: idOrNull(b?.categoryId),
    location: str(b?.location, 200) || null,
    departmentId: idOrNull(b?.departmentId),
    teamId: idOrNull(b?.teamId),
    note: str(b?.note, 2000) || null,
    isActive: b?.isActive !== false,
  };
}

/* ============================ BẢN ĐỒ ============================ */
// Lưới ô như Excel: cols × rows (5…300). data = { cells: [[y, x, len, paint]], shapes: [{ id, kind, x, y, w, h, text, color, assetId }] }
// cells = các đoạn ô liền nhau cùng loại trên 1 dòng (nén). Frontend: pagesIncident/shared/mapModel.js (cùng danh sách PAINTS).
const PAINTS = ['wall', 'door', 'window', 'aisle', 'pillar', 'stairs', 'exit'];
const SHAPE_KINDS = ['zone', 'label', 'asset'];
const MAX_RUNS = 60000;
const MAX_SHAPES = 3000;
const MAX_MAP_JSON = 2000000;

const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** Thân lưu bản đồ → { name, description, cols, rows, sortOrder, data (chuỗi JSON), assetIds } */
function normalizeMap(b) {
  const name = str(b?.name, 100);
  if (!name) throw new ValidationError('Nhập tên bản đồ');
  const cols = Number(b?.cols);
  const rows = Number(b?.rows);
  if (!intIn(cols, 5, 300) || !intIn(rows, 5, 300)) throw new ValidationError('Kích thước bản đồ: 5–300 cột, 5–300 dòng');
  const inCells = Array.isArray(b?.data?.cells) ? b.data.cells : [];
  const inShapes = Array.isArray(b?.data?.shapes) ? b.data.shapes : [];
  if (inCells.length > MAX_RUNS) throw new ValidationError('Bản đồ quá nhiều ô tô màu');
  if (inShapes.length > MAX_SHAPES) throw new ValidationError(`Tối đa ${MAX_SHAPES} khu vực / chữ / thiết bị mỗi bản đồ`);
  const cells = [];
  for (const r of inCells) {
    if (!Array.isArray(r) || r.length !== 4) continue;
    const [y, x, len, paint] = r;
    if (!intIn(y, 0, rows - 1) || !intIn(x, 0, cols - 1) || !intIn(len, 1, cols - x) || !PAINTS.includes(paint)) continue; // ngoài khung → bỏ
    cells.push([y, x, len, paint]);
  }
  const shapes = [];
  const ids = new Set();
  const assetIds = new Set();
  for (const s of inShapes) {
    if (!s || !SHAPE_KINDS.includes(s.kind)) continue;
    const { x, y, w, h } = s;
    if (!intIn(x, 0, cols - 1) || !intIn(y, 0, rows - 1) || !intIn(w, 1, cols - x) || !intIn(h, 1, rows - y)) continue;
    let id = str(s.id, 20).replace(/[^A-Za-z0-9_-]/g, '');
    if (!id || ids.has(id)) id = `s${shapes.length}_${Math.random().toString(36).slice(2, 7)}`;
    ids.add(id);
    const out = { id, kind: s.kind, x, y, w, h };
    if (s.kind === 'asset') {
      const assetId = idOrNull(s.assetId);
      if (!assetId || assetIds.has(assetId)) continue; // 1 thiết bị chỉ đặt 1 chỗ trên 1 bản đồ
      assetIds.add(assetId);
      out.assetId = assetId;
    } else {
      out.text = str(s.text, 120);
      if (COLOR_RE.test(s.color || '')) out.color = s.color;
    }
    shapes.push(out);
  }
  const data = JSON.stringify({ cells, shapes });
  if (data.length > MAX_MAP_JSON) throw new ValidationError('Bản đồ quá lớn — chia thành nhiều bản đồ (theo tầng / khu)');
  return {
    name,
    description: str(b?.description, 500) || null,
    cols,
    rows,
    sortOrder: Number.isInteger(b?.sortOrder) ? b.sortOrder : 0,
    data,
    assetIds: [...assetIds],
  };
}

/**
 * Màu 1 thiết bị trên bản đồ: red = còn sự cố chưa xong (mới / đang xử lý / tạm dừng) · amber = đã xử lý, chờ người báo xác nhận
 * · green = không có sự cố · gray = ngừng sử dụng / không còn trong danh mục.
 * @param asset   { isActive } | undefined
 * @param tickets sự cố của thiết bị chưa hoàn tất [{ status }]
 */
function assetTone(asset, tickets = []) {
  if (!asset) return 'gray';
  if (tickets.some((t) => OPEN.includes(t.status))) return 'red';
  if (tickets.some((t) => t.status === 'resolved')) return 'amber';
  return asset.isActive ? 'green' : 'gray';
}

/* ============================ THÔNG BÁO ============================ */

const ACTION_TEXT = {
  create: 'báo sự cố mới',
  accept: 'đã nhận xử lý sự cố',
  assign: 'giao sự cố',
  pause: 'tạm dừng xử lý sự cố',
  resume: 'tiếp tục xử lý sự cố',
  resolve: 'đã xử lý xong sự cố',
  confirm: 'đã xác nhận sự cố hoàn tất',
  close: 'đã đóng sự cố',
  reopen: 'đã mở lại sự cố',
  cancel: 'đã huỷ sự cố',
  comment: 'bình luận sự cố',
  edit: 'đã sửa sự cố',
};

/**
 * Ai cần được báo sau 1 thao tác (trừ người làm).
 * @param t      sự cố SAU thao tác { reporterId, assigneeId }
 * @param kind   kind của sự kiện (applyAction().kind)
 * @param ctx    { actorId, prevAssigneeId, teamLeads: [userId] (trưởng nhóm, không có thì cả nhóm) }
 */
function notifyTargets(t, kind, { actorId, prevAssigneeId = null, teamLeads = [] } = {}) {
  let list = [];
  const reporter = t.reporterId ? [t.reporterId] : [];
  const handler = t.assigneeId ? [t.assigneeId] : [];
  switch (kind) {
    case 'create': list = t.assigneeId ? handler : teamLeads; break;
    case 'accept': case 'pause': case 'resume': case 'resolve': case 'close': list = reporter; break;
    case 'assign': list = [...handler, ...(t.assigneeId ? [] : teamLeads), ...reporter, prevAssigneeId]; break;
    case 'confirm': list = handler; break;
    case 'reopen': list = [...handler, ...reporter, ...(t.assigneeId ? [] : teamLeads)]; break;
    case 'cancel': list = [...reporter, ...handler]; break;
    case 'comment': list = [...reporter, ...handler]; break;
    default: list = [];
  }
  return ids(list).filter((id) => id !== actorId);
}

module.exports = {
  ValidationError,
  STATUSES, OPEN, IMPACTS, PRIORITIES, SOURCES, SLA_HOURS, IMPACT_PRIORITY, ICONS, ACTIONS, ACTION_TEXT,
  now, today, ids, idOrNull, parseLocal, dueAt, isOverdue, onTime, summarize,
  actorOf, canView, canHandle, isReporter, allowedActions, applyAction,
  normalizeTicket, normalizeEdit, normalizeTeam, normalizeCategory, normalizeAsset, notifyTargets,
  PAINTS, normalizeMap, assetTone,
};
