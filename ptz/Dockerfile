# Pan/tilt service for the dashboard (see ptz.py). Standard library only, nothing to install.
# Runs next to nginx (sidecar on k3s) and listens on localhost only: it has no login of its own.
FROM python:3.13-alpine

ENV PTZ_LISTEN=127.0.0.1:8081 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY ptz.py cameras.json /app/

USER 65534
CMD ["python3", "-I", "/app/ptz.py"]
