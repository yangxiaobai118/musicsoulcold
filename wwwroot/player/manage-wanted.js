// The Wanted view in the Library page: hearts on their way, what failed (with Retry), release
// requests ("Get it when it's out") and watched artists, for the signed-in person. Admins can
// switch to everyone's. manage.js mounts it through registerView('wanted'), in either server mode;
// the view itself never asks which mode the server runs in.
(function (root) {
  'use strict';

  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
    'September', 'October', 'November', 'December'];
  const ACTIVE_POLL_MS = 5000;
  const IDLE_POLL_MS = 60000;
  const TIMEOUT_MS = 20000;
  const SOME_HIDDEN = "此账户的某些版本是隐藏的。";
  const TRACKS_UNKNOWN = "曲目数量未知";

  // Release dates are MusicBrainz calendar text ("2026-12-08", "2026-12", "2026"), read as text and
  // never through Date, so a zone west of UTC never shows the day before.
  function formatReleaseDate(date, precision) {
    const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/.exec(String(date || '').trim());
    if (!m) return "日期未公布";
    const year = m[1];
    const month = m[2] ? Number(m[2]) : 0;
    const day = m[3] ? Number(m[3]) : 0;
    const p = precision && precision !== 'unknown' ? precision : (day ? 'day' : month ? 'month' : 'year');
    if (p === 'day' && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${MONTHS_SHORT[month - 1]} ${day}, ${year}`;
    }
    if ((p === 'day' || p === 'month') && month >= 1 && month <= 12) return `${MONTHS_LONG[month - 1]} ${year}`;
    return year;
  }

  // What a release request's state means, in the person's words: `label` on the row, `more` under it.
  function stateWords(release) {
    const r = release || {};
    const detail = String(r.detail || '').trim();
    switch (r.state) {
      case 'waiting':
        return { label: `预计 ${formatReleaseDate(r.date, r.precision)} 发行`, more: "发行后 Soulcold 会自动获取。", tone: 'wait' };
      case 'not-on-provider-yet':
        return { label: "现已发行", more: "尚未上架，Soulcold 每天会再检查。", tone: 'wait' };
      case 'waiting-approval':
        return { label: "等待批准", more: "家庭管理员会决定这个请求。", tone: 'wait' };
      case 'over-limit':
        return { label: "本周请求次数已用完", more: "下一周开始后 Soulcold 会再次请求。", tone: 'wait' };
      case 'getting':
        return { label: "正在获取", more: "下载期间会显示在你的喜欢列表中。", tone: 'busy' };
      case 'retrying':
        return { label: "暂时无法获取", more: detail ? `${detail} Soulcold 每天都会重试。` : "Soulcold 每天都会重试。", tone: 'warn' };
      case 'not-found-yet':
        return { label: "尚未找到", more: detail || "Soulcold 已停止查找。重试可再次查找。", tone: 'bad', retry: true };
      case 'declined':
        return { label: "已拒绝", more: detail || "家庭管理员拒绝了这个请求。", tone: 'bad' };
      case 'refused':
        return { label: "无法获取", more: detail || "此账户无法获取新音乐。", tone: 'bad' };
      case 'here':
        return { label: "已在你的曲库中", more: '', tone: 'good' };
      case 'dropped':
        return { label: "已从 MusicBrainz 移除", more: "MusicBrainz 不再列出这个发行版本。", tone: 'bad' };
      default:
        return { label: "检查中", more: '', tone: 'wait' };
    }
  }

  // A heart on its way, in the person's words.
  function heartWords(state, progress) {
    switch (state) {
      case 'queued': return "等待开始";
      case 'searching': return "正在寻找副本";
      case 'downloading': {
        const pct = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress * 100))) : null;
        return pct === null ? "正在下载" : `正在下载，${pct}%`;
      }
      case 'verifying': return "正在检查文件";
      case 'importing': return "正在添加到曲库";
      default: return "正在获取";
    }
  }

  // "Album", "EP", "Album, Live".
  function kindLine(primaryType, secondaryTypes) {
    const parts = [primaryType || 'Album'].concat(Array.isArray(secondaryTypes) ? secondaryTypes : []);
    return parts.filter(Boolean).join(', ');
  }

  function asArray(v) { return Array.isArray(v) ? v : []; }

  function render(ctx) {
    const { el, client, core, esc, toast, announce, confirmAsk, signal } = ctx;
    let disposed = false;
    let doc = null;
    let loadError = '';
    let everyone = false;
    let admin = false;
    // Each load and change takes a number; an answer overtaken by a newer one is dropped.
    let seq = 0;
    // Each picker search takes a number too; closing or reopening the picker moves it on.
    let searchSeq = 0;
    let pollTimer = null;
    // Rows with a change in flight, keyed by busyKey(user, key).
    const busy = new Set();
    // The watch picker: closed (null) or { query, state: idle|searching|error, results, error, chosen, autoGet }.
    let picker = null;
    // "Give to..." for one former name: closed (null) or { from, to } ('' until an account is chosen).
    let giving = null;
    const page = el.ownerDocument || root.document || null;

    const alive = () => !disposed && !(signal && signal.aborted);
    const opts = () => ({ signal, timeoutMs: TIMEOUT_MS });
    const scoped = params => (everyone ? { ...params, everyone: 'true' } : params);
    // The person's own rows have an empty user, so two people's rows of one item stay apart.
    const busyKey = (user, key) => `${user || ''}:${key}`;

    function closePicker() {
      picker = null;
      searchSeq += 1;
    }

    function schedulePoll() {
      if (pollTimer !== null) clearTimeout(pollTimer);
      pollTimer = null;
      if (!alive()) return;
      const active = asArray(doc?.hearts).length > 0
        || asArray(doc?.releases).some(r => r.state === 'getting');
      // A change in flight answers with the fresh list itself, and a repaint under the open picker
      // or an open "Give to..." would take the person's place in it: the poll waits for all three.
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (busy.size || picker || giving) schedulePoll();
        else load();
      }, active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
    }

    function take(env) {
      doc = env?.wanted || doc || {};
      admin = Boolean(doc.isAdmin);
    }

    async function load() {
      const mine = ++seq;
      try {
        const env = await client.call('getWanted', scoped({}), null, opts());
        if (!alive() || mine !== seq) return;
        take(env);
        loadError = '';
      } catch (err) {
        if (!alive() || err?.aborted || mine !== seq) return;
        loadError = core.errorWords(err);
      }
      paint();
      schedulePoll();
    }

    // One change: the answer is the fresh Wanted, so the page repaints from it. A refused change
    // shows the server's words and reads the list again, since what the person saw may be old.
    // Answers whether the change was made.
    async function act(endpoint, params, rowKey, doneWords) {
      if (busy.has(rowKey)) return false;
      busy.add(rowKey);
      paint();
      const mine = ++seq;
      let made = false;
      try {
        const env = await client.post(endpoint, scoped(params), opts());
        if (!alive()) return false;
        if (mine === seq) take(env);
        if (doneWords) announce(doneWords);
        made = true;
        return true;
      } catch (err) {
        if (alive() && !err?.aborted) toast(core.errorWords(err), 'error');
        return false;
      } finally {
        busy.delete(rowKey);
        if (alive()) {
          paint();
          if (made) schedulePoll();
          else load();
        }
      }
    }

    async function search() {
      if (!picker) return;
      const query = picker.query.trim();
      if (!query) return;
      const mine = ++searchSeq;
      picker = { ...picker, state: 'searching', error: '', results: [], chosen: null, autoGet: false };
      paint();
      try {
        const env = await client.post('findArtistForWatch', { query }, opts());
        if (!alive() || !picker || mine !== searchSeq) return;
        picker = { ...picker, state: 'idle', results: asArray(env?.wantedArtists?.artist) };
      } catch (err) {
        if (!alive() || err?.aborted || !picker || mine !== searchSeq) return;
        picker = { ...picker, state: 'error', error: core.errorWords(err) };
      }
      const active = page ? page.activeElement : null;
      const inPicker = !active || active === page?.body || Boolean(el.querySelector?.('.w-picker')?.contains?.(active));
      paint();
      if (inPicker) {
        if (picker.results.length) {
          el.querySelector?.('[data-w="pick"]')?.focus?.();
        } else {
          const target = el.querySelector?.('[data-w-empty], .w-picker .w-error')
            || el.querySelector?.('[data-w-search]')
            || el.querySelector?.('[data-w-query]');
          target?.focus?.();
        }
      }
    }

    async function watchChosen() {
      const chosen = picker?.chosen;
      if (!chosen) return;
      const autoGet = Boolean(picker.autoGet);
      const made = await act('watchArtist', { mbid: chosen.mbid, name: chosen.name, autoGet: autoGet ? 'true' : 'false' },
        `watch:${chosen.mbid}`, `正在关注 ${chosen.name}`);
      // A refusal (MusicBrainz busy, Get it automatically not allowed) keeps the picker and its choice.
      if (alive() && made) {
        closePicker();
        paint();
      }
    }

    async function unwatch(mbid, name) {
      const choice = await confirmAsk(
        `停止关注${name}？`,
        "未开始自行发出的请求 Soulcold 将消失。你提出的留下来的请求。",
        [{ id: 'go', label: "停止关注", danger: true }, { id: 'cancel', label: '取消' }],
        'cancel',
      );
      if (!alive() || choice !== 'go') return;
      await act('unwatchArtist', { mbid }, `artist:${mbid}`, `停止关注 ${name}`);
    }

    async function cancel(release) {
      if (release.state === 'getting' || release.state === 'waiting-approval') {
        const choice = await confirmAsk(
          `删除${release.title}？`,
          release.state === 'getting'
            ? "Soulcold 不再为你提供信息。其他提出要求的人仍然会得到它。"
            : "你家人的请求已被撤回。",
          [{ id: 'go', label: '移除', danger: true }, { id: 'cancel', label: "保留它" }],
          'cancel',
        );
        if (!alive() || choice !== 'go') return;
      }
      await act('cancelRequest', { rgMbid: release.rgMbid }, busyKey('', `rel:${release.rgMbid}`), `已删除 ${release.title}`);
    }

    // Gives a former name's rows to the chosen account, after the admin says yes: it can't be
    // taken back from a current account.
    async function giveChosen() {
      const from = giving?.from;
      const to = giving?.to;
      if (!from || !to) return;
      const choice = await confirmAsk(
        `将${from}的物品交给${to}？`,
        `他们关注的艺人、发行请求和失败的下载均移至 ${to}。这无法撤消。`,
        [{ id: 'go', label: '提供', danger: true }, { id: 'cancel', label: '取消' }],
        'cancel',
      );
      if (!alive() || choice !== 'go') return;
      const made = await act('moveWanted', { from, to }, busyKey('', `move:${from}`), `将 ${from} 的物品交给 ${to}`);
      if (alive() && made) {
        giving = null;
        paint();
      }
    }

    // A row of a name that is no longer an account, shown only in an admin's Everyone list under
    // "Not a current account". Hearts and import songs are not Wanted's rows and stay where they are.
    function isFormer(item) {
      if (!everyone || !item || !item.user) return false;
      const name = String(item.user).toLowerCase();
      return asArray(doc?.formerUsers).some(n => String(n).toLowerCase() === name);
    }

    function findRelease(rg) {
      return asArray(doc?.releases).find(r => r.rgMbid === rg && !r.user) || null;
    }

    function findArtist(mbid) {
      return asArray(doc?.artists).find(a => a.mbid === mbid && !a.user) || null;
    }

    function onClick(ev) {
      const target = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('[data-w]') : null;
      if (!target || !alive()) return;
      const w = target.getAttribute('data-w');
      const data = name => target.getAttribute(name) || '';
      if (w === 'scope') {
        const next = data('data-v') === 'everyone';
        if (next === everyone) return;
        everyone = next;
        doc = null;
        // The picker watches for the person themselves, so it closes when the list changes hands.
        closePicker();
        giving = null;
        paint();
        load();
      } else if (w === 'retry') {
        const user = data('data-user');
        const key = data('data-key');
        act('retryWanted', user ? { key, user } : { key }, busyKey(user, key), "再试一次");
      } else if (w === 'request') {
        act('requestRelease', { rgMbid: data('data-rg') }, busyKey('', `rel:${data('data-rg')}`), "Soulcold 出来时得到它");
      } else if (w === 'cancel') {
        const release = findRelease(data('data-rg'));
        if (release) cancel(release);
      } else if (w === 'unwatch') {
        const artist = findArtist(data('data-mbid'));
        if (artist) unwatch(artist.mbid, artist.name);
      } else if (w === 'auto') {
        const artist = findArtist(data('data-mbid'));
        if (artist) {
          act('watchArtist', { mbid: artist.mbid, name: artist.name, autoGet: artist.autoGet ? 'false' : 'true' },
            `artist:${artist.mbid}`, artist.autoGet ? "自动获取已关闭" : "自动获取已开启");
        }
      } else if (w === 'watch-open') {
        searchSeq += 1;
        picker = { query: '', state: 'idle', results: [], error: '', chosen: null, autoGet: false };
        paint();
        const input = el.querySelector('[data-w-query]');
        if (input && typeof input.focus === 'function') input.focus();
      } else if (w === 'watch-close') {
        closePicker();
        paint();
      } else if (w === 'pick' && picker) {
        const chosen = picker.results.find(a => a.mbid === data('data-mbid')) || null;
        picker = { ...picker, chosen };
        paint();
      } else if (w === 'pick-auto' && picker?.chosen) {
        picker = { ...picker, autoGet: !picker.autoGet };
        paint();
      } else if (w === 'watch-go') {
        watchChosen();
      } else if (w === 'give-open') {
        giving = { from: data('data-from'), to: '' };
        paint();
      } else if (w === 'give-close') {
        giving = null;
        paint();
      } else if (w === 'give-go') {
        giveChosen();
      }
    }

    function onSubmit(ev) {
      const form = ev.target;
      if (!form || form.getAttribute('data-w-form') !== 'find') return;
      ev.preventDefault();
      const input = el.querySelector('[data-w-query]');
      if (picker && input) picker = { ...picker, query: String(input.value || '') };
      search();
    }

    // What the person types is kept as they type, so any repaint puts it back. Choosing an account
    // for "Give to..." repaints, so Give turns on.
    function onInput(ev) {
      const input = ev.target;
      if (!input || typeof input.hasAttribute !== 'function') return;
      if (giving && input.hasAttribute('data-w-give-to')) {
        const next = String(input.value || '');
        if (next === giving.to) return;
        giving = { ...giving, to: next };
        paint();
        return;
      }
      if (!picker || !input.hasAttribute('data-w-query')) return;
      picker = { ...picker, query: String(input.value || '') };
    }

    function attrEscape(value) {
      return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\a ')
        .replace(/\r/g, '\\d ')
        .replace(/\f/g, '\\c ');
    }

    function onKeydown(ev) {
      if (!alive()) return;
      if (ev.key === 'Escape') {
        if (page?.querySelector?.("#account-menu:not([hidden])、#modal-backdrop:not([hidden])、#immersive-view:not([hidden])、#queue-drawer-backdrop:not([hidden])")) return;
        if (picker) {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          closePicker();
          paint();
          el.querySelector?.('[data-w="watch-open"]')?.focus?.();
          return;
        }
        if (giving) {
          const from = giving.from;
          ev.preventDefault?.();
          ev.stopPropagation?.();
          giving = null;
          paint();
          el.querySelector?.(`[data-w="give-open"][data-from="${attrEscape(from)}"]`)?.focus?.();
          return;
        }
        return;
      }
      if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && picker && picker.results.length) {
        const target = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('[data-w="pick"]') : null;
        if (!target) return;
        const mbid = target.getAttribute('data-mbid') || '';
        const idx = picker.results.findIndex(a => a.mbid === mbid);
        if (idx < 0) return;
        ev.preventDefault?.();
        const delta = ev.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = (idx + delta + picker.results.length) % picker.results.length;
        const chosen = picker.results[nextIdx];
        picker = { ...picker, chosen };
        paint();
        el.querySelector?.(`[data-w="pick"][data-mbid="${attrEscape(chosen.mbid)}"]`)?.focus?.();
      }
    }

    function captureFocus() {
      const active = page ? page.activeElement : null;
      if (!active || (typeof el.contains === 'function' && !el.contains(active))) return null;
      if (typeof active.hasAttribute !== 'function') return null;
      if (active.hasAttribute('data-w-query')) {
        return {
          kind: 'query',
          start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
          end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
        };
      }
      if (active.hasAttribute('data-w-give-to')) return { kind: 'give-to' };
      if (active.hasAttribute('data-w-search')) return { kind: 'search' };
      const w = active.getAttribute('data-w');
      if (!w) return null;
      const attrs = { 'data-w': w };
      for (const name of ['data-key', 'data-user', 'data-rg', 'data-mbid', 'data-v', 'data-from']) {
        const val = active.getAttribute(name);
        if (val !== null && val !== '') attrs[name] = val;
      }
      return { kind: 'control', attrs };
    }

    function restoreFocus(saved) {
      if (!saved || typeof el.querySelector !== 'function') return;
      if (saved.kind === 'query') {
        const input = el.querySelector('[data-w-query]');
        if (!input || typeof input.focus !== 'function') return;
        input.focus();
        const len = String(input.value || '').length;
        const start = saved.start === null ? len : Math.min(saved.start, len);
        const end = saved.end === null ? start : Math.min(saved.end, len);
        if (typeof input.setSelectionRange === 'function') {
          try { input.setSelectionRange(start, end); } catch { }
        }
        return;
      }
      if (saved.kind === 'give-to') {
        el.querySelector('[data-w-give-to]')?.focus?.();
        return;
      }
      if (saved.kind === 'search') {
        el.querySelector('[data-w-search]')?.focus?.();
        return;
      }
      if (saved.kind === 'control') {
        const sel = Object.entries(saved.attrs).map(([k, v]) => `[${k}="${attrEscape(v)}"]`).join('');
        const next = el.querySelector(sel);
        if (next && !next.disabled && typeof next.focus === 'function') next.focus();
      }
    }

    function forLine(item) {
      return item.user ? `<span class="w-for">对于${esc(item.user)}</span>` : '';
    }

    function heartsHtml() {
      const hearts = asArray(doc?.hearts);
      if (!hearts.length) return '';
      const rows = hearts.map(h => `
<li class="w-row">
<div class="w-main">
<div class="w-title">${esc(h.title || h.album || 'Untitled')}</div>
<div class="w-sub">${esc([h.artist, h.album].filter(Boolean).join(', '))} ${forLine(h)}</div>
</div>
<div class="w-state is-busy">${esc(heartWords(h.state, h.progress))}</div>
</li>`).join('');
      return `<section class="w-section glaze"><h3 class="w-h">正在路上</h3><ul class="w-list">${rows}</ul></section>`;
    }

    function failedHtml() {
      const failed = asArray(doc?.failed).filter(f => !(isFormer(f) && String(f.key || '').startsWith('acq:')));
      if (!failed.length) return '';
      const rows = failed.map(f => {
        const key = String(f.key || '');
        const going = busy.has(busyKey(f.user, key));
        return `
        <li class="w-row">
          <div class="w-main">
            <div class="w-title">${esc(f.title || 'Untitled')}</div>
            <div class="w-sub">${esc([f.artist, f.album].filter(Boolean).join(', '))} ${forLine(f)}</div>
            <div class="w-why">${esc(f.kind === 'import' ? `导入：${f.why || "没有来源有这首歌。"}` : (f.why || "下载未完成。"))}</div>
          </div>
          <button class="btn btn-sm" data-w="retry" data-key="${esc(key)}"${f.user ? ` data-user="${esc(f.user)}"` : ''}${going ? ' disabled aria-busy="true"' : ''}>${going ? '正在重试' : '重试'}</button>
        </li>`;
      }).join('');
      return `<section class="w-section glaze"><h3 class="w-h">无法获取这些</h3><ul class="w-list">${rows}</ul></section>`;
    }

    function releaseActions(r, words) {
      if (r.user) {
        const theirs = busy.has(busyKey(r.user, `rel:${r.rgMbid}`));
        return words.retry
          ? `<button class="btn btn-sm" data-w="retry" data-key="rel:${esc(r.rgMbid)}" data-user="${esc(r.user)}"${theirs ? ' disabled aria-busy="true"' : ''}>${theirs ? '正在重试' : '重试'}</button>`
          : '';
      }
      const going = busy.has(busyKey('', `rel:${r.rgMbid}`));
      const retry = words.retry
        ? `<button class="btn btn-sm" data-w="retry" data-key="rel:${esc(r.rgMbid)}"${going ? ' disabled aria-busy="true"' : ''}>${going ? '正在重试' : '重试'}</button>`
        : '';
      const remove = r.state === 'here' || r.state === 'dropped' ? '清除' : '移除';
      return `${retry}<button class="btn btn-sm btn-ghost" data-w="cancel" data-rg="${esc(r.rgMbid)}"${going ? ' disabled aria-busy="true"' : ''}>${remove}</button>`;
    }

    function releasesHtml() {
      const releases = asArray(doc?.releases).filter(r => !isFormer(r));
      if (!releases.length) return '';
      const rows = releases.map(r => {
        const words = stateWords(r);
        return `
        <li class="w-row">
          <div class="w-main">
            <div class="w-title">${esc(r.title || 'Untitled')}</div>
            <div class="w-sub">${esc(r.artist || '')}, ${esc(kindLine(r.primaryType, r.secondaryTypes))}, ${esc(formatReleaseDate(r.date, r.precision))} ${forLine(r)}</div>
            ${words.more ? `<div class="w-why">${esc(words.more)}</div>` : ''}
            ${r.tracksKnown === false ? `<div class="w-note">${esc(TRACKS_UNKNOWN)}</div>` : ''}
          </div>
          <div class="w-state is-${words.tone}">${esc(words.label)}</div>
          <div class="w-acts">${releaseActions(r, words)}</div>
        </li>`;
      }).join('');
      return `<section class="w-section glaze"><h3 class="w-h">发布</h3><ul class="w-list">${rows}</ul></section>`;
    }

    function groupRow(artist, g, upcoming) {
      const mine = !artist.user;
      const asked = Boolean(g.state);
      const going = busy.has(busyKey('', `rel:${g.rgMbid}`));
      let right = '';
      if (asked) {
        right = `<div class="w-state is-${stateWords(g).tone}">${esc(stateWords(g).label)}</div>`;
      } else if (mine) {
        right = `<button class="btn btn-sm${upcoming ? ' btn-primary' : ''}" data-w="request" data-rg="${esc(g.rgMbid)}"${going ? ' disabled aria-busy="true"' : ''}>${upcoming ? "出来后获取" : "得到它"}</button>`;
      }
      return `
        <li class="w-row is-sub">
          <div class="w-main">
            <div class="w-title">${esc(g.title || 'Untitled')}</div>
            <div class="w-sub">${esc(kindLine(g.primaryType, g.secondaryTypes))}, ${esc(formatReleaseDate(g.date, g.precision))}</div>
          </div>
          ${right}
        </li>`;
    }

    // An admin's Everyone list: each name that is no longer an account, its rows by their titles,
    // and one "Give to..." that moves them all to a current account.
    function formerHtml() {
      const names = everyone ? asArray(doc?.formerUsers) : [];
      if (!names.length) return '';
      const accounts = asArray(doc?.accounts);
      const lower = n => String(n || '').toLowerCase();
      const line = (title, what) => `
<li class="w-row is-sub">
<div class="w-main">
<div class="w-title">${esc(title || 'Untitled')}</div>
 <div class="w-sub">${esc(what)}</div>
</div>
</li>`;
      const cards = names.map(name => {
        const theirs = item => lower(item.user) === lower(name);
        const rows = asArray(doc.releases).filter(theirs).map(r => line(r.title, `释放，${stateWords(r).label}`))
          .concat(asArray(doc.artists).filter(theirs).map(a => line(a.name, 'Watching')))
          .concat(asArray(doc.failed).filter(f => theirs(f) && String(f.key || '').startsWith('acq:'))
            .map(f => line(f.title, "无法获取")));
        const going = busy.has(busyKey('', `move:${name}`));
        const open = giving && lower(giving.from) === lower(name);
        const control = open
          ? `<div class="w-give" role="group" aria-label="给予 ${esc(name)}的项目到账户">
 <select class="w-input w-give-to" data-w-give-to aria-label="账户">
 <option value=""${giving.to ? '' : ' selected'}>选择账户</option>
${accounts.map(a => `<option value="${esc(a)}"${a === giving.to ? ' selected' : ''}>${esc(a)}</option>`).join('')}
 </select>
<button class="btn btn-sm btn-ghost" data-w="give-close">取消</button>
<button class="btn btn-sm btn-primary" data-w="give-go"${going || !giving.to ? ' disabled' : ''}${going ? ' aria-busy="true"' : ''}>给予</button>
</div>`
          : `<button class="btn btn-sm" data-w="give-open" data-from="${esc(name)}"${going || !accounts.length ? ' disabled' : ''}>给予...</button>`;
        return `
<article class="w-artist glaze">
<div class="w-artist-head">
<div class="w-main"><div class="w-name">${esc(name)}</div></div>
 <div class="w-acts">${control}</div>
</div>
${rows.length ? `<ul class="w-list">${rows.join('')}</ul>` : ''}
</article>`;
      }).join('');
      return `<section class="w-section"><h3 class="w-h">不是当前账户</h3>${cards}</section>`;
    }

    function artistsHtml() {
      const artists = asArray(doc?.artists).filter(a => !isFormer(a));
      const head = `<div class="w-head-row"><h3 class="w-h">关注的艺人</h3>${everyone ? '' : `<button class="btn btn-sm" data-w="watch-open"><svg class="ic" aria-hidden="true"><use href="#pi-bell"/></svg>关注艺人</button>`}</div>`;
      const cards = artists.map(a => {
        const mine = !a.user;
        const going = busy.has(`artist:${a.mbid}`);
        const upcoming = asArray(a.upcoming);
        const recent = asArray(a.recent);
        const groups = upcoming.map(g => groupRow(a, g, true)).join('') + recent.map(g => groupRow(a, g, false)).join('');
        const controls = mine ? `
 <div class="w-acts">
 <button class="m-switch-opt w-auto${a.autoGet ? ' is-on' : ''}" data-w="auto" data-mbid="${esc(a.mbid)}" role="switch" aria-checked="${a.autoGet ? 'true' : 'false'}"${going ? ' disabled' : ''}><svg class="ic m-switch-check" aria-hidden="true"><use href="#pi-check"/></svg>自动获取</button>
<button class="btn btn-sm btn-ghost" data-w="unwatch" data-mbid="${esc(a.mbid)}"${going ? ' disabled' : ''}>停止关注</button>
</div>` : '';
        return `
<article class="w-artist glaze">
<div class="w-artist-head">
 <div class="w-main"><div class="w-name">${esc(a.name || "未知艺人")}</div>${a.user ? `<div class="w-sub">${forLine(a)}</div>` : ''}</div>
${controls}
</div>
 ${groups ? `<ul class="w-list">${groups}</ul>` : "<p class=\"m-quiet w-none\">目前没有新的或即将推出的专辑或 EP。</p>"}
</article>`;
      }).join('');
      return `<section class="w-section">${head}${pickerHtml()}${cards}</section>`;
    }

    function pickerHtml() {
      if (!picker) return '';
      const results = picker.state === 'searching'
        ? "<p class=\"m-quiet\">搜索MusicBrainz</p>"
        : picker.state === 'error'
          ? `<p class="w-error" role="alert" tabindex="-1">${esc(picker.error)}</p>`
          : picker.results.length
            ? `<ul class="w-picks" role="radiogroup" aria-label="艺人">${picker.results.map(a => `
                <li><button class="w-pick${picker.chosen?.mbid === a.mbid ? ' is-on' : ''}" role="radio" aria-checked="${picker.chosen?.mbid === a.mbid ? 'true' : 'false'}" data-w="pick" data-mbid="${esc(a.mbid)}">
                  <span class="w-name">${esc(a.name)}</span>
                  <span class="w-sub">${esc([a.disambiguation, a.kind, a.country].filter(Boolean).join(', '))}</span>
                </button></li>`).join('')}</ul>`
            : picker.query ? "<p class=\"m-quiet\" data-w-empty tabindex=\"-1\">MusicBrainz 上没有该名字的艺人。</p>" : '';
      const chosen = Boolean(picker.chosen);
      return `
<div class="w-picker glaze">
<form class="w-find" data-w-form="find">
<input class="w-input" data-w-query type="search" value="${esc(picker.query)}" placeholder="艺人名称" aria-label="艺人名称" autocomplete="off" />
 <button class="btn btn-sm" type="submit" data-w-search>搜索</button>
</form>
${results}
<div class="w-picker-foot">
 <button class="m-switch-opt w-auto${picker.autoGet ? ' is-on' : ''}" data-w="pick-auto" role="switch" aria-checked="${picker.autoGet ? 'true' : 'false'}"${chosen ? '' : ' disabled'}><svg class="ic m-switch-check" aria-hidden="true"><use href="#pi-check"/></svg>自动获取</button>
<span class="m-quiet">Soulcold获取每张新专辑和EP。</span>
 <span class="w-grow"></span>
<button class="btn btn-sm btn-ghost" data-w="watch-close">取消</button>
<button class="btn btn-sm btn-primary" data-w="watch-go"${chosen ? '' : ' disabled'}>关注</button>
 </div>
</div>`;
    }

    function scopeHtml() {
      if (!admin) return '';
      const opt = (v, label) => `<button class="m-switch-opt${(v === 'everyone') === everyone ? ' is-on' : ''}" data-w="scope" data-v="${v}" aria-pressed="${(v === 'everyone') === everyone ? 'true' : 'false'}"><svg class="ic m-switch-check" aria-hidden="true"><use href="#pi-check"/></svg>${label}</button>`;
      return `<div class="w-scope m-switch" role="group" aria-label="谁的项目">${opt('mine', 'Mine')}${opt('everyone', 'Everyone')}</div>`;
    }

    function paint() {
      if (!alive()) return;
      const savedFocus = captureFocus();
      if (!doc) {
        el.innerHTML = `<div class="w-view">${scopeHtml()}${loadError
          ? `<div class="state-card is-error"><h3>无法打开想听</h3><p>${esc(loadError)}</p></div>`
          : "<div class=\"state-card is-loading w-loading\" role=\"status\" aria-busy=\"true\"><div class=\"state-mark\" aria-hidden=\"true\"></div><p>正在加载中</p></div>"}</div>`;
        restoreFocus(savedFocus);
        return;
      }
      const sections = heartsHtml() + failedHtml() + releasesHtml() + formerHtml();
      const empty = !sections && !asArray(doc.artists).length && !picker && !doc.someHidden;
      el.innerHTML = `
        <div class="w-view">
          ${scopeHtml()}
          ${loadError ? `<p class="w-error" role="alert">${esc(loadError)}</p>` : ''}
          ${empty ? `<div class="state-card"><h3>还没有想听内容</h3><p>关注艺人后，Soulcold 会在这里列出他们的新专辑和即将发行的专辑。正在下载的喜欢的歌曲，以及找不到的歌曲，也会显示在这里。</p></div>` : ''}
          ${sections}
          ${doc.someHidden ? `<p class="w-hidden">${esc(SOME_HIDDEN)}</p>` : ''}
          ${artistsHtml()}
        </div>`;
      restoreFocus(savedFocus);
    }

    function cleanup() {
      if (disposed) return;
      disposed = true;
      if (pollTimer !== null) clearTimeout(pollTimer);
      pollTimer = null;
      closePicker();
      giving = null;
      busy.clear();
      el.removeEventListener('click', onClick);
      el.removeEventListener('submit', onSubmit);
      el.removeEventListener('input', onInput);
      el.removeEventListener('change', onInput);
      el.removeEventListener('keydown', onKeydown);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', cleanup);
    }

    el.addEventListener('click', onClick);
    el.addEventListener('submit', onSubmit);
    el.addEventListener('input', onInput);
    el.addEventListener('change', onInput);
    el.addEventListener('keydown', onKeydown);
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', cleanup, { once: true });
    if (signal && signal.aborted) {
      cleanup();
      return cleanup;
    }
    paint();
    load();

    return cleanup;
  }

  root.OctoWanted = { formatReleaseDate, stateWords, heartWords, kindLine, render, SOME_HIDDEN, TRACKS_UNKNOWN };
  if (root.OctoManage && typeof root.OctoManage.registerView === 'function') {
    root.OctoManage.registerView('wanted', { render });
  }
})(typeof window !== 'undefined' ? window : globalThis);
