//! Server-side reminders. Config and delivery receipts are private account
//! state, never part of a board snapshot or the team's audit details.
use super::*;
use chrono::TimeZone;
use chrono_tz::Tz;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration as StdDuration;
use yardshift_core::AssignmentRow;

const DEFAULT_NTFY: &str = "https://ntfy.sh";
const DUE_WINDOW_MINUTES: i64 = 5;
const DUE_BATCH_SIZE: usize = 32;
const TITLE: &str = "Arrival reminder";
const BODY: &str = "An arrival is due soon. Open YardShift to see the schedule.";
const TEST_BODY: &str = "This is a YardShift test alert.";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Preferences {
    enabled: bool,
    topic: String,
    timezone: Tz,
    lead_minutes: u8,
    priority: u8,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            enabled: false,
            topic: String::new(),
            timezone: chrono_tz::America::Chicago,
            lead_minutes: 0,
            priority: 3,
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct PrivateAlerts {
    preferences: Preferences,
    // At-most-once: save *before* handing the request to ntfy. If delivery is
    // uncertain (timeout, crash) don't risk sending the same alert twice.
    claimed: BTreeMap<String, DateTime<Utc>>,
    last_test: Option<DateTime<Utc>>,
}

#[derive(Serialize)]
struct Settings {
    endpoint: String,
    preferences: Preferences,
}

#[derive(Clone)]
pub(super) struct NotificationService {
    endpoint: reqwest::Url,
}

impl NotificationService {
    pub(super) fn from_env() -> io::Result<Self> {
        let endpoint = match std::env::var("YARDSHIFT_NTFY_ENDPOINT") {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => DEFAULT_NTFY.into(),
            Err(err) => return Err(io::Error::other(err)),
        };
        parse_endpoint(&endpoint).map(|endpoint| Self { endpoint })
    }

    pub(super) fn spawn(&self, service: TeamService) {
        let sender = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(StdDuration::from_secs(15));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let Ok(deliveries) = claim_due(&service, Utc::now()).await else {
                    eprintln!("YardShift could not save arrival reminders.");
                    continue;
                };
                if !deliveries.is_empty() {
                    let mut batch = tokio::task::JoinSet::new();
                    for delivery in deliveries {
                        let sender = sender.clone();
                        let workspace = service.workspace.clone();
                        batch.spawn(async move {
                            // Do not send queued notices for a revoked account
                            // or to an old destination after settings changed.
                            let current = {
                                let store = workspace.lock().await;
                                store
                                    .as_ref()
                                    .and_then(|w| w.web.users.get(&delivery.account_id))
                                    .is_some_and(|a| {
                                        let p = &a.notifications.preferences;
                                        p.enabled
                                            && p.topic == delivery.topic
                                            && p.priority == delivery.priority
                                            && p.timezone == delivery.timezone
                                            && p.lead_minutes == delivery.lead_minutes
                                    })
                            };
                            if current
                                && sender
                                    .publish(&delivery.topic, delivery.priority, BODY)
                                    .await
                                    .is_err()
                            {
                                eprintln!("YardShift could not deliver an arrival reminder.");
                            }
                        });
                    }
                    while batch.join_next().await.is_some() {}
                }
            }
        });
    }

    async fn publish(&self, topic: &str, priority: u8, body: &'static str) -> Result<(), ()> {
        if !valid_topic(topic) {
            return Err(());
        }
        let domain = self.endpoint.domain().ok_or(())?;
        let port = self.endpoint.port_or_known_default().ok_or(())?;
        let addresses = tokio::time::timeout(
            StdDuration::from_secs(3),
            tokio::net::lookup_host((domain, port)),
        )
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?
        .collect::<Vec<SocketAddr>>();
        if addresses.is_empty() || addresses.iter().any(|a| !public_address(a.ip())) {
            return Err(());
        }
        // Pin the checked DNS results to this request. A later DNS response
        // can't switch us to localhost, metadata, or another private service.
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .https_only(true)
            .no_proxy()
            .timeout(StdDuration::from_secs(8))
            .resolve_to_addrs(domain, &addresses)
            .build()
            .map_err(|_| ())?;
        let url = self.endpoint.join(topic).map_err(|_| ())?;
        let response = publish_request(&client, url, priority, body)
            .send()
            .await
            .map_err(|_| ())?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(())
        }
    }

    fn settings(&self, preferences: &Preferences) -> Settings {
        Settings {
            endpoint: self.endpoint.origin().ascii_serialization(),
            preferences: preferences.clone(),
        }
    }
}

