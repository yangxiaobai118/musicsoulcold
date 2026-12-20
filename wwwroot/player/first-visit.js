/*
 * What someone who isn't signed in finds on the player's first screen: the sign-in, or, on a server
 * nobody can sign in to yet, one button to finish setting it up. It reads what the dashboard's own
 * sign-in page reads before anyone signs in, and links to the dashboard only when the dashboard
 * opens from this address. The first try sends no cookies, so a proxy that asks for a password
 * never makes the browser raise a password box over the player.
 */
(function (root) {
  'use strict';

  const SESSION_URL = '/api/admin/browse/session';
  const DASHBOARD_URL = '/admin';
  const SEEN_KEY = 'octo.player.signedInBefore';
  const ANSWER_LIMIT_MS = 5000;
  const HOLD_MS = 600;
  const UNKNOWN = Object.freeze({ state: 'unknown', mode: '', dashboard: 'unknown' });
  const SOMEONE_ELSES = "还有其他人运行这个服务器吗？要求他们完成设置。";

  function signInPlace(hostname) {
    const name = String(hostname || '');
    const readable = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(name);
    return readable ? `登录音乐 ${name}` : "登录你的音乐";
  }

  function stateOf(session) {
    if (session?.startupMode === 'octo') return session.needsBootstrap === true ? 'no-accounts' : 'ready';
    if (session?.startupMode === 'navidrome') return session.navidromeSet === false ? 'no-navidrome' : 'ready';
    return 'unknown';
  }

  function dashboardOf(answer) {
    if (!answer) return 'unknown';
    return answer.ok || answer.type === 'opaqueredirect' || answer.status === 401 ? 'open' : 'away';
  }

  async function readSession(ask) {
    let answer = await ask(SESSION_URL);
    if (answer?.type === 'opaqueredirect') answer = await ask(SESSION_URL, { credentials: 'same-origin' });
    if (!answer?.ok) return null;
    try { return await answer.json(); } catch { return null; }
  }

  async function readServer(doFetch, signal) {
    const ask = async (url, options = {}) => {
      try {
        return await doFetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'manual', signal, ...options });
      } catch {
        return null;
      }
    };
    const [session, page] = await Promise.all([readSession(ask), ask(DASHBOARD_URL, { method: 'HEAD' })]);
    const state = stateOf(session);
    return { state, mode: state === 'unknown' ? '' : session.startupMode, dashboard: dashboardOf(page) };
  }

  function signInHelp({ mode, dashboard }) {
    if (dashboard === 'open') {
      if (mode === 'octo') return "需要设置账户或扫描你的曲库？";
      if (mode === 'navidrome') return "使用你的 Navidrome 用户名和密码。运行这个服务器？";
      return "运行这个服务器？";
    }
    const askThem = "还没有账户？询问运行该服务器的人。";
    return dashboard === 'away'
      ? `${askThem} 无法从此地址打开其仪表板。`
      : askThem;
  }

  function wordsFor(facts, { returning = false, hostname = '' } = {}) {
    const open = facts.dashboard === 'open';
    if (facts.state === 'no-accounts') {
      return {
        title: "欢迎来到Soulcold",
        where: open
          ? "该服务器还没有账户。创建第一个管理员，然后返回此处收听。"
          : "该服务器还没有账户。无论谁运行它，都会在其仪表板中创建第一个管理员。",
        setup: open ? "创建第一个管理员" : '',
        help: open ? SOMEONE_ELSES : '',
        form: false,
        dashboardLink: false,
      };
    }
    if (facts.state === 'no-navidrome') {
      return {
        title: "欢迎来到Soulcold",
        where: open
          ? "Soulcold 尚未连接到 Navidrome，因此没有可登录的音乐。"
          : "Soulcold 尚未连接到 Navidrome。运行该服务器的人可以在仪表板中连接它。",
        setup: open ? "完成设置" : '',
        help: open ? SOMEONE_ELSES : '',
        form: false,
        dashboardLink: false,
      };
    }
    return {
      title: returning ? "欢迎回来" : "欢迎来到Soulcold",
      where: signInPlace(hostname),
      setup: '',
      help: signInHelp(facts),
      form: true,
      dashboardLink: open,
    };
  }

  function create({ doc, win = root, fetchImpl, storage = null, timers = null }) {
    const $ = id => doc.getElementById(id);
    const doFetch = fetchImpl || win.fetch.bind(win);
    const startTimer = timers?.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const stopTimer = timers?.clearTimeout || (id => clearTimeout(id));
    const screen = $('auth-screen');
    let facts = null;
    let turn = 0;

    function signedInBefore() {
      try { return storage?.getItem(SEEN_KEY) === '1'; } catch { return false; }
    }

    function remember() {
      try { storage?.setItem(SEEN_KEY, '1'); } catch { return; }
    }

    function draw() {
      const words = wordsFor(facts || UNKNOWN, { returning: signedInBefore(), hostname: win.location?.hostname });
      const form = $('auth-form');
      const formWasHidden = form.hidden;
      const typing = form.contains(doc.activeElement);
      $('auth-title').textContent = words.title;
      $('auth-where').textContent = words.where;
      form.hidden = !words.form;
      $('auth-setup').hidden = !words.setup;
      $('auth-setup').textContent = words.setup;
      $('auth-help').hidden = !words.help;
      $('auth-help-words').textContent = words.help;
      $('auth-dashboard').hidden = !words.dashboardLink;
      if (typing && !words.form) $('auth-title').focus();
      if (formWasHidden && words.form) $('auth-user').focus();
    }

    function reveal() {
      screen.classList.remove('is-asking');
    }

    async function refresh() {
      const mine = ++turn;
      const limit = new AbortController();
      const timer = startTimer(() => limit.abort(), ANSWER_LIMIT_MS);
      const answer = await readServer(doFetch, limit.signal);
      stopTimer(timer);
      if (mine !== turn) return;
      facts = answer;
      draw();
    }

    async function arrive() {
      draw();
      if (facts) return refresh();
      screen.classList.add('is-asking');
      const timer = startTimer(reveal, HOLD_MS);
      await refresh();
      stopTimer(timer);
      reveal();
    }

    function lookAgain() {
      if (doc.hidden || screen.hidden || !facts || facts.state === 'ready') return;
      refresh();
    }
    doc.addEventListener('visibilitychange', lookAgain);
    win.addEventListener('pageshow', ev => { if (ev.persisted) lookAgain(); });

    return { arrive, remember };
  }

  root.OctoFirstVisit = { create, readServer, wordsFor, signInPlace, HOLD_MS, ANSWER_LIMIT_MS, SEEN_KEY };
}(typeof window !== 'undefined' ? window : globalThis));
