FROM python:3.12-slim
# ffmpeg: Lautstärke messen; rclone: Sicherung in die Cloud spiegeln
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg rclone ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt
COPY backend backend
COPY web web
ENV DATA_DIR=/data WEB_DIR=/app/web PYTHONUNBUFFERED=1 TZ=Europe/Berlin \
    RCLONE_CONFIG=/data/rclone/rclone.conf RCLONE_CACHE_DIR=/data/rclone/cache
EXPOSE 8080
WORKDIR /app/backend
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*", "--timeout-graceful-shutdown", "5"]
