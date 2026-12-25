'use strict';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const pad = n => String(n).padStart(2, '0');
const abc = i => String.fromCharCode(65 + i);

const MODE_KEY = 'physics-lab-practice:v2:mode';
const KIND_META = [
  ['ALL', '全部题型'],
  ['calc', '计算与读数'],
  ['fill', '概念填空'],
  ['single', '单选题'],
  ['multi', '多选题'],
  ['judge', '判断题'],
  ['self', '主观自评']
];

let manifest = null;
const modeCache = {};
const states = {};
let modeIdx = 0;
let mode = null;
let bank = [];
let state = null;
let topicsCollapsed = false;

function warn() {
  $('saved').className = 'warn';
  $('saved').textContent = '进度仅本页有效';
}

function save() {
  if (!mode || !state) return;
  try {
    localStorage.setItem(mode.key, JSON.stringify(state));
    localStorage.setItem(MODE_KEY, String(modeIdx));
    $('saved').className = '';
    $('saved').textContent = '已保存到本机';
  } catch {
    warn();
  }
}

function emptyState() {
  return {
    answers: {},
    done: {},
    manual: {},
    drafts: {},
    missed: [],
    topic: 'ALL',
    kind: 'ALL',
    round: 0,
    retrying: false,
    review: null
  };
}

function migrateLegacy(m) {
  if (!m.legacyKey) return null;
  try {
    const old = JSON.parse(localStorage.getItem(m.legacyKey));
    if (!old || !Array.isArray(old.attempts)) return null;
    const st = emptyState();
    for (const att of old.attempts) {
      if (!att || !att.answers) continue;
      for (const [k, v] of Object.entries(att.answers)) st.answers[Number(k)] = v;
      if (att.done && Array.isArray(att.ids)) {
        for (const id of att.ids) st.done[id] = true;
      }
      if (att.manual) {
        for (const [k, v] of Object.entries(att.manual)) st.manual[Number(k)] = v;
      }
      if (att.drafts) {
        for (const [k, v] of Object.entries(att.drafts)) st.drafts[Number(k)] = v;
      }
    }
    if (Array.isArray(old.missed)) st.missed = [...new Set(old.missed)];
    if (Number.isInteger(old.round) && old.round >= 0) st.round = old.round;
    return st;
  } catch {
    return null;
  }
}

function loadState(m) {
  if (states[m.id]) return states[m.id];
  let st = emptyState();
  try {
    const raw = localStorage.getItem(m.key);
    if (raw) {
      const old = JSON.parse(raw);
      if (old && typeof old.answers === 'object' && typeof old.done === 'object') {
        st = Object.assign(emptyState(), old);
        $('saved').className = '';
        $('saved').textContent = '已恢复本地进度';
      }
    } else {
      const migrated = migrateLegacy(m);
      if (migrated) {
        st = migrated;
        localStorage.setItem(m.key, JSON.stringify(st));
        $('saved').className = '';
        $('saved').textContent = '已迁移旧版进度';
      } else {
        $('saved').className = '';
        $('saved').textContent = '离线就绪';
      }
    }
  } catch {
    warn();
  }
  states[m.id] = st;
  return st;
}

function kindGroup(q) {
  if (q.type === 'self') return 'self';
  if (q.type === 'multi') return 'multi';
  if (q.type === 'choice') return q.opts.length === 2 ? 'judge' : 'single';
  if (/计算|读数|数据处理|数值/.test(q.kind) || q.tol != null) return 'calc';
  return 'fill';
}

const unknown = (q, a) => q.type === 'choice' ? a === q.opts.length : a === null;
const answered = (q, a) => unknown(q, a) || (Array.isArray(a) ? a.length > 0 : a != null && String(a).trim() !== '');
const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/\s+/g, '').replace(/[−–—﹣]/g, '-').replace(/[÷⁄]/g, '/').replace(/。/g, '.').replace(/[×·]\s*10\^/g, 'e');

function numeric(s) {
  const bits = s.split('/');
  if (bits.length > 2 || !bits.every(x => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(x))) return NaN;
  return Number(bits[0]) / Number(bits[1] ?? 1);
}

