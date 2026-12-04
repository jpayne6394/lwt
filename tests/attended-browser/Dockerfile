FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579
WORKDIR /opt/check
RUN apt-get update && apt-get install -y --no-install-recommends tini x11vnc novnc websockify && rm -rf /var/lib/apt/lists/*
RUN npm install --ignore-scripts --omit=dev --no-audit --no-fund playwright@1.65.1
COPY worker.mjs viewer.mjs ./
USER pwuser
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["xvfb-run", "-a", "-s", "-screen 0 960x640x24 -nolisten tcp", "node", "worker.mjs"]
