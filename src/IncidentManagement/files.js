// IncidentManagement/files.js — kho tệp RIÊNG của module 19 "Quản lý sự cố" (2026-11-30, người dùng yêu cầu tách khỏi
// module 18): ảnh / tệp sự cố lưu ở server bk D:\THLA\QuanLySuCo (router quan-ly-su-co — bản để chép:
// ApiDuAnRac/apiWebAppNoiBo/src/QuanLySuCo/api.js), xem qua /api/sc/f.
//
// SC_FILE_SERVER_URL = gốc router đó; không đặt thì lấy RQ_FILE_SERVER_URL đổi đuôi quan-ly-yeu-cau → quan-ly-su-co
// (cùng máy, cùng cổng 5000, cùng khoá RQ_FILE_SECRET — production không phải thêm biến .env).
//
// Tệp sự cố tải lên TRƯỚC khi tách nằm ở D:\THLA\QuanLyYeuCau → kho module 18 là "kho cũ" (legacy):
//   xem tệp không thấy ở QuanLySuCo → tự tìm ở QuanLyYeuCau (tools/sc-move-files.ps1 chuyển tệp cũ sang cho gọn);
//   server bk chưa cài router quan-ly-su-co → tạm tải lên QuanLyYeuCau như trước (không gián đoạn báo sự cố).
const { createStore, ...rqStore } = require('../RequestManagement/files');

function serverUrl() {
  const own = String(process.env.SC_FILE_SERVER_URL || '').trim();
  if (own) return own;
  const rq = String(process.env.RQ_FILE_SERVER_URL || '').trim().replace(/\/+$/, '');
  return /\/quan-ly-yeu-cau$/.test(rq) ? rq.replace(/\/quan-ly-yeu-cau$/, '/quan-ly-su-co') : '';
}

module.exports = createStore({
  tag: 'sc',
  serverUrl,
  viewPath: '/api/sc/f',
  folder: 'D:\\THLA\\QuanLySuCo',
  routerFile: 'QuanLySuCo/api.js',
  legacy: rqStore,
});
