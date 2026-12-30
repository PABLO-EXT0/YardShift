# YardShift team workspace pilot

This branch is experimental. It does not publish to the stable update feed. Normal installs keep working in local mode without a server or account. Passing the CI checks is not a substitute for the two-device test below.

## What syncs

A workspace has one authoritative server copy of fleet, assignments and dispatch rules. On startup and every 15 seconds while the app runs, each device checks an authenticated, small revision stamp. It only downloads the full board when there is a new revision. Saves are queued in a separate private app-data file and sent automatically with the revision they started from. The server assigns a new revision and timestamp and logs a summary, member, device label and time. The server rejects stale writes rather than overwriting a colleague’s shift.

A cached copy can still be searched while offline. Editing requires a verified connection; if it drops just after an edit, the already-saved draft is retained and retried. After a conflict, copy the local draft if necessary and choose **Discard draft and load server copy** in Team Sync. Never blindly overwrite the shared board from an old copy. The change log contains metadata, not point-in-time restore snapshots. Admin backups provide disaster recovery.

- **Owner:** invite/revoke devices, edit fleet/assignments, change shared dispatch rules/retention.
- **Dispatcher:** edit fleet and assignments, read the shared history.
- **Viewer:** read-only, including assignments, truck history and change history; good for a manager trial.

The seed checkbox is off by default. Local fleet, rules and assignments are uploaded only if the owner explicitly chooses it. Personal mode uses its original file; team mode uses a separate cache. Team records are never sent through legacy LAN pairing, and team arrival notifications are disabled. Leaving the workspace only deletes this device’s team cache, not personal data or server data. Revocation prevents future access but cannot retract data already cached or copied.

## Prepare an isolated server

Use a private pilot with fictional rows first. Obtain company approval before placing real dispatch or driver information on a personally operated server. The server operator can access stored dispatch data; HTTPS protects data in transit, not from the operator. Retain the same access restrictions on backups. Do not send setup codes, device credentials or invite codes in logs, tickets or Git.

1. Download the **yardshift-team-server-linux-amd64** artifact from the successful pilot GitHub Actions run. It is an Ubuntu 22.04 x86-64 build. Unzip it and copy **yardshift-team-server** to the host via your normal authorized SSH workflow. Use a matching Linux architecture.
2. Check that the selected loopback port and hostname are unused. The example uses **127.0.0.1:47932**. This service is separate from other apps; never open that port to the public internet.

       sudo ss -ltn 'sport = :47932'
       sudo install -m 0755 ./yardshift-team-server /usr/local/bin/yardshift-team-server
       sudo install -d -m 0700 /etc/yardshift-team
       sudo sh -c 'umask 077; test ! -e /etc/yardshift-team/setup && openssl rand -hex 32 > /etc/yardshift-team/setup'
       sudo install -m 0644 ./deploy/team/yardshift-team.service /etc/systemd/system/yardshift-team.service
       sudo systemctl daemon-reload
       sudo systemctl enable --now yardshift-team
       curl --fail http://127.0.0.1:47932/healthz

   Print the setup code only in your private administrator terminal when needed: **sudo cat /etc/yardshift-team/setup**. It is only valid for initial workspace creation. Do not store it in the app, commit it, or send it in chat. If port 47932 is allocated, change **YARDSHIFT_TEAM_BIND** in the unit and use the same alternate port in the proxy, not a public firewall rule.
3. Add a dedicated HTTPS virtual host to your **existing** reverse proxy, using the template in **deploy/team/nginx.conf.example** as a reference. Use a valid certificate for a hostname you control; preserve existing VPS routes, ports, VPN and services. With Caddy, the equivalent is a dedicated hostname with **reverse_proxy 127.0.0.1:47932**. Check config before reloading the reverse proxy. Verify **https://your-chosen-host/healthz** returns **yardshift-team-v1**. The app rejects non-HTTPS network URLs and invalid certificates; HTTP is only accepted for literal loopback development.
4. The service stores **/var/lib/yardshift-team/workspace.json** with restrictive permissions (systemd may place the data below its private state area). Do not point two services at the same store. Do not reverse-proxy the filesystem or expose any database directory.

## Smoke-test laptop and phone

1. Download the **yardshift-linux** AppImage (or pilot Windows installer) and **yardshift-android-debug-apk** from the same **codex/team-sync-pilot** Actions run, not a stable/release run. Pilot app IDs are separate from stable installs, so no personal fleet is copied and no stable app needs to be removed. Android uses a debug-signed APK; a new CI artifact may require uninstalling *only YardShift Pilot* first. Never uninstall stable YardShift. Use synthetic data for this pilot.
2. On the laptop, open **Rules → Updates & Backups → Team Sync**, choose **Create workspace**, enter HTTPS URL, a workspace name, your test name and device label, and the server’s setup code. Leave **Publish my current local fleet** unchecked. Retention defaults to **365 days**. Create a test truck and a test assignment.
3. **Members & invites → Dispatcher → Create one-time invite**. Open the pilot APK and join with the same HTTPS URL, one-time code and a different device label. The code expires after 24 hours and cannot be reused.
4. Verify the phone shows the laptop’s test assignment immediately after joining, then make an edit on the phone and verify the laptop updates on its next poll. View both device labels and revision numbers under **Change history**. Repeat with a viewer invitation to check the manager can read/search without editing. Revoke that viewer and verify it can no longer fetch changes. The test should also include closing/reopening both apps.
5. For a conflict test, use two dispatcher devices and submit competing changes against the same revision before the next refresh. One succeeds and the other keeps a draft; no silent overwrite. An interrupted acknowledgment is recognized using the original mutation ID.

## Retention, backups and uninstall

Changing retention is an explicit shared owner rule. Pruned rows do not come back when retention increases. Back up the entire private **workspace.json** to restricted, preferably encrypted storage. The file is atomically swapped on writes; copying it captures a consistent revision. Keep a separate copy before a restore, stop only **yardshift-team**, restore the desired file to the same location with original owner and permissions, then restart **yardshift-team**. Clients intentionally refuse a backwards revision instead of assuming old data is current. For a destructive disaster recovery, coordinate re-enrollment in a fresh pilot and do not close a device with unsynced work before copying its draft.

To end the pilot, leave Team Sync on both devices, disable only **yardshift-team.service**, and remove only its dedicated reverse-proxy virtual host. Preserve the state file until the operator explicitly wants deletion. The host can run other applications unchanged. No production proxy, VPS or real workspace is created by CI.
