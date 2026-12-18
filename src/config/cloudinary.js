const { v2: cloudinary } = require("cloudinary");

// Khoá nằm trong .env. Bản thử để TRỐNG: tải ảnh lên / xoá ảnh đều báo lỗi → không đụng ảnh thật trên Cloudinary.
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

module.exports = { cloudinary };
