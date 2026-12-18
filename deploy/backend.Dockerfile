# API web nội bộ (cũng dùng cho container noibo-files). Build từ /opt/noibo (context ../.. trong docker-compose.yml).
FROM node:22-bookworm-slim
LABEL du-an=noibo

# chromium + font: chức năng đổi Excel → PDF
RUN apt-get update \
 && apt-get install -y --no-install-recommends tzdata chromium fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_NO_SANDBOX=true

WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY backend/src ./src
COPY backend/apiWebAppNoiBo ./apiWebAppNoiBo

# Volume mới tạo lấy theo chủ sở hữu của thư mục trong image
RUN mkdir -p /data/uploads /data/files src/uploads && chown -R node:node /data src/uploads

USER node
EXPOSE 5000
CMD ["node", "--max-old-space-size=1024", "src/index.js"]
