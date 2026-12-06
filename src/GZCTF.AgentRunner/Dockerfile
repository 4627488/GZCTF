FROM rust:1.86-slim AS builder
WORKDIR /app
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd -u 10001 -r -s /sbin/nologin runner
COPY --from=builder /app/target/release/gzctf-agent-runner /usr/local/bin/gzctf-agent-runner
USER 10001:10001
ENV RUNNER_BIND=0.0.0.0:8081
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/gzctf-agent-runner"]
