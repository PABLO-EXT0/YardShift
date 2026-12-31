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
  assert.ok(issuedCode.length >= 32, 'Owner setup must issue a high-entropy persistent account code.');
  assert.notEqual(issuedCode, setupCode, 'Owner login code must differ from the server setup secret.');
  await owner.locator('#web-auth-continue').click();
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
  await owner.getByRole('button', { name: 'Team admin', exact: true }).click();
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

  async function login(context, code, device) {
    const page = await context.newPage();
    await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#web-auth-mode').selectOption('login');
    await page.locator('#web-code').fill(code);
    await page.locator('#web-device').fill(device);
    await page.locator('#team-web-auth button[type="submit"]').click();
    await page.locator('#team-web-auth').waitFor({ state: 'detached' });
    const session = await sameOriginJson(page, '/web/session');
    assert.equal(session.status, 200);
    assert.ok(session.body.member, 'Successful access-code login must set a browser session.');
    assert.equal(await page.locator('#web-code').count(), 0, 'Login code must be cleared from the auth form.');
    return { page, session: session.body };
  }

  const dispatchContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const dispatch = await login(dispatchContext, dispatcherCode, 'dispatcher-laptop');
  assert.equal(dispatch.session.member.role, 'dispatcher');
  assert.equal(dispatch.session.member.name, 'CI Manager');

  const secondDeviceContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const secondDevice = await login(secondDeviceContext, dispatcherCode, 'dispatcher-phone');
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
  assert.equal(importPreview.body.trucks, 2);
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
  await dispatch.page.getByRole('tab', { name: 'Phone Alerts (ntfy)' }).click();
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
  assert.equal(Object.keys(imported.body.data.fleet).length, 2);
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
  await secondDevice.page.locator('#btn-add-row').click();
  const driverInput = secondDevice.page.locator('#row-composer-form input[name="name"]');
  await driverInput.fill('fictional ci');
  const driverSuggestion = secondDevice.page.getByRole('option', { name: 'Fictional CI Driver' });
  await driverSuggestion.waitFor({ state: 'visible' });
  await driverInput.press('ArrowDown');
  await driverInput.press('Enter');
  assert.equal(await driverInput.inputValue(), 'Fictional CI Driver', 'A different device must suggest and keyboard-select a driver saved to the shared board.');
  await secondDevice.page.locator('#row-composer-form [data-close-modal]').click();
  assert.ok(shared.body.data.driver_names.includes('Fictional CI Driver'), 'Saved drivers are recorded separately from assignment history.');
  await secondDevice.page.locator('#tb-tomorrow').click();
  await secondDevice.page.waitForFunction(() => document.querySelector('#tb-tomorrow')?.classList.contains('btn-primary'));
  await secondDevice.page.locator('#board-list').getByText('No rows on this day yet').waitFor({ state: 'visible' });
  await secondDevice.page.locator('#btn-add-row').click();
  await driverInput.fill('fixture al');
  await secondDevice.page.getByRole('option', { name: 'Fixture Alex', exact: true }).waitFor({ state: 'visible' });
  await secondDevice.page.getByRole('option', { name: 'Fixture Alexis', exact: true }).click();
  assert.equal(await driverInput.inputValue(), 'Fixture Alexis', 'A blank future board offers both historically saved drivers and supports pointer selection.');
  await secondDevice.page.locator('#row-composer-form [data-close-modal]').click();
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
  const viewerBoard = await sameOriginJson(viewer.page, `/web/board/${date}`);
  assert.equal(viewerBoard.status, 200, 'Viewer should be able to read the board.');
  assert.equal((await sameOriginJson(viewer.page, '/web/notifications')).body.preferences.topic, '', 'Viewer can manage personal notifications, never someone else’s.');
  const denied = await sameOriginJson(viewer.page, '/web/action', 'POST', {
    date, revision: viewerBoard.body.data.revision, kind: 'add_assignment_row', row: { name: 'Should Not Persist', truck: '' },
  });
  assert.equal(denied.status, 403, 'Viewer must not mutate the board.');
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
  const teamAdmin = await login(teamAdminContext, teamAdminCode, 'admin-browser');
  assert.equal(teamAdmin.session.member.role, 'team_admin');
  const ownerId = ownerSession.body.member.id;
  const adminDirectory = await sameOriginJson(teamAdmin.page, '/web/admin');
  assert.equal(adminDirectory.status, 200);
  assert.deepEqual(adminDirectory.body.map(member => member.id), [dispatcherId]);
  const fullDirectory = await sameOriginJson(owner, '/web/admin');
  assert.ok(fullDirectory.body.some(member => member.id === ownerId && member.role === 'owner'));
  assert.ok(fullDirectory.body.some(member => member.id === teamAdmin.session.member.id));
  assert.equal((await sameOriginJson(dispatch.page, '/web/admin')).status, 403);
  assert.equal((await sameOriginJson(viewer.page, '/web/admin')).status, 403);

  await teamAdmin.page.getByRole('button', { name: 'Team admin', exact: true }).click();
  await teamAdmin.page.locator('.ys-web-account').filter({ hasText: 'CI Manager' }).waitFor();
  assert.equal(await teamAdmin.page.locator('.ys-web-account').count(), 1);
  assert.deepEqual(await teamAdmin.page.locator('#web-add-account select[name="role"] option').evaluateAll(nodes => nodes.map(node => node.value)), ['dispatcher']);
  for (const role of ['owner', 'team_admin', 'viewer']) {
    assert.equal((await sameOriginJson(teamAdmin.page, '/web/admin', 'POST', { name: 'No escalation', role })).status, 403);
  }
  for (const id of [ownerId, teamAdmin.session.member.id, viewerId, '000000000000000000000000']) {
    assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${id}/rotate`, 'POST')).status, 404);
    assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${id}`, 'DELETE')).status, 404);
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
  assert.equal((await sameOriginJson(scopedDispatcher.page, '/web/session')).body.member, null);
  assert.equal((await sameOriginJson(teamAdmin.page, `/web/admin/${scopedId}`, 'DELETE')).status, 204);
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
  for (const secret of [setupCode, issuedCode, dispatcherCode, viewerCode, teamAdminCode, adminCreated.body.code, adminRotated.body.code, fixtureTopic]) {
    assert.ok(!auditText.includes(secret), 'Audit output must not leak setup/access codes.');
  }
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
  assert.equal(staleSession.body.member, null, 'Rotating a code must invalidate existing sessions.');
  assert.equal((await sameOriginJson(secondDevice.page, '/web/session')).body.member, null, 'Rotation must sign the same account out on every device.');
  const oldLogin = await sameOriginJson(owner, '/web/login', 'POST', { code: dispatcherCode, device: 'old-code-check' });
  assert.notEqual(oldLogin.status, 200, 'Rotated access code must no longer log in.');
  const freshContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const fresh = await login(freshContext, newCode, 'dispatcher-new-device');
  assert.equal(fresh.session.member.id, dispatcherId);
  owner.once('dialog', dialog => dialog.accept());
  await owner.locator(`.ys-web-account [data-revoke="${viewerId}"]`).click();
  await viewerCard.waitFor({ state: 'detached' });
  assert.equal((await sameOriginJson(viewer.page, '/web/session')).body.member, null, 'Revocation must invalidate the viewer on every device.');
  const revokedLogin = await sameOriginJson(owner, '/web/login', 'POST', { code: viewerCode, device: 'revoked-code-check' });
  assert.notEqual(revokedLogin.status, 200, 'Revoked code must no longer log in.');

  await fresh.page.getByRole('button', { name: 'Team', exact: true }).click();
  await fresh.page.locator('#web-logout').click();
  await fresh.page.locator('#team-web-auth').waitFor({ state: 'visible' });
  const afterLogout = await sameOriginJson(fresh.page, '/web/session');
  assert.equal(afterLogout.body.member, null, 'Logout must remove the browser session.');
  console.log('Browser smoke passed: owner setup, shared dispatcher sessions, board write/read, scoped team administrator, viewer denial, common audit history, code rotation/revocation, and logout.');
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
