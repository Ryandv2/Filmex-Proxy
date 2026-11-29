# ============================================================
# Etapa 1: compilar el frontend (React + Vite + Tailwind)
# ============================================================
FROM node:20-slim AS frontend-build
WORKDIR /frontend

COPY frontend/package*.json ./
RUN npm install --no-audit --no-fund

COPY frontend/ ./
RUN npm run build
# Resultado: /frontend/dist

# ============================================================
# Etapa 2: backend Python + Playwright (navegadores ya incluidos)
# ============================================================
FROM mcr.microsoft.com/playwright/python:v1.49.0-jammy

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    STATIC_DIR=/app/static

WORKDIR /app

# La imagen ya trae Python 3 y los navegadores en /ms-playwright.
# NO se ejecuta `playwright install --with-deps` (falla en Render).
COPY backend/requirements.txt ./
RUN python3 -m pip install -r requirements.txt

COPY backend/ ./
COPY --from=frontend-build /frontend/dist ./static

EXPOSE 10000

# Render define $PORT automáticamente. gthread permite atender el proxy
# de video mientras otra petición ejecuta Playwright.
CMD ["sh", "-c", "exec gunicorn app:app --bind 0.0.0.0:${PORT:-10000} --worker-class gthread --workers 1 --threads 8 --timeout 180"]