fn publish_request(
    client: &reqwest::Client,
    url: reqwest::Url,
    priority: u8,
    body: &'static str,
) -> reqwest::RequestBuilder {
    client
        .post(url)
        .header("Title", TITLE)
        .header("Priority", priority.to_string())
        .header("Cache", "no")
        .body(body)
}

fn parse_endpoint(raw: &str) -> io::Result<reqwest::Url> {
    let bad = || io::Error::other("YARDSHIFT_NTFY_ENDPOINT must be a public HTTPS origin.");
    let url = reqwest::Url::parse(raw).map_err(|_| bad())?;
    if url.scheme() != "https"
        || url.domain().is_none_or(|d| !d.contains('.'))
        || raw.trim_end_matches('/') != url.origin().ascii_serialization()
    {
        return Err(bad());
    }
    Ok(url)
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            let s = ip.segments();
            // Global unicast only; exclude documentation and special
            // protocol prefixes (including transition/tunneled addresses).
            s[0] & 0xe000 == 0x2000
                && !(s[0] == 0x2001 && (s[1] < 0x0200 || s[1] == 0x0db8))
                && s[0] != 0x2002
                && s[0] != 0x3fff
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a >= 224
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_documentation()
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (b == 18 || b == 19)))
}

fn valid_topic(topic: &str) -> bool {
    (1..=64).contains(&topic.len())
        && topic
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        && ![
            "docs", "download", "file", "static", "example", "v1", "metrics", "health",
        ]
        .contains(&topic)
}

pub(super) fn routes() -> Router<WebState> {
    Router::new()
        .route("/web/notifications", get(settings).put(update))
        .route("/web/notifications/test", post(test_alert))
}

async fn settings(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Json<Settings>, ApiError> {
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    let (id, _) = authenticate_web(workspace, &headers)?;
    let preferences = &workspace.web.users[&id].notifications.preferences;
    Ok(Json(state.notifications.settings(preferences)))
}

async fn update(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(mut preferences): Json<Preferences>,
) -> Result<Json<Settings>, ApiError> {
    same_origin(&state, &headers)?;
    preferences.topic = preferences.topic.trim().into();
    if ((preferences.enabled || !preferences.topic.is_empty()) && !valid_topic(&preferences.topic))
        || preferences.lead_minutes > 60
        || !(1..=5).contains(&preferences.priority)
    {
        return Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY));
    }
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let (id, actor) = authenticate_web(&next, &headers)?;
    next.web
        .users
        .get_mut(&id)
        .ok_or_else(ApiError::unauthorized)?
        .notifications
        .preferences = preferences.clone();
    record(
        &mut next,
        &actor,
        "Updated personal phone alerts".into(),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(Json(state.notifications.settings(&preferences)))
}

async fn test_alert(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    same_origin(&state, &headers)?;
    let (topic, priority) = {
        let mut store = state.service.workspace.lock().await;
        let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
        let (id, actor) = authenticate_web(&next, &headers)?;
        let alerts = &mut next
            .web
            .users
            .get_mut(&id)
            .ok_or_else(ApiError::unauthorized)?
            .notifications;
        if !valid_topic(&alerts.preferences.topic) {
            return Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY));
        }
        let now = Utc::now();
        if alerts
            .last_test
            .is_some_and(|last| now - last < Duration::minutes(1))
        {
            return Err(ApiError(StatusCode::TOO_MANY_REQUESTS));
        }
        alerts.last_test = Some(now);
        let destination = (
            alerts.preferences.topic.clone(),
            alerts.preferences.priority,
        );
        record(
            &mut next,
            &actor,
            "Requested a phone alert test".into(),
            String::new(),
        );
        state.service.save(&next)?;
        *store = Some(next);
        destination
    };
    state
        .notifications
        .publish(&topic, priority, TEST_BODY)
        .await
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY))?;
    Ok(StatusCode::NO_CONTENT)
}