function blankMark(q, a) {
  const unit = norm(q.unit || '');
  const split = s => norm(s).split(';').map(x => unit && x.endsWith(unit) ? x.slice(0, -unit.length) : x);
  const typed = split(a);
  let comparable = false;
  for (const alias of q.answer) {
    const ref = split(alias);
    if (ref.length !== typed.length) continue;
    const marks = ref.map((x, i) => {
      if (typed[i] === x) return true;
      const num = numeric(typed[i]), standard = numeric(x);
      if (!Number.isFinite(num) || !Number.isFinite(standard)) return null;
      const tol = q.tol ?? 1e-6;
      return Math.abs(num - standard) <= tol + Number.EPSILON * Math.max(Math.abs(num), Math.abs(standard));
    });
    if (marks.every(Boolean)) return true;
    if (!marks.includes(null)) comparable = true;
  }
  return comparable ? false : null;
}

function ctxObj() {
  return state.retrying ? state.review : state;
}

function isDone(id) {
  return state.retrying ? !!state.review.done : !!state.done[id];
}

function ansOf(id) {
  return ctxObj().answers[id];
}

function manualOf(id) {
  return ctxObj().manual?.[id];
}

function mark(id) {
  const q = bank[id], a = ansOf(id);
  if (unknown(q, a)) return false;
  if (q.type === 'choice') return a === q.answer;
  if (q.type === 'multi') return Array.isArray(a) && a.length === q.answer.length && q.answer.every(n => a.includes(n));
  const m = manualOf(id);
  if (m != null) return m;
  return q.type === 'self' ? null : blankMark(q, a);
}

const judge = q => q.type === 'choice' && q.opts.length === 2;

function display(q, a, standard = false) {
  if (!standard && unknown(q, a)) return '不会';
  if (q.type === 'choice') return judge(q) ? q.opts[a] : abc(a);
  if (q.type === 'multi') return (a || []).map(abc).join('、');
  if (q.type === 'blank' && standard) return a[0] + (q.unit && !norm(a[0]).endsWith(norm(q.unit)) ? ' ' + q.unit : '');
  return a ?? '';
}

function verdict(id) {
  const q = bank[id], a = ansOf(id), man = manualOf(id);
  if (unknown(q, a)) return '不会';
  if (man != null) return (q.type === 'self' ? '自评' : '核对') + (man ? '正确' : '有误');
  if (mark(id) === null) return q.type === 'self' ? '待自评' : '待核对';
  return mark(id) ? '答对了' : '答错了';
}

function visibleRounds() {
  if (state.topic === 'ALL' && state.kind === 'ALL') return mode.rounds;
  const ids = [];
  for (let i = 0; i < bank.length; i++) {
    const q = bank[i];
    if (state.topic !== 'ALL' && q.topic !== state.topic) continue;
    if (state.kind !== 'ALL' && kindGroup(q) !== state.kind) continue;
    ids.push(i);
  }
  const out = [];
  for (let j = 0; j < ids.length; j += 5) out.push(ids.slice(j, j + 5));
  return out;
}

function currentIds() {
  if (state.retrying) return state.review?.ids || [];
  const rs = visibleRounds();
  if (!rs.length) return [];
  if (state.round >= rs.length) state.round = 0;
  return rs[state.round];
}

function topicTitle(ids) {
  if (!ids.length) return '暂无匹配题目';
  const ts = [...new Set(ids.map(id => bank[id].topic))];
  return ts.length === 1 ? ts[0] : '多专题综合练习';
}

function imgSrc(key) {
  return manifest.images[key] || '';
}

function picture(key, alt, scan = false) {
  const src = imgSrc(key);
  if (!src) return '';
  return `<button class="picture ${scan ? 'scan' : ''}" data-image="${esc(key)}" aria-label="放大查看：${esc(alt)}" title="点击放大"><img src="${esc(src)}" alt="${esc(alt)}" loading="lazy"></button>`;
}

function figure(key, cap) {
  return key && imgSrc(key) ? `<figure>${picture(key, cap || '讲解图')}<figcaption>${esc(cap)}</figcaption></figure>` : '';
}

