# YardShift browser pilot deployment

This is a private pilot deployment guide. It does not publish the service, create accounts, or configure a real host. Keep the existing desktop/mobile app and its native API untouched. The browser pilot uses the same server and workspace store; a dedicated HTTPS virtual host proxies to its loopback listener.

## Before deployment

- Confirm the team wants the pilot and pick a hostname and TLS certificate through the normal server process. Do not put a real hostname, address, account code, or driver data in this repository.
- Use a separate Linux service account / systemd unit and a dedicated data file for the pilot if the host already runs other YardShift services. Do not reuse a Spool, VPN, SSH, or other service's port, unit, data directory, or proxy block.
- The team service must stay bound to `127.0.0.1:47932`; never expose that port directly. Put TLS termination in a dedicated reverse-proxy virtual host. Preserve HTTPS validation in production.
- Treat each issued per-person recovery code as a secret. Deliver it directly to the intended person, and rotate or disable it if it is lost. Do not paste it in chat, tickets, logs, or repo files.
- Choose a private, persistent workspace store and restrict it to the service. Arrange encrypted, access-controlled backups before loading real assignment data.

## Install the CI artifact

Download the `yardshift-web-pilot-linux-amd64` artifact from the successful GitHub Actions run. Verify its provided SHA-256 file before extracting. The archive contains `yardshift-team-server`, the `web/` static bundle, and copies of the service/proxy examples. The binary is built on Ubuntu 22.04 x86-64; verify the VPS has a compatible glibc/runtime before replacing any service binary. Do not copy this artifact to an ARM VPS.

Install the binary in a versioned directory, for example `/opt/yardshift-web/releases/<build-id>/yardshift-team-server`, and the matching static bundle in that same versioned release directory. Point a `current` symlink at the chosen release. Keep the previous release intact for rollback. Do not deploy a failed or unreviewed CI artifact.

Configure the existing `yardshift-team.service` with a systemd drop-in or a separate pilot unit whose paths are private and distinct. Supply these values through a root-owned environment file with mode `0600` (replace placeholders locally; never commit them):

```ini
YARDSHIFT_TEAM_BIND=127.0.0.1:47932
YARDSHIFT_TEAM_STORE=/var/lib/yardshift-team/workspace.json
YARDSHIFT_WEB_DIST=/opt/yardshift-web/current/web
YARDSHIFT_WEB_ORIGIN=https://YOUR-CHOSEN-HOSTNAME
```

Keep the setup/recovery secret in systemd credentials (`LoadCredential`), not in that environment file or command line. The sample unit already loads `/etc/yardshift-team/setup` as a systemd credential. Protect the file, and do not echo it in shell history or service logs. Confirm exact service paths and the web origin before starting the service; the server rejects an origin that is not an HTTPS origin.

## Team passwords and recovery codes

Each new teammate receives a private high-entropy recovery code. The teammate enters it in the sign-in field, then sets and confirms a personal password of at least six characters. Passwords may use any character set but must be unique within the workspace. Only a short list of obvious guesses (`000000`, `123456`, `111111`, `12345678`, `password`, `qwerty`) and a password made from the same character repeated are blocked; there is no number/letter composition requirement. Passwords are stored as salted Argon2id hashes; the password-only account lookup uses a separate workspace-salted memory-hard index. The code never opens the board directly. It remains reusable only to open password setup/reset until the owner rotates or disables it. Completing password setup or reset revokes that member's older browser sessions; rotating or disabling their recovery code alone leaves active password sessions alone. Owner recovery with the system setup secret likewise requires setting a password before the board opens.

The web service caps password attempts at 32 per workspace and 8 per source address per 15 minutes. Recovery-code and signed reset-challenge requests have separate bounded counters (24 per workspace, 8 per source address per 15 minutes), so password-guess traffic cannot consume the password-reset budget. Hashing is memory-hard and limited to two concurrent jobs. The source address comes from `X-Real-IP`; the provided nginx example overwrites it with the proxy-observed address. Keep the service loopback-only and ensure no untrusted proxy can reach it directly. Rate limits are process-local and reset on service restart, so they complement rather than replace strong recovery codes, OS controls, backups, and monitoring. Do not log request bodies, recovery codes, password values, or cookies.

## HTTPS reverse proxy

Create a new, dedicated virtual host from `deploy/team/nginx.conf.example`. Replace only the example hostname and certificate paths with the host's approved values. Route to `http://127.0.0.1:47932`, keep access logs free of request bodies, cookies, and authorization headers, and retain the `Cache-Control: no-store` behavior. Do not edit the existing Spool/VPN virtual hosts or globally change proxy/TLS settings. Forward the original `Host` header; the browser origin check requires the configured exact HTTPS origin.

