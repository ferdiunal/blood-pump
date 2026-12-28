'use strict';

const MOST_EVENTS = 200;
const PAGE_SIZE = 50;
const NO_REDIS = 'Redis does not answer';
const VIEWS = { overview: 'Overview', nodes: 'Nodes', groups: 'Groups', observers: 'Observers', jobs: 'Jobs' };
const STATES = {
  waiting: 'Waiting', prioritized: 'Prioritized', delayed: 'Delayed', active: 'Running',
  'waiting-children': 'Waiting for children', completed: 'Completed', failed: 'Failed',
};
// The names that the server uses for the counts of a queue.
const COUNTS = { 'waiting-children': 'waiting_children' };
// Every job is in one of these, in the order of its life. The page's colours
// for them have the same names.
const STATUSES = { waiting: 'Waiting', delayed: 'Delayed', active: 'Running', completed: 'Completed', failed: 'Failed' };
const SPANS = { '5m': '5 minutes', '1h': '1 hour', '24h': '24 hours' };

/* Building the page. All text goes in as text, never as HTML: job data comes
   from strangers. */

function h(tag, attributes, ...children) {
  return filled(document.createElement(tag), attributes, children);
}

function svg(tag, attributes, ...children) {
  return filled(document.createElementNS('http://www.w3.org/2000/svg', tag), attributes, children);
}

function filled(node, attributes, children) {
  for (const [name, value] of Object.entries(attributes || {})) {
    if (value !== null && value !== undefined && value !== false) node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== ''));
  return node;
}

const icon = (name, tone) => svg('svg', { class: tone, 'aria-hidden': 'true' }, svg('use', { href: '#i-' + name }));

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

/* Views: `watches` names what to have sent for a view besides the overview,
   `draw` turns that into elements. */

let overview = null;
let route = null;

const resource = (path, parameters) => `${path}?${new URLSearchParams(parameters)}`;

const clientsOf = (kind, queue) => overview.clients.filter(client => client.kind === kind && (!queue || client.queue === queue));

