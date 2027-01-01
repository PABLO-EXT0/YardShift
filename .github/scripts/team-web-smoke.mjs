import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { createServer as createTlsServer } from 'node:https';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { layoutProblems } from './layout-check.mjs';

const binary = process.env.YARDSHIFT_WEB_TEST_BINARY;
const dist = resolve(process.env.YARDSHIFT_WEB_TEST_DIST ?? 'dist');
assert.ok(binary, 'YARDSHIFT_WEB_TEST_BINARY must point to the CI-built server.');

async function unusedPort() {
  const server = createTcpServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
  return port;
}

function httpsGet(url) {
  return new Promise((resolvePromise, reject) => {
    const request = httpsRequest(url, { rejectUnauthorized: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => body += chunk);
      response.on('end', () => resolvePromise({ status: response.statusCode, body }));
    });
    request.on('error', reject);
    request.end();
  });
}
const work = await mkdtemp(resolve(tmpdir(), 'yardshift-web-ci-'));
let serverProcess;
let proxy;
let browser;
let proxyPort;
const backendPort = await unusedPort();
try {
  const key = resolve(work, 'key.pem');
  const cert = resolve(work, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  const setupCode = `ci-${randomBytes(32).toString('base64url')}`;
  const setupPath = resolve(work, 'setup');
  await writeFile(setupPath, setupCode, { mode: 0o600 });
  const storePath = resolve(work, 'workspace.json');
  proxyPort = await unusedPort();
  const origin = `https://127.0.0.1:${proxyPort}`;

  serverProcess = spawn(resolve(binary), [], {
    env: {
      ...process.env,
      YARDSHIFT_TEAM_BIND: `127.0.0.1:${backendPort}`,
      YARDSHIFT_TEAM_STORE: storePath,
      YARDSHIFT_TEAM_SETUP_FILE: setupPath,
      YARDSHIFT_WEB_DIST: dist,
      YARDSHIFT_WEB_ORIGIN: origin,
    },
    stdio: 'ignore',
  });
  serverProcess.once('exit', code => {
    if (code !== null) process.exitCode = 1;
  });

  proxy = createTlsServer({ key: await readFile(key), cert: await readFile(cert) }, (incoming, outgoing) => {
    const upstream = httpRequest({
      hostname: '127.0.0.1', port: backendPort, path: incoming.url,
      method: incoming.method,
      headers: { ...incoming.headers, host: `127.0.0.1:${proxyPort}` },
    }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => { outgoing.writeHead(502); outgoing.end(); });
    incoming.pipe(upstream);
  });
  await new Promise((ok, fail) => proxy.once('error', fail).listen(proxyPort, '127.0.0.1', ok));

  let health;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (serverProcess.exitCode !== null) throw new Error('Temporary service exited before health check.');
    try {
      health = await httpsGet(`${origin}/healthz`);
      if (health.status === 200) break;
    } catch { /* Wait for the loopback service to bind. */ }
    await delay(250);
  }
  assert.equal(health?.body, 'yardshift-team-web-v1', 'HTTPS fixture must reach the CI-built service.');

  browser = await chromium.launch({ headless: true });
  const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const owner = await ownerContext.newPage();
  await owner.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await owner.locator('#web-auth-mode').selectOption('owner');
  await owner.locator('#web-code').fill(setupCode);
  await owner.locator('#web-name').fill('CI Owner');
  await owner.locator('#web-workspace').fill('ci-fixture');
  await owner.locator('#web-device').fill('owner-browser');
  await owner.locator('#team-web-auth button[type="submit"]').click();
  const issuedCode = (await owner.locator('#web-issued-code').inputValue()).trim();
  assert.ok(issuedCode.length >= 32, 'Owner setup must issue a high-entropy reusable recovery code.');
  assert.notEqual(issuedCode, setupCode, 'Owner recovery code must differ from the server setup secret.');
  const ownerPassword = 'Fixture-owner-password-1';
  await owner.locator('#web-new-password').fill(ownerPassword);
  await owner.locator('#web-confirm-password').fill(ownerPassword);
  await owner.locator('#web-set-password').click();
  await owner.locator('#team-web-auth').waitFor({ state: 'detached' });
  assert.equal(await owner.locator('#web-code').count(), 0, 'Setup code must be cleared from the auth form.');

  async function sameOriginJson(page, path, method = 'GET', body) {
    return page.evaluate(async ({ path, method, body }) => {
      const response = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    }, { path, method, body });
  }
  const ownerSession = await sameOriginJson(owner, '/web/session');
  assert.equal(ownerSession.status, 200);
  assert.equal(ownerSession.body.member?.role, 'owner');
  assert.ok(!JSON.stringify(ownerSession.body).includes(ownerPassword), 'Session JSON must never disclose password material.');
  const preferenceDate = new Date().toISOString().slice(0, 10);
  const preferenceBoard = page => sameOriginJson(page, `/web/board/${preferenceDate}`);
  const updateRules = async (page, patch) => {
    const current = await preferenceBoard(page);
    return sameOriginJson(page, '/web/action', 'POST', {
      date: preferenceDate, revision: current.body.data.revision,
      kind: 'update_settings', settings: { ...current.body.data.settings, ...patch },
    });
  };
  const initialOwner = await preferenceBoard(owner);
  const ownerDefaults = await updateRules(owner, {
    preferred_priority_tag_or_prefix: 'FIXTURE-OWNER',
    hidden_issue_codes: ['duplicate'],
    alert_colors: { duplicate: 'amber' },
  });
  assert.equal(ownerDefaults.status, 200);
  assert.equal(ownerDefaults.body.data.revision, initialOwner.body.data.revision);
  assert.equal(ownerDefaults.body.preferences_revision, 1);
  await owner.locator('#tb-qr-sync').click();
  await owner.locator('#web-add-account input[name="name"]').fill('CI Manager');
  await owner.locator('#web-add-account select[name="role"]').selectOption('dispatcher');
  await owner.locator('#web-add-account button[type="submit"]').click();
  const dispatcherCard = owner.locator('.ys-web-account').filter({ hasText: 'CI Manager' });
  await dispatcherCard.locator('[data-rotate]').waitFor();
  const dispatcherCode = (await owner.locator('#web-account-code #web-issued-code').inputValue()).trim();
  const dispatcherId = await dispatcherCard.locator('[data-rotate]').getAttribute('data-rotate');

  await owner.locator('#web-add-account input[name="name"]').fill('CI Viewer');
  await owner.locator('#web-add-account select[name="role"]').selectOption('viewer');
  await owner.locator('#web-add-account button[type="submit"]').click();
  const viewerCard = owner.locator('.ys-web-account').filter({ hasText: 'CI Viewer' });
  await viewerCard.locator('[data-revoke]').waitFor();
  await owner.waitForFunction((previous) => {
    const field = document.querySelector('#web-account-code #web-issued-code');
    return field && field.value.trim() !== previous;
  }, dispatcherCode);
  const viewerCode = (await owner.locator('#web-account-code #web-issued-code').inputValue()).trim();
  const viewerId = await viewerCard.locator('[data-revoke]').getAttribute('data-revoke');
  assert.ok(dispatcherCode?.length >= 32 && viewerCode?.length >= 32, 'Issued access codes must be high entropy.');
  assert.notEqual(dispatcherCode, viewerCode, 'Different people must receive different codes.');
  assert.ok(dispatcherId && viewerId, 'Admin must return member IDs for revoke/rotate actions.');

  async function login(context, credential, device, newPassword = null, source = `fixture-${device}`) {
    await context.setExtraHTTPHeaders({ 'x-real-ip': source });
    const page = await context.newPage();
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#web-auth-mode').selectOption('login');
    await page.locator('#web-code').fill(credential);
    await page.locator('#web-device').fill(device);
    await page.locator('#team-web-auth button[type="submit"]').click();
    let password = credential;
    if (/^[A-Za-z0-9_-]{43}$/.test(credential)) {
      assert.equal((await sameOriginJson(page, '/web/session')).body.member, null, 'Recovery code must not grant board access before a password is set.');
      password = newPassword ?? `Fixture-${device}-password`;
      await page.locator('#web-new-password').fill(password);
      await page.locator('#web-confirm-password').fill(password);
      await page.locator('#web-set-password').click();
    }
    await page.locator('#team-web-auth').waitFor({ state: 'detached' });
    const session = await sameOriginJson(page, '/web/session');
    assert.equal(session.status, 200);
    assert.ok(session.body.member, 'Successful password or completed recovery setup must set a browser session.');
    assert.equal(await page.locator('#web-code').count(), 0, 'Login code must be cleared from the auth form.');
    return { page, session: session.body, password };
  }

  const dispatchContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const dispatch = await login(dispatchContext, dispatcherCode, 'dispatcher-laptop');
  assert.equal(dispatch.session.member.role, 'dispatcher');
  assert.equal(dispatch.session.member.name, 'CI Manager');

  const secondDeviceContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const secondDevice = await login(secondDeviceContext, dispatch.password, 'dispatcher-phone', dispatch.password);
  assert.equal(secondDevice.session.member.id, dispatch.session.member.id, "Same person's code must identify the same account on a second device.");
  assert.notEqual(secondDevice.session.member.device, dispatch.session.member.device, 'Each device session should record its own device label.');

  const seeded = await preferenceBoard(dispatch.page);
  assert.equal(seeded.body.data.settings.preferred_priority_tag_or_prefix, 'FIXTURE-OWNER');
  assert.deepEqual(seeded.body.data.settings.hidden_issue_codes, ['duplicate']);
  assert.deepEqual(seeded.body.data.settings.alert_colors, { duplicate: 'amber' });
  assert.equal((await updateRules(owner, { preferred_priority_tag_or_prefix: 'FIXTURE-NEW' })).status, 200);
  assert.equal((await preferenceBoard(dispatch.page)).body.data.settings.preferred_priority_tag_or_prefix, 'FIXTURE-OWNER');
  const auditBefore = await sameOriginJson(owner, '/web/audit');
  const privateSave = await updateRules(dispatch.page, {
    preferred_priority_tag_or_prefix: 'FIXTURE-DISPATCH',
    priority_tour_match_regex: 'fixture-priority',
    hidden_issue_codes: [],
    alert_colors: { duplicate: 'mint' },
  });
  assert.equal(privateSave.status, 200);
  assert.equal(privateSave.body.data.revision, seeded.body.data.revision);
  assert.equal(privateSave.body.preferences_revision, 1);
  assert.equal((await preferenceBoard(secondDevice.page)).body.data.settings.preferred_priority_tag_or_prefix, 'FIXTURE-DISPATCH');
  assert.equal((await preferenceBoard(owner)).body.data.settings.preferred_priority_tag_or_prefix, 'FIXTURE-NEW');
  assert.deepEqual((await sameOriginJson(owner, '/web/audit')).body, auditBefore.body);
  assert.equal((await updateRules(dispatch.page, { retention_days: 1 })).status, 403);
  const sharedDriverRules = [{ driver_name: 'Synthetic Driver', preferred_unit: 'TRK-101' }];
  const sharedRules = await updateRules(dispatch.page, { driver_rules: sharedDriverRules });
  assert.equal(sharedRules.status, 200);
  assert.equal(sharedRules.body.data.revision, seeded.body.data.revision + 1);
  assert.equal((await preferenceBoard(owner)).body.data.settings.driver_rules[0].driver_name, 'Synthetic Driver');

  const priorDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const initialImportFixture = JSON.stringify({
    fleet: {
      'TRK-101': { make: 'Fixture Truck', sleep: false, status: 'Active', geo: true, note: '' },
      'SLP-201': { make: 'Fixture Sleeper', sleep: true, status: 'On hold', geo: false, note: 'Fixture service' },
      'DAY-302': { make: 'Fixture Daycab', sleep: false, status: 'Active', geo: true },
      'SLP-301': { make: 'Fixture Sleeper', sleep: true, status: 'Active', geo: false },
    },
    days: { [priorDate]: [
      { name: 'Fixture Driver', truck: 'TRK-101', time: '05:00', route: 'Solo 2', cycle: 'OK', solo: true, lock: true, exception: '' },
      { name: 'Fixture Alex', truck: '', time: '06:00', route: 'Local' },
      { name: 'Fixture Alexis', truck: '', time: '07:00', route: 'Local' },
    ] },
    updated: `${priorDate}T12:00:00Z`,
  });
  const importPreview = await sameOriginJson(owner, '/web/read', 'POST', {
    kind: 'preview_initial_import', json: initialImportFixture,
  });
  assert.equal(importPreview.status, 200, 'Owner must be able to preview the initial import.');
  assert.equal(importPreview.body.trucks, 4);
  assert.equal(importPreview.body.days, 1);
  assert.equal(importPreview.body.rows, 3);
  const nonOwnerPreview = await sameOriginJson(dispatch.page, '/web/read', 'POST', {
    kind: 'preview_initial_import', json: initialImportFixture,
  });
  assert.equal(nonOwnerPreview.status, 403, 'Only the owner may preview an initial import.');

  const defaultNotifications = await sameOriginJson(dispatch.page, '/web/notifications');
  assert.equal(defaultNotifications.status, 200);
  assert.equal(defaultNotifications.body.preferences.enabled, false);
  assert.equal(defaultNotifications.body.preferences.topic, '');
  const fixtureTopic = 'ci-fixture-topic-' + randomBytes(8).toString('hex');
  await dispatch.page.locator('[data-nav-view="rules"]').click();
  await dispatch.page.getByRole('tab', { name: 'Phone alerts' }).click();
  const phoneForm = dispatch.page.locator('#web-ntfy-form');
  await phoneForm.locator('[name="topic"]').fill(fixtureTopic);
  await phoneForm.locator('[name="lead_minutes"]').fill('30');
  await phoneForm.getByRole('button', { name: 'Save settings' }).click();
  await phoneForm.getByText('Phone alert settings saved.', { exact: true }).waitFor();
  const sameAccountNotifications = await sameOriginJson(secondDevice.page, '/web/notifications');
  assert.equal(sameAccountNotifications.body.preferences.topic, fixtureTopic);
  assert.equal(sameAccountNotifications.body.preferences.lead_minutes, 30);
  assert.equal(sameAccountNotifications.body.preferences.enabled, false, 'CI must never enable real outbound alerts.');
  const otherAccountNotifications = await sameOriginJson(owner, '/web/notifications');
  assert.equal(otherAccountNotifications.body.preferences.topic, '', 'Another account cannot read a private topic.');
  const suppliedDestination = await sameOriginJson(dispatch.page, '/web/notifications', 'PUT', {
    ...sameAccountNotifications.body.preferences,
    endpoint: 'https://ntfy.invalid',
  });
  assert.equal(suppliedDestination.status, 422, 'Browser cannot set the operator-controlled destination.');
  const signedOut = await browser.newContext({ ignoreHTTPSErrors: true });
  const guest = await signedOut.newPage();
  await guest.goto(`${origin}/`);
  assert.equal((await sameOriginJson(guest, '/web/notifications')).status, 401);
  await signedOut.close();

  const date = new Date().toISOString().slice(0, 10);
  const emptyBoard = await sameOriginJson(owner, `/web/board/${date}`);
  const imported = await sameOriginJson(owner, '/web/action', 'POST', {
    date, revision: emptyBoard.body.data.revision, kind: 'import_initial',
    json: initialImportFixture, confirmed: true,
  });
  assert.equal(imported.status, 200, 'Owner must be able to import fixture data into an empty workspace.');
  assert.equal(Object.keys(imported.body.data.fleet).length, 4);
  assert.deepEqual(imported.body.data.settings, emptyBoard.body.data.settings, 'Importing fleet and rows must not replace the recovery account’s web preferences or previously saved driver rules.');
  assert.equal(imported.body.preferences_revision, emptyBoard.body.preferences_revision);
  assert.equal((await preferenceBoard(dispatch.page)).body.data.settings.preferred_priority_tag_or_prefix, 'FIXTURE-DISPATCH');
  const nonEmptyPreview = await sameOriginJson(owner, '/web/read', 'POST', {
    kind: 'preview_initial_import', json: initialImportFixture,
  });
  assert.equal(nonEmptyPreview.status, 422, 'Initial import preview must reject a non-empty workspace.');
  const nonEmptyImport = await sameOriginJson(owner, '/web/action', 'POST', {
    date, revision: imported.body.data.revision, kind: 'import_initial',
    json: initialImportFixture, confirmed: true,
  });
  assert.equal(nonEmptyImport.status, 422, 'Initial import must not overwrite an existing workspace.');
  const before = await sameOriginJson(dispatch.page, `/web/board/${date}`);
  assert.equal(before.status, 200);
  assert.ok(before.body.carryover_rows.some(entry => entry.origin_date === priorDate && entry.row.truck === 'TRK-101'), 'Yesterday’s Solo 2 must appear on the board without a date marker entered on the route.');
  assert.ok(!before.body.spares.includes('TRK-101'), 'The carried-over truck must not appear as a spare.');
  const expectedSpares = 'Daycabs\n------\nDAY-302 [Geotab issue]\n\nSleepers\n------\nSLP-301';
  for (const page of [owner, dispatch.page]) {
    const copied = await sameOriginJson(page, '/web/read', 'POST', { kind: 'copy_spares', date });
    assert.equal(copied.status, 200);
    assert.equal(copied.body, expectedSpares, 'Every account gets the same grouped spare format, excluding held and carryover trucks.');
  }

  const reserved = await sameOriginJson(dispatch.page, '/web/action', 'POST', {
    date, revision: before.body.data.revision, kind: 'add_assignment_row',
    row: { name: 'Fictional CI Reserve Check', truck: 'TRK-101', time: '08:00', route: 'Local' },
  });
  assert.equal(reserved.status, 422, 'The browser must refuse to reassign a carried-over truck.');
  const mutation = await sameOriginJson(dispatch.page, '/web/action', 'POST', {
    date, revision: before.body.data.revision, kind: 'add_assignment_row',
    row: { name: 'Fictional CI Driver', truck: '', time: '09:00', route: 'fixture-priority' },
  });
  assert.equal(mutation.status, 200, 'Dispatcher must be able to change the board.');
  const shared = await sameOriginJson(secondDevice.page, `/web/board/${date}`);
  assert.equal(shared.status, 200);
  assert.ok(!JSON.stringify(shared.body).includes(fixtureTopic), 'Shared board must never contain a personal topic.');
  assert.ok(shared.body.rows.some(row => row.name === 'Fictional CI Driver' && row.priority_tour), 'The actor’s personal tour rule must apply to the explicitly saved shared row.');
  assert.equal(shared.body.data.updated_by, dispatch.session.member.id, 'Saved attribution must come from the authenticated account, not a client-supplied username.');

  await secondDevice.page.reload({ waitUntil: 'domcontentloaded' });
  await secondDevice.page.locator('#team-web-auth').waitFor({ state: 'detached' });
  await secondDevice.page.locator('[data-nav-view="board"]').click();
  await secondDevice.page.locator('#board-list').getByText('Fictional CI Driver', { exact: true }).waitFor({ state: 'visible' });
  await secondDevice.page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await secondDevice.page.locator('[data-act="copysp"]').click();
  await secondDevice.page.waitForFunction(async expected => (await navigator.clipboard.readText()) === expected, expectedSpares);

  const suggestions = () => secondDevice.page.locator('datalist#names option').evaluateAll(nodes => nodes.map(node => node.value));
  await secondDevice.page.locator('[data-act="add"]').click();
  assert.ok((await suggestions()).includes('Fictional CI Driver'), 'A different device must suggest a driver saved to the shared board.');
  await secondDevice.page.locator('.modal [data-close-modal]').first().click();
  assert.ok(shared.body.data.driver_names.includes('Fictional CI Driver'), 'Saved drivers are recorded separately from assignment history.');
  await secondDevice.page.locator('#tb-tomorrow').click();
  await secondDevice.page.waitForFunction(() => document.querySelector('#tb-tomorrow')?.getAttribute('aria-pressed') === 'true');
  await secondDevice.page.locator('#board-list').getByText('No drivers on this day yet').waitFor({ state: 'visible' });
  await secondDevice.page.locator('[data-act="add"]').click();
  const known = await suggestions();
  assert.ok(known.includes('Fixture Alex') && known.includes('Fixture Alexis'), 'A blank future day still offers historically saved drivers.');
  await secondDevice.page.locator('.modal [data-close-modal]').first().click();
  await secondDevice.page.locator('#tb-today').click();

  const dispatcherUndoState = await sameOriginJson(dispatch.page, `/web/board/${date}`);
  const ownerUndoState = await sameOriginJson(owner, `/web/board/${date}`);
  assert.equal(dispatcherUndoState.body.can_undo, true, 'The member who made the latest edit must be able to undo it.');
  assert.equal(ownerUndoState.body.can_undo, false, 'A different member must not see the dispatcher undo as available.');
  const deniedUndo = await sameOriginJson(owner, '/web/action', 'POST', {
    date, revision: ownerUndoState.body.data.revision, kind: 'undo',
  });
  assert.equal(deniedUndo.status, 409, 'Another member cannot undo someone else’s edit.');
  const undo = await sameOriginJson(dispatch.page, '/web/action', 'POST', {
    date, revision: dispatcherUndoState.body.data.revision, kind: 'undo',
  });
  assert.equal(undo.status, 200, 'The member who made the latest edit must be able to undo it.');
  const afterUndo = await sameOriginJson(secondDevice.page, `/web/board/${date}`);
  assert.ok(!afterUndo.body.rows.some(row => row.name === 'Fictional CI Driver'), 'Undo must revert the dispatcher edit across devices.');
  const coworkerEdit = await sameOriginJson(owner, '/web/action', 'POST', {
    date, revision: afterUndo.body.data.revision, kind: 'add_assignment_row',
    row: { name: 'Fictional Owner Driver', truck: '', time: '10:00', route: 'Local' },
  });
  assert.equal(coworkerEdit.status, 200, 'Owner/editor can make a later workspace change.');
  const staleEdit = await sameOriginJson(dispatch.page, '/web/action', 'POST', {
    date, revision: mutation.body.data.revision, kind: 'add_assignment_row',
    row: { name: 'Stale Fictional Driver', truck: '', time: '11:00', route: 'Local' },
  });
  assert.equal(staleEdit.status, 409, 'A stale board revision must not overwrite a coworker’s newer change.');

  const viewerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const viewer = await login(viewerContext, viewerCode, 'viewer-tablet');
  assert.equal(viewer.session.member.role, 'viewer');
  const viewerAudit = await sameOriginJson(viewer.page, '/web/audit');
  const viewerDeniedAuditDelete = await sameOriginJson(viewer.page, '/web/audit', 'DELETE', { ids: [viewerAudit.body[0].id] });
  assert.equal(viewerDeniedAuditDelete.status, 403, 'Viewers must not delete selected workspace audit history.');
  const viewerBoard = await sameOriginJson(viewer.page, `/web/board/${date}`);
  assert.equal(viewerBoard.status, 200, 'Viewer should be able to read the board.');
  assert.equal((await sameOriginJson(viewer.page, '/web/notifications')).body.preferences.topic, '', 'Viewer can manage personal notifications, never someone else’s.');
  const denied = await sameOriginJson(viewer.page, '/web/action', 'POST', {
    date, revision: viewerBoard.body.data.revision, kind: 'add_assignment_row', row: { name: 'Should Not Persist', truck: '' },
  });
  assert.equal(denied.status, 403, 'Viewer must not mutate the board.');
  await viewer.page.locator('#board-list').getByText('Fictional Owner Driver', { exact: true }).waitFor();
  assert.equal(await viewer.page.locator('[data-act="add"], [data-act="paste"], [data-act="undo"], [data-act^="edit:"], [data-act="fix"]:visible').count(), 0, 'Read-only accounts get no board editing controls.');
  assert.equal(await viewer.page.locator('button.truck:not([disabled])').count(), 0, 'Read-only accounts cannot open the truck chooser.');
  await viewer.page.locator('[data-nav-view="fleet"]').click();
  await viewer.page.locator('.fleet .row').first().waitFor();
  assert.equal(await viewer.page.locator('[data-act="add"], [data-act="trucks"], [data-act="issues"], [data-act^="edit:"]').count(), 0, 'Read-only accounts get no fleet editing controls.');
  await viewer.page.locator('[data-nav-view="rules"]').click();
  await viewer.page.getByRole('tab', { name: 'Driver rules' }).click();
  assert.equal(await viewer.page.locator('[data-act^="rule:"]').count(), 0, 'Read-only accounts cannot change driver rules.');
  await viewer.page.getByRole('tab', { name: 'Workspace' }).click();
  assert.equal(await viewer.page.locator('select[name="days"]').isDisabled(), true);
  assert.equal(await viewer.page.locator('input[name="import"]').count(), 0);
  const viewerFix = await sameOriginJson(viewer.page, '/web/action', 'POST', { date, revision: viewerBoard.body.data.revision, kind: 'fix_problems' });
  assert.equal(viewerFix.status, 403, 'Viewer must not choose trucks.');

  // One press gives every waiting driver a truck, and one undo takes them all back.
  await owner.reload();
  await owner.locator('[data-nav-view="board"]').click();
  const beforeFix = (await sameOriginJson(owner, `/web/board/${date}`)).body;
  await owner.locator('[data-act="fix"]').click();
  await owner.locator('.toast button').waitFor();
  const afterFix = (await sameOriginJson(owner, `/web/board/${date}`)).body;
  const filled = rows => rows.filter(row => row.truck).length;
  assert.ok(filled(afterFix.rows) > filled(beforeFix.rows), 'Choosing trucks must fill waiting drivers.');
  assert.equal(afterFix.data.revision, beforeFix.data.revision + 1, 'It is saved as one change.');
  await owner.locator('.toast button').click();
  await owner.waitForFunction(() => document.querySelector('.toast')?.textContent?.startsWith('Undid'));
  assert.deepEqual((await sameOriginJson(owner, `/web/board/${date}`)).body.rows, beforeFix.rows);
  await owner.locator('#tb-qr-sync').click();

  const noAdmin = await sameOriginJson(viewer.page, '/web/admin', 'POST', { name: 'Nope', role: 'dispatcher' });
  assert.equal(noAdmin.status, 403, 'Viewer must not issue account codes.');

  // The recovery account remains a real, distinct account. A delegated
  // administrator gets only the dispatcher directory and management scope.
  await owner.locator('#web-add-account input[name="name"]').fill('CI Team Administrator');
  await owner.locator('#web-add-account select[name="role"]').selectOption('team_admin');
  await owner.locator('#web-add-account button[type="submit"]').click();
  const teamAdminCard = owner.locator('.ys-web-account').filter({ hasText: 'CI Team Administrator' });
  await teamAdminCard.locator('[data-rotate]').waitFor();
  const teamAdminCode = (await owner.locator('#web-account-code #web-issued-code').inputValue()).trim();
  const teamAdminContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const teamAdmin = await login(teamAdminContext, teamAdminCode, 'admin-browser', '563907');
  assert.equal(teamAdmin.session.member.role, 'team_admin');
  const ownerId = ownerSession.body.member.id;
  const adminDirectory = await sameOriginJson(teamAdmin.page, '/web/admin');
  assert.equal(adminDirectory.status, 200);
  assert.deepEqual(adminDirectory.body.map(({ member }) => member.id), [dispatcherId]);
  const fullDirectory = await sameOriginJson(owner, '/web/admin');
  assert.ok(fullDirectory.body.some(({ member }) => member.id === ownerId && member.role === 'owner'));
  assert.ok(fullDirectory.body.some(({ member }) => member.id === teamAdmin.session.member.id));
  assert.equal((await sameOriginJson(dispatch.page, '/web/admin')).status, 403);
  assert.equal((await sameOriginJson(viewer.page, '/web/admin')).status, 403);

  await teamAdmin.page.locator('#tb-qr-sync').click();
  await teamAdmin.page.locator('.ys-web-account').filter({ hasText: 'CI Manager' }).waitFor();
  assert.equal(await teamAdmin.page.locator('.ys-web-account').count(), 1);
  assert.deepEqual(await teamAdmin.page.locator('#web-add-account select[name="role"] option').evaluateAll(nodes => nodes.map(node => node.value)), ['dispatcher']);
  for (const role of ['owner', 'team_admin', 'viewer']) {
    assert.equal((await sameOriginJson(teamAdmin.page, '/web/admin', 'POST', { name: 'No escalation', role })).status, 403);
  }
  for (const id of [ownerId, teamAdmin.session.member.id, viewerId, '000000000000000000000000']) {
    assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${id}/rotate`, 'POST')).status, 404);
    assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${id}`, 'DELETE')).status, 404);
    assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${id}/recovery`, 'DELETE')).status, 404);
  }
  assert.equal((await sameOriginJson(owner, '/web/session')).body.member.role, 'owner');
  assert.equal((await updateRules(teamAdmin.page, { retention_days: 1 })).status, 403);
  assert.equal((await sameOriginJson(teamAdmin.page, '/web/read', 'POST', {
    kind: 'preview_initial_import', json: initialImportFixture,
  })).status, 403);
  assert.equal((await sameOriginJson(teamAdmin.page, '/web/action', 'POST', {
    date, revision: coworkerEdit.body.data.revision, kind: 'import_initial',
    json: initialImportFixture, confirmed: true,
  })).status, 403);

  const adminBoard = await sameOriginJson(teamAdmin.page, `/web/board/${date}`);
  assert.equal(adminBoard.status, 200);
  assert.ok(adminBoard.body.rows.some(row => row.name === 'Fictional Owner Driver'), 'Owner edits remain shared.');
  assert.equal(adminBoard.body.data.updated_by, '', 'Shared board metadata must not identify the recovery account.');
  assert.ok(!JSON.stringify(adminBoard.body).includes(ownerId));
  assert.equal((await sameOriginJson(owner, `/web/board/${date}`)).body.data.updated_by, ownerId);
  const adminEdit = await sameOriginJson(teamAdmin.page, '/web/action', 'POST', {
    date, revision: adminBoard.body.data.revision, kind: 'add_assignment_row',
    row: { name: 'Fictional Team Admin Driver', truck: '' },
  });
  assert.equal(adminEdit.status, 200, 'Team administrators can edit assignments like dispatchers.');
  const adminCreated = await sameOriginJson(teamAdmin.page, '/web/admin', 'POST', {
    name: 'CI Scoped Dispatcher', role: 'dispatcher',
  });
  assert.equal(adminCreated.status, 200);
  assert.equal(adminCreated.body.member.role, 'dispatcher');
  const scopedId = adminCreated.body.member.id;
  const scopedContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const scopedDispatcher = await login(scopedContext, adminCreated.body.code, 'scoped-browser');
  assert.deepEqual((await preferenceBoard(scopedDispatcher.page)).body.data.settings,
    (await preferenceBoard(owner)).body.data.settings, 'Scoped invites use workspace recovery defaults, not the admin’s preferences.');
  const adminRotated = await sameOriginJson(teamAdmin.page, `/web/admin/${scopedId}/rotate`, 'POST');
  assert.equal(adminRotated.status, 200);
  assert.notEqual(adminRotated.body.code, adminCreated.body.code);
  assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${scopedId}/recovery`, 'DELETE')).status, 204);
  assert.equal((await sameOriginJson(scopedDispatcher.page, '/web/session')).body.member.id, scopedId);
  assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${scopedId}`, 'DELETE')).status, 204);
  assert.equal((await sameOriginJson(scopedDispatcher.page, '/web/session')).body.member, null);
  await scopedContext.close();

  const audit = await sameOriginJson(owner, '/web/audit');
  assert.equal(audit.status, 200);
  for (const page of [teamAdmin.page, dispatch.page, viewer.page]) {
    const sharedAudit = await sameOriginJson(page, '/web/audit');
    assert.equal(sharedAudit.status, 200);
    assert.deepEqual(sharedAudit.body, audit.body, 'All accounts see the same shared audit history.');
  }
  assert.ok(audit.body.some(entry => entry.name === 'CI Team Administrator'), 'Delegated actions remain attributable.');
  assert.ok(audit.body.every(entry => entry.name !== 'CI Owner' && entry.device !== 'owner-browser'));
  const privateStore = JSON.parse(await readFile(storePath, 'utf8'));
  assert.ok(privateStore.audit.some(entry => entry.member_id === ownerId),
    'Recovery account activity remains in the private operator record.');
  const auditText = JSON.stringify(audit.body);
  for (const secret of [setupCode, issuedCode, dispatcherCode, viewerCode, teamAdminCode, adminCreated.body.code, adminRotated.body.code, fixtureTopic, ownerPassword, dispatch.password, teamAdmin.password, scopedDispatcher.password, viewer.password]) {
    assert.ok(!auditText.includes(secret), 'Audit output must not leak setup/access codes.');
  }

  await owner.locator('#web-team-close').click();
  await owner.locator('#tb-qr-sync').click();
  const auditBeforeClear = await sameOriginJson(owner, '/web/audit');
  assert.ok(auditBeforeClear.body.length > 2, 'Fixture should have audit history to select from.');
  const boardBeforeClear = await sameOriginJson(owner, `/web/board/${date}`);
  const accountsBeforeClear = await sameOriginJson(owner, '/web/admin');
  const deniedAuditClear = await sameOriginJson(dispatch.page, '/web/audit', 'DELETE', { ids: [auditBeforeClear.body[0].id] });
  assert.equal(deniedAuditClear.status, 403, 'Editors must not delete selected workspace audit history.');
  const deniedAdminDelete = await sameOriginJson(teamAdmin.page, '/web/audit', 'DELETE', { ids: [auditBeforeClear.body[0].id] });
  assert.equal(deniedAdminDelete.status, 403, 'Team administrators must not delete selected audit history.');
  const privateEntryId = privateStore.audit.find(entry => entry.member_id === ownerId).id;
  assert.ok(privateEntryId);
  const deniedPrivateDelete = await sameOriginJson(owner, '/web/audit', 'DELETE', {
    ids: [auditBeforeClear.body[0].id, privateEntryId],
  });
  assert.equal(deniedPrivateDelete.status, 409, 'Private recovery activity must never be selectable for deletion.');
  assert.equal(await teamAdmin.page.locator('#web-clear-audit').count(), 0, 'Team administrators must not see the delete control.');
  assert.deepEqual((await sameOriginJson(owner, '/web/audit')).body, auditBeforeClear.body, 'A denied editor delete must leave the audit log intact.');
  assert.equal(await owner.locator('#web-clear-audit').count(), 1, 'Only the owner UI should show selected-entry deletion.');
  assert.equal(await dispatch.page.locator('#web-clear-audit').count(), 0, 'Dispatcher UI must not expose selected-entry deletion.');
  await owner.locator('#web-audit-details summary').click();
  const selectedIds = auditBeforeClear.body.slice(0, 2).map(entry => entry.id);
  for (const id of selectedIds) await owner.locator(`#web-audit-list input[data-audit-id="${id}"]`).check();
  assert.equal(await owner.locator('#web-clear-audit').textContent(), 'Delete selected activity (2)');
  owner.once('dialog', dialog => dialog.dismiss());
  await owner.locator('#web-clear-audit').click();
  assert.deepEqual((await sameOriginJson(owner, '/web/audit')).body, auditBeforeClear.body, 'Canceling confirmation must make no changes.');
  owner.once('dialog', dialog => dialog.accept());
  await owner.locator('#web-clear-audit').click();
  await owner.getByText('Deleted 2 selected activity entries.', { exact: true }).waitFor();
  assert.equal(await owner.locator('#web-clear-audit').isDisabled(), true, 'Delete button returns to disabled when no rows remain selected.');
  const afterSelectedDelete = await sameOriginJson(owner, '/web/audit');
  assert.equal(afterSelectedDelete.status, 200);
  assert.deepEqual(afterSelectedDelete.body.map(entry => entry.id), auditBeforeClear.body.filter(entry => !selectedIds.includes(entry.id)).map(entry => entry.id), 'Owner deletion removes only the selected entry IDs and preserves all unselected history.');
  const staleDelete = await sameOriginJson(owner, '/web/audit', 'DELETE', { ids: [selectedIds[0]] });
  assert.equal(staleDelete.status, 409, 'Unknown/stale entry IDs are rejected without deleting other entries.');
  assert.deepEqual((await sameOriginJson(owner, '/web/audit')).body, afterSelectedDelete.body, 'A stale delete request must leave audit history untouched.');
  assert.deepEqual((await sameOriginJson(owner, `/web/board/${date}`)).body, boardBeforeClear.body, 'Selected audit deletion must not change board data or revision.');
  assert.deepEqual((await sameOriginJson(owner, '/web/admin')).body, accountsBeforeClear.body, 'Selected audit deletion must not change team accounts.');
  await owner.reload();
  assert.deepEqual((await sameOriginJson(owner, '/web/audit')).body, afterSelectedDelete.body, 'Selective deletion must persist across reload.');
  assert.deepEqual((await sameOriginJson(teamAdmin.page, '/web/audit')).body, afterSelectedDelete.body);
  const persistedAfterDelete = JSON.parse(await readFile(storePath, 'utf8'));
  assert.ok(persistedAfterDelete.audit.some(entry => entry.id === privateEntryId));
  await owner.locator('#tb-qr-sync').click();
  for (const context of [ownerContext, dispatchContext, secondDeviceContext, viewerContext, teamAdminContext]) {
    const state = await context.storageState();
    const persistent = JSON.stringify(state.origins ?? []);
    assert.ok(!persistent.includes(dispatcherCode) && !persistent.includes(viewerCode), 'Access codes must not be stored in browser local/session storage.');
    const activePage = context.pages()[0];
    const webStorage = await activePage.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
    assert.ok(!webStorage.includes(dispatcherCode) && !webStorage.includes(viewerCode), 'Access codes must not remain in localStorage or sessionStorage.');
    const sessionCookie = state.cookies.find(cookie => cookie.name === '__Host-yardshift');
    assert.ok(sessionCookie?.httpOnly && sessionCookie?.secure && sessionCookie?.sameSite === 'Strict', 'Browser session must use Secure, HttpOnly, SameSite=Strict cookie.');
  }

  owner.once('dialog', dialog => dialog.accept());
  await dispatcherCard.locator('[data-rotate]').click();
  await owner.waitForFunction((previous) => {
    const field = document.querySelector('#web-account-code #web-issued-code');
    return field && field.value.trim() !== previous;
  }, dispatcherCode);
  const newCode = (await owner.locator('#web-account-code #web-issued-code').inputValue()).trim();
  assert.ok(newCode?.length >= 32 && newCode !== dispatcherCode, 'Rotation must issue a distinct high-entropy code.');
  const staleSession = await sameOriginJson(dispatch.page, '/web/session');
  assert.equal(staleSession.body.member?.id, dispatcherId, 'Rotating a recovery code must not sign out an active password session.');
  assert.equal((await sameOriginJson(secondDevice.page, '/web/session')).body.member?.id, dispatcherId, 'Recovery-code rotation must preserve other device sessions.');
  const oldLogin = await sameOriginJson(owner, '/web/login', 'POST', { code: dispatcherCode, device: 'old-code-check' });
  assert.notEqual(oldLogin.status, 200, 'Rotated access code must no longer log in.');
  const freshContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const fresh = await login(freshContext, newCode, 'dispatcher-new-device', 'Fixture-dispatcher-recovered-password');
  assert.equal(fresh.session.member.id, dispatcherId);
  assert.equal((await sameOriginJson(dispatch.page, '/web/session')).body.member, null, 'Password reset through the recovery code must revoke all old device sessions.');
  assert.equal((await sameOriginJson(secondDevice.page, '/web/session')).body.member, null, 'Password reset must revoke sessions on every device.');
  const secondRecoveryContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const recoveredAgain = await login(secondRecoveryContext, newCode, 'dispatcher-recovery-again', 'Fixture-dispatcher-recovered-again');
  assert.equal(recoveredAgain.session.member.id, dispatcherId, 'Recovery code remains usable after a password reset.');
  assert.equal((await sameOriginJson(fresh.page, '/web/session')).body.member, null, 'A subsequent recovery reset must revoke the earlier session.');
  const oldPassword = await sameOriginJson(secondDevice.page, '/web/login', 'POST', { code: fresh.password, device: 'old-password-check' });
  assert.equal(oldPassword.status, 401, 'Password replaced by recovery must no longer authenticate.');

  const duplicateContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await duplicateContext.setExtraHTTPHeaders({ 'x-real-ip': 'duplicate-password-test' });
  const duplicatePage = await duplicateContext.newPage();
  await duplicatePage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await duplicatePage.locator('#web-code').fill(viewerCode);
  await duplicatePage.locator('#web-device').fill('duplicate-password-test');
  await duplicatePage.locator('#team-web-auth button[type="submit"]').click();
  await duplicatePage.locator('#web-new-password').waitFor();
  const weak = await sameOriginJson(duplicatePage, '/web/password', 'POST', { password: '123456', confirm: '123456' });
  assert.equal(weak.status, 422, 'Obvious common passwords must be rejected without a composition rule.');
  const duplicate = await sameOriginJson(duplicatePage, '/web/password', 'POST', { password: recoveredAgain.password, confirm: recoveredAgain.password });
  assert.equal(duplicate.status, 409, 'Two team accounts must not share the same password.');
  const codeCollision = await sameOriginJson(duplicatePage, '/web/password', 'POST', { password: viewerCode, confirm: viewerCode });
  assert.equal(codeCollision.status, 409, 'An active recovery code must not shadow a chosen password.');
  const viewerUniquePassword = 'Fixture-viewer-reset-password';
  await duplicatePage.locator('#web-new-password').fill(viewerUniquePassword);
  await duplicatePage.locator('#web-confirm-password').fill(viewerUniquePassword);
  await duplicatePage.locator('#web-set-password').click();
  await duplicatePage.locator('#team-web-auth').waitFor({ state: 'detached' });

  owner.once('dialog', dialog => dialog.accept());
  await owner.locator(`.ys-web-account [data-disable-recovery="${viewerId}"]`).click();
  await owner.waitForFunction(id => {
    return document.querySelector(`[data-rotate="${id}"]`) && !document.querySelector(`[data-disable-recovery="${id}"]`);
  }, viewerId);
  const disabledContext = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { 'x-real-ip': 'recovery-disabled-test' } });
  const disabledPage = await disabledContext.newPage();
  await disabledPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await disabledPage.locator('#web-code').fill(viewerCode);
  await disabledPage.locator('#web-device').fill('disabled-code-test');
  await disabledPage.locator('#team-web-auth button[type="submit"]').click();
  await disabledPage.waitForFunction(() => document.querySelector('#web-auth-error')?.textContent?.trim());
  assert.equal(await disabledPage.locator('#web-new-password').count(), 0, 'Disabled recovery code must not open password reset.');
  assert.ok(await sameOriginJson(disabledPage, '/web/session').then(r => !r.body.member), 'Recovery code must never grant a board session.');

  const rateContext = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { 'x-real-ip': 'rate-limit-test' } });
  const ratePage = await rateContext.newPage();
  await ratePage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  let finalStatus;
  for (let attempt = 0; attempt < 21; attempt++) {
    finalStatus = (await sameOriginJson(ratePage, '/web/login', 'POST', { code: `wrong-credential-${attempt}`, device: 'rate-limit-test' })).status;
    if (finalStatus === 429) break;
  }
  assert.equal(finalStatus, 429, 'Repeated failed password attempts must be throttled by source IP.');

  const ownerSecondContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const ownerSecond = await login(ownerSecondContext, ownerPassword, 'owner-second-device', ownerPassword);
  assert.equal(ownerSecond.session.member.role, 'owner');
  await owner.locator('#web-logout').click();
  await owner.locator('#web-auth-mode').selectOption('recover');
  await owner.locator('#web-code').fill(setupCode);
  await owner.locator('#web-device').fill('owner-recovery-device');
  await owner.locator('#team-web-auth button[type="submit"]').click();
  const rotatedOwnerCode = (await owner.locator('#web-issued-code').inputValue()).trim();
  assert.ok(rotatedOwnerCode.length >= 32 && rotatedOwnerCode !== issuedCode, 'Root-secret recovery must rotate the owner recovery code.');
  await owner.locator('#web-new-password').fill('Fixture-owner-recovered-password');
  await owner.locator('#web-confirm-password').fill('Fixture-owner-recovered-password');
  await owner.locator('#web-set-password').click();
  await owner.locator('#team-web-auth').waitFor({ state: 'detached' });
  assert.equal((await sameOriginJson(ownerSecond.page, '/web/session')).body.member, null, 'Owner password recovery must revoke prior owner sessions.');
  const replay = await sameOriginJson(owner, '/web/password', 'POST', { password: 'Fixture-replayed-password', confirm: 'Fixture-replayed-password' });
  assert.equal(replay.status, 401, 'Password-reset challenge must be single-use.');
  await owner.locator('#tb-qr-sync').click();
  await viewerCard.locator('[data-revoke]').waitFor();
  owner.once('dialog', dialog => dialog.accept());
  await owner.locator(`.ys-web-account [data-revoke="${viewerId}"]`).click();
  await viewerCard.waitFor({ state: 'detached' });
  assert.equal((await sameOriginJson(viewer.page, '/web/session')).body.member, null, 'Revocation must invalidate the viewer on every device.');
  const revokedLogin = await sameOriginJson(owner, '/web/login', 'POST', { code: viewerCode, device: 'revoked-code-check' });
  assert.notEqual(revokedLogin.status, 200, 'Revoked code must no longer log in.');

  await recoveredAgain.page.locator('#tb-qr-sync').click();
  await recoveredAgain.page.locator('#web-logout').click();
  await recoveredAgain.page.locator('#team-web-auth').waitFor({ state: 'visible' });
  const afterLogout = await sameOriginJson(recoveredAgain.page, '/web/session');
  assert.equal(afterLogout.body.member, null, 'Logout must remove the browser session.');
  // All five people can complete onboarding from a shared office NAT. Invalid
  // setup attempts and fake challenge cookies must not consume that budget.
  const sharedIp = '192.0.2.55';
  const invalidContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const invalidPage = await invalidContext.newPage();
  await invalidPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  let setupLimited = false;
  for (let source = 0; source < 3; source++) {
    await invalidContext.setExtraHTTPHeaders({ 'x-real-ip': `192.0.2.${55 + source}` });
    for (let attempt = 0; attempt < 8; attempt++) {
      const badSetup = await sameOriginJson(invalidPage, '/web/recover', 'POST', {
        code: 'invalid-fixture-setup-code', device: 'synthetic-unauthenticated',
      });
      assert.ok([401, 429].includes(badSetup.status));
      setupLimited ||= badSetup.status === 429;
    }
  }
  assert.ok(setupLimited, 'Setup-secret guesses must be bounded independently.');
  await invalidContext.setExtraHTTPHeaders({ 'x-real-ip': sharedIp });
  await invalidContext.addCookies([{
    name: '__Host-yardshift-reset', value: randomBytes(32).toString('base64url'),
    url: origin, secure: true, httpOnly: true, sameSite: 'Strict',
  }]);
  for (let attempt = 0; attempt < 9; attempt++) {
    assert.equal((await sameOriginJson(invalidPage, '/web/password', 'POST', {
      password: 'Invalid-challenge-fixture', confirm: 'Invalid-challenge-fixture',
    })).status, 401, 'Invalid challenges must not spend legitimate reset attempts.');
  }
  await invalidContext.close();
  for (let index = 1; index <= 5; index++) {
    const invited = await sameOriginJson(owner, '/web/admin', 'POST', {
      name: `Office NAT Fixture ${index}`, role: 'dispatcher',
    });
    assert.equal(invited.status, 200);
    const teammate = await browser.newContext({ ignoreHTTPSErrors: true });
    const joined = await login(teammate, invited.body.code, `shared-office-${index}`, null, sharedIp);
    assert.equal(joined.session.member.id, invited.body.member.id);
    await teammate.close();
  }

  // Nothing may overlap, be cut off or leave the window, whatever its size, with long made-up values.
  const act = async (kind, extra) => {
    const current = (await sameOriginJson(owner, `/web/board/${date}`)).body;
    const result = await sameOriginJson(owner, '/web/action', 'POST', { date, revision: current.data.revision, kind, ...extra });
    assert.equal(result.status, 200, `${kind} must save the long fixture values.`);
  };
  await act('upsert_truck', { truck: { id: 'ABC123456', make: 'Fixture Maker With A Very Long Name', is_sleeper: false, status: 'Down', flagged: true, pinned_status: true, note: 'https://example.invalid/work-orders/000000000000000000000000000000', tags: [], updated_rev: 0 } });
  await act('add_assignment_row', { row: { name: 'Fictional Bartholomew Featherstonehaugh-Worthington', truck: 'ABC123456', time: '12:00', route: 'FIXTUREROUTEWITHOUTANYSPACES0123456789' } });
  await owner.reload();
  await owner.locator('.board .row').first().waitFor();
  const press = selector => owner.locator(`${selector} >> visible=true`).first().click();
  const screens = {
    assignments: () => press('[data-nav-view="board"], [data-bottom-view="board"]'),
    fleet: () => press('[data-nav-view="fleet"], [data-bottom-view="fleet"]'),
    'truck window': async () => { await screens.fleet(); await press('.fleet [data-act^="edit:"]'); },
    'truck history': async () => { await screens.fleet(); await press('[data-act="history"]'); await press('[data-history-back]'); },
    rules: () => press('[data-nav-view="rules"], [data-bottom-view="rules"]'),
    'team window': async () => {
      // The top bar's Team button is hidden on phones, where Rules opens the same window.
      if (await owner.locator('#tb-qr-sync').isVisible()) await press('#tb-qr-sync');
      else { await screens.rules(); await press('[data-act="tab:system"]'); await press('[data-act="team"]'); }
      await owner.locator('.ys-web-account').first().waitFor();
    },
  };
  for (const [width, height] of [[320, 640], [390, 844], [740, 360], [760, 800], [840, 900], [1100, 700], [1328, 880], [1920, 1080], [1280, 400]]) {
    await owner.setViewportSize({ width, height });
    for (const [screen, open] of Object.entries(screens)) {
      await open();
      await owner.waitForTimeout(300); // let entry animations finish
      assert.deepEqual(await owner.evaluate(layoutProblems), [], `Layout of ${screen} at ${width}x${height}`);
      await owner.keyboard.press('Escape');
    }
  }

  console.log('Browser smoke passed: invite-to-password setup, password login on second device, reusable recovery/reset/session revocation, duplicate-password rejection, disabled recovery, per-IP throttling, scoped team administration, common audit history, owner-only selective deletion, audit secrecy, logout, and layout at nine window sizes.');
} finally {
  await browser?.close().catch(() => {});
  if (proxy?.listening) await new Promise(resolvePromise => proxy.close(resolvePromise));
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM');
    await Promise.race([new Promise(resolvePromise => serverProcess.once('exit', resolvePromise)), delay(3000)]);
    if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL');
  }
  await rm(work, { recursive: true, force: true });
}
