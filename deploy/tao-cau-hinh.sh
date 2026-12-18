#!/usr/bin/env bash
# Tạo .env + noibo.env với mật khẩu / khoá ngẫu nhiên. Không in mật khẩu ra màn hình.
#   ./tao-cau-hinh.sh thu     bản thử: tạo .env và noibo.env
#   ./tao-cau-hinh.sh that    ngày chuyển: tạo noibo.env.that (chưa dùng ngay), giữ nguyên mật khẩu SQL đang có
set -euo pipefail
cd "$(dirname "$0")"
umask 077
CHE_DO="${1:-}"
ngau_nhien() { openssl rand -hex "$1"; }
# SQL Server bắt buộc mật khẩu có chữ hoa, chữ thường, số
mk_sql() { echo "Nb1-$(openssl rand -hex 16)"; }

case "$CHE_DO" in
  thu)
    for f in .env noibo.env; do [ ! -e "$f" ] || { echo "Đã có $f — không ghi đè. Không cần chạy lại."; exit 1; }; done
    mkdir -p sao-luu && chown 10001:0 sao-luu && chmod 770 sao-luu      # 10001 = user mssql trong container
    sed -e "s|@CHE_DO@|thu|" -e "s|@MK_SA@|$(mk_sql)|" -e "s|@KHOA_TEP@|$(ngau_nhien 32)|" \
        -e "s|@API_URL@|https://api-noibo-test.thuanhunglongan.com|" env.mau > .env
    sed -e "s|@MK_APP@|$(mk_sql)|" -e "s|@JWT_1@|$(ngau_nhien 48)|" -e "s|@JWT_2@|$(ngau_nhien 48)|" noibo.env.thu.mau > noibo.env
    echo "OK — đã tạo .env và noibo.env (bản thử)" ;;
  that)
    [ -f noibo.env ] || { echo "Chưa có noibo.env"; exit 1; }
    [ ! -e noibo.env.that ] || { echo "Đã có noibo.env.that — không ghi đè."; exit 1; }
    MK=$(sed -nE 's/^SQL_PASSWORD=(.*)$/\1/p' noibo.env)
    sed -e "s|@MK_APP@|$MK|" -e "s|@JWT_1@|$(ngau_nhien 48)|" -e "s|@JWT_2@|$(ngau_nhien 48)|" noibo.env.that.mau > noibo.env.that
    echo "OK — đã tạo noibo.env.that. Điền các dòng DIEN_VAO:  nano noibo.env.that" ;;
  *) echo "Cách dùng: $0 thu|that"; exit 1 ;;
esac
