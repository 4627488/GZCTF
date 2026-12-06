mod agent_loop;
mod models;
mod wasm_runtime;

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use dashmap::DashMap;
use tokio_util::sync::CancellationToken;
use tracing::info;
use uuid::Uuid;

use crate::models::StartRunRequest;

struct AppState {
    runner_secret: String,
    active_runs: DashMap<Uuid, CancellationToken>,
}

fn check_secret(headers: &HeaderMap, expected: &str) -> Result<(), StatusCode> {
    if expected.is_empty() {
        return Ok(());
    }
    let actual = headers
        .get("X-Runner-Secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if actual == expected {
        Ok(())
    } else {
        Err(StatusCode::UNAUTHORIZED)
    }
}

async fn health() -> &'static str {
    "ok"
}

async fn describe_wasm_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(code) = check_secret(&headers, &state.runner_secret) {
        return (code, "Unauthorized".to_string()).into_response();
    }

    let rt_handle = tokio::runtime::Handle::current();
    let bytes_vec = body.to_vec();
    let res = tokio::task::spawn_blocking(move || wasm_runtime::describe_wasm(&bytes_vec, rt_handle)).await;

    match res {
        Ok(Ok(desc)) => (StatusCode::OK, Json(desc)).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

async fn start_run_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<StartRunRequest>,
) -> impl IntoResponse {
    if let Err(code) = check_secret(&headers, &state.runner_secret) {
        return (code, "Unauthorized".to_string()).into_response();
    }

    let run_id = req.run_id;
    let cancel = CancellationToken::new();
    state.active_runs.insert(run_id, cancel.clone());

    let state_clone = state.clone();
    let secret = state.runner_secret.clone();

    tokio::spawn(async move {
        agent_loop::execute_run(req, secret, cancel).await;
        state_clone.active_runs.remove(&run_id);
    });

    (StatusCode::ACCEPTED, Json(serde_json::json!({ "run_id": run_id }))).into_response()
}

async fn cancel_run_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(run_id): Path<Uuid>,
) -> impl IntoResponse {
    if let Err(code) = check_secret(&headers, &state.runner_secret) {
        return (code, "Unauthorized".to_string()).into_response();
    }

    if let Some((_, cancel)) = state.active_runs.remove(&run_id) {
        cancel.cancel();
    }
    StatusCode::OK.into_response()
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "gzctf_agent_runner=info".into()),
        )
        .init();

    let bind_addr = std::env::var("RUNNER_BIND").unwrap_or_else(|_| "0.0.0.0:8081".to_string());
    let runner_secret =
        std::env::var("RUNNER_SECRET").unwrap_or_else(|_| "gzctf-agent-runner-secret".to_string());

    let state = Arc::new(AppState {
        runner_secret,
        active_runs: DashMap::new(),
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/internal/wasm/describe", post(describe_wasm_handler))
        .route("/internal/runs", post(start_run_handler))
        .route("/internal/runs/{run_id}/cancel", post(cancel_run_handler))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(&bind_addr)
        .await
        .expect("Failed to bind Agent Runner address");
    info!("GZCTF Agent Runner listening on {}", bind_addr);

    axum::serve(listener, app).await.expect("Agent Runner server error");
}
