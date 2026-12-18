// src/middleware/uploadMiddleware.js
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Cùng thư mục với app.use('/uploads', express.static(UPLOAD_ROOT)) trong index.js — trước đây lưu ở uploads/ của code nên ảnh không mở được
const uploadDir = process.env.UPLOAD_ROOT || path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    cb(null, Date.now() + '-' + file.originalname);
  }
});

const upload = multer({ storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // tối đa 5MB mỗi file
  }
}); // ⬅️ đây là object có .array()

module.exports = upload;
