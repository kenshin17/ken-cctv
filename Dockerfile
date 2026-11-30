# syntax=docker/dockerfile:1
# Dashboard image: static files + nginx proxy to go2rtc. Non-root nginx on port 8080.
# The nginx config is rendered at start-up from nginx/default.conf.template (envsubst),
# so GO2RTC_UPSTREAM and PTZ_UPSTREAM can differ per environment.
FROM nginxinc/nginx-unprivileged:1.27-alpine

ENV NGINX_PORT=8080 \
    GO2RTC_UPSTREAM=go2rtc:1984 \
    PTZ_UPSTREAM=127.0.0.1:8081

# Drop the image's default server so only ours is rendered
USER root
RUN rm -f /etc/nginx/conf.d/default.conf
USER 101

COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
# Runs before 20-envsubst-on-templates: turns GO2RTC_USER/GO2RTC_PASS into the auth header
COPY --chmod=755 nginx/go2rtc-auth.envsh /docker-entrypoint.d/16-go2rtc-auth.envsh
COPY dashboard/ /usr/share/nginx/html/

EXPOSE 8080
