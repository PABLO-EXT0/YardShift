//! Team workspace protocol. Deliberately separate from LAN peer sync.

use chrono::Utc;
use reqwest::{Client, Method, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::net::IpAddr;
use std::time::Duration;
use yardshift_core::{DispatchSettings, FleetData};

pub const DEFAULT_TEAM_RETENTION: u32 = 365;
pub const MAX_TEAM_RETENTION: u32 = 3650;
pub const MAX_TEAM_BODY: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Owner,
    TeamAdmin,
    Dispatcher,
    Viewer,
}

impl Role {
    pub fn can_edit(self) -> bool {
        self != Self::Viewer
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Member {
    pub id: String,
    pub name: String,
    pub device: String,
    pub role: Role,
    pub joined_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IdentityInput {
    pub name: String,
    pub device: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CreateWorkspace {
    pub workspace: String,
    pub identity: IdentityInput,
    pub initial: Option<FleetData>,
    pub retention_days: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JoinWorkspace {
    pub identity: IdentityInput,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Revision {
    pub revision: u64,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TeamSnapshot {
    pub workspace: String,
    pub revision: u64,
    pub updated_at: String,
    pub data: FleetData,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Enrollment {
    pub member: Member,
    pub snapshot: TeamSnapshot,
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Commit {
    pub base_revision: u64,
    pub mutation_id: String,
    pub data: FleetData,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Change {
    pub revision: u64,
    pub timestamp: String,
    pub name: String,
    pub device: String,
    pub summary: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Invite {
    pub token: String,
    pub role: Role,
    pub expires_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct InviteRequest {
    pub role: Role,
}

/// Notification destinations and preferences are device-local. Neither a client
/// nor a server should transfer them in a team snapshot.
pub fn sanitize_team_data(data: &mut FleetData) {
    let defaults = DispatchSettings::default();
    data.settings.ntfy_enabled = false;
    data.settings.ntfy_server_url.clear();
    data.settings.ntfy_topic.clear();
    data.settings.ntfy_priority = defaults.ntfy_priority;
    data.settings.ntfy_lead_minutes = defaults.ntfy_lead_minutes;
    data.settings.ntfy_timezone = defaults.ntfy_timezone;
}

pub fn now() -> String {
    Utc::now().to_rfc3339()
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct TeamError {
    pub status: Option<u16>,
    pub message: String,
}

impl TeamError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            status: None,
            message: message.into(),
        }
    }
}

pub struct TeamClient {
    url: Url,
    http: Client,
}

impl TeamClient {
    pub fn new(url: &str) -> Result<Self, TeamError> {
        let input = url.trim();
        if input.len() > 2048 {
            return Err(TeamError::new("Server URL is too long."));
        }
        let url = Url::parse(input).map_err(|_| TeamError::new("Enter a valid server URL."))?;
        let loopback = url
            .host_str()
            .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
            .is_some_and(|ip| ip.is_loopback());
        if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.path() != "/"
        {
            return Err(TeamError::new(
                "Use an HTTPS server origin, with no path or credentials. HTTP is allowed only on a literal loopback IP for local testing.",
            ));
        }
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| TeamError::new("Could not initialize the team connection."))?;
        Ok(Self { url, http })
    }

    pub fn origin(&self) -> &str {
        self.url.as_str()
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: &str,
        payload: Option<&impl Serialize>,
    ) -> Result<T, TeamError> {
        let url = self
            .url
            .join(path)
            .map_err(|_| TeamError::new("Invalid team route."))?;
        let mut req = self.http.request(method, url).bearer_auth(token);
        if let Some(payload) = payload {
            req = req.json(payload);
        }
        let mut res = req.send().await.map_err(|_| {
            TeamError::new(
                "Team server is unreachable or its TLS certificate could not be verified.",
            )
        })?;
        if !res.status().is_success() {
            let code = res.status().as_u16();
            let message = match code {
                400 => "The server rejected the workspace settings or request.",
                401 => "The setup code, invite or device credential is not valid.",
                403 => "This device does not have permission for that operation.",
                404 => "The workspace or requested team resource was not found.",
                409 => {
                    "The team workspace has changed. Review the current revision before publishing."
                }
                413 => "The workspace exceeds the server's data limit.",
                429 => "Too many requests. Try again shortly.",
                _ => "The team server could not complete the request.",
            };
            return Err(TeamError {
                status: Some(code),
                message: message.to_string(),
            });
        }
        let mut bytes = Vec::new();
        loop {
            let chunk = res
                .chunk()
                .await
                .map_err(|_| TeamError::new("Could not read the team server response."))?;
            let Some(chunk) = chunk else { break };
            if bytes.len().saturating_add(chunk.len()) > MAX_TEAM_BODY + 64 * 1024 {
                return Err(TeamError::new(
                    "Team response exceeds the client size limit.",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| {
            TeamError::new("The server did not return a valid YardShift team response.")
        })
    }

    pub async fn create(
        &self,
        setup: &str,
        body: &CreateWorkspace,
    ) -> Result<Enrollment, TeamError> {
        self.call(Method::POST, "/v1/workspace", setup, Some(body))
            .await
    }

    pub async fn join(&self, invite: &str, body: &JoinWorkspace) -> Result<Enrollment, TeamError> {
        self.call(Method::POST, "/v1/join", invite, Some(body))
            .await
    }

    pub async fn revision(&self, token: &str) -> Result<Revision, TeamError> {
        self.call::<Revision>(Method::GET, "/v1/revision", token, None::<&()>)
            .await
    }

    pub async fn snapshot(&self, token: &str) -> Result<TeamSnapshot, TeamError> {
        self.call::<TeamSnapshot>(Method::GET, "/v1/state", token, None::<&()>)
            .await
    }

    pub async fn commit(&self, token: &str, body: &Commit) -> Result<TeamSnapshot, TeamError> {
        self.call(Method::PUT, "/v1/state", token, Some(body)).await
    }

    pub async fn audit(&self, token: &str) -> Result<Vec<Change>, TeamError> {
        self.call::<Vec<Change>>(Method::GET, "/v1/audit", token, None::<&()>)
            .await
    }

    pub async fn members(&self, token: &str) -> Result<Vec<Member>, TeamError> {
        self.call::<Vec<Member>>(Method::GET, "/v1/members", token, None::<&()>)
            .await
    }

    pub async fn invite(&self, token: &str, role: Role) -> Result<Invite, TeamError> {
        self.call(
            Method::POST,
            "/v1/invites",
            token,
            Some(&InviteRequest { role }),
        )
        .await
    }

    pub async fn revoke(&self, token: &str, id: &str) -> Result<bool, TeamError> {
        if id.len() != 24 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(TeamError::new("Invalid device ID."));
        }
        self.call::<bool>(
            Method::DELETE,
            &format!("/v1/members/{id}"),
            token,
            None::<&()>,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::TeamClient;

    #[test]
    fn only_https_origins_or_literal_development_loopback() {
        for url in [
            "https://team.example.invalid",
            "http://127.0.0.1:47932",
            "http://[::1]:47932",
        ] {
            assert!(TeamClient::new(url).is_ok(), "{url}");
        }
        for url in [
            "http://team.example.invalid",
            "http://192.168.1.1",
            "http://localhost",
            "https://a:b@team.example.invalid",
            "https://team.example.invalid/api",
            "https://team.example.invalid/?foo=bar",
            "https://team.example.invalid/#foo",
        ] {
            assert!(TeamClient::new(url).is_err(), "{url}");
        }
    }
}
