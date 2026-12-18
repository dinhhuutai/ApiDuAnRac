#!/usr/bin/env bash
# In số dòng các bảng chính trên VPS
set -euo pipefail
cd "$(dirname "$0")"
. ./chung.sh
sql -d "$DB" < dem-du-lieu.sql