function assessment(id) {
  const q = bank[id], a = ansOf(id);
  if (!['blank', 'self'].includes(q.type) || unknown(q, a)) return '';
  const chosen = manualOf(id), self = q.type === 'self';
  const tip = self ? '对照要点，自评解题过程与结果。' : mark(id) === null ? '未自动匹配，请核对等价表达。' : '如有等价表达或精度要求，可手动校正。';
  return `<div class="assess" id="assess${id}">
   <span>${tip}</span>
   <button data-mark="true" aria-pressed="${chosen === true}">${self ? '自评正确' : '判为正确'}</button>
   <button class="bad" data-mark="false" aria-pressed="${chosen === false}">${self ? '自评有误' : '判为有误'}</button>
  </div>`;
}

function analysis(id) {
  const q = bank[id], done = isDone(id), a = ansOf(id);
  const answer = display(q, q.answer, true);
  const mine = done ? `<p><b>你的作答：</b>${esc(display(q, a))}</p>` : '';
  const extra = q.fig2 && imgSrc(q.fig2) ? `<details><summary>查看补充实景/原理图</summary>${figure(q.fig2, q.cap2)}</details>` : '';
  const box = `<div class="answer"><p><b>${q.type === 'self' ? '参考要点' : '参考答案'}：</b>${esc(answer)}</p>${mine}</div>`;
  return `${done ? box : ''}
   <h3>读题与条件</h3><p>${esc(q.read)}</p>
   ${figure(q.fig, q.cap)}${extra}
   <h3>推导与解析</h3><p>${esc(q.why)}</p>
   ${done ? '' : box}
   <small class="source">来源：${esc(q.src)}</small>
   ${done ? assessment(id) : `<button class="flat" data-peek="${id}">收起讲解，返回作答</button>`}`;
}

function choices(id) {
  const q = bank[id], done = isDone(id), a = ansOf(id), multi = q.type === 'multi';
  const letters = q.opts.every((s, i) => s.trim() === abc(i));
  const compact = letters || judge(q);
  const opts = [...q.opts, '不会'].map((opt, i) => {
    const skip = i === q.opts.length;
    const selected = skip ? unknown(q, a) : multi ? !!a?.includes(i) : a === i;
    const right = multi ? q.answer.includes(i) : q.answer === i;
    const result = done ? (right ? 'right' : selected ? 'wrong' : '') : '';
    const badge = letters ? '' : `<b aria-hidden="${judge(q) || skip}">${skip ? '?' : judge(q) ? (i === 0 ? '✓' : '×') : abc(i)}</b>`;
    return `<label><input type="${multi ? 'checkbox' : 'radio'}" name="q${id}" value="${i}" ${selected ? 'checked' : ''} ${done ? 'disabled' : ''}>
     <span class="option ${skip ? 'unknown' : ''} ${result}">${badge}<span>${esc(opt)}</span></span></label>`;
  }).join('');
  return `<div class="options ${multi ? 'multi' : ''} ${letters ? 'letters' : ''} ${compact ? 'compact' : ''}" role="${multi ? 'group' : 'radiogroup'}" aria-labelledby="stem${id}">${opts}</div>`;
}

function entry(id) {
  const q = bank[id], done = isDone(id), a = ansOf(id);
  if (done && unknown(q, a)) return '';
  const value = esc(unknown(q, a) ? '' : (a ?? ''));
  const attrs = `aria-labelledby="stem${id}" autocomplete="off" ${done ? 'readonly' : ''}`;
  if (q.type === 'self') return `<textarea ${attrs} rows="4" placeholder="写下思路、步骤和结果，交卷后对照要点自评。">${value}</textarea>`;
  const many = norm(q.answer[0]).includes(';');
  const hint = many ? '按顺序填写，多空用分号隔开' : q.unit ? '填写数值' : '填写答案';
  return `<div class="entry"><input type="text" ${attrs} value="${value}" placeholder="${hint}">${q.unit ? `<b class="unit">${esc(q.unit)}</b>` : ''}</div>`;
}

