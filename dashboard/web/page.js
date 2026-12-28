'use strict';

const REFRESH_MS = 1000;
const MOST_EVENTS = 200;
// How many events the server sends at once, EVENT_ROWS there.
const EVENTS_AT_ONCE = 100;
const PAGE_SIZE = 50;
const NO_REDIS = 'Redis does not answer';
const VIEWS = { overview: 'Overview', nodes: 'Nodes', groups: 'Groups', observers: 'Observers', jobs: 'Jobs' };
const STATES = {
  waiting: 'Waiting', prioritized: 'Prioritized', delayed: 'Delayed', active: 'Running',
  'waiting-children': 'Waiting for children', completed: 'Completed', failed: 'Failed',
};
// The names that the server uses for the counts of a queue.
const COUNTS = { 'waiting-children': 'waiting_children' };

/* Building the page. All text goes in as text, never as HTML: job data comes
   from strangers. */

function h(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes || {})) {
    if (value !== null && value !== undefined && value !== false) node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== ''));
  return node;
}

function icon(name, tone) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', tone || '');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

// Makes `old` look like `next` and changes no more than it has to, so that
// selections, the focus and scroll positions survive a refresh.
function morph(old, next) {
  if (old.nodeType !== next.nodeType || old.nodeName !== next.nodeName) {
    old.replaceWith(next);
    return;
  }
  if (old.nodeType === Node.TEXT_NODE) {
    if (old.data !== next.data) old.data = next.data;
    return;
  }
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of next.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  morphChildren(old, [...next.childNodes]);
}

const keyOf = node => (node.dataset ? node.dataset.key : undefined);

function morphChildren(parent, children) {
  const keyed = new Map();
  for (const child of parent.childNodes) if (keyOf(child)) keyed.set(keyOf(child), child);
  const wanted = new Set(children.map(keyOf).filter(Boolean));
  let at = parent.firstChild;
  for (const child of children) {
    while (at && keyOf(at) && !wanted.has(keyOf(at))) at = removeAndNext(at);
    const same = keyOf(child) ? keyed.get(keyOf(child)) : at && !keyOf(at) ? at : null;
    if (!same) {
      parent.insertBefore(child, at);
    } else {
      if (same === at) at = at.nextSibling;
      else parent.insertBefore(same, at);
      morph(same, child);
    }
  }
  while (at) at = removeAndNext(at);
}

function removeAndNext(node) {
  const next = node.nextSibling;
  node.remove();
  return next;
}

const show = (id, ...children) => morphChildren(document.getElementById(id), [...h('div', null, ...children).childNodes]);

/* Texts */

const whole = new Intl.NumberFormat('en');
const count = value => (value === null || value === undefined ? '–' : whole.format(value));
const clock = ms => new Date(ms).toLocaleTimeString('en-GB');
const dateTime = ms => (ms ? new Date(ms).toLocaleString('en-GB') : '–');
const plural = (number, word) => `${count(number)} ${word}${number === 1 ? '' : 's'}`;

function duration(ms) {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return seconds.toFixed(1).replace('.0', '') + ' s';
  if (seconds < 60) return Math.floor(seconds) + ' s';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${Math.floor(seconds % 60)} s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  return `${Math.floor(seconds / 86400)} d ${Math.floor((seconds % 86400) / 3600)} h`;
}

const age = seconds => (seconds === null ? '–' : duration(seconds * 1000));