fn requested_time(raw: &str) -> Option<chrono::NaiveTime> {
    let time = raw.trim().to_ascii_uppercase();
    ["%H:%M", "%H:%M:%S", "%H%M", "%I:%M %p", "%I:%M:%S %p"]
        .into_iter()
        .find_map(|fmt| chrono::NaiveTime::parse_from_str(&time, fmt).ok())
}

struct ReadyReminder {
    key: String,
    account_id: String,
    topic: String,
    priority: u8,
    timezone: Tz,
    lead_minutes: u8,
}

fn due_for(
    account_id: &str,
    alerts: &PrivateAlerts,
    data: &FleetData,
    now: DateTime<Utc>,
) -> Vec<ReadyReminder> {
    let p = &alerts.preferences;
    if !p.enabled || !valid_topic(&p.topic) {
        return vec![];
    }
    let day = now.with_timezone(&p.timezone).date_naive();
    let mut due = Vec::new();
    let mut occurrences = BTreeMap::<(String, chrono::NaiveTime), usize>::new();
    // Adjacent schedule days cover late-night lookahead and early-morning
    // restart catch-up; due times themselves are compared in UTC.
    for date in [day.pred_opt(), Some(day), day.succ_opt()]
        .into_iter()
        .flatten()
    {
        let date_key = date.format("%Y-%m-%d").to_string();
        let Some(schedule) = data.days.get(&date_key) else {
            continue;
        };
        occurrences.clear();
        for row in &schedule.rows {
            if row.name.trim().is_empty()
                || yardshift_core::carryover_date_label(&row.route, date).is_some()
            {
                continue;
            }
            let Some(time) = requested_time(&row.time) else {
                continue;
            };
            let Some(at) = p
                .timezone
                .from_local_datetime(&date.and_time(time))
                .earliest()
            else {
                // In the spring DST gap there is no such local time.
                continue;
            };
            let i = occurrences
                .entry((yardshift_core::normalize_key(&row.name), time))
                .or_default();
            *i += 1;
            let target = at.to_utc() - Duration::minutes(p.lead_minutes.into());
            if row.alert_muted
                || now < target
                || now >= target + Duration::minutes(DUE_WINDOW_MINUTES)
            {
                continue;
            }
            let key = reminder_key(&date_key, row, time, p.lead_minutes, *i);
            if !alerts.claimed.contains_key(&key) {
                due.push(ReadyReminder {
                    key,
                    account_id: account_id.to_owned(),
                    topic: p.topic.clone(),
                    priority: p.priority,
                    timezone: p.timezone,
                    lead_minutes: p.lead_minutes,
                });
                if due.len() == DUE_BATCH_SIZE {
                    return due;
                }
            }
        }
    }
    due
}

fn reminder_key(
    date: &str,
    row: &AssignmentRow,
    time: chrono::NaiveTime,
    lead: u8,
    occurrence: usize,
) -> String {
    // Match the logical arrival, not row index, truck, route edits, or a
    // browser session. Keep the receipt compact and free of display strings.
    digest(&format!(
        "{date}/{time}/{lead}/{occurrence}/{}",
        yardshift_core::normalize_key(&row.name)
    ))
}

