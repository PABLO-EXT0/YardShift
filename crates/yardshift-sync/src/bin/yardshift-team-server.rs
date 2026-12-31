use std::{io, net::SocketAddr, path::PathBuf};
use yardshift_sync::team_service::TeamService;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let bind: SocketAddr = std::env::var("YARDSHIFT_TEAM_BIND")
        .unwrap_or_else(|_| "127.0.0.1:47932".into())
        .parse()?;
    if !bind.ip().is_loopback() {
        return Err(io::Error::other(
            "Team service must bind to loopback; configure an HTTPS reverse proxy.",
        )
        .into());
    }
    let store = std::env::var_os("YARDSHIFT_TEAM_STORE")
        .map(PathBuf::from)
        .ok_or_else(|| {
            io::Error::other("Set YARDSHIFT_TEAM_STORE to a private, persistent file path.")
        })?;
    let setup_path = std::env::var_os("YARDSHIFT_TEAM_SETUP_FILE")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("CREDENTIALS_DIRECTORY")
                .map(|dir| PathBuf::from(dir).join("setup"))
                .filter(|p| p.exists())
        });
    let setup = setup_path.map(std::fs::read_to_string).transpose()?;
    let service = TeamService::open(store, setup.as_deref().map(str::trim))?;
    drop(setup);
    let listener = tokio::net::TcpListener::bind(bind).await?;
    eprintln!(
        "YardShift team service is listening on {}",
        listener.local_addr()?
    );
    let router = match (
        std::env::var_os("YARDSHIFT_WEB_DIST"),
        std::env::var("YARDSHIFT_WEB_ORIGIN"),
    ) {
        (Some(dist), Ok(origin)) => {
            yardshift_sync::team_service::web::router(service, dist.into(), origin)?
        }
        (None, Err(std::env::VarError::NotPresent)) => service.router(),
        _ => {
            return Err(io::Error::other(
                "Configure both YARDSHIFT_WEB_DIST and YARDSHIFT_WEB_ORIGIN.",
            )
            .into())
        }
    };
    axum::serve(listener, router).await?;
    Ok(())
}