function question(id) {
  const q = bank[id], done = isDone(id), a = ansOf(id), text = ['self', 'blank'].includes(q.type);
  const ids = currentIds();
  const result = done ? `<strong class="${mark(id) === null ? 'pending' : mark(id) ? 'good' : 'bad'}">${verdict(id)}</strong>` : '';
  const skip = text ? `<button class="unknown" data-skip aria-pressed="${unknown(q, a)}">不会</button>` : '';
  const tools = done ? '' : `<div class="tools">${skip}<button class="peek flat" data-peek="${id}" aria-expanded="false" aria-controls="explain${id}">看讲解</button></div>`;
  const showTopic = state.retrying || topicTitle(ids) !== q.topic;
  return `<article id="q${id}" data-id="${id}">
    <div class="meta"><span class="num">${pad(id + 1)}</span><span class="kind-tag">${esc(q.kind)}</span>${showTopic ? '<span>' + esc(q.topic) + '</span>' : ''}${result}</div>
    <h2 id="stem${id}">${esc(q.stem || ('第 ' + (id + 1) + ' 题'))}${q.scans?.length ? '<span class="scanTip">点原图放大</span>' : ''}</h2>
    ${(q.scans || []).map((key, i) => picture(key, '原题图 ' + (i + 1), true)).join('')}
    ${text ? entry(id) : choices(id)}${tools}
    <section id="explain${id}" class="analysis" ${done ? '' : 'hidden'}>${done ? analysis(id) : ''}</section>
   </article>`;
}

function nextUnfinishedRound(rs) {
  for (let offset = 1; offset <= rs.length; offset++) {
    const idx = (state.round + offset) % rs.length;
    if (rs[idx].some(id => !state.done[id])) return idx;
  }
  return null;
}

function renderOverview() {
  const totalBank = manifest.modes.reduce((s, m) => s + m.count, 0);
  const doneCount = Object.keys(state.done).filter(k => state.done[k] && bank[Number(k)]).length;
  const pct = bank.length ? Math.round((doneCount / bank.length) * 100) : 0;
  $('overview').innerHTML = `
   <div class="overview-main">
    <strong>华科物理实验（下）全 12 实验题库</strong>
    <span class="pill">共 ${totalBank} 题</span>
    <span class="note">当前模式：${esc(mode.title)}（已交卷 ${doneCount} / ${bank.length} 题）</span>
   </div>
   <div class="bar-wrap" aria-label="当前模式完成进度 ${pct}%">
    <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
    <small>${pct}%</small>
   </div>`;
}

function renderFilters() {
  const allTopics = manifest.topics;
  const topicCounts = {};
  const topicDone = {};
  for (const t of allTopics) { topicCounts[t] = 0; topicDone[t] = 0; }
  for (let i = 0; i < bank.length; i++) {
    const t = bank[i].topic;
    if (topicCounts[t] != null) {
      topicCounts[t]++;
      if (state.done[i]) topicDone[t]++;
    }
  }
  const allDone = Object.values(topicDone).reduce((a, b) => a + b, 0);
  $('topics').className = 'chips' + (topicsCollapsed ? ' collapsed' : '');
  $('toggleTopics').setAttribute('aria-expanded', String(!topicsCollapsed));
  $('toggleTopics').textContent = topicsCollapsed ? '展开 12 实验' : '收起列表';
  $('topics').innerHTML = [
    `<button class="chip" data-topic="ALL" aria-pressed="${!state.retrying && state.topic === 'ALL'}">全部 12 实验 <em>${allDone}/${bank.length}</em></button>`,
    ...allTopics.map(t => {
      const done = topicDone[t] === topicCounts[t] && topicCounts[t] > 0;
      return `<button class="chip ${done ? 'done-topic' : ''}" data-topic="${esc(t)}" aria-pressed="${!state.retrying && state.topic === t}">${esc(t)} <em>${topicDone[t]}/${topicCounts[t]}</em></button>`;
    })
  ].join('');

  // Kind counts within currently selected topic
  const kindCounts = { ALL: 0, calc: 0, fill: 0, single: 0, multi: 0, judge: 0, self: 0 };
  for (let i = 0; i < bank.length; i++) {
    const q = bank[i];
    if (state.topic !== 'ALL' && q.topic !== state.topic) continue;
    kindCounts.ALL++;
    kindCounts[kindGroup(q)]++;
  }
  $('kinds').innerHTML = KIND_META
    .filter(([k]) => k === 'ALL' || kindCounts[k] > 0)
    .map(([k, label]) => `<button class="chip" data-kind="${k}" aria-pressed="${!state.retrying && state.kind === k}">${label} <em>${kindCounts[k]}</em></button>`)
    .join('');
}