function bytes(value) {
  if (value === null || value === undefined) return '–';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/* Parts */

const state = (name, tone, label) => h('span', { class: 'state' }, icon(name, tone), h('span', null, label));

const tiles = entries => h('dl', { class: 'tiles' }, entries.map(([label, value]) => h('div', { class: 'tile' }, h('dt', null, label), h('dd', null, value))));

// `columns` holds [heading, class]; every row is [key, ...cells].
function table(columns, rows, empty) {
  if (!rows.length) return h('p', { class: 'empty' }, empty);
  return h('div', { class: 'scroll' }, h('table', null,
    h('thead', null, h('tr', null, columns.map(([heading, kind]) => h('th', { scope: 'col', class: kind }, heading)))),
    h('tbody', null, rows.map(([key, ...cells]) => h('tr', { 'data-key': key }, cells.map((cell, i) => h('td', { class: columns[i][1] }, cell)))))));
}

const panel = (title, note, ...content) => h('section', { class: 'panel' }, h('div', { class: 'bar' }, h('h2', null, title), note && h('span', { class: 'muted' }, note)), ...content);

const bar = (value, max, label) => h('progress', { value, max, 'aria-label': label });

const link = (view, parameters, ...content) => h('a', { href: address(view, parameters) }, ...content);

const groupLink = (queue, group) => h('div', { class: 'text', title: group }, link('jobs', { queue, group }, group));

function address(view, parameters) {
  const query = new URLSearchParams(Object.entries(parameters || {}).filter(([, value]) => value));
  return `#/${view}${[...query].length ? '?' + query : ''}`;
}

/* Views: `load` asks the server, `draw` turns the answer into elements. */

let overview = null;
let route = null;
const ask = async (path, parameters) => {
  const answer = await fetch(`/api/${path}?${new URLSearchParams(parameters)}`, { signal: AbortSignal.timeout(20000) });
  const body = await answer.json();
  if (!answer.ok) throw Object.assign(new Error(body.message), { status: answer.status });
  return body;
};

const clientsOf = (kind, queue) => overview.clients.filter(client => client.kind === kind && (!queue || client.queue === queue));

const views = {
  overview: {
    draw() {
      const readable = overview.queues.filter(queue => !queue.problem);
      const sum = (...fields) => (readable.length || !overview.queues.length
        ? count(readable.reduce((total, queue) => fields.reduce((part, field) => part + queue[field], total), 0))
        : '–');
      return [
        tiles([
          ['Queues', count(overview.queues.length)],
          ['Waiting', sum('waiting', 'prioritized', 'grouped')],
          ['Running', sum('active')],
          ['Failed', sum('failed')],
          ['Workers', count(clientsOf('worker').length)],
          ['Event listeners', count(clientsOf('listener').length)],
        ]),
        panel('Queues', `with the prefix ${overview.prefix}`, table(
          [['Queue'], ['State'], ['Waiting', 'number'], ['Prioritized', 'number'], ['In groups', 'number'], ['Delayed', 'number'],
            ['Running', 'number'], ['Completed', 'number'], ['Failed', 'number'], ['Workers', 'number']],
          overview.queues.map(queue => {
            const none = queue.problem ? '–' : '0';
            const jobs = (name, value) => (value ? link('jobs', { queue: queue.name, state: name }, count(value)) : none);
            const workers = clientsOf('worker', queue.name).length;
            return [
              queue.name,
              link('observers', { queue: queue.name }, queue.name),
              queueState(queue, workers),
              jobs('waiting', queue.waiting),
              jobs('prioritized', queue.prioritized),
              queue.groups ? link('groups', { queue: queue.name }, count(queue.grouped)) : none,
              jobs('delayed', queue.delayed),
              jobs('active', queue.active),
              jobs('completed', queue.completed),
              jobs('failed', queue.failed),
              count(workers),
            ];
          }),
          `There are no queues with the prefix ${overview.prefix} yet.`)),
      ];
    },
  },

  nodes: {
    draw() {
      const workers = clientsOf('worker');
      const listeners = clientsOf('listener');
      const connected = client => [client.address, age(client.connected_seconds)];
      return [
        panel('Redis nodes', null, table(
          [['Address'], ['Role'], ['State'], ['Version'], ['Running for', 'nowrap'], ['Memory', 'number'], ['Commands per second', 'number'], ['Connections', 'number']],
          overview.nodes.map(node => [
            node.address,
            node.address,
            node.role === 'primary' ? 'Primary' : ['Replica', h('span', { class: 'muted' }, `of ${node.primary}`)],
            node.online ? state('ok', 'good', 'Online') : state('bad', 'critical', 'Not reachable'),
            node.version || '–',
            age(node.uptime_seconds),
            node.max_memory
              ? h('div', { class: 'meter' }, `${bytes(node.memory)} of ${bytes(node.max_memory)}`, bar(node.memory, node.max_memory, 'Memory in use'))
              : bytes(node.memory),
            count(node.commands_per_second),
            count(node.connections),
          ]))),
        panel('Workers', count(workers.length), table(
          [['Name'], ['Queue'], ['Address'], ['Connected for', 'nowrap']],
          workers.map(client => [client.queue + client.address, client.name || h('span', { class: 'muted' }, 'without a name'), link('observers', { queue: client.queue }, client.queue), ...connected(client)]),
          'No worker is connected.')),
        panel('Event listeners', count(listeners.length), table(
          [['Queue'], ['Address'], ['Connected for', 'nowrap']],
          listeners.map(client => [client.queue + client.address, link('observers', { queue: client.queue }, client.queue), ...connected(client)]),
          'Nobody follows the events of a queue.')),
      ];
    },
  },

  groups: {
    needsQueue: true,
    load: queue => ask('groups', { queue }),
    draw(data, queue) {
      const most = Math.max(1, ...data.groups.map(group => group.waiting));
      return [
        tiles([['Groups', count(data.count)], ['Waiting in groups', count(data.waiting)], ['Running from groups', count(data.active)]]),
        panel('Groups', data.count > data.groups.length ? `the ${data.groups.length} with the most jobs of ${count(data.count)}` : null, table(
          [['Group'], ['State'], ['Waiting', 'number'], ['Running', 'number'], ['Own concurrency', 'number'], ['Own rate limit', 'nowrap']],
          data.groups.map(group => [
            group.id,
            groupLink(queue, group.id),
            groupState(group, data.now_ms),
            h('div', { class: 'meter' }, count(group.waiting), bar(group.waiting, most, 'Waiting, compared with the longest group')),
            count(group.active),
            count(group.concurrency),
            group.rate_limit ? `${count(group.rate_limit.max)} per ${duration(group.rate_limit.duration_ms)}` : '–',
          ]),
          'No job of this queue is in a group.')),
      ];
    },
  },

  observers: {
    needsQueue: true,
    async load(queue) {
      if (stream.queue !== queue) Object.assign(stream, { queue, events: [], paused: false });
      const data = await ask('observed', { queue, after: stream.events.length ? stream.events[0].id : '' });
      if (stream.queue === queue && !stream.paused) {
        // After a full answer some may be missing in between, so start over.
        const earlier = data.events.length < EVENTS_AT_ONCE ? stream.events : [];
        stream.events = [...data.events, ...earlier].slice(0, MOST_EVENTS);
      }
      return data;
    },
    draw(data, queue) {
      return h('div', { class: 'columns' },
        panel('Running jobs', data.running_count > data.running.length ? `${data.running.length} of ${count(data.running_count)}` : count(data.running_count), table(
          [['Job'], ['Progress', 'wrap'], ['Value so far', 'wrap'], ['Running for', 'nowrap'], ['Worker']],
          data.running.map(job => [
            job.id,
            [jobLink(queue, job), h('span', { class: 'muted' }, job.name)],
            progress(job.progress),
            job.return_value || '–',
            job.started_ms ? duration(data.now_ms - job.started_ms) : '–',
            [job.worker || '–', job.group && h('span', { class: 'muted' }, `group ${job.group}`)],
          ]),
          'Nothing is running right now.')),
        h('section', { class: 'panel' },
          h('div', { class: 'bar' },
            h('h2', null, 'Events'),
            h('span', { class: 'muted' }, `${plural(clientsOf('listener', queue).length, 'listener')} connected`),
            h('button', { class: 'end', type: 'button', 'data-action': 'pause' }, stream.paused ? 'Continue' : 'Pause')),
          h('div', { class: 'events', tabindex: '0' }, table(
            [['Time'], ['Event'], ['Job'], ['Details', 'wrap']],
            stream.events.map(event => [
              event.id,
              clock(Number(event.id.split('-')[0])),
              eventState(event.kind),
              event.job_id ? jobLink(queue, { id: event.job_id }) : '–',
              event.detail,
            ]),
            'Nothing has happened yet.'))));
    },
  },

  jobs: {
    needsQueue: true,
    load: (queue, { state, group, first }) => ask('jobs', { queue, state: state || 'waiting', group: group || '', first: first || '0' }),
    draw(data, queue, parameters) {
      const chosen = parameters.group ? null : parameters.state || 'waiting';
      const first = Number(parameters.first) || 0;
      const row = overview.queues.find(each => each.name === queue);
      const page = (label, to, possible) => h('button', { type: 'button', disabled: !possible, 'data-go': address('jobs', { ...parameters, first: to ? String(to) : '' }) }, label);
      return [
        h('nav', { class: 'choice', 'aria-label': 'Job states' },
          Object.entries(STATES).map(([name, label]) => h('a', { href: address('jobs', { queue, state: name }), 'aria-current': chosen === name && 'true' },
            row ? `${label} ${count(row[COUNTS[name] || name])}` : label)),
          parameters.group && h('a', { href: address('jobs', { queue, group: parameters.group }), 'aria-current': 'true' }, `Group ${parameters.group}`)),
        panel(parameters.group ? `Waiting in group ${parameters.group}` : STATES[chosen] || chosen, count(data.count),
          table(
            [['Job'], ['Data', 'wrap'], ['Group'], ['Attempts', 'number'], ...lastColumns(chosen)],
            data.jobs.map(job => [
              job.id,
              [jobLink(queue, job, parameters), h('span', { class: 'muted' }, job.name)],
              job.data || '–',
              job.group ? groupLink(queue, job.group) : '–',
              `${job.attempts_made} of ${Math.max(1, job.attempts)}`,
              ...lastCells(chosen, job, data.now_ms),
            ]),
            'There are no such jobs.'),
          data.count > PAGE_SIZE && h('div', { class: 'bar' },
            h('span', { class: 'muted' }, `${count(first + 1)} to ${count(Math.min(first + PAGE_SIZE, data.count))}`),
            h('span', { class: 'end' }),
            page('Previous', Math.max(0, first - PAGE_SIZE), first > 0),
            page('Next', first + PAGE_SIZE, first + PAGE_SIZE < data.count))),
      ];
    },
  },
};

// The events of the queue shown last, the newest first.
const stream = { queue: '', events: [], paused: false };

function queueState(queue, workers) {
  if (queue.problem) return h('span', { title: queue.problem }, state('bad', 'critical', 'Cannot be read'));
  if (queue.paused) return state('pause', 'warning', 'Paused');
  return workers ? state('ok', 'good', 'Working') : state('dots', '', 'No workers');
}

function redisState() {
  const down = overview.nodes.filter(node => !node.online).length;
  if (!down) return state('ok', 'good', 'Live');
  if (down === overview.nodes.length) return state('bad', 'critical', NO_REDIS);
  return state('bad', 'critical', `${down} of ${overview.nodes.length} Redis nodes ${down === 1 ? 'does' : 'do'} not answer`);
}

function groupState(group, now) {
  const left = group.until_ms ? ` for ${duration(group.until_ms - now)}` : '';
  return {
    waiting: () => state('dots', '', 'In rotation'),
    maxed: () => state('full', '', 'At its limit'),
    'rate-limited': () => state('clock', 'warning', 'Rate limited' + left),
    gathering: () => state('clock', '', 'Waiting for a full batch' + left),
    paused: () => state('pause', 'warning', 'Paused'),
    idle: () => state('ok', '', 'Nothing waiting'),
  }[group.status]();
}

function eventState(kind) {
  const label = kind.replaceAll('-', ' ');
  if (kind === 'completed') return state('ok', 'good', label);
  if (kind === 'failed' || kind === 'retries-exhausted') return state('bad', 'critical', label);
  if (kind === 'stalled') return state('clock', 'warning', label);
  if (kind === 'paused') return state('pause', 'warning', label);
  return state('dots', '', label);
}

function progress(value) {
  if (value === null) return '–';
  if (typeof value !== 'number' || value < 0 || value > 100) return JSON.stringify(value);
  return h('div', { class: 'meter' }, `${value}%`, bar(value, 100, 'Progress'));
}

function lastColumns(chosen) {
  if (chosen === 'completed') return [['Result', 'wrap'], ['Took', 'nowrap'], ['Finished', 'nowrap']];
  if (chosen === 'failed') return [['Reason', 'wrap'], ['Took', 'nowrap'], ['Finished', 'nowrap']];
  if (chosen === 'active') return [['Worker'], ['Running for', 'nowrap']];
  if (chosen === 'delayed') return [['Due in', 'nowrap'], ['Added', 'nowrap']];
  if (chosen === 'prioritized') return [['Priority', 'number'], ['Added', 'nowrap']];
  return [['Added', 'nowrap']];
}

function lastCells(chosen, job, now) {
  const ago = ms => (ms ? h('time', { title: dateTime(ms) }, duration(now - ms) + ' ago') : '–');
  const took = job.started_ms && job.finished_ms ? duration(job.finished_ms - job.started_ms) : '–';
  if (chosen === 'completed') return [job.return_value || '–', took, ago(job.finished_ms)];
  if (chosen === 'failed') return [job.failed_reason || '–', took, ago(job.finished_ms)];
  if (chosen === 'active') return [job.worker || '–', job.started_ms ? duration(now - job.started_ms) : '–'];
  if (chosen === 'delayed') return [duration(job.added_ms + job.delay_ms - now), ago(job.added_ms)];
  if (chosen === 'prioritized') return [count(job.priority), ago(job.added_ms)];
  return [ago(job.added_ms)];
}

// Opens the job on top of the view it is linked from.
const jobLink = (queue, job) => link(route.view, { ...route.parameters, queue, job: job.id }, `#${job.id}`);

function drawJob(details) {
  const { job } = details;
  const part = (title, text) => (text ? [h('h3', null, title), h('pre', { tabindex: '0' }, text)] : null);
  const facts = [
    ['State', STATES[details.state === 'wait' ? 'waiting' : details.state] || details.state],
    ['Progress', job.progress === null ? null : progress(job.progress)],
    ['Group', job.group],
    ['Priority', job.priority || null],
    ['Attempts', `${job.attempts_made} of ${Math.max(1, job.attempts)}`],
    ['Worker', job.worker],
    ['Parent', details.parent],
    ['Added', dateTime(job.added_ms)],
    ['Started', job.started_ms && dateTime(job.started_ms)],
    ['Finished', job.finished_ms && dateTime(job.finished_ms)],
  ];
  return [
    h('div', { class: 'bar' }, h('h2', { id: 'job-title' }, `${job.name} #${job.id}`), h('button', { class: 'end', type: 'button', 'data-action': 'close' }, 'Close')),
    h('dl', null, facts.filter(([, value]) => value).map(([name, value]) => [h('dt', null, name), h('dd', null, value)])),
    part('Data', details.data),
    part(job.finished_ms ? 'Result' : 'Value so far', details.return_value),
    part('Errors', details.stacktrace.join('\n\n') || job.failed_reason),
    part(details.log_count > details.logs.length ? `Log, last ${details.logs.length} of ${count(details.log_count)} lines` : 'Log', details.logs.join('\n')),
  ];
}

/* Keeping up to date */

function readRoute() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const parameters = Object.fromEntries(new URLSearchParams(query || ''));
  return { view: Object.hasOwn(VIEWS, path) ? path : 'overview', parameters };
}

