# Giao diện web nội bộ: build React rồi phục vụ bằng nginx. Build từ /opt/noibo (context ../..).
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# Địa chỉ API được ghi chết vào file JS lúc build → đổi API_URL trong .env thì phải build lại noibo-web
ARG API_URL
ENV REACT_APP_BASE_URL=$API_URL \
    REACT_APP_VERSION=build \
    CI=false \
    GENERATE_SOURCEMAP=false \
    NODE_OPTIONS=--max-old-space-size=3072
RUN test -n "$API_URL" && nice -n 10 node node_modules/react-app-rewired/bin/index.js build

FROM nginx:1.27-alpine
LABEL du-an=noibo
COPY backend/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/build /usr/share/nginx/html
RUN rm -f /usr/share/nginx/html/_redirects /usr/share/nginx/html/staticwebapp.config.json
