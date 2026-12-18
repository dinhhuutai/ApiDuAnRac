#!/usr/bin/env bash
# Sao lưu DB + ảnh / tệp trên VPS vào deploy/sao-luu/, giữ 14 bản mỗi loại.
# Hẹn giờ 3h sáng (crontab -e):  0 3 * * * /opt/noibo/backend/deploy/sao-luu.sh >> /opt/noibo/backend/deploy/sao-luu/sao-luu.log 2>&1
set -euo pipefail
cd "$(dirname "$0")"
. ./chung.sh
umask 077
LUC=$(date +%Y%m%d_%H%M)

TEN="NOIBO_$LUC.bak"
sql >/dev/null <<SQL
BACKUP DATABASE [$DB] TO DISK = '/sao-luu/$TEN' WITH INIT, CHECKSUM, COPY_ONLY;
GO
RESTORE VERIFYONLY FROM DISK = '/sao-luu/$TEN' WITH CHECKSUM;
GO
SQL
gzip -f "sao-luu/$TEN"

# --ignore-failed-read: tệp đang được tải lên dở không làm hỏng cả lượt sao lưu
docker compose exec -T noibo-api   tar -C /data --ignore-failed-read -czf - uploads > "sao-luu/uploads_$LUC.tar.gz.dang"
mv "sao-luu/uploads_$LUC.tar.gz.dang" "sao-luu/uploads_$LUC.tar.gz"
docker compose exec -T noibo-files tar -C /data --ignore-failed-read -czf - files   > "sao-luu/files_$LUC.tar.gz.dang"
mv "sao-luu/files_$LUC.tar.gz.dang" "sao-luu/files_$LUC.tar.gz"

for m in 'NOIBO_*.bak.gz' 'uploads_*.tar.gz' 'files_*.tar.gz'; do
  find sao-luu -maxdepth 1 -name "$m" -printf '%T@ %p\n' | sort -rn | tail -n +15 | cut -d' ' -f2- | xargs -r rm -f
done
echo "$(date '+%F %T') đã sao lưu: $(du -h "sao-luu/$TEN.gz" "sao-luu/uploads_$LUC.tar.gz" "sao-luu/files_$LUC.tar.gz" | tr '\t\n' '  ')"
