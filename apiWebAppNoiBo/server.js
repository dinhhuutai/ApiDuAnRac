// Máy chủ tệp của web nội bộ khi chạy Docker (container noibo-files). Dùng lại đúng 2 router đang chạy trên
// API server bk (cổng 5000) nên API NOIBO không phải đổi gì, chỉ trỏ RQ_FILE_SERVER_URL sang đây.
// Express lấy từ node_modules của ApiDuAnRac. Không mở cổng ra ngoài: chỉ noibo-api trong mạng Docker gọi được.
const express = require('express');

const app = express();
app.get('/health', (req, res) => res.send('OK'));
app.use('/api/server/backup/quan-ly-yeu-cau', require('./src/QuanLyYeuCau/api'));
app.use('/api/server/backup/quan-ly-su-co', require('./src/QuanLySuCo/api'));

const port = Number(process.env.PORT || 5000);
const server = app.listen(port, '0.0.0.0', () => console.log(`📁 Máy chủ tệp chạy cổng ${port}`));
server.requestTimeout = 30 * 60 * 1000;