const views = {
  overview: {
    watches: (queue, { span }) => resource('history', { queue, span: spanOf(span) }),
    draw(history, queue, parameters) {
      const span = spanOf(parameters.span);
      const queues = overview.queues.filter(each => !queue || each.name === queue);
      const now = totals(queues);
      const workers = clientsOf('worker', queue).length;
      const waiting = [['prioritized', 'prioritized'], ['grouped', 'in groups'], ['waiting_children', 'for children']]
        .filter(([field]) => now[field]).map(([field, label]) => `${count(now[field])} ${label}`).join(', ');
      const finished = field => `${count(history[field + '_total'])} in ${SPANS[span]}`;
      const notes = { waiting: waiting || 'for a worker', delayed: 'until they are due', active: `on ${plural(workers, 'worker')}`, completed: finished('completed'), failed: finished('failed') };
      return [
        h('div', { class: 'bar' },
          queueChoice(queue, 'All queues'),
          h('nav', { class: 'choice', 'aria-label': 'Time shown' }, Object.entries(SPANS).map(([name, label]) =>
            h('a', { href: address('overview', { queue, span: name }), 'aria-current': name === span && 'true' }, label))),
          h('button', { class: 'end', type: 'button', 'data-action': 'numbers', 'aria-pressed': String(charts.asNumbers) }, 'Show numbers')),
        h('dl', { class: 'tiles' }, Object.entries(STATUSES).map(([status, label]) => h('div', { class: 'tile' },
          h('dt', null, key(status), label),
          h('dd', null, !now.known ? '–' : queue ? link('jobs', { queue, state: status }, count(now[status])) : count(now[status])),
          h('dd', { class: 'note' }, notes[status])))),
        h('div', { class: 'pair' },
          chart('finished', 'Finished jobs', 'per minute', history, {
            completed: perMinute(history, history.completed),
            failed: perMinute(history, history.failed),
          }, rightNow(history), history.complete_from_ms > history.from_ms - history.window_ms && `Redis has no events from before ${clock(history.complete_from_ms)} any more.`),
          chart('unfinished', 'Unfinished jobs', 'at that moment', history, {
            waiting: history.waiting, delayed: history.delayed, active: history.active,
          }, now.known && now, startOf(history))),
        panel('Queues', `${queue ? '1 of ' : ''}${count(overview.queues.length)}, with the prefix ${overview.prefix}`, table(
          [['Queue'], ['State'], ['All jobs', 'split'], ['Waiting', 'number'], ['Prioritized', 'number'], ['In groups', 'number'], ['Delayed', 'number'],
            ['Running', 'number'], ['Completed', 'number'], ['Failed', 'number'], ['Workers', 'number']],
          queues.map(row => {
            const none = row.problem ? '–' : '0';
            const jobs = (name, value) => (value ? link('jobs', { queue: row.name, state: name }, count(value)) : none);
            const connected = clientsOf('worker', row.name).length;
            return [
              row.name,
              link('observers', { queue: row.name }, row.name),
              queueState(row, connected),
              shares(totals([row])),
              jobs('waiting', row.waiting),
              jobs('prioritized', row.prioritized),
              row.groups ? link('groups', { queue: row.name }, count(row.grouped)) : none,
              jobs('delayed', row.delayed),
              jobs('active', row.active),
              jobs('completed', row.completed),
              jobs('failed', row.failed),
              count(connected),
            ];
          }),
          queue ? 'This queue is gone.' : `There are no queues with the prefix ${overview.prefix} yet.`)),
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
            nodeState(node),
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
    watches: queue => resource('groups', { queue }),
    draw(data, queue) {
      const most = Math.max(1, ...data.groups.map(group => group.waiting));
      return [
        tiles([['Groups', count(data.count)], ['Waiting in groups', count(data.waiting)], ['Running from groups', count(data.active)]]),
        panel('Groups', data.count > data.groups.length ? `the ${data.groups.length} with the most jobs of ${count(data.count)}` : null, table(
          [['Group'], ['State'], ['Waiting', 'number'], ['Running', 'number'], ['Own concurrency', 'number'], ['Own rate limit', 'nowrap']],
          data.groups.map(group => [
            group.id,
            groupLink(queue, group.id),
            groupState(group, now()),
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
    watches: queue => resource('observed', { queue }),
    draw(data, queue) {
      follow(queue, data.events);
      return h('div', { class: 'columns' },
        panel('Running jobs', data.running_count > data.running.length ? `${data.running.length} of ${count(data.running_count)}` : count(data.running_count), table(
          [['Job'], ['Progress', 'wrap'], ['Value so far', 'wrap'], ['Running for', 'nowrap'], ['Worker']],
          data.running.map(job => [
            job.id,
            [jobLink(queue, job), h('span', { class: 'muted' }, job.name)],
            progress(job.progress),
            job.return_value || '–',
            job.started_ms ? duration(now() - job.started_ms) : '–',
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
    watches: (queue, { state, group, first }) => resource('jobs', { queue, state: state || 'waiting', group: group || '', first: first || '0' }),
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
              ...lastCells(chosen, job, now()),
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

// The server sends the latest events; earlier ones are remembered here.
function follow(queue, latest) {
  if (stream.queue !== queue) Object.assign(stream, { queue, events: [], paused: false });
  if (stream.paused || !latest.length) return;
  const known = stream.events.length ? latest.findIndex(event => event.id === stream.events[0].id) : -1;
  // Without one in common some are missing in between, so start over.
  stream.events = known < 0 ? latest : [...latest.slice(0, known), ...stream.events].slice(0, MOST_EVENTS);
}

// How many jobs of `queues` have each status, and what the waiting ones wait for.
function totals(queues) {
  const readable = queues.filter(queue => !queue.problem);
  const sum = (...fields) => readable.reduce((total, queue) => fields.reduce((part, field) => part + queue[field], total), 0);
  return {
    known: readable.length > 0 || !queues.length,
    prioritized: sum('prioritized'), grouped: sum('grouped'), waiting_children: sum('waiting_children'),
    waiting: sum('waiting', 'prioritized', 'grouped', 'waiting_children'),
    delayed: sum('delayed'), active: sum('active'), completed: sum('completed'), failed: sum('failed'),
  };
}

function queueState(queue, workers) {
  if (queue.problem) return h('span', { title: queue.problem }, state('bad', 'critical', 'Cannot be read'));
  if (queue.paused) return state('pause', 'warning', 'Paused');
  return workers ? state('ok', 'good', 'Working') : state('dots', '', 'No workers');
}

// Only its primary tells of a replica, for as long as the two are connected.
const isCopying = node => !node.online && overview.nodes.some(other => other.address === node.primary && other.online);

function nodeState(node) {
  if (node.online) return state('ok', 'good', 'Online');
  return isCopying(node) ? state('clock', '', 'Copying data') : state('bad', 'critical', 'Not reachable');
}

function redisState() {
  const down = overview.nodes.filter(node => !node.online && !isCopying(node)).length;
  if (!down && overview.nodes.length) return state('ok', 'good', 'Live');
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

/* Charts */

// What the reader does with them: the numbers below, and the point looked at.
const charts = { asNumbers: false, width: 560, at: null };
const CHART_HEIGHT = 220;
const EDGE = { top: 10, right: 14, bottom: 24, left: 44 };

const spanOf = name => (Object.hasOwn(SPANS, name || '') ? name : '5m');
const key = status => h('span', { class: `key ${status}`, 'aria-hidden': 'true' });
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const short = value => (value < 1 ? String(Number(value.toPrecision(2))) : value < 10 ? String(Math.round(value * 10) / 10) : value < 10000 ? count(Math.round(value)) : compact.format(value));
const perMinute = (history, values) => values.map(value => (value === null ? null : value * 60000 / history.window_ms));

// The point that is not finished yet covers less time than the others.
function rightNow(history) {
  const last = history.from_ms + (history.completed.length - 1) * history.step_ms;
  const covered = Math.max(now() - last + history.window_ms - history.step_ms, 1000);
  return { completed: history.completed_now * 60000 / covered, failed: history.failed_now * 60000 / covered };
}

const hourAndMinute = ms => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// Tells when the levels begin, if not before the time shown.
function startOf(history) {
  const first = history.waiting.findIndex(value => value !== null);
  if (first === 0) return null;
  return first < 0 ? 'Recording has just begun.' : `Recorded since ${clock(history.from_ms + first * history.step_ms)}, when the dashboard started looking.`;
}

// The first of 1, 2, 5, 10, 20 and so on that `value` does not exceed.
function roundUp(value) {
  const power = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map(factor => factor * power).find(round => round >= value * 0.9999);
}

// `lines` holds the values of each status, one for every step. `current` are
// their values right now, if known.
function chart(id, title, unit, history, lines, current, note) {
  const statuses = Object.keys(lines);
  const end = now();
  const length = lines[statuses[0]].length;
  const start = end - length * history.step_ms;
  const points = Object.fromEntries(statuses.map(status => {
    const known = lines[status].map((value, i) => [history.from_ms + i * history.step_ms, value]).filter(([at]) => at >= start && at < end);
    return [status, current ? [...known, [end, current[status]]] : known];
  }));
  const last = status => points[status].at(-1)?.[1] ?? null;
  const most = Math.max(...statuses.flatMap(status => points[status].map(([, value]) => value || 0)));
  // Jobs that exist come whole, but fewer than one can finish per minute.
  const step = Number.isInteger(most) ? Math.max(1, roundUp(Math.max(most, 1) / 4)) : roundUp(most / 4);
  const top = 4 * step;
  const wide = charts.width - EDGE.left - EDGE.right;
  const tall = CHART_HEIGHT - EDGE.top - EDGE.bottom;
  const x = at => Math.round((EDGE.left + wide * (at - start) / (end - start)) * 10) / 10;
  const y = value => Math.round((EDGE.top + tall * (1 - value / top)) * 10) / 10;
  const looked = charts.at && charts.at.id === id ? nearest(points[statuses[0]], start + charts.at.share * (end - start)) : -1;
  const summary = statuses.map(status => `${STATUSES[status]} ${last(status) === null ? 'unknown' : short(last(status))}`).join(', ');
  return h('section', { class: 'panel', 'data-key': id },
    h('div', { class: 'bar' },
      h('h2', null, title), h('span', { class: 'muted' }, unit),
      h('ul', { class: 'legend' }, statuses.map(status => h('li', null, key(status), STATUSES[status], h('b', null, last(status) === null ? '–' : short(last(status))))))),
    h('div', { class: 'plot', 'data-chart': id, tabindex: '0', role: 'img', 'aria-label': `${title} ${unit}, now: ${summary}. The arrow keys show earlier values.` },
      svg('svg', { viewBox: `0 0 ${charts.width} ${CHART_HEIGHT}`, height: CHART_HEIGHT },
        [0, 1, 2, 3, 4].map(i => svg('g', { class: 'grid' },
          svg('line', { x1: EDGE.left, x2: charts.width - EDGE.right, y1: y(i * top / 4), y2: y(i * top / 4) }),
          svg('text', { x: EDGE.left - 8, y: y(i * top / 4) + 4, 'text-anchor': 'end' }, short(i * top / 4)))),
        timesIn(start, end).map(at => svg('text', { class: 'time', 'data-key': `t${at}`, x: x(at), y: CHART_HEIGHT - 6, 'text-anchor': 'middle' }, hourAndMinute(at))),
        looked >= 0 && svg('line', { class: 'cross', x1: x(points[statuses[0]][looked][0]), x2: x(points[statuses[0]][looked][0]), y1: EDGE.top, y2: EDGE.top + tall }),
        statuses.map(status => svg('path', { class: `line ${status}`, d: pathOf(points[status], x, y) })),
        statuses.map(status => {
          const [at, value] = points[status][looked >= 0 ? looked : points[status].length - 1] || [];
          return typeof value === 'number' && svg('circle', { class: `dot ${status}`, cx: x(at), cy: y(value), r: 4 });
        })),
      looked >= 0 && h('div', { class: 'tip', 'data-x': String(x(points[statuses[0]][looked][0])) },
        h('time', null, history.step_ms < 60000 ? clock(points[statuses[0]][looked][0]) : hourAndMinute(points[statuses[0]][looked][0])),
        statuses.map(status => h('div', null, key(status), h('b', null, points[status][looked][1] === null ? '–' : short(points[status][looked][1])), h('span', null, STATUSES[status]))))),
    note && h('p', { class: 'note' }, note),
    charts.asNumbers && h('div', { class: 'events', tabindex: '0', role: 'region', 'aria-label': `${title} as numbers` }, table(
      [['Time'], ...statuses.map(status => [STATUSES[status], 'number'])],
      points[statuses[0]].map(([at], i) => [at, i])
        .filter(([at, i], _, all) => (i === all.length - 1 || at % rowEvery(history) === 0) && statuses.some(status => points[status][i][1] !== null)).reverse()
        .map(([at, i]) => [String(at), clock(at), ...statuses.map(status => (points[status][i][1] === null ? '–' : short(points[status][i][1])))]),
      'Nothing is known yet.')));
}

// The numbers have a row for every ten seconds, every minute or every hour.
const rowEvery = history => [10000, 60000, 3600000].find(each => each > history.step_ms);

// Leaves a gap wherever a value is not known.
function pathOf(points, x, y) {
  let path = '';
  let isDrawing = false;
  for (const [at, value] of points) {
    if (value !== null) path += `${isDrawing ? 'L' : 'M'}${x(at)} ${y(value)}`;
    isDrawing = value !== null;
  }
  return path;
}

function nearest(points, wanted) {
  let best = -1;
  points.forEach(([at], i) => { if (best < 0 || Math.abs(at - wanted) < Math.abs(points[best][0] - wanted)) best = i; });
  return best;
}

// Round times to write below a chart, as many as fit.
function timesIn(start, end) {
  const most = Math.max(2, Math.floor((charts.width - EDGE.left) / 80));
  const minutes = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720].find(each => (end - start) / (each * 60000) <= most) || 1440;
  // Counted from midnight here, not in Greenwich.
  const shift = new Date(end).getTimezoneOffset() * 60000;
  const step = minutes * 60000;
  const times = [];
  for (let at = Math.ceil((start - shift) / step) * step + shift; at <= end; at += step) {
    const place = (at - start) / (end - start);
    if (place > 0.03 && place < 0.98) times.push(at);
  }
  return times;
}

// One bar for all jobs of a queue, split by status.
function shares(sums) {
  if (!sums.known) return '–';
  const parts = Object.keys(STATUSES).filter(status => sums[status] > 0);
  const total = parts.reduce((sum, status) => sum + sums[status], 0);
  if (!total) return h('span', { class: 'muted' }, 'none');
  // The smallest part must still be visible.
  const sizes = parts.map(status => Math.max(sums[status] / total, 0.03));
  const all = sizes.reduce((sum, size) => sum + size, 0);
  const label = parts.map(status => `${STATUSES[status]} ${count(sums[status])} (${percent(sums[status] / total)})`).join(', ');
  let from = 0;
  return h('div', { title: label }, svg('svg', { role: 'img', 'aria-label': label }, parts.map((status, i) => {
    const at = from;
    from += sizes[i] / all;
    return [
      svg('rect', { class: status, x: `${(at * 100).toFixed(2)}%`, width: `${(sizes[i] / all * 100).toFixed(2)}%`, height: '100%' }),
      i > 0 && svg('rect', { class: 'gap', x: `${(at * 100).toFixed(2)}%`, width: 2, height: '100%' }),
    ];
  })));
}

const percent = share => (share > 0 && share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`);

// Sizes and places that only the finished page knows. The page may not carry
// styles of its own, so these are set from here.
function placeCharts() {
  const plot = document.querySelector('.plot');
  if (plot && plot.clientWidth && plot.clientWidth !== charts.width) {
    charts.width = plot.clientWidth;
    drawSoon();
  }
  for (const tip of document.querySelectorAll('.tip')) {
    const at = Number(tip.dataset.x);
    tip.style.left = `${at > charts.width / 2 ? at - tip.offsetWidth - 12 : at + 12}px`;
  }
}

function lookAt(id, share) {
  charts.at = id ? { id, share: Math.min(1, Math.max(0, share)) } : null;
  drawSoon();
}

/* Keeping up to date: the server sends whatever is watched as soon as it has
   changed. Nobody has to ask again. */

const RETRY_MS = 2000;
const NO_DASHBOARD = 'The dashboard does not answer';

// What was sent last, by resource: `data`, and the `problem` there is now.
const answers = new Map();
const listening = { source: null, to: '', isLost: false, retry: 0 };
// The server's clock, so that ages are right on a machine whose own is not.
const time = { theirs: Date.now(), ours: performance.now() };
const now = () => time.theirs + performance.now() - time.ours;

function listen(resources) {
  const to = resources.join('\n');
  if (document.hidden || listening.to === to) return;
  hangUp();
  listening.to = to;
  for (const known of [...answers.keys()]) if (!resources.includes(known)) answers.delete(known);
  const source = new EventSource('/api/live?' + resources.map(each => 'watch=' + encodeURIComponent(each)).join('&'));
  listening.source = source;
  for (const each of resources) {
    source.addEventListener(each, event => {
      const answer = JSON.parse(event.data);
      Object.assign(time, { theirs: answer.now_ms, ours: performance.now() });
      listening.isLost = false;
      answers.set(each, answer.data ? { data: answer.data } : { data: answers.get(each)?.data, problem: answer.problem });
      drawSoon();
    });
  }
  source.onerror = () => {
    listening.isLost = true;
    // The browser connects again by itself unless it was turned away.
    if (source.readyState === EventSource.CLOSED) {
      hangUp();
      listening.retry = setTimeout(drawSoon, RETRY_MS);
    }
    drawSoon();
  };
}

function hangUp() {
  clearTimeout(listening.retry);
  listening.source?.close();
  Object.assign(listening, { source: null, to: '' });
}

function readRoute() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const parameters = Object.fromEntries(new URLSearchParams(query || ''));
  return { view: Object.hasOwn(VIEWS, path) ? path : 'overview', parameters };
}

// The queue asked for, or else the one that was busiest when first needed.
let busiest = '';
function chosenQueue() {
  if (route.parameters.queue || !views[route.view].needsQueue) return route.parameters.queue || '';
  if (!overview) return '';
  if (!overview.queues.some(queue => queue.name === busiest)) {
    const amount = queue => queue.groups * 1e9 + queue.active * 1e6 + queue.waiting + queue.grouped;
    const [first] = [...overview.queues].sort((a, b) => amount(b) - amount(a));
    busiest = first ? first.name : '';
  }
  return busiest;
}

function queueChoice(queue, all) {
  const names = overview.queues.map(each => each.name);
  if (queue && !names.includes(queue)) names.push(queue);
  return h('label', null, 'Queue', h('select', { id: 'queue' },
    all && h('option', { value: '', selected: !queue }, all),
    names.map(name => h('option', { value: name, selected: name === queue }, name))));
}

function drawNavigation(queue) {
  show('nav', Object.entries(VIEWS).map(([name, label]) =>
    h('a', { href: address(name, views[name].needsQueue ? { queue } : {}), 'aria-current': route.view === name && 'page' }, label)));
}

let isDrawing = false;
function drawSoon() {
  if (isDrawing) return;
  isDrawing = true;
  requestAnimationFrame(() => { isDrawing = false; draw(); });
}

function draw() {
  const view = views[route.view];
  overview = answers.get('overview')?.data || overview;
  const queue = chosenQueue();
  const isMissing = Boolean(view.needsQueue && !queue);
  const watched = view.watches && !isMissing ? view.watches(queue, route.parameters) : null;
  const job = route.parameters.job && queue ? resource('job', { queue, id: route.parameters.job }) : null;
  const resources = ['overview', watched, job].filter(Boolean);
  listen(resources);
  drawNavigation(queue);

  const problem = resources.map(each => answers.get(each)?.problem).find(each => each && each.status !== 404);
  if (listening.isLost) show('status', state('bad', 'critical', NO_DASHBOARD));
  else if (problem) show('status', h('span', { title: problem.message }, state('bad', 'critical', problem.status === 502 ? NO_REDIS : problem.message)));
  else if (answers.get('overview')) show('status', redisState());

  // Until everything has arrived, the view before stays.
  const data = watched ? answers.get(watched)?.data : null;
  if (overview && isMissing) show('view', h('p', { class: 'empty' }, 'There are no queues yet.'));
  else if (overview && (data || !watched)) show('view', view.needsQueue && h('div', { class: 'bar' }, queueChoice(queue)), view.draw(data, queue, route.parameters));
  else if (problem || listening.isLost) show('view', h('p', { class: 'empty' }, 'Nothing to show yet.'));
  const choice = document.getElementById('queue');
  if (choice && choice.value !== queue && document.activeElement !== choice) choice.value = queue;
  placeCharts();
  showJob(job && answers.get(job));
}

function showJob(answer) {
  const dialog = document.getElementById('job');
  if (!route.parameters.job) {
    if (dialog.open) dialog.close();
    return;
  }
  if (!answer) return;
  if (answer.data && !answer.problem) show('job', drawJob(answer.data));
  else if (answer.problem?.status === 404) show('job', h('div', { class: 'bar' }, h('h2', { id: 'job-title' }, `Job #${route.parameters.job} is gone`), h('button', { class: 'end', type: 'button', 'data-action': 'close' }, 'Close')));
  else return;
  if (!dialog.open) dialog.showModal();
}

function closeJob() {
  const { job, ...parameters } = route.parameters;
  if (!job) return;
  document.getElementById('job').close();
  location.hash = address(route.view, parameters);
}

addEventListener('hashchange', () => { route = readRoute(); drawSoon(); });
addEventListener('resize', drawSoon);
// Nobody sees a hidden page, and browsers allow few streams at once.
document.addEventListener('visibilitychange', () => { if (document.hidden) hangUp(); else drawSoon(); });
document.addEventListener('change', event => {
  if (event.target.id === 'queue') location.hash = address(route.view, { queue: event.target.value, span: route.view === 'overview' && route.parameters.span });
});
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (event.target.id === 'job') closeJob();
  if (!button) return;
  if (button.dataset.go) location.hash = button.dataset.go;
  if (button.dataset.action === 'close') closeJob();
  if (button.dataset.action === 'pause') { stream.paused = !stream.paused; drawSoon(); }
  if (button.dataset.action === 'numbers') { charts.asNumbers = !charts.asNumbers; drawSoon(); }
});
document.getElementById('job').addEventListener('cancel', event => { event.preventDefault(); closeJob(); });

for (const kind of ['pointermove', 'pointerdown']) {
  document.addEventListener(kind, event => {
    const plot = event.target.closest?.('.plot');
    if (!plot) {
      if (charts.at?.byPointer) lookAt(null);
      return;
    }
    const { left, width } = plot.getBoundingClientRect();
    lookAt(plot.dataset.chart, (event.clientX - left - EDGE.left) / (width - EDGE.left - EDGE.right));
    charts.at.byPointer = true;
  });
}
document.addEventListener('keydown', event => {
  const plot = event.target.closest?.('.plot');
  const move = { ArrowLeft: -0.02, ArrowRight: 0.02, Home: -1, End: 1 }[event.key];
  if (!plot || (!move && event.key !== 'Escape')) return;
  event.preventDefault();
  const from = charts.at?.id === plot.dataset.chart ? charts.at.share : 1;
  if (move) lookAt(plot.dataset.chart, from + move);
  else lookAt(null);
});
document.addEventListener('focusout', event => { if (event.target.closest?.('.plot')) lookAt(null); });

route = readRoute();
draw();
// Ages go on while nothing happens.
setInterval(drawSoon, 1000);