function progress() {
  const ids = currentIds();
  if (!ids.length) {
    $('status').textContent = '0 / 0';
    $('dots').innerHTML = '';
    $('action').disabled = true;
    $('action').textContent = '无题目';
    $('reset').disabled = true;
    $('score').replaceChildren();
    return;
  }
  const allDone = ids.every(id => isDone(id));
  const pendingIds = ids.filter(id => isDone(id) && mark(id) === null);
  const doneRight = ids.filter(id => isDone(id) && mark(id) === true).length;
  const filledCount = ids.filter(id => isDone(id) || answered(bank[id], ansOf(id))).length;

  if (allDone) {
    $('status').textContent = pendingIds.length
      ? `已判 ${ids.length - pendingIds.length} / ${ids.length} · 待核 ${pendingIds.length}`
      : `答对 ${doneRight} / ${ids.length}`;
  } else {
    $('status').textContent = `已答 ${filledCount} / ${ids.length}`;
  }

  $('dots').innerHTML = ids.map(id => {
    const d = isDone(id), filled = answered(bank[id], ansOf(id));
    const cls = d ? (mark(id) === null ? 'wait' : mark(id) ? 'filled' : 'miss') : filled ? 'filled' : '';
    const label = d ? verdict(id) : filled ? '已答' : '未答';
    return `<button data-jump="${id}" class="${cls}" aria-label="第 ${id + 1} 题，${label}">${id + 1}</button>`;
  }).join('');

  const rs = visibleRounds();
  const next = state.retrying ? null : nextUnfinishedRound(rs);
  $('action').disabled = !allDone && filledCount < ids.length;
  $('action').textContent = !allDone
    ? '交卷看解析'
    : pendingIds.length
      ? '去核对答案'
      : state.retrying
        ? (state.missed.length ? '继续重练' : '返回练习')
        : next != null
          ? '下一轮 →'
          : state.missed.length
            ? '错题重练'
            : '回到第 1 轮';

  $('reset').disabled = !allDone && filledCount === 0;

  if (!allDone) {
    $('score').replaceChildren();
    return;
  }
  const skipped = ids.filter(id => unknown(bank[id], ansOf(id))).length;
  const wrong = ids.length - doneRight - pendingIds.length - skipped;
  $('score').innerHTML = `<div><strong>${pendingIds.length ? '本轮待自评或核对 ' + pendingIds.length + ' 题' : `本轮答对 ${doneRight} / ${ids.length} 题`}</strong>
   <p class="note">答对 ${doneRight} 题　答错 ${wrong} 题　不会 ${skipped} 题</p></div>
   <button id="copy">复制本轮结果</button>`;
  $('copy').onclick = copyResult;
}

