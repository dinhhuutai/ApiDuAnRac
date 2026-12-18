#!/usr/bin/env bash
# NẠP FILE .bak VÀO DB sohoaTHLA CỦA WEB NỘI BỘ TRÊN VPS (ghi đè DB đang có trong noibo-db). Không đụng máy cũ, không đụng MES.
#   ./khoi-phuc-db.sh thu  sao-luu/<file>.bak    bản thử: xoá thêm địa chỉ nhận thông báo của nhân viên
#   ./khoi-phuc-db.sh that sao-luu/<file>.bak    ngày chuyển
set -euo pipefail
cd "$(dirname "$0")"
. ./chung.sh
CHE_DO="${1:-}"; FILE="${2:-}"
if [[ "$CHE_DO" != thu && "$CHE_DO" != that ]] || [ ! -f "$FILE" ]; then echo "Cách dùng: $0 thu|that sao-luu/<file>.bak"; exit 1; fi
TEN=$(basename "$FILE")
[[ "$TEN" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Tên file chỉ được có chữ không dấu, số, . _ -"; exit 1; }
[ "$(realpath "$FILE")" = "$(realpath sao-luu)/$TEN" ] || { echo "Phải để file trong thư mục sao-luu/"; exit 1; }
[ "$(doc_env .env NOIBO_CHE_DO)" = "$CHE_DO" ] || { echo "Dừng: NOIBO_CHE_DO trong .env khác '$CHE_DO'."; exit 1; }
if [ "$CHE_DO" = thu ] && ! { grep -q '^PUSH_ENABLED=false' noibo.env && grep -q '^MAIL_ENABLED=false' noibo.env; }; then
  echo "Dừng: bản thử phải có PUSH_ENABLED=false và MAIL_ENABLED=false trong noibo.env"; exit 1
fi
MK=$(doc_env noibo.env SQL_PASSWORD)
[[ "$MK" =~ ^[A-Za-z0-9-]{12,}$ ]] || { echo "SQL_PASSWORD trong noibo.env không hợp lệ (chỉ chữ, số, dấu -)"; exit 1; }

read -r -p "Sẽ GHI ĐÈ DB $DB trong noibo-db bằng $TEN (chế độ $CHE_DO). Gõ CO để tiếp tục: " XN
[ "$XN" = CO ] || { echo "Đã hủy."; exit 1; }

echo "== Dừng API web nội bộ =="; docker compose stop noibo-api 2>/dev/null || true
echo "== Chờ SQL Server =="; cho_db
chmod a+r "$FILE"

echo "== Nạp dữ liệu =="
sql <<SQL
IF DB_ID('$DB') IS NOT NULL ALTER DATABASE [$DB] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
GO
RESTORE DATABASE [$DB] FROM DISK = '/sao-luu/$TEN'
  WITH MOVE 'sohoaTHLA' TO '/var/opt/mssql/data/sohoaTHLA.mdf', MOVE 'sohoaTHLA_log' TO '/var/opt/mssql/data/sohoaTHLA_log.ldf',
  REPLACE, STATS = 25;
GO
ALTER DATABASE [$DB] SET MULTI_USER;
ALTER DATABASE [$DB] SET RECOVERY SIMPLE;
ALTER AUTHORIZATION ON DATABASE::[$DB] TO sa;
GO
SQL

echo "== Tài khoản noibo_app cho API (không dùng sa) =="
sql >/dev/null <<SQL
IF SUSER_ID('noibo_app') IS NULL CREATE LOGIN noibo_app WITH PASSWORD = '$MK', CHECK_POLICY = OFF;
ELSE ALTER LOGIN noibo_app WITH PASSWORD = '$MK';
GO
USE [$DB];
IF USER_ID('noibo_app') IS NULL CREATE USER noibo_app FOR LOGIN noibo_app; ELSE ALTER USER noibo_app WITH LOGIN = noibo_app;
ALTER ROLE db_owner ADD MEMBER noibo_app;
IF OBJECT_ID('dbo.RefreshTokens') IS NOT NULL DELETE FROM dbo.RefreshTokens;
GO
SQL

if [ "$CHE_DO" = thu ]; then
  echo "== Bản thử: xoá địa chỉ nhận thông báo =="
  sql >/dev/null <<SQL
USE [$DB];
IF OBJECT_ID('dbo.push_subscriptions') IS NOT NULL DELETE FROM dbo.push_subscriptions;
GO
SQL
fi

echo "== Kiểm dữ liệu =="
sql <<SQL
DBCC CHECKDB ([$DB]) WITH NO_INFOMSGS;
GO
SQL
bash ./dem-du-lieu.sh
if docker image inspect noibo-api:latest >/dev/null 2>&1; then echo "== Khởi động API =="; docker compose up -d --no-build noibo-api; fi
echo "XONG."