async fn claim_due(
    service: &TeamService,
    now: DateTime<Utc>,
) -> Result<Vec<ReadyReminder>, ApiError> {
    let mut store = service.workspace.lock().await;
    let Some(current) = store.as_ref() else {
        return Ok(vec![]);
    };
    let deliveries = current
        .web
        .users
        .iter()
        .flat_map(|(id, account)| due_for(id, &account.notifications, &current.snapshot.data, now))
        .take(DUE_BATCH_SIZE)
        .collect::<Vec<_>>();
    if deliveries.is_empty() {
        return Ok(deliveries);
    }
    let mut next = current.clone();
    for account in next.web.users.values_mut() {
        account
            .notifications
            .claimed
            .retain(|_, claimed| *claimed + Duration::days(2) > now);
    }
    for delivery in &deliveries {
        if let Some(account) = next.web.users.get_mut(&delivery.account_id) {
            account
                .notifications
                .claimed
                .insert(delivery.key.clone(), now);
        }
    }
    service.save(&next)?;
    *store = Some(next);
    Ok(deliveries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use yardshift_core::DaySchedule;

    const TOPIC: &str = "fixture-only-never-publish";

    fn utc(raw: &str) -> DateTime<Utc> {
        raw.parse().unwrap()
    }

    fn row(name: &str, time: &str) -> AssignmentRow {
        AssignmentRow {
            name: name.into(),
            truck: "FICTIONAL-UNIT".into(),
            route: "Fixture Route".into(),
            time: time.into(),
            ..AssignmentRow::default()
        }
    }

    fn fixture() -> (PrivateAlerts, FleetData) {
        let mut data = FleetData::default();
        let mut muted = row("Muted Fixture", "00:20");
        muted.alert_muted = true;
        let mut carry = row("Legacy Carryover", "00:20");
        carry.route = "Solo 2 3/7".into();
        data.days.insert(
            "2026-03-08".into(),
            DaySchedule {
                rows: vec![row("Fictional Driver", "12:20am"), muted, carry],
                ..DaySchedule::default()
            },
        );
        let alerts = PrivateAlerts {
            preferences: Preferences {
                enabled: true,
                topic: TOPIC.into(),
                lead_minutes: 30,
                ..Preferences::default()
            },
            ..PrivateAlerts::default()
        };
        (alerts, data)
    }

    #[test]
    fn computes_due_window_in_central_time_across_midnight_and_dst() {
        let (mut alerts, mut data) = fixture();
        assert_eq!(
            requested_time("12:20am"),
            chrono::NaiveTime::from_hms_opt(0, 20, 0)
        );
        assert_eq!(
            requested_time("0415"),
            chrono::NaiveTime::from_hms_opt(4, 15, 0)
        );
        assert!(requested_time("25:10").is_none());
        let target = utc("2026-03-08T05:50:00Z");
        assert!(due_for("a", &alerts, &data, target - Duration::seconds(1)).is_empty());
        assert_eq!(due_for("a", &alerts, &data, target).len(), 1);
        assert_eq!(
            due_for("a", &alerts, &data, target + Duration::minutes(4)).len(),
            1
        );
        assert!(due_for("a", &alerts, &data, target + Duration::minutes(5)).is_empty());
        data.days.get_mut("2026-03-08").unwrap().rows[0].time = "3:15 AM".into();
        assert_eq!(
            due_for("a", &alerts, &data, utc("2026-03-08T07:45:00Z")).len(),
            1
        );
        alerts.preferences.enabled = false;
        assert!(due_for("a", &alerts, &data, target).is_empty());
    }

    #[tokio::test]
    async fn deduplicates_after_restart_with_two_accounts_and_no_browser_sessions() {
        let path = std::env::temp_dir().join(format!("yardshift-ntfy-{}.json", new_mutation_id()));
        let service = TeamService::open(path.clone(), Some(&token())).unwrap();
        let (alerts, data) = fixture();
        let mut workspace = Workspace {
            snapshot: TeamSnapshot {
                workspace: "Notification Fixture".into(),
                revision: 1,
                updated_at: now(),
                data,
            },
            members: BTreeMap::new(),
            invites: BTreeMap::new(),
            audit: vec![],
            web: Accounts::default(),
        };
        for account_name in ["CI Demo A", "CI Demo B"] {
            let member = member(
                IdentityInput {
                    name: account_name.into(),
                    device: "Test browser".into(),
                },
                Role::Dispatcher,
            )
            .map_err(|e| e.0)
            .unwrap();
            workspace.web.users.insert(
                member.id.clone(),
                Account {
                    member,
                    code_hash: digest(&token()),
                    notifications: alerts.clone(),
                    preferences: None,
                    preferences_revision: 0,
                    password_hash: None,
                    password_lookup: None,
                    recovery_enabled: true,
                },
            );
        }
        let target = utc("2026-03-08T05:50:00Z");
        service.save(&workspace).map_err(|e| e.0).unwrap();
        *service.workspace.lock().await = Some(workspace);
        let first = claim_due(&service, target).await.map_err(|e| e.0).unwrap();
        assert_eq!(first.len(), 2);
        assert_ne!(first[0].account_id, first[1].account_id);
        assert!(claim_due(&service, target)
            .await
            .map_err(|e| e.0)
            .unwrap()
            .is_empty());
        drop(service);
        let restarted = TeamService::open(path.clone(), None).unwrap();
        {
            let mut store = restarted.workspace.lock().await;
            let ws = store.as_mut().unwrap();
            let rows = &mut ws.snapshot.data.days.get_mut("2026-03-08").unwrap().rows;
            rows.swap(0, 2);
            rows[2].truck = "FICTIONAL-NEW-UNIT".into();
        }
        assert!(claim_due(&restarted, target + Duration::minutes(1))
            .await
            .map_err(|e| e.0)
            .unwrap()
            .is_empty());
        drop(restarted);
        fs::remove_file(path.with_extension("lock")).unwrap();
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn endpoint_configuration_rejects_url_tricks_and_nonpublic_addresses() {
        assert!(parse_endpoint(DEFAULT_NTFY).is_ok());
        assert!(parse_endpoint("https://ntfy.example:8443").is_ok());
        for url in [
            "http://ntfy.example",
            "https://127.0.0.1",
            "https://[::1]",
            "https://localhost",
            "https://ntfy.example/some-topic",
            "https://ntfy.example/?bad",
            "https://ntfy.example/#bad",
            "https://user@ntfy.example",
            "https://ntfy.example:443/a/../",
        ] {
            assert!(parse_endpoint(url).is_err(), "{url}");
        }
        for address in [
            "127.0.0.1",
            "0.0.0.0",
            "169.254.169.254",
            "10.0.0.1",
            "100.64.0.1",
            "192.168.1.1",
            "198.18.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "2002::1",
            "2001:db8::1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        assert!(public_address("8.8.8.8".parse().unwrap()));
        assert!(public_address("2606:4700:4700::1111".parse().unwrap()));
        for topic in [
            "",
            "/",
            "../other",
            "two words",
            "a%2f",
            "name?query",
            "docs",
            "download",
        ] {
            assert!(!valid_topic(topic), "{topic}");
        }
        assert!(valid_topic(TOPIC));
    }

    #[tokio::test]
    async fn generic_payload_matches_mock_http_receiver_without_outbound_ntfy() {
        let app = Router::new().route(
            "/fixture-only-never-publish",
            post(|headers: HeaderMap, body: String| async move {
                assert_eq!(headers["title"], TITLE);
                assert_eq!(headers["priority"], "4");
                assert_eq!(headers["cache"], "no");
                assert!(body == BODY || body == TEST_BODY);
                StatusCode::NO_CONTENT
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = reqwest::Url::parse(&format!(
            "http://{}/{TOPIC}",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let receiver = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        for body in [BODY, TEST_BODY] {
            let status = publish_request(&client, url.clone(), 4, body)
                .send()
                .await
                .unwrap()
                .status();
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
        receiver.abort();
    }
}