function navigation() {
  renderOverview();
  $('modes').innerHTML = manifest.modes.map((m, i) =>
    `<button data-mode="${i}" aria-pressed="${i === modeIdx}"><span>${esc(m.title)}</span><small>${m.count} 题</small></button>`
  ).join('');
  renderFilters();

  const rs = visibleRounds();
  const ids = currentIds();
  const allDone = ids.length > 0 && ids.every(id => isDone(id));
  const anyPending = ids.some(id => isDone(id) && mark(id) === null);

  $('picker').innerHTML = (state.retrying ? '<option value="-1" disabled>错题与不会重练</option>' : '') +
    rs.map((group, n) => {
      const done = group.every(id => state.done[id]);
      const pend = done && group.some(id => {
        const q = bank[id], a = state.answers[id];
        if (unknown(q, a)) return false;
        if (q.type === 'choice' || q.type === 'multi') return false;
        if (state.manual?.[id] != null) return false;
        return q.type === 'self' || blankMark(q, a) === null;
      });
      const suffix = !done ? '' : pend ? ' · 待核对' : ' ✓';
      return `<option value="${n}">第 ${pad(n + 1)} 轮 · ${esc(topicTitle(group))} · ${group[0] + 1}–${group.at(-1) + 1} 题${suffix}</option>`;
    }).join('');
  $('picker').disabled = !rs.length && !state.retrying;
  $('picker').value = state.retrying ? '-1' : String(state.round);

  const resume = state.review && state.review.done && state.review.ids.some(id => {
    const q = bank[id], a = state.review.answers[id];
    if (unknown(q, a)) return false;
    if (q.type === 'choice' || q.type === 'multi') return false;
    if (state.review.manual?.[id] != null) return false;
    return q.type === 'self' || blankMark(q, a) === null;
  });
  $('retry').disabled = !state.retrying && !state.missed.length && !resume;
  $('retry').textContent = state.retrying ? '返回练习' : resume ? '重练待核对' : `错题重练 (${state.missed.length})`;

  const kindLabel = KIND_META.find(([k]) => k === state.kind)?.[1] || '';
  $('topic').textContent = state.retrying
    ? '错题与不会重练'
    : topicTitle(ids) + (state.kind !== 'ALL' ? ' · ' + kindLabel : '');
  $('round').textContent = state.retrying
    ? `待重练 ${state.missed.length} 题`
    : rs.length ? `第 ${state.round + 1} / ${rs.length} 轮` : '0 轮';
  $('hint').textContent = !ids.length
    ? '当前筛选条件下没有匹配题目，请切换实验或题型。'
    : allDone
      ? (anyPending ? '请对照要点完成自评或核对，待核题暂不计分。' : '本轮已交卷，可逐题查看解析与实拍图。答错和不会的题已加入错题重练。')
      : `本轮 ${ids.length} 题，答完交卷。可先点「看讲解」看读题思路与实拍图（不计分）。`;
}

function render() {
  navigation();
  const ids = currentIds();
  $('questions').innerHTML = ids.length
    ? ids.map(question).join('')
    : '<div class="empty">当前筛选下暂无题目，点击上方「全部 12 实验」或「全部题型」查看全部题目。</div>';
  progress();
}

function update(scrollTop = true) {
  save();
  render();
  if (scrollTop) window.scrollTo(0, 0);
}

function record(ids) {
  const graded = ids.filter(id => mark(id) !== null);
  state.missed = state.missed.filter(id => !graded.includes(id)).concat(graded.filter(id => mark(id) === false));
}

function startReview() {
  if (!state.missed.length && !state.review) return;
  const revPending = state.review && state.review.done && state.review.ids.some(id => {
    const q = bank[id], a = state.review.answers[id];
    if (unknown(q, a)) return false;
    if (q.type === 'choice' || q.type === 'multi') return false;
    if (state.review.manual?.[id] != null) return false;
    return q.type === 'self' || blankMark(q, a) === null;
  });
  if (!state.review || (state.review.done && !revPending)) {
    if (!state.missed.length) return;
    state.review = { ids: state.missed.slice(0, 5), answers: {}, done: false, manual: {}, drafts: {} };
  }
  state.retrying = true;
  update();
}

async function openMode(n) {
  modeIdx = n;
  const meta = manifest.modes[n];
  if (!modeCache[meta.id]) {
    $('saved').textContent = '加载题库…';
    if (window.__INLINE__?.modes?.[meta.id]) {
      modeCache[meta.id] = window.__INLINE__.modes[meta.id];
    } else {
      const res = await fetch(meta.file);
      if (!res.ok) throw new Error('无法加载题库：' + meta.file);
      modeCache[meta.id] = await res.json();
    }
  }
  mode = Object.assign({}, meta, modeCache[meta.id]);
  bank = mode.bank;
  state = loadState(mode);
  if ($('saved').textContent === '加载题库…') {
    $('saved').className = '';
    $('saved').textContent = '离线就绪';
  }
  // Ensure selected kind exists in current topic
  if (state.kind !== 'ALL') {
    const has = bank.some(q => (state.topic === 'ALL' || q.topic === state.topic) && kindGroup(q) === state.kind);
    if (!has) state.kind = 'ALL';
  }
  render();
  window.scrollTo(0, 0);
}

