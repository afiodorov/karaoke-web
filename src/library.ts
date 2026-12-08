/**
 * "Add songs": search USDB and queue downloads, for the admin only.
 *
 * The server half is scripts/songd.py, behind /__songd. It downloads each
 * song, fixes its formats, makes the instrumental, checks the chart's timing
 * against the separated vocals, and only then puts it in the library and its
 * row in songs.json. This module asks, shows the queue, and tells the app to
 * reload the song list when a job finishes.
 *
 * Everyone else never sees the button: /__songd/me says who is admin, and
 * anywhere songd is not running (dev, a plain file server) it fails quietly.
 */

export interface UsdbResult {
  usdbId: number;
  artist: string;
  title: string;
  language: string;
  year: number | null;
  rating: number;
  views: number;
  golden: boolean;
  inLibrary: boolean;
  job: string | null;
}

export interface Timing {
  verdict: 'fix' | 'ok' | 'suggest' | 'drift' | 'unsure';
  shift: number;
  lag?: number;
  sigma?: number;
  far?: number | null;
  applied: boolean;
  gapFrom?: number;
  gapTo?: number;
  why?: string;
}

export interface Job {
  id: number;
  usdbId: number;
  artist: string;
  title: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  step: Step | null;
  detail: string | null;
  error: string | null;
  folder: string | null;
  timing: Timing | null;
}

export const STEPS = ['download', 'fix', 'separate', 'timing', 'publish'] as const;
export type Step = typeof STEPS[number];

const STEP_LABEL: Record<Step, string> = {
  download: 'Downloading',
  fix: 'Checking formats',
  separate: 'Separating the vocals',
  timing: 'Checking the timing',
  publish: 'Adding to the library',
};

const API = '/__songd';

/** Seconds as the admin reads a timing: signed, two decimals. */
function seconds(value: number): string {
  return `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(2)} s`;
}

/** What the timing check concluded, in a sentence. */
export function timingText(t: Timing | null): string {
  if (!t) return '';
  if (t.applied) {
    return `Timing: words moved ${seconds(t.shift)}`
      + (t.gapFrom !== undefined && t.gapTo !== undefined
        ? ` (GAP ${Math.round(t.gapFrom)} → ${Math.round(t.gapTo)})` : '');
  }
  switch (t.verdict) {
    case 'ok': return 'Timing: on time';
    case 'suggest':
      return t.far != null
        ? `Timing: maybe ${seconds(t.shift)} — far off, could be a repeat of the chorus; check by ear`
        : `Timing: maybe ${seconds(t.shift)} — not sure enough to change it`;
    case 'drift': return 'Timing: drifts across the song — a GAP cannot fix it; needs an ear';
    case 'fix': return `Timing: ${seconds(t.shift)}`;
    default: return 'Timing: could not tell' + (t.why ? ` (${t.why})` : '');
  }
}

