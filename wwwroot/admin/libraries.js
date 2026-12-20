// Libraries on the Library folder page, in Octo mode: every folder Octo serves as a library with
// its counts, state and who can play it, and adding, renaming, checking and removing one.
// Talks to /api/admin/libraries; who has which library is set per person on the Users page.
(function (root) {
  'use strict';

  const API = '/api/admin/libraries';
  const NO_ANSWER = "Soulcold没有回答。稍后再试一次。";
  const PEOPLE_SHOWN = 3;
  const BUSY_MS = 2000;
  // After a check is asked for, the server may still say "Up to date" for a moment.
  const ASKS_AFTER_A_CHECK = 3;
  const BUSY_STATES = ['scanning', 'waiting'];
  const STATES = {
    ready: { words: "最新", tone: 'ok' },
    scanning: { words: "立即检查", tone: 'busy' },
    notMounted: { words: "文件夹未安装", tone: 'warn' },
    waiting: { words: 'Starting', tone: 'busy' },
    notFound: { words: "找不到文件夹", tone: 'bad' },
  };

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const fmtNum = value => Number(value || 0).toLocaleString('en-US');
  const plural = (count, one, many) => `${fmtNum(count)} ${Number(count) === 1 ? one : many}`;

  function stateOf(lib) {
    return STATES[lib?.state] || STATES.waiting;
  }

  function kindWords(lib) {
    if (lib?.kind === 'main') return "音乐文件夹";
    if (lib?.kind === 'member') return lib.owner ? `家庭：${lib.owner}` : 'Family';
    return '';
  }

  function peopleWords(lib) {
    const people = Array.isArray(lib?.people) ? lib.people : [];
    if (!people.length) return "仅限管理员";
    const shown = people.slice(0, PEOPLE_SHOWN).join(', ');
    const more = people.length - PEOPLE_SHOWN;
    const words = more > 0 ? `管理员，${shown} 和 ${plural(more, 'other', 'others')}` : `管理员，${shown}`;
    return lib.adminsOnly ? `${words}。新账号看不懂。` : words;
  }

  function factsWords(lib) {
    return [plural(lib?.songs, 'song', 'songs'), plural(lib?.albums, 'album', 'albums')].join(' · ');
  }

  // What removing a library means, one thought a paragraph: who loses it first.
  function removeWords(lib) {
    const people = Array.isArray(lib?.people) ? lib.people : [];
    const songs = Number(lib?.songs || 0);
    const parts = [];
    if (people.length) {
      parts.push(`${people.length === 1 ? "这个人就输了" : "这些人输了"} it: ${people.join(', ')}.`);
    }
    if (songs > 0) {
      parts.push(`${songs === 1 ? "它的 1 首歌离开" : `它的${fmtNum(songs)}歌曲离开了`} Soulcold 以及每个带有 ${songs === 1 ? 'its' : 'their'} 星和播放次数的应用。播放列表保留其他歌曲。`);
    }
    parts.push(`文件保留在原来的位置，在 ${lib?.path || "他们的文件夹"} 中。`);
    return parts.join('\n\n');
  }

  function infoHtml(lib) {
    const state = stateOf(lib);
    const kind = kindWords(lib);
    return "<div class=\"libs-name-line\">"
      + `<span class="set-info-t libs-name">${esc(lib.name)}</span>`
      + (kind ? `<span class="libs-kind">${esc(kind)}</span>` : '')
      + `<span class="libs-state is-${esc(state.tone)}">${esc(state.words)}</span>`
      + '</div>'
      + `<div class="set-info-d libs-path">${esc(lib.path)}</div>`
      + `<div class="set-info-d libs-facts">${esc(factsWords(lib))}</div>`
      + `<div class="set-info-d libs-people"><span class="libs-people-k">谁可以播放</span> ${esc(peopleWords(lib))}</div>`;
  }

  function rowHtml(lib) {
    const removable = lib.kind === 'added';
    return `<div class="set-row libs-row" data-lib-id="${esc(lib.id)}">`
      + `<div class="set-info libs-info">${infoHtml(lib)}</div>`
      + "<div class=\"libs-actions\">"
      + `<button type="button" class="btn btn-ghost btn-sm" data-libs-action="scan" data-lib-id="${esc(lib.id)}">立即查看</button>`
      + `<button type="button" class="btn btn-ghost btn-sm" data-libs-action="rename" data-lib-id="${esc(lib.id)}">重命名</button>`
      + (removable
        ? `<button type="button" class="btn btn-ghost btn-danger btn-sm" data-libs-action="remove" data-lib-id="${esc(lib.id)}">删除</button>`
        : '')
      + '</div>'
      + '</div>';
  }

  function sectionHtml(payload) {
    const head = "<div class=\"set-head\">"
      + "<h3 class=\"set-title\">库</h3>"
      + "<p class=\"set-desc\">每个库都是应用程序显示为其自己的音乐文件夹的文件夹。管理员查看每个曲库。选择其他人在“用户”页面或其成员的“家庭”页面上执行的操作。</p>"
      + '</div>';
    if (!payload) {
      return `${head}<div class="set-card libs-card"><div class="set-row"><div class="set-info-d">正在加载库...</div></div></div>`;
    }
    if (payload.octoMode === false) {
      return `${head}<div class="set-card libs-card"><div class="set-row"><div class="set-info-d">${esc(payload.words || '')}</div></div></div>`;
    }
    const libs = Array.isArray(payload.libraries) ? payload.libraries : [];
    if (!libs.length) {
      return `${head}<div class="set-card libs-card"><div class="set-row"><div class="set-info-d">${esc(payload.words || "还没有库。")}</div></div></div>`;
    }
    return `${head}<div class="set-card libs-card">${libs.map(rowHtml).join('')}`
      + "<div class=\"set-row libs-foot\">"
      + "<div class=\"set-info-d\">添加有声读物、儿童音乐的文件夹或第二张磁盘作为自己的库。</div>"
      + "<button type=\"button\" class=\"btn btn-sm\" data-libs-action=\"add\">"
      + "<svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-plus\"/></svg><span>添加库</span></button>"
      + '</div></div>';
  }

  function dialogHtml() {
    return "<form class=\"modal libs-modal\" id=\"libs-form\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"libs-title\" novalidate>"
      + "<div class=\"modal-title\" id=\"libs-title\">添加库</div>"
      + "<div class=\"modal-desc\" id=\"libs-desc\">Soulcold 读取该文件夹，持续监控，并将其作为自己的音乐文件夹显示给应用程序。</div>"
      + "<div class=\"modal-fields\">"
      + "<div class=\"libs-field\"><label class=\"libs-label\" for=\"libs-name\">姓名</label>"
      + "<input class=\"set-input\" id=\"libs-name\" type=\"text\" autocomplete=\"off\" maxlength=\"80\" placeholder=\"例如有声读物\" /></div>"
      + "<div class=\"libs-field\" id=\"libs-path-field\"><label class=\"libs-label\" for=\"libs-path\">文件夹</label>"
      + "<input class=\"set-input\" id=\"libs-path\" type=\"text\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"/audiobooks\" />"
      + "<div class=\"libs-hint\">Soulcold 看到的完整路径。在 Docker 中，这是容器内的路径。</div></div>"
      + "<fieldset class=\"libs-field libs-who\" id=\"libs-who-field\"><legend class=\"libs-label\">谁可以播放</legend>"
      + "<label class=\"libs-choice\"><input type=\"radio\" name=\"libs-who\" value=\"everyone\" checked />"
      + "<span><span class=\"libs-choice-t\">每个人</span><span class=\"libs-choice-d\">每个账户现在都会获得它，以后添加的账户也是如此。你可以在“用户”页面上将每个人拿走。</span></span></label>"
      + "<label class=\"libs-choice\"><input type=\"radio\" name=\"libs-who\" value=\"admins\" />"
      + "<span><span class=\"libs-choice-t\">目前仅限管理员</span><span class=\"libs-choice-d\">在“用户”页面上将其一一提供给其他人，或者在家庭页面上为其成员提供。</span></span></label>"
      + '</fieldset>'
      + '</div>'
      + "<div class=\"modal-error\" id=\"libs-error\" role=\"alert\"></div>"
      + "<div class=\"modal-actions\">"
      + "<button type=\"button\" class=\"btn btn-ghost\" id=\"libs-cancel\">取消</button>"
      + "<button type=\"submit\" class=\"btn btn-primary\" id=\"libs-submit\">添加库</button>"
      + '</div>'
      + '</form>';
  }

  function mount(deps) {
    const doc = deps.document;
    const byId = id => doc.getElementById(id);
    const later = deps.setTimeout || ((fn, ms) => root.setTimeout?.(fn, ms));
    const never = deps.clearTimeout || (id => root.clearTimeout?.(id));
    let payload = null;
    let renaming = null;
    let drawn = null;
    let asked = 0;
    let timer = null;
    let asksLeft = 0;
    // The dialog as it was last opened, with the button that opened it; null while it is closed.
    let opened = null;

    function slot() {
      return byId('libraries-slot');
    }

    function listed(list) {
      return (list?.libraries || []).map(lib => `${lib.id}:${lib.kind}`).join(' ');
    }

    // Puts new words in the rows that changed and leaves every button where it is, so a button
    // being pressed or holding the keyboard is never swapped out. False when rows came or went.
    function drawInPlace(holder) {
      const rows = Array.from(holder.querySelectorAll?.('.libs-row') || []);
      const libs = payload?.libraries || [];
      if (!rows.length || rows.length !== libs.length || listed(drawn) !== listed(payload)) return false;
      rows.forEach((row, at) => {
        const html = infoHtml(libs[at]);
        if (html !== infoHtml(drawn.libraries[at])) row.querySelector('.libs-info').innerHTML = html;
      });
      return true;
    }

    function buttonAt(spot) {
      return Array.from(slot()?.querySelectorAll?.('[data-libs-action]') || [])
        .find(btn => btn.dataset.libsAction === spot.action && btn.dataset.libId === spot.id) || null;
    }

    const spotOf = btn => (btn?.dataset?.libsAction ? { action: btn.dataset.libsAction, id: btn.dataset.libId } : null);

    // The keyboard stays on the button it was on, or goes to Add library when that one is gone.
    function focusSpot(spot) {
      if (spot) (buttonAt(spot) || buttonAt({ action: 'add' }))?.focus?.({ preventScroll: true });
    }

    function draw() {
      const holder = slot();
      if (!holder) return;
      if (!drawInPlace(holder)) {
        const active = doc.activeElement;
        const spot = active && holder.contains?.(active) ? spotOf(active) : null;
        holder.innerHTML = sectionHtml(payload);
        focusSpot(spot);
      }
      drawn = payload;
    }

    function findLib(id) {
      return (payload?.libraries || []).find(lib => String(lib.id) === String(id)) || null;
    }

    // Asks again while a library is being read and its page is open, so "Checking now" ends here
    // by itself.
    function watch() {
      if (timer !== null) never(timer);
      timer = null;
      const busy = (payload?.libraries || []).some(lib => BUSY_STATES.includes(lib.state));
      if (!busy && asksLeft <= 0) return;
      if (!doc.querySelector('section[data-pane="library"]')?.classList?.contains('active')) return;
      asksLeft -= 1;
      timer = later(refresh, BUSY_MS);
    }

    async function refresh() {
      const mine = asked += 1;
      try {
        const r = await deps.api(API, { cache: 'no-store' });
        const answer = r?.ok ? await r.json() : null;
        if (mine !== asked) return payload;
        if (answer) {
          payload = answer;
          draw();
        }
      } catch { /* keep what is shown */ }
      if (mine === asked) watch();
      return payload;
    }

    function dialog() {
      let backdrop = byId('libs-modal');
      if (!backdrop) {
        backdrop = doc.createElement('div');
        backdrop.className = 'modal-backdrop';
        backdrop.id = 'libs-modal';
        backdrop.hidden = true;
        backdrop.innerHTML = dialogHtml();
        doc.body.appendChild(backdrop);
        byId('libs-form')?.addEventListener('submit', submit);
        byId('libs-cancel')?.addEventListener('click', close);
      }
      return backdrop;
    }

    // Heard on the whole page: a button switched off while it sends drops the keyboard there.
    function onKey(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault?.();
      close();
    }

    function refuse(words, field) {
      const refused = byId(field === 'path' ? 'libs-path' : 'libs-name');
      byId('libs-error').textContent = words;
      refused?.setAttribute?.('aria-invalid', 'true');
      refused?.focus?.();
    }

    function clearRefusal() {
      byId('libs-error').textContent = '';
      byId('libs-name')?.removeAttribute?.('aria-invalid');
      byId('libs-path')?.removeAttribute?.('aria-invalid');
    }

    function open(lib, opener) {
      const backdrop = dialog();
      if (!opened) doc.addEventListener('keydown', onKey);
      opened = { spot: spotOf(opener) };
      renaming = lib || null;
      byId('libs-title').textContent = lib ? `重命名${lib.name}` : "添加库";
      byId('libs-desc').textContent = lib
        ? "应用程序会显示库的音乐文件夹的名称。"
        : "Soulcold 读取该文件夹，持续监控它，并将其作为自己的音乐文件夹显示给应用程序。";
      byId('libs-submit').textContent = lib ? "保存名称" : "添加库";
      byId('libs-path-field').hidden = Boolean(lib);
      byId('libs-who-field').hidden = Boolean(lib);
      byId('libs-name').value = lib ? lib.name : '';
      byId('libs-path').value = '';
      const everyone = doc.querySelector('#libs-form input[value="everyone"]');
      if (everyone) everyone.checked = true;
      clearRefusal();
      const app = doc.querySelector('.app');
      if (app) app.inert = true;
      backdrop.hidden = false;
      byId('libs-name')?.focus?.();
    }

    function close() {
      const backdrop = byId('libs-modal');
      if (backdrop) backdrop.hidden = true;
      const app = doc.querySelector('.app');
      if (app) app.inert = false;
      renaming = null;
      const spot = opened?.spot;
      if (opened) doc.removeEventListener?.('keydown', onKey);
      opened = null;
      focusSpot(spot);
    }

    async function send(url, method, body) {
      const r = await deps.api(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = r ? await r.json().catch(() => ({})) : {};
      return { ok: Boolean(r?.ok), data };
    }

    async function submit(event) {
      event?.preventDefault();
      const saveBtn = byId('libs-submit');
      const at = opened;
      const lib = renaming;
      clearRefusal();
      const name = (byId('libs-name')?.value || '').trim();
      const path = (byId('libs-path')?.value || '').trim();
      if (!name) {
        refuse("给曲库起个名字。", 'name');
        return;
      }
      if (!lib && !path) {
        refuse("键入文件夹的完整路径，例如 /audiobooks。", 'path');
        return;
      }
      const everyone = Boolean(doc.querySelector('#libs-form input[value="everyone"]')?.checked);
      if (saveBtn) saveBtn.disabled = true;
      let answer;
      try {
        answer = lib
          ? await send(`${API}/${encodeURIComponent(lib.id)}`, 'PUT', { name })
          : await send(API, 'POST', { name, path, everyone });
      } catch {
        answer = { ok: false, data: {} };
      }
      if (saveBtn) saveBtn.disabled = false;
      const { ok, data } = answer;
      if (!ok) {
        const words = data.error || NO_ANSWER;
        if (opened === at) refuse(words, data.field);
        else deps.toast?.(words, 'error');
        return;
      }
      if (opened === at) close();
      const now = data.library?.name || name;
      deps.toast?.(lib ? `重命名为${now}。` : `添加了${now}。 Soulcold正在阅读它的歌曲。`, 'ok');
      if (!lib) asksLeft = ASKS_AFTER_A_CHECK;
      await refresh();
    }

    async function scan(id) {
      try {
        const { ok, data } = await send(`${API}/${encodeURIComponent(id)}/scan`, 'POST', { full: false });
        deps.toast?.(ok ? "现在检查这个库。" : (data.error || NO_ANSWER), ok ? 'ok' : 'error');
        if (!ok) return;
        asksLeft = ASKS_AFTER_A_CHECK;
        await refresh();
      } catch {
        deps.toast?.(NO_ANSWER, 'error');
      }
    }

    async function remove(id) {
      const lib = findLib(id);
      if (!lib) return;
      if (typeof deps.confirm === 'function') {
        const yes = await deps.confirm(`删除${lib.name}？`, removeWords(lib), "删除库", true);
        if (!yes) return;
      }
      try {
        const { ok, data } = await send(`${API}/${encodeURIComponent(lib.id)}`, 'DELETE');
        if (!ok) {
          deps.toast?.(data.error || NO_ANSWER, 'error');
          return;
        }
        deps.toast?.(`删除了 ${lib.name}。它的文件仍在${lib.path}中。`, 'ok');
        await refresh();
      } catch {
        deps.toast?.(NO_ANSWER, 'error');
      }
    }

    doc.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-libs-action]');
      if (!btn || !slot()?.contains(btn)) return;
      const action = btn.dataset.libsAction;
      const id = btn.dataset.libId;
      if (action === 'add') open(null, btn);
      else if (action === 'rename') open(findLib(id), btn);
      else if (action === 'scan') scan(id);
      else if (action === 'remove') remove(id);
    });

    draw();
    return {
      refresh,
      openAdd: () => open(null),
      openRename: id => open(findLib(id)),
      submit,
      scan,
      remove,
      getState: () => ({ payload, renaming }),
    };
  }

  function autoMount() {
    const doc = root.document;
    if (!doc?.getElementById?.('libraries-slot') || root.OctoLibraries.controller) return;
    const controller = mount({
      document: doc,
      api: (...args) => (typeof root.api === 'function' ? root.api(...args) : root.fetch(...args)),
      toast: (...args) => (typeof root.toast === 'function' ? root.toast(...args) : undefined),
      confirm: (...args) => (typeof askConfirm === 'function' ? askConfirm(...args) : Promise.resolve(root.confirm(args[1]))),
    });
    root.OctoLibraries.controller = controller;
    const pane = doc.querySelector('section[data-pane="library"]');
    if (pane?.classList?.contains('active')) controller.refresh();
    if (pane && typeof root.MutationObserver === 'function') {
      let shown = pane.classList.contains('active');
      new root.MutationObserver(() => {
        const now = pane.classList.contains('active');
        if (now && !shown) controller.refresh();
        shown = now;
      }).observe(pane, { attributes: true, attributeFilter: ['class'] });
    }
  }

  root.OctoLibraries = {
    esc,
    stateOf,
    kindWords,
    peopleWords,
    factsWords,
    removeWords,
    rowHtml,
    sectionHtml,
    dialogHtml,
    mount,
    controller: null,
  };

  if (root.document?.readyState === 'loading') {
    root.document.addEventListener('DOMContentLoaded', autoMount);
  } else if (root.document) {
    root.setTimeout?.(autoMount, 0);
  }
})(typeof window !== 'undefined' ? window : globalThis);