// The queue asked for, or else the busiest one.
function chosenQueue() {
  if (route.parameters.queue) return route.parameters.queue;
  const amount = queue => queue.groups * 1e9 + queue.active * 1e6 + queue.waiting + queue.grouped;
  const [first] = [...overview.queues].sort((a, b) => amount(b) - amount(a));
  return first ? first.name : '';
}

function queueChoice(queue) {
  const names = overview.queues.map(each => each.name);
  if (queue && !names.includes(queue)) names.push(queue);
  return h('div', { class: 'bar' }, h('label', null, 'Queue', h('select', { id: 'queue' },
    names.map(name => h('option', { value: name, selected: name === queue }, name)))));
}

function drawNavigation(queue) {
  show('nav', Object.entries(VIEWS).map(([name, label]) =>
    h('a', { href: address(name, views[name].needsQueue ? { queue } : {}), 'aria-current': route.view === name && 'page' }, label)));
}

let refreshes = 0;
let timer = 0;

async function refresh() {
  clearTimeout(timer);
  const mine = ++refreshes;
  const asked = route;
  try {
    const next = await ask('overview', {});
    if (mine !== refreshes) return;
    overview = next;
    const view = views[asked.view];
    const queue = view.needsQueue ? chosenQueue() : '';
    const missing = view.needsQueue && !queue;
    const [data, job] = await Promise.all([
      view.load && !missing ? view.load(queue, asked.parameters) : null,
      asked.parameters.job ? askForJob(queue, asked.parameters.job) : null,
    ]);
    if (mine !== refreshes) return;
    drawNavigation(queue || asked.parameters.queue);
    show('view', view.needsQueue && !missing && queueChoice(queue), missing ? h('p', { class: 'empty' }, 'There are no queues yet.') : view.draw(data, queue, asked.parameters));
    if (queue) document.getElementById('queue').value = queue;
    showJob(job);
    show('status', redisState());
  } catch (error) {
    if (mine !== refreshes) return;
    const reason = error.status === 502 ? NO_REDIS : error.status ? error.message : 'The dashboard does not answer';
    show('status', h('span', { title: error.message }, state('bad', 'critical', reason)));
    if (!overview) show('view', h('p', { class: 'empty' }, 'Nothing to show yet.'));
  }
  if (!document.hidden) timer = setTimeout(refresh, REFRESH_MS);
}

