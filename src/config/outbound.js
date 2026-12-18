// config/outbound.js — công tắc gửi dữ liệu RA NGOÀI (thông báo đẩy, email).
// Bản thử chạy bằng dữ liệu sao của bản thật nên có địa chỉ thông báo / email của nhân viên thật → phải tắt:
//   PUSH_ENABLED=false   không gửi Web Push (mọi module)
//   MAIL_ENABLED=false   không gửi email (hòm thư góp ý)
// Không đặt = bật (như trước).
const webpush = require('web-push');

const isOff = (v) => /^(0|false|off|no)$/i.test(String(v || '').trim());
const PUSH_ENABLED = !isOff(process.env.PUSH_ENABLED);
const MAIL_ENABLED = !isOff(process.env.MAIL_ENABLED);

if (!PUSH_ENABLED) {
  // Mọi nơi đều gọi webpush.sendNotification(...) trên cùng 1 module → thay ở đây là chặn hết
  webpush.sendNotification = async () => ({ statusCode: 201, body: '', headers: {} });
  // index.js bắt buộc có khoá VAPID hợp lệ lúc khởi động — bản thử không cần khoá thật
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
    const k = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = k.publicKey;
    process.env.VAPID_PRIVATE_KEY = k.privateKey;
  }
  process.env.VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:thu@example.com';
}
console.log(`[gửi ra ngoài] thông báo đẩy: ${PUSH_ENABLED ? 'BẬT' : 'TẮT'} · email: ${MAIL_ENABLED ? 'BẬT' : 'TẮT'}`);

module.exports = { PUSH_ENABLED, MAIL_ENABLED };
