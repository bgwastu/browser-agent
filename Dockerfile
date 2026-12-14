FROM rust:1-bookworm AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY protocol protocol
COPY src src
COPY web web
COPY extension/browser/icons extension/browser/icons
RUN cargo build --locked --release --bin browser-agent

FROM debian:bookworm-slim
RUN mkdir /data && chown 65532:65532 /data
COPY --from=build /app/target/release/browser-agent /usr/local/bin/
USER 65532:65532
WORKDIR /data
ENV BIND=0.0.0.0:3000 ORIGIN=http://127.0.0.1:3000
EXPOSE 3000
ENTRYPOINT ["browser-agent"]
