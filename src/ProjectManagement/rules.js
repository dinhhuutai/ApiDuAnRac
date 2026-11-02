// ProjectManagement/rules.js — Module 3 "Quản lý dự án": vai trò, trạng thái công việc, thao tác được phép, kiểm dữ liệu.
// Không truy cập DB — kiểm thử ở tools/pj-unit.js. Frontend có bản mô tả trạng thái/thao tác ở pagesProject/shared/meta.js.
//
// Vai trò trong 1 dự án (pj_Members.role): assigner (người giao việc) · assignee (người được giao việc).
// Admin module 3: tạo/sửa dự án + thành viên, xem mọi dự án và thao tác như người giao việc.
//
// Vòng đời công việc:
//   new ──question──► clarify ──answer──► new           người nhận chưa hiểu → hỏi lại; người giao trả lời
//   new/clarify ──accept(+hạn)──► doing                  người nhận xác nhận đã hiểu + cho hạn hoàn thành
//   doing/revise ──submit──► submitted                   nộp: chữ, tệp (Excel/Word/PDF/ảnh…), đường dẫn
//   submitted ──approve──► done  |  ──revise(+lý do)──► revise
//   (chưa xong) ──cancel──► cancelled ;  done/cancelled ──reopen──► doing (đã có hạn) | new
//   comment: mọi lúc, cả 2 phía (@nhắc tên → mentionTargets)
//
// Giao tuần tự (2026-11-02): trong 1 dự án, 1 người giao chỉ có 1 việc CHƯA XONG với 1 người nhận (blockingTask);
// giao việc bắt buộc có hạn mong muốn ≥ hôm nay (normalizeTask).
const { DateTime } = require('luxon');

class ValidationError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