async function askForJob(queue, id) {
  try {
    return await ask('job', { queue, id });
  } catch (error) {
    if (error.status === 404) return { gone: id };
    throw error;
  }
}

function showJob(details) {
  const dialog = document.getElementById('job');
  if (!details) {
    if (dialog.open) dialog.close();
    return;
  }
  show('job', details.gone
    ? h('div', { class: 'bar' }, h('h2', { id: 'job-title' }, `Job #${details.gone} is gone`), h('button', { class: 'end', type: 'button', 'data-action': 'close' }, 'Close'))
    : drawJob(details));
  if (!dialog.open) dialog.showModal();
}

function closeJob() {
  const { job, ...parameters } = route.parameters;
  if (!job) return;
  document.getElementById('job').close();
  location.hash = address(route.view, parameters);
}

addEventListener('hashchange', () => { route = readRoute(); refresh(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
document.addEventListener('change', event => {
  if (event.target.id === 'queue') location.hash = address(route.view, { queue: event.target.value });
});
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (event.target.id === 'job') closeJob();
  if (!button) return;
  if (button.dataset.go) location.hash = button.dataset.go;
  if (button.dataset.action === 'close') closeJob();
  if (button.dataset.action === 'pause') { stream.paused = !stream.paused; refresh(); }
});
document.getElementById('job').addEventListener('cancel', event => { event.preventDefault(); closeJob(); });

route = readRoute();
refresh();
