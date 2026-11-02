// ProjectManagement/dashboard.js — tính số liệu dashboard công việc từ danh sách việc (KHÔNG truy cập DB).
// Dùng ở GET /api/pj/dashboard (insights.js), API giả của tools/e2e-project.js và unit test tools/pj-unit.js.
//
// Đầu vào: việc người xem được thấy (không có việc đã xoá), mỗi việc:
//   { taskId, projectId, projectName, projectColor, title, status, priority, assigneeId, assigneeName,
//     dueDate 'YYYY-MM-DD'|null, createdAt / acceptedAt / submittedAt / doneAt 'YYYY-MM-DDTHH:mm:ss' (giờ VN)|null }
// Kỳ: `days` ngày gần nhất tính tới hôm nay (giờ VN) — dùng cho "giao mới / hoàn thành / đúng hạn trong kỳ".
const { DateTime } = require('luxon');
const P = require('./rules');

const ZONE = 'Asia/Ho_Chi_Minh';
const day = (s) => (s ? String(s).slice(0, 10) : null);
const OPEN_ORDER = ['new', 'clarify', 'doing', 'revise', 'submitted'];

/** Đúng hạn: lần nộp cuối (chưa có thì lúc duyệt) không sau hạn đã xác nhận. Không có hạn → null (không tính). */
function onTime(t) {
  if (!t.dueDate) return null;
  const at = day(t.submittedAt || t.doneAt);
  return at ? at <= t.dueDate : null;
}
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const daysBetween = (a, b) => (a && b ? (Date.parse(`${b}Z`) - Date.parse(`${a}Z`)) / 86400000 : null);

/** Thứ Hai của tuần chứa ngày ymd */
const weekStart = (ymd) => DateTime.fromISO(ymd, { zone: ZONE }).startOf('week').toFormat('yyyy-MM-dd');

/**
 * @param tasks danh sách việc (xem trên)
 * @param opt   { today?: 'YYYY-MM-DD', days?: số ngày của kỳ (mặc định 30), weeks?: số tuần biểu đồ (mặc định 12) }
 */
function summarize(tasks, opt = {}) {
  const today = opt.today || P.today();
  const days = Math.min(366, Math.max(1, Number(opt.days) || 30));
  const weeks = Math.min(26, Math.max(4, Number(opt.weeks) || 12));
  const from = DateTime.fromISO(today, { zone: ZONE }).minus({ days: days - 1 }).toFormat('yyyy-MM-dd');
  const soon = DateTime.fromISO(today, { zone: ZONE }).plus({ days: 7 }).toFormat('yyyy-MM-dd');
  const inPeriod = (s) => !!s && day(s) >= from && day(s) <= today;
  const list = (tasks || []).filter((t) => t && t.status);
  const open = list.filter((t) => P.OPEN.includes(t.status));
  const overdue = open.filter((t) => P.isOverdue(t, today));
  const done = list.filter((t) => t.status === 'done');
  const donePeriod = done.filter((t) => inPeriod(t.doneAt));
  const judged = donePeriod.map(onTime).filter((x) => x !== null);
  const durations = donePeriod.map((t) => daysBetween(t.createdAt, t.doneAt)).filter((x) => x !== null && x >= 0);

  const kpi = {
    open: open.length,
    pendingAccept: open.filter((t) => t.status === 'new' || t.status === 'clarify').length,
    doing: open.filter((t) => t.status === 'doing' || t.status === 'revise').length,
    waitingReview: open.filter((t) => t.status === 'submitted').length,
    overdue: overdue.length,
    dueSoon: open.filter((t) => ['doing', 'revise'].includes(t.status) && t.dueDate && t.dueDate >= today && t.dueDate <= soon).length,
    createdInPeriod: list.filter((t) => inPeriod(t.createdAt)).length,
    doneInPeriod: donePeriod.length,
    onTimeRate: pct(judged.filter(Boolean).length, judged.length),
    avgDays: durations.length ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10 : null,
  };

  const byStatus = OPEN_ORDER.map((status) => ({ status, n: open.filter((t) => t.status === status).length }));

  // biểu đồ theo tuần: giao mới (createdAt) và hoàn thành (doneAt)
  const lastWeek = weekStart(today);
  const weekly = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const w = DateTime.fromISO(lastWeek, { zone: ZONE }).minus({ weeks: i });
    const ws = w.toFormat('yyyy-MM-dd');
    const we = w.plus({ days: 6 }).toFormat('yyyy-MM-dd');
    const inW = (s) => !!s && day(s) >= ws && day(s) <= we;
    weekly.push({ week: ws, label: w.toFormat('dd/MM'), created: list.filter((t) => inW(t.createdAt)).length, done: done.filter((t) => inW(t.doneAt)).length });
  }

  const group = (keyOf) => {
    const m = new Map();
    for (const t of list) {
      const k = keyOf(t);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(t);
    }
    return m;
  };
  const rank = { submitted: 0, clarify: 1, revise: 2, doing: 3, new: 4 };
  const current = (ts) => {
    const o = ts.filter((t) => P.OPEN.includes(t.status))
      .sort((a, b) => (P.isOverdue(b, today) - P.isOverdue(a, today)) || (rank[a.status] - rank[b.status]) || String(a.dueDate || '9').localeCompare(String(b.dueDate || '9')));
    return o[0] ? { taskId: o[0].taskId, title: o[0].title, status: o[0].status, projectId: o[0].projectId, projectName: o[0].projectName, dueDate: o[0].dueDate, overdue: P.isOverdue(o[0], today) } : null;
  };

  const byProject = [...group((t) => t.projectId).values()].map((ts) => {
    const live = ts.filter((t) => t.status !== 'cancelled');
    const d = ts.filter((t) => t.status === 'done').length;
    return {
      projectId: ts[0].projectId, name: ts[0].projectName, color: ts[0].projectColor || null,
      total: live.length, open: ts.filter((t) => P.OPEN.includes(t.status)).length,
      overdue: ts.filter((t) => P.isOverdue(t, today)).length, done: d, progress: pct(d, live.length) ?? 0,
    };
  }).sort((a, b) => b.open - a.open || b.total - a.total || String(a.name).localeCompare(String(b.name), 'vi'));

  const byPerson = [...group((t) => t.assigneeId).values()].map((ts) => {
    const dp = ts.filter((t) => t.status === 'done' && inPeriod(t.doneAt));
    const j = dp.map(onTime).filter((x) => x !== null);
    return {
      userId: ts[0].assigneeId, name: ts[0].assigneeName,
      open: ts.filter((t) => P.OPEN.includes(t.status)).length,
      doing: ts.filter((t) => t.status === 'doing' || t.status === 'revise').length,
      overdue: ts.filter((t) => P.isOverdue(t, today)).length,
      doneInPeriod: dp.length, onTimeRate: pct(j.filter(Boolean).length, j.length),
      current: current(ts),
    };
  }).sort((a, b) => b.overdue - a.overdue || b.open - a.open || String(a.name).localeCompare(String(b.name), 'vi'));

  const brief = (t) => ({ taskId: t.taskId, title: t.title, status: t.status, priority: t.priority, dueDate: t.dueDate,
    projectId: t.projectId, projectName: t.projectName, projectColor: t.projectColor || null, assigneeId: t.assigneeId, assigneeName: t.assigneeName });
  const byDue = (a, b) => String(a.dueDate).localeCompare(String(b.dueDate));
  return {
    today, from, days,
    kpi, byStatus, weekly, byProject, byPerson,
    overdueList: overdue.sort(byDue).slice(0, 15).map(brief),
    upcoming: open.filter((t) => ['doing', 'revise'].includes(t.status) && t.dueDate && t.dueDate >= today && t.dueDate <= soon).sort(byDue).slice(0, 15).map(brief),
  };
}