$('toggleTopics').onclick = () => {
  topicsCollapsed = !topicsCollapsed;
  renderFilters();
};

$('modes').onclick = e => {
  const b = e.target.closest('[data-mode]');
  if (!b || Number(b.dataset.mode) === modeIdx) return;
  openMode(Number(b.dataset.mode)).then(() => {
    try { localStorage.setItem(MODE_KEY, String(modeIdx)); } catch { warn(); }
  });
};

$('topics').onclick = e => {
  const b = e.target.closest('[data-topic]');
  if (!b) return;
  state.topic = b.dataset.topic;
  state.retrying = false;
  state.round = 0;
  // Reset kind filter if empty under new topic
  if (state.kind !== 'ALL' && !visibleRounds().length) state.kind = 'ALL';
  update(false);
};

$('kinds').onclick = e => {
  const b = e.target.closest('[data-kind]');
  if (!b) return;
  state.kind = b.dataset.kind;
  state.retrying = false;
  state.round = 0;
  update(false);
};

$('picker').onchange = e => {
  state.round = Number(e.target.value);
  state.retrying = false;
  update();
};

$('retry').onclick = () => {
  if (!state.retrying) return startReview();
  state.retrying = false;
  update();
};

$('reset').onclick = () => {
  if (!window.confirm('仅清空本轮作答与自评，其他题目不变。重新交卷后再更新错题。确定重做本轮？')) return;
  if (state.retrying) {
    state.review = { ids: state.review.ids, answers: {}, done: false, manual: {}, drafts: {} };
  } else {
    for (const id of currentIds()) {
      delete state.answers[id];
      delete state.done[id];
      delete state.manual[id];
      delete state.drafts[id];
    }
  }
  update();
};

$('dots').onclick = e => {
  const b = e.target.closest('[data-jump]');
  if (b) $('q' + b.dataset.jump)?.scrollIntoView();
};

$('questions').oninput = e => {
  const input = e.target;
  const card = input.closest('article');
  if (!card) return;
  const id = Number(card.dataset.id);
  if (isDone(id)) return;
  const q = bank[id], bag = ctxObj();
  if (q.type === 'choice') {
    bag.answers[id] = Number(input.value);
  } else if (q.type === 'multi') {
    const boxes = [...card.querySelectorAll('input')], skip = boxes.pop();
    if (input === skip) boxes.forEach(b => b.checked = false);
    else skip.checked = false;
    bag.answers[id] = skip.checked ? null : boxes.filter(b => b.checked).map(b => Number(b.value));
  } else {
    bag.answers[id] = input.value;
    card.querySelector('[data-skip]')?.setAttribute('aria-pressed', 'false');
  }
  save();
  progress();
};

function preview(id) {
  const panel = $('explain' + id), button = $('q' + id).querySelector('.peek');
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
  button.textContent = panel.hidden ? '看讲解' : '收起讲解';
  if (panel.hidden) {
    panel.replaceChildren();
    $('q' + id).scrollIntoView();
  } else {
    panel.innerHTML = analysis(id);
    button.scrollIntoView({ block: 'start' });
  }
}

$('questions').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.hasAttribute('data-image')) return showImage(b);
  const card = b.closest('article');
  if (!card) return;
  const id = Number(card.dataset.id), q = bank[id], bag = ctxObj();
  if (isDone(id)) {
    if (!b.hasAttribute('data-mark')) return;
    (bag.manual ??= {})[id] = b.dataset.mark === 'true';
    record([id]);
    save();
    card.querySelector('.meta strong').textContent = verdict(id);
    card.querySelector('.meta strong').className = mark(id) ? 'good' : 'bad';
    $('assess' + id).outerHTML = assessment(id);
    navigation();
    progress();
  } else if (b.hasAttribute('data-peek')) {
    preview(id);
  } else if (b.hasAttribute('data-skip')) {
    const skip = !unknown(q, bag.answers[id]), field = card.querySelector('input,textarea');
    if (skip) {
      (bag.drafts ??= {})[id] = field.value;
      bag.answers[id] = null;
      field.value = '';
    } else {
      bag.answers[id] = field.value = bag.drafts?.[id] ?? '';
      field.focus();
    }
    b.setAttribute('aria-pressed', String(skip));
    save();
    progress();
  }
};

