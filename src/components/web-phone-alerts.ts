import { webRequest } from '../team-web-api';

interface Preferences {
  enabled: boolean;
  topic: string;
  lead_minutes: number;
  timezone: string;
  priority: number;
}

interface Settings {
  endpoint: string;
  preferences: Preferences;
}

export function webPhoneAlertsHtml(): string {
  return `
    <form class="studio-card card" id="web-ntfy-form">
      <div>
        <h2 class="card-title">Phone arrival alerts (ntfy)</h2>
        <p class="card-desc">YardShift sends arrival reminders even when this tab is closed. Messages don’t include driver names, trucks, or routes.</p>
      </div>
      <fieldset id="web-ntfy-fields" disabled style="border:0;margin:0;padding:0;min-width:0;">
        <label class="field"><span class="field-label"><input type="checkbox" name="enabled"> Enable phone alerts for my account</span></label>
        <div class="form-grid">
          <label class="field">
            <span class="field-label">Your ntfy topic</span>
            <input class="input" type="password" name="topic" maxlength="64" pattern="[A-Za-z0-9_\\-]{1,64}" autocomplete="off" placeholder="Enter your topic name">
            <span class="field-hint">Only you can see this here. On a public ntfy server, use a long random topic and keep it to yourself.</span>
          </label>
          <label class="field">
            <span class="field-label">Notify minutes before arrival</span>
            <input class="input tabular" name="lead_minutes" type="number" min="0" max="60" step="1" value="0" required>
          </label>
          <label class="field">
            <span class="field-label">Schedule timezone</span>
            <select class="input" name="timezone">
              <option value="America/Chicago">Central Time (US)</option>
              <option value="America/New_York">Eastern Time (US)</option>
              <option value="America/Denver">Mountain Time (US)</option>
              <option value="America/Los_Angeles">Pacific Time (US)</option>
              <option value="UTC">UTC</option>
            </select>
          </label>
          <label class="field">
            <span class="field-label">Alert priority</span>
            <select class="input" name="priority">
              <option value="1">Minimum</option>
              <option value="2">Low</option>
              <option value="3" selected>Normal</option>
              <option value="4">High</option>
              <option value="5">Urgent (rings loudly)</option>
            </select>
          </label>
        </div>
        <p class="field-hint">Workspace ntfy server: <span id="web-ntfy-endpoint"></span></p>
        <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn" id="web-ntfy-test">Send test alert</button>
          <button type="submit" class="btn">Save settings</button>
        </div>
      </fieldset>
      <p class="field-hint" role="status" id="web-ntfy-status"></p>
    </form>`;
}

export function mountWebPhoneAlerts(form: HTMLFormElement): () => Promise<void> {
  const fields = form.querySelector<HTMLFieldSetElement>('#web-ntfy-fields')!;
  const enabled = form.querySelector<HTMLInputElement>('[name="enabled"]')!;
  const topic = form.querySelector<HTMLInputElement>('[name="topic"]')!;
  const lead = form.querySelector<HTMLInputElement>('[name="lead_minutes"]')!;
  const timezone = form.querySelector<HTMLSelectElement>('[name="timezone"]')!;
  const priority = form.querySelector<HTMLSelectElement>('[name="priority"]')!;
  const endpoint = form.querySelector<HTMLElement>('#web-ntfy-endpoint')!;
  const feedback = form.querySelector<HTMLElement>('#web-ntfy-status')!;
  let saved: Preferences | undefined;
  let busy = false;

  function show(settings: Settings): void {
    const p = settings.preferences;
    enabled.checked = p.enabled;
    topic.value = p.topic;
    lead.value = String(p.lead_minutes);
    if (!Array.from(timezone.options).some(option => option.value === p.timezone)) {
      timezone.add(new Option(p.timezone, p.timezone));
    }
    timezone.value = p.timezone;
    priority.value = String(p.priority);
    endpoint.textContent = settings.endpoint;
    saved = p;
  }

  async function run(label: string, operation: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    fields.disabled = true;
    feedback.textContent = label;
    try {
      await operation();
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : 'Phone alert settings are unavailable.';
    } finally {
      busy = false;
      fields.disabled = !saved;
    }
  }

  function current(): Preferences {
    return {
      enabled: enabled.checked,
      topic: topic.value.trim(),
      lead_minutes: lead.valueAsNumber,
      timezone: timezone.value,
      priority: Number(priority.value),
    };
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const settings = current();
    if (settings.enabled && !settings.topic) {
      feedback.textContent = 'Enter your ntfy topic before enabling alerts.';
      topic.focus();
      return;
    }
    void run('Saving…', async () => {
      show(await webRequest<Settings>('notifications', 'PUT', settings));
      feedback.textContent = 'Phone alert settings saved.';
    });
  });
  form.querySelector('#web-ntfy-test')?.addEventListener('click', () => {
    const draft = current();
    if (!saved?.topic || (Object.keys(draft) as (keyof Preferences)[]).some(key => draft[key] !== saved?.[key])) {
      feedback.textContent = 'Save your settings before sending a test.';
      return;
    }
    void run('Sending test…', async () => {
      await webRequest<void>('notifications/test', 'POST');
      feedback.textContent = 'Test alert sent.';
    });
  });

  return async () => {
    if (saved) return;
    await run('Loading your phone alert settings…', async () => {
      show(await webRequest<Settings>('notifications'));
      feedback.textContent = '';
    });
  };
}