/** Where a job is, in words. */
export function jobStatus(job: Job): string {
  switch (job.state) {
    case 'queued': return 'Waiting';
    case 'running': {
      const label = job.step ? STEP_LABEL[job.step] : 'Starting';
      return job.detail ? `${label} — ${job.detail}` : `${label}…`;
    }
    case 'done': return 'In the library';
    case 'cancelled': return 'Cancelled';
    default: return `Failed: ${job.error ?? 'unknown error'}`;
  }
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(API + path, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `${response.status}`);
  return data;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** USDB's language names as a library spells them, reduced to the language:
 *  "Russian (romanized)" and "Portuguese (Brazil)" browse as Russian and
 *  Portuguese, which USDB's substring filter then widens back out. */
export function baseLanguages(languages: string[]): string[] {
  const counts = new Map<string, number>();
  for (const field of languages) {
    for (const part of field.split(',')) {
      const name = part.replace(/\(.*?\)/g, '').trim();
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
}

/** Offered for typing beyond the library's own: USDB's common languages. */
const MORE_LANGUAGES = [
  'English', 'German', 'Spanish', 'French', 'Italian', 'Portuguese', 'Dutch', 'Polish',
  'Russian', 'Ukrainian', 'Swedish', 'Norwegian', 'Danish', 'Finnish', 'Czech', 'Hungarian',
  'Croatian', 'Greek', 'Turkish', 'Catalan', 'Japanese', 'Korean', 'Chinese', 'Latin',
];

export type Order = 'views' | 'rating' | 'new';

export interface LibraryHooks {
  /** The library's languages, one entry per song, as songs.json has them. */
  languages(): string[];
  /** A song arrived: fetch songs.json again and redraw the list. */
  songsChanged(added: string[]): Promise<void>;
  /** Before the dialog opens: stop the preview, as Settings does. */
  opening(): void;
}

export async function bindLibrary(hooks: LibraryHooks): Promise<void> {
  let me: { admin: boolean; usdb: boolean };
  try {
    me = await api('/me');
  } catch {
    return;                      // no songd here: dev, or a plain file server
  }
  if (!me.admin) return;

  const button = document.getElementById('open-library') as HTMLButtonElement;
  const badge = document.getElementById('library-badge') as HTMLElement;
  const dialog = document.getElementById('library') as HTMLDialogElement;
  const form = document.getElementById('usdb-form') as HTMLFormElement;
  const input = document.getElementById('usdb-query') as HTMLInputElement;
  const results = document.getElementById('usdb-results') as HTMLElement;
  const jobsList = document.getElementById('jobs') as HTMLElement;
  const warning = document.getElementById('usdb-missing') as HTMLElement;
  button.hidden = false;
  warning.hidden = me.usdb;

  let jobs: Job[] = [];
  let last: UsdbResult[] = [];
  const langs = document.getElementById('usdb-languages') as HTMLElement;
  const otherLang = document.getElementById('usdb-language') as HTMLInputElement;
  const orderSelect = document.getElementById('usdb-order') as HTMLSelectElement;
  const moreButton = document.getElementById('usdb-more') as HTMLButtonElement;
  /** The search being shown, so More fetches its next page. */
  let current = { q: '', language: '', order: 'views' as Order, start: 0, next: 0 };
  let language = '';
  /** Bumped by every search, so an answer that arrives after a newer search
   *  was started is dropped instead of being added to its results. */
  let searchToken = 0;
  const openLogs = new Set<number>();
  /** Jobs already seen finished, so each arrival is announced once. */
  let doneBefore: Set<number> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const active = (): Job[] => jobs.filter((j) => j.state === 'queued' || j.state === 'running');

  function renderResults(): void {
    const byUsdb = new Map(jobs.filter((j) => j.state !== 'cancelled' && j.state !== 'failed')
      .map((j) => [j.usdbId, j.state]));
    results.replaceChildren(...last.map((r) => {
      const state = byUsdb.get(r.usdbId) ?? r.job;
      const meta = [r.language, r.year, r.rating ? `★ ${r.rating.toFixed(1)}` : '',
        `${r.views.toLocaleString()} views`, r.golden ? 'golden notes' : '']
        .filter(Boolean).join(' · ');
      const action = el('button', { type: 'button', className: 'chip' });
      if (r.inLibrary || state === 'done') {
        action.textContent = 'In the library';
        action.disabled = true;
      } else if (state === 'queued' || state === 'running') {
        action.textContent = 'Queued';
        action.disabled = true;
      } else {
        action.textContent = 'Queue';
        action.addEventListener('click', () => {
          action.disabled = true;
          void api<Job>('/jobs', { usdbId: r.usdbId, artist: r.artist, title: r.title })
            .then((job) => { jobs.unshift(job); render(); schedule(500); })
            .catch((error: Error) => { action.disabled = false; action.textContent = error.message; });
        });
      }
      return el('li', {},
        el('span', { className: 'what' }, el('b', {}, r.artist), ` — ${r.title}`,
          el('small', {}, meta)),
        action);
    }));
  }

  function renderJobs(): void {
    // What is running and waiting, in the order it will run; then what has
    // finished, newest first.
    const ordered = [...active().reverse(), ...jobs.filter((j) => !active().includes(j))];
    jobsList.replaceChildren(...ordered.map((job) => {
      const buttons: HTMLButtonElement[] = [];
      const add = (label: string, action: () => Promise<unknown>): void => {
        const b = el('button', { type: 'button', className: 'chip', textContent: label });
        b.addEventListener('click', () => {
          b.disabled = true;
          void action().then(refresh).catch((error: Error) => { b.textContent = error.message; });
        });
        buttons.push(b);
      };
      if (job.state === 'queued' || job.state === 'running') {
        add('Cancel', () => api(`/jobs/${job.id}/cancel`, {}));
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        add('Retry', () => api(`/jobs/${job.id}/retry`, {}));
      }
      const t = job.timing;
      if (job.state === 'done' && t && !t.applied && t.verdict === 'suggest' && t.shift) {
        add(`Move words ${seconds(t.shift)}`, () => api(`/jobs/${job.id}/apply-timing`, {})
          .then(() => hooks.songsChanged([])));
      }
      if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') {
        add('Dismiss', () => api(`/jobs/${job.id}/dismiss`, {}));
      }
      const logButton = el('button', { type: 'button', className: 'chip ghost', textContent: 'Log' });
      const log = el('pre', { className: 'log', hidden: !openLogs.has(job.id) });
      const loadLog = (): void => {
        void api<{ log: string }>(`/jobs/${job.id}/log`).then((r) => {
          log.textContent = r.log || '(empty)';
          log.scrollTop = log.scrollHeight;
        });
      };
      if (openLogs.has(job.id)) loadLog();
      logButton.addEventListener('click', () => {
        if (openLogs.delete(job.id)) { log.hidden = true; return; }
        openLogs.add(job.id);
        log.hidden = false;
        loadLog();
      });

      const progress = el('span', { className: 'steps' }, ...STEPS.map((step, i) => {
        const at = job.step ? STEPS.indexOf(job.step) : -1;
        const state = job.state === 'done' || i < at ? 'done' : i === at && job.state === 'running' ? 'now' : '';
        return el('i', { className: state, title: STEP_LABEL[step] });
      }));
      return el('li', { className: `job state-${job.state}` },
        el('div', { className: 'head' },
          el('span', { className: 'what' }, el('b', {}, job.artist || `USDB ${job.usdbId}`),
            job.title ? ` — ${job.title}` : ''),
          progress),
        el('div', { className: 'status' }, jobStatus(job)),
        ...(t ? [el('div', { className: `timing ${t.applied ? 'applied' : t.verdict}` }, timingText(t))] : []),
        el('div', { className: 'actions' }, ...buttons, logButton),
        log);
    }));
    if (!jobs.length) jobsList.append(el('li', { className: 'empty' }, 'Nothing queued.'));
  }

  function render(): void {
    const n = active().length;
    badge.textContent = n ? String(n) : '';
    badge.hidden = !n;
    if (dialog.open) {
      renderJobs();
      renderResults();
    }
  }

  async function refresh(): Promise<void> {
    try {
      jobs = (await api<{ jobs: Job[] }>('/jobs')).jobs;
    } catch {
      return;
    }
    const done = new Set(jobs.filter((j) => j.state === 'done').map((j) => j.id));
    if (doneBefore) {
      const added = jobs.filter((j) => done.has(j.id) && !doneBefore!.has(j.id))
        .map((j) => j.folder ?? `${j.artist} - ${j.title}`);
      if (added.length) await hooks.songsChanged(added);
    }
    doneBefore = done;
    render();
  }

  /** Poll quickly while the dialog is open, slowly while a job runs behind
   *  it, and not at all otherwise. */
  function schedule(delay?: number): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const wait = delay ?? (dialog.open ? 2000 : active().length ? 10_000 : null);
    if (wait === null) return;
    timer = setTimeout(() => { void refresh().then(() => schedule()); }, wait);
  }

  /** Language chips: the library's own languages, most sung first. */
  function renderLanguageChips(): void {
    const mine = baseLanguages(hooks.languages()).slice(0, 8);
    const options = document.getElementById('usdb-language-list') as HTMLDataListElement;
    options.replaceChildren(...[...new Set([...mine, ...MORE_LANGUAGES])]
      .map((name) => el('option', { value: name })));
    const typed = language && !mine.includes(language);
    otherLang.value = typed ? language : '';
    langs.replaceChildren(...['', ...mine].map((name) => {
      const chip = el('button', {
        type: 'button', className: `chip${language === name ? ' on' : ''}`,
        textContent: name || 'Any language',
      });
      chip.setAttribute('aria-pressed', String(language === name));
      chip.addEventListener('click', () => {
        language = name;
        renderLanguageChips();
        void runSearch();
      });
      return chip;
    }));
  }

  /** A first page, or with `more`, the next page added to what is shown. */
  async function runSearch(more = false): Promise<void> {
    const token = ++searchToken;
    if (more) {
      current = { ...current, start: current.next };
    } else {
      current = { q: input.value.trim(), language, order: orderSelect.value as Order, start: 0, next: 0 };
      last = [];
      results.replaceChildren(el('li', { className: 'empty' }, 'Searching USDB…'));
    }
    moreButton.hidden = true;
    const params = new URLSearchParams({
      q: current.q, language: current.language, order: current.order, start: String(current.start),
    });
    try {
      const r = await api<{ results: UsdbResult[]; more: boolean; next: number }>(`/search?${params}`);
      if (token !== searchToken) return;
      current.next = r.next;
      const seen = new Set(last.map((x) => x.usdbId));
      last = [...last, ...r.results.filter((x) => !seen.has(x.usdbId))];
      renderResults();
      if (!last.length) {
        results.append(el('li', { className: 'empty' },
          current.language ? `Nothing on USDB in ${current.language}${current.q ? ' by that name' : ''}.`
            : 'Nothing on USDB by that name.'));
      }
      moreButton.hidden = !r.more;
    } catch (error) {
      if (token !== searchToken) return;
      results.replaceChildren(el('li', { className: 'empty' },
        `Search failed: ${(error as Error).message}`));
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void runSearch();
  });
  otherLang.addEventListener('change', () => {
    language = otherLang.value.trim();
    renderLanguageChips();
    void runSearch();
  });
  orderSelect.addEventListener('change', () => { void runSearch(); });
  moreButton.addEventListener('click', () => { void runSearch(true); });
  button.addEventListener('click', () => {
    hooks.opening();
    renderLanguageChips();
    dialog.showModal();
    input.focus();
    input.select();
    render();
    void refresh().then(() => schedule());
  });
  dialog.addEventListener('close', () => schedule());

  await refresh();
  schedule();
}