$('action').onclick = () => {
  const ids = currentIds();
  if (!ids.length) return;
  const allDone = ids.every(id => isDone(id));
  if (!allDone) {
    if (ids.some(id => !isDone(id) && !answered(bank[id], ansOf(id)))) return;
    if (state.retrying) {
      state.review.done = true;
    } else {
      for (const id of ids) state.done[id] = true;
    }
    record(ids);
    update();
    return;
  }
  const pend = ids.find(id => mark(id) === null);
  if (pend != null) {
    $('assess' + pend)?.scrollIntoView({ block: 'center' });
    return;
  }
  if (state.retrying) {
    if (state.missed.length) return startReview();
    state.retrying = false;
    update();
    return;
  }
  const rs = visibleRounds();
  const next = nextUnfinishedRound(rs);
  if (next == null && state.missed.length) return startReview();
  state.round = next ?? 0;
  update();
};

async function copyResult() {
  const ids = currentIds();
  const lines = ids.map(id => {
    const q = bank[id], mine = display(q, ansOf(id));
    return `${id + 1}. ${q.topic} · ${q.kind}：${mine}（${verdict(id)}）${mark(id) === true ? '' : '\n参考：' + display(q, q.answer, true)}`;
  });
  const text = ['物理实验（下） · ' + mode.title + ' · ' + $('topic').textContent + ' · ' + $('round').textContent, $('status').textContent, ...lines].join('\n');
  const button = $('copy');
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
  } catch {
    $('summary').value = text;
    $('result').showModal();
    $('summary').select();
  }
}
$('closeResult').onclick = () => $('result').close();

let zoom = 1;
function scale(value) {
  const box = $('viewport'), img = $('large');
  const x = (box.scrollLeft + box.clientWidth / 2) / Math.max(box.clientWidth, img.width || 1);
  const y = (box.scrollTop + box.clientHeight / 2) / Math.max(box.clientHeight, img.height || 1);
  zoom = Math.min(5, Math.max(1, value));
  img.style.width = zoom * 100 + '%';
  box.scrollLeft = img.width * x - box.clientWidth / 2;
  box.scrollTop = img.height * y - box.clientHeight / 2;
  $('smaller').disabled = zoom === 1;
  $('bigger').disabled = zoom === 5;
}

function showImage(button) {
  const img = $('large'), source = button.firstElementChild;
  img.alt = source.alt;
  img.src = source.src;
  $('viewer').showModal();
  scale(window.innerWidth < 620 ? 2 : 1);
  $('viewport').scrollTo(0, 0);
}

$('questions').oncontextmenu = e => {
  const b = e.target.closest('[data-image]');
  if (b) { e.preventDefault(); showImage(b); }
};
$('bigger').onclick = () => scale(zoom + 0.5);
$('smaller').onclick = () => scale(zoom - 0.5);
$('fit').onclick = () => scale(1);
$('closeImage').onclick = () => $('viewer').close();
$('viewer').onclick = e => { if (e.target === $('viewer')) $('viewer').close(); };
$('viewer').onclose = () => $('large').removeAttribute('src');

async function boot() {
  try {
    if (window.__INLINE__?.manifest) {
      manifest = window.__INLINE__.manifest;
    } else {
      const res = await fetch('data/manifest.json');
      if (!res.ok) throw new Error('manifest load failed');
      manifest = await res.json();
    }
    let startIdx = 0;
    try {
      const saved = Number(localStorage.getItem(MODE_KEY));
      if (manifest.modes[saved]) startIdx = saved;
    } catch { warn(); }
    await openMode(startIdx);
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  } catch (err) {
    $('saved').className = 'warn';
    $('saved').textContent = '加载失败';
    $('questions').innerHTML = `<div class="empty">题库加载失败：${esc(err.message)}。请通过 GitHub Pages 或本地 HTTP 服务访问。</div>`;
  }
}

boot();
