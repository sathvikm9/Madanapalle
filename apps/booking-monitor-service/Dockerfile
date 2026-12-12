FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8080 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /service
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml README.md ./
COPY mpltalkies_monitor ./mpltalkies_monitor
RUN pip install --no-cache-dir . \
    && playwright install --with-deps chromium \
    && chmod -R a+rx /ms-playwright

USER 65532:65532
CMD ["sh", "-c", "uvicorn mpltalkies_monitor.app:app --host 0.0.0.0 --port ${PORT}"]