## Start and verify

1. Validate the new virtual-host config with the reverse proxy's config-check command.
2. Reload only after that check passes; then enable/start the chosen YardShift service.
3. Check `systemctl status` and `journalctl` for the YardShift service. Logs should not contain issued account codes or cookie values.
4. Open the chosen HTTPS URL and verify `/healthz` returns `yardshift-team-web-v1`. Verify the browser sees the `__Host-yardshift` cookie as Secure, HttpOnly, SameSite=Strict, and that logout clears the session. Do not use HTTP for real accounts.
5. Before real data is loaded, have the owner create the workspace and issue test accounts to intended team members. Confirm role permissions, cross-device updates, audit attribution, code rotation/revocation, and backup restoration with fictional records.

## Browser account administration

- The workspace recovery account manages all accounts and can create a **Team Admin** in **Team admin → Add a teammate**. Keep the server setup credential private.
- A Team Admin can work the board like a dispatcher and can issue, rotate, and revoke dispatcher codes. The Team Admin directory lists dispatchers only; account creation and management endpoints enforce the same scope. Other roles cannot administer accounts.
- Recent activity is the same for all signed-in accounts. It shows ordinary team activity and omits workspace recovery actions and identity. The private server workspace store still retains those records for operator accountability. Keep backups private.

## Browser and desktop boundaries

- In the browser, assignments, Solo 2 carry-over, fleet and issue import, truck history, and shared rules use the authoritative team workspace. An edit that encounters a newer revision must be reapplied after refreshing. Undo is one step, only for the person who made the current saved change, and records a new revision. History reductions and starting imports are not undoable. An initial desktop import brings across fleet, assignment records, and any missing shared driver rules. It keeps existing workspace rules, retention, web account preferences, and private alerts.
- For existing data, the owner can preview and explicitly confirm a personal YardShift FleetData or v0.5 JSON upload from **Rules → Workspace**. It works only when the team workspace is empty and applies the team's existing retention period. Preview reads the provided file on the server without saving it; the second step explicitly confirms writing it to the shared workspace. Keep fictional pilot data separate from live dispatch records. Never upload a full server workspace backup to the browser.
- Browser users do not install updates, pair devices on a local network, or restore local desktop backups. The private site serves updates from the server; team backups/restoration are an operator task.

## Backups and rollback

Back up the workspace store using the service's supported stop/snapshot procedure; preserve owner-only permissions and encrypt copies at rest. Test restoration with a copy, not the live file. Keep a dated backup before every server/data migration.

To roll back a web/server release, stop the YardShift service, point `current` back to the last known-good version, restore the matching previously backed-up store only if the schema migration requires it, then start the service and recheck `/healthz` and a fictional read/write. Never restore an older store over newer assignments without a verified backup and an explicit recovery decision. No rollback step should touch Spool, VPN, SSH, or unrelated proxy configuration.

## Local CI TLS fixture

The GitHub smoke test uses a throwaway certificate and a loopback-only reverse proxy. Playwright ignores that certificate only for the test browser context; it does not change the app, server, or production TLS verification. The temporary server/store/credential are deleted when the job ends. This exception is not suitable for deployment.

## Phone arrival alerts

Each signed-in account can opt in under **Rules → Phone Alerts (ntfy)**. Subscribe to your
topic in the ntfy phone app, then enter that same topic, choose the schedule timezone and lead,
save, and send a test. Account settings do not sync to the personal desktop app. Shared row
mute controls continue to apply to scheduled alerts.

The service publishes generic reminders over HTTPS to ntfy.sh by default. To use a different
operator-approved public ntfy host, set `YARDSHIFT_NTFY_ENDPOINT=https://NTFY-HOSTNAME` in the
private service environment and restart YardShift. The destination must be an HTTPS origin
(no path or credentials); browsers cannot change it. Protected topics requiring ntfy credentials
are not supported in this pilot. On a public server, use private, long random topic names. Do
not share them or include identifiers in them. ntfy receives topic and delivery timing, but
not driver names, truck numbers, routes, or scheduled times in the message. YardShift asks ntfy
not to cache reminders, so a phone that is offline when a reminder is sent may miss it.

The server checks for due reminders even with every browser closed. After a restart it
picks up due reminders up to five minutes late, provided it has not already claimed them.
Delivery is best-effort: a temporary ntfy failure, ambiguous network result, or crash after
claiming does not cause a second send. Access revocation prevents future account reminders;
logging out does not disable them.
