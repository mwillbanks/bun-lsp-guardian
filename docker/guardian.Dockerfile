FROM oven/bun:1.5.0
WORKDIR /opt/guardian
COPY guardian.tgz ./guardian.tgz
RUN bun add --ignore-scripts ./guardian.tgz typescript@7.1.2
ENV GUARDIAN_TOOL_ROOT=/opt/guardian
ENV PATH="/opt/guardian/node_modules/.bin:${PATH}"
WORKDIR /workspace
USER bun
ENTRYPOINT ["bun", "/opt/guardian/node_modules/@mwillbanks/bun-lsp-guardian/mcp-lsp-bridge.ts"]