/* ------------------------------ Báo cáo (góp ý 2026-11-02) ------------------------------ */

const BOTTLENECK_HOURS = 24;

/**
 * Tổng việc · Còn mở · Đã đóng (hoàn thành + huỷ, huỷ nêu lý do) · Quá hạn · Tỷ lệ đã đóng + danh sách việc nghẽn.
 *
 * Việc nghẽn = việc còn mở mà quá hạn, hoặc đang chờ 1 người xử lý (xác nhận, trả lời, duyệt, làm lại) từ
 * BOTTLENECK_HOURS giờ trở lên. Việc đang làm chưa tới hạn không tính — người nhận đang làm bình thường.
 * Thời gian chờ tính từ lần đổi trạng thái cuối (t.waitSince; bình luận không tính là có tiến triển).
 *
 * @param tasks như summarize, thêm waitSince 'YYYY-MM-DDTHH:mm:ss' và cancelReason
 * @param opt   { today?, now?: 'YYYY-MM-DDTHH:mm:ss' giờ VN, hours? }
 */
function report(tasks, opt = {}) {
  const nowDt = DateTime.now().setZone(ZONE);
  const today = opt.today || P.today();
  const now = opt.now || nowDt.toFormat("yyyy-MM-dd'T'HH:mm:ss");
  const minMs = (opt.hours ?? BOTTLENECK_HOURS) * 3600e3;
  const list = (tasks || []).filter((t) => t && t.status);
  const open = list.filter((t) => P.OPEN.includes(t.status));
  const done = list.filter((t) => t.status === 'done').length;
  const cancelled = list.filter((t) => t.status === 'cancelled');
  const closed = done + cancelled.length;
  const waitMs = (t) => {
    const since = t.waitSince || t.lastActivityAt || t.createdAt;
    return since ? Math.max(0, Date.parse(`${now}Z`) - Date.parse(`${since}Z`)) : 0;
  };
  const bottlenecks = open
    .map((t) => ({ t, ms: waitMs(t), overdue: P.isOverdue(t, today) }))
    .filter((x) => x.overdue || (x.t.status !== 'doing' && x.ms >= minMs))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 100)
    .map(({ t, ms, overdue }) => ({
      taskId: t.taskId, title: t.title, status: t.status, overdue, dueDate: t.dueDate, waitMs: ms, waitSince: t.waitSince || null,
      assigneeId: t.assigneeId, assigneeName: t.assigneeName, assignerName: t.assignerName, projectId: t.projectId, projectName: t.projectName,
    }));
  return {
    today,
    bottleneckHours: opt.hours ?? BOTTLENECK_HOURS,
    kpi: {
      total: list.length,
      open: open.length,
      closed,
      done,
      cancelled: cancelled.length,
      overdue: open.filter((t) => P.isOverdue(t, today)).length,
      closedRate: list.length ? Math.round((closed / list.length) * 100) : null,
    },
    bottlenecks,
    cancelledList: cancelled
      .sort((a, b) => String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || '')))
      .slice(0, 50)
      .map((t) => ({ taskId: t.taskId, title: t.title, reason: t.cancelReason || null, assigneeName: t.assigneeName, projectName: t.projectName })),
  };
}

module.exports = { summarize, report, onTime, weekStart };
