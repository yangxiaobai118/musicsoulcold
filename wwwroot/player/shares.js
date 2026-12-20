// Shares (#/shares): the listening links this person made, with copy, open, edit (name, how long
// the link works, downloads) and delete. Admins also see everyone else's links, as in Navidrome.
// Everything goes through Subsonic getShares, updateShare and deleteShare, so it works the same
// with Octo's own library and with Navidrome; the downloads switch shows only when the server
// says whether a link allows them.
(function (root) {
  'use strict';

  const DAY_MS = 24 * 3600 * 1000;
  const EXPIRY_CHOICES = Object.freeze([
    ['1d', "1 天后", DAY_MS],
    ['7d', "7 天后", 7 * DAY_MS],
    ['30d', "30 天后", 30 * DAY_MS],
  ]);

  const WORDS = Object.freeze({
    title: 'Shares',
    sub: "你制作的收听链接。任何拥有链接的人都可以在浏览器中播放该播放，无需账户。",
    subAll: "该服务器上的每个监听链接，来自每个人。任何知道链接的人都可以在浏览器中播放它。",
    emptyTitle: "还没有分享链接",
    emptyBody: "从菜单或“正在播放”中共享歌曲、专辑或播放列表，链接将显示在此处。",
    noneOfYours: "你还没有建立任何链接。其他人创建的链接位于“每个人”下。",
    sharingOff: "该服务器上的共享已关闭",
    sharingOffBody: "运行该服务器的人可以打开共享。",
    sharingOffOwner: "Navidrome 决定这一点。在 Navidrome 运行的地方将 ND_ENABLESHARING 设置为 true，然后重新启动它。",
    copyBlocked: "你的浏览器不允许 Soulcold 复制它。选择链接并复制它。",
    copied: "链接已复制。",
    deleted: "分享链接已删除。",
    saved: "分享链接已保存。",
  });

  function pagesKit() {
    return root.OctoPlayerPages;
  }

  function expiresMs(share) {
    const ms = Date.parse(String(share?.expires || ''));
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  function isExpired(share, now = Date.now()) {
    const ms = expiresMs(share);
    return ms > 0 && ms <= now;
  }

  // "Expires Dec 18, 2026", "Expired Dec 1, 2026" or "Never expires"
  function expiryWords(share, now = Date.now()) {
    const ms = expiresMs(share);
    if (!ms) return "永不过期";
    const date = pagesKit().formatDate(ms);
    return ms <= now ? `已过期 ${date}` : `过期 ${date}`;
  }

  function visitWords(share) {
    const n = Math.max(0, Math.floor(Number(share?.visitCount) || 0));
    if (n === 0) return "尚未开放";
    if (n === 1) return "打开一次";
    return `打开 ${n.toLocaleString('en-US')} 次`;
  }

  // What is in the link: an album, one song, or a count of songs
  function contentsWords(share) {
    const entries = Array.isArray(share?.entry) ? share.entry : [];
    if (!entries.length) return "里面已经什么都没有了";
    const first = entries[0] || {};
    const by = first.artist ? ` 通过 ${first.artist}` : '';
    if (entries.length === 1) return `${first.title || "一首歌"}${by}`;
    const albumKey = e => String(e?.albumId || e?.album || '');
    if (first.album && entries.every(e => albumKey(e) === albumKey(first))) return `${first.album}${by}`;
    return pagesKit().plural(entries.length, 'song', 'songs');
  }

  function titleOf(share) {
    return String(share?.description || '').trim() || contentsWords(share);
  }

  function isMine(share, username) {
    return String(share?.username || '').toLowerCase() === String(username || '').toLowerCase();
  }

  // What updateShare gets from the edit form. An unchanged expiry is sent as it is (Navidrome
  // clears one that is left out), "never" as 0.
  function editParams(share, { description = '', expiry = 'keep', downloadable } = {}, now = Date.now()) {
    const params = { id: share.id, description: String(description).trim() };
    if (expiry === 'never') params.expires = 0;
    else if (expiry === 'keep') params.expires = expiresMs(share) || 0;
    else {
      const choice = EXPIRY_CHOICES.find(([key]) => key === expiry);
      params.expires = choice ? now + choice[2] : expiresMs(share) || 0;
    }
    if (typeof downloadable === 'boolean' && typeof share.downloadable === 'boolean') {
      params.downloadable = downloadable ? 'true' : 'false';
    }
    return params;
  }

  function rowHtml(ctx, share, { username, showOwner }) {
    const { esc } = ctx;
    const first = Array.isArray(share.entry) ? share.entry[0] : null;
    const art = first?.coverArt ? ctx.client.coverArtUrl(first.coverArt, 96) : '';
    const expired = isExpired(share);
    const meta = [];
    if (String(share.description || '').trim()) meta.push(contentsWords(share));
    meta.push(expired ? `已结束 ${pagesKit().formatDate(expiresMs(share))}` : expiryWords(share));
    meta.push(visitWords(share));
    if (share.downloadable === true) meta.push("下载于");
    const owner = showOwner && !isMine(share, username) ? share.username : '';
    const title = titleOf(share);
    return `
<li class="pp-row shares-row${expired ? ' is-expired' : ''}" data-share-row="${esc(share.id)}">
<span class="pp-art" aria-hidden="true">
 <span class="art-fallback"><svg class="ic"><use href="#pi-share"/></svg></span>
${art ? `<img src="${esc(art)}" alt="" data-art-img="1" loading="lazy" decoding="async" />` : ''}
</span>
 <div class="pp-text">
<div class="pp-title">${esc(title)}${expired ? " <span class=\"pp-chip is-warn\">已过期</span>" : ''}${owner ? ` <span class="pp-chip">${esc(owner)}</span>` : ''}</div>
 <div class="pp-meta">${meta.map(m => `<span>${esc(m)}</span>`).join('')}</div>
</div>
<div class="pp-actions">
<button type="button" class="btn btn-sm" data-share-copy="${esc(share.id)}" aria-label="复制链接 ${esc(title)}">
 <svg class="ic" aria-hidden="true"><use href="#pi-copy"/></svg><span>复制链接</span>
</button>
<a class="icon-btn" href="${esc(share.url || '')}" target="_blank" rel="noopener noreferrer" aria-label="打开 ${esc(title)} 在新标签中" title="打开链接">
 <svg class="ic" aria-hidden="true"><use href="#pi-open"/></svg>
</a>
<button type="button" class="icon-btn" data-share-edit="${esc(share.id)}" aria-label="编辑 ${esc(title)}" title="编辑">
 <svg class="ic" aria-hidden="true"><use href="#pi-pencil"/></svg>
</button>
<button type="button" class="icon-btn is-danger" data-share-delete="${esc(share.id)}" aria-label="删除${esc(title)}" title="删除">
 <svg class="ic" aria-hidden="true"><use href="#pi-trash"/></svg>
</button>
</div>
</li>`;
  }

  function editFormHtml(ctx, share, { canDownload }) {
    const { esc } = ctx;
    const words = expiryWords(share);
    const keepWords = `原样：${words[0].toLowerCase()}${words.slice(1)}`;
    const showDownloads = typeof share.downloadable === 'boolean';
    return `
 <form class="pp-form" data-share-form novalidate>
 <p class="pp-note pp-note-lead"><strong>${esc(contentsWords(share))}</strong></p>
的链接<label class="field">
<span>姓名</span>
<input type="text" name="description" value="${esc(share.description || '')}" placeholder="添加名称" maxlength="200" />
</label>
 <div class="settings-card">
 <div class="settings-row">
 <div class="settings-label-wrap">
 <div class="settings-label">链接有效至</div>
 <div class="settings-note">${esc(isExpired(share) ? "这个链接已经用完了。选择一个新的末端再次打开它。" : "此后，链接将停止播放。")}</div>
</div>
<select class="settings-select pp-select" name="expiry" aria-label="链接有效期至">
 <option value="keep">${esc(keepWords)}</option>
${EXPIRY_CHOICES.map(([key, label]) => `<option value="${key}">${esc(label)}</option>`).join('')}
<option value="never">永不过期</option>
 </select>
</div>
${showDownloads ? `
 <div class="settings-row">
 <div class="settings-label-wrap">
 <div class="settings-label">允许下载</div>
 <div class="settings-note">${esc(canDownload ? "知道链接的人可以保存文件。" : "你的账户无法下载，因此你共享的链接也无法下载。")}</div>
</div>
<label class="switch">
<input type="checkbox" name="downloadable"${share.downloadable ? ' checked' : ''}${canDownload ? '' : ' disabled'} aria-label="允许下载" />
 <span class="switch-track"></span>
</label>
</div>` : ''}
</div>
 <div class="pp-alert" data-share-alert role="alert" hidden></div>
<div class="pp-form-foot">
<button type="button" class="btn btn-ghost" data-close-modal="1">取消</button>
 <button type="submit" class="btn btn-primary" data-share-save>保存</button>
</div>
</form>`;
  }

  async function copyLink(ctx, share) {
    const url = String(share?.url || '');
    if (!url) return;
    if (await pagesKit().copyText(url)) {
      ctx.toast(WORDS.copied);
      return;
    }
    ctx.openModal("复制此链接", `
      <p class="pp-note">${ctx.esc(WORDS.copyBlocked)}</p>
      <div class="share-url-box"><input type="text" readonly value="${ctx.esc(url)}" aria-label="分享链接" /></div>`, body => {
      const input = body.querySelector('input');
      input?.focus();
      input?.select();
    });
  }

  function render(ctx) {
    const kit = pagesKit();
    const state = { shares: [], scope: 'mine', username: '', profile: null };
    const stage = ctx.stage();
    if (!stage) return undefined;

    function draw() {
      const { esc } = ctx;
      const others = state.shares.some(s => !isMine(s, state.username));
      const scope = others ? state.scope : 'mine';
      const list = scope === 'all' ? state.shares : state.shares.filter(s => isMine(s, state.username));
      const mineCount = state.shares.filter(s => isMine(s, state.username)).length;
      const pill = (key, label, n) => `<button type="button" class="pill${scope === key ? ' active' : ''}" data-shares-scope="${key}" aria-pressed="${scope === key}">${esc(label)} <span class="pill-count">${esc(n)}</span></button>`;
      const tabs = others
        ? `<div class="pill-bar" role="group" aria-label="谁的链接">${pill('mine', 'Yours', mineCount)}${pill('all', "Everyone's", state.shares.length)}</div>`
        : '';
      const countWords = list.length && !tabs ? `<span class="page-count">${esc(kit.plural(list.length, 'link', 'links'))}</span>` : '';
      const controls = tabs || countWords
        ? `<div class="page-controls">${tabs}<span class="spacer"></span>${countWords}</div>`
        : '';
      let body;
      if (list.length) {
        body = `<ul class="pp-list" aria-label="分享链接">${list.map(s => rowHtml(ctx, s, { username: state.username, showOwner: scope === 'all' })).join('')}</ul>`;
      } else if (others) {
        body = ctx.stateCard(WORDS.emptyTitle, WORDS.noneOfYours, { icon: 'pi-share' });
      } else {
        body = ctx.stateCard(WORDS.emptyTitle, WORDS.emptyBody, { icon: 'pi-share' });
      }
      stage.innerHTML = `
<div class="pp-page shares-page" data-shares-page>
<header class="page-head pp-head">
<h1>${esc(WORDS.title)}</h1>
 <p class="pp-sub">${esc(scope === 'all' ? WORDS.subAll : WORDS.sub)}</p>
${controls}
</header>
${body}
</div>`;
    }

    function find(id) {
      return state.shares.find(s => String(s.id) === String(id)) || null;
    }

    function openEdit(share, trigger) {
      const canDownload = state.profile?.downloadRole !== false;
      ctx.openModal("编辑分享链接", editFormHtml(ctx, share, { canDownload }), body => {
        const form = body.querySelector('[data-share-form]');
        const alert = body.querySelector('[data-share-alert]');
        const save = body.querySelector('[data-share-save]');
        form?.addEventListener('submit', async ev => {
          ev.preventDefault();
          const box = form.querySelector('input[name="downloadable"]');
          const params = editParams(share, {
            description: form.querySelector('input[name="description"]')?.value || '',
            expiry: form.querySelector('select[name="expiry"]')?.value || 'keep',
            downloadable: box && !box.disabled ? box.checked : undefined,
          });
          if (save) { save.disabled = true; save.textContent = 'Saving…'; }
          try {
            await ctx.client.call('updateShare', params);
            ctx.closeModal();
            ctx.toast(WORDS.saved);
            await load();
          } catch (err) {
            if (save) { save.disabled = false; save.textContent = '保存'; }
            if (alert) {
              alert.textContent = kit.errorWords(err) || kit.WORDS.noAnswer;
              alert.hidden = false;
            }
          }
        });
      }, { returnFocusTo: trigger });
    }

    function openDelete(share, trigger) {
      const title = titleOf(share);
      ctx.openModal("删除这个链接吗？", `
 <p class="pp-note pp-note-lead">知道 <strong>${ctx.esc(title)}</strong> 链接的人将无法再播放该播放。这无法撤消。你的音乐保持原样。</p>
<div class="pp-alert" data-share-alert role="alert" hidden></div>
<div class="pp-form-foot">
<button type="button" class="btn btn-ghost" data-close-modal="1">取消</button>
 <button type="button" class="btn btn-danger" data-share-confirm-delete>删除链接</button>
</div>`, body => {
        const go = body.querySelector('[data-share-confirm-delete]');
        go?.addEventListener('click', async () => {
          go.disabled = true;
          try {
            await ctx.client.call('deleteShare', { id: share.id });
            ctx.closeModal();
            ctx.toast(WORDS.deleted);
            await load();
          } catch (err) {
            go.disabled = false;
            const alert = body.querySelector('[data-share-alert]');
            if (alert) {
              alert.textContent = kit.errorWords(err) || kit.WORDS.noAnswer;
              alert.hidden = false;
            }
          }
        });
      }, { returnFocusTo: trigger });
    }

    function onClick(ev) {
      if (!ctx.live()) {
        stage.removeEventListener('click', onClick);
        return;
      }
      const scopeBtn = ev.target.closest('[data-shares-scope]');
      if (scopeBtn) {
        state.scope = scopeBtn.dataset.sharesScope === 'all' ? 'all' : 'mine';
        draw();
        stage.querySelector(`[data-shares-scope="${state.scope}"]`)?.focus();
        return;
      }
      const copyBtn = ev.target.closest('[data-share-copy]');
      if (copyBtn) {
        copyLink(ctx, find(copyBtn.dataset.shareCopy));
        return;
      }
      const editBtn = ev.target.closest('[data-share-edit]');
      if (editBtn) {
        const share = find(editBtn.dataset.shareEdit);
        if (share) openEdit(share, editBtn);
        return;
      }
      const delBtn = ev.target.closest('[data-share-delete]');
      if (delBtn) {
        const share = find(delBtn.dataset.shareDelete);
        if (share) openDelete(share, delBtn);
      }
    }
    stage.addEventListener('click', onClick, ctx.signal ? { signal: ctx.signal } : undefined);

    async function load() {
      try {
        const env = await ctx.client.call('getShares', {}, null, { signal: ctx.signal });
        if (!ctx.live()) return;
        state.shares = Array.isArray(env?.shares?.share) ? env.shares.share : [];
        draw();
      } catch (err) {
        if (!ctx.live() || err?.aborted) return;
        if (kit.httpStatus(err) === 501) {
          const words = state.profile?.adminRole === true ? WORDS.sharingOffOwner : WORDS.sharingOffBody;
          stage.innerHTML = `<div class="pp-page shares-page">
            <header class="page-head pp-head"><h1>${ctx.esc(WORDS.title)}</h1></header>
            ${ctx.stateCard(WORDS.sharingOff, words, { icon: 'pi-share' })}
          </div>`;
          return;
        }
        stage.innerHTML = `<div class="pp-page shares-page">
          <header class="page-head pp-head"><h1>${ctx.esc(WORDS.title)}</h1></header>
          ${ctx.stateCard("无法加载你的链接", kit.errorWords(err) || kit.WORDS.noAnswer, {
            icon: 'pi-signal',
            tone: 'error',
            action: "<button type=\"button\" class=\"btn btn-primary\" data-shares-retry>再试一次</button>",
          })}
        </div>`;
        stage.querySelector('[data-shares-retry]')?.addEventListener('click', () => {
          ctx.setLoading("正在加载你的链接...", 'spinner');
          load();
        });
      }
    }

    ctx.setLoading("正在加载你的链接...", 'spinner');
    return (async () => {
      state.profile = await ctx.profile();
      state.username = String(ctx.client.getSession()?.username || '');
      if (!ctx.live()) return;
      await load();
      if (ctx.live()) ctx.animateStage();
    })();
  }

  root.OctoSharesPage = {
    WORDS,
    EXPIRY_CHOICES,
    expiryWords,
    visitWords,
    contentsWords,
    titleOf,
    isExpired,
    editParams,
    render,
  };
  pagesKit()?.define('shares', { render, nav: 'shares' });
})(typeof window !== 'undefined' ? window : globalThis);