const ROLES = ['assigner', 'assignee'];
const PROJECT_STATUSES = ['active', 'paused', 'done', 'archived'];
const TASK_STATUSES = ['new', 'clarify', 'doing', 'submitted', 'revise', 'done', 'cancelled'];
const OPEN = ['new', 'clarify', 'doing', 'submitted', 'revise'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINKS = 10;

const str = (v, max) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
const today = () => DateTime.now().setZone('Asia/Ho_Chi_Minh').toFormat('yyyy-MM-dd');

function isValidDate(s) {
  if (!DATE_RE.test(String(s || ''))) return false;
  const d = DateTime.fromISO(s);
  return d.isValid && d.year >= 2000 && d.year <= 2100;
}
const dateOrNull = (v, label) => {
  if (v === undefined || v === null || v === '') return null;
  if (!isValidDate(v)) throw new ValidationError(`${label} không hợp lệ`);
  return v;
};
const ids = (arr, max = 500) =>
  [...new Set((Array.isArray(arr) ? arr : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);

/** Quá hạn: đang làm / làm lại mà hạn xác nhận đã qua (ngày VN) */
const isOverdue = (t, now = today()) => !!t.dueDate && ['doing', 'revise'].includes(t.status) && t.dueDate < now;

/* ============================ DỰ ÁN ============================ */

/** Thân POST/PUT dự án (admin) → dữ liệu đã chuẩn hoá */
function normalizeProject(b) {
  const name = str(b?.name, 200);
  if (!name) throw new ValidationError('Chưa nhập tên dự án');
  const startDate = dateOrNull(b?.startDate, 'Ngày bắt đầu');
  const endDate = dateOrNull(b?.endDate, 'Ngày kết thúc');
  if (startDate && endDate && startDate > endDate) throw new ValidationError('Ngày bắt đầu sau ngày kết thúc');
  const members = [];
  const seen = new Set();
  for (const m of Array.isArray(b?.members) ? b.members : []) {
    const userId = Number(m?.userId);
    if (!Number.isInteger(userId) || userId <= 0 || seen.has(userId)) continue;
    if (!ROLES.includes(m?.role)) throw new ValidationError('Vai trò thành viên không hợp lệ');
    seen.add(userId);
    members.push({ userId, role: m.role });
  }
  if (members.length > 300) throw new ValidationError('Tối đa 300 thành viên mỗi dự án');
  if (!members.some((m) => m.role === 'assigner')) throw new ValidationError('Dự án cần ít nhất 1 người giao việc');
  return {
    name,
    code: str(b?.code, 30) || null,
    description: str(b?.description, 20000) || null,
    goals: str(b?.goals, 20000) || null,
    startDate,
    endDate,
    status: PROJECT_STATUSES.includes(b?.status) ? b.status : 'active',
    color: /^#[0-9a-fA-F]{6}$/.test(b?.color || '') ? b.color : null,
    members,
  };
}

/**
 * Vai trò của người xem trong 1 dự án.
 * @returns 'admin' | 'assigner' | 'assignee' | null (không được xem)
 */
function projectRole({ isAdmin, memberRole }) {
  if (memberRole === 'assigner') return 'assigner';
  if (isAdmin) return 'admin';
  if (memberRole === 'assignee') return 'assignee';
  return null;
}
const canAssign = (role) => role === 'admin' || role === 'assigner';

/* ============================ CÔNG VIỆC ============================ */

/**
 * Thân giao việc / sửa việc (người giao). Giao việc BẮT BUỘC có hạn mong muốn (mốc thời gian), không trước hôm nay;
 * sửa việc (partial) giữ hạn cũ nếu không gửi, gửi thì phải hợp lệ (không kiểm "trước hôm nay" — việc cũ có thể đã qua hạn).
 */
function normalizeTask(b, { partial = false } = {}) {
  const title = str(b?.title, 300);
  if (!title && !partial) throw new ValidationError('Chưa nhập tên công việc');
  const out = {};
  if (title) out.title = title;
  if (!partial || b?.description !== undefined) out.description = str(b?.description, 20000) || null;
  if (!partial || b?.expectedOutput !== undefined) out.expectedOutput = str(b?.expectedOutput, 2000) || null;
  if (!partial || b?.expectedDate !== undefined) {
    const d = dateOrNull(b?.expectedDate, 'Hạn hoàn thành');
    if (!d) throw new ValidationError('Chọn hạn hoàn thành mong muốn cho công việc');
    if (!partial && d < today()) throw new ValidationError('Hạn hoàn thành không được trước hôm nay');
    out.expectedDate = d;
  }
  if (!partial || b?.priority !== undefined) out.priority = b?.priority === 'high' ? 'high' : 'normal';
  if (!partial) {
    const assigneeId = Number(b?.assigneeId);
    if (!Number.isInteger(assigneeId) || assigneeId <= 0) throw new ValidationError('Chưa chọn người nhận việc');
    out.assigneeId = assigneeId;
  }
  return out;
}

/** Đường dẫn nộp kết quả: chỉ http(s), tối đa 10, bỏ trùng */
function normalizeLinks(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let s = str(raw, 1000);
    if (!s) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
    let u;
    try { u = new URL(s); } catch { throw new ValidationError(`Đường dẫn không hợp lệ: ${str(raw, 80)}`); }
    if (!['http:', 'https:'].includes(u.protocol)) throw new ValidationError('Chỉ nhận đường dẫn http(s)');
    if (!out.includes(u.href)) out.push(u.href);
  }
  if (out.length > MAX_LINKS) throw new ValidationError(`Tối đa ${MAX_LINKS} đường dẫn`);
  return out;
}

const ACTIONS = ['question', 'answer', 'accept', 'comment', 'submit', 'approve', 'revise', 'cancel', 'reopen'];

/**
 * Thao tác người xem được làm trên 1 công việc.
 * @param task  { status, assigneeId, assignerId }
 * @param actor { userId, role } — role: vai trò trong dự án (projectRole)
 */
function allowedActions(task, actor) {
  const s = task.status;
  const isAssignee = task.assigneeId === actor.userId;
  const assigner = canAssign(actor.role);
  const a = new Set();
  if (!isAssignee && !assigner) return [];
  a.add('comment');
  if (isAssignee) {
    if (s === 'new' || s === 'clarify') { a.add('question'); a.add('accept'); }
    if (s === 'doing' || s === 'revise') a.add('submit');
  }
  if (assigner) {
    if (s === 'clarify') a.add('answer');
    if (s === 'submitted') { a.add('approve'); a.add('revise'); }
    if (OPEN.includes(s)) a.add('cancel');
    if (s === 'done' || s === 'cancelled') a.add('reopen');
    a.add('edit');
  }
  return ACTIONS.concat('edit').filter((x) => a.has(x));
}

/**
 * Kiểm + tính kết quả 1 thao tác.
 * @param task   { status, dueDate }
 * @param action tên thao tác
 * @param input  { body, dueDate, links, fileCount }
 * @returns { status, dueDate?, kind, body, links, stamp: 'acceptedAt'|'submittedAt'|'doneAt'|null }
 */
function applyAction(task, action, input = {}) {
  const body = str(input.body, 4000) || null;
  const links = action === 'submit' || action === 'comment' ? normalizeLinks(input.links) : [];
  const files = Number(input.fileCount) || 0;
  const r = { status: task.status, kind: action, body, links, stamp: null };
  switch (action) {
    case 'question':
      if (!body && !files) throw new ValidationError('Nhập điều bạn chưa rõ để hỏi lại người giao việc');
      r.status = 'clarify';
      break;
    case 'answer':
      if (!body && !files) throw new ValidationError('Nhập nội dung trả lời');
      r.status = 'new'; // trả lời xong → người nhận xác nhận lại
      break;
    case 'accept': {
      const due = input.dueDate;
      if (!isValidDate(due)) throw new ValidationError('Chọn hạn hoàn thành');
      if (due < today()) throw new ValidationError('Hạn hoàn thành không được trước hôm nay');
      r.status = 'doing';
      r.dueDate = due;
      r.stamp = 'acceptedAt';
      break;
    }
    case 'submit':
      if (!body && !files && !links.length) throw new ValidationError('Nộp kết quả cần ít nhất nội dung, tệp hoặc đường dẫn');
      r.status = 'submitted';
      r.stamp = 'submittedAt';
      break;
    case 'approve':
      r.status = 'done';
      r.stamp = 'doneAt';
      break;
    case 'revise':
      if (!body) throw new ValidationError('Ghi rõ cần làm lại / bổ sung gì');
      r.status = 'revise';
      break;
    case 'cancel':
      if (!body) throw new ValidationError('Ghi lý do huỷ công việc');
      r.status = 'cancelled';
      break;
    case 'reopen':
      r.status = task.dueDate ? 'doing' : 'new';
      break;
    case 'comment':
      if (!body && !files && !links.length) throw new ValidationError('Bình luận đang trống');
      break;
    default:
      throw new ValidationError('Thao tác không hợp lệ');
  }
  return r;
}

/** Ai cần được báo sau thao tác (trừ người làm) */
function notifyTargets(task, action, actorId) {
  const toAssignee = ['answer', 'approve', 'revise', 'cancel', 'reopen', 'edit'];
  const toAssigner = ['question', 'accept', 'submit'];
  let list = [];
  if (toAssignee.includes(action)) list = [task.assigneeId];
  else if (toAssigner.includes(action)) list = [task.assignerId];
  else if (action === 'comment') list = [task.assigneeId, task.assignerId];
  return [...new Set(list)].filter((id) => id && id !== actorId);
}

/* ============================ GIAO TUẦN TỰ ============================ */
// 1 người giao → 1 người nhận (trong 1 dự án): người nhận phải xong việc trước (duyệt hoàn thành hoặc huỷ)
// thì người giao này mới giao được việc tiếp theo. Người giao khác trong dự án vẫn giao được (luồng riêng của họ).

/** Việc chưa xong đang chặn giao tiếp (task khác `exceptTaskId`), hoặc null */
function blockingTask(tasks, { projectId, assignerId, assigneeId, exceptTaskId = null }) {
  return (tasks || []).find((t) => t.projectId === projectId && t.assignerId === assignerId && t.assigneeId === assigneeId
    && t.taskId !== exceptTaskId && OPEN.includes(t.status) && !t.isDeleted) || null;
}
const STATUS_TEXT = { new: 'chờ xác nhận', clarify: 'đang hỏi lại', doing: 'đang làm', submitted: 'đã nộp, chờ bạn duyệt', revise: 'đang làm lại' };
function busyMessage(t, assigneeName = 'Người này') {
  return `${assigneeName} còn việc "${t.title}" (${STATUS_TEXT[t.status] || t.status}) bạn giao chưa xong — duyệt hoàn thành hoặc huỷ việc đó rồi mới giao việc tiếp theo`;
}

/* ============================ THÔNG TIN CHUNG / TRÒ CHUYỆN ============================ */

/** Bài "Thông tin chung" của dự án: tiêu đề và/hoặc nội dung và/hoặc tệp */
function normalizePost(b, { fileCount = 0 } = {}) {
  const title = str(b?.title, 300) || null;
  const body = str(b?.body, 20000) || null;
  if (!title && !body && !fileCount) throw new ValidationError('Nhập nội dung hoặc đính kèm tệp');
  return { title, body, isPinned: b?.isPinned === true };
}

/** Tin nhắn trò chuyện dự án */
function normalizeMessage(b, { fileCount = 0 } = {}) {
  const body = str(b?.body, 4000) || null;
  if (!body && !fileCount) throw new ValidationError('Tin nhắn đang trống');
  const replyToId = Number(b?.replyToId);
  return { body, replyToId: Number.isInteger(replyToId) && replyToId > 0 ? replyToId : null };
}

/** Người được @nhắc hợp lệ: thuộc danh sách được xem (allowedIds), không phải chính người viết, tối đa 30 */
function mentionTargets(mentionIds, allowedIds, actorId) {
  const allowed = new Set(ids(allowedIds, 5000));
  return ids(mentionIds, 30).filter((id) => allowed.has(id) && id !== actorId);
}

const ACTION_TEXT = {
  assign: 'giao việc cho bạn',
  question: 'hỏi lại về công việc',
  answer: 'đã trả lời câu hỏi của bạn',
  accept: 'đã xác nhận công việc',
  comment: 'bình luận công việc',
  submit: 'đã nộp kết quả',
  approve: 'đã duyệt hoàn thành',
  revise: 'yêu cầu làm lại',
  cancel: 'đã huỷ công việc',
  reopen: 'đã mở lại công việc',
  edit: 'đã sửa nội dung công việc',
};

module.exports = {
  ValidationError,
  ROLES,
  PROJECT_STATUSES,
  TASK_STATUSES,
  OPEN,
  ACTIONS,
  ACTION_TEXT,
  today,
  isValidDate,
  isOverdue,
  ids,
  normalizeProject,
  projectRole,
  canAssign,
  normalizeTask,
  normalizeLinks,
  allowedActions,
  applyAction,
  notifyTargets,
  blockingTask,
  busyMessage,
  normalizePost,
  normalizeMessage,
  mentionTargets,
};
