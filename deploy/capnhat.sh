#!/usr/bin/env bash
# Lấy code mới + build + khởi động lại web nội bộ. Chỉ đụng các container noibo-*, không đụng MES.
#   ./capnhat.sh                 lấy code mới của 2 repo rồi build
#   ./capnhat.sh --khong-pull    chỉ build lại
set -euo pipefail
cd "$(dirname "$0")"
GOC=$(realpath ../..)
if [ "${1:-}" != "--khong-pull" ]; then
  echo "== Lấy code mới =="
  git -C "$GOC/backend" pull --ff-only
  git -C "$GOC/frontend" pull --ff-only
fi
docker network inspect proxy >/dev/null 2>&1 || { echo "Chưa có mạng proxy. Chạy: docker network create proxy"; exit 1; }

# Build lần lượt để không chiếm hết CPU / RAM của MES
echo "== Build API =="; docker compose build noibo-api
echo "== Build giao diện (5–10 phút) =="; docker compose build noibo-web
echo "== Khởi động =="; docker compose up -d --no-build

echo "== Chờ API =="
for _ in $(seq 1 40); do
  if [ "$(docker inspect -f '{{.State.Health.Status}}' noibo-api 2>/dev/null)" = healthy ]; then
    docker compose ps
    docker image prune -f --filter label=du-an=noibo >/dev/null     # chỉ image cũ của NOIBO
    echo "OK — web nội bộ đã chạy."; exit 0
  fi
  sleep 3
done
echo "!! API chưa lên sau 2 phút. Xem: docker compose logs --tail=100 noibo-api"; exit 1
