// Your account (#/account): who is signed in, and changing your own password. The change is
// signed with the current password the person types, so a wrong one is refused by the server
// itself. Octo answers Subsonic changePassword; Navidrome leaves it out of its Subsonic API (501),
// so with Navidrome the change goes through Navidrome's own user API, the way its web app does it.
(function (root) {
  'use strict';

  const MIN_LENGTH = 8;
  const TOO_MANY = /^Too many (sign-in|password) attempts/i;

  const WORDS = Object.freeze({
    title: "你的账户",
    currentMissing: "输入你当前的密码。",
    currentWrong: "这不是你当前的密码。",
    tooShort: `至少使用 ${MIN_LENGTH} 个字符。`,
    same: "选择一个与你现在使用的密码不同的密码。",
    mismatch: "两个新密码不匹配。",
    editingOff: "该服务器不允许人们更改自己的密码。询问运行它的人。",
    noUsername: "该浏览器使用 API 密钥登录，没有用户名。使用你的用户名和密码登录以在此处更改密码。",
    changed: "密码已更改。你仍在此登录。",
    signInAgain: "密码已更改。注销并使用新的账户重新登录。",
    tooMany: "密码尝试次数过多。等待 15 分钟，然后重试。你的密码没有更改。",
    tooManyNavidrome: "密码尝试次数过多。稍等一下，然后重试。你的密码没有更改。",
    elsewhere: "使用旧密码登录的应用程序和设备将要求输入新密码。",
  });

  function pagesKit() {
    return root.OctoPlayerPages;
  }

  function hexOf(text) {
    return Array.from(new TextEncoder().encode(String(text)), b => b.toString(16).padStart(2, '0')).join('');
  }

  // The form's problems, one line per field, or null when it can be sent
  function checkForm({ current = '', next = '', confirm = '' } = {}) {
    const problems = {};
    if (!current) problems.current = WORDS.currentMissing;
    if (next.length < MIN_LENGTH || !next.trim()) problems.next = WORDS.tooShort;
    else if (current && next === current) problems.next = WORDS.same;
    if (!problems.next && confirm !== next) problems.confirm = WORDS.mismatch;
    return Object.keys(problems).length ? problems : null;
  }

  async function readJson(res) {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  // Navidrome's web app flow: sign in with the current password, read the person's record,
  // and send it back with the new password, which Navidrome checks against the current one
  async function changeOnNavidrome(fetchImpl, { username, current, next }, deviceHeaders = {}) {
    const kit = pagesKit();
    const login = await fetchImpl('/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...deviceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: current }),
    });
    if (login.status === 401) return { ok: false, field: 'current', words: WORDS.currentWrong };
    if (login.status === 429) return { ok: false, words: WORDS.tooManyNavidrome };
    if (!login.ok) return { ok: false, words: kit.WORDS.noAnswer };
    const signedIn = await readJson(login);
    if (!signedIn?.id || !signedIn?.token) return { ok: false, words: kit.WORDS.noAnswer };
    const address = `/api/user/${encodeURIComponent(signedIn.id)}`;
    const auth = { 'X-ND-Authorization': `Bearer ${signedIn.token}` };
    const read = await fetchImpl(address, { credentials: 'same-origin', headers: auth });
    if (read.status === 403) return { ok: false, words: WORDS.editingOff };
    if (!read.ok) return { ok: false, words: kit.WORDS.noAnswer };
    const record = await readJson(read);
    if (!record) return { ok: false, words: kit.WORDS.noAnswer };
    const saved = await fetchImpl(address, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...record, changePassword: true, currentPassword: current, password: next }),
    });
    if (saved.ok) return { ok: true, via: 'navidrome' };
    if (saved.status === 403) return { ok: false, words: WORDS.editingOff };
    const refused = await readJson(saved);
    if (refused?.errors?.currentPassword) return { ok: false, field: 'current', words: WORDS.currentWrong };
    if (refused?.errors?.password) return { ok: false, field: 'next', words: WORDS.tooShort };
    return { ok: false, words: kit.WORDS.noAnswer };
  }

  // Changes the signed-in person's password and says how it went:
  // { ok, via: 'octo' | 'navidrome' } or { ok: false, field?, words }
  async function changePassword({ client, subsonic, fetchImpl, deviceHeaders = {} }, { username, current, next }) {
    const kit = pagesKit();
    const session = subsonic.buildAuthSession({ mode: 'token', username, password: current });
    try {
      await client.postForm('changePassword', { username, password: `enc:${hexOf(next)}` }, { customSession: session });
      return { ok: true, via: 'octo' };
    } catch (err) {
      if (err?.code === 40) return { ok: false, field: 'current', words: WORDS.currentWrong };
      if (TOO_MANY.test(String(err?.message || ''))) return { ok: false, words: WORDS.tooMany };
      if (kit.httpStatus(err) !== 501) return { ok: false, words: kit.errorWords(err) || kit.WORDS.noAnswer };
    }
    try {
      return await changeOnNavidrome(fetchImpl, { username, current, next }, deviceHeaders);
    } catch (err) {
      return { ok: false, words: kit.errorWords(err) || kit.WORDS.noAnswer };
    }
  }

  function fieldHtml(esc, { key, label, autocomplete, hint = '' }) {
    return `
      <label class="field acct-field">
        <span>${esc(label)}</span>
        <input type="password" name="${key}" autocomplete="${autocomplete}" spellcheck="false" aria-describedby="acct-${key}-note" />
        <span class="pp-hint${hint ? '' : ' is-empty'}" id="acct-${key}-note" data-acct-note="${key}" data-hint="${esc(hint)}">${esc(hint)}</span>
      </label>`;
  }

  function pageHtml(esc, { username }) {
    return `
      <div class="pp-page acct-page">
        <header class="page-head pp-head">
          <h1>${esc(WORDS.title)}</h1>
          <p class="pp-sub">Signed in as <strong>${esc(username)}</strong></p>
        </header>
        <section class="pp-section" aria-labelledby="acct-password-title">
          <h2 class="settings-group-title" id="acct-password-title">Password</h2>
          <form class="settings-card acct-card" data-acct-form novalidate>
            <input type="text" name="username" autocomplete="username" value="${esc(username)}" hidden readonly />
            <div class="acct-fields">
              ${fieldHtml(esc, { key: 'current', label: 'Current password', autocomplete: 'current-password' })}
              ${fieldHtml(esc, { key: 'next', label: 'New password', autocomplete: 'new-password', hint: `At least ${MIN_LENGTH} characters.` })}
              ${fieldHtml(esc, { key: 'confirm', label: 'New password again', autocomplete: 'new-password' })}
            </div>
            <label class="acct-show">
              <span class="switch"><input type="checkbox" data-acct-show /><span class="switch-track"></span></span>
              <span>Show passwords</span>
            </label>
            <div class="pp-alert" data-acct-alert role="alert" hidden></div>
            <div class="acct-foot">
              <p class="pp-note">${esc(WORDS.elsewhere)}</p>
              <button type="submit" class="btn btn-primary" data-acct-submit>Change password</button>
            </div>
          </form>
        </section>
      </div>`;
  }

  function showProblems(form, problems) {
    form.querySelectorAll('[data-acct-note]').forEach(note => {
      const key = note.dataset.acctNote;
      const words = problems?.[key] || '';
      const input = form.querySelector(`input[name="${key}"]`);
      note.textContent = words || note.dataset.hint || '';
      note.classList.toggle('is-error', Boolean(words));
      note.classList.toggle('is-empty', !words && !note.dataset.hint);
      if (input) input.setAttribute('aria-invalid', words ? 'true' : 'false');
    });
  }

  function showAlert(form, words) {
    const alert = form.querySelector('[data-acct-alert]');
    if (!alert) return;
    alert.textContent = words || '';
    alert.hidden = !words;
  }

  function wire(ctx, form, username) {
    const value = name => form.querySelector(`input[name="${name}"]`)?.value || '';
    const submit = form.querySelector('[data-acct-submit]');
    let busy = false;

    form.querySelector('[data-acct-show]')?.addEventListener('change', ev => {
      const type = ev.target.checked ? 'text' : 'password';
      form.querySelectorAll('.acct-field input').forEach(input => { input.type = type; });
    });

    form.addEventListener('input', ev => {
      const key = ev.target?.name;
      const note = key && form.querySelector(`[data-acct-note="${key}"]`);
      if (note?.classList.contains('is-error')) {
        note.textContent = note.dataset.hint || '';
        note.classList.remove('is-error');
        note.classList.toggle('is-empty', !note.dataset.hint);
        ev.target.setAttribute('aria-invalid', 'false');
      }
      showAlert(form, '');
    });

    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      if (busy) return;
      const values = { current: value('current'), next: value('next'), confirm: value('confirm') };
      const problems = checkForm(values);
      showProblems(form, problems || {});
      showAlert(form, '');
      if (problems) {
        form.querySelector(`input[name="${Object.keys(problems)[0]}"]`)?.focus();
        return;
      }
      busy = true;
      if (submit) {
        submit.disabled = true;
        submit.textContent = 'Changing…';
      }
      const result = await changePassword(
        { client: ctx.client, subsonic: root.OctoSubsonic, fetchImpl: ctx.fetch, deviceHeaders: ctx.deviceHeaders?.() || {} },
        { username, current: values.current, next: values.next },
      );
      busy = false;
      if (submit) {
        submit.disabled = false;
        submit.textContent = "更改密码";
      }
      if (!ctx.live()) return;
      if (!result.ok) {
        if (result.field) {
          showProblems(form, { [result.field]: result.words });
          form.querySelector(`input[name="${result.field}"]`)?.focus();
        } else {
          showAlert(form, result.words);
        }
        return;
      }
      form.reset();
      form.querySelectorAll('.acct-field input').forEach(input => { input.type = 'password'; });
      showProblems(form, {});
      let words = WORDS.changed;
      if (ctx.client.getSession()?.mode === 'token') {
        try {
          await ctx.client.signIn({ mode: 'token', username, password: values.next });
        } catch {
          words = WORDS.signInAgain;
        }
      }
      ctx.toast(words);
      ctx.announce?.(words);
    });
  }

  async function render(ctx) {
    const stage = ctx.stage();
    if (!stage) return;
    const session = ctx.client.getSession() || {};
    const username = String(session.username || '').trim();
    if (!username || (session.mode === 'apiKey' && (username === 'API Key' || username === 'Listener'))) {
      stage.innerHTML = `<div class="pp-page acct-page">
        <header class="page-head pp-head"><h1>${ctx.esc(WORDS.title)}</h1></header>
        ${ctx.stateCard('Sign in with your password', WORDS.noUsername, { icon: 'pi-signout' })}
      </div>`;
      ctx.animateStage();
      return;
    }
    stage.innerHTML = pageHtml(ctx.esc, { username });
    ctx.animateStage();
    const form = stage.querySelector('[data-acct-form]');
    if (form) wire(ctx, form, username);
  }

  const page = { render, nav: 'account' };
  root.OctoAccountPage = { WORDS, MIN_LENGTH, checkForm, changePassword, changeOnNavidrome, hexOf, render };
  pagesKit()?.define('account', page);
})(typeof window !== 'undefined' ? window : globalThis);
