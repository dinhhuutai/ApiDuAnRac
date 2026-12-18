# Hàm dùng chung cho các script (không chạy trực tiếp)
DB=sohoaTHLA
doc_env() { sed -nE "s/^$2=(.*)$/\1/p" "$1" | tail -1; }
# Chạy SQL bằng sa trong container. Câu lệnh đưa qua stdin. -b: lỗi thì dừng, -I: QUOTED_IDENTIFIER ON (bảng có index lọc cần)
sql() {
  docker compose exec -T noibo-db bash -c \
    'SQLCMDPASSWORD="$MSSQL_SA_PASSWORD" exec /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -b -I -W -i /dev/stdin "$@"' _ "$@"
}
cho_db() {
  docker compose up -d noibo-db
  for _ in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' noibo-db 2>/dev/null)" = "healthy" ] && return 0
    sleep 3
  done
  echo "!! SQL Server chưa sẵn sàng sau 3 phút. Xem: docker compose logs --tail=50 noibo-db"; return 1
}
