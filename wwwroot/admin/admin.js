// Octo admin UI. Vanilla JS, no build step.

// ── Errors
// What a person reads when a call to Octo fails. A failed call becomes words a person can act on,
// never engine text: the server's own sentence when it is fit to read, otherwise one fixed
// sentence from the call site that says what failed and what to try.
const NO_ANSWER = "Soulcold没有回答。如果正在重新启动，请稍等片刻，然后重试。";

// Text only an engine says: an HTTP status, a stack trace, a library or file-system message, a
// bare number, or a JSON or markup body.
const ENGINE_TEXT = /\bHTTP\s*\d{3}\b|^\d{3}\b(?!\.\d)|\b(Exception|Traceback|panicked|stack backtrace)\b|\bat \w+\.\w+\(|\b(reqwest|hyper|serde|tokio|sqlx)\b|error sending request|os error \d+|No such file|Permission denied|invalid JSON:|^empty body$|^[{<\[]/i;

// Every call to Octo's admin API goes through here. Writes carry X-Octo-Admin, which a page on
// another origin cannot add without a preflight Octo refuses. A 401 that asks for a sign-in shows
// the sign-in screen, and the call is sent again once someone has signed in. A call nothing
// answers rejects with `noAnswer` set (Octo is down or restarting), or with `aborted` set when
// the page cancelled it; `failureWords` turns either into words.
async function api(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const send = async () => {
    const headers = new Headers(options.headers || {});
    if (method !== 'GET' && method !== 'HEAD') headers.set('X-Octo-Admin', '1');
    try {
      return await fetch(url, { credentials: 'same-origin', ...options, headers });
    } catch (error) {
      if (error?.name === 'AbortError') error.aborted = true;
      else error.noAnswer = true;
      throw error;
    }
  };
  // A write may have started work somewhere (a scan, a re-tag, a download), so the activity
  // cards look again soon instead of at their idle pace.
  const kick = () => {
    if (method !== 'GET' && method !== 'HEAD' && typeof activityKick === 'function') activityKick();
  };
  const r = await send();
  // The activity cards ask in the background: their 401 never puts the sign-in screen up.
  if (r.status !== 401 || String(url).startsWith('/api/admin/activity')) {
    kick();
    return r;
  }
  const body = await r.clone().json().catch(() => ({}));
  if (!body.signIn) return r;
  await signInGate();
  const again = await send();
  kick();
  return again;
}

// The error for a refused call (a response that is not ok). The body is read once, and its
// `error` text is used only when it reads as a sentence for a person; otherwise `fallback` is. A
// 502, 503 or 504 whose body is not JSON came from a proxy in front of a restarting Octo, so it
// also sets `noAnswer`. `status` keeps the HTTP status for code that branches on 409 or 404.
async function failure(response, fallback) {
  const body = await response.json().catch(() => null);
  const unanswered = body === null && [502, 503, 504].includes(response.status);
  const error = new Error(unanswered ? NO_ANSWER : serverWords(body, fallback));
  error.people = true;
  error.status = response.status;
  if (unanswered) error.noAnswer = true;
  return error;
}

// The server's own sentence when it is fit for a person to read, otherwise `fallback`. Never the
// problem-details `title`.
function serverWords(body, fallback) {
  return peopleText(body?.error) || fallback;
}

// The words to show for any caught error: a refused call's own words, nothing for a cancelled
// call, `NO_ANSWER` for a call nothing answered, else `fallback`. The raw error goes to the
// console for whoever is debugging.
function failureWords(error, fallback) {
  console.warn(error);
  if (error?.people) return error.message || fallback;
  if (error?.aborted) return '';
  if (error?.noAnswer) return NO_ANSWER;
  return fallback;
}

// `text` as a sentence for people: 1 to 400 characters once a trailing "(HTTP 500 ...)" is
// dropped. False when it is not text, is empty or too long, or reads like engine text.
function peopleText(text) {
  if (typeof text !== 'string') return false;
  const words = text.replace(/\s*\(\s*HTTP\s*\d{3}[^)]*\)\s*$/i, '').trim();
  return words.length >= 1 && words.length <= 400 && !ENGINE_TEXT.test(words) ? words : false;
}
// ── end Errors

// The session body the page last read (browse/session): whether a Navidrome address is saved,
// the install kind and the hint for finding the recovery code.
let lastSession = null;

// The recovery view's words, from the session's recoveryHint: whether a Navidrome address is
// saved decides whose sign-in the code stands in for, and whether the install can show the code
// by a command decides the second sentence. Returned as markup; every value is escaped.
function recoveryWords(session) {
  const hint = session?.recoveryHint || {};
  const code = text => `<code>${escapeHtml(text)}</code>`;
  const file = hint.file ? code(hint.file) : "Soulcold的配置文件夹";
  if (session?.navidromeSet === false) {
    const where = hint.logCommand
      ? `它位于 Soulcold 日志 (${code(hint.logCommand)}) 的末尾和文件 ${file} 中。`
      : `它位于 Soulcold 日志的末尾和文件 ${file} 中。`;
    return `Soulcold 尚未找到你的 Navidrome 服务器，因此第一次使用一次性代码登录。 ${where}`;
  }
  return hint.catCommand
    ? `你的恢复代码位于文件 ${file} 中。显示它：${code(hint.catCommand)}。每个代码只能运行一次。`
    : `你的恢复代码位于文件 ${file} 中。每个代码只能运行一次。`;
}

// The session for the sign-in screen: the one the page already read, else read it now (a call
// that was refused with a 401 raises the screen before any session was read).
async function sessionForGate() {
  if (lastSession) return lastSession;
  lastSession = await fetch('/api/admin/browse/session', { credentials: 'same-origin' })
    .then(response => response.json()).catch(() => ({}));
  return lastSession;
}

// The sign-in screen. However many calls ask at once there is one screen, and they all wait on
// the same promise. Supports Navidrome admin, Octo admin, first-run owner bootstrap, and recovery code.
// In Navidrome mode the recovery code is the only way in while no Navidrome address is saved.
// It resolves true when that first code sign-in should land on Music server.
let gatePromise = null;
let currentServerMode = 'navidrome';

function syncServerModeCopy(mode) {
  currentServerMode = mode === 'octo' ? 'octo' : 'navidrome';
  const modalTitle = document.getElementById('signin-title');
  const modalDesc = document.getElementById('signin-desc');
  if (modalTitle) {
    modalTitle.textContent = currentServerMode === 'octo' ? "登录 Soulcold" : "使用 Navidrome 登录";
  }
  if (modalDesc) {
    modalDesc.innerHTML = currentServerMode === 'octo'
      ? "确认你的 Soulcold <strong>管理员</strong> 账户以继续。"
      : "这需要 Navidrome <strong>管理员</strong> 账户，而不是恢复代码。 Soulcold 使用你的 Navidrome 服务器检查它，并且从不存储它。";
  }
}

function signInGate(opts = {}) {
  if (gatePromise) return gatePromise;
  gatePromise = sessionForGate().then(session => new Promise(resolve => {
    const gate = document.getElementById('signin-gate');
    const app = document.querySelector('.app');
    const title = document.getElementById('gate-title');
    const desc = document.getElementById('gate-desc');
    const submit = document.getElementById('gate-submit');
    const user = document.getElementById('gate-user');
    const pass = document.getElementById('gate-pass');
    const code = document.getElementById('gate-code');
    const bootUser = document.getElementById('gate-boot-user');
    const bootName = document.getElementById('gate-boot-name');
    const bootPass = document.getElementById('gate-boot-pass');
    const bootConfirm = document.getElementById('gate-boot-confirm');
    const err = document.getElementById('gate-error');
    const toggle = document.getElementById('gate-use-code');
    const isOcto = (opts.serverMode || currentServerMode) === 'octo';
    let bootstrapMode = Boolean(opts.needsBootstrap);
    // No saved Navidrome address: the code is the only way in, so the way back is not offered.
    const navidromeUnset = !isOcto && session.navidromeSet === false;
    let useCode = navidromeUnset;
    document.getElementById('gate-recovery-text').innerHTML = recoveryWords(isOcto ? { ...session, navidromeSet: true } : session);
    const form = document.getElementById('gate-form');
    const look = typeof window === 'undefined' ? null : window.OctoSignIn;
    const say = (words, field) => {
      if (look) look.say(err, words, field);
      else err.textContent = words;
      field?.focus();
    };
    const checking = words => {
      look?.busy(form, submit, words);
      toggle.disabled = Boolean(words);
    };
    const show = () => {
      const bootBox = document.getElementById('gate-bootstrap');
      const bootHint = document.getElementById('gate-boot-hint');
      const where = document.getElementById('gate-where');
      if (bootBox) bootBox.hidden = !bootstrapMode;
      if (bootHint) bootHint.hidden = !bootstrapMode;
      document.getElementById('gate-navidrome').hidden = bootstrapMode || useCode;
      document.getElementById('gate-recovery').hidden = bootstrapMode || !useCode;
      document.getElementById('gate-recovery-text').hidden = bootstrapMode || !useCode;
      if (toggle) toggle.hidden = bootstrapMode || navidromeUnset;
      if (title) {
        title.textContent = bootstrapMode || navidromeUnset ? "欢迎来到Soulcold" : useCode ? "恢复码" : "欢迎回来";
      }
      if (where) {
        where.hidden = !bootstrapMode && useCode;
        where.textContent = bootstrapMode
          ? "创建第一个管理员，即运行该服务器的账户。"
          : `通过 ${location.host} 登录仪表板`;
      }
      if (submit) submit.textContent = bootstrapMode ? "创建管理员" : "登录";
      if (desc) {
        desc.hidden = !bootstrapMode && useCode;
        desc.innerHTML = bootstrapMode
          ? "密码密封存储在你的配置文件夹中。"
          : isOcto
            ? "使用 Soulcold <strong> 管理员 </strong> 账户。"
            : "使用你的 Navidrome 管理员账户（你在 Navidrome 中创建的第一个账户）登录。 Soulcold 用 Navidrome 进行检查，并且从不保留密码。";
      }
      if (toggle) {
        toggle.textContent = useCode
          ? (isOcto ? "使用 Soulcold 登录" : "使用 Navidrome 登录")
          : "使用恢复代码";
      }
      (bootstrapMode ? bootUser : useCode ? code : user)?.focus();
    };
    if (app) app.inert = true;
    gate.hidden = false;
    if (typeof window !== 'undefined') {
      window.OctoSession?.show();
      window.OctoAdminQuickJump?.onGateChange?.(true);
    }
    say('');
    show();
    toggle.onclick = () => { useCode = !useCode; say(''); show(); };
    form.onsubmit = async event => {
      event.preventDefault();
      say('');
      let path;
      let payload;
      if (bootstrapMode) {
        const u = (bootUser?.value || '').trim();
        const p = bootPass?.value || '';
        const c = bootConfirm?.value || '';
        if (!u) { say("选择一个用户名。", bootUser); return; }
        if (p.length < 8) { say("密码至少需要 8 个字符。", bootPass); return; }
        if (p !== c) {
          bootConfirm.value = '';
          say("不一样。再次键入。", bootConfirm);
          return;
        }
        path = '/api/admin/accounts/bootstrap';
        payload = { username: u, displayName: (bootName?.value || '').trim() || null, password: p };
      } else if (useCode) {
        payload = { code: code.value.trim() };
        if (!payload.code) { say("输入恢复代码。", code); return; }
        path = '/api/admin/auth/recovery';
      } else {
        payload = { username: user.value.trim(), password: pass.value };
        if (!payload.username) { say("输入你的用户名。", user); return; }
        if (!payload.password) { say("输入你的密码。", pass); return; }
        path = '/api/admin/browse/auth';
      }
      checking(bootstrapMode ? "设置" : 'Checking');
      const r = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Octo-Admin': '1' },
        body: JSON.stringify(payload),
      }).catch(() => null);
      const data = r ? await r.json().catch(() => ({})) : {};
      if (!r?.ok) {
        checking('');
        const words = r ? serverWords(data, "无法登录。请稍后再试。") : NO_ANSWER;
        const refused = r?.status === 401 && !bootstrapMode;
        const badPassword = refused && !useCode && /username or password/i.test(words);
        const wrong = badPassword ? pass : refused && useCode ? code : null;
        if (wrong) wrong.value = '';
        say(badPassword ? "用户名或密码错误。" : words, wrong);
        return;
      }
      // A browser that refuses the cookie would loop back to this screen on every call; say why instead.
      const kept = await fetch('/api/admin/browse/session', { credentials: 'same-origin' }).then(x => x.json()).catch(() => ({}));
      checking('');
      if (!kept.signedIn) {
        say("已登录，但该浏览器没有保留登录信息。允许该地址的cookie，并每次通过相同的地址打开Soulcold。");
        return;
      }
      pass.value = '';
      code.value = '';
      if (bootPass) bootPass.value = '';
      if (bootConfirm) bootConfirm.value = '';
      gate.hidden = true;
      if (app) app.inert = false;
      if (typeof window !== 'undefined') window.OctoAdminQuickJump?.onGateChange?.(false);
      const signedName = typeof data.user === 'string' ? data.user : data.user?.username;
      showSignedIn(signedName || kept.user, data.recovery);
      gatePromise = null;
      // The first sign-in with the code, before any Navidrome address is saved, lands on Music
      // server (where the address goes), unless the person followed a link to somewhere else.
      resolve(!isOcto && useCode && data.navidromeSet === false);
    };
  }));
  return gatePromise;
}

// The admin user this browser is signed in as; null with the recovery code, which is nobody's.
let signedInAs = null;

// The mode this server started in, from the session and the status; null until one answers.
let startupMode = null;
// Where the web player is, as the server names it; on the dashboard's own port, the main port's.
let managePlayerUrl = '/player/';

// Whether a pane's per-item list lives in the web player (Octo mode).
function manageHidden(section) {
  return !!window.OctoServerMode?.manageHides?.(startupMode, section);
}

// Opens the web player at one of its views, in a new tab.
function openPlayerAt(route) {
  const href = window.OctoServerMode?.managePlayerHref?.(managePlayerUrl, route) || `/player/${route}`;
  window.open(href, '_blank', 'noopener');
}

// Asked once at load: already signed in, sign-in switched off, or the sign-in screen first.
async function ensureSignedIn() {
  const host = typeof window === 'undefined' ? {} : window;
  let body = {};
  try {
    body = await (host.OctoSession?.first
      ?? fetch('/api/admin/browse/session', { credentials: 'same-origin' }).then(reply => reply.json()));
  } catch { }
  lastSession = body;
  syncServerModeCopy(body.serverMode);
  startupMode = typeof body.startupMode === 'string' ? body.startupMode : null;
  if (typeof body.playerUrl === 'string' && body.playerUrl) managePlayerUrl = body.playerUrl;
  host.OctoServerMode?.applyManagePanes?.(document, startupMode);
  if (startupMode || body.serverMode) {
    host.OctoServerMode?.applyStatusMode?.(document, startupMode || body.serverMode);
  }
  host.OctoServerMode?.applyManageLinks?.(document, managePlayerUrl);
  document.getElementById('signin-off-banner').hidden = !body.signInOff;
  if (body.signedIn) {
    showSignedIn(body.user, body.recovery);
    host.OctoAdminQuickJump?.onGateChange?.(false);
    return;
  }
  if (body.signInOff) {
    host.OctoAdminQuickJump?.onGateChange?.(false);
    return;
  }
  const landOnMusicServer = await signInGate({ serverMode: body.serverMode, needsBootstrap: body.needsBootstrap });
  if (landOnMusicServer && (location.hash === '' || location.hash === '#status')) openTab('subsonic');
}
const ready = ensureSignedIn();

// Every icon is one symbol in icons.svg: Phosphor glyphs as i-name, brand marks as b-name. The
// sprite is put in the page itself, because a <use> pointing into another file cannot paint a
// brand's gradient in every browser. Until it arrives an icon is an empty box of the right size.
fetch('/admin/icons.svg')
  .then(r => (r.ok ? r.text() : ''))
  .then(svg => { if (svg) document.body.insertAdjacentHTML('afterbegin', svg); })
  .catch(() => {});

function icon(name, extraClass = '') {
  const cls = name.startsWith('b-') ? 'icon brand' : 'icon';
  return `<svg class="${cls}${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true"><use href="#${name}"/></svg>`;
}

// ────────────────────────────────────────────────────────────────
// Sidebar nav: tab switching
// ────────────────────────────────────────────────────────────────
const navItems = document.querySelectorAll('.sidebar-nav-item');
const panes    = document.querySelectorAll('section[data-pane]');
const sidebarNav = document.querySelector('.sidebar-nav');
let sidebarNavIndicator = null;
let sidebarIndicatorPlaced = false;
let lastNonMigrationTab = 'status';

function ensureSidebarIndicator() {
  if (!sidebarNav) return null;
  if (!sidebarNavIndicator) {
    sidebarNavIndicator = document.createElement('span');
    sidebarNavIndicator.className = 'sidebar-nav-indicator is-instant';
    sidebarNavIndicator.setAttribute('aria-hidden', 'true');
    sidebarNav.prepend(sidebarNavIndicator);
  }
  return sidebarNavIndicator;
}

function syncSidebarIndicator(instant = false) {
  if (!sidebarNav) return;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) {
    sidebarNav.classList.remove('has-indicator');
    if (sidebarNavIndicator) sidebarNavIndicator.style.opacity = '0';
    return;
  }
  const active = sidebarNav.querySelector('.sidebar-nav-item.active');
  if (!active || active.hidden || active.offsetHeight <= 0) {
    if (sidebarNavIndicator) sidebarNavIndicator.style.opacity = '0';
    sidebarNav.classList.remove('has-indicator');
    return;
  }
  const ind = ensureSidebarIndicator();
  if (!ind) return;
  const top = active.offsetParent === sidebarNav
    ? active.offsetTop
    : active.getBoundingClientRect().top - sidebarNav.getBoundingClientRect().top + sidebarNav.scrollTop;
  const h = active.offsetHeight;
  const skipTransition = instant || !sidebarIndicatorPlaced;
  if (skipTransition) {
    ind.classList.add('is-instant');
  } else {
    ind.classList.remove('is-instant');
  }
  ind.style.transform = `translateY(${Math.round(top)}px)`;
  ind.style.height = `${Math.round(h)}px`;
  ind.style.opacity = '1';
  sidebarNav.classList.add('has-indicator');
  if (skipTransition) {
    void ind.offsetHeight;
    ind.classList.remove('is-instant');
    sidebarIndicatorPlaced = true;
  }
}

window.addEventListener('resize', () => syncSidebarIndicator(true));

// On a phone the 56px top bar stays stuck to the top, and the full sidebar opens as a slide-over
// drawer. --strip-h keeps anchor jumps below the sticky top bar.
const mobileTopbar = document.getElementById('mobile-topbar');
const mobileNavToggle = document.getElementById('mobile-nav-toggle');
const mobileNavClose = document.getElementById('mobile-nav-close');
const mobileDrawerBackdrop = document.getElementById('mobile-drawer-backdrop');
const mobileTopbarTitle = document.getElementById('mobile-topbar-title');

function setMobileDrawer(open) {
  const isOpen = Boolean(open);
  document.body.classList.toggle('drawer-open', isOpen);
  if (mobileNavToggle) mobileNavToggle.setAttribute('aria-expanded', String(isOpen));
  if (mobileDrawerBackdrop) mobileDrawerBackdrop.hidden = !isOpen;
  if (isOpen) requestAnimationFrame(() => syncSidebarIndicator(true));
}
mobileNavToggle?.addEventListener('click', () => setMobileDrawer(!document.body.classList.contains('drawer-open')));
mobileNavClose?.addEventListener('click', () => setMobileDrawer(false));
mobileDrawerBackdrop?.addEventListener('click', () => setMobileDrawer(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('drawer-open')) {
    if (document.querySelector("#admin-cmd-palette:not([hidden]), #admin-work-popover:not([hidden]), .modal-backdrop:not([hidden])")) return;
    setMobileDrawer(false);
    mobileNavToggle?.focus();
  }
});

if (mobileTopbar && 'ResizeObserver' in window) {
  new ResizeObserver(() => {
    const h = mobileTopbar.offsetHeight || 56;
    document.documentElement.style.setProperty('--strip-h', `${h}px`);
  }).observe(mobileTopbar);
}

// Panes whose own page reads the part of the address after the pane's name (#crashes/<sig>).
// A pane listed here keeps that address when it opens and is told when it changes.
const paneRoutes = {
  crashes: spot => typeof routeCrashes === 'function' && routeCrashes(spot),
  libraryactions: spot => pageViews.route('libraryactions', spot),
  tags: spot => pageViews.route('tags', spot),
  raw: spot => pageViews.route('raw', spot),
};

// focus: true when the user chose the pane, so keyboard and screen-reader focus follows them
// to its heading instead of being left on a sidebar button that no longer describes the page.
function activateTab(name, { focus = false } = {}) {
  if (name !== 'migration' && name !== 'libscan' && typeof lastNonMigrationTab !== 'undefined') lastNonMigrationTab = name;
  let activeLabel = '';
  navItems.forEach(b => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    if (on) {
      b.setAttribute('aria-current', 'page');
      activeLabel = b.querySelector('span:not(.sidebar-nav-badge):not(.nav-flag):not(.sidebar-nav-icon)')?.textContent?.trim() || '';
    } else {
      b.removeAttribute('aria-current');
    }
  });
  if (typeof syncSidebarIndicator === 'function') syncSidebarIndicator(false);
  if (!activeLabel && name === 'libscan') activeLabel = "你的曲库";
  if (typeof mobileTopbarTitle !== 'undefined' && mobileTopbarTitle && activeLabel) {
    mobileTopbarTitle.textContent = activeLabel;
  }
  if (document.body?.classList?.contains('drawer-open') && typeof setMobileDrawer === 'function') {
    setMobileDrawer(false);
  }
  panes.forEach(p => p.classList.toggle('active', p.dataset.pane === name));
  if (typeof activityTick === 'function' && activityCards) activityTick();
  const keepsAddress = Object.hasOwn(paneRoutes, name) && location.hash.startsWith(`#${name}/`);
  if (location.hash !== `#${name}` && !keepsAddress) history.replaceState(null, '', `#${name}`);
  // A page split into views shows the view the address names, or the one last shown.
  if (typeof pageViews === 'object') pageViews.paneOpened(name);
  // Segmented thumbs can only be measured once their pane is visible.
  if (typeof syncSegments === 'function') syncSegments(false);
  // Panes that show live data reload whenever they are opened, so they are never stale.
  if (name === 'fetched' && typeof loadFetched === 'function') loadFetched();
  if ((name === 'status' || name === 'fetched') && typeof loadAmbient === 'function') loadAmbient();
  if (name === 'lossy' && typeof loadLossy === 'function') loadLossy();
  if (name === 'lossy' && typeof loadQualityUpgrade === 'function') loadQualityUpgrade();
  if (name === 'health' && typeof loadHealth === 'function') loadHealth();
  if (name === 'imports' && typeof loadImports === 'function') loadImports();
  if (name === 'radio' && typeof loadRadioStatus === 'function') loadRadioStatus();
  if (name === 'radio' && typeof loadMusicGraph === 'function') loadMusicGraph();
  if (name === 'radio' && typeof loadSonic === 'function') loadSonic();
  if (name === 'radio' && typeof loadRadioOutcomes === 'function') loadRadioOutcomes();
  if (name === 'lastfm' && typeof loadLastFmScrobbling === 'function') loadLastFmScrobbling();
  if (name === 'lastfm' && typeof loadLastFmAccount === 'function') loadLastFmAccount();
  if (name === 'mixes' && typeof loadRadioKeyState === 'function') loadRadioKeyState();
  if (name === 'search' && typeof loadOutsideMusicSource === 'function') loadOutsideMusicSource();
  if (name === 'listenbrainz' && typeof loadListenBrainzListeners === 'function') loadListenBrainzListeners();
  if (name === 'checks' && typeof loadAcoustIdLink === 'function') loadAcoustIdLink();
  if (name === 'about' && typeof loadUpdate === 'function') loadUpdate();
  if (name === 'backup' && typeof loadBackup === 'function') loadBackup();
  else if (typeof backupController !== 'undefined') backupController?.syncGlobalBanner();
  if (name === 'users' && typeof loadUsers === 'function') loadUsers();
  if (name === 'users' && typeof loadUsersCaps === 'function') loadUsersCaps();
  if (name === 'smartplaylists' && typeof loadSmartPlaylists === 'function') loadSmartPlaylists();
  if (name === 'migration' && typeof ensureMigrationController === 'function') {
    const mig = ensureMigrationController();
    mig?.hub?.refresh?.();
    mig?.syncFocusMode?.();
  } else {
    document.body?.classList?.remove?.('mig-focused');
    if (typeof migrationController !== 'undefined' && migrationController) {
      migrationController.syncFocusMode?.();
    }
  }
  if (name === 'libscan' && typeof ensureLibScan === 'function') ensureLibScan()?.shown();
  else if (typeof libScanController !== 'undefined' && libScanController) libScanController.hidden();
  if (name === 'soulseek' && typeof refreshStatus === 'function') refreshStatus();
  if (name === 'soulseek' && typeof loadSharing === 'function') loadSharing();
  if (name === 'family' && typeof loadFamily === 'function') loadFamily();
  if (name === 'downloads' && typeof loadPrefetch === 'function') loadPrefetch();
  if (name === 'spotiflac' && typeof refreshStatus === 'function') refreshStatus();
  if (name === 'spotiflac' && typeof syncAsianScriptsHold === 'function') syncAsianScriptsHold();
  if (name === 'spotiflac' && typeof loadMornyeNow === 'function') loadMornyeNow();
  if (name === 'lidarr' && typeof refreshStatus === 'function') refreshStatus();
  if (typeof showListening === 'function') showListening(name === 'listening');
  if (typeof showCrashes === 'function') showCrashes(name === 'crashes');
  if (focus) {
    window.scrollTo({ top: 0 });
    const exitFocusBtn = name === 'migration' && document.body?.classList?.contains?.('mig-focused')
      ? document.getElementById('mig-exit-focus-btn')
      : null;
    if (exitFocusBtn) {
      exitFocusBtn.focus({ preventScroll: true });
    } else {
      const heading = document.querySelector(`section[data-pane="${name}"] h1`);
      if (heading) {
        heading.setAttribute('tabindex', '-1');
        heading.focus({ preventScroll: true });
      }
    }
  }
}

// ── Tabs
// An old address (a pane, or pane/spot) mapped to where that page or control lives now.
const TAB_MOVES = {
  sources: 'raw/values',
  'status/public-address': 'subsonic/public-address',
  'subsonic/move-to-octo-hub': 'migration',
};

// What a pane id or a spot may be before it reaches a selector.
const TAB_WORD = /^[\w-]+$/;

function splitTab(address) {
  const slash = address.indexOf('/');
  return slash < 0 ? [address, ''] : [address.slice(0, slash), address.slice(slash + 1)];
}

// An address (#pane, #pane/spot, #tab=pane/spot, with or without the #) to the pane to open and
// the spot to show on it, or null when it names no pane. Old addresses hop through TAB_MOVES (at
// most 4 hops). A spot that is a data-spot on another pane moves the address to that pane. A pane
// in paneRoutes keeps its spot as written, because its own page reads it (a crash signature, a
// view); on any other pane a spot that is no data-spot is dropped.
function resolveTab(address) {
  const text = String(address ?? '').replace(/^#/, '').replace(/^tab=/, '');
  let [pane, spot] = splitTab(text);
  for (let hops = 0; ; hops++) {
    const whole = spot ? `${pane}/${spot}` : '';
    let target = null;
    let keepsSpot = false;
    if (whole && Object.hasOwn(TAB_MOVES, whole)) target = TAB_MOVES[whole];
    else if (Object.hasOwn(TAB_MOVES, pane)) { target = TAB_MOVES[pane]; keepsSpot = true; }
    if (target === null) break;
    if (hops === 4) return null;
    const [movedPane, movedSpot] = splitTab(target);
    pane = movedPane;
    spot = movedSpot || (keepsSpot ? spot : '');
  }
  if (!TAB_WORD.test(pane) || !document.querySelector(`section[data-pane="${pane}"]`)) return null;
  if (!spot) return { pane, spot: null };
  const place = TAB_WORD.test(spot) ? document.querySelector(`[data-spot="${spot}"]`) : null;
  if (place) return { pane: place.closest('section[data-pane]')?.dataset.pane ?? pane, spot };
  return { pane, spot: Object.hasOwn(paneRoutes, pane) ? spot : null };
}

// A pane change is a history entry, so Back returns to the previous pane. Every caller that is
// handed an address (a link, a card, a sidebar row) goes through here, so an address that names
// no pane does nothing.
function openTab(address) {
  const found = resolveTab(address);
  if (!found) return;
  const { pane, spot } = found;
  const target = spot ? `#${pane}/${spot}` : `#${pane}`;
  if (location.hash !== target) history.pushState(null, '', target);
  activateTab(pane, { focus: !spot });
  if (spot && !Object.hasOwn(paneRoutes, pane)) showSpot(spot);
}

// Back/forward, and a typed or linked #pane. Both events can fire for one change, and
// activating the active pane again is harmless. An old address is replaced by where its page
// lives now, in one replaceState; an address that names no pane falls back to Status; an empty
// address opens Status and leaves the address alone.
function followHash() {
  const address = location.hash;
  const { pane, spot } = resolveTab(address) ?? { pane: 'status', spot: null };
  const route = Object.hasOwn(paneRoutes, pane) ? paneRoutes[pane] : null;
  const canonical = route && spot ? `#${pane}/${spot}` : `#${pane}`;
  if (address && address !== canonical) history.replaceState(null, '', canonical);
  const section = document.querySelector(`section[data-pane="${pane}"]`);
  if (!section) return;
  if (!section.classList.contains('active')) activateTab(pane);
  else if (route) route(spot);
  if (spot && !route) showSpot(spot);
}
// ── end Tabs

navItems.forEach(btn => btn.addEventListener('click', () => openTab(btn.dataset.tab)));

// ── Folds
// A fold is a <details>. Code opens or closes one only while the person has left it alone: a
// fold they toggled carries data-user-toggled and code stops touching it. Browsers report every
// change of a fold with a queued `toggle` event, so each open or close made here is remembered in
// codeOpens, and the one toggle listener below skips an event for a fold found there.
const codeOpens = new WeakSet();

// The spot a Health link named before the report was drawn. showSpot sets it; renderHealth shows
// the spot once after its first draw and clears it, and loadHealth clears it when the load fails.
let healthPendingSpot = null;

// Opens a closed fold when shouldOpen is true. Never closes one.
function openFoldOnce(details, shouldOpen) {
  if (!details || !shouldOpen || details.open || 'userToggled' in details.dataset) return;
  codeOpens.add(details);
  details.open = true;
}

// Closes an open fold the person has not toggled.
function closeFoldOnce(details) {
  if (!details || !details.open || 'userToggled' in details.dataset) return;
  codeOpens.add(details);
  details.open = false;
}

document.addEventListener('toggle', event => {
  const fold = event.target;
  if (!fold || fold.tagName !== 'DETAILS') return;
  if (codeOpens.delete(fold)) return;
  fold.dataset.userToggled = '1';
}, true);

// #pane/spot scrolls to one control on the pane and puts the keyboard on it:
// #status/public-address is the outside address the Family page links to. Following a link is
// asking to see the control, so every closed fold around it opens, even one the person closed.
function showSpot(spot) {
  const place = document.querySelector(`[data-spot="${spot}"]`);
  if (!place) return;
  if (place.closest('section[data-pane="health"]') && !healthReport) healthPendingSpot = spot;
  for (let fold = place.closest('details'); fold; fold = fold.parentElement?.closest('details')) {
    if (fold.open) continue;
    codeOpens.add(fold);
    fold.open = true;
  }
  requestAnimationFrame(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    place.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    place.querySelector('input, select, button')?.focus({ preventScroll: true });
  });
}
// ── end Folds
window.addEventListener('popstate', followHash);
window.addEventListener('hashchange', followHash);
// The #pane in the address on load is honoured at Boot, once every pane's loader exists.

// ── Page views
// A page split into views (Library actions, Tags & genres, Settings file) shows one view at a
// time under its row of view buttons. The address names the view (#tags/library), so a link,
// Back and a reload land on it, and each pane remembers the view it last showed.
// A page that shows a job on one of its views: the job's activity card hides only while that
// view is on screen, and the card's Open goes to it.
const ACTIVITY_PAGE_VIEW = { tags: 'library', libraryactions: 'checks' };
const viewMemory = new Map();
const viewHooks = new Map();

function viewBar(pane) {
  return document.querySelector(`.page-views[data-views="${pane}"]`);
}

function viewPanels(pane) {
  return Array.from(document.querySelectorAll(`section[data-pane="${pane}"] .page-view[data-view]`));
}

function shownView(pane) {
  return viewPanels(pane).find(panel => !panel.hidden)?.dataset.view ?? null;
}

// Shows one view of a pane and returns true, or returns false when the pane has no such view.
// The view's hooks run on every show, also when it was already the shown view, so a view of
// live data reloads each time it is opened.
function showView(pane, id, { address = true } = {}) {
  const panels = viewPanels(pane);
  if (!id || !panels.some(panel => panel.dataset.view === id)) return false;
  panels.forEach(panel => { panel.hidden = panel.dataset.view !== id; });
  viewBar(pane)?.querySelectorAll('[data-view-tab]').forEach(tab => {
    const on = tab.dataset.viewTab === id;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
  });
  viewMemory.set(pane, id);
  if (address && location.hash !== `#${pane}/${id}`) history.replaceState(null, '', `#${pane}/${id}`);
  // Segmented thumbs can only be measured once their view is visible.
  if (typeof syncSegments === 'function') syncSegments(false);
  for (const hook of viewHooks.get(`${pane}/${id}`) ?? []) {
    try {
      const done = hook();
      if (done && typeof done.catch === 'function') done.catch(error => console.warn(error));
    } catch (error) {
      console.warn(error);
    }
  }
  if (typeof activityTick === 'function' && activityCards) activityTick();
  return true;
}

function onViewShow(pane, id, fn) {
  const key = `${pane}/${id}`;
  if (!viewHooks.has(key)) viewHooks.set(key, []);
  viewHooks.get(key).push(fn);
}

const pageViews = {
  // When a pane opens, the part of the address after #pane/ picks its view.
  paneOpened(pane) {
    const prefix = `#${pane}/`;
    pageViews.route(pane, location.hash.startsWith(prefix) ? location.hash.slice(prefix.length) : null);
  },
  // A view id shows that view. A spot inside one of the views shows that view, then the spot,
  // and the address keeps the spot. Anything else shows the view last shown, else the first.
  route(pane, spot) {
    const panels = viewPanels(pane);
    if (!viewBar(pane) || !panels.length) return;
    if (spot && showView(pane, spot)) return;
    const holder = spot && /^[a-z0-9-]+$/.test(spot)
      ? panels.find(panel => panel.querySelector(`[data-spot="${spot}"]`))
      : null;
    if (holder) {
      showView(pane, holder.dataset.view, { address: false });
      showSpot(spot);
      return;
    }
    if (!showView(pane, viewMemory.get(pane))) showView(pane, panels[0].dataset.view);
  },
  current: shownView,
  onShow: onViewShow,
};

// What a button inside a view did: said beside the button, or in a toast when its view was left
// before the answer came.
function noteOrToast(button, text, kind = 'ok') {
  if (text && button?.closest('[hidden]')) toast(text, kind === 'error' ? 'error' : 'ok');
  else note(button, text, kind);
}

document.addEventListener('click', event => {
  const tab = event.target.closest?.('.page-views [data-view-tab]');
  if (tab) {
    showView(tab.closest('.page-views').dataset.views, tab.dataset.viewTab);
    return;
  }
  // A link to a control on the page already open: the address may already say where it goes, so
  // no hashchange comes. It shows the control's view, then scrolls to the control and puts the
  // keyboard on it.
  const link = event.target.closest?.('a[data-focus-to]');
  const href = link?.getAttribute('href') ?? '';
  const [pane, spot = null] = href.slice(1).split('/');
  if (!link || !href.startsWith('#') || !document.querySelector(`section[data-pane="${pane}"].active`)) return;
  event.preventDefault();
  if (location.hash !== href) history.replaceState(null, '', href);
  pageViews.route(pane, spot);
  const target = document.getElementById(link.dataset.focusTo);
  if (!target) return;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  target.focus({ preventScroll: true });
});

// Left and Right move along the view buttons and wrap; Home and End go to the first and the
// last. The view follows the keyboard, as tabs do.
document.addEventListener('keydown', event => {
  const tab = event.target.closest?.('.page-views [data-view-tab]');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const bar = tab.closest('.page-views');
  const tabs = Array.from(bar.querySelectorAll('[data-view-tab]'));
  const at = tabs.indexOf(tab);
  const next = event.key === 'Home' ? tabs[0]
    : event.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(at + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  event.preventDefault();
  showView(bar.dataset.views, next.dataset.viewTab);
  next.focus();
});
// ── end Page views

// ────────────────────────────────────────────────────────────────
// Activity: live progress of Octo's background work
// ────────────────────────────────────────────────────────────────
// One card per job (a re-tag, a covers or lyrics run, better copies, hearted downloads, an
// import's downloads, a duplicate scan, an slskd rescan, Navidrome's scan), updated in place from
// GET /api/admin/activity, on whatever page is open. A card never repeats: a job is one card
// for as long as it runs, then says how it ended and goes. The page that shows a job in full
// hides its card, and is refreshed when that job starts or ends, so it is never left stale.
// Asked every 2.5 s while something runs, every 20 s otherwise, and not while the tab is hidden.
const ACTIVITY_FAST = 2500;
const ACTIVITY_IDLE = 20000;
const ACTIVITY_LINGER = 6000;   // a finished card stays this long; a failed one until dismissed
// Navidrome rescans for a few seconds after every download; only a longer scan earns a card.
const ACTIVITY_SCAN_GRACE = 5000;
const activityCards = document.getElementById('activity-cards');
const activitySay = document.getElementById('activity-say');
const activityOpenedAt = Date.now();
const activitySeen = new Map();      // key -> { id, state, firstRunningAt, json }
const activityShownEnd = new Set();  // finished item ids already shown
const activityDismissed = new Map(); // key -> item id dismissed
let activityTimer = null;
let activityFastUntil = 0;

// What reloads a page when its job starts or ends.
const ACTIVITY_PAGE_REFRESH = {
  status: () => typeof ownLibraryCard === 'function' && ownLibraryCard()?.refresh(),
  tags: () => {
    if (typeof loadGenreBackfill === 'function') loadGenreBackfill();
    if (typeof loadTidy === 'function') loadTidy();
  },
  covers: () => typeof loadCoverUpgrade === 'function' && loadCoverUpgrade(),
  lyrics: () => typeof loadLyricsLibrary === 'function' && loadLyricsLibrary(),
  lossy: () => typeof loadUpgrades === 'function' && loadUpgrades(),
  health: () => typeof loadHealth === 'function' && loadHealth(),
  fetched: () => typeof loadFetched === 'function' && loadFetched(),
  imports: () => typeof loadImports === 'function' && loadImports(),
  soulseek: () => typeof loadSharing === 'function' && loadSharing(),
};

// One card per job kind, so a run that becomes the next run, or a running batch that becomes
// "Added 3 songs", stays the same card. An import's downloads are one job.
function activityKey(item) {
  return item.kind === 'imports' ? item.id.split(':').slice(0, 2).join(':') : item.kind;
}

// A job's card hides while the page that shows the job in full is on screen: the page open and,
// for a page split into views, the view that holds the job (ACTIVITY_PAGE_VIEW) shown. A page
// that has no view row yet counts as open on any view.
function activityPageOpen(page) {
  const pane = resolveTab(page)?.pane;
  if (!pane) return false;
  const open = document.querySelector(`section[data-pane="${pane}"]`)?.classList.contains('active') ?? false;
  const view = Object.hasOwn(ACTIVITY_PAGE_VIEW, pane) ? ACTIVITY_PAGE_VIEW[pane] : null;
  return open && (!view || !viewPanels(pane).length || shownView(pane) === view);
}

// Where a card's Open goes: the page, and for a page split into views, the view that holds the job.
function activityOpenAddress(page) {
  return Object.hasOwn(ACTIVITY_PAGE_VIEW, page) ? `${page}/${ACTIVITY_PAGE_VIEW[page]}` : page;
}

// The card's mark is the icon its page has in the sidebar, so a card reads as that page.
function activityIcon(item) {
  if (item.kind === 'scan') {
    if (item.id === 'octo-scan' || String(startupMode || '').toLowerCase() === 'octo') {
      return "<img src=\"/Assets/octo_logo.png\" alt=\"\" class=\"icon brand octo-mode-icon\" />";
    }
    return icon('b-navidrome');
  }
  if (item.kind === 'gate') return icon('i-hard-drives');
  const pane = resolveTab(item.page)?.pane;
  const row = pane ? `.sidebar-nav-item[data-tab="${pane}"]` : null;
  if (row && document.querySelector(`${row} .octo-mode-icon`)) {
    return "<img src=\"/Assets/octo_logo.png\" alt=\"\" class=\"icon brand octo-mode-icon\" />";
  }
  const use = row ? document.querySelector(`${row} use`) : null;
  return icon(use?.getAttribute('href')?.replace('#', '') || 'i-pulse');
}

function activityFraction(item) {
  if (typeof item.fraction === 'number') return Math.max(0, Math.min(1, item.fraction));
  if (item.total > 0 && typeof item.done === 'number') return Math.max(0, Math.min(1, item.done / item.total));
  return null;
}

function activityLeft(item, fraction) {
  if (item.state !== 'running' || fraction === null || fraction < 0.04 || !item.startedUtc) return '';
  const elapsed = (Date.now() - Date.parse(item.startedUtc)) / 1000;
  if (!(elapsed > 15)) return '';
  const left = elapsed * (1 - fraction) / fraction;
  if (left < 45) return "还剩不到一分钟";
  if (left < 3600) return `还剩大约 ${Math.round(left / 60)} 分钟`;
  return `还剩大约 ${Math.round(left / 3600)} 小时`;
}

function activityLine(item) {
  const fraction = activityFraction(item);
  const parts = [];
  if (item.state === 'running' && item.total > 0 && typeof item.done === 'number')
    parts.push(`${item.total.toLocaleString()}${item.unit ? ' ' + item.unit : ''} 的 ${item.done.toLocaleString()}`);
  else if (item.state === 'running' && typeof item.done === 'number' && item.unit)
    parts.push(`${item.done.toLocaleString()} ${item.unit}`);
  if (item.detail) parts.push(item.detail);
  else if (item.state === 'failed' && item.error) parts.push(item.error);
  const left = activityLeft(item, fraction);
  if (left) parts.push(left);
  return parts.join(' · ');
}

function activityIsActive(state) {
  return state === 'running' || state === 'waiting';
}

function activityCardHtml(item) {
  const fraction = activityFraction(item);
  const running = item.state === 'running';
  const mark = item.state === 'done' ? icon('i-check-circle')
    : item.state === 'failed' ? icon('i-warning-circle')
    : activityIcon(item);
  const bar = !running ? ''
    : fraction === null
      ? "<div class=\"act-bar indeterminate\" aria-hidden=\"true\"><span></span></div>"
      : `<div class="act-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(fraction * 100)}"><span style="width:${(fraction * 100).toFixed(1)}%"></span></div>`;
  const pct = running && fraction !== null ? `<span class="act-pct">${Math.round(fraction * 100)}%</span>` : '';
  const opensPlayer = !!window.OctoServerMode?.activityPlayerRoute?.(startupMode, resolveTab(item.page)?.pane);
  return `<button type="button" class="act-body" data-act-open="${escapeHtml(activityOpenAddress(item.page))}" aria-label="${escapeHtml(item.title)}. ${opensPlayer ? "在网络播放器中打开它。" : "打开它的页面。"}">
      <span class="act-mark">${mark}</span>
      <span class="act-text"><span class="act-title">${escapeHtml(item.title)}</span><span class="act-line">${escapeHtml(activityLine(item))}</span></span>
      ${pct}
    </button>
    <button type="button" class="act-close" data-act-close aria-label="忽略"><svg class="icon" aria-hidden="true"><use href="#i-x"/></svg></button>
    ${bar}`;
}

function activityRemove(key) {
  const el = activityCards?.querySelector(`[data-act-key="${CSS.escape(key)}"]`);
  if (!el) return;
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 220);
}

function renderActivity(items) {
  window.OctoAdminQuickJump?.updateActivity?.(items);
  if (!activityCards) return;
  const now = Date.now();
  const live = new Set();

  for (const item of items) {
    const key = activityKey(item);
    const seen = activitySeen.get(key);
    const active = activityIsActive(item.state);
    const json = JSON.stringify(item);
    const changedState = !seen || seen.id !== item.id || seen.state !== item.state;

    // The page that shows this job in full is refreshed when it starts or ends.
    if (changedState && activityPageOpen(item.page)) ACTIVITY_PAGE_REFRESH[resolveTab(item.page)?.pane]?.();

    activitySeen.set(key, {
      id: item.id,
      state: item.state,
      firstRunningAt: active ? (activityIsActive(seen?.state) && seen.id === item.id ? seen.firstRunningAt : now) : seen?.firstRunningAt,
      sawRunning: active || (seen?.sawRunning ?? false),
      page: item.page,
      json,
    });

    // A finished job earns a card once, and only if this page saw it run or it ended after the
    // page was opened; a job that ended before you came is not news.
    if (!active) {
      const finished = item.finishedUtc ? Date.parse(item.finishedUtc) : NaN;
      const fresh = (seen?.sawRunning ?? false) || (Number.isFinite(finished) && finished >= activityOpenedAt);
      if (!fresh || activityShownEnd.has(item.id)) continue;
    }
    if (item.state === 'running' && item.kind === 'scan' && now - activitySeen.get(key).firstRunningAt < ACTIVITY_SCAN_GRACE) continue;
    if (activityDismissed.get(key) === item.id) continue;
    if (activityPageOpen(item.page)) continue;

    live.add(key);
    let el = activityCards.querySelector(`[data-act-key="${CSS.escape(key)}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'act';
      el.dataset.actKey = key;
      activityCards.appendChild(el);
    }
    if (el.dataset.json !== json) {
      el.dataset.json = json;
      el.dataset.state = item.state;
      el.dataset.itemId = item.id;
      el.innerHTML = activityCardHtml(item);
    }
    if (!active && !activityShownEnd.has(item.id)) {
      activityShownEnd.add(item.id);
      if (activitySay) activitySay.textContent = `${item.title}. ${activityLine(item)}`;
      if (item.state !== 'failed') setTimeout(() => {
        if (activityCards.querySelector(`[data-act-key="${CSS.escape(key)}"]`)?.dataset.itemId === item.id) activityRemove(key);
      }, ACTIVITY_LINGER);
    }
  }

  // A job that is no longer listed: its card goes, unless it is showing how it ended.
  for (const el of [...activityCards.children]) {
    if (live.has(el.dataset.actKey)) continue;
    if (!activityIsActive(el.dataset.state) && !el.classList.contains('leaving')) continue;
    activityRemove(el.dataset.actKey);
  }
  for (const [key, seen] of activitySeen) {
    if (items.some(item => activityKey(item) === key)) continue;
    // Gone from the list: whatever it was is over. A page showing it catches up once.
    activitySeen.delete(key);
    activityDismissed.delete(key);
    if (seen.page && activityPageOpen(seen.page)) ACTIVITY_PAGE_REFRESH[resolveTab(seen.page)?.pane]?.();
  }
}

async function activityTick() {
  clearTimeout(activityTimer);
  activityTimer = null;
  let items = [];
  try {
    const r = await api('/api/admin/activity', { cache: 'no-store' });
    if (r.ok) items = (await r.json()).items || [];
  } catch { /* Octo away: the status cards say so */ }
  renderActivity(items);
  if (document.hidden) return;
  const busy = items.some(item => activityIsActive(item.state)) || Date.now() < activityFastUntil;
  activityTimer = setTimeout(activityTick, busy ? ACTIVITY_FAST : ACTIVITY_IDLE);
}

// Something may have just started: look again in a moment, and keep looking quickly a while.
function activityKick() {
  activityFastUntil = Date.now() + 20000;
  clearTimeout(activityTimer);
  activityTimer = setTimeout(activityTick, 700);
}

activityCards?.addEventListener('click', e => {
  const close = e.target.closest('[data-act-close]');
  const card = e.target.closest('.act');
  if (!card) return;
  if (close) {
    activityDismissed.set(card.dataset.actKey, card.dataset.itemId);
    activityRemove(card.dataset.actKey);
    return;
  }
  const page = e.target.closest('[data-act-open]')?.dataset.actOpen;
  const playerRoute = page ? window.OctoServerMode?.activityPlayerRoute?.(startupMode, resolveTab(page)?.pane) : null;
  if (playerRoute) {
    openPlayerAt(playerRoute);
    activityRemove(card.dataset.actKey);
    return;
  }
  if (page && resolveTab(page)) {
    openTab(page);
    activityRemove(card.dataset.actKey);
  }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) activityTick(); });

// ────────────────────────────────────────────────────────────────
// Toast helper
// ────────────────────────────────────────────────────────────────
const toastEl = document.getElementById('toast');
let toastTimer = null;
const srAlert = document.getElementById('sr-alert');
const TOAST_BRAND_MAP = {
  octo: { img: '/Assets/octo_logo.png' },
  navidrome: { symbol: 'b-navidrome' },
  plex: { symbol: 'b-mig-plex' },
  jellyfin: { symbol: 'b-mig-jellyfin' },
  emby: { symbol: 'b-mig-emby' },
  opensubsonic: { symbol: 'b-mig-opensubsonic' },
  spotify: { symbol: 'b-svc-spotify' },
  apple_music: { symbol: 'b-svc-apple-music' },
  youtube_music: { symbol: 'b-svc-youtube-music' },
  tidal: { symbol: 'b-svc-tidal' },
  qobuz: { symbol: 'b-svc-qobuz' },
  lastfm: { symbol: 'b-lastfm' },
  listenbrainz: { symbol: 'b-listenbrainz' },
  playlist_files: { symbol: 'b-mig-playlist-files' },
  slskd: { symbol: 'b-slskd' },
  lidarr: { symbol: 'b-lidarr' },
};

function renderToastBrand(opts) {
  if (!opts || typeof opts !== 'object') return '';
  if (opts.iconUrl) {
    return `<span class="toast-brand" aria-hidden="true"><img src="${esc(opts.iconUrl)}" alt="" class="toast-brand-img" /></span>`;
  }
  if (opts.iconSymbol && /^[a-z0-9-]+$/i.test(opts.iconSymbol)) {
    return `<span class="toast-brand" aria-hidden="true"><svg class="toast-brand-svg"><use href="#${esc(opts.iconSymbol)}"/></svg></span>`;
  }
  const entry = opts.source ? TOAST_BRAND_MAP[String(opts.source).toLowerCase()] : null;
  if (!entry) return '';
  if (entry.img) {
    return `<span class="toast-brand" aria-hidden="true"><img src="${esc(entry.img)}" alt="" class="toast-brand-img" /></span>`;
  }
  return `<span class="toast-brand" aria-hidden="true"><svg class="toast-brand-svg"><use href="#${esc(entry.symbol)}"/></svg></span>`;
}

function toast(msg, kindOrOpts = 'ok') {
  const isOpts = typeof kindOrOpts === 'object' && kindOrOpts !== null;
  const opts = typeof msg === 'object' && msg !== null ? msg : (isOpts ? kindOrOpts : {});
  const title = typeof msg === 'object' && msg !== null ? String(msg.title || msg.message || '') : String(msg || '');
  const detail = opts.detail ? String(opts.detail) : '';
  const rawKind = isOpts ? (opts.tone || opts.kind || 'ok') : (typeof msg === 'object' && msg !== null ? (msg.tone || msg.kind || 'ok') : kindOrOpts);
  const tone = rawKind === 'err' ? 'error' : rawKind;
  const brandHtml = renderToastBrand(opts);
  toastEl.innerHTML = `${brandHtml}<span class="toast-copy"><span class="toast-title">${esc(title)}</span>${detail ? `<span class="toast-detail">${esc(detail)}</span>` : ''}</span>`;
  toastEl.className = `show ${tone}${brandHtml ? ' has-brand' : ''}`;
  clearTimeout(toastTimer);
  // An error stays long enough to read, and is also put in an assertive region: changing the
  // polite toast's role on the fly is not reliably announced.
  toastTimer = setTimeout(() => { toastEl.className = ''; }, tone === 'error' ? 8000 : 3800);
  if (tone === 'error' && srAlert) {
    srAlert.textContent = '';
    setTimeout(() => { srAlert.textContent = detail ? `${title} ${detail}` : title; }, 50);
  }
}
toastEl.addEventListener('click', () => { toastEl.className = ''; });

function announceError(message) {
  if (!srAlert) return;
  srAlert.textContent = '';
  setTimeout(() => { srAlert.textContent = message; }, 50);
}

// The toast is for news from elsewhere, like Octo coming back after a restart. What a button did
// is said beside that button, where the eye already is, and stays until the next thing happens
// there. An error is also put in the assertive region, so a screen reader hears it.
const noteTimers = new WeakMap();
function note(anchor, message, kind = 'ok') {
  if (!anchor) return;
  let holder = anchor.nextElementSibling?.classList.contains('inline-note') ? anchor.nextElementSibling : null;
  if (!holder) {
    holder = document.createElement('span');
    holder.className = 'inline-note';
    holder.setAttribute('role', 'status');
    anchor.after(holder);
  }
  clearTimeout(noteTimers.get(holder));
  if (!message) { holder.hidden = true; return; }
  const glyph = { ok: 'i-check-circle-fill', error: 'i-x-circle-fill', info: 'i-info-fill', busy: 'i-circle-notch' }[kind] ?? 'i-info-fill';
  holder.className = `inline-note ${kind}`;
  holder.innerHTML = `${icon(glyph)}<span>${esc(message)}</span>`;
  holder.hidden = false;
  if (kind === 'error') announceError(message);
  // Good news fades after a while; a problem stays until it is dealt with.
  if (kind === 'ok') noteTimers.set(holder, setTimeout(() => { holder.hidden = true; }, 8000));
}

// Loading, empty and failed lists all look the same everywhere: an icon and a sentence.
function stateBlock(kind, message) {
  const glyph = { loading: 'i-circle-notch', empty: 'i-circle-dashed', error: 'i-warning-circle' }[kind] ?? 'i-info';
  return `<div class="state state-${kind}"${kind === 'error' ? ' role="alert"' : ''}>${icon(glyph)}<span>${esc(message)}</span></div>`;
}

// ────────────────────────────────────────────────────────────────
// Status grid + sidebar badge
// ────────────────────────────────────────────────────────────────
const statusBadge      = document.querySelector('[data-status-badge]');
const statusLastChecked = document.getElementById('status-last-checked');

// Reads are numbered: a read draws only when it started after the last one that drew, so a slow
// poll never paints over a newer answer and an old failure never marks the cards down after a
// newer success.
let statusReadSeq = 0;
let statusDrawnSeq = 0;
// Whether the cards now show a failed read.
let statusShowsFailure = false;
// The version the page saw on its first drawn read. A later read that differs means Octo was
// updated while this page stayed open.
let pageVersion = null;
let statusScanTimer = null;
let statusRefreshInFlight = false;
let lastStatusScanning = false;

function clearStatusScanTimer() {
  if (statusScanTimer !== null) {
    clearTimeout(statusScanTimer);
    statusScanTimer = null;
  }
}

function syncStatusScanPolling(scanning) {
  clearStatusScanTimer();
  if (!scanning || document.hidden) return;
  statusScanTimer = setTimeout(() => {
    statusScanTimer = null;
    if (!document.hidden && !statusRefreshInFlight) {
      refreshStatus();
    }
  }, 2500);
}

async function refreshStatus() {
  clearStatusScanTimer();
  statusRefreshInFlight = true;
  const mine = ++statusReadSeq;
  const fallback = "无法读取 Soulcold 的状态。尝试刷新。";
  let data = null;
  let words = null;
  try {
    const r = await api('/api/admin/status');
    if (!r.ok) throw await failure(r, fallback);
    data = await r.json();
    if (typeof refreshOwnLibraryStatus === 'function') await refreshOwnLibraryStatus();
  } catch (error) {
    words = failureWords(error, fallback);
  } finally {
    statusRefreshInFlight = false;
  }
  if (words === '' || mine <= statusDrawnSeq) return;
  statusDrawnSeq = mine;
  if (words !== null) {
    lastStatusScanning = false;
    drawStatusFailure(words);
    return;
  }
  try {
    lastStatus = data;
    if (typeof data.startupMode === 'string' && data.startupMode !== startupMode) {
      startupMode = data.startupMode;
      globalThis.OctoServerMode?.applyManagePanes?.(document, startupMode);
      if (typeof syncDependents === 'function') syncDependents();
    }
    if (typeof data.playerUrl === 'string' && data.playerUrl) managePlayerUrl = data.playerUrl;
    globalThis.OctoServerMode?.applyManageLinks?.(document, managePlayerUrl);
    if (typeof renderRestartPending === 'function') renderRestartPending();
    if (data.serverMode) {
      syncServerModeCopy(data.serverMode);
    }
    if (data.startupMode || data.serverMode) {
      globalThis.OctoServerMode?.applyStatusMode(document, data.startupMode || data.serverMode);
    }
    drawStatus(data);
    globalThis.OctoLaunchpad?.apply?.(document, data, currentSettings, { onOpenTab: openTab, playerUrl: managePlayerUrl });
    globalThis.OctoAdminQuickJump?.updateStatus?.(data, currentSettings);
    const isScanning = Boolean(data?.library?.scanning || data?.musicBackend?.scanning);
    if (isScanning && !lastStatusScanning && typeof activityKick === 'function') {
      activityKick();
    }
    lastStatusScanning = isScanning;
    syncStatusScanPolling(isScanning);
  } catch (error) {
    drawStatusFailure(failureWords(error, fallback));
  }
}

// The sidebar badge counts the probes that are not ok, and Octo's own library when its card asks
// for attention, or the setup steps still missing when those are more. A service nobody set up
// reports ok, so it never counts here.
function updateStatusBadge(data, ownStatus) {
  if (!data) return;
  const all = [data.octo, ...Object.values(data.services || {})];
  const ownBad = globalThis.OctoOwnLibrary?.needsAttention?.(ownStatus) ? 1 : 0;
  const navWarn = data.services?.navidrome?.warning === true ? 1 : 0;
  const requiredWarn = Array.isArray(data.setup?.rows)
    ? data.setup.rows.filter(r => r.required && r.state === 'warn').length
    : navWarn;
  const badCount = Math.max(
    all.filter(s => !s?.ok).length + ownBad + navWarn,
    (Number(data.setup?.summary?.missing) || 0) + requiredWarn,
  );
  setStatusBadge(badCount > 0 ? String(badCount) : '',
    `${badCount}服务${badCount === 1 ? '' : 's'}需要${badCount === 1 ? 's' : ''}关注`);
}

// Every card says the same thing when Octo cannot be read: the words, no button.
function drawStatusFailure(words) {
  clearStatusScanTimer();
  statusShowsFailure = true;
  document.querySelectorAll('.status-card').forEach(card => {
    card.classList.add('bad');
    card.classList.remove('off', 'warn');
    const dot = card.querySelector('.status-dot');
    const body = card.querySelector('.status-card-body');
    const state = card.querySelector('.status-card-state');
    const action = card.querySelector('.status-card-action');
    if (dot) dot.className = 'status-dot bad';
    if (body) body.textContent = words;
    if (state) state.textContent = stateWord('bad', null, false);
    if (action) action.hidden = true;
  });
  setStatusBadge('!', "Soulcold 未回答状态检查");
  const summary = document.getElementById('setup-summary');
  if (summary) summary.innerHTML = "<span class=\"setup-summary-text\">刚才无法检查设置。</span>";
}

// Draws one status answer everywhere it shows.
function drawStatus(data) {
  statusShowsFailure = false;
  lastStatus = data;
  statusCards(data).forEach(([k, v]) => setStatusCard(k, v));
  renderLidarrFollows(data.services?.lidarr?.follows);
  renderDownloadChecks(data.downloads);
  renderSourceUse(data);
  syncHeartSourcePaused(data);
  renderAcoustIdKeyHelp(data.acoustIdBuiltInKey);
  renderAcoustIdNeeds(data.acoustIdUsable);
  renderAcoustIdLink(data.acoustIdLink);
  setCrashesBadge(data.crashes?.new);
  if (typeof updateStatusBadge === 'function') updateStatusBadge(data, globalThis.OctoOwnLibrary ? lastOwnLibraryStatus : null);
  if (statusLastChecked) {
    statusLastChecked.textContent = new Date().toLocaleTimeString();
  }
  renderSetupChecklist();
  renderOctoAddresses();
  renderUpdatedLine(data.version);
  syncFetchedEmpty(data.setup?.summary?.missing);
  detectFamily();
}

// "Octo was updated": the first drawn read keeps its version; a later one that differs shows the
// notice. A status with no version never shows it.
function renderUpdatedLine(version) {
  const notice = document.getElementById('octo-updated');
  if (!notice || typeof version !== 'string' || !version) return;
  if (pageVersion === null) pageVersion = version;
  notice.hidden = version === pageVersion;
}
document.getElementById('octo-updated-reload')?.addEventListener('click', () => location.reload());

function setStatusBadge(text, label) {
  if (!statusBadge) return;
  statusBadge.className = text ? 'sidebar-nav-badge bad' : 'sidebar-nav-badge';
  statusBadge.textContent = text;
  if (text) statusBadge.setAttribute('aria-label', label);
  else statusBadge.removeAttribute('aria-label');
}

// The words hidden beside a state's mark, so the state is not told by color alone.
function stateWord(state, fix, pendingRestart = false, required = false) {
  if (state === 'ok') return '完成';
  if (state === 'warn') return pendingRestart ? "需要重启" : required ? "需要注意" : 'Recommended';
  if (state === 'bad') return "需要注意";
  if (state === 'off') return fix?.label === "设置" ? "未设置" : 'Off';
  return 'Checking';
}

// The button for a checklist row: the fix's label, going to the fix's page. "Fix" is the one
// primary button; the others are quieter.
function fixButton(fix, title) {
  if (!fix?.tab || !fix.label) return '';
  const style = fix.label === 'Fix' || fix.label === '修复' ? 'btn-primary' : 'btn-ghost';
  return `<button type="button" class="btn ${style} btn-sm" data-open-tab="${escapeHtml(fix.tab)}" aria-label="${escapeHtml(`${fix.label} ${title}`)}">${escapeHtml(fix.label)}${icon('i-caret-right')}</button>`;
}

// One service card: the dot and hidden label by `state` (a probe with none keeps the old rule),
// the server's `detail` as the body, and one button: Pass Mornye's check, else the fix.
function setStatusCard(svc, probe) {
  const card = document.querySelector(`.status-card[data-svc="${svc}"]`);
  if (!card) return;
  const state = probe.state
    ?? (probe.warning ? 'warn' : probe.configured === false ? 'off' : probe.ok ? 'ok' : 'bad');
  card.classList.toggle('bad', state === 'bad');
  card.classList.toggle('warn', state === 'warn');
  card.classList.toggle('off', state === 'off');
  const dot = card.querySelector('.status-dot');
  const body = card.querySelector('.status-card-body');
  const label = card.querySelector('.status-card-state');
  if (dot)  dot.className  = `status-dot ${state}`;
  if (body) body.textContent = probe.detail || (probe.ok ? 'online' : 'unreachable');
  if (label) label.textContent = stateWord(state, probe.fix, probe.pendingRestart === true, svc === 'navidrome' || svc === 'octo');
  const button = card.querySelector('.status-card-action');
  if (!button) return;
  const title = card.querySelector('.status-card-title')?.textContent || '';
  const pass = probe.action === 'pass';
  const fix = pass ? { tab: 'spotiflac', label: "通过Mornye的检查" } : probe.fix;
  const show = !!(fix?.tab && fix.label);
  button.hidden = !show;
  if (!show) return;
  button.textContent = fix.label;
  button.className = `btn btn-sm status-card-action ${fix.label === 'Fix' ? 'btn-primary' : 'btn-ghost'}`;
  button.dataset.openTab = fix.tab;
  button.setAttribute('aria-label', `${fix.label} ${title}`);
}

// What a blank AcoustID application key means on this server: Octo's own when this build carries
// one (the published images do), else AcoustID off until one is added, with the disclosure that
// holds the field open. Unknown (an older server) leaves the page's own words.
const ACOUSTID_KEY_HELP = {
  builtIn: "留空，Soulcold 使用自己的应用程序密钥；你的取代了它的位置。输入 off 可关闭 AcoustID；长度检查及其对被拒绝文件的记忆仍然有效。",
  none: "该服务器是在没有 Soulcold 自己的应用程序密钥的情况下构建的，因此 AcoustID 处于关闭状态，直到你在此处添加一个。输入 off 将其关闭；长度检查及其对被拒绝文件的记忆仍然有效。",
};
function renderAcoustIdKeyHelp(builtIn) {
  const help = document.getElementById('acoustid-key-help');
  if (!help || typeof builtIn !== 'boolean') return;
  help.textContent = builtIn ? ACOUSTID_KEY_HELP.builtIn : ACOUSTID_KEY_HELP.none;
  if (!builtIn) openOwnAppOnce();
}
// Opens the application key's disclosure once per page: closed by the person, it stays closed
// through every status refresh.
function openOwnAppOnce() {
  const disclosure = document.getElementById('acoustid-own-app');
  if (!disclosure || disclosure.dataset.openedOnce === 'true') return;
  disclosure.open = true;
  disclosure.dataset.openedOnce = 'true';
}

// Tag from MusicBrainz and Name files from the match name a MusicBrainz recording, which only an
// AcoustID lookup can do. Their "Needs an AcoustID account" labels show while AcoustID cannot
// answer, and stay hidden when it can or an older server does not say.
function renderAcoustIdNeeds(usable) {
  document.querySelectorAll('[data-needs-acoustid]').forEach(label => { label.hidden = usable !== false; });
}

// The downloads card: what Octo's checks of downloads by their sound cannot do right now, one
// line each, from the status read. A line that names a setting (imported downloads going
// unchecked) carries a switch that saves it on, as the Verify downloads card's switch does; the
// AcoustID account's line carries Connect, or, while a link waits, the page to approve it on. A
// line's note is a quieter line under its title.
function renderDownloadChecks(lines) {
  const wrap = document.getElementById('download-checks');
  const list = document.getElementById('download-checks-list');
  if (!wrap || !list) return;
  const shown = Array.isArray(lines) ? lines.filter(line => line?.text && !ACOUSTID_ON_CHECKLIST.has(line.id)) : [];
  const markup = shown.map(line => `<div class="set-row${line.warning ? ' is-warning' : ''}" data-check="${escapeHtml(line.id || '')}">
      <div class="set-info"><div class="set-info-t">${icon(line.warning ? 'i-warning-circle' : 'i-info')}<span>${escapeHtml(line.text)}</span></div>${line.note ? `<div class="set-info-d">${escapeHtml(line.note)}</div>` : ''}</div>
      ${line.turnOn ? `<label class="switch"><input type="checkbox" data-turn-on="${escapeHtml(line.turnOn)}" aria-label="${escapeHtml(line.text)}" /><span class="sw-track"></span><span class="sw-thumb"></span></label>` : ''}
      ${line.connect ? "<button type=\"button\" class=\"btn btn-primary btn-sm\" data-acoustid=\"connect\">连接 AcoustID</button>" : ''}
      ${line.url && !line.connect ? `<a class="btn btn-ghost btn-sm" href="${escapeHtml(line.url)}" target="_blank" rel="noopener">打开 AcoustID</a>` : ''}
    </div>`).join('');
  // Only when something changed, so a refresh does not undo a switch being turned, and never
  // during a press: a button replaced between the press and the release loses its click.
  if (list.dataset.rendered !== markup) {
    if (!pressGuard(list, () => renderDownloadChecks(lines))) return;
    list.innerHTML = markup;
    list.dataset.rendered = markup;
  }
  wrap.hidden = shown.length === 0;
}

// The lines the setup checklist's song check row already says (a server older than this page
// still sends them), so the card never says them twice.
const ACOUSTID_ON_CHECKLIST = new Set(['acoustIdNeedsKey', 'acoustIdConnect', 'acoustIdPending', 'acoustIdOtherApp', 'acoustIdOff', 'submissionKeyRefused']);

// A button replaced between its press and its release loses its click. A list that redraws on a
// timer asks first: pressGuard(holder, redraw) answers true when nothing is pressed inside the
// holder (draw now), else keeps `redraw` and runs it once the press ends, and answers false.
const pressGuards = new WeakMap();
function pressGuard(holder, redraw) {
  let guard = pressGuards.get(holder);
  if (!guard) {
    guard = { pressing: false, owed: null };
    pressGuards.set(holder, guard);
    const ended = () => {
      if (!guard.pressing) return;
      guard.pressing = false;
      const owed = guard.owed;
      guard.owed = null;
      if (owed) setTimeout(owed, 0);
    };
    holder.addEventListener?.('pointerdown', () => { guard.pressing = true; });
    for (const kind of ['pointerup', 'pointercancel']) document.addEventListener?.(kind, ended);
    // A button let go outside the window is only seen when the pointer is back with none held.
    document.addEventListener?.('pointermove', event => { if (event.buttons === 0) ended(); });
  }
  if (guard.pressing) {
    guard.owed = redraw;
    return false;
  }
  guard.owed = null;
  return true;
}

const TURN_ON_CHECK_FAILED = "稍后再试一次。";

// The switch on a line: saves its setting on, then reads the status again, which drops the line.
async function turnOnDownloadCheck(input) {
  const [section, key] = String(input.dataset.turnOn || '').split('.');
  if (!section || !key) return;
  input.disabled = true;
  let error = null;
  try {
    const r = await api('/api/admin/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [section]: { [key]: true } }),
    });
    if (!r.ok) throw await failure(r, TURN_ON_CHECK_FAILED);
  } catch (e) {
    error = e;
  }
  if (error) {
    input.checked = false;
    input.disabled = false;
    const words = failureWords(error, TURN_ON_CHECK_FAILED);
    note(input.closest('.set-row') || input, words && `未保存：${words}`, 'error');
    return;
  }
  if (currentSettings) currentSettings[section] = { ...(currentSettings[section] || {}), [key]: true };
  // The settings page's own switch for it says the same.
  document.querySelectorAll(`[name="${section}.${key}"]`).forEach(box => {
    box.checked = true;
    // The switch was just saved from here, so its card keeps whatever else it had unsaved and
    // does not turn unsaved because of this one.
    const form = box.closest('form[data-section]');
    if (form) rebaseSaved(form, box);
  });
  await refreshStatus();
}
document.getElementById('download-checks-list')?.addEventListener('change', event => {
  const input = event.target.closest?.('[data-turn-on]');
  if (input?.checked) turnOnDownloadCheck(input);
});

// Octo's own library: one card under the status grid, drawn by /admin/own-library.js.
let ownLibrary = null;
let ownLibraryMode = 'navidrome';
let lastOwnLibraryStatus = null;

function syncOwnLibrarySettings() {
  const watchEl = document.getElementById('f-own-library-watch');
  const watchDesc = document.getElementById('own-library-watch-desc');
  const watchRow = document.getElementById('own-library-watch-row');
  const quickEl = document.getElementById('f-own-library-quick');
  const zeroNote = document.getElementById('own-library-quick-zero-note');
  const octoServes = ownLibraryMode === 'octo';
  if (octoServes && typeof openFoldOnce === 'function') openFoldOnce(document.getElementById('own-library-more'), true);
  if (watchEl) watchEl.disabled = !octoServes;
  if (watchRow) watchRow.classList.toggle('is-disabled', !octoServes);
  if (watchDesc) {
    watchDesc.textContent = octoServes
      ? "自动通知添加、移动和删除的文件。"
      : "Soulcold 直接为你的曲库提供服务后即可使用。现在Soulcold遵循Navidrome的扫描和上面的文件夹检查计划。";
  }
  if (zeroNote && quickEl) {
    const minutes = Number(quickEl.value);
    zeroNote.hidden = octoServes || quickEl.value === '' || minutes !== 0;
  }
}

document.getElementById('f-own-library-quick')?.addEventListener('input', syncOwnLibrarySettings);
document.getElementById('f-own-library-quick')?.addEventListener('change', syncOwnLibrarySettings);

function ownLibraryCard() {
  if (ownLibrary) return ownLibrary;
  const holder = document.getElementById('own-library-card');
  if (!holder || !window.OctoOwnLibrary) return null;
  ownLibrary = window.OctoOwnLibrary.mount(holder, {
    api,
    // `askConfirm` is a const further down this file: read it when a button asks, not at mount.
    askConfirm: (...args) => askConfirm(...args),
    note,
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: id => window.clearTimeout(id),
    onStatus: nextStatus => {
      lastOwnLibraryStatus = nextStatus;
      if (nextStatus?.mode) ownLibraryMode = nextStatus.mode;
      syncOwnLibrarySettings();
      if (lastStatus) updateStatusBadge(lastStatus, lastOwnLibraryStatus);
    },
  });
  return ownLibrary;
}

async function refreshOwnLibraryStatus() {
  const ownStatus = await (ownLibraryCard()?.refresh()?.catch(() => lastOwnLibraryStatus) ?? Promise.resolve(lastOwnLibraryStatus));
  if (ownStatus) {
    lastOwnLibraryStatus = ownStatus;
    if (ownStatus.mode) ownLibraryMode = ownStatus.mode;
    syncOwnLibrarySettings();
  }
}

document.getElementById('status-refresh')?.addEventListener('click', refreshStatus);
ready.then(refreshStatus);
// No point probing every service while nobody is looking; catch up when the tab returns.
setInterval(() => { if (!document.hidden) refreshStatus(); }, 30_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearStatusScanTimer();
  else refreshStatus();
});

// ────────────────────────────────────────────────────────────────
// AcoustID account (Download checks)
// ────────────────────────────────────────────────────────────────
// The account row draws the server's view of the link, one state at a time, with its buttons.
// Connect opens a tab inside the click (a tab opened later is blocked) and points it at AcoustID's
// page once Octo has the code; while the link waits the row is read every 3 s, and once connected
// the tab is closed. Every button sits inside the settings form, so each is type="button".
const ACOUSTID_SAVE_FAILED = "Soulcold 无法保存此连接，因此当 Soulcold 重新启动时它会结束。检查 Soulcold 是否可以写入其配置文件夹。";
const ACOUSTID_NO_ANSWER = "AcoustID 没有回答。稍后再试一次。";
// The note under a Soulseek source line while its switch waits for a restart. Equal to the
// server's SOULSEEK_TURNED_ON and SOULSEEK_TURNED_OFF.
const SOULSEEK_RESTART_WORDS = {
  on: "已开启。重启 Soulcold 以应用。",
  off: "已关闭。重启 Soulcold 以应用。",
};

// The sentence under the Last.fm page header; it is the same text as `LASTFM_KEY_WORDS` in the
// server's system.rs.
const LASTFM_KEY_WORDS = "配置密钥后，Last.fm 会用于电台、艺人混音和搜索，并让 Soulcold 记录播放。自 2026 年 12 月 1 日起，该密钥需要 Last.fm Pro。";

function fillLastFmKeyWords() {
  const span = document.getElementById('lastfm-key-words');
  if (span) span.textContent = LASTFM_KEY_WORDS;
}
fillLastFmKeyWords();

const ACOUSTID_CONNECT_WORDS = {
  before: "Soulcold 单独检查每个下载的声音。在 2027 年 1 月 1 日之前连接免费的 AcoustID 账户，以保持准确的录音命名。",
  after: "Soulcold 单独检查每个下载的声音。连接免费的 AcoustID 账户来命名确切的录音。",
};
// Every state carries a dot (so its words never move sideways between states): ok with a key in
// use, warn for something to do soon, bad for a refusal, pending while AcoustID's word is awaited,
// off for nothing in use.
function acoustIdRowParts(view) {
  const connect = label => ({ action: 'connect', label, kind: 'primary' });
  const quiet = (action, label) => ({ action, label, kind: 'ghost' });
  const again = [connect("再次连接"), quiet('clear', '清除')];
  switch (view.state) {
    case 'idle':
      return { dot: 'off', text: view.deadlinePassed ? ACOUSTID_CONNECT_WORDS.after : ACOUSTID_CONNECT_WORDS.before, actions: [connect("连接 AcoustID")] };
    case 'pending':
      return {
        dot: 'pending',
        text: "打开 AcoustID 并批准 Soulcold，或在任何设备上访问 acoustid.org/link 并输入",
        code: view.code,
        until: view.expiresUtc,
        actions: [{ action: 'open', label: "打开 AcoustID", kind: 'primary', href: view.url }, quiet('copy', "复制代码"), quiet('cancel', '取消')],
      };
    case 'checking':
      // The code stays, a step quieter, so the row does not collapse while the person comes back.
      return { dot: 'pending', text: "等待 AcoustID 确认。", code: view.code, used: true, actions: [quiet('cancel', '取消')] };
    case 'connected':
      return { dot: view.saved === false ? 'warn' : 'ok', text: "已连接到你的 AcoustID 账户", actions: [quiet('disconnect', 'Disconnect')] };
    case 'notTaking':
      return { dot: 'warn', text: "已连接，但 AcoustID 尚未建立此连接。 Soulcold 几分钟后重试。", actions: [quiet('disconnect', 'Disconnect')] };
    case 'pasted':
      return { dot: 'ok', text: "使用你粘贴的用户密钥。", actions: [] };
    case 'pastedRefused':
      return { dot: 'bad', text: "AcoustID 不接受你粘贴的用户密钥。", actions: [connect("连接 AcoustID")] };
    case 'declined':
      return { dot: 'off', text: "你在 acoustid.org 上拒绝了。", actions: again };
    case 'expired':
      return { dot: 'off', text: view.wasApproved ? "AcoustID 在一年未使用后终止了连接。" : "代码在使用之前就已经用完了。", actions: again };
    case 'revoked':
    case 'unknown':
      return { dot: 'bad', text: "AcoustID 不再接受此连接。", actions: again };
    case 'otherApp':
      return { dot: 'warn', text: "此连接是通过与 Soulcold 现在使用的应用程序密钥不同的应用程序密钥建立的。", actions: [connect("再次连接")] };
    case 'off':
      return { dot: 'off', text: "AcoustID 已关闭，因为其应用程序密钥显示为关闭。在使用你自己的 AcoustID 应用程序打开 AcoustID 下清除它。", actions: [] };
    case 'noAppKey':
      return { dot: 'bad', text: "该服务器是在没有 Soulcold 的 AcoustID 应用程序的情况下构建的。在“使用你自己的 AcoustID 应用程序”下添加一项，然后连接你的账户。", actions: [] };
    case 'appKeyRefused':
      return { dot: 'bad', text: "AcoustID 拒绝了 Soulcold 拥有的每个应用程序密钥。", actions: [] };
    default:
      return null;
  }
}
function acoustIdUntil(utc) {
  const at = new Date(utc);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function acoustIdMarkup(view) {
  const parts = acoustIdRowParts(view);
  if (!parts) return '';
  const until = parts.code && !parts.used ? acoustIdUntil(parts.until) : '';
  const button = part => part.href
    ? `<a class="btn btn-${part.kind}" href="${escapeHtml(part.href)}" target="_blank" rel="noopener" data-acoustid="${part.action}">${escapeHtml(part.label)}</a>`
    : `<button type="button" class="btn btn-${part.kind}" data-acoustid="${part.action}">${escapeHtml(part.label)}</button>`;
  return `<div class="acoustid-state" data-state="${escapeHtml(view.state)}">
      <p class="acoustid-words">${parts.dot ? `<span class="status-dot ${parts.dot}" aria-hidden="true"></span>` : ''}<span>${escapeHtml(parts.text)}</span></p>
      ${parts.code ? `<p class="acoustid-code${parts.used ? ' is-used' : ''}">${escapeHtml(parts.code)}</p>${until ? `<p class="acoustid-until">代码一直有效到${escapeHtml(until)}。</p>` : ''}` : ''}
      ${view.saved === false ? `<p class="field-error field-warn">${escapeHtml(ACOUSTID_SAVE_FAILED)}</p>` : ''}
    </div>
    ${parts.actions.length ? `<div class="acoustid-actions">${parts.actions.map(button).join('')}</div>` : ''}`;
}

let acoustIdView = null;
let acoustIdTab = null;
let acoustIdTimer = null;
let acoustIdPressing = false;
let acoustIdOwed = null;
const ACOUSTID_WAITING = new Set(['pending', 'checking']);
const ACOUSTID_ENDED = new Set(['declined', 'expired', 'revoked', 'unknown']);

function acoustIdCloseTab() {
  try { acoustIdTab?.close(); } catch { /* not ours to close any more */ }
  acoustIdTab = null;
}

// Draws the account row from the server's view (the status read or the link route), and reads the
// link every 3 s while it waits. Never during a press on one of its buttons.
function renderAcoustIdLink(view) {
  const holder = document.getElementById('acoustid-link');
  if (!holder || !view || typeof view.state !== 'string') return;
  const before = acoustIdView?.state;
  acoustIdView = view;
  if (ACOUSTID_WAITING.has(before) && view.state === 'connected') {
    acoustIdCloseTab();
    toast("已连接到你的 AcoustID 账户。", 'ok');
    refreshStatus();
  } else if (ACOUSTID_WAITING.has(before) && ACOUSTID_ENDED.has(view.state)) {
    acoustIdCloseTab();
  }
  acoustIdWatch(view);
  const markup = acoustIdMarkup(view);
  if (holder.dataset.rendered !== markup) {
    if (acoustIdPressing) {
      acoustIdOwed = view;
      return;
    }
    holder.innerHTML = markup;
    holder.dataset.rendered = markup;
  }
  const refused = document.getElementById('acoustid-pasted-refused');
  const pasted = document.querySelector('[name="Soulseek.AcoustIdUserApiKey"]');
  if (refused) refused.hidden = !view.pastedRefused;
  if (pasted) {
    if (view.pastedRefused) pasted.setAttribute('aria-invalid', 'true');
    else pasted.removeAttribute('aria-invalid');
  }
  const paste = document.getElementById('acoustid-paste');
  if (paste && view.pastedRefused && paste.dataset.openedForRefusal !== 'true') {
    paste.open = true;
    paste.dataset.openedForRefusal = 'true';
  } else if (paste && !view.pastedRefused) {
    delete paste.dataset.openedForRefusal;
  }
  if (view.ownAppKeySet || view.state === 'off' || view.state === 'noAppKey') openOwnAppOnce();
}

function acoustIdWatch(view) {
  const waiting = ACOUSTID_WAITING.has(view?.state);
  if (waiting && !acoustIdTimer) {
    acoustIdTimer = setInterval(loadAcoustIdLink, 3_000);
  } else if (!waiting && acoustIdTimer) {
    clearInterval(acoustIdTimer);
    acoustIdTimer = null;
  }
}

async function loadAcoustIdLink() {
  try {
    const r = await api('/api/admin/acoustid/link', { cache: 'no-store' });
    if (r.ok) renderAcoustIdLink(await r.json());
  } catch { /* read again on the next tick */ }
}

function acoustIdPressEnded() {
  if (!acoustIdPressing) return;
  acoustIdPressing = false;
  if (!acoustIdOwed) return;
  const owed = acoustIdOwed;
  acoustIdOwed = null;
  setTimeout(() => renderAcoustIdLink(owed), 0);
}

// Connect, Cancel, Disconnect (after a confirm) and Clear, from the account row or a downloads
// line; Copy code copies the waiting code. Open AcoustID is a plain link.
async function acoustIdAction(action, button) {
  if (action === 'open') return;
  if (action === 'copy') {
    const code = acoustIdView?.code;
    if (!code) return;
    try { await navigator.clipboard.writeText(code); toast("代码已复制。", 'ok'); }
    catch { await askDialog({ title: "复制此代码", message: "在 acoustid.org/link 上输入它。", confirm: '完成', cancel: null, input: { value: code, readOnly: true } }); }
    return;
  }
  const device = acoustIdView?.device;
  if (action === 'disconnect'
      && !(await askConfirm("断开 AcoustID 的连接？", "从 2027 年 1 月 1 日起，如果没有它，Soulcold 就无法确定每次下载对应的确切录音版本。", 'Disconnect', true))) return;
  // The tab has to open inside the click or the browser blocks it; AcoustID's page goes into it
  // once Octo has the code.
  let tab = null;
  if (action === 'connect') {
    tab = window.open('', 'acoustid-link');
    try {
      tab?.document.write("<title>声学ID</title><p style=\"font:15px system-ui;padding:32px;color:#555\">打开 AcoustID…</p>");
    } catch { /* already showing AcoustID */ }
  }
  if (button) button.disabled = true;
  try {
    const path = action === 'connect' ? '/api/admin/acoustid/link' : `/api/admin/acoustid/link/${action}`;
    const body = action === 'connect' ? { returnUrl: `${location.origin}/admin/#checks/acoustid-account` } : {};
    const r = await api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw await failure(r, ACOUSTID_NO_ANSWER);
    const view = await r.json().catch(() => ({}));
    if (action === 'connect') {
      if (view.state === 'pending' && view.url && tab && !tab.closed) {
        // AcoustID's page gets no hold on this one.
        try { tab.opener = null; } catch { /* ignore */ }
        tab.location.href = view.url;
        acoustIdTab = tab;
      } else {
        try { tab?.close(); } catch { /* ignore */ }
        if (view.state === 'pending' && !tab) toast("你的浏览器导致 AcoustID 选项卡无法打开。使用开放 AcoustID。", 'error');
      }
    } else if (action === 'cancel') {
      acoustIdCloseTab();
    } else if (action === 'disconnect' && view.state === 'idle') {
      toast(device ? `已断开连接。同时删除 acoustid.org/my-keys 上的“${device}”。` : "已断开连接。同时删除 acoustid.org/my-keys 上的 Soulcold。", 'ok');
    }
    renderAcoustIdLink(view);
    await refreshStatus();
  } catch (e) {
    try { tab?.close(); } catch { /* ignore */ }
    const words = failureWords(e, ACOUSTID_NO_ANSWER);
    if (words) toast(words, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

for (const id of ['acoustid-link', 'download-checks-list', 'setup-checklist']) {
  document.getElementById(id)?.addEventListener('click', event => {
    const target = event.target.closest?.('[data-acoustid]');
    if (target) acoustIdAction(target.dataset.acoustid, target.tagName === 'BUTTON' ? target : null);
  });
}
document.getElementById('acoustid-link')?.addEventListener('pointerdown', () => { acoustIdPressing = true; });
for (const ended of ['pointerup', 'pointercancel']) document.addEventListener?.(ended, acoustIdPressEnded);
document.addEventListener?.('pointermove', event => { if (event.buttons === 0) acoustIdPressEnded(); });

// Lidarr's card: each follow Octo cannot settle (a download of Octo's left Lidarr's queue while its
// client lists nothing else, so nothing proves it gone) has its line and the admin's Put Lidarr
// back, which counts that download gone, ends the follow and puts back what Octo changed in
// Lidarr. Drawn again only when the list changed, so words shown under a button stay.
function renderLidarrFollows(follows) {
  const holder = document.getElementById('lidarr-follows');
  if (!holder) return;
  const shown = Array.isArray(follows) ? follows.filter(follow => follow?.follow && follow.text) : [];
  const markup = shown.map(follow => {
    const album = [follow.artist, follow.album].filter(Boolean).join(' · ');
    return `<div class="status-card-follow" data-follow="${escapeHtml(follow.follow)}">
 <div class="status-card-follow-text">${icon('i-warning-circle')}<span>${escapeHtml(follow.text)}${album ? `: ${escapeHtml(album)}` : ''}</span></div>
<button type="button" class="btn btn-ghost btn-sm" data-put-back="${escapeHtml(follow.follow)}">放置Lidarr返回</button>
<span class="status-card-follow-status" role="status"></span>
</div>`;
  }).join('');
  if (holder.dataset.rendered !== markup) {
    holder.innerHTML = markup;
    holder.dataset.rendered = markup;
  }
  holder.hidden = shown.length === 0;
  // A follow that asks the admin to act is a warning on the card's dot, never "all fine".
  const dot = holder.closest('.status-card')?.querySelector('.status-dot');
  if (shown.length && dot?.classList.contains('ok')) dot.className = 'status-dot warn';
}

const PUT_BACK_FAILED = "无法恢复 Lidarr 对这次下载的跟踪。请稍后再试。";

// Put Lidarr back for one follow, as a Navidrome admin's own sign-in (asked for when missing),
// then the status read again: a follow put back leaves the card. A refusal says why under the
// button, which can be pressed again.
async function putLidarrBack(button) {
  const follow = button.dataset.putBack;
  if (!follow || button.disabled) return;
  const status = button.parentElement?.querySelector('.status-card-follow-status') || button;
  button.disabled = true;
  status.textContent = '';
  status.classList?.remove('is-error');
  try {
    const response = await parityFetch('/api/admin/lidarr/put-back', parityJson({ follow }), status);
    if (!response.ok) throw await failure(response, PUT_BACK_FAILED);
  } catch (error) {
    status.textContent = failureWords(error, PUT_BACK_FAILED);
    status.classList?.add('is-error');
    button.disabled = false;
    return;
  }
  await refreshStatus();
}
document.getElementById('lidarr-follows')?.addEventListener('click', event => {
  const button = event.target.closest?.('[data-put-back]');
  if (button) putLidarrBack(button);
});

// ────────────────────────────────────────────────────────────────
// Settings: load -> populate forms -> save on submit
// ────────────────────────────────────────────────────────────────
let currentSettings = null;
let lastStatus = null;
let lastLibraryStatus = null;

// Without the saved values every form still holds its HTML defaults, and saving one would write
// blanks and false over real settings. So when they cannot be loaded, saving is switched off.
function setSettingsAvailable(ok, words = '') {
  const banner = document.getElementById('settings-unavailable');
  if (banner) {
    banner.hidden = ok;
    const msg = banner.querySelector('.msg');
    if (msg) msg.textContent = ok ? '' : words;
  }
  document.querySelectorAll('form[data-section] button[type="submit"], #raw-form button[type="submit"]')
    .forEach(button => { button.disabled = !ok; });
}
document.getElementById('settings-retry')?.addEventListener('click', () => loadSettings());

const SETTINGS_UNREADABLE = "Soulcold 无法读取其设置。重新加载页面以重试。";

async function loadSettings() {
  let r;
  try {
    r = await api('/api/admin/settings', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, SETTINGS_UNREADABLE);
  } catch (error) {
    setSettingsAvailable(false, failureWords(error, SETTINGS_UNREADABLE) || SETTINGS_UNREADABLE);
    return;
  }
  currentSettings = await r.json();
  setSettingsAvailable(true);
  const invalid = document.getElementById('config-invalid-banner');
  if (invalid) invalid.hidden = currentSettings?._meta?.ConfigFileValid !== false;

  ensureKeepDaysChoice(currentSettings?.Listening?.KeepDays);
  ensureTagRateChoice(currentSettings?.LibraryActions?.TagCheckPerHour);
  // Populate every <input>/<select> whose name="Section.Key" matches.
  document.querySelectorAll('[name]').forEach(el => {
    if (!el.name?.includes('.')) return;
    const [section, key] = el.name.split('.');
    const value = currentSettings?.[section]?.[key];
    if (value === undefined || value === null) return;
    if (el.dataset.json === 'true') el.value = JSON.stringify(value ?? []);
    else if (el.type === 'checkbox') el.checked = !!value;
    else el.value = value;
  });

  syncPlaybackSourceControl();
  syncSaveSongsInControl();
  syncLibraryOptionsFold();
  syncMornyeNotifyRow();
  syncNotificationsPage();
  updateStreamSettings();
  syncOwnLibrarySettings();
  syncServerModeSettings();
  syncMusicGraphQuietHours();
  if (typeof syncDiscoverySlider === 'function') syncDiscoverySlider();
  renderHeartSourceOrder(currentSettings?.Subsonic?.HeartDownloadSources);
  updateYouTubeFormat();
  renderLyricsSources(currentSettings?.Metadata?.LyricsSources ?? '');
  renderRadioDiscovery(currentSettings?.LastFm?.DiscoveryStations);
  renderRejectedPeerCount();
  renderGenreMappings(currentSettings?.Genre?.Mappings);
  renderGenreBlocklist(currentSettings?.Genre?.Blocklist);
  syncGenreUnknownRow();
  syncLanguagePick();
  renderLibraryActions(currentSettings?.LibraryActions?.Actions);
  renderLibraryActionUsers(currentSettings?.LibraryActions?.AllowedUsers);
  syncLibraryActionsNotice();
  renderListenBrainzTokens(currentSettings?.ListenBrainz?.UserTokens, currentSettings?.ListenBrainz?.UserUrls);
  renderNewShareMirror();
  syncLbReach();
  fillLastFmKeyWords();
  syncMinSizeMb();
  syncLidarrGets();
  syncAsianScriptsHold();
  renderSourceUse();
  syncAlbumHeartsWarning();
  syncOutsideMusicLine();
  syncOutsideMusicPages();
  // retry: false, so a page load never pops a sign-in prompt. Without a session the section
  // simply stays empty until the user asks for a preview.
  loadGenreBackfill();
  loadTidy();
  loadExplicitBackfill();
  loadCoverUpgrade();
  loadAnimatedArt();
  loadLyricsLibrary();
  loadLyricsChoices();
  loadCharts();
  loadQualityUpgrade();
  // Again here, so saving a songs-an-hour value enables its Pause button straight away.
  loadReviewSweep();
  loadLastFmScrobbling();
  // Only when it is the tab on screen; opening the tab later checks then.
  if (document.querySelector('[data-pane="lastfm"].active')) loadLastFmAccount();
  if (document.querySelector('[data-pane="spotiflac"].active')) loadMornyeNow();

  // Meta references
  fillConfigWhere();
  const version = document.getElementById('meta-version');
  if (version && currentSettings?._meta?.Version) {
    version.textContent = currentSettings._meta.Version;
  }
  renderSlskdOpen();

  renderOctoAddresses();
  buildSegments();
  syncSegments(false);
  renderLayoutRows();
  showLayoutCapsProblem(currentSettings?._meta?.LayoutCapsProblem);
  renderTrustedProxies();
  renderNavidromeAdminLine();
  syncProxyFold();
  loadLayoutPreview(true);
  if (currentSettings?.Lidarr?.BaseUrl && currentSettings?.Lidarr?.ApiKey) {
    loadLidarrOptions();
  }

  bindSecretPlaceholders();
  renderRestartPending();
  if (lastStatus && !statusShowsFailure) statusCards(lastStatus).forEach(([k, v]) => setStatusCard(k, v));

  // Held rows are worked out from the filled values, before those values count as "unchanged".
  syncDependents();

  // Everything above has filled the forms from what is saved, so this is what "unchanged" means.
  document.querySelectorAll('form[data-section]').forEach(form => {
    form.querySelector('.form-actions')?.classList.remove('dirty');
    markClean(form);
  });
}

// A saved admin password comes back as a placeholder. Selecting it on focus means typing
// replaces it; appending to it would save the placeholder plus the typing as the password.
function bindSecretPlaceholders() {
  const placeholder = currentSettings?._meta?.SecretPlaceholder;
  if (!placeholder) return;
  document.querySelectorAll('input[type="password"]').forEach(input => {
    if (input.dataset.placeholderBound) return;
    input.dataset.placeholderBound = '1';
    input.addEventListener('focus', () => { if (input.value === placeholder) input.select(); });
  });
}

// ── Outside music
const OUTSIDE_MUSIC_LINES = {
  Off: "仅你的曲库显示。在线找到的歌曲不会出现在搜索、电台、电台和榜单中，并且在线找到的任何内容都不会被保存。",
  StreamOnly: "显示和播放在线找到的歌曲，并且不会保存在线找到的任何内容。喜欢会保留一个链接，从发现它的地方播放。",
  StreamAndSave: "在线显示和播放找到的歌曲，喜欢和你的下载设置会把它们保存到你的曲库中。",
};
const OUTSIDE_MUSIC_DOWNLOADS = {
  Off: "外部音乐已关闭，因此在线找到的歌曲不会在这台服务器上显示或播放，这个页面上的设置也不会保存歌曲，直到你开启“串流并保存”。",
  StreamOnly: "外部音乐设为“仅串流”时，在线找到的歌曲可以播放，但不会被保存：喜欢只会保留一个链接，不会下载；在你把它改为“串流并保存”之前，这个页面上的设置都不会保存歌曲。",
  StreamAndSave: "外部音乐设为“串流并保存”时，喜欢和这个页面上的设置会把在线找到的歌曲保存到你的曲库中。",
};
const OUTSIDE_MUSIC_SAYS = { Off: "外部音乐已关闭", StreamOnly: "外部音乐仅串流" };
const OUTSIDE_MUSIC_FIX = { tab: 'search/outside-music', label: "在“搜索”下更改它" };

function outsideMusicSaved() {
  const mode = currentSettings?.Subsonic?.OutsideMusic;
  return Object.hasOwn(OUTSIDE_MUSIC_LINES, mode) ? mode : 'StreamAndSave';
}

function outsideMusicSavesOff() {
  return OUTSIDE_MUSIC_SAYS[outsideMusicSaved()] ?? '';
}

function syncOutsideMusicLine() {
  const select = document.getElementById('f-outside-music');
  const line = document.getElementById('outside-music-line');
  if (!select || !line) return;
  line.textContent = OUTSIDE_MUSIC_LINES[select.value] ?? OUTSIDE_MUSIC_LINES.StreamAndSave;
}

function syncOutsideMusicPages() {
  const mode = outsideMusicSaved();
  const downloads = document.getElementById('outside-music-downloads');
  const words = downloads?.querySelector('[data-outside-words]');
  if (words) {
    words.textContent = OUTSIDE_MUSIC_DOWNLOADS[mode];
    downloads.hidden = false;
  }
  const radio = document.getElementById('outside-music-radio');
  if (radio) radio.hidden = mode !== 'Off';
}

async function loadOutsideMusicSource() {
  const line = document.getElementById('outside-music-env');
  if (!line) return;
  const answer = await api('/api/admin/config-sources', { cache: 'no-store' })
    .then(response => (response.ok ? response.json() : null))
    .catch(() => null);
  const row = (answer?.keys ?? []).find(entry => entry?.Key === 'Subsonic:OutsideMusic');
  const overridden = row?.Source === 'file' && row.EnvSet === true && row.SameAsEnv === false;
  line.hidden = !overridden;
  if (!overridden) return;
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'link-button';
  open.dataset.openTab = 'raw/values';
  open.textContent = "打开设置文件";
  line.replaceChildren(`该选择保存在该页面上，因此可以使用它来代替一组${configEnvWords(currentSettings?._meta).where}。`, open);
}

document.getElementById('f-outside-music')?.addEventListener('change', syncOutsideMusicLine);
// ── end Outside music

// ── Restart pending ─────────────────────────────────────────────────────────
// Computed by Octo from what it started with, not remembered by this page, so it is right in
// every tab and after a reload, and it clears itself once Octo restarts.
function settingLabel(configKey) {
  const name = configKey.replace(':', '.');
  const field = document.querySelector(`[name="${name}"]`);
  if (field?.dataset.restartLabel) return field.dataset.restartLabel;
  const title = field?.closest('.set-row')?.querySelector('.set-info-t');
  if (!title) return configKey;
  const copy = title.cloneNode(true);
  copy.querySelectorAll(".restart-badge、.set-opt").forEach(el => el.remove());
  return copy.textContent.trim() || configKey;
}

function renderRestartPending() {
  const banner = document.getElementById('restart-pending');
  const restartButton = document.getElementById('restart-btn');
  // Once the status names the running mode, a saved mode that differs is said in words, not
  // listed as a setting.
  const running = typeof lastStatus?.startupMode === 'string' ? lastStatus.startupMode.toLowerCase() : '';
  // The settings are read again after every save, so the saved mode decides at once; the status's
  // own words stand only while the settings name no mode.
  const saved = typeof currentSettings?.Server?.Mode === 'string' ? currentSettings.Server.Mode.toLowerCase() : '';
  const waitWords = {
    octo: "重新启动以完成移动到Soulcold自己的库。",
    navidrome: "重新启动以完成移回 Navidrome。",
  };
  let modeWords = typeof lastStatus?.pendingMode === 'string' ? lastStatus.pendingMode : '';
  if (running && saved) modeWords = saved === running ? '' : (waitWords[saved] ?? '');
  const pending = (currentSettings?._meta?.RestartPending ?? [])
    .filter(key => !(running && key === 'Server:Mode'));
  const waiting = pending.length > 0 || Boolean(modeWords);
  restartButton?.classList.toggle('needs-restart', waiting);
  if (!banner) return;
  banner.hidden = !waiting;
  if (!waiting) return;
  const labels = [...new Set(pending.map(settingLabel))];
  const lead = modeWords ? `<strong>${esc(modeWords)}</strong>` : '';
  const rest = labels.length
    ? `<strong>${modeWords ? "还等待重新启动：" : "重启Soulcold即可应用："}</strong>${esc(labels.join(', '))}。`
    : '';
  banner.innerHTML = `<span>${[lead, rest].filter(Boolean).join(' ')}</span>
<button type="button" class="btn btn-ghost" id="restart-pending-now">立即重新启动</button>`;
  document.getElementById('restart-pending-now')
    ?.addEventListener('click', () => document.getElementById('restart-btn')?.click());
}

// ── Dependents
// A row, card or section that only applies while another control is on says so in its markup:
//   data-depends-on="a b"   on when every listed control is on
//   data-depends-any="a b"  on when any listed control is on
//   data-depends-when="v1|v2"  the values of a listed select that count as on
//   data-depends-hide       hidden instead of dimmed while held
// syncDependents reads those attributes and holds or releases each container. A held container
// gets is-held and aria-disabled, its fields get disabled plus data-held, and data-held-by names
// the first listed control that is off. Held fields still save (collectPatch reads data-held).
const DEPENDS_SELECTOR = '[data-depends-on], [data-depends-any]';
let dependentParents = new Set();

function dependsIds(container) {
  return (container.getAttribute('data-depends-on') ?? container.getAttribute('data-depends-any') ?? '')
    .split(/\s+/)
    .filter(Boolean);
}

// A switch is on when checked; a select with data-depends-when is on for the listed values and
// otherwise for any value; any other field is on when it holds something.
function dependsParentOn(parent, container) {
  if (parent.type === 'checkbox' || parent.type === 'radio') return parent.checked;
  const when = container.getAttribute('data-depends-when');
  if (when !== null) return when.split('|').includes(parent.value);
  return parent.value !== '';
}

// root limits which containers and fields are written; what is held is always worked out over
// the whole document, so a control inside a held container counts as off wherever it sits.
function syncDependents(root = document) {
  const containers = Array.from(document.querySelectorAll(DEPENDS_SELECTOR));
  const known = new Set();
  containers.forEach(container => dependsIds(container).forEach(id => known.add(id)));
  dependentParents = known;

  const memo = new Map();
  const visiting = new Set();
  const stateOf = container => {
    if (memo.has(container)) return memo.get(container);
    if (visiting.has(container)) return { held: true, by: null };
    visiting.add(container);
    const isOn = parent => {
      const holder = parent.closest(DEPENDS_SELECTOR);
      return dependsParentOn(parent, container) && !(holder && stateOf(holder).held);
    };
    const parents = dependsIds(container).map(id => document.getElementById(id)).filter(Boolean);
    let held = false;
    let by = null;
    if (container.hasAttribute('data-depends-any')) {
      held = parents.length > 0 && !parents.some(isOn);
      by = held ? parents[0].id : null;
    } else {
      const off = parents.find(parent => !isOn(parent));
      held = Boolean(off);
      by = off ? off.id : null;
    }
    const outer = container.parentElement?.closest(DEPENDS_SELECTOR);
    if (outer && stateOf(outer).held) held = true;
    visiting.delete(container);
    const state = { held, by };
    memo.set(container, state);
    return state;
  };

  const inRoot = el => root === document || root.contains(el);
  const hold = (el, held) => {
    if (held) {
      if (!el.disabled) { el.disabled = true; el.setAttribute('data-held', ''); }
    } else if (el.hasAttribute('data-held')) {
      el.removeAttribute('data-held');
      if (!el.hasAttribute('data-held-note')) el.disabled = false;
    }
  };

  let segmentChanged = false;
  containers
    .filter(container => root === document || root.contains(container) || container.contains(root))
    .forEach(container => {
      const { held, by } = stateOf(container);
      container.classList.toggle('is-held', held);
      if (container.hasAttribute('data-depends-hide')) container.hidden = held;
      else if (held) container.setAttribute('aria-disabled', 'true');
      else container.removeAttribute('aria-disabled');
      if (held && by) container.setAttribute('data-held-by', by);
      else container.removeAttribute('data-held-by');

      Array.from(container.querySelectorAll('input, select, textarea, [data-held-too]'))
        .filter(inRoot)
        .forEach(el => hold(el, held));

      const segments = new Set(container.querySelectorAll('.seg[data-seg-for]'));
      container.querySelectorAll('select[id]').forEach(select => {
        document.querySelectorAll(`.seg[data-seg-for="${select.id}"]`).forEach(seg => segments.add(seg));
      });
      segments.forEach(seg => {
        if (seg.classList.contains('is-held') !== held) segmentChanged = true;
        seg.classList.toggle('is-held', held);
        seg.querySelectorAll('button').forEach(button => hold(button, held));
      });
    });

  Array.from(document.querySelectorAll('[data-held-only]')).filter(inRoot).forEach(el => {
    const owner = el.closest(DEPENDS_SELECTOR);
    if (!owner) return;
    const { held, by } = stateOf(owner);
    const only = el.getAttribute('data-held-for');
    el.hidden = !(held && (only === null || only === by));
  });
  if (segmentChanged) syncSegments(false);
}

// Holds one control for a reason of its own (a missing setting, a read-only value) and says why
// in a line under its row's description. A container release never frees it. Releasing it hands
// the control back to any container hold that still applies.
function holdControl(el, held, note = '') {
  if (!el) return;
  const info = el.closest('.set-row')?.querySelector('.set-info') ?? null;
  info?.querySelectorAll('.set-held-note').forEach(line => line.remove());
  if (held) {
    el.disabled = true;
    el.setAttribute('data-held-note', note);
    el.removeAttribute('data-held');
    if (info && note) {
      const line = document.createElement('div');
      line.className = 'set-held-note';
      line.textContent = note;
      info.appendChild(line);
    }
    return;
  }
  el.removeAttribute('data-held-note');
  el.disabled = false;
  syncDependents();
}

// A change to any control something depends on holds or releases its dependents at once.
function dependentsChanged(event) {
  if (dependentParents.has(event.target?.id)) syncDependents();
}
document.addEventListener('change', dependentsChanged);
document.addEventListener('input', dependentsChanged);
// ── end Dependents

// ── Saving

// ── Unsaved changes ─────────────────────────────────────────────────────────
// A card's fingerprint is what its visible controls hold. Heart rows carry their source name,
// because reordering them changes no value, only the order.
// A row marked data-own-save saves itself the moment it changes, and rows drawn from a hidden
// JSON field sit inside a data-json-rows holder (the JSON field itself stays outside it). Neither
// makes its card unsaved, and Undo changes leaves both alone.
// An entry is one control as it stood: its key, the element, its value and checked state, and
// whether it counts toward the fingerprint (a hidden field is saved and restored, but a change
// to one alone never marks the card unsaved).
function entryKeyOf(el) {
  return `${el.closest('.source-priority-row')?.querySelector('.source-title')?.textContent ?? ''}|${el.name || el.id}`;
}

function entryOf(el) {
  return { key: entryKeyOf(el), el, value: el.value, checked: el.checked, inFingerprint: el.type !== 'hidden' };
}

function entriesOf(form) {
  return Array.from(form.querySelectorAll('input, select, textarea'))
    .filter(el => !el.closest('[data-own-save], [data-json-rows]') && el.id !== 'f-tag-language-pick')
    .map(entryOf);
}

// What a save sends and what it will count as saved, both read at the same moment.
function captureForm(form) {
  return { patch: collectPatch(form), entries: entriesOf(form) };
}

function fingerprintOf(entries) {
  return JSON.stringify(entries
    .filter(entry => entry.inFingerprint)
    .map(entry => `${entry.key}|${entry.el.type === 'checkbox' ? entry.checked : entry.value}`));
}

function formFingerprint(form) {
  return fingerprintOf(entriesOf(form));
}

function markClean(form) {
  // What every control held when saved, for Undo changes.
  form._snapshot = entriesOf(form);
  form.dataset.saved = fingerprintOf(form._snapshot);
  updateDirty(form);
}

// Makes one control's current value count as saved, leaving the card's other edits alone. The
// control is found by its key, which a redrawn row keeps and an element reference does not.
function rebaseSaved(form, el) {
  const snapshot = form._snapshot || [];
  const key = entryKeyOf(el);
  const entry = snapshot.find(item => item.el === el) ?? snapshot.find(item => item.key === key);
  if (entry) {
    entry.value = el.value;
    entry.checked = el.checked;
  }
  form.dataset.saved = fingerprintOf(snapshot);
  syncDependents();
  updateDirty(form);
}

// Puts a card back the way it was last saved. Lists drawn from a hidden JSON field (heart and
// lyrics sources, genre rules, pinned stations, library actions) are drawn again from it.
function revertForm(form) {
  if (form.querySelector('[name="LibraryActions.TagCheckPerHour"]')) ensureTagRateChoice(currentSettings?.LibraryActions?.TagCheckPerHour);
  const snapshot = form._snapshot || [];
  const live = entriesOf(form);
  const countOf = (entries, key) => entries.filter(entry => entry.key === key).length;
  snapshot.forEach(entry => {
    let target = entry.el.isConnected ? entry.el : null;
    // A row that was drawn again is found by its key, but only when that key names one control
    // on both sides; otherwise the redraw below puts it back.
    if (!target && countOf(snapshot, entry.key) === 1 && countOf(live, entry.key) === 1) {
      target = live.find(item => item.key === entry.key).el;
    }
    if (!target) return;
    if (target.type === 'checkbox') target.checked = entry.checked;
    else target.value = entry.value;
  });
  const redraw = {
    'f-heart-download-sources': value => renderHeartSourceOrder(JSON.parse(value || '[]')),
    'f-lyrics-sources': value => renderLyricsSources(value),
    'f-charts': value => renderChartChoices(value),
    'radio-discovery-json': value => renderRadioDiscovery(JSON.parse(value || '[]')),
    'genre-mappings-json': value => renderGenreMappings(JSON.parse(value || '[]')),
    'library-actions-json': value => renderLibraryActions(JSON.parse(value || '[]')),
    'f-lb-user-tokens': value => renderListenBrainzTokens(JSON.parse(value || '{}'), JSON.parse(document.getElementById('f-lb-user-urls')?.value || '{}')),
  };
  Object.entries(redraw).forEach(([id, draw]) => {
    const field = form.querySelector(`#${id}`);
    if (field) { try { draw(field.value); } catch { /* keeps what is drawn */ } }
  });
  form.querySelectorAll('.field-error').forEach(el => { el.hidden = true; });
  if (form.id === 'trusted-proxies-form') renderTrustedProxies();
  syncPlaybackSourceControl();
  syncSaveSongsInControl();
  updateStreamSettings();
  if (typeof syncDiscoverySlider === 'function') syncDiscoverySlider(form);
  updateYouTubeFormat();
  if (typeof syncMusicGraphQuietHours === 'function') syncMusicGraphQuietHours();
  syncMinSizeMb();
  syncAlbumHeartsWarning();
  if (typeof syncLidarrKeeps === 'function') syncLidarrKeeps();
  if (typeof syncOutsideMusicLine === 'function') syncOutsideMusicLine();
  syncGenreUnknownRow();
  syncLibraryActionsNotice();
  syncLanguagePick();
  syncDependents();
  syncSegments(false);
  form.querySelector('.form-actions')?.classList.remove('dirty');
  // The card now holds exactly what was saved. A list drawn again from its tidied JSON can differ
  // from the rows on screen at save time (a trimmed space, a switched-off source moved last), so
  // this is the new picture of "unchanged", or the card would stay marked unsaved.
  form._snapshot = entriesOf(form);
  form.dataset.saved = fingerprintOf(form._snapshot);
  updateDirty(form);
}

// For code that refills a form after load (Lidarr's choices, the library picker): that is not
// the user changing anything, so a form that was clean stays clean.
function markCleanIfWasClean(form, fill) {
  const wasClean = !form || !form.classList.contains('unsaved');
  fill();
  if (form && wasClean) markClean(form);
}

function updateDirty(form) {
  if (form.dataset.saved === undefined) return;
  const unsaved = formFingerprint(form) !== form.dataset.saved;
  form.classList.toggle('unsaved', unsaved);
  const actions = form.querySelector('.form-actions');
  actions?.classList.toggle('unsaved', unsaved);
  const status = actions?.querySelector('.unsaved-status');
  const unsavedWords = unsaved ? "未保存的更改" : '';
  // Only when it changes: rewriting it swaps the text node, which the form's MutationObserver
  // would take as an edit and check again, every frame, and a live region would re-announce.
  if (status && status.textContent !== unsavedWords) status.textContent = unsavedWords;
  updateNavDirty();
}

// The sidebar item of a page with unsaved edits, and the view button of a view holding them,
// carry a dot and, for screen readers, " (unsaved changes)". Any unsaved form counts, the
// settings file's editor included.
function updateNavDirty() {
  const markUnsaved = (item, unsaved) => {
    item.classList.toggle('has-unsaved', unsaved);
    let hint = item.querySelector('.unsaved-hint');
    if (unsaved && !hint) {
      hint = document.createElement('span');
      hint.className = 'visually-hidden unsaved-hint';
      hint.textContent = " （未保存的更改）";
      item.appendChild(hint);
    } else if (!unsaved && hint) {
      hint.remove();
    }
  };
  navItems.forEach(item => {
    const pane = document.querySelector(`section[data-pane="${item.dataset.tab}"]`);
    markUnsaved(item, !!pane?.querySelector('form.unsaved'));
  });
  document.querySelectorAll('.page-views [data-view-tab]').forEach(tab => {
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    markUnsaved(tab, !!panel?.querySelector('form.unsaved'));
  });
}

window.addEventListener('beforeunload', event => {
  if (document.querySelector('form.unsaved') || rawDirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});

// ────────────────────────────────────────────────────────────────
// Inject Save bar into every settings card
// ────────────────────────────────────────────────────────────────
function ensureSaveBar(form) {
  if (form.querySelector('.form-actions')) return;
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  actions.innerHTML = `
 <button type="submit" class="btn btn-primary" ${currentSettings ? '' : 'disabled'} title="保存 (Ctrl+S)">保存</button>
 <button type="button" class="btn btn-ghost form-undo">${icon('i-arrow-counter-clockwise')}<span>撤消更改</span></button>
 ${form.id === 'lidarr-connection-form' ? `<button type="button" class="btn btn-ghost" id="lidarr-test-connection">${icon('i-plugs-connected')}<span>测试连接</span></button>` : ''}
${form.id === 'spotiflac-connection-form' ? `<button type="button" class="btn btn-ghost" id="spotiflac-test-connection">${icon('i-plugs-connected')}<span>测试连接</span></button>` : ''}
${form.id === 'soulseek-connection-form' ? `<button type="button" class="btn btn-ghost" id="soulseek-test-connection">${icon('i-plugs-connected')}<span>测试连接</span></button>` : ''}
${form.id === 'notify-transports-form' ? `<button type="button" class="btn btn-ghost" id="notify-send-test">${icon('i-paper-plane-tilt')}<span>发送测试</span></button>` : ''}
 ${form.id === 'subsonic-connection-form' ? `<button type="button" class="btn btn-ghost" id="navidrome-test-connection">${icon('i-plugs-connected')}<span>测试连接</span></button>` : ''}
<span class="unsaved-status" aria-live="polite"></span>
<span class="saved-status" role="status"></span>
<span class="restart-hint">
 ${icon('i-arrow-clockwise')}
 一项或多项更改需要重新启动
 </span>
  `;
  form.appendChild(actions);
  actions.querySelector('.form-undo').addEventListener('click', () => {
    revertForm(form);
    actions.querySelector('button[type="submit"]')?.focus();
  });
}

// Ctrl+S (Cmd+S on a Mac) saves the card being edited: the one holding the keyboard, or else
// the only card with unsaved changes in the view on screen. A card in a hidden view is never
// saved; its view button carries the unsaved dot. Never the browser's own "save page".
document.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
  event.preventDefault();
  if (document.querySelector('.modal-backdrop:not([hidden])') || document.querySelector('#admin-cmd-palette:not([hidden])')) return;
  const pane = document.querySelector('section[data-pane].active');
  let form = document.activeElement?.closest('form[data-section], #raw-form');
  if (!form) {
    const unsaved = pane
      ? Array.from(pane.querySelectorAll('form[data-section].unsaved')).filter(card => !card.closest('[hidden]'))
      : [];
    if (unsaved.length === 1) form = unsaved[0];
    else if (pane?.dataset.pane === 'raw' && rawDirty) {
      // The settings file's edits live in its Edit view: show that view, then save from it.
      showView('raw', 'edit');
      form = rawForm;
    }
  }
  const submit = form?.querySelector('button[type="submit"]');
  if (form && submit && !submit.disabled && !submit.closest('[hidden]')) form.requestSubmit(submit);
});

// What a save said, in the card's own bar: a tick and the time, or what went wrong.
function saveStatus(form, message, kind = 'ok') {
  const status = form?.querySelector('.saved-status');
  if (!status) return;
  status.className = `saved-status ${kind}`;
  status.innerHTML = message
    ? `${icon(kind === 'error' ? 'i-x-circle-fill' : kind === 'busy' ? 'i-circle-notch' : 'i-check-circle-fill')}<span>${esc(message)}</span>`
    : '';
  if (kind === 'error' && srAlert) {
    srAlert.textContent = '';
    setTimeout(() => { srAlert.textContent = message; }, 50);
  }
}

// Builds the settings patch a form saves. A JSON field that does not parse stops the save
// rather than being sent as an empty list: that used to wipe every ListenBrainz per-user token
// on a single typo.
function collectPatch(form) {
  const patch = {};
  let needsRestart = false;
  let invalid = null;

  form.querySelectorAll('[name]').forEach(el => {
    if (invalid || !el.name?.includes('.')) return;
    // A control held by a switch above it or by a note still saves; one disabled by other code does not.
    if (el.disabled && !el.hasAttribute('data-held') && !el.hasAttribute('data-held-note')) return;
    // A select nobody could choose from has nothing to say; saving "" would clear a setting.
    if (el.tagName === 'SELECT' && el.options.length === 0) return;
    const [section, key] = el.name.split('.');
    patch[section] = patch[section] || {};
    let value;
    if (el.dataset.json === 'true') {
      try {
        value = JSON.parse(el.value || el.dataset.jsonEmpty || '[]');
        if (el.dataset.jsonEmpty === '{}'
            && (value === null || typeof value !== 'object' || Array.isArray(value))) {
          throw new Error("应为对象");
        }
      } catch {
        invalid = el;
        return;
      }
    } else if (el.type === 'checkbox') value = el.checked;
    else if (el.type === 'number' || el.type === 'range' || el.dataset.number === 'true') {
      value = el.value === '' ? null : Number(el.value);
      if (Number.isNaN(value)) value = null;
    } else value = el.value;
    patch[section][key] = value;

    if (el.dataset.restart === 'true' && isFieldDirty(el)) {
      needsRestart = true;
    }
  });

  return { patch, needsRestart, invalid };
}

// Saves one card and answers true when it was saved, false when nothing was sent or the save
// failed (the card's own bar says which). A second call while one runs gets the same answer, so a
// card never has two requests out. It reads and fills only this card.
function saveForm(form) {
  if (form._saving) return form._saving;
  const run = saveFormRun(form).finally(() => { form._saving = null; });
  form._saving = run;
  return run;
}

async function saveFormRun(form) {
  if (form.id === 'library-actions-form') {
    const dry = form.querySelector('[name="LibraryActions.DryRun"]');
    if (currentSettings?.LibraryActions?.DryRun && dry && !dry.checked
        && !(await askConfirm("停止试运行？", "从下一次检查开始，添加到动作播放列表中的歌曲，或者如果评级打开则进行评级的歌曲，会将真实文件移动到 Soulcold 的垃圾箱。", "关闭试运行", true))) return false;
  }
  if (form.id === 'radio-discovery-form' && !syncRadioDiscoveryInput()) return false;
  if (form.id === 'genre-form' && !syncGenreMappingsInput()) return false;
  if (form.id === 'library-actions-list-form' && !syncLibraryActionsInput()) return false;
  if (form.id === 'lastfm-account-form' && !(await lastFmAccountMaySave(form))) return false;

  // What is sent and what will count as saved are read together, so an edit typed while the
  // request is out stays "Unsaved".
  const sent = captureForm(form);
  const { patch, needsRestart, invalid } = sent.patch;
  if (invalid) {
    const holder = invalid.dataset.errorFor ? document.getElementById(invalid.dataset.errorFor) : null;
    const message = "这不是有效的 JSON，因此未保存任何内容。";
    if (holder) {
      holder.textContent = message;
      holder.hidden = false;
    }
    saveStatus(form, message, 'error');
    // A field folded into "More settings" is opened, so the error is where focus lands.
    invalid.closest('details')?.setAttribute('open', '');
    invalid.focus();
    return false;
  }
  form.querySelectorAll('.field-error[data-json-error]').forEach(el => { el.hidden = true; });

  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  saveStatus(form, 'Saving…', 'busy');
  let reread = true;

  try {
    const response = await api('/api/admin/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) throw await failure(response, "没有保存。检查这些值并重试。");

    // The JSON configuration provider reloads asynchronously after the atomic
    // write. Give it one watcher tick before testing a newly saved connection, and before
    // asking which saved settings are still waiting on a restart.
    if (form.id === 'lidarr-connection-form' || needsRestart) await wait(600);
    try {
      const settingsResponse = await api('/api/admin/settings', { cache: 'no-store' });
      if (!settingsResponse.ok) throw await failure(settingsResponse, "已保存。重新加载页面以查看当前值。");
      currentSettings = await settingsResponse.json();
    } catch {
      // Saved, but the page could not re-read the result; say which, rather than "Save failed".
      reread = false;
    }
    if (form.id === 'lidarr-connection-form') await loadLidarrOptions();
    renderOctoAddresses();
    renderRestartPending();
    refreshStatus();
    if (form.id === 'trusted-proxies-form') renderTrustedProxies();
    // The scrobbling card reads the running settings, which catch up with the file a moment later.
    if (form.dataset.section === 'lastfm' || form.dataset.section === 'lastfm-scrobble') setTimeout(loadLastFmScrobbling, 700);
    // The re-check offer follows the account's key, which this save may have changed.
    if (form.dataset.section === 'checks-account') setTimeout(loadReviewSweep, 700);
    // Station status sits beside the radio switches, so it is read again once they are saved.
    if (form.dataset.section === 'lastfm-radio' || form.dataset.section === 'lastfm-personalized') loadRadioStatus();
    if (form.dataset.section === 'downloads') syncAsianScriptsHold();
    if (form.dataset.section === 'lidarr-connection') syncLidarrGets();
    if (form.dataset.section === 'lidarr-gets' || form.dataset.section === 'lidarr-connection') {
      syncHeartSourcePaused();
    }
    if (form.dataset.section === 'generated-playlists-draw') renderNewShareMirror();
    if (form.dataset.section === 'listenbrainz') syncLbReach();
    if (form.dataset.section === 'lastfm') loadRadioKeyState();
    if (form.dataset.section === 'radio-sources') setTimeout(loadMusicGraph, 700);
    if (form.dataset.section === 'animated-art') setTimeout(loadAnimatedArt, 700);
    if (form.dataset.section === 'prefetch') setTimeout(loadPrefetch, 700);
    if (form.dataset.section === 'own-library') setTimeout(() => ownLibraryCard()?.refresh(), 700);
    if (form.dataset.section === 'backup') setTimeout(loadBackup, 700);
    if (['subsonic', 'library'].includes(form.dataset.section)) refreshLibraryStatus();
    if (form.id === 'trusted-proxies-form') syncProxyFold();
    // The source order redraws so the Mornye row follows the saved switch and address, and the Mornye
    // now card asks again once the running settings have caught up with the file.
    if (form.dataset.section?.startsWith('spotiflac')) {
      renderHeartSourceOrder();
      syncMornyeNotifyRow();
      syncAsianScriptsHold();
      setTimeout(loadMornyeNow, 700);
    }
    // The re-check offer on the Verify card follows the saved match score.
    if (form.dataset.section === 'soulseek-verify' || form.dataset.section?.startsWith('library-actions')) {
      setTimeout(loadReviewSweep, 700);
    }
    if (form.dataset.section === 'library-actions-checks') setTimeout(loadYoutubeCheck, 700);
    if (form.dataset.section === 'library-actions-tags') setTimeout(loadTagCheck, 700);
    if (form.dataset.section?.startsWith('library-actions')) setTimeout(loadQualityUpgrade, 700);
    if (form.dataset.section === 'subsonic-behavior') { syncOutsideMusicPages(); setTimeout(() => { loadQualityUpgrade(); loadOutsideMusicSource(); }, 700); }
    if (typeof syncLanguagePick === 'function' && form.querySelector('#f-tag-language-pick')) syncLanguagePick();
    form.querySelector('.form-actions')?.classList.remove('dirty');
    // A saved admin password is only ever shown as the placeholder; the typed value should not
    // stay in the page after it has been saved. A field changed since it was sent keeps its text,
    // and a cleared key stays empty.
    sent.entries.forEach(entry => {
      const input = entry.el;
      if (input.type !== 'password' || !input.name) return;
      const [section, key] = input.name.split('.');
      const saved = currentSettings?.[section]?.[key];
      if (input.value === entry.value && saved && saved === currentSettings?._meta?.SecretPlaceholder) {
        input.value = saved;
        entry.value = saved;
      }
    });
    form._snapshot = sent.entries;
    form.dataset.saved = fingerprintOf(sent.entries);
    updateDirty(form);
    const at = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    saveStatus(form, !reread ? "已保存。重新加载页面以查看当前值。"
      : needsRestart ? `保存在${at}。重新启动 Soulcold 以应用它。`
      : `保存在 ${at}`);
    return true;
  } catch (err) {
    saveStatus(form, failureWords(err, "没有保存。检查这些值并重试。"), 'error');
    return false;
  } finally {
    submit.disabled = false;
  }
}

// A row whose control saves the moment it changes. Quick changes to one key share a run: it
// waits a moment, sends the latest state, and sends again only if the state moved while the
// request was out. `was` is the state the control showed before this change (a switch passes
// the opposite of `want`), `restore(state)` puts the control back without firing change, and
// `after()` runs once after a run that saved.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const inlineRuns = new Map();   // key -> {confirmed, wanted, done}; exists only while a run is active
let INLINE_SETTLE_MS = 300;     // how long a run waits for more changes before it sends

function saveInline(key, {was, want, save, restore, row, after}) {
  const active = inlineRuns.get(key);
  if (active) { active.wanted = want; return active.done; }
  const run = {confirmed: was, wanted: want};
  inlineRuns.set(key, run);
  run.done = (async () => {
    let saved = false;
    let failed = null;
    try {
      await wait(INLINE_SETTLE_MS);
      while (run.wanted !== run.confirmed) {
        const sent = run.wanted;
        try { await save(sent); run.confirmed = sent; saved = true; }
        catch (error) { failed = error; break; }
      }
    } finally { inlineRuns.delete(key); }
    if (failed) { restore(run.confirmed); syncDependents(); savedMark(row, {error: failed}); return; }
    if (saved) {
      savedMark(row);
      try { await after?.(); } catch (error) { console.warn(error); }
    }
  })();
  return run.done;
}

function inlineBusy(key) { return inlineRuns.has(key); }

// The "Saved" tick beside a row's control, or the line under its description saying why the row
// did not save. The tick's span keeps its room while hidden, so the control never moves.
function savedMark(row, {error} = {}) {
  if (!row) return;
  const holder = row.querySelector('.set-info') ?? row;
  const old = holder.querySelector('.set-save-error');
  let mark = row.querySelector('.set-saved');
  if (error) {
    if (mark) { clearTimeout(mark._hide); mark.classList.remove('is-shown'); }
    old?.remove();
    const words = failureWords(error, "没有保存。稍后再试一次。");
    if (!words) return;
    const line = document.createElement('div');
    line.className = 'set-save-error';
    line.setAttribute('role', 'alert');
    line.textContent = words;
    holder.appendChild(line);
    return;
  }
  old?.remove();
  if (!mark) {
    mark = document.createElement('span');
    mark.className = 'set-saved';
    mark.setAttribute('role', 'status');
    const control = row.lastElementChild;
    if (control && control !== holder) row.insertBefore(mark, control);
    else row.appendChild(mark);
  }
  clearTimeout(mark._hide);
  mark.textContent = '';
  mark.innerHTML = `${icon('i-check-circle-fill')}<span>已保存</span>`;
  mark.classList.add('is-shown');
  mark._hide = setTimeout(() => mark.classList.remove('is-shown'), 2150);
}
// ── end Saving

document.querySelectorAll('form[data-section]').forEach(form => {
  ensureSaveBar(form);

  // Restart hint: shown while a restart-required field differs from what is saved.
  // Unsaved changes: re-checked on every edit, and on row changes that fire no input event
  // (drag to reorder, a preset loaded, a rule removed), coalesced to one check per frame.
  let pendingCheck = false;
  const scheduleDirtyCheck = () => {
    if (pendingCheck) return;
    pendingCheck = true;
    requestAnimationFrame(() => {
      pendingCheck = false;
      const dirty = Array.from(form.querySelectorAll('[data-restart="true"]'))
        .some(el => isFieldDirty(el));
      form.querySelector('.form-actions')?.classList.toggle('dirty', dirty);
      updateDirty(form);
    });
  };
  form.addEventListener('input', scheduleDirtyCheck);
  form.addEventListener('change', scheduleDirtyCheck);
  new MutationObserver(scheduleDirtyCheck).observe(form, { childList: true, subtree: true });

  form.addEventListener('submit', event => {
    event.preventDefault();
    saveForm(form);
  });
});

// Heart acquisition is a short priority chain, not a workflow graph. Keep all
// sources visible so disabling one never destroys the user's chosen order.
const heartSourceMeta = {
  Soulseek: { title: 'Soulseek', detail: "FLAC 来自 Soulseek", mark: 'b-slskd' },
  Mornye: { title: 'Mornye', detail: "FLAC 通过你的 Mornye 服务器", mark: 'i-plugs-connected' },
  YouTube: { title: 'YouTube', detail: "有损，采用下面的 YouTube 格式", mark: 'b-youtube' },
  Lidarr: { title: 'Lidarr', detail: "通过你的 Lidarr 获取整张专辑。给一首歌点喜欢，就会把它的专辑带进来。", mark: 'b-lidarr' },
};
let heartSourceSteps = [];
let draggedHeartSourceRow = null;
let draggedHeartSourcePointer = null;
let heartSourceDragGhost = null;

// A source this page has no words for stays in place, marked unknown, so it still saves as it
// came; a known source the answer lacks goes last with both switches off.
function normalizeHeartSourceSteps(steps) {
  const seen = new Set();
  const normalized = [];
  (Array.isArray(steps) ? steps : []).forEach(step => {
    const source = step?.Source ?? step?.source;
    if (typeof source !== 'string' || source === '' || seen.has(source)) return;
    seen.add(source);
    const legacyEnabled = step?.Enabled ?? step?.enabled ?? false;
    const row = {
      Source: source,
      SongEnabled: Boolean(step?.SongEnabled ?? step?.songEnabled ?? legacyEnabled),
      AlbumEnabled: Boolean(step?.AlbumEnabled ?? step?.albumEnabled ?? legacyEnabled),
    };
    if (!Object.hasOwn(heartSourceMeta, source)) row.unknown = true;
    normalized.push(row);
  });
  Object.keys(heartSourceMeta).forEach(source => {
    if (!seen.has(source)) normalized.push({ Source: source, SongEnabled: false, AlbumEnabled: false });
  });
  return normalized;
}

function renderHeartSourceOrder(steps = heartSourceSteps) {
  const list = document.getElementById('heart-source-order');
  if (!list) return;
  heartSourceSteps = normalizeHeartSourceSteps(steps);
  list.innerHTML = heartSourceSteps.map((step, index) => {
    const meta = step.unknown
      ? { title: esc(step.Source), detail: "本页不知道。重新加载即可更改它。", mark: '' }
      : heartSourceMeta[step.Source];
    return `
<div class="source-priority-row${step.SongEnabled || step.AlbumEnabled ? '' : ' is-disabled'}"
           data-source="${esc(step.Source)}" data-index="${index}"${step.unknown ? ' data-unknown' : ''}>
<button type="button" class="source-drag" draggable="true"
                aria-label="拖动 ${meta.title} 重新排序。使用箭头键移动它。"
                title="拖动可排序；方向键也可移动">
${icon('i-dots-six-vertical')}
</button>
 <span class="source-step" aria-hidden="true">${index + 1}</span>
<span class="source-copy">
<span class="source-title">${meta.mark ? icon(meta.mark) : ''}${meta.title}</span>
 <span class="source-detail">${step.Source === 'YouTube' ? youTubeSourceDetail() : meta.detail}</span>
</span>
<span class="source-heart-controls" role="group" aria-label="${meta.title} 喜欢类型">
<span class="source-heart-choice">
 <span class="source-heart-label">喜欢歌曲</span>
<label class="switch source-kind-switch">
<input type="checkbox" data-heart-kind="SongEnabled" aria-label="使用 ${meta.title} 喜欢歌曲" ${step.SongEnabled ? 'checked' : ''} />
 <span class="sw-track"></span><span class="sw-thumb"></span>
</label>
</span>
 <span class="source-heart-choice">
<span class="source-heart-label">喜欢专辑</span>
<label class="switch source-kind-switch">
<input type="checkbox" data-heart-kind="AlbumEnabled" aria-label="使用 ${meta.title} 喜欢专辑" ${step.AlbumEnabled ? 'checked' : ''} />
 <span class="sw-track"></span><span class="sw-thumb"></span>
</label>
</span>
 </span>
</div>`;
  }).join('');
  syncHeartSourceInput();
  list.querySelectorAll('.source-priority-row[data-unknown] [data-heart-kind]')
    .forEach(input => holdControl(input, true, "本页不知道。重新加载即可更改它。"));
  syncHeartSourcePaused();
  syncDependents();
}

// The YouTube format each download from YouTube lands as: its line under the choice, and the
// YouTube source's line in Source order.
const youTubeFormats = {
  Opus: {
    source: "作品，保存为 YouTube 发送的内容",
    help: "YouTube 的最佳音频，与 YouTube 发送的内容完全相同。",
  },
  M4a: {
    source: "M4A，保留为 YouTube 发送",
    help: "YouTube 的 AAC 音频，与 YouTube 发送的内容完全相同。",
  },
  Mp3: {
    source: "MP3，从 YouTube 再次编码",
    help: "再次从YouTube的音频编码，所以有点糟糕。",
  },
};

function youTubeFormat() {
  return youTubeFormats[document.getElementById('f-yt-format')?.value] ?? youTubeFormats.Opus;
}

function youTubeSourceDetail() {
  return youTubeFormat().source;
}

function updateYouTubeFormat() {
  const help = document.getElementById('yt-format-help');
  if (help) help.textContent = youTubeFormat().help;
  const detail = document.querySelector('.source-priority-row[data-source="YouTube"] .source-detail');
  if (detail) detail.textContent = youTubeSourceDetail();
}

document.getElementById('f-yt-format')?.addEventListener('change', updateYouTubeFormat);

function updateStreamSettings() {
  const waitForLossless = document.getElementById('f-wait-for-lossless-on-play')?.checked;
  const activeSource = waitForLossless ? 'Soulseek' : 'YouTube';
  document.querySelectorAll('[data-stream-source]').forEach(section => {
    section.hidden = section.dataset.streamSource !== activeSource;
  });
}

function syncPlaybackSourceControl() {
  const control = document.getElementById('f-playback-source');
  const wait = document.getElementById('f-wait-for-lossless-on-play');
  if (!control || !wait) return;
  control.value = wait.checked ? 'Soulseek' : 'YouTube';
}

document.getElementById('f-playback-source')?.addEventListener('change', event => {
  const wait = document.getElementById('f-wait-for-lossless-on-play');
  if (!wait) return;
  wait.checked = event.target.value === 'Soulseek';
  wait.dispatchEvent(new Event('input', { bubbles: true }));
  updateStreamSettings();
});

// ── Radio discovery slider ──
function clampDiscoveryPercent(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 50;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function discoveryRatioCopy(percent) {
  const p = clampDiscoveryPercent(percent);
  if (p === 0) return "只有熟悉的歌曲";
  if (p <= 7) return "大约每 20 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 12) return "大约每 10 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 17) return "大约每 7 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 22) return "大约每 5 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 27) return "大约每 4 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 32) return "每 10 首歌曲中约有 3 首对听众来说是新的";
  if (p <= 37) return "大约每 3 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 42) return "每 5 首歌曲中约有 2 首对听众来说是新的";
  if (p <= 47) return "不到一半的歌曲对听众来说是新的";
  if (p <= 52) return "大约每 2 首歌曲中就有 1 首对听众来说是新的";
  if (p <= 57) return "超过一半的歌曲对听众来说是新的";
  if (p <= 62) return "每 5 首歌曲中约有 3 首对听众来说是新的";
  if (p <= 68) return "每 3 首歌曲中约有 2 首对听众来说是新的";
  if (p <= 72) return "每 10 首歌曲中约有 7 首对听众来说是新的";
  if (p <= 77) return "每 4 首歌曲中约有 3 首对听众来说是新的";
  if (p <= 82) return "每 5 首歌曲中约有 4 首对听众来说是新的";
  if (p <= 87) return "每 6 首歌曲中约有 5 首对听众来说是新的";
  if (p <= 92) return "每 10 首歌曲中约有 9 首对听众来说是新的";
  if (p <= 99) return "几乎所有歌曲对于听众来说都是新的";
  return "只播放对听众来说新的歌曲";
}

function snapDiscoveryStep(value) {
  return Math.max(0, Math.min(100, Math.round(clampDiscoveryPercent(value) / 5) * 5));
}

function stepDiscoveryKey(current, key) {
  const cur = clampDiscoveryPercent(current);
  if (key === 'ArrowRight' || key === 'ArrowUp') {
    return Math.min(100, Math.floor(cur / 5) * 5 + 5);
  }
  if (key === 'ArrowLeft' || key === 'ArrowDown') {
    return Math.max(0, Math.ceil(cur / 5) * 5 - 5);
  }
  if (key === 'PageUp') {
    return Math.min(100, Math.floor(cur / 5) * 5 + 10);
  }
  if (key === 'PageDown') {
    return Math.max(0, Math.ceil(cur / 5) * 5 - 10);
  }
  if (key === 'Home') return 0;
  if (key === 'End') return 100;
  return null;
}

function syncDiscoverySlider(scope) {
  const root = scope || document;
  const slider = root.querySelector
    ? root.querySelector('#f-lastfm-discovery-percent')
    : document.getElementById('f-lastfm-discovery-percent');
  if (!slider) return;
  const pct = clampDiscoveryPercent(slider.value === '' ? 50 : slider.value);
  const badge = document.getElementById('discovery-percent-value');
  if (badge) badge.textContent = `${pct}%`;
  const ratio = document.getElementById('discovery-ratio-copy');
  if (ratio) ratio.textContent = discoveryRatioCopy(pct);
  const wrap = slider.closest ? slider.closest('.discovery-slider-wrap') : null;
  const pills = wrap ? wrap.querySelectorAll('[data-discovery-pill]') : document.querySelectorAll('[data-discovery-pill]');
  pills.forEach(pill => {
    const active = Number(pill.dataset.discoveryPill) === pct;
    pill.classList.toggle('active', active);
    pill.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function bindDiscoverySlider() {
  const slider = document.getElementById('f-lastfm-discovery-percent');
  if (!slider || slider.dataset.discoveryBound === '1') return;
  slider.dataset.discoveryBound = '1';
  slider.addEventListener('input', () => {
    const snapped = snapDiscoveryStep(slider.value);
    if (String(snapped) !== String(slider.value)) slider.value = String(snapped);
    syncDiscoverySlider();
  });
  slider.addEventListener('keydown', event => {
    const next = stepDiscoveryKey(slider.value, event.key);
    if (next === null) return;
    event.preventDefault();
    if (slider.disabled) return;
    slider.value = String(next);
    syncDiscoverySlider();
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const wrap = slider.closest ? slider.closest('.discovery-slider-wrap') : null;
  const pills = wrap ? wrap.querySelectorAll('[data-discovery-pill]') : document.querySelectorAll('[data-discovery-pill]');
  pills.forEach(pill => {
    pill.addEventListener('click', () => {
      if (slider.disabled || pill.disabled) return;
      const target = clampDiscoveryPercent(pill.dataset.discoveryPill);
      slider.value = String(target);
      syncDiscoverySlider();
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
}
bindDiscoverySlider();
// ── end Radio discovery slider ──

// Delegated, so buttons rendered later (the setup checklist) work the same way.
document.addEventListener('click', event => {
  const opener = event.target.closest('[data-open-tab]');
  if (opener) openTab(opener.dataset.openTab);
});

function syncHeartSourceInput() {
  const input = document.getElementById('f-heart-download-sources');
  const help = document.getElementById('heart-source-order-help');
  if (input) {
    input.value = JSON.stringify(heartSourceSteps.map(({ unknown, ...step }) => step));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (help) {
    const noneEnabled = !lidarrKeepsAlbums()
      && !heartSourceSteps.some(step => step.SongEnabled || step.AlbumEnabled);
    help.hidden = !noneEnabled;
    help.textContent = noneEnabled
      ? "所有来源都已关闭，因此喜欢的歌曲无法下载任何内容。"
      : '';
  }
  syncAlbumHeartsWarning();
}

function moveHeartSource(from, to) {
  if (from === to || from < 0 || to < 0 ||
      from >= heartSourceSteps.length || to >= heartSourceSteps.length) return;
  const [step] = heartSourceSteps.splice(from, 1);
  heartSourceSteps.splice(to, 0, step);
  renderHeartSourceOrder();
  document.querySelector(`.source-priority-row[data-index="${to}"] .source-drag`)?.focus();
}

const heartSourceList = document.getElementById('heart-source-order');
heartSourceList?.addEventListener('change', event => {
  if (!event.target.matches('[data-heart-kind]')) return;
  const row = event.target.closest('.source-priority-row');
  heartSourceSteps[Number(row.dataset.index)][event.target.dataset.heartKind] = event.target.checked;
  const step = heartSourceSteps[Number(row.dataset.index)];
  row.classList.toggle('is-disabled', !step.SongEnabled && !step.AlbumEnabled);
  syncHeartSourceInput();
});
heartSourceList?.addEventListener('keydown', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const from = Number(handle.closest('.source-priority-row').dataset.index);
  moveHeartSource(from, from + (event.key === 'ArrowUp' ? -1 : 1));
});
heartSourceList?.addEventListener('dragstart', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle) return;
  const row = handle.closest('.source-priority-row');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', row.dataset.source);
  const bounds = row.getBoundingClientRect();
  heartSourceDragGhost = row.cloneNode(true);
  heartSourceDragGhost.classList.add('source-drag-ghost');
  heartSourceDragGhost.setAttribute('aria-hidden', 'true');
  heartSourceDragGhost.style.width = `${bounds.width}px`;
  document.body.appendChild(heartSourceDragGhost);
  event.dataTransfer.setDragImage(
    heartSourceDragGhost,
    Math.max(0, Math.min(bounds.width, event.clientX - bounds.left)),
    Math.max(0, Math.min(bounds.height, event.clientY - bounds.top)));
  draggedHeartSourceRow = row;
  row.classList.add('is-dragging');
});
heartSourceList?.addEventListener('dragend', event => {
  event.target.closest('.source-priority-row')?.classList.remove('is-dragging');
  syncHeartSourceOrderFromDom();
  draggedHeartSourceRow = null;
  heartSourceDragGhost?.remove();
  heartSourceDragGhost = null;
});
heartSourceList?.addEventListener('dragover', event => {
  const target = event.target.closest('.source-priority-row');
  if (!target || !draggedHeartSourceRow || target === draggedHeartSourceRow) return;
  event.preventDefault();
  previewHeartSourceRowMove(target, event.clientY);
});
heartSourceList?.addEventListener('drop', event => {
  event.preventDefault();
});
heartSourceList?.addEventListener('pointerdown', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle || event.pointerType === 'mouse') return;
  event.preventDefault();
  draggedHeartSourcePointer = event.pointerId;
  draggedHeartSourceRow = handle.closest('.source-priority-row');
  draggedHeartSourceRow.classList.add('is-dragging');
  handle.setPointerCapture(event.pointerId);
});
heartSourceList?.addEventListener('pointermove', event => {
  if (event.pointerId !== draggedHeartSourcePointer || !draggedHeartSourceRow) return;
  const target = document.elementFromPoint(event.clientX, event.clientY)
    ?.closest('.source-priority-row');
  if (target) previewHeartSourceRowMove(target, event.clientY);
});
heartSourceList?.addEventListener('pointerup', finishHeartSourcePointerDrag);
heartSourceList?.addEventListener('pointercancel', finishHeartSourcePointerDrag);

function finishHeartSourcePointerDrag(event) {
  if (event.pointerId !== draggedHeartSourcePointer) return;
  draggedHeartSourceRow?.classList.remove('is-dragging');
  syncHeartSourceOrderFromDom();
  draggedHeartSourceRow = null;
  draggedHeartSourcePointer = null;
}

function previewHeartSourceRowMove(target, clientY) {
  if (!heartSourceList || !draggedHeartSourceRow || target === draggedHeartSourceRow) return;
  const afterTarget = clientY > target.getBoundingClientRect().top + target.offsetHeight / 2;
  heartSourceList.insertBefore(draggedHeartSourceRow, afterTarget ? target.nextSibling : target);
  refreshHeartSourceRowNumbers();
}

function refreshHeartSourceRowNumbers() {
  heartSourceList?.querySelectorAll('.source-priority-row').forEach((row, index) => {
    row.dataset.index = index;
    const number = row.querySelector('.source-step');
    if (number) number.textContent = String(index + 1);
  });
}

function syncHeartSourceOrderFromDom() {
  if (!heartSourceList) return;
  const bySource = new Map(heartSourceSteps.map(step => [step.Source, step]));
  heartSourceSteps = [...heartSourceList.querySelectorAll('.source-priority-row')]
    .map(row => bySource.get(row.dataset.source))
    .filter(Boolean);
  refreshHeartSourceRowNumbers();
  syncHeartSourceInput();
}

// ── Source use
// What the Soulseek, Mornye and Lidarr pages say about hearts, drawn from the status answer's
// heartSources: the source's place in Source order, why it is skipped, or that its switch is
// waiting for a restart. The server works out places and causes; this only words them.
const SOURCE_USE_HOLDERS = {
  Soulseek: 'source-use-soulseek',
  Mornye: 'source-use-mornye',
  Lidarr: 'source-use-lidarr',
};

function ord(n) {
  const lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
  return `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th'}`;
}

function phrase(kind, place) {
  if (!place) return null;
  return place.of === 1 ? `${kind} 的唯一一个` : `${place.of} 的 ${ord(place.position)} 为 ${kind}`;
}

function heartUseNote(entry, settings) {
  if (entry.pendingRestart === true) {
    return settings?.Soulseek?.Enabled === true ? SOULSEEK_RESTART_WORDS.on : SOULSEEK_RESTART_WORDS.off;
  }
  if (!entry.stepOn?.song && !entry.stepOn?.album) return null;
  if (entry.why === 'serviceOff') {
    return "它的行在“播放源与喜欢”中处于打开状态，但 Soulseek 在此页面上处于关闭状态，因此喜欢会跳过它。";
  }
  if (entry.why === 'mornyeOff') {
    const mornye = settings?.Spotiflac;
    return mornye?.Enabled === true && String(mornye?.Url ?? '').trim() === ''
      ? "它的行在“播放源与喜欢”中打开，但是 Mornye 还没有地址，所以喜欢跳过它。"
      : "它的行在“播放源与喜欢”中处于打开状态，但 Mornye 处于关闭状态，因此喜欢会跳过它。";
  }
  if (entry.why === 'notSetUp') {
    return "它的行在“播放源与喜欢”中已启用，但尚未设置，因此喜欢会跳过它。";
  }
  return null;
}

// One status entry in, the words under its page header out: {text, note}, or null with no entry.
function heartUseLine(entry, settings) {
  if (!entry) return null;
  const { song, album } = entry;
  let text;
  if (!song && !album) {
    text = "喜欢功能不使用这个。";
  } else if (song && album && song.position === album.position && song.of === album.of) {
    text = song.of === 1 ? "喜欢只用这个。" : `喜欢时使用这个：${ord(song.position)} of ${song.of}。`;
  } else {
    const parts = [phrase("喜欢歌曲", song), phrase("喜欢专辑", album)].filter(Boolean);
    const missing = !song ? "，不用于喜欢歌曲" : !album ? "，不用于喜欢专辑" : '';
    text = `喜欢时使用这个：${parts.join(', ')}${missing}。`;
  }
  return { text, note: heartUseNote(entry, settings) };
}

// A line is drawn again only when its words change, so a keyboard user on its link keeps focus
// through the 30 s status poll.
function renderSourceUse(status = lastStatus) {
  const entries = Array.isArray(status?.heartSources) ? status.heartSources : [];
  Object.entries(SOURCE_USE_HOLDERS).forEach(([source, id]) => {
    const holder = document.getElementById(id);
    if (!holder) return;
    const line = heartUseLine(entries.find(item => item?.source === source), currentSettings);
    const drawn = line ? `${line.text}|${line.note ?? ''}` : '';
    if (holder.dataset.drawn === drawn) return;
    holder.dataset.drawn = drawn;
    holder.hidden = !line;
    holder.innerHTML = line
      ? `<p class="source-use-line">${esc(line.text)} <button type="button" class="link-button" data-open-tab="downloads/download-sources">播放源与喜欢</button></p>`
        + (line.note ? `<p class="source-use-note">${esc(line.note)}</p>` : '')
      : '';
  });
}

// 'ready', 'off' (Use Mornye is off) or 'noAddress' (on, with no address), from the status
// answer's Mornye entry and the saved settings.
function mornyeRowLook(status) {
  const entry = Array.isArray(status?.heartSources)
    ? status.heartSources.find(item => item?.source === 'Mornye')
    : null;
  const mornye = currentSettings?.Spotiflac;
  if (entry?.why === 'mornyeOff') {
    return mornye?.Enabled === true && String(mornye?.Url ?? '').trim() === '' ? 'noAddress' : 'off';
  }
  if (!entry && mornye?.Enabled !== true) return 'off';
  return 'ready';
}

// Whether hearted albums go to Lidarr first and stay there, as saved.
function lidarrKeepsAlbums() {
  const lidarr = currentSettings?.Lidarr;
  return Boolean(lidarr?.KeepsAlbums && lidarr?.BaseUrl && lidarr?.ApiKey);
}

// Changes a class and a text, never an input, so it never marks the card unsaved.
function syncHeartSourcePaused(status = lastStatus) {
  const keeps = lidarrKeepsAlbums();
  const lidarr = document.querySelector('.source-priority-row[data-source="Lidarr"] .source-detail');
  if (lidarr) {
    lidarr.textContent = keeps
      ? "首先获取每张心仪的专辑并保留它，无论这里的顺序如何。在Lidarr页面设置。"
      : heartSourceMeta.Lidarr.detail;
  }
  const lidarrAlbum = document.querySelector(
    '.source-priority-row[data-source="Lidarr"] [data-heart-kind="AlbumEnabled"]',
  );
  if (lidarrAlbum) {
    holdControl(
      lidarrAlbum,
      keeps,
      "由 Lidarr 页面上的“把喜欢的专辑留给 Lidarr”控制。",
    );
  }
  const help = document.getElementById('heart-source-order-help');
  if (help && typeof heartSourceSteps !== 'undefined' && Array.isArray(heartSourceSteps)) {
    const noneEnabled = !keeps
      && !heartSourceSteps.some(step => step.SongEnabled || step.AlbumEnabled);
    help.hidden = !noneEnabled;
    help.textContent = noneEnabled
      ? "所有来源都已关闭，因此喜欢的歌曲无法下载任何内容。"
      : '';
  }
  if (typeof syncAlbumHeartsWarning === 'function') syncAlbumHeartsWarning();
  const row = document.querySelector('.source-priority-row[data-source="Mornye"]');
  if (!row) return;
  const look = mornyeRowLook(status);
  row.classList.toggle('is-paused', look !== 'ready');
  const detail = row.querySelector('.source-detail');
  if (detail) {
    detail.textContent = look === 'noAddress' ? "首先设置Mornye的地址"
      : look === 'off' ? "使用 Mornye 在其页面上已关闭"
      : heartSourceMeta.Mornye.detail;
  }
}

// Shown while Heart a song, get its album is on and no source on the list takes album hearts.
function syncAlbumHeartsWarning() {
  const warning = document.getElementById('album-on-song-warning');
  if (!warning) return;
  const on = Boolean(document.getElementById('f-download-album-on-song-star')?.checked);
  warning.hidden = !on || lidarrKeepsAlbums() || heartSourceSteps.some(step => step.AlbumEnabled);
}
document.getElementById('f-download-album-on-song-star')?.addEventListener('change', syncAlbumHeartsWarning);
// ── end Source use

// The count comes from _meta rather than a second fetch, so the button says how much it
// would actually forget. A button labelled "Forget rejected peers" on an empty list looks
// broken when clicking it changes nothing.
function renderRejectedPeerCount() {
  const button = document.getElementById('rejected-peers-clear');
  if (!button) return;
  const count = currentSettings?._meta?.RejectedPeerCount ?? 0;
  button.textContent = count > 0 ? `忘记${count}拒绝的对等节点${count === 1 ? '' : 's'}` : "尚未拒绝任何内容";
  button.disabled = count === 0;
}

const REJECTED_PEERS_FAILED = "无法忘记那些被拒绝的对等节点。稍后再试一次。";

document.getElementById('rejected-peers-clear')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const count = currentSettings?._meta?.RejectedPeerCount ?? 0;
  if (!count) return;
  if (!(await askConfirm(`忘记${count}拒绝的对等节点${count === 1 ? '' : 's'}？`, "这些文件再次可以下载。", '忘记'))) return;
  try {
    const response = await api('/api/admin/soulseek/rejected-peers/clear', { method: 'POST' });
    if (!response.ok) throw await failure(response, REJECTED_PEERS_FAILED);
    const body = await response.json();
    // Only the count changed. Reloading every form here threw away unsaved edits elsewhere.
    const settingsResponse = await api('/api/admin/settings', { cache: 'no-store' });
    if (!settingsResponse.ok) throw await failure(settingsResponse, "忘记了被拒绝的同行，但无法刷新计数。重新加载即可看到。");
    currentSettings = await settingsResponse.json();
    renderRejectedPeerCount();
    note(button, `忘记${body.cleared}拒绝了对等节点${body.cleared === 1 ? '' : 's'}。`);
  } catch (error) {
    note(button, failureWords(error, REJECTED_PEERS_FAILED), 'error');
  }
});

// ---- Keep playlists ready ------------------------------------------------
//
// One person's playlists that can hold songs not in the library yet, each picked or kept for
// being played from most. A click saves at once.

let keepReadyUser = '';
let keepReadyView = null;

const KEEP_READY_KINDS = { import: 'Imported', mix: 'Mix', chart: 'Chart', family: "家庭播放列表" };

function keepReadyMeta(list) {
  const parts = [KEEP_READY_KINDS[list.kind] || 'Playlist'];
  if (!list.outside) {
    parts.push("每首歌都在曲库里");
  } else {
    parts.push(`${list.outside} 的 ${list.previewsReady} 准备就绪`);
    if (list.flacReady) parts.push(`${list.flacReady} 为 FLAC`);
  }
  return parts.join(' · ');
}

function keepReadyRow(list) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'kr-list';
  row.dataset.id = list.id;
  row.setAttribute('aria-pressed', String(!!list.picked));
  row.innerHTML = `<span class="kr-check">${icon('i-check')}</span>`
    + `<span class="kr-text"><span class="kr-name">${esc(list.name)}</span>`
    + `<span class="kr-meta">${esc(keepReadyMeta(list))}</span></span>`
    + (list.byMostPlayed ? "<span class=\"kr-tag\">播放最多的</span>" : '');
  row.addEventListener('click', () => keepReadyChange({ toggle: list.id }, row));
  return row;
}

const KEEP_READY_READ_WORDS = "无法加载播放列表。稍后再试一次。";
const KEEP_READY_SAVE_WORDS = "没有保存。稍后再试一次。";

function keepReadySay(text) {
  const line = document.getElementById('keep-ready-note');
  const noteRow = document.getElementById('keep-ready-note-row');
  if (line) line.textContent = text;
  if (noteRow) noteRow.hidden = !text;
}

// Reads one person's view and draws it. A person whose save is still running is left as the
// screen shows them: the save sends what is on screen, and an older read would draw over it.
async function loadKeepReady(user = keepReadyUser) {
  const card = document.getElementById('keep-ready-card');
  if (!card) return;
  let view;
  try {
    const query = user ? `?user=${encodeURIComponent(user)}` : '';
    const r = await api(`/api/admin/prefetch/keep-ready${query}`, { cache: 'no-store' });
    if (!r.ok) {
      const lists = document.getElementById('keep-ready-lists');
      const mostRow = document.getElementById('keep-ready-most-row');
      const personWrap = document.getElementById('keep-ready-person-wrap');
      if (lists) lists.hidden = true;
      if (mostRow) mostRow.hidden = true;
      if (personWrap) personWrap.hidden = true;
      throw await failure(r, KEEP_READY_READ_WORDS);
    }
    view = await r.json();
  } catch (error) {
    keepReadySay(failureWords(error, KEEP_READY_READ_WORDS));
    return;
  }
  if (inlineBusy(`keep-ready:${view.user || ''}`)) return;
  keepReadyView = view;
  keepReadyUser = view.user || '';
  renderKeepReady(view);
}

// Draws one person's view: the person picker, the Most played switch, the playlist rows and the
// line under them. It leaves a person alone while that person's save is running.
function renderKeepReady(view) {
  const card = document.getElementById('keep-ready-card');
  if (!card || inlineBusy(`keep-ready:${view.user || ''}`)) return;
  const lists = document.getElementById('keep-ready-lists');
  const mostRow = document.getElementById('keep-ready-most-row');
  const most = document.getElementById('f-keep-ready-most');
  const personWrap = document.getElementById('keep-ready-person-wrap');
  const person = document.getElementById('keep-ready-person');
  const user = view.user || '';
  const people = view.people || [];
  personWrap.hidden = people.length < 2;
  person.replaceChildren(...people.map(name => new Option(name, name, false, name === user)));
  card.classList.toggle('off', !view.enabled);
  mostRow.hidden = !user;
  most.checked = !!view.mostPlayed;
  // The row that had the focus keeps it through the redraw.
  const focused = document.activeElement?.closest?.('.kr-list')?.dataset.id;
  lists.replaceChildren(...view.lists.map(keepReadyRow));
  lists.hidden = view.lists.length === 0;
  if (focused) [...lists.children].find(row => row.dataset.id === focused)?.focus();

  let text = '';
  if (!user) text = "一旦有人播放过某些内容，播放列表就会显示在此处。";
  else if (!view.enabled) text = "打开提前下载歌曲以保持播放列表准备就绪。";
  else if (!view.lists.length) text = "这些播放列表都不能包含库中尚未存在的歌曲。导入的播放列表无需下载即可流式传输，混音和榜单显示在此处。";
  else if (view.mostPlayed && !view.listeningOn) text = "查找播放最多的播放列表需要开启收听记录，这样才会记录播放。";
  else if (view.keptCap && view.keptBytes >= view.keptCap) text = `${gigabytes(view.keptBytes)} 处的空间已满。提高空间以保持更多准备。`;
  else if (view.keptBytes) text = `${gigabytes(view.keptBytes)} 准备就绪。`;
  keepReadySay(text);
}

// What the picks and the Most played switch hold for a view, as one string a run can compare.
function keepReadyState(view) {
  const picked = view.lists.filter(list => list.picked).map(list => list.id).sort();
  return JSON.stringify([picked, !!view.mostPlayed]);
}

// A pick or the Most played switch saves at once, one run per person: quick changes share one
// request, and one made while a request is out goes in a second request with the whole set.
function keepReadyChange(change, source) {
  const view = keepReadyView;
  if (!view) return Promise.resolve();
  const user = keepReadyUser;
  const was = keepReadyState(view);
  if (change.toggle) {
    const list = view.lists.find(item => item.id === change.toggle);
    if (list) list.picked = !list.picked;
    source?.setAttribute('aria-pressed', String(!!list?.picked));
  }
  if (change.mostPlayed !== undefined) view.mostPlayed = change.mostPlayed;
  return saveInline(`keep-ready:${user}`, {
    was,
    want: keepReadyState(view),
    save: async sent => {
      const [lists, mostPlayed] = JSON.parse(sent);
      const r = await api('/api/admin/prefetch/keep-ready', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user, lists, mostPlayed }),
      });
      if (!r.ok) throw await failure(r, KEEP_READY_SAVE_WORDS);
    },
    restore: state => {
      // Only for the person on screen: another person's rows are never drawn from this one's state.
      if (keepReadyUser !== user || !keepReadyView) return;
      const [picked, mostPlayed] = JSON.parse(state);
      keepReadyView.lists.forEach(list => { list.picked = picked.includes(list.id); });
      keepReadyView.mostPlayed = mostPlayed;
      renderKeepReady(keepReadyView);
    },
    row: document.querySelector('#keep-ready-card > .set-row'),
    after: () => (keepReadyUser === user ? loadKeepReady(user) : undefined),
  });
}

document.getElementById('keep-ready-person')?.addEventListener('change', event => {
  loadKeepReady(event.currentTarget.value);
});
document.getElementById('f-keep-ready-most')?.addEventListener('change', event => {
  keepReadyChange({ mostPlayed: event.currentTarget.checked }, event.currentTarget.closest('.set-row'));
});

// ---- Get upcoming songs ahead ----------------------------------------------
//
// The card's status line: the songs ready, the space they take against the cap and what is
// left on the disk, and below it what is being downloaded now, what comes next and the last
// songs that could not be. Read from /api/admin/prefetch whenever the pane opens or the card
// is saved. Song names come from outside, so they go on the page as text.

function gigabytes(bytes) {
  const gb = (bytes || 0) / 1073741824;
  if (gb === 0) return "0GB";
  if (gb < 1) return `${Math.max(1, Math.round(gb * 1024))} MB`;
  return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

function songWords(song) {
  if (song?.artist && song?.title) return `${song.artist} - ${song.title}`;
  return song?.title || "一首歌";
}

// The line under Songs at once: how many songs download ahead at the same time right now, from
// the answer's effective values. Null when the answer lacks the fields (an older server).
function prefetchRoomLine(answer) {
  const room = answer?.room;
  if (!Number.isFinite(room)) return null;
  if (room >= 1) {
    const atOnce = answer.atOnce;
    if (!Number.isFinite(atOnce)) return null;
    return room < atOnce
      ? `现在立即${room}：比Soulseek页面上的一次下载数少一个。`
      : `现在就${room}。`;
  }
  if (room === 0) {
    const parallel = answer.parallelDownloads;
    if (!Number.isFinite(parallel)) return null;
    return parallel <= 1
      ? "当 Soulseek 页面上的一次下载次数为 1 时，不会提前下载任何内容。"
      : "尚未下载任何内容：Soulcold 一次下载一首歌曲，直到 Soulseek 完成下载到其自己的文件夹中。";
  }
  return null;
}

function renderPrefetchRoom(answer) {
  const holder = document.getElementById('prefetch-room');
  if (!holder) return;
  const line = prefetchRoomLine(answer);
  holder.hidden = !line;
  if (!line) {
    holder.textContent = '';
    return;
  }
  const link = "一次下载";
  const at = line.indexOf(link);
  holder.innerHTML = at < 0
    ? esc(line)
    : `${esc(line.slice(0, at))}<button type="button" class="link-button" data-open-tab="soulseek/downloads-at-once">${link}</button>${esc(line.slice(at + link.length))}`;
}

async function loadPrefetch() {
  loadKeepReady();
  const line = document.getElementById('prefetch-status');
  const activity = document.getElementById('prefetch-activity');
  const clear = document.getElementById('prefetch-clear');
  if (!line) return;
  let status;
  try {
    const r = await api('/api/admin/prefetch', { cache: 'no-store' });
    if (!r.ok) return;
    status = await r.json();
  } catch {
    return;
  }
  const parts = [
    `${status.ready}歌曲${status.ready === 1 ? '' : 's'}准备好了`,
    `${gigabytes(status.capBytes)} 的 ${gigabytes(status.usedBytes)}`,
  ];
  if (status.freeBytes != null) parts.push(`${gigabytes(status.freeBytes)} 免费`);
  line.textContent = parts.join(' · ');
  if (clear) clear.disabled = !status.ready;
  renderPrefetchRoom(status);

  const lines = [];
  if (status.enabled && status.paused) lines.push(`暂停：${status.paused}。`);
  if (status.running?.length) lines.push(`立即下载：${status.running.map(songWords).join(', ')}。`);
  if (status.next?.length) lines.push(`下一页：${status.next.map(songWords).join(', ')}。`);
  if (status.errors?.length) lines.push(`无法下载：${status.errors.join('; ')}。`);
  if (activity) {
    activity.replaceChildren(...lines.map(text => {
      const p = document.createElement('p');
      p.textContent = text;
      return p;
    }));
    activity.hidden = lines.length === 0;
  }
}

const PREFETCH_CLEAR_FAILED = "无法清除预先下载的歌曲。稍后再试一次。";

document.getElementById('prefetch-clear')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  if (!(await askConfirm("清除预先下载的歌曲吗？", "它们将从文件夹中删除，并在下次出现时重新下载。现在正在播放的歌曲会保留下来。", '清除', true))) return;
  try {
    const response = await api('/api/admin/prefetch/clear', { method: 'POST' });
    if (!response.ok) throw await failure(response, PREFETCH_CLEAR_FAILED);
    const body = await response.json();
    await loadPrefetch();
    note(button, `已删除${body.cleared}歌曲${body.cleared === 1 ? '' : 's'}。`);
  } catch (error) {
    note(button, failureWords(error, PREFETCH_CLEAR_FAILED), 'error');
  }
});

// ---- Genre mapping rules -------------------------------------------------
//
// An ORDERED list, not the pinned-stations editor: "applied in order, first match wins" is
// the whole semantics of the table, and an unordered editor cannot express it. Drag plus
// arrow keys, so reordering is never mouse-only.

let genreRules = [];

// Spread ...rule so a field a newer Octo adds is not erased when an older browser session
// edits a row, the same guard normalizeRadioStation makes.
function normalizeGenreRule(rule = {}) {
  return {
    ...rule,
    Id: rule.Id ?? rule.id ?? '',
    Pattern: rule.Pattern ?? rule.pattern ?? '',
    Genre: rule.Genre ?? rule.genre ?? '',
    Match: rule.Match ?? rule.match ?? 'Contains',
    Enabled: (rule.Enabled ?? rule.enabled ?? true) !== false,
  };
}

function escapeGenreAttr(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function renderGenreMappings(rules = genreRules) {
  const list = document.getElementById('genre-mapping-list');
  if (!list) return;
  genreRules = (Array.isArray(rules) ? rules : []).map(normalizeGenreRule);
  list.innerHTML = genreRules.map((rule, index) => `
<div class="source-priority-row genre-mapping-row${rule.Enabled ? '' : ' is-disabled'}" data-index="${index}">
<button type="button" class="source-drag" draggable="true"
                aria-label="拖动规则 ${index + 1} 重新排序。使用箭头键移动它。"
                title="拖动可排序；方向键也可移动">
${icon('i-dots-six-vertical')}
</button>
 <span class="source-step" aria-hidden="true">${index + 1}</span>
<input class="set-input" data-genre-field="Pattern" value="${escapeGenreAttr(rule.Pattern)}"
               placeholder="模式" aria-label="规则 ${index + 1} 图案" />
<input class="set-input" data-genre-field="Genre" value="${escapeGenreAttr(rule.Genre)}"
               placeholder="流派（留空则移除）" aria-label="规则 ${index + 1} 流派" />
<select class="set-input" data-genre-field="Match" aria-label="规则 ${index + 1} 匹配模式">
 <option value="Contains"${rule.Match === 'Contains' ? ' selected' : ''}>包含</option>
<option value="Exact"${rule.Match === 'Exact' ? ' selected' : ''}>精确</option>
</select>
 <label class="switch source-kind-switch">
<input type="checkbox" data-genre-field="Enabled" aria-label="启用规则 ${index + 1}" ${rule.Enabled ? 'checked' : ''} />
<span class="sw-track"></span><span class="sw-thumb"></span>
 </label>
<button class="btn btn-ghost btn-icon" type="button" data-genre-remove data-held-too aria-label="删除规则 ${index + 1}" title="移除此规则">${icon('i-trash')}</button>
</div>`).join('');
  syncGenreMappingsInput(false);
  syncDependents();
}

function readGenreMappingRows() {
  document.querySelectorAll('#genre-mapping-list .source-priority-row').forEach(row => {
    const rule = genreRules[Number(row.dataset.index)];
    if (!rule) return;
    row.querySelectorAll('[data-genre-field]').forEach(input => {
      const field = input.dataset.genreField;
      rule[field] = field === 'Enabled' ? input.checked : input.value;
    });
  });
}

function syncGenreMappingsInput(showErrors = true) {
  readGenreMappingRows();
  const input = document.getElementById('genre-mappings-json');
  const error = document.getElementById('genre-mapping-error');
  if (!input) return true;

  let message = '';
  const seen = new Set();
  for (const rule of genreRules) {
    const pattern = (rule.Pattern || '').trim().toLowerCase();
    if (!pattern) { message = "每条规则都需要一个模式。"; break; }
    if (pattern.length > 60) { message = `“${pattern}”长度超过 60 个字符。`; break; }
    // A later duplicate could never fire, so it is a mistake rather than a preference.
    if (seen.has(pattern)) { message = `“${pattern}”出现两次；只有第一个会匹配。`; break; }
    seen.add(pattern);
    if ((rule.Genre || '').trim().length > 60) { message = `“${pattern}”的类型超过 60 个字符。`; break; }
  }
  if (genreRules.length > 200) message = "最多 200 条规则。";

  if (error) {
    error.textContent = message;
    error.hidden = !message || !showErrors;
  }
  if (message) return false;

  input.value = JSON.stringify(genreRules.map(rule => ({
    ...rule,
    Pattern: (rule.Pattern || '').trim(),
    Genre: (rule.Genre || '').trim(),
  })));
  return true;
}

function moveGenreRule(from, to) {
  if (from === to || from < 0 || to < 0 || from >= genreRules.length || to >= genreRules.length) return;
  const [rule] = genreRules.splice(from, 1);
  genreRules.splice(to, 0, rule);
  renderGenreMappings();
  document.querySelector(`#genre-mapping-list .source-priority-row[data-index="${to}"] .source-drag`)?.focus();
}

function syncGenreUnknownRow() {
  const row = document.getElementById('genre-unknown-row');
  if (row) row.hidden = document.getElementById('f-genre-on-empty')?.value !== 'Unknown';
}

function renderGenreBlocklist(values) {
  const visible = document.getElementById('f-genre-blocklist');
  if (visible) visible.value = (Array.isArray(values) ? values : []).join(', ');
  syncGenreBlocklistInput();
}

function syncGenreBlocklistInput() {
  const visible = document.getElementById('f-genre-blocklist');
  const hidden = document.getElementById('genre-blocklist-json');
  if (!visible || !hidden) return;
  const entries = visible.value.split(',')
    .map(entry => entry.trim().replace(/\s+/g, ' ').toLowerCase())
    .filter(Boolean);
  hidden.value = JSON.stringify([...new Set(entries)]);
}

const genreMappingList = document.getElementById('genre-mapping-list');
genreMappingList?.addEventListener('input', () => syncGenreMappingsInput());
genreMappingList?.addEventListener('change', event => {
  if (event.target.matches('[data-genre-field="Enabled"]')) {
    readGenreMappingRows();
    renderGenreMappings();
    return;
  }
  syncGenreMappingsInput();
});
genreMappingList?.addEventListener('click', event => {
  if (!event.target.closest('[data-genre-remove]')) return;
  const row = event.target.closest('.source-priority-row');
  readGenreMappingRows();
  genreRules.splice(Number(row.dataset.index), 1);
  renderGenreMappings();
});
genreMappingList?.addEventListener('keydown', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  readGenreMappingRows();
  const from = Number(handle.closest('.source-priority-row').dataset.index);
  moveGenreRule(from, from + (event.key === 'ArrowUp' ? -1 : 1));
});

let draggedGenreRuleIndex = null;
genreMappingList?.addEventListener('dragstart', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle) return;
  const row = handle.closest('.source-priority-row');
  readGenreMappingRows();
  draggedGenreRuleIndex = Number(row.dataset.index);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', String(draggedGenreRuleIndex));
  row.classList.add('is-dragging');
});
genreMappingList?.addEventListener('dragover', event => {
  if (draggedGenreRuleIndex === null) return;
  if (event.target.closest('.source-priority-row')) event.preventDefault();
});
genreMappingList?.addEventListener('drop', event => {
  const target = event.target.closest('.source-priority-row');
  if (draggedGenreRuleIndex === null || !target) return;
  event.preventDefault();
  moveGenreRule(draggedGenreRuleIndex, Number(target.dataset.index));
  draggedGenreRuleIndex = null;
});
genreMappingList?.addEventListener('dragend', event => {
  event.target.closest('.source-priority-row')?.classList.remove('is-dragging');
  draggedGenreRuleIndex = null;
});

// Fetched, never duplicated here: a second copy of the preset in JS is a table the dashboard
// and the tests could disagree about.
document.getElementById('genre-preset-broad')?.addEventListener('click', async () => {
  readGenreMappingRows();
  const existing = genreRules.filter(rule => rule.Pattern || rule.Genre).length;
  if (existing > 0 && !(await askConfirm(`替换你的${existing}规则${existing === 1 ? '' : 's'}？`, "它们被替换为广泛的预设。在你按下“保存”之前，不会保存任何内容。", "替换规则"))) return;
  try {
    const response = await api('/api/admin/genre/presets');
    if (!response.ok) throw await failure(response, "Soulcold 无法加载预设。再试一次。");
    const body = await response.json();
    renderGenreMappings(body.broad);
    note(document.querySelector('#genre-form .genre-preset-actions'), `已加载 ${body.broad.length} 规则。保存即可申请。`, 'info');
  } catch (error) {
    note(document.querySelector('#genre-form .genre-preset-actions'), failureWords(error, "Soulcold 无法加载预设。再试一次。"), 'error');
  }
});
document.getElementById('genre-add-custom')?.addEventListener('click', () => {
  readGenreMappingRows();
  genreRules.push(normalizeGenreRule({ Pattern: '', Genre: '' }));
  renderGenreMappings();
});
document.getElementById('f-genre-on-empty')?.addEventListener('change', syncGenreUnknownRow);
document.getElementById('f-genre-blocklist')?.addEventListener('input', syncGenreBlocklistInput);

// Tag language: the select names the languages most people want; Other shows the code box,
// which is the field that saves. The select itself has no name and is never saved.
const TAG_LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'pt', 'ja'];

function syncLanguagePick() {
  const pick = document.getElementById('f-tag-language-pick');
  const code = document.getElementById('f-metadata-language');
  if (!pick || !code) return;
  const value = code.value.trim().toLowerCase();
  pick.value = value === '' ? '' : TAG_LANGUAGES.includes(value) ? value : 'other';
  const row = document.getElementById('tag-language-code-row');
  if (row) row.hidden = pick.value !== 'other';
}

document.getElementById('f-tag-language-pick')?.addEventListener('change', event => {
  const code = document.getElementById('f-metadata-language');
  const row = document.getElementById('tag-language-code-row');
  if (!code) return;
  const choice = event.target.value;
  if (choice === 'other') {
    if (row) row.hidden = false;
    // A listed code would read as that language again on the next load, so Other starts empty.
    if (TAG_LANGUAGES.includes(code.value.trim().toLowerCase())) {
      code.value = '';
      code.dispatchEvent(new Event('input', { bubbles: true }));
    }
    code.focus();
    return;
  }
  if (row) row.hidden = true;
  code.value = choice;
  code.dispatchEvent(new Event('input', { bubbles: true }));
});

// ---- Genre backfill ------------------------------------------------------
//
// Every call here is gated on a verified Navidrome admin session, because /api/admin has no
// authentication of its own and this one rewrites tags. A 401 prompts for credentials once
// and retries, reusing the browse sign-in the directory picker already uses.

let genreBackfillPoll = null;
let lastBackfillRun = null;
let backfillScopeInitialised = false;

const backfillScopeLabels = { OctoDownloads: "已下载 Soulcold", WholeLibrary: "整个曲库" };

async function genreBackfillFetch(url, options = {}, retry = true) {
  const response = await api(url, options);
  if (response.status === 401 && retry) {
    const holder = document.getElementById('genre-backfill-status');
    if (await browseAuthenticate(holder ?? document.createElement('div'))) {
      return genreBackfillFetch(url, options, false);
    }
  }
  return response;
}

function renderGenreBackfill(run) {
  const status = document.getElementById('genre-backfill-status');
  const results = document.getElementById('genre-backfill-results');
  if (!status || !results) return;

  const running = run.status === 'Running';
  const previewed = run.status === 'Completed' && run.dryRun;
  const scopeSelect = document.getElementById('genre-backfill-scope');
  // Apply writes whatever the CURRENT scope and rules produce, so it is only offered while both
  // still match what this preview was made from.
  const scopeChanged = previewed && scopeSelect && scopeSelect.value !== run.scope;
  const rulesChanged = previewed && run.settingsChanged === true;
  const hint = document.getElementById('genre-backfill-scope-hint');
  if (hint) {
    hint.hidden = !(scopeChanged || rulesChanged);
    hint.textContent = rulesChanged
      ? "在此预览之后，你的流派规则发生了变化。申请前再次预览。"
      : "你更改了哪些文件。申请前再次预览。";
  }

  document.getElementById('genre-backfill-cancel').hidden = !running;
  document.getElementById('genre-backfill-apply').hidden = !previewed || run.changed === 0 || scopeChanged || rulesChanged;
  document.getElementById('genre-backfill-resume').hidden = !run.canResume || run.settingsChanged === true;
  document.getElementById('genre-backfill-undo').hidden = !run.canUndo || running;
  document.getElementById('genre-backfill-preview').disabled = running;

  if (run.status === 'Idle') {
    status.innerHTML = '';
    results.innerHTML = '';
    return;
  }

  const label = {
    Running: run.dryRun ? 'Previewing' : 'Applying',
    Completed: run.dryRun ? "预览完成" : 'Finished',
    Cancelled: 'Canceled',
    Interrupted: 'Interrupted',
    Failed: 'Stopped',
  }[run.status] ?? run.status;

  const counts = [
    `${run.total} 个文件中的 ${run.processed}`,
    `${run.changed} 会改变`,
    run.cleared ? `${run.cleared} 已清除` : null,
    run.skipped ? `${run.skipped} 已跳过` : null,
    run.failed ? `${run.failed} 失败` : null,
  ].filter(Boolean).join(' · ');

  status.innerHTML = `
 <div class="set-info">
 <div class="set-info-t">${esc(label)}${run.dryRun ? '' : " （写作）"}</div>
 <div class="set-info-d">${esc(counts)}${run.reason ? `. ${esc(run.reason)}` : ''}</div>
</div>`;

  if (!run.preview?.length) {
    results.innerHTML = run.errors?.length
      ? `<div class="field-error" role="alert">${esc(run.errors[run.errors.length - 1])}</div>`
      : '';
    return;
  }

  // Reuses the config-sources table shell, which is a grid rather than a real <table>.
  const rows = run.preview.slice(0, 200).map(change => `
    <div class="config-row genre-change-row">
      <span class="key">${esc(change.path)}</span>
      <span class="value">${esc((change.before || []).join(', ')) || "<em>无</em>"}</span>
      <span class="value${change.action === 'Clear' ? ' empty' : ''}">${change.action === 'Clear' ? 'cleared' : esc((change.after || []).join(', '))}</span>
      <span class="value">${esc(change.rule || '')}</span>
    </div>`).join('');

  results.innerHTML = `
<div class="config-table">
<div class="config-row config-row-head genre-change-row">
 <span>文件</span><span>之前</span><span>之后</span><span>规则</span>
</div>
 ${rows}
</div>
${run.preview.length > 200 ? `<p class="set-info-d">显示${run.preview.length}更改的前 200 个。</p>` : ''}`;
}

async function loadGenreBackfill(retry = false) {
  const response = await genreBackfillFetch('/api/admin/genre/backfill', {}, retry);
  if (!response.ok) {
    // Signed out or Octo away: stop asking every two seconds; the page catches up when opened.
    if (genreBackfillPoll) { clearInterval(genreBackfillPoll); genreBackfillPoll = null; }
    return null;
  }
  const run = await response.json();
  // Accepted but still reading the library: show it as starting, or the page reads the last
  // run's answer right after Start and never begins watching.
  if (run.pending && run.status !== 'Running')
    Object.assign(run, { status: 'Running', starting: true, processed: 0, total: 0, changed: 0, preview: [] });
  const previous = lastBackfillRun;
  lastBackfillRun = run;

  // Open on the scope of a finished preview, so the Apply it offers is the one it describes.
  const scopeSelect = document.getElementById('genre-backfill-scope');
  if (!backfillScopeInitialised && scopeSelect && run.status === 'Completed' && run.dryRun && run.scope) {
    scopeSelect.value = run.scope;
  }
  backfillScopeInitialised = true;
  renderGenreBackfill(run);

  // The status line is not a live region (it rewrites every two seconds while running), so the
  // end of a run is announced once, here.
  if (previous?.status === 'Running' && run.status !== 'Running') {
    backfillNote(`${run.dryRun ? 'Preview' : "类型运行"} ${run.status === 'Completed' ? 'finished' : run.status.toLowerCase()}: ${run.changed} file(s)${run.dryRun ? " 会改变" : ' changed'}.`,
      run.status === 'Failed' ? 'error' : 'ok');
  }

  // Poll only while something is happening, so an idle dashboard is not making a request a
  // second forever.
  if (run.status === 'Running') {
    if (!genreBackfillPoll) genreBackfillPoll = setInterval(() => loadGenreBackfill(), 2000);
  } else if (genreBackfillPoll) {
    clearInterval(genreBackfillPoll);
    genreBackfillPoll = null;
  }
  return run;
}

function backfillNote(message, kind = 'ok') {
  noteOrToast(document.querySelector('#genre-backfill-actions .genre-preset-actions'), message, kind);
}

async function startGenreBackfill(dryRun, scopeOverride = null) {
  const scope = scopeOverride ?? document.getElementById('genre-backfill-scope')?.value ?? 'OctoDownloads';

  let confirmPath = null;
  if (scope === 'WholeLibrary' && !dryRun) {
    const current = await loadGenreBackfill();
    const expected = current?.musicPath ?? '';
    confirmPath = await askDialog({
      title: "将流派写入你的整个库？",
      message: `这会重写以下每个音频文件上的标签：
${expected}
，包括从未下载的音乐Soulcold。准确输入该路径以继续。`,
      confirm: "写流派", danger: true,
      input: { label: "音乐文件夹", placeholder: expected, mustEqual: expected },
    });
    if (confirmPath === null) return;
  }

  const response = await genreBackfillFetch('/api/admin/genre/backfill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope, dryRun, confirm: confirmPath }),
  });

  if (!response.ok) {
    backfillNote(failureWords(await failure(response, "Soulcold 无法启动它。再试一次。"), "Soulcold 无法启动它。再试一次。"), 'error');
    return;
  }
  backfillNote(dryRun ? "预览。什么也没写。" : "应用更改。", 'info');
  await loadGenreBackfill();
}

document.getElementById('genre-backfill-preview')?.addEventListener('click', () => startGenreBackfill(true));
document.getElementById('genre-backfill-scope')?.addEventListener('change', () => {
  if (lastBackfillRun) renderGenreBackfill(lastBackfillRun);
});
document.getElementById('genre-backfill-apply')?.addEventListener('click', async () => {
  const run = await loadGenreBackfill();
  if (!run || run.settingsChanged) return;
  const scopeLabel = backfillScopeLabels[run.scope] ?? run.scope;
  if (!(await askConfirm(`将新流派写入 ${run.changed} 文件${run.changed === 1 ? '' : 's'}？`, `在${scopeLabel}中。仅记录流派以进行撤消；标签库无法往返的任何其他内容都会丢失。`, "写流派", true))) return;
  // The previewed scope, not whatever the dropdown says by now.
  await startGenreBackfill(false, run.scope);
});
document.getElementById('genre-backfill-cancel')?.addEventListener('click', async () => {
  const response = await genreBackfillFetch('/api/admin/genre/backfill/cancel', { method: 'POST' });
  if (!response.ok) {
    backfillNote(failureWords(await failure(response, "Soulcold无法阻止它。再试一次。"), "Soulcold无法阻止它。再试一次。"), 'error');
    return;
  }
  backfillNote("在当前文件之后取消。", 'info');
  await loadGenreBackfill();
});
document.getElementById('genre-backfill-resume')?.addEventListener('click', async () => {
  const run = lastBackfillRun;
  // Resuming a preview writes nothing; resuming an apply writes tags, so it asks again.
  if (run && !run.dryRun
      && !(await askConfirm("恢复写作类型？", `来自 ${run.total} 的文件 ${run.processed + 1}。`, '继续'))) return;
  const response = await genreBackfillFetch('/api/admin/genre/backfill/resume', { method: 'POST' });
  if (!response.ok) { backfillNote(failureWords(await failure(response, "不能那样做。稍后再试一次。"), "不能那样做。稍后再试一次。"), 'error'); return; }
  await loadGenreBackfill();
});
document.getElementById('genre-backfill-undo')?.addEventListener('click', async () => {
  if (!(await askConfirm("放回流派吗？", "自上次撤消以来更改的每个文件都会恢复其类型。仅恢复流派，并且此后移动的文件保持不变。", "放回流派"))) return;
  const response = await genreBackfillFetch('/api/admin/genre/backfill/undo', { method: 'POST' });
  if (!response.ok) { backfillNote(failureWords(await failure(response, "不能那样做。稍后再试一次。"), "不能那样做。稍后再试一次。"), 'error'); return; }
  backfillNote("恢复流派。", 'info');
  await loadGenreBackfill();
});

// ---- Tidy the library -------------------------------------------------------------
// Two tasks, Artists and File layout. Preview (writes nothing), then apply what the preview
// showed: for Artists tags, a Navidrome scan, then whole album folders, with renames that lose
// stars only when ticked; for File layout folders, then songs one folder at a time. Every call
// needs the browse sign-in, like the genre re-tag.

let libraryTidyPoll = null;
// ---- File layout ----------------------------------------------------------------------
// The examples come from the server's own layout engine, so the page shows the path a download
// gets. Typing asks again after a short pause, and only the newest answer is drawn.

let layoutSeq = 0;
// The newest request made with the saved settings (on load, and after a save): the saved-layout
// notice is drawn from its answer, whatever typing has asked since.
let layoutSavedSeq = 0;
let layoutTimer = null;
let layoutLastField = null;
let layoutTypedAt = 0;
const LAYOUT_TYPING_PAUSE_MS = 800;

const layoutFields = {
  FolderTemplate: 'f-folder-template',
  FolderTemplateSingles: 'f-folder-template-singles',
  FolderTemplateCompilations: 'f-folder-template-compilations',
};

// Each template field's name on the card, and what Octo files by while a saved one is broken.
const layoutFieldWords = {
  FolderTemplate: { name: 'Albums', fallback: "新歌曲被归档为有组织的" },
  FolderTemplateSingles: { name: 'Singles', fallback: "单曲像专辑中的歌曲一样归档" },
  FolderTemplateCompilations: { name: 'Compilations', fallback: "合辑中的歌曲像专辑中的歌曲一样归档" },
};

function renderLayoutRows() {
  const custom = document.getElementById('f-folder-structure')?.value === 'Custom';
  document.querySelectorAll('[data-layout-custom]').forEach(row => { row.hidden = !custom; });
  document.querySelectorAll('.layout-template').forEach(fitLayoutTemplate);
}

function showLayoutProblems(problems) {
  for (const [field, id] of Object.entries(layoutFields)) {
    const holder = document.getElementById(`${id}-error`);
    const input = document.getElementById(id);
    if (!holder || !input) continue;
    const problem = problems.find(p => p.field === field);
    holder.hidden = !problem;
    // A name in braces never breaks across two lines.
    holder.textContent = problem ? problem.message.replace(/\{[^}]*\}/g, name => name.replace(/ /g, ' ')) : '';
    if (problem) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  }
}

// An example whose template has a problem says which field to fix rather than showing the path
// of the layout Octo would fall back to.
function showLayoutExamples(examples, failure, problems = []) {
  const holder = document.getElementById('layout-examples');
  if (!holder) return;
  const broken = new Set(problems.map(p => p.field));
  const waiting = examples.filter(example => example.field && broken.has(example.field));
  // Every example waiting on a fix is said once, not once per song.
  if (!failure && examples.length > 0 && waiting.length === examples.length) {
    const names = [...new Set(waiting.map(example => layoutFieldWords[example.field]?.name ?? 'layout'))];
    const which = names.length === 1 ? `${names[0]} 布局是` : `${names.join(' and ')} 布局是`;
    holder.innerHTML = `<div class="layout-example-wait layout-example-all">显示一次 ${esc(which)} 已修复。</div>`;
    return;
  }
  holder.innerHTML = failure
    ? `<div class="set-info-d">${esc(failure)}</div>`
    : examples.map(example => {
      const blocked = example.field && broken.has(example.field);
      const path = blocked
        ? `<span class="layout-example-wait">${esc(layoutFieldWords[example.field]?.name ?? 'layout')} 布局固定后显示。</span>`
        : `<code class="layout-example-p">${esc(example.path).replaceAll('/', '/<wbr>')}</code>`;
      return `
      <div class="layout-example">
        <span class="layout-example-k">${esc(example.label)}</span>
        ${path}
      </div>`;
    }).join('');
}

// A saved template can only be broken through .env or the config file (the card refuses to save
// one), and then Octo files by the fallback: the card says so until a saved layout is whole.
function showLayoutFallback(problems) {
  const holder = document.getElementById('layout-fallback');
  if (!holder) return;
  const lines = problems
    .map(p => layoutFieldWords[p.field])
    .filter(Boolean)
    .map(words => `保存的<strong>${esc(words.name)}</strong>布局有问题，所以${esc(words.fallback)}直到它被修复。`);
  holder.hidden = lines.length === 0;
  holder.innerHTML = lines.join(' ');
}

// The server's line when it could not save what it remembers of older layouts' folder names
// (the settings answer's LayoutCapsProblem); hidden while there is none.
function showLayoutCapsProblem(line) {
  const holder = document.getElementById('layout-caps-problem');
  if (!holder) return;
  holder.hidden = !line;
  holder.textContent = line || '';
}

// The Trusted proxies field (stored as Family:TrustedProxies, unchanged) and what Octo says
// beside it, from the settings answer's TrustedProxies: the value in use, the parts Octo cannot
// read (it skips them, and they mark the field), whether the environment is where it is set (then
// the field is read-only and the card has no Save), and the line for a proxy Octo met and does not
// trust.
function renderTrustedProxies() {
  const info = currentSettings?._meta?.TrustedProxies;
  const input = document.getElementById('f-trusted-proxies');
  if (!input || !info) return;
  input.value = info.Value ?? '';
  const fromEnvironment = info.FromEnvironment === true;
  input.disabled = fromEnvironment;
  const environment = document.getElementById('trusted-proxies-environment');
  if (environment) environment.hidden = !fromEnvironment;
  const bar = input.closest('form')?.querySelector('.form-actions');
  if (bar) bar.hidden = fromEnvironment;
  const rejected = Array.isArray(info.Rejected) ? info.Rejected : [];
  if (rejected.length) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  const problem = document.getElementById('trusted-proxies-rejected');
  if (problem) {
    problem.hidden = rejected.length === 0;
    problem.textContent = rejected.length
      ? `Soulcold 无法读取 ${rejected.map(part => `"${part}"`).join(', ')}，因此它会忽略 ${rejected.length === 1 ? 'it' : 'them'}。写入地址或网络，例如 172.18.0.0/16。`
      : '';
  }
  const fix = document.getElementById('trusted-proxies-fix');
  if (fix) {
    fix.hidden = !info.Fix;
    showProxyFix(fix, info.Fix || '');
  }
}

// The line quotes the value to set; the value goes on a line of its own, where it can be read and
// copied whole, with the words before and after it above and below.
function showProxyFix(holder, line) {
  const [, before, value, after] = /^(.*?)\s*"(.*)"\s*(.*)$/s.exec(line) ?? [];
  if (!value) {
    holder.textContent = line;
    return;
  }
  // After a value that ends the line only its full stop is left.
  const ends = !/\w/.test(after);
  holder.replaceChildren(ends ? `${before}:` : before, noticeValue(value), ...(ends ? [] : [after]));
}

// A value a notice asks for, whole on a line of its own.
function noticeValue(value) {
  const code = document.createElement('code');
  code.className = 'notice-value';
  code.textContent = value;
  return code;
}

async function loadLayoutPreview(saved = false) {
  const seq = ++layoutSeq;
  if (saved) layoutSavedSeq = seq;
  const value = id => document.getElementById(id)?.value ?? '';
  const body = {
    seq,
    folderStructure: value('f-folder-structure') || 'Flat',
    folderTemplate: value('f-folder-template'),
    folderTemplateSingles: value('f-folder-template-singles'),
    folderTemplateCompilations: value('f-folder-template-compilations'),
  };
  let answer;
  try {
    const response = await api('/api/admin/layout/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await failure(response, '');
    answer = await response.json();
  } catch {
    if (seq === layoutSeq) showLayoutExamples([], "现在无法显示该示例。保存仍然有效。");
    return;
  }
  const problems = answer.problems ?? [];
  if (saved && seq === layoutSavedSeq) showLayoutFallback(problems);
  // An answer to an older request is never drawn over a newer one.
  if (answer.seq !== layoutSeq) return;
  // A half-typed name is a mistake for a moment: a new one in the field being typed shows after a
  // pause or when the field is left. A fix shows at once.
  const typing = document.activeElement?.classList?.contains('layout-template') ? document.activeElement.id : null;
  const fresh = problems.some(p => layoutFields[p.field] === typing && document.getElementById(`${typing}-error`)?.hidden);
  const idle = Date.now() - layoutTypedAt;
  if (!saved && fresh && idle < LAYOUT_TYPING_PAUSE_MS) {
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(loadLayoutPreview, LAYOUT_TYPING_PAUSE_MS - idle);
    return;
  }
  showLayoutProblems(problems);
  showLayoutExamples(answer.examples ?? [], null, problems);
}

function scheduleLayoutPreview() {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(loadLayoutPreview, 250);
}

// A template is one line that grows to show all of itself (where the browser cannot size a field
// to its text), and Enter never starts a second line.
function fitLayoutTemplate(input) {
  if (!input.offsetParent) return;
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}

document.getElementById('f-folder-structure')?.addEventListener('change', () => {
  renderLayoutRows();
  loadLayoutPreview();
});
document.querySelectorAll('.layout-template').forEach(input => {
  input.addEventListener('input', () => {
    layoutTypedAt = Date.now();
    if (input.value.includes('\n')) input.value = input.value.replace(/\r?\n/g, '');
    fitLayoutTemplate(input);
    scheduleLayoutPreview();
  });
  input.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
  input.addEventListener('focus', () => { layoutLastField = input; });
  input.addEventListener('blur', () => { layoutTypedAt = 0; loadLayoutPreview(); });
});
document.getElementById('layout-names')?.addEventListener('click', event => {
  const button = event.target.closest('[data-layout-name]');
  if (!button) return;
  const input = layoutLastField ?? document.getElementById('f-folder-template');
  if (!input) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(button.dataset.layoutName, start, end, 'end');
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

let lastTidyRun = null;
let tidyScopeInitialised = false;
let tidyOffset = 0;
const TIDY_PAGE = 100;
const tidyTicked = new Set();

const tidyKindLabels = {
  Split: "文件夹分割",
  Respell: 'Spelling',
  Rename: 'Rename',
  Guest: 'Guests',
  Layout: "进入布局",
  Skip: "独自留下",
};

// What the card says for each task.
const TIDY_WORDS = {
  Artists: {
    desc: "新的下载记录在他们的第一位艺人下，每个艺人和嘉宾都有一个拼写，列在他们自己的标签中。这将使你库中已有的音乐保持一致。在你看到预览之前，什么都不会写。",
    scope: "每个文件都可以以任何一种方式读取，因为大多数库使用的拼写是获胜的方式。仅更改Soulcold所做的下载，或整个库，包括你自己的片段和购买。",
    notice: "<strong>首先备份你的音乐文件夹。</strong>应用会移动整个专辑文件夹，需要 Navidrome 0.55或更高版本才能保留星级、播放记录和播放列表。标有警告的重命名会失去旧艺人姓名的星级和评级，因此它仅在你勾选它时运行。撤消会将所有内容移回原处。",
    preview: "列出每项更改以及它保留的每个文件夹及其原因。什么也没写。",
    previewMore: "歌曲没有内容的文件夹会在 MusicBrainz 上查找，大约每秒一次，因此大型库可能需要第二次预览才能完成查询。",
    applyTitle: "整理这些艺人吗？",
    applyMessage: "首先重新标记文件，等待 Navidrome 扫描它们，然后移动整个专辑文件夹。这可能需要一段时间。",
    applyConfirm: 'Tidy',
    applying: "整理。首先是标签，然后是 Navidrome 扫描，然后是文件夹。",
    undoMessage: "将其专辑文件夹移回并恢复艺人标签。旧位置被占用的文件夹或此后更改的歌曲将保持原样。",
    wholeLibrary: "这会重新标记文件并将文件移动到以下任意位置：",
  },
  FileLayout: {
    desc: "新下载遵循文件布局。这会将你库中已有的歌曲移动并重命名，包括家庭成员的文件夹。歌曲 Lidarr 会按照 Lidarr 的命名保留下来。在你看到预览之前，不会移动任何内容。",
    scope: "仅移动 Soulcold 所做的下载，或整个库，包括你自己的片段和购买。",
    notice: "<strong>首先备份你的音乐文件夹。</strong>应用重命名文件夹，然后每次移动歌曲一次一个文件夹，每次仅在 Navidrome 未扫描且歌曲与上次扫描时看到的一样，因此每首歌曲都会保留其星级、播放记录和播放列表条目。这需要 Navidrome 0.55 或更高版本。一张专辑只会整体移动，歌词也会随着歌曲一起移动。撤消会将歌曲和文件夹恢复原状。",
    preview: "读取每个文件并列出哪些文件夹和歌曲将移至文件布局中，以及保留哪些文件夹和歌曲以及原因。什么也没写。",
    previewMore: '',
    applyTitle: "将这些歌曲移动到文件布局中吗？",
    applyMessage: "重命名文件夹，然后一次移动一个文件夹中的歌曲，每当 Navidrome 扫描时等待。这可能需要一段时间。",
    applyConfirm: 'Move',
    applying: "将歌曲移至文件布局中，一次一个文件夹。",
    undoMessage: "将其歌曲和文件夹移回原来的位置。一首歌曲如果原来的位置被取代，或者之后发生了变化，就会保持原样。",
    wholeLibrary: "这会移动并重命名以下位置的文件：",
  },
};

function tidyWords(task) {
  return TIDY_WORDS[task] ?? TIDY_WORDS.Artists;
}

function tidyTask() {
  return document.getElementById('library-tidy-task')?.value || 'Artists';
}

// The card's words for the task chosen, and the kinds its filter offers.
function showTidyTask(task) {
  const words = tidyWords(task);
  for (const [id, html] of [
    ['library-tidy-desc', words.desc],
    ['library-tidy-scope-desc', words.scope],
    ['library-tidy-notice', words.notice],
    ['library-tidy-preview-note', words.preview],
  ]) {
    const holder = document.getElementById(id);
    if (holder) holder.innerHTML = html;
  }
  // Only the Artists task asks MusicBrainz, so only it has more to say under Preview. An open
  // More folds through its own link before the link hides, so the link never says Less over nothing.
  const more = document.getElementById('library-tidy-preview-more');
  const moreToggle = document.querySelector('[aria-controls="library-tidy-preview-more"]');
  if (more) more.textContent = words.previewMore;
  if (moreToggle) {
    if (!words.previewMore && more && !more.hidden) moreToggle.click();
    moreToggle.hidden = !words.previewMore;
  }
  const kind = document.getElementById('library-tidy-kind');
  if (kind?.options) {
    for (const option of Array.from(kind.options)) {
      option.hidden = Boolean(option.dataset?.task) && option.dataset.task !== task;
    }
    if (Array.from(kind.options).some(option => option.value === kind.value && option.hidden)) kind.value = 'Changes';
  }
}

// Picks a task as the switch does.
function chooseTidyTask(task) {
  const select = document.getElementById('library-tidy-task');
  if (!select) return;
  select.value = task;
  document.querySelectorAll('.seg[data-seg-for="library-tidy-task"]').forEach(seg => syncSegment(seg, false));
  showTidyTask(task);
  if (lastTidyRun) renderLibraryTidy(lastTidyRun);
}

// A link that names a task (the File layout card's) opens this card with that task chosen.
function wireTidyTaskLinks(scope) {
  scope.querySelectorAll('[data-tidy-task]').forEach(link => link.addEventListener('click', event => {
    event.preventDefault();
    chooseTidyTask(link.dataset.tidyTask);
    if (typeof openTab === 'function') openTab('tags');
    if (typeof showView === 'function') showView('tags', 'library');
    const card = document.getElementById('library-tidy');
    requestAnimationFrame(() => {
      const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      card?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
      card?.querySelector('.seg button.active')?.focus({ preventScroll: true });
    });
  }));
}

// What a run did or plans, in folders and files for the File layout task.
function tidyCounts(run) {
  const layout = run.task === 'FileLayout';
  const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  let counts;
  if (run.mode === 'Preview') {
    counts = layout
      ? [n(run.files, "文件读取", "文件读取"), n(run.plannedMoves, "要移动的文件夹", "要移动的文件夹"), n(run.plannedFileMoves, "歌曲移动", "移动的歌曲")]
      : [n(run.files, "文件读取", "文件读取"), `${run.plannedRetags} 重新标记`, n(run.plannedMoves, "要移动的专辑文件夹", "要移动的专辑文件夹")];
    if (run.rows?.Skip) counts.push(`${run.rows.Skip} 独自一人`);
  } else {
    if (run.mode === 'Undo') {
      counts = layout
        ? [n(run.moved, "文件夹移回", "文件夹移回"), n(run.movedFiles, "歌曲移回", "歌曲移回")]
        : [n(run.moved, "文件夹移回", "文件夹移回"), n(run.retagged, "标签已恢复", "标签已恢复")];
    } else {
      counts = layout
        ? [n(run.moved, "文件夹已移动", "文件夹已移动"), n(run.movedFiles, "歌曲感动", "歌曲感动")]
        : [`${run.retagged} re-tagged`, n(run.moved, "专辑文件夹已移动", "专辑文件夹已移动")];
    }
    if (run.held) counts.push(`${run.held} 被阻止`);
    if (run.failed) counts.push(`${run.failed} 失败`);
  }
  return counts.join(' · ');
}

async function libraryTidyFetch(url, options = {}, retry = true) {
  const response = await api(url, options);
  if (response.status === 401 && retry) {
    const holder = document.getElementById('library-tidy-status');
    if (await browseAuthenticate(holder ?? document.createElement('div'))) {
      return libraryTidyFetch(url, options, false);
    }
  }
  return response;
}

function tidyNote(message, kind = 'ok') {
  noteOrToast(document.querySelector('#library-tidy-actions .genre-preset-actions'), message, kind);
}

function tidyExcluded() {
  return (document.getElementById('library-tidy-excluded')?.value ?? '')
    .split('\n').map(line => line.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
}

function renderLibraryTidy(run) {
  const status = document.getElementById('library-tidy-status');
  if (!status) return;
  const running = run.status === 'Running';
  const previewed = run.previewed === true;
  const scopeSelect = document.getElementById('library-tidy-scope');
  const scopeChanged = previewed && scopeSelect && scopeSelect.value !== run.scope;
  document.getElementById('library-tidy-scope-hint').hidden = !scopeChanged;
  const taskChanged = previewed && tidyTask() !== (run.task ?? 'Artists');
  const taskHint = document.getElementById('library-tidy-task-hint');
  if (taskHint) taskHint.hidden = !taskChanged;
  const layoutRefused = previewed && run.task === 'FileLayout' && run.layoutRefusal;

  const changes = Object.entries(run.rows ?? {})
    .filter(([kind]) => kind !== 'Skip').reduce((sum, [, count]) => sum + count, 0);
  const applyNote = document.getElementById('library-tidy-apply-note');
  applyNote.textContent = running
    ? "取消在当前文件之后停止它。"
    : layoutRefused
    ? run.layoutRefusal
    : previewed && !run.applyAllowed && run.applyBlockedReason
      ? run.applyBlockedReason
      : run.otherJob
        ? `${run.otherJob} 正在更改音乐文件夹。完成后即可申请。`
        : "预览完成后，对于预览过的相同文件。";

  document.getElementById('library-tidy-cancel').hidden = !running;
  document.getElementById('library-tidy-apply').hidden = !previewed || changes === 0 || scopeChanged
    || taskChanged || Boolean(layoutRefused) || !run.applyAllowed || Boolean(run.otherJob);
  document.getElementById('library-tidy-resume').hidden = !run.canResume || running;
  const undo = document.getElementById('library-tidy-undo');
  undo.hidden = !run.canUndo || running;
  document.getElementById('library-tidy-preview').disabled = running;
  document.getElementById('library-tidy-filter').hidden = !previewed && !run.rows?.Skip;

  if (run.status === 'Idle') {
    status.innerHTML = '';
    return;
  }
  const label = running
    ? (run.phase || (run.mode === 'Undo' ? '正在撤消' : run.mode === 'Apply' ? '正在应用' : '正在预览'))
    : {
        Completed: run.mode === 'Undo' ? "撤消完成" : run.mode === 'Apply' ? '已完成' : "预览完成",
        Cancelled: 'Canceled',
        Interrupted: 'Interrupted',
        Failed: 'Stopped',
      }[run.status] ?? run.status;
  const counts = tidyCounts(run);
  const unasked = run.lookupsNotAsked
    ? `<div class="set-info-d">MusicBrainz 尚未询问 ${run.lookupsNotAsked === 1 ? "1 个名字" : `${run.lookupsNotAsked} 个名字`}。再次预览询问下一批。</div>`
    : '';
  const held = run.heldRows?.length ? `
 <div class="tidy-held-t">被阻止</div>
 ${tidyTable(run.heldRows, false)}` : '';
  const errors = run.errors?.length
    ? `<div class="field-error" role="alert">${esc(run.errors[run.errors.length - 1])}</div>` : '';
  status.innerHTML = `
 <div class="set-info">
 <div class="set-info-t">${esc(label)}</div>
 <div class="set-info-d">${esc(counts)}${run.reason ? `. ${esc(run.reason)}` : ''}</div>
${unasked}
</div>
${held}${errors}`;
}

// A Layout row is one folder's songs: Leave out takes that whole folder, where an artist row's
// takes its artist folder.
function tidyLeaveOut(row) {
  return row.kind === 'Layout' ? row.path : row.path.split('/')[0];
}

// A row of the family pool's songs keeps `pool:` in its path for Leave out; it reads as
// members' songs.
function tidyShownPath(path) {
  return path.startsWith('pool:') ? `成员歌曲${path.slice('pool:'.length)}` : path;
}

// A path breaks after its slashes before it breaks inside a name.
function tidyPath(text) { return esc(text).replaceAll('/', '/<wbr>'); }

// The What column: the kind, then the path the row is about.
function tidyWhat(row) {
  const kind = esc(tidyKindLabels[row.kind] ?? row.kind);
  if (row.kind === 'Layout') return row.path.startsWith('pool:') ? `${kind}、成员歌曲` : kind;
  return row.path ? `${kind}: ${tidyPath(tidyShownPath(row.path))}` : kind;
}

function tidyTable(rows, withTicks) {
  const classes = 'config-row genre-change-row tidy-row';
  const table = `config-table tidy-table${rows.some(row => row.kind === 'Layout') ? ' layout' : ''}`;
  const body = rows.map(row => `
    <div class="${classes}">
      <span class="key">${withTicks && row.optIn
        ? `<label><input type="checkbox" data-tidy-tick="${esc(row.id)}"${tidyTicked.has(row.id) ? ' checked' : ''}> ${tidyWhat(row)}</label>`
        : tidyWhat(row)}</span>
      <span class="value" data-label="Before">${tidyPath(row.before || (row.kind === 'Layout' ? "音乐文件夹" : ''))}</span>
      <span class="value" data-label="After">${tidyPath(row.after || (row.kind === 'Layout' ? "音乐文件夹" : ''))}</span>
      <span class="value why">${tidyPath(row.evidence || '')}</span>
      <span class="tidy-act">${withTicks && row.path
        ? `<button class="btn btn-ghost btn-sm" type="button" data-tidy-exclude="${esc(tidyLeaveOut(row))}">省略</button>` : ''}</span>
    </div>`).join('');
  return `
<div class="${table}">
<div class="${classes} config-row-head">
 <span>什么</span><span>之前</span><span>之后</span><span>为什么</span><span></span>
 </div>
${body}
</div>`;
}

async function loadTidyRows() {
  const results = document.getElementById('library-tidy-results');
  const pager = document.getElementById('library-tidy-pager');
  if (!results || !lastTidyRun?.previewed && !lastTidyRun?.rows?.Skip) {
    if (results) results.innerHTML = '';
    if (pager) pager.hidden = true;
    return;
  }
  const kind = document.getElementById('library-tidy-kind')?.value ?? 'Changes';
  const response = await libraryTidyFetch(`/api/admin/tidy/rows?kind=${encodeURIComponent(kind)}&offset=${tidyOffset}&limit=${TIDY_PAGE}`, {}, false);
  if (!response.ok) return;
  const page = await response.json();
  results.innerHTML = page.rows.length ? tidyTable(page.rows, true) : "<p class=\"set-info-d\">这里什么都没有。</p>";
  pager.hidden = page.total <= TIDY_PAGE;
  const last = Math.min(page.offset + page.rows.length, page.total);
  document.getElementById('library-tidy-page-label').textContent =
    page.total ? `${page.total} 的 ${page.offset + 1} 至 ${last}` : '';
  document.getElementById('library-tidy-prev').disabled = page.offset === 0;
  document.getElementById('library-tidy-next').disabled = last >= page.total;
}

async function loadTidy(retry = false) {
  const response = await libraryTidyFetch('/api/admin/tidy', {}, retry);
  if (!response.ok) {
    if (libraryTidyPoll) { clearInterval(libraryTidyPoll); libraryTidyPoll = null; }
    return null;
  }
  const run = await response.json();
  if (run.pending && run.status !== 'Running') Object.assign(run, { status: 'Running', phase: 'Starting' });
  const previous = lastTidyRun;
  lastTidyRun = run;
  const scopeSelect = document.getElementById('library-tidy-scope');
  if (!tidyScopeInitialised && scopeSelect && run.previewed && run.scope) scopeSelect.value = run.scope;
  const excluded = document.getElementById('library-tidy-excluded');
  if (!tidyScopeInitialised && excluded && run.excluded?.length) excluded.value = run.excluded.join('\n');
  const shownTask = run.status !== 'Idle' ? run.task : run.undoTask;
  if (!tidyScopeInitialised && shownTask) chooseTidyTask(shownTask);
  else if (!tidyScopeInitialised) showTidyTask(tidyTask());
  tidyScopeInitialised = true;
  renderLibraryTidy(run);
  if (previous?.status === 'Running' && run.status !== 'Running') {
    const what = run.mode === 'Undo' ? '撤消' : run.mode === 'Apply' ? '整理' : '预览';
    tidyNote(`${what} ${run.status === 'Completed' ? 'finished' : run.status.toLowerCase()}.`,
      run.status === 'Failed' ? 'error' : 'ok');
  }
  if (run.status !== 'Running' && previous?.runId !== run.runId) {
    tidyOffset = 0;
    await loadTidyRows();
  } else if (!previous) {
    await loadTidyRows();
  }
  if (run.status === 'Running') {
    if (!libraryTidyPoll) libraryTidyPoll = setInterval(() => loadTidy(), 2000);
  } else if (libraryTidyPoll) {
    clearInterval(libraryTidyPoll);
    libraryTidyPoll = null;
  }
  return run;
}

async function postTidy(url, body) {
  const response = await libraryTidyFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    tidyNote(failureWords(await failure(response, "Soulcold 无法启动它。再试一次。"), "Soulcold 无法启动它。再试一次。"), 'error');
    return false;
  }
  await loadTidy();
  return true;
}

async function confirmTidyPath(run, action) {
  if (run.scope !== 'WholeLibrary') return '';
  return askDialog({
    title: `${action} 在你的整个曲库？`,
    message: `${tidyWords(run.task).wholeLibrary}
${run.musicPath}
包括从未下载过的音乐Soulcold。准确输入该路径以继续。`,
    confirm: action, danger: true,
    input: { label: "音乐文件夹", placeholder: run.musicPath, mustEqual: run.musicPath },
  });
}

document.getElementById('library-tidy-preview')?.addEventListener('click', async () => {
  const scope = document.getElementById('library-tidy-scope')?.value ?? 'OctoDownloads';
  tidyTicked.clear();
  if (await postTidy('/api/admin/tidy/preview', { scope, task: tidyTask(), excluded: tidyExcluded() })) {
    tidyNote("预览。什么也没写。", 'info');
  }
});
document.getElementById('library-tidy-scope')?.addEventListener('change', () => {
  if (lastTidyRun) renderLibraryTidy(lastTidyRun);
});
document.getElementById('library-tidy-task')?.addEventListener('change', () => {
  showTidyTask(tidyTask());
  if (lastTidyRun) renderLibraryTidy(lastTidyRun);
});
wireTidyTaskLinks(document);
document.getElementById('library-tidy-kind')?.addEventListener('change', () => {
  tidyOffset = 0;
  loadTidyRows();
});
document.getElementById('library-tidy-prev')?.addEventListener('click', () => {
  tidyOffset = Math.max(0, tidyOffset - TIDY_PAGE);
  loadTidyRows();
});
document.getElementById('library-tidy-next')?.addEventListener('click', () => {
  tidyOffset += TIDY_PAGE;
  loadTidyRows();
});
document.getElementById('library-tidy-results')?.addEventListener('change', event => {
  const id = event.target?.dataset?.tidyTick;
  if (!id) return;
  if (event.target.checked) tidyTicked.add(id); else tidyTicked.delete(id);
});
document.getElementById('library-tidy-results')?.addEventListener('click', event => {
  const folder = event.target?.dataset?.tidyExclude;
  if (!folder) return;
  const box = document.getElementById('library-tidy-excluded');
  const lines = tidyExcluded();
  if (!lines.includes(folder)) box.value = [...lines, folder].join('\n');
  tidyNote(`“${folder}”被省略。再次预览以查看没有它的计划。`, 'info');
});
document.getElementById('library-tidy-apply')?.addEventListener('click', async () => {
  const run = await loadTidy();
  if (!run || !run.applyAllowed) return;
  const words = tidyWords(run.task);
  const ticked = [...tidyTicked];
  const renames = ticked.length
    ? ` ${ticked.length === 1 ? "1 项你勾选的重命名将" : `${ticked.length} 项你勾选的重命名将`} 失去每个用户对老艺人的星级和评分。`
    : '';
  if (!(await askConfirm(words.applyTitle, `${words.applyMessage}${renames}`,
    words.applyConfirm, ticked.length > 0))) return;
  const confirm = await confirmTidyPath(run, words.applyConfirm);
  if (confirm === null) return;
  if (await postTidy('/api/admin/tidy/apply', { scope: run.scope, task: run.task ?? 'Artists', ticked, confirm })) {
    tidyNote(words.applying, 'info');
  }
});
document.getElementById('library-tidy-resume')?.addEventListener('click', async () => {
  const run = lastTidyRun;
  if (!run) return;
  const confirm = await confirmTidyPath(run, '继续');
  if (confirm === null) return;
  await postTidy('/api/admin/tidy/resume', { confirm });
});
document.getElementById('library-tidy-cancel')?.addEventListener('click', async () => {
  const response = await libraryTidyFetch('/api/admin/tidy/cancel', { method: 'POST' });
  if (!response.ok) {
    tidyNote(failureWords(await failure(response, "Soulcold无法阻止它。再试一次。"), "Soulcold无法阻止它。再试一次。"), 'error');
    return;
  }
  tidyNote("在当前文件之后取消。", 'info');
  await loadTidy();
});
document.getElementById('library-tidy-undo')?.addEventListener('click', async () => {
  if (!(await askConfirm("撤消最后的整理？", tidyWords(lastTidyRun?.undoTask).undoMessage, "撤消整齐"))) return;
  // The run this page showed, so an apply from another page since puts nothing back.
  if (await postTidy('/api/admin/tidy/undo', { run: lastTidyRun?.undoRun ?? null })) {
    tidyNote("取消整洁。", 'info');
  }
});

// ---- Mark explicit songs ----------------------------------------------------------
// Look up (writes nothing), then mark what the lookup found explicit or clean, then undo.
// Every call needs the browse sign-in, like the genre re-tag.

let explicitPoll = null;
let lastExplicitRun = null;
let explicitShow = '';

const explicitWords = { explicit: 'Explicit', clean: "干净的编辑", notExplicit: "不明确", unsure: 'Unsure' };

function explicitNote(message, kind = 'ok') {
  noteOrToast(document.querySelector('#explicit-backfill-actions .genre-preset-actions'), message, kind);
}

function renderExplicitBackfill(run) {
  const status = document.getElementById('explicit-backfill-status');
  const results = document.getElementById('explicit-backfill-results');
  const filter = document.getElementById('explicit-backfill-filter');
  if (!status || !results || !filter) return;
  const running = run.status === 'Running';
  document.getElementById('explicit-backfill-cancel').hidden = !running;
  document.getElementById('explicit-backfill-apply').hidden = running || !run.canApply;
  document.getElementById('explicit-backfill-apply').textContent = run.toWrite ? `标记${run.toWrite.toLocaleString()}歌曲${run.toWrite === 1 ? '' : 's'}` : "标记歌曲";
  document.getElementById('explicit-backfill-resume').hidden = running || !run.canResume;
  document.getElementById('explicit-backfill-undo').hidden = running || !run.canUndo;
  document.getElementById('explicit-backfill-preview').disabled = running;

  if (run.status === 'Idle') {
    status.innerHTML = '';
    results.innerHTML = '';
    filter.hidden = true;
    return;
  }

  const writing = run.mode === 'Apply';
  const undoing = run.mode === 'Undo';
  const label = running
    ? (writing ? "标记歌曲" : undoing ? "把标记拿出来" : "查找歌曲")
    : ({ Completed: '完成', Cancelled: '已停止', Interrupted: '已中断', Failed: '已停止' }[run.status] ?? run.status);
  const n = v => (v ?? 0).toLocaleString();
  const counts = writing || undoing
    ? [`${n(run.stepDone)} 首歌曲，共 ${n(run.stepTotal)} 首`, `${n(run.written)} ${undoing ? "放回去" : 'marked'}`,
       run.leftAlone ? `${n(run.leftAlone)} 自此改变，不理会` : null, run.failed ? `${n(run.failed)} 失败` : null]
    : [`查找了 ${n(run.total)} 首歌曲的 ${n(run.processed)}`, `${n(run.explicit)} 明确`, `${n(run.clean)}干净`,
       `${n(run.notExplicit)} 不明确`, `${n(run.unsure)} 不确定`,
       run.alreadyMarked ? `${n(run.alreadyMarked)} 已标记` : null, run.failed ? `${n(run.failed)} 不可读` : null];
  status.innerHTML = `
<div class="set-info">
<div class="set-info-t">${esc(label)}</div>
 <div class="set-info-d">${esc(counts.filter(Boolean).join(' · '))}${run.reason ? `. ${esc(run.reason)}` : ''}</div>
${running && run.lastSong ? `<div class="set-info-more">${esc(run.lastSong)}</div>` : ''}
</div>`;

  const kinds = ['explicit', 'clean', 'unsure', 'notExplicit'].filter(kind => (run[kind] ?? 0) > 0);
  filter.hidden = kinds.length === 0;
  filter.innerHTML = [['', 'All'], ...kinds.map(kind => [kind, explicitWords[kind]])].map(([kind, word]) =>
    `<button class="btn btn-ghost btn-sm" type="button" data-show="${kind}" aria-pressed="${explicitShow === kind}">${esc(word)}</button>`).join('');

  if (!run.rows?.length) {
    results.innerHTML = run.errors?.length ? `<div class="field-error" role="alert">${esc(run.errors[run.errors.length - 1])}</div>` : '';
    return;
  }
  const rows = run.rows.map(row => `
    <div class="config-row explicit-row">
      <span class="key">${esc(row.artist && row.title ? `${row.title} by ${row.artist}` : row.path)}</span>
      <span class="value${row.outcome === 'explicit' || row.outcome === 'clean' ? ' found-explicit' : ''}">${esc(explicitWords[row.outcome] ?? row.outcome)}${row.written ? ", 标记" : ''}</span>
      <span class="value">${esc(row.how)}</span>
    </div>`).join('');
  const shown = explicitShow ? (run[explicitShow] ?? 0) : (run.explicit + run.clean + run.notExplicit + run.unsure);
  results.innerHTML = `
<div class="config-table">
 <div class="config-row config-row-head explicit-row"><span>歌曲</span><span>找到</span><span>如何</span></div>
${rows}
 </div>
${shown > run.rows.length ? `<p class="set-info-d">显示${shown.toLocaleString()}中的${run.rows.length.toLocaleString()}。</p>` : ''}`;
}

async function loadExplicitBackfill(retry = false) {
  const query = explicitShow ? `?show=${encodeURIComponent(explicitShow)}` : '';
  const response = await genreBackfillFetch(`/api/admin/explicit/backfill${query}`, {}, retry);
  if (!response.ok) return null;
  const run = await response.json();
  const previous = lastExplicitRun;
  lastExplicitRun = run;
  renderExplicitBackfill(run);
  if (previous?.status === 'Running' && run.status !== 'Running') {
    explicitNote(run.reason || 'Finished.', run.status === 'Failed' ? 'error' : 'ok');
  }
  if (run.status === 'Running') {
    if (!explicitPoll) explicitPoll = setInterval(() => loadExplicitBackfill(), 2000);
  } else if (explicitPoll) {
    clearInterval(explicitPoll);
    explicitPoll = null;
  }
  return run;
}

async function explicitPost(path, body = null) {
  const response = await genreBackfillFetch(`/api/admin/explicit/backfill/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : null,
  });
  if (!response.ok) explicitNote(failureWords(await failure(response, "Soulcold 无法做到这一点。再试一次。"), "Soulcold 无法做到这一点。再试一次。"), 'error');
  return response.ok;
}

// A short run can be over before the first poll, so the note says how it ended, not that it began.
async function explicitStarted(words) {
  await new Promise(resolve => setTimeout(resolve, 600));
  const run = await loadExplicitBackfill();
  if (run && run.status !== 'Running') explicitNote(run.reason || 'Done.', run.status === 'Failed' ? 'error' : 'ok');
  else explicitNote(words, 'info');
}

document.getElementById('explicit-backfill-filter')?.addEventListener('click', event => {
  const button = event.target.closest('button[data-show]');
  if (!button) return;
  explicitShow = button.dataset.show;
  loadExplicitBackfill();
});
document.getElementById('explicit-backfill-preview')?.addEventListener('click', async () => {
  if (await explicitPost('preview')) {
    explicitNote("查找歌曲。什么也没写。", 'info');
    await loadExplicitBackfill();
  }
});
document.getElementById('explicit-backfill-resume')?.addEventListener('click', async () => {
  if (await explicitPost('resume')) await loadExplicitBackfill();
});
document.getElementById('explicit-backfill-cancel')?.addEventListener('click', async () => {
  if (await explicitPost('cancel')) {
    explicitNote("在当前歌曲后停止。", 'info');
    await loadExplicitBackfill();
  }
});
document.getElementById('explicit-backfill-apply')?.addEventListener('click', async () => {
  const run = await loadExplicitBackfill(true);
  if (!run?.canApply) return;
  const expected = run.musicPath ?? '';
  const confirm = await askDialog({
    title: `标记 ${run.toWrite.toLocaleString()} 歌曲${run.toWrite === 1 ? '' : 's'} 露骨还是干净？`,
    message: `这会将标记写入以下文件中：
${expected}
包括从未下载的音乐Soulcold。准确输入该路径以继续。`,
    confirm: "标记歌曲", danger: true,
    input: { label: "音乐文件夹", placeholder: expected, mustEqual: expected },
  });
  if (confirm === null) return;
  if (await explicitPost('apply', { confirm })) await explicitStarted("标记歌曲。");
});
document.getElementById('explicit-backfill-undo')?.addEventListener('click', async () => {
  if (!(await askConfirm("把标记拿回来？", "最后一次运行标记的每首歌曲都会失去其标记，但此后更改的文件除外。", "把他们带出去"))) return;
  if (await explicitPost('undo')) await explicitStarted("把标记拿出来。");
});

// ---- Cover art: the soft covers wall ------------------------------------------
// Scan (reads the songs only), pick on the wall, find better covers (looks the picked albums
// up, writes nothing), replace. One button at the bottom always says the next step. Undo puts
// every replaced cover back.

let coverPoll = null;
let lastCoverRun = null;
let coverControlsSet = false;
let coverPicked = new Set();
let coverListRunId = null;
let coverShowAll = false;
let coverPace = null;
const COVER_TILE_CAP = 600;

const coverEl = id => document.getElementById(id);

function coverNote(message, kind = 'ok') {
  note(coverEl('cover-head')?.closest('.cover-summary'), message, kind);
}

function coverRows(run) { return run?.preview || []; }

// Which rows can be picked right now: every soft album after a scan, only the ones with a
// larger cover after a preview, none while running or after a replace.
function coverPickable(run, row) {
  if (!run || run.status === 'Running' || run.undo) return false;
  if (run.mode === 'Scan') return true;
  if (run.mode === 'Preview') return row.result === 'found';
  return false;
}

function coverTile(run, row) {
  const pickable = coverPickable(run, row);
  const picked = pickable && coverPicked.has(row.id);
  const now = `/api/admin/covers/upgrade/thumb/${encodeURIComponent(row.id)}`;
  const found = `${now}?found=true`;
  // A preview shows the cover it found over the one the album has; once replaced, the album's
  // own cover is the new one, so it is shown alone.
  const showFound = row.result === 'found';
  const px = side => (side > 0 ? `${side} 像素` : "无盖");
  let badge;
  if (row.result === 'soft') badge = `<span class="cover-badge">${esc(px(row.fromSide))}</span>`;
  else if (row.result === 'found' && row.looksSame === false) badge = `<span class="cover-badge warn" title="这张封面与专辑当前的封面不一致。它可能来自另一个版本，或另一张同名专辑。">不同的艺人·${esc(px(row.toSide))}</span>`;
  else if (row.result === 'found') badge = `<span class="cover-badge">${esc(px(row.fromSide))} → ${esc(px(row.toSide))}</span>`;
  else if (row.result === 'upgraded') badge = `<span class="cover-badge done">${icon('i-check')}${esc(px(row.toSide))}</span>`;
  else badge = "<span class=\"cover-badge\">没什么大的</span>";
  const art = showFound
    ? `<img loading="lazy" alt="" src="${found}" onerror="this.src='${now}';this.onerror=null"><img class="cover-was" loading="lazy" alt="" src="${now}" onerror="this.remove()">`
    : row.result === 'upgraded'
      ? `<img loading="lazy" alt="" src="${now}" onerror="this.src='${found}';this.onerror=null">`
      : `<img loading="lazy" alt="" src="${now}" onerror="this.remove()">`;
  const name = `${row.album || "（无专辑）"} 由 ${row.artist}`;
  const sub = [row.artist, row.result === 'found' || row.result === 'upgraded' ? row.source : null].filter(Boolean).join(' · ');
  return `<button type="button" class="cover-tile" role="${pickable ? 'checkbox' : 'listitem'}" data-cover-id="${esc(row.id)}"
      ${pickable ? `aria-checked="${picked}"` : ''} ${!pickable && (row.result === 'none') ? 'aria-disabled="true"' : ''}
      aria-label="${esc(name)}" title="${esc(row.folder)}">
    <span class="cover-art">${art}${pickable ? `<span class="cover-check">${icon('i-check')}</span>` : ''}${badge}</span>
    <span class="cover-title">${esc(row.album || "（无专辑）")}</span>
    <span class="cover-artist">${esc(sub)}</span>
  </button>`;
}

function renderCoverBar(run) {
  const rows = coverRows(run);
  const running = run.status === 'Running';
  const pickableRows = rows.filter(row => coverPickable(run, row));
  const count = pickableRows.filter(row => coverPicked.has(row.id)).length;
  const go = coverEl('cover-go');
  const hint = coverEl('cover-hint');
  const countEl = coverEl('cover-count');

  coverEl('cover-stop').hidden = !running;
  // A scan is quick to start over, and starting over always uses the newest way of reading;
  // only lookups and replaces, which take minutes, are worth resuming.
  coverEl('cover-resume').hidden = running || !run.canResume || run.mode === 'Scan';
  coverEl('cover-undo').hidden = running || !run.canUndo;
  coverEl('cover-select').hidden = pickableRows.length === 0;
  go.hidden = true;
  countEl.textContent = '';
  hint.textContent = '';

  if (running) {
    hint.textContent = run.undo ? "把旧封面装回去。"
      : run.mode === 'Scan' ? "读取你的歌曲。没有任何内容被查找或更改。"
      : run.mode === 'Preview' ? "查找每张精选专辑，每张大约 3 秒。一切还没有改变。"
      : "更换封面。每个旧封面都被保留，因此你可以撤消。";
  } else if (run.undo) {
    hint.textContent = run.status === 'Completed' ? "Navidrome 正在把旧封面捡起来。" : (run.reason || '');
  } else if (run.mode === 'Scan' && pickableRows.length) {
    countEl.textContent = `已选择 ${count}`;
    hint.textContent = "为每个寻找更大的封面。一切还没有改变。";
    go.textContent = "寻找更好的封面";
    go.hidden = false;
  } else if (run.mode === 'Preview' && pickableRows.length) {
    countEl.textContent = `已选择 ${count.toLocaleString()}`;
    hint.textContent = "你的旧封面会保留下来，以便你可以撤消。";
    go.textContent = `更换 ${count} 盖 ${count === 1 ? '' : 's'}`;
    go.hidden = false;
  } else if (run.mode === 'Apply' && run.status === 'Completed') {
    hint.textContent = run.files ? "Navidrome 正在接他们。" : "没有什么需要更换的。";
  } else if (run.status === 'Cancelled' || run.status === 'Interrupted') {
    hint.textContent = run.mode === 'Scan' ? "中途停了下来。再次扫描即可查看每个专辑。" : (run.reason || "已停止。");
  }
  coverEl('cover-bar').hidden = run.status === 'Idle'
    || (go.hidden && coverEl('cover-stop').hidden && coverEl('cover-resume').hidden && coverEl('cover-undo').hidden && !hint.textContent);
}

function renderCovers(run) {
  if (!coverEl('cover-wall')) return;
  const rows = coverRows(run);
  const running = run.status === 'Running';

  // A fresh list from a finished run: pick everything worth carrying to the next step.
  if (!running && run.runId && run.runId !== coverListRunId) {
    coverListRunId = run.runId;
    coverShowAll = false;
    // A cover that does not look like the album's own is shown, not pre-picked: it may be
    // another edition, or another album that shares the name.
    coverPicked = new Set(rows.filter(row => coverPickable(run, row) && row.looksSame !== false).map(row => row.id));
  }

  const progress = coverEl('cover-progress');
  progress.hidden = !running;
  const byAlbum = run.albumsTotal > 0;
  const done = byAlbum ? run.albumsDone : run.songsTotal ? run.songsRead : run.processed;
  const all = byAlbum ? run.albumsTotal : run.songsTotal || run.total;
  const starting = running && (run.starting || !run.total);
  progress.classList.toggle('starting', starting);
  if (running && !starting) coverEl('cover-progress-fill').style.width = `${all ? Math.min(100, Math.round(100 * done / all)) : 0}%`;

  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  let head = '';
  let sub = '';
  if (run.status === 'Idle') head = '';
  else if (run.undo) {
    head = running ? "将封面放回去" : run.status === 'Completed' ? "封面放回原处" : "撤消已停止";
    sub = `${plural(run.files, 'song')}`;
  } else if (running && (run.starting || !run.total)) {
    head = "开始使用";
    sub = "列出你的歌曲";
  } else if (running) {
    head = { Scan: 'Scanning', Preview: "寻找更好的封面", Apply: "更换封面" }[run.mode] ?? 'Working';
    const of = (n, total, word) => `${total.toLocaleString()} ${word}${total === 1 ? '' : 's'} 的 ${n.toLocaleString()}`;
    sub = byAlbum ? of(run.albumsDone, run.albumsTotal, 'album')
      : run.songsTotal ? of(run.songsRead, run.songsTotal, 'song')
      : of(run.processed, run.total, 'folder');
    // Picked albums are matched in bulk alongside (barcodes, then Apple), said in the reason.
    if (run.reason) sub += ` · ${run.reason}`;
    // Time left from the pace so far, once there is enough of it to go on.
    if (byAlbum) {
      if (coverPace?.runId !== run.runId) coverPace = { runId: run.runId, at: Date.now(), done: run.albumsDone };
      const moved = run.albumsDone - coverPace.done;
      if (moved >= 3) {
        const left = (Date.now() - coverPace.at) / moved * Math.max(0, run.albumsTotal - run.albumsDone) / 1000;
        if (left >= 5) sub += left < 90 ? ` · 还剩 ${Math.round(left / 5) * 5} 秒` : ` · 大约还剩 ${Math.round(left / 60)} 分钟`;
      }
    }
  } else if (run.mode === 'Scan') {
    head = run.soft ? `${plural(run.soft, "专辑有一个小封面", "专辑有小封面")}` : "每个封面都很锋利";
    sub = `在 ${run.smallerThan} px${run.kept ? ` · ${run.kept} 已锋利` : ''} 下`;
  } else if (run.mode === 'Preview') {
    head = run.upgraded ? `找到${plural(run.upgraded, "更大的封面")}` : "没有找到更大的封面";
    const different = rows.filter(row => row.result === 'found' && row.looksSame === false).length;
    sub = [run.kept ? `${run.kept} 没有更大的东西` : '',
      different ? `${different} 看起来不同，未挑选` : ''].filter(Boolean).join(' · ');
  } else {
    head = run.upgraded ? `${plural(run.upgraded, 'cover')} 已替换` : "没有更换任何东西";
    sub = run.files ? `在${plural(run.files, 'song')}` : '';
  }
  if (!running && ['Cancelled', 'Interrupted', 'Failed'].includes(run.status)) head = `${head || 'Stopped'} (${run.status.toLowerCase()})`;
  coverEl('cover-head').textContent = head;
  coverEl('cover-sub').textContent = sub;

  coverEl('cover-empty').hidden = run.status !== 'Idle';
  const shown = coverShowAll ? rows : rows.slice(0, COVER_TILE_CAP);
  coverEl('cover-wall').innerHTML = run.undo ? '' : shown.map(row => coverTile(run, row)).join('');
  const more = coverEl('cover-more');
  const lastError = run.errors?.length ? run.errors[run.errors.length - 1] : '';
  more.hidden = !(rows.length > shown.length || lastError);
  more.innerHTML = [
    rows.length > shown.length ? `显示 ${rows.length} 的 ${shown.length}。 <button type="button" class="link-btn" id="cover-show-all">显示全部</button>选择全部包括其余的。` : '',
    lastError ? `<span class="field-error">${esc(lastError)}</span>` : '',
  ].filter(Boolean).join(' ');
  coverEl('cover-scan').disabled = running;
  renderCoverBar(run);
}

async function loadCoverUpgrade(retry = false) {
  const response = await genreBackfillFetch('/api/admin/covers/upgrade', {}, retry);
  if (!response.ok) {
    if (coverPoll) { clearInterval(coverPoll); coverPoll = null; }
    return null;
  }
  const run = await response.json();
  // Accepted but not started yet: show it as starting, so the page keeps watching and never
  // sits on the last run's results while a new one gets going.
  if (run.busy && run.status !== 'Running') Object.assign(run, { status: 'Running', starting: true, preview: [] });
  const previous = lastCoverRun;
  lastCoverRun = run;

  // Open on the settings of the wall on screen, so what is picked is what it describes.
  if (!coverControlsSet && run.status !== 'Idle' && !run.undo) {
    if (run.scope) coverEl('cover-scope').value = run.scope;
    if (run.smallerThan && [...coverEl('cover-threshold').options].some(o => o.value === String(run.smallerThan)))
      coverEl('cover-threshold').value = String(run.smallerThan);
    coverEl('cover-folder').checked = run.folderCovers;
    document.querySelectorAll(".seg[data-seg-for=\"cover-scope\"], .seg[data-seg-for=\"cover-threshold\"]").forEach(seg => syncSegment(seg, false));
  }
  coverControlsSet = true;
  renderCovers(run);

  if (previous?.status === 'Running' && run.status !== 'Running' && run.status === 'Failed')
    coverNote(run.reason || "奔跑停止了。", 'error');

  if (run.status === 'Running') {
    if (!coverPoll) coverPoll = setInterval(() => loadCoverUpgrade(), 1500);
  } else if (coverPoll) {
    clearInterval(coverPoll);
    coverPoll = null;
  }
  return run;
}

async function startCovers(mode, albums = null) {
  const run = lastCoverRun;
  // A pick belongs to the wall it was made on, so it runs with that wall's settings.
  const scope = albums ? run.scope : coverEl('cover-scope').value;
  const folderCovers = albums ? run.folderCovers : coverEl('cover-folder').checked;
  const smallerThan = albums ? run.smallerThan : Number(coverEl('cover-threshold').value || 1000);
  const response = await genreBackfillFetch('/api/admin/covers/upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope, mode, folderCovers, smallerThan, albums }),
  }, true);
  if (!response.ok) {
    coverNote(failureWords(await failure(response, "Soulcold 无法启动它。再试一次。"), "Soulcold 无法启动它。再试一次。"), 'error');
    return;
  }
  await loadCoverUpgrade();
}

function coverPickedIds() {
  return coverRows(lastCoverRun).filter(row => coverPickable(lastCoverRun, row) && coverPicked.has(row.id)).map(row => row.id);
}

coverEl('cover-scan')?.addEventListener('click', () => startCovers('Scan'));
coverEl('cover-scan-first')?.addEventListener('click', () => startCovers('Scan'));
coverEl('cover-folder')?.addEventListener('change', () => {
  if (lastCoverRun?.mode === 'Scan' && !lastCoverRun.undo) coverNote("再次扫描即可使用。", 'info');
});
coverEl('cover-wall')?.addEventListener('click', event => {
  const tile = event.target.closest('.cover-tile[role="checkbox"]');
  if (!tile || !lastCoverRun) return;
  const id = tile.dataset.coverId;
  if (coverPicked.has(id)) coverPicked.delete(id); else coverPicked.add(id);
  tile.setAttribute('aria-checked', String(coverPicked.has(id)));
  renderCoverBar(lastCoverRun);
});
coverEl('cover-more')?.addEventListener('click', event => {
  if (event.target.id !== 'cover-show-all' || !lastCoverRun) return;
  coverShowAll = true;
  renderCovers(lastCoverRun);
});
coverEl('cover-all')?.addEventListener('click', () => {
  coverPicked = new Set(coverRows(lastCoverRun).filter(row => coverPickable(lastCoverRun, row)).map(row => row.id));
  renderCovers(lastCoverRun);
});
coverEl('cover-none')?.addEventListener('click', () => {
  coverPicked = new Set();
  renderCovers(lastCoverRun);
});
coverEl('cover-go')?.addEventListener('click', async () => {
  const run = lastCoverRun;
  const ids = coverPickedIds();
  if (!run || !ids.length) { coverNote("首先至少选择一张专辑。", 'info'); return; }
  if (run.mode === 'Scan') { await startCovers('Preview', ids); return; }
  if (run.mode === 'Preview') {
    if (!(await askConfirm(`更换${ids.length}专辑${ids.length === 1 ? '' : 's'}的封面？`, "每个旧封面都会被保留，因此撤消会将它们放回原处。", "更换封面"))) return;
    await startCovers('Apply', ids);
  }
});
coverEl('cover-stop')?.addEventListener('click', async () => {
  const response = await genreBackfillFetch('/api/admin/covers/upgrade/cancel', { method: 'POST' });
  if (!response.ok) { coverNote("无法停下来。", 'error'); return; }
  coverNote("在当前专辑之后停止。", 'info');
  await loadCoverUpgrade();
});
coverEl('cover-resume')?.addEventListener('click', async () => {
  const response = await genreBackfillFetch('/api/admin/covers/upgrade/resume', { method: 'POST' });
  if (!response.ok) { coverNote(failureWords(await failure(response, "不能那样做。稍后再试一次。"), "不能那样做。稍后再试一次。"), 'error'); return; }
  await loadCoverUpgrade();
});
coverEl('cover-undo')?.addEventListener('click', async () => {
  if (!(await askConfirm("把旧封面放回去？", "升级后的每首歌曲都会恢复原来的封面。从那时起，感动的歌曲就保持原样。", "装上后盖"))) return;
  const response = await genreBackfillFetch('/api/admin/covers/upgrade/undo', { method: 'POST' });
  if (!response.ok) { coverNote(failureWords(await failure(response, "不能那样做。稍后再试一次。"), "不能那样做。稍后再试一次。"), 'error'); return; }
  await loadCoverUpgrade();
});

// ---- Library actions -----------------------------------------------------

let libraryActions = [];

// The name each action goes by on this page. Settings and the server keep the enum; an action
// this page does not know, from a newer server, shows as its enum.
const LIBRARY_ACTION_NAMES = {
  Delete: '删除',
  WrongSong: "唱错歌了",
  WrongVersion: "版本错误",
  BetterQuality: "更好的品质",
  Keep: '保留',
  WrongLyrics: "歌词错误",
  WrongCover: "封面错误",
  FixDuplicates: "修复重复项",
  CheckVersion: "检查版本",
};

function libraryActionName(action) {
  const key = String(action ?? '');
  return Object.hasOwn(LIBRARY_ACTION_NAMES, key) ? LIBRARY_ACTION_NAMES[key] : key;
}

// What each action does, under its name in the list.
const libraryActionLabels = {
  Delete: "删除文件并不再下载",
  WrongSong: "替换它，并阻止发送它的Soulseek用户",
  WrongVersion: "而是找到纯录音",
  BetterQuality: "仅用更好的 FLAC 副本替换它",
  Keep: "这首歌是对的，所以别再问了。不删除任何内容",
  WrongLyrics: "寻找其他歌词，不再显示这些歌词",
  WrongCover: "寻找另一个封面，永远不要再使用这个封面",
  FixDuplicates: "修复歌曲的每个副本，就像曲库健康所做的那样。需要删除于",
  CheckVersion: "检查文件是否是其标签所示的版本。没有改变任何东西",
};

function normalizeLibraryAction(action = {}) {
  return {
    ...action,
    Action: action.Action ?? action.action ?? '',
    Name: action.Name ?? action.name ?? '',
    Enabled: (action.Enabled ?? action.enabled ?? false) === true,
    // null and 0 mean different things: unset takes the built-in mapping, 0 means no rating
    // ever triggers this. Keep null as null rather than coercing it to a number.
    Rating: action.Rating ?? action.rating ?? null,
  };
}

function renderLibraryActions(actions = libraryActions) {
  const list = document.getElementById('library-action-list');
  if (!list) return;
  libraryActions = (Array.isArray(actions) ? actions : []).map(normalizeLibraryAction);

  // The head row labels the columns every row shares; with no rows the list stays empty.
  const head = libraryActions.length
    ? "<div class=\"lib-actions-head\" aria-hidden=\"true\"><span>动作</span><span>播放列表名称</span><span>星级</span><span>开启</span></div>"
    : '';
  list.innerHTML = head + libraryActions.map((action, index) => {
    const name = libraryActionName(action.Action);
    const detail = Object.hasOwn(libraryActionLabels, action.Action) ? libraryActionLabels[action.Action] : '';
    return `
<div class="source-priority-row library-action-row${action.Enabled ? '' : ' is-disabled'}" data-index="${index}">
<span class="source-copy">
<span class="source-title">${esc(name)}</span>
 <span class="source-detail">${esc(detail)}</span>
</span>
<input class="set-input" data-action-field="Name" value="${esc(action.Name)}"
               placeholder="播放列表名称" aria-label="${esc(name)} 播放列表名称" />
<select class="set-input" data-action-field="Rating" aria-label="${esc(name)} 星级">
 <option value="0"${Number(action.Rating) === 0 ? ' selected' : ''}>无</option>
${[1, 2, 3, 4, 5].map(star =>
            `<option value="${star}"${Number(action.Rating) === star ? ' selected' : ''}>${star}星级${star === 1 ? '' : 's'}</option>`).join('')}
</select>
<label class="switch source-kind-switch">
 <input type="checkbox" data-action-field="Enabled" aria-label="${esc(name)} 上" ${action.Enabled ? 'checked' : ''} />
<span class="sw-track"></span><span class="sw-thumb"></span>
</label>
</div>`;
  }).join('');
  syncLibraryActionsInput(false);
}

function syncLibraryActionsInput(showErrors = true) {
  document.querySelectorAll('#library-action-list .library-action-row').forEach(row => {
    const action = libraryActions[Number(row.dataset.index)];
    if (!action) return;
    row.querySelectorAll('[data-action-field]').forEach(input => {
      const field = input.dataset.actionField;
      if (field === 'Enabled') action.Enabled = input.checked;
      else if (field === 'Rating') action.Rating = Number(input.value);
      else action[field] = input.value;
    });
  });

  const input = document.getElementById('library-actions-json');
  const error = document.getElementById('library-action-error');
  if (!input) return true;

  let message = '';
  const ratings = new Map();
  for (const action of libraryActions) {
    const name = libraryActionName(action.Action);
    if ((action.Name || '').trim().length > 80) { message = `${name} 的播放列表名称长度超过 80 个字符。`; break; }
    const rating = Number(action.Rating) || 0;
    // A rating can only mean one thing, so two actions on the same star count is a mistake.
    if (rating > 0 && ratings.has(rating)) { message = `${ratings.get(rating)} 和 ${name} 都使用了 ${rating} 星。`; break; }
    if (rating > 0) ratings.set(rating, name);
  }

  if (error) { error.textContent = message; error.hidden = !message || !showErrors; }
  if (message) return false;

  input.value = JSON.stringify(libraryActions);
  return true;
}

function renderLibraryActionUsers(users) {
  const visible = document.getElementById('f-action-users');
  if (visible) visible.value = (Array.isArray(users) ? users : []).join(', ');
  syncLibraryActionUsers();
}

function syncLibraryActionUsers() {
  const visible = document.getElementById('f-action-users');
  const hidden = document.getElementById('action-users-json');
  if (!visible || !hidden) return;
  const entries = visible.value.split(',').map(entry => entry.trim()).filter(Boolean);
  hidden.value = JSON.stringify([...new Set(entries)]);
  syncAddMe();
}

// Add me: one press puts the signed-in admin on the allowed list. It shows only while there is a
// name to add (not with the recovery code) and the list does not hold it yet, in any case.
function syncAddMe() {
  const button = document.getElementById('action-users-add-me');
  const visible = document.getElementById('f-action-users');
  if (!button || !visible) return;
  const names = visible.value.split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean);
  const show = Boolean(signedInAs) && !names.includes(signedInAs.toLowerCase());
  button.hidden = !show;
  const label = button.querySelector('span');
  if (label) label.textContent = show ? `加我(${signedInAs})` : "加我";
}

// The warning while library actions are switched on, saved or not, and the calm line while off.
function syncLibraryActionsNotice() {
  const on = Boolean(document.getElementById('f-library-actions-enabled')?.checked);
  const warning = document.getElementById('library-actions-warning');
  const off = document.getElementById('library-actions-off');
  if (warning) warning.hidden = !on;
  if (off) off.hidden = on;
  const trash = document.getElementById('library-actions-warn-trash');
  if (trash && typeof manageHidden === 'function' && manageHidden('libraryactions')) {
    trash.textContent = "音乐应用程序要求删除的歌曲会移动到音乐文件夹内的垃圾箱中，并且仅在你清空垃圾箱时才会被删除。";
  }
}

const libraryActionList = document.getElementById('library-action-list');
libraryActionList?.addEventListener('input', () => syncLibraryActionsInput());
libraryActionList?.addEventListener('change', event => {
  if (event.target.matches('[data-action-field="Enabled"]')) { renderLibraryActions(libraryActions); return; }
  syncLibraryActionsInput();
});
document.getElementById('f-action-users')?.addEventListener('input', syncLibraryActionUsers);
document.getElementById('action-users-add-me')?.addEventListener('click', () => {
  const visible = document.getElementById('f-action-users');
  if (!visible || !signedInAs) return;
  const entries = visible.value.split(',').map(entry => entry.trim()).filter(Boolean);
  visible.value = [...entries, signedInAs].join(', ');
  visible.dispatchEvent(new Event('input', { bubbles: true }));
  visible.focus();
});
// Switching library actions on with nobody on the list would not save, so the signed-in admin
// goes on it and the note says so. With the recovery code there is no name, and nothing is filled.
document.getElementById('f-library-actions-enabled')?.addEventListener('change', event => {
  syncLibraryActionsNotice();
  const visible = document.getElementById('f-action-users');
  if (!event.target.checked || !visible || !signedInAs) return;
  if (visible.value.split(',').some(entry => entry.trim())) return;
  visible.value = signedInAs;
  visible.dispatchEvent(new Event('input', { bubbles: true }));
  note(visible, "加了你。空列表意味着没有人。", 'info');
});
onViewShow('libraryactions', 'setup', syncAddMe);

// The action history, Octo's questions and the ratings that did nothing all sit behind the admin
// browse session and read the same way: fetch, sign in once on a 401, then one row per entry.
// Each list says its own empty state and its own words for a failed read.
async function showSessionTable(holder, path, head, row, summary = () => '', { empty = "还什么都没有。", fallback = "无法加载此列表。尝试刷新。" } = {}) {
  if (!holder) return;
  holder.innerHTML = stateBlock('loading', 'Loading…');
  try {
    const response = await api(path, { credentials: 'same-origin' });
    if (response.status === 401) {
      needsAdminCard(holder, () => showSessionTable(holder, path, head, row, summary, { empty, fallback }));
      return;
    }
    if (!response.ok) throw await failure(response, fallback);
    const body = await response.json();
    const note = summary(body);
    const lead = note ? `<p class="set-info-d">${note}</p>` : '';

    if (!body.entries?.length) { holder.innerHTML = `${lead}${stateBlock('empty', empty)}`; return; }
    holder.innerHTML = `${lead}
      <div class="config-table">
        <div class="config-row config-row-head genre-change-row">
          ${head.map(label => `<span>${esc(label)}</span>`).join('')}
        </div>
        ${body.entries.map(entry => `
          <div class="config-row genre-change-row">${row(entry)}
          </div>`).join('')}
      </div>`;
  } catch (error) {
    holder.innerHTML = stateBlock('error', failureWords(error, fallback));
  }
}

// Who asked for an action. One started on this dashboard says so; the journal's `via` is
// "dashboard" for those and null, or missing on older rows, for an app.
function libraryActionWho(entry) {
  const who = String(entry.username || '') || "未命名";
  return entry.via === 'dashboard' ? `${who}（仪表板）` : who;
}

function showLibraryActionsHistory() {
  return showSessionTable(document.getElementById('library-actions-history'), '/api/admin/library-actions',
    ['Song', 'Action', 'Who', 'Result'], entry => `
            <span class="key">${esc(entry.artist)} - ${esc(entry.title)}</span>
            <span class="value">${esc(libraryActionName(entry.action))}${entry.dryRun ? " （试运行）" : ''}</span>
            <span class="value">${esc(libraryActionWho(entry))}</span>
            <span class="value">${esc(entry.state)}${entry.detail ? `: ${esc(entry.detail)}` : ''}${entry.blocksDownloads
              ? ` <button type="button" class="btn btn-ghost btn-sm" data-allow-download="${esc(entry.key)}">允许再次下载</button>`
              : ''}</span>`,
    () => '', { empty: "还没有采取任何行动。", fallback: "Soulcold 无法加载历史记录。再试一次。" });
}

// Recent actions shows one list at a time, picked by the Show choice. Once Show has been pressed,
// picking the other list loads it at once.
let recentActionsRead = false;

function pickRecentActions() {
  const pick = document.getElementById('library-actions-show')?.value === 'ratings' ? 'ratings' : 'history';
  const history = document.getElementById('library-actions-history');
  const ratings = document.getElementById('ignored-ratings-list');
  if (history) history.hidden = pick !== 'history';
  if (ratings) ratings.hidden = pick !== 'ratings';
  return pick;
}

function readRecentActions() {
  recentActionsRead = true;
  return pickRecentActions() === 'ratings' ? showIgnoredRatings() : showLibraryActionsHistory();
}

document.getElementById('library-actions-refresh')?.addEventListener('click', readRecentActions);
document.getElementById('library-actions-show')?.addEventListener('change', () => {
  if (recentActionsRead) readRecentActions();
  else pickRecentActions();
});

// A song removed with Delete from disk is not downloaded again until it is put back, or allowed here.
document.getElementById('library-actions-history')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-allow-download]');
  if (!button) return;
  button.disabled = true;
  try {
    const response = await api('/api/admin/library-actions/allow-download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: button.dataset.allowDownload }),
    });
    if (!response.ok) throw await failure(response, "Soulcold 无法允许此下载。再试一次。");
    toast("可以再次下载。");
    await showLibraryActionsHistory();
  } catch (error) {
    button.disabled = false;
    toast(failureWords(error, "Soulcold 无法允许此下载。再试一次。"), 'err');
  }
});

const noticeStates = {
  Waiting: "等待轮到",
  Queued: 'Asked',
  Kept: 'Kept',
  Acted: "采取行动",
  Dismissed: "已从播放列表中删除",
  Expired: 'Expired',
};

const noticeKinds = { Review: 'Review', Duplicates: 'Duplicate' };

// AcoustID's numbers on a question, when it gave any: "64% sure, needs 85%; closest: Artist - Title",
// or "it matched Artist - Title" when AcoustID named the recording.
function noticeScore(entry) {
  const parts = [];
  if (typeof entry.acoustIdScore === 'number' && !String(entry.reason || '').includes(`${entry.acoustIdScore}% sure`)) {
    parts.push(typeof entry.threshold === 'number'
      ? `${entry.acoustIdScore}%确定，需要${entry.threshold}%`
      : `${entry.acoustIdScore}%确定`);
  }
  const reason = String(entry.reason || '');
  if (entry.matched && !reason.includes(entry.matched)) parts.push(`它匹配 ${entry.matched}`);
  else if (!entry.matched && entry.closest && !reason.includes(entry.closest)) parts.push(`closest: ${entry.closest}`);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

// A question's person as the Who column shows it: Hidden where the server holds back who asked
// for a download.
function noticeWho(entry) {
  return entry.nameHidden ? 'Hidden' : String(entry.username || '');
}

document.getElementById('notices-refresh')?.addEventListener('click', () =>
  showSessionTable(document.getElementById('notices-list'), '/api/admin/notices',
    ['Song', 'Why', 'Who', 'Answer'], entry => `
            <span class="key">${esc(entry.artist)} - ${esc(entry.title)}</span>
            <span class="value">${esc(noticeKinds[entry.kind] || entry.kind)}: ${esc(entry.reason)}${esc(noticeScore(entry))}${entry.origin === 'LibrarySweep' ? " （来自曲库）" : ''}</span>
            <span class="value">${esc(noticeWho(entry))}</span>
            <span class="value">${esc(noticeStates[entry.state] || entry.state)}${entry.submitted ? "，发送至 AcoustID" : ''}</span>`,
    body => {
      const scan = body.duplicateScan;
      if (!scan) return '';
      const when = new Date(scan.atUtc).toLocaleString();
      return `上次重复扫描 ${esc(when)}：具有录制 ID 的 ${scan.tracks} 首歌曲，${scan.groups} 组 ${scan.groups === 1 ? '' : 's'}`
        + (scan.complete ? '.' : "但步行并没有结束，所以什么也没有解决。");
    }, { fallback: "Soulcold 无法加载问题。再试一次。" }));

// A star rating that asked for an action and got none says why, with the setting to change.
function showIgnoredRatings() {
  return showSessionTable(document.getElementById('ignored-ratings-list'), '/api/admin/library-actions/ignored-ratings',
    ['When', 'Song', 'Who', 'Why'], entry => `
<span class="value">${esc(new Date(entry.atUtc).toLocaleString())}</span>
<span class="key">${entry.title ? `${entry.artist ? `${esc(entry.artist)} - ` : ''}${esc(entry.title)}` : esc(entry.songId)}</span>
 <span class="value">${esc(entry.username || 'Unknown')}</span>
<span class="value">${esc(String(entry.rating))}${entry.rating === 1 ? '' : 's'}${esc(libraryActionName(entry.action))}：${esc(entry.reason)}</span>`,
    () => '', { empty: "最近的每一个星级评级都被采取了行动，或者没有。", fallback: "Soulcold 无法加载评级。再试一次。" });
}

document.getElementById('duplicates-scan')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await api('/api/admin/duplicates/scan', { method: 'POST' });
    if (!response.ok) throw await failure(response, "Soulcold 无法启动扫描。再试一次。");
    noteOrToast(button, "现在扫描。它找到的内容显示在“问题”下、“垃圾箱”和“历史记录”中。");
  } catch (error) {
    noteOrToast(button, failureWords(error, "Soulcold 无法启动扫描。再试一次。"), 'error');
  } finally {
    button.disabled = false;
    syncDependents();
  }
});

// ---- Review: the library check (#72) ----
const reviewSweepStates = { Off: 'Off', Paused: 'Paused', Waiting: 'Waiting', Running: 'Checking', Done: "最新" };

async function loadReviewSweep() {
  const status = document.getElementById('review-sweep-status');
  if (!status) return;
  try {
    const response = await api('/api/admin/review-sweep');
    if (!response.ok) throw await failure(response, "Soulcold 无法读取库检查。再试一次。");
    const s = await response.json();
    const parts = [`${reviewSweepStates[s.state] || s.state}.`];
    if (s.total > 0) parts.push(`检查了 ${s.total} 首歌曲的 ${s.position}（通过 ${s.pass}）。`);
    parts.push(s.replaced > 0
      ? `找到${s.found}，其中${s.replaced}被替换，${s.open}等待答案。`
      : `发现${s.found}，${s.open}正在等待答案。`);
    if (s.undecodable > 0) parts.push(`${s.undecodable} 无法解码。`);
    if (s.keeper) parts.push(`询问${s.keeper}。`);
    if (s.autoReplace) {
      const day = s.autoReplace;
      parts.push(day.failedToday >= 3
        ? `今天替换了${day.replacedToday}；三个替换都失败了，所以今天剩下的时间就问了。`
        : `今天最多替换了 ${day.perDay} 的 ${day.replacedToday}。`);
    }
    if (s.reason) parts.push(s.reason);
    status.textContent = parts.join(' ');
    showRecheck(s);
    const toggle = document.getElementById('review-sweep-toggle');
    toggle.dataset.paused = s.paused ? 'true' : 'false';
    toggle.querySelector('span').textContent = s.paused ? '开始' : '暂停';
    holdControl(toggle, s.perHour === 0, "先把歌曲设置在一个小时以上。");
  } catch (error) {
    status.textContent = failureWords(error, "Soulcold 无法读取库检查。再试一次。");
  }
}

// The re-check of Octo's downloads: how far it got, or that it is done, and the Verify card's
// offer once the match score changed since the last one.
function showRecheck(s) {
  const status = document.getElementById('review-sweep-recheck-status');
  const r = s.recheck;
  if (status && r) {
    const found = `${r.found}询问${r.replaced > 0 ? `, ${r.replaced} 替换` : ''}`;
    status.textContent = r.running
      ? `重新检查 Soulcold 的下载：${r.total}、${found} 的 ${r.position}。`
      : `完成：重新检查 Soulcold 的 ${r.checked} 在 ${r.threshold}%、${found} 处的下载。`;
  }
  const offer = document.getElementById('recheck-offer');
  if (offer) offer.hidden = !s.thresholdChanged || !!r?.running;
}

// A press reaching the server before the card is saved is refused with words that name saving.
// The button is held again afterward if its section is held by then.
async function reviewSweepPost(button, path, message) {
  button.disabled = true;
  try {
    const response = await api(path, { method: 'POST' });
    if (!response.ok) throw await failure(response, "Soulcold 无法更改库检查。再试一次。");
    noteOrToast(button, message);
  } catch (error) {
    noteOrToast(button, failureWords(error, "Soulcold 无法更改库检查。再试一次。"), 'error');
  } finally {
    button.disabled = false;
    await loadReviewSweep();
    syncDependents();
  }
}

document.getElementById('review-sweep-toggle')?.addEventListener('click', (event) => {
  const button = event.currentTarget;
  const start = button.dataset.paused === 'true';
  reviewSweepPost(button, `/api/admin/review-sweep/${start ? 'start' : 'pause'}`, start ? "继续。" : 'Paused.');
});
document.querySelectorAll('[data-recheck-octo]').forEach(button => button.addEventListener('click', async (event) => {
  const clicked = event.currentTarget;
  if (!(await askConfirm("重新检查Soulcold的下载？", "下载的每首歌曲 Soulcold 都会再次检查一次，每小时至少 60 首。已在评论中回答的歌曲不会再次被询问。", 'Re-check'))) return;
  reviewSweepPost(clicked, '/api/admin/review-sweep/recheck-octo', "重新检查 Soulcold 的下载。");
}));
document.getElementById('review-sweep-reset')?.addEventListener('click', async (event) => {
  // Taken before the question: once it is awaited the event no longer says which button it was.
  const button = event.currentTarget;
  if (!(await askConfirm("再次检查每首歌吗？", "从一开始。你最近回答的问题不会再次被问到。", "重新开始"))) return;
  reviewSweepPost(button, '/api/admin/review-sweep/reset', "重新开始。");
});
ready.then(loadReviewSweep);
// Not while the sign-in screen is up: every refused poll would wait behind it and fire at once after.
setInterval(() => { if (document.visibilityState === 'visible' && !gatePromise) loadReviewSweep(); }, 30000);

// ---- Review: the one-time YouTube check ----
const youtubeCheckStates = { Idle: "未开始", Off: 'Off', Paused: 'Paused', Waiting: 'Waiting', Running: 'Checking' };

async function loadYoutubeCheck() {
  const status = document.getElementById('youtube-check-status');
  if (!status) return;
  try {
    const response = await api('/api/admin/youtube-check', { cache: 'no-store' });
    if (!response.ok) throw await failure(response, "Soulcold 无法读取 YouTube 检查。再试一次。");
    const s = await response.json();
    const parts = [];
    if (s.running) {
      parts.push(`${youtubeCheckStates[s.state] || s.state}.`);
      parts.push(`看了${s.total}歌曲的${s.position}：AcoustID担保${s.known}，${s.asked}询问，${s.open}等待答案。`);
      if (s.keeper) parts.push(`询问${s.keeper}。`);
    } else if (s.finishedUtc) {
      parts.push(`完成：看了 ${s.done} 歌曲。 AcoustID 保证 ${s.known}；其余的，${s.asked} 询问，${s.unsure} 由于不清楚而单独留下，${s.noCopy} 没有 YouTube 流进行比较。`);
    } else {
      parts.push("将 AcoustID 无法保证的歌曲与其 YouTube 流进行一次比较。");
    }
    if (s.running && s.reason && s.state !== 'Running') parts.push(s.reason);
    status.textContent = parts.join(' ');
    const start = document.getElementById('youtube-check-start');
    const pause = document.getElementById('youtube-check-pause');
    start.querySelector('span').textContent = s.running || s.finishedUtc ? "重新开始" : '检查';
    holdControl(start, s.perHour === 0, "先把歌曲设置在一个小时以上。");
    pause.hidden = !s.running;
    pause.dataset.paused = s.paused ? 'true' : 'false';
    pause.querySelector('span').textContent = s.paused ? "继续" : '暂停';
  } catch (error) {
    status.textContent = failureWords(error, "Soulcold 无法读取 YouTube 检查。再试一次。");
  }
}

async function youtubeCheckPost(button, path, message) {
  button.disabled = true;
  try {
    const response = await api(path, { method: 'POST' });
    if (!response.ok) throw await failure(response, "Soulcold 无法更改 YouTube 检查。再试一次。");
    noteOrToast(button, message);
  } catch (error) {
    noteOrToast(button, failureWords(error, "Soulcold 无法更改 YouTube 检查。再试一次。"), 'error');
  } finally {
    button.disabled = false;
    await loadYoutubeCheck();
    syncDependents();
  }
}

document.getElementById('youtube-check-start')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (!(await askConfirm("将每首歌曲与 YouTube 进行比较？", "AcoustID 无法保证的歌曲会与它们的 YouTube 流进行比较，每小时几首。一首听起来一点也不像的歌曲成为评论中的一个问题。没有任何内容被更改或删除。之前的答案都忘记了。", '检查'))) return;
  youtubeCheckPost(button, '/api/admin/youtube-check/start', 'Checking.');
});
document.getElementById('youtube-check-pause')?.addEventListener('click', (event) => {
  const button = event.currentTarget;
  const resume = button.dataset.paused === 'true';
  youtubeCheckPost(button, `/api/admin/youtube-check/${resume ? 'resume' : 'pause'}`, resume ? "继续。" : 'Paused.');
});
ready.then(loadYoutubeCheck);
setInterval(() => { if (document.visibilityState === 'visible' && !gatePromise) loadYoutubeCheck(); }, 30000);

// ---- Tags against the audio: the library tag check ----
// Its line, found and fixed counts, and a Pause that becomes Start while it is paused.
// On Library health itself, `here` leaves out where the findings are.
function tagCheckWords(t, here = false) {
  const parts = [t.line];
  if (t.found && !here) parts.push(`${healthPlural(t.found, 'song')} 在曲库健康状况${t.sure ? `, ${t.sure.toLocaleString()} 当然` : ''}中查看。`);
  if (t.spacesFixed) parts.push(`杂散空间已从 ${healthPlural(t.spacesFixed, 'song')} 中删除。`);
  if (t.namesFixed) parts.push(`其他名称下的标签已被删除${healthPlural(t.namesFixed, 'song')}。`);
  if (t.reason && t.state !== 'Done' && !t.paused) parts.push(t.reason);
  return parts.join(' ');
}

function showTagCheckButtons(t, toggle) {
  if (!toggle) return;
  toggle.dataset.paused = t.paused ? 'true' : 'false';
  toggle.querySelector('span').textContent = t.paused ? '开始' : '暂停';
  toggle.disabled = t.perHour === 0;
}

// A saved songs-an-hour value that is not one of the choices (set in settings.json) gets a choice
// of its own, in order, so the fill and Undo can select it.
function ensureTagRateChoice(value) {
  const select = document.getElementById('f-tag-check-rate');
  const n = Number(value);
  if (!select || !Number.isInteger(n) || n < 0 || n > 360) return;
  if ([...select.options].some(option => Number(option.value) === n)) return;
  const option = document.createElement('option');
  option.value = String(n);
  option.textContent = `${n} 一个小时`;
  const after = [...select.options].find(o => Number(o.value) > n);
  select.insertBefore(option, after || null);
}

async function loadTagCheck() {
  const status = document.getElementById('tag-check-status');
  if (!status) return;
  try {
    const response = await api('/api/admin/health/tags', { cache: 'no-store' });
    if (!response.ok) throw await failure(response, "Soulcold 无法读取标签检查。再试一次。");
    const body = await response.json();
    status.textContent = tagCheckWords(body.tagCheck, true);
    showTagCheckButtons(body.tagCheck, document.getElementById('tag-check-toggle'));
  } catch (error) {
    status.textContent = failureWords(error, "Soulcold 无法读取标签检查。再试一次。");
  }
}

async function tagCheckPost(button, path, message) {
  button.disabled = true;
  try {
    const response = await api(path, { method: 'POST' });
    if (!response.ok) throw await failure(response, "Soulcold 无法更改标签检查。再试一次。");
    note(button, message);
  } catch (error) {
    const words = failureWords(error, "Soulcold 无法更改标签检查。再试一次。");
    if (words) note(button, words, 'error');
  } finally {
    button.disabled = false;
    await loadTagCheck();
    if (healthPaneOpen()) loadHealth();
  }
}

async function tagCheckToggle(button) {
  const start = button.dataset.paused === 'true';
  await tagCheckPost(button, `/api/admin/health/tags/${start ? 'start' : 'pause'}`, start ? "继续。" : 'Paused.');
}

async function tagCheckReset(button) {
  if (!(await askConfirm("再次检查每首歌吗？", "从一开始。它所发现的内容将按其发现情况再次列出。", "重新开始"))) return;
  await tagCheckPost(button, '/api/admin/health/tags/reset', "重新开始。");
}

document.getElementById('tag-check-toggle')?.addEventListener('click', event => tagCheckToggle(event.currentTarget));
document.getElementById('tag-check-reset')?.addEventListener('click', event => {
  // Taken before the question: once it is awaited the event no longer says which button it was.
  tagCheckReset(event.currentTarget);
});
ready.then(loadTagCheck);
setInterval(() => { if (document.visibilityState === 'visible' && !gatePromise) loadTagCheck(); }, 30000);

let musicGraphUpdatePending = false;
let musicGraphLastStatus = null;

function musicGraphChanged(before, after) {
  if (!before || !before.mounted) return true;
  return before.sha256Prefix !== after.sha256Prefix
    || before.source !== after.source
    || before.lastUpdatedUtc !== after.lastUpdatedUtc
    || Number(before.overlayEntries || 0) !== Number(after.overlayEntries || 0);
}

function musicGraphCount(n, one, many = `${one}s`) {
  const num = Number(n || 0);
  const safe = Number.isFinite(num) ? num : 0;
  return `${safe.toLocaleString('en-US')} ${safe === 1 ? one : many}`;
}

function musicGraphFormatSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1073741824) return `${(num / 1073741824).toFixed(2)} GB`;
  if (num >= 1048576) return `${(num / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(num / 1024))} 知识库`;
}

function musicGraphFormatTime(iso) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function musicGraphErrorLine(err) {
  const text = String(err || '').trim();
  if (!text) return '';
  const ended = /[.!?]$/.test(text) ? text : `${text}.`;
  return `最后更新问题：${ended}`;
}

function musicGraphStatusText(status) {
  if (!status || typeof status !== 'object') return "尚未加载。";
  if (status.updating) return "正在更新目录...";
  if (!status.mounted) return "尚未加载目录。";
  const artists = musicGraphCount(status.artists, 'artist');
  const songs = musicGraphCount(status.recordings, 'song');
  const styles = musicGraphCount(status.tags, 'style');
  const size = musicGraphFormatSize(status.sizeBytes);
  const tail = `和${styles}${size ? ` (${size})` : ''}。`.replaceAll(' ', ' ');
  const parts = [`${artists}, ${songs}, ${tail}`];
  if (Number(status.overlayEntries) > 0) {
    parts.push(`学习了${musicGraphCount(status.overlayEntries, "新发布链接")}。`);
  }
  return parts.join(' ');
}

function musicGraphNoteText(status) {
  if (!status || typeof status !== 'object' || status.updating) return '';
  const note = String(status.note || '').trim();
  if (note) return note;
  if (status.mounted) return '';
  return "如果 Soulcold 的此副本是在没有音乐目录的情况下构建的，请将 music-graph.pin 中命名的文件下载到你的服务器配置文件夹中一次，然后单击立即更新。";
}

function musicGraphNoteIsWarning(status) {
  return Boolean(status && !status.mounted && String(status.note || '').trim());
}

function musicGraphIssueText(status) {
  if (!status || typeof status !== 'object' || status.updating) return '';
  return musicGraphErrorLine(status.lastError);
}

function musicGraphPillState(status) {
  if (!status || typeof status !== 'object') return null;
  if (status.updating) return { label: 'Updating', tone: 'busy' };
  if (status.lastError && !status.mounted) return { label: "需要注意", tone: 'warn' };
  if (status.mounted && status.lastError) return { label: "准备好了，更新失败", tone: 'warn' };
  if (status.mounted && status.enabled === false) return { label: 'Paused', tone: 'off' };
  if (status.mounted) return { label: 'Ready', tone: 'ok' };
  if (status.note) return { label: "需要注意", tone: 'warn' };
  return { label: "未加载", tone: 'off' };
}

function musicGraphBuiltMonth(builtUnixS) {
  const seconds = Number(builtUnixS);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  return new Date(seconds * 1000).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function musicGraphSourceText(status) {
  if (!status || typeof status !== 'object' || !status.mounted) return '';
  if (status.source === 'builtIn') {
    const month = musicGraphBuiltMonth(status.builtUnixS);
    return month ? `内置，${month}` : "内置";
  }
  if (status.source === 'named') return "来自 OCTO_MUSIC_GRAPH_FILE 中设置的文件";
  if (status.source !== 'configFolder') return '';
  if (!status.sourceUrlConfigured) return "从你的配置文件夹";
  const when = musicGraphFormatTime(status.lastUpdatedUtc);
  return when ? `已下载 ${when}` : 'Downloaded';
}

function musicGraphMetricsItems(status) {
  if (!status || typeof status !== 'object' || !status.mounted || status.updating) return [];
  const source = musicGraphSourceText(status);
  const items = source ? [source] : [];
  if (Number(status.artistEdges) > 0) items.push(musicGraphCount(status.artistEdges, "艺人链接"));
  if (Number(status.recordingEdges) > 0) items.push(musicGraphCount(status.recordingEdges, "歌曲链接"));
  const downloaded = status.source === 'configFolder' && Boolean(status.sourceUrlConfigured);
  const carried = status.source === 'builtIn' || status.source === 'named';
  if (status.lastUpdatedUtc && !carried && !downloaded) {
    const updated = musicGraphFormatTime(status.lastUpdatedUtc);
    if (updated) items.push(`已更新 ${updated}`);
  }
  const schedule = String(status.schedule || '').toLowerCase();
  if (schedule && schedule !== 'off' && status.nextScheduledUtc) {
    const next = musicGraphFormatTime(status.nextScheduledUtc);
    if (next) items.push(`接下来检查 ${next}`);
  }
  return items;
}

function musicGraphMetricsText(status) {
  return musicGraphMetricsItems(status).join(' · ');
}

function syncMusicGraphQuietHours() {
  const schedule = document.getElementById('f-music-graph-schedule');
  const row = document.getElementById('music-graph-quiet-row');
  const start = document.getElementById('f-music-graph-quiet-start');
  const end = document.getElementById('f-music-graph-quiet-end');
  if (!schedule) return;
  const isOff = String(schedule.value || '').toLowerCase() === 'off';
  if (row) {
    row.hidden = isOff;
    row.classList.toggle('is-disabled', isOff);
  }
  if (start) start.disabled = isOff;
  if (end) end.disabled = isOff;
}

function musicGraphSetText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function applyMusicGraphStatus(status) {
  if (status && typeof status === 'object' && !status.updating) musicGraphLastStatus = status;
  const shown = status?.updating && musicGraphLastStatus ? musicGraphLastStatus : status;
  musicGraphSetText(document.getElementById('music-graph-status'), musicGraphStatusText(shown));
  const pill = document.getElementById('music-graph-pill');
  if (pill) {
    const state = musicGraphPillState(status);
    pill.hidden = !state;
    if (state) {
      pill.textContent = state.label;
      pill.className = `music-graph-pill is-${state.tone}`;
    }
  }
  const metrics = document.getElementById('music-graph-metrics');
  if (metrics) {
    const items = musicGraphMetricsItems(shown);
    metrics.replaceChildren(...items.map((text) => {
      const fact = document.createElement('span');
      fact.textContent = text;
      return fact;
    }));
    metrics.hidden = items.length === 0;
  }
  const noteEl = document.getElementById('music-graph-note');
  if (noteEl) {
    const text = musicGraphNoteText(shown);
    musicGraphSetText(document.getElementById('music-graph-note-text'), text);
    noteEl.classList?.toggle?.('is-warn', musicGraphNoteIsWarning(shown));
    noteEl.hidden = !text;
  }
  const issueEl = document.getElementById('music-graph-issue');
  if (issueEl) {
    const text = musicGraphIssueText(shown);
    musicGraphSetText(issueEl, text);
    issueEl.hidden = !text;
  }
  const button = document.getElementById('music-graph-update');
  if (button) {
    const busy = Boolean(status?.updating) || musicGraphUpdatePending;
    button.disabled = busy;
    button.classList?.toggle?.('is-busy', busy);
    const label = button.querySelector?.('span');
    if (label) label.textContent = busy ? 'Updating...' : "立即更新";
  }
}

async function loadMusicGraph() {
  const statusEl = document.getElementById('music-graph-status');
  if (!statusEl) return false;
  try {
    const response = await api('/api/admin/music-graph/status');
    if (!response.ok) throw await failure(response, "目前无法加载目录状态。");
    const s = await response.json();
    applyMusicGraphStatus(s);
    return true;
  } catch (error) {
    statusEl.textContent = failureWords(error, "目前无法加载目录状态。");
    for (const id of ['music-graph-pill', 'music-graph-metrics', 'music-graph-note', 'music-graph-issue']) {
      const el = document.getElementById(id);
      if (el) el.hidden = true;
    }
    return false;
  }
}

async function triggerMusicGraphUpdate(button) {
  if (!button || musicGraphUpdatePending) return;
  musicGraphUpdatePending = true;
  button.disabled = true;
  button.classList?.add?.('is-busy');
  const label = button.querySelector?.('span');
  if (label) label.textContent = 'Updating...';
  const earlier = button.nextElementSibling;
  if (earlier?.classList?.contains('inline-note')) earlier.hidden = true;
  const before = musicGraphLastStatus;
  let said = null;
  let drawn = false;
  try {
    const response = await api('/api/admin/music-graph/update', { method: 'POST' });
    if (!response.ok) throw await failure(response, "目前无法更新目录。");
    const body = await response.json().catch(() => ({}));
    applyMusicGraphStatus(body);
    said = musicGraphUpdateAnswer(before, body);
  } catch (error) {
    const words = failureWords(error, "目前无法更新目录。");
    if (words) said = [words, 'error'];
  } finally {
    musicGraphUpdatePending = false;
    button.disabled = false;
    button.classList?.remove?.('is-busy');
    if (label) label.textContent = "立即更新";
    drawn = await loadMusicGraph();
  }
  if (!said) return;
  if (!drawn || !musicGraphCardSays(musicGraphLastStatus, said[0])) note(button, ...said);
  else if (said[1] === 'error') announceError(said[0]);
}

function musicGraphUpdateAnswer(before, body) {
  if (body.lastError) return [body.lastError, 'error'];
  if (body.updating) return ["目录更新开始。", 'info'];
  if (body.note && body.note !== before?.note) return [body.note, 'info'];
  if (body.mounted && musicGraphChanged(before, body)) return ["目录已更新。", 'ok'];
  if (body.mounted && body.source === 'builtIn' && !body.sourceUrlConfigured) return ["未找到较新的文件。", 'ok'];
  if (body.mounted) return ["已经是最新的了。", 'ok'];
  return ["尚未找到目录文件。", 'info'];
}

function musicGraphCardSays(status, message) {
  const plain = (text) => String(text || '').trim().replace(/[.!?]$/, '');
  const words = plain(message);
  if (!words || !status || typeof status !== 'object') return false;
  return [status.note, status.lastError].some((line) => plain(line) === words);
}

document.getElementById('music-graph-update')?.addEventListener('click', (event) => {
  triggerMusicGraphUpdate(event.currentTarget);
});
document.getElementById('f-music-graph-schedule')?.addEventListener('change', syncMusicGraphQuietHours);
syncMusicGraphQuietHours();

// octo-sonic's analysis of every song (how it sounds, and its transition profile), on the radio page.
const sonicStates = { Off: '已关闭', Paused: '已暂停', Waiting: '等待中', Running: '分析中', Done: "已完成" };
const sonicReasonZh = {
  "Sounds alike is off in .env (RADIO_SOUNDS_ALIKE=false), so octo-sonic reads nothing.": "环境变量已关闭 Sounds alike（RADIO_SOUNDS_ALIKE=false），因此 octo-sonic 不会读取任何内容。",
  "Sounds alike is off on the Radio page.": "电台页面已关闭 Sounds alike。",
  "Sounds alike is off on the Radio page, so only transition profiles are made.": "电台页面已关闭 Sounds alike，因此只生成过渡配置文件。",
  "Sounds alike is off in .env (RADIO_SOUNDS_ALIKE=false), so only transition profiles are made.": "环境变量已关闭 Sounds alike（RADIO_SOUNDS_ALIKE=false），因此只生成过渡配置文件。",
  "octo-sonic cannot see the music folder. Check that it mounts the same folder as Octo (DOWNLOAD_PATH) and can read it (SONIC_USER).": "octo-sonic 无法看到音乐文件夹。请检查它是否挂载了与 Soulcold 相同的文件夹（DOWNLOAD_PATH），并且拥有读取权限（SONIC_USER）。",
  "Every song has been analyzed. New or changed ones are looked for later.": "所有歌曲都已分析；之后会检查新增或有改动的歌曲。",
  "Every song has its transition profile. New or changed ones are looked for later.": "所有歌曲都已有过渡配置文件；之后会检查新增或有改动的歌曲。",
  "New or changed songs are read first.": "新增或有改动的歌曲会优先读取。",
};

// The analysis's status line. While songs are read again for a newer revision of their transition
// profiles, the state stays as Sounds alike has it and a line says how far the update is.
function sonicStatusText(s) {
  const parts = [`${sonicStates[s.state] || s.state}.`];
  if (s.total > 0 && s.readsSound === false) parts.push(`${s.total} 首歌曲中有 ${s.profiled} 首已有过渡配置文件（第 ${s.pass} 轮）。`);
  else if (s.total > 0) parts.push(`已分析 ${s.analysed} / ${s.total} 首歌曲（第 ${s.pass} 轮）。`);
  if (s.readsSound !== false && s.profiled > 0) parts.push(`${s.profiled} 首已有过渡配置文件。`);
  const updating = s.updatingProfiles;
  if (updating) parts.push(`正在更新歌曲配置文件：${updating.done} / ${updating.total}。`);
  if (s.failed > 0) parts.push(`${s.failed} 首无法读取。`);
  if (s.skipped > 0) parts.push(`${s.skipped} 首已跳过：Soulcold 找不到文件，或歌曲没有时长，或超过 45 分钟。`);
  if (s.reason) parts.push(sonicReasonZh[s.reason] || s.reason);
  return parts.join(' ');
}

async function loadSonic() {
  const status = document.getElementById('sonic-status');
  if (!status) return;
  try {
    const response = await api('/api/admin/sonic');
    if (!response.ok) throw await failure(response, "无法阅读分析。稍后再试一次。");
    const s = await response.json();
    status.textContent = sonicStatusText(s);
    const toggle = document.getElementById('sonic-toggle');
    toggle.dataset.paused = s.paused ? 'true' : 'false';
    toggle.querySelector('span').textContent = s.paused ? '开始' : '暂停';
  } catch (error) {
    status.textContent = failureWords(error, "无法阅读分析。稍后再试一次。");
  }
}

async function sonicPost(button, path, message) {
  button.disabled = true;
  try {
    const response = await api(path, { method: 'POST' });
    if (!response.ok) throw await failure(response, "不能那样做。稍后再试一次。");
    note(button, message);
  } catch (error) {
    note(button, failureWords(error, "不能那样做。稍后再试一次。"), 'error');
  } finally {
    button.disabled = false;
    await loadSonic();
  }
}

document.getElementById('sonic-toggle')?.addEventListener('click', (event) => {
  const button = event.currentTarget;
  const start = button.dataset.paused === 'true';
  sonicPost(button, `/api/admin/sonic/${start ? 'start' : 'pause'}`, start ? "继续。" : 'Paused.');
});
document.getElementById('sonic-reset')?.addEventListener('click', async (event) => {
  // Taken before the question: once it is awaited the event no longer says which button it was.
  const button = event.currentTarget;
  if (!(await askConfirm("再次分析每首歌？", "Soulcold 忘记了每首歌听起来是什么样的，然后一次一首地重新读一遍。", "重新开始"))) return;
  sonicPost(button, '/api/admin/sonic/reset', "重新开始。");
});

// What radio has learned from listening, per source, across listeners.
async function loadRadioOutcomes() {
  const table = document.getElementById('radio-outcomes');
  const summary = document.getElementById('radio-outcomes-summary');
  if (!table || !summary) return;
  try {
    const response = await api('/api/admin/radio-outcomes');
    if (!response.ok) throw await failure(response, "无法阅读电台中学到的内容。稍后再试一次。");
    const rows = await response.json();
    const body = table.querySelector('tbody');
    body.replaceChildren(...rows.map(r => {
      const tr = document.createElement('tr');
      const range = r.lowestMultiplier === r.highestMultiplier
        ? `x${r.lowestMultiplier.toFixed(2)}`
        : `x${r.lowestMultiplier.toFixed(2)} 到 x${r.highestMultiplier.toFixed(2)}`;
      for (const text of [r.name, String(r.plays), `${Math.round(r.keepRate * 100)}%`, range]) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      return tr;
    }));
    table.hidden = rows.length === 0;
    summary.textContent = rows.length === 0
      ? "还什么都没有：电台随着播放或跳过建议的歌曲而学习。"
      : "传遍每一位听众。每个听众都有自己的调整；范围显示了它们之间的距离。";
  } catch (error) {
    summary.textContent = failureWords(error, "无法阅读电台中学到的内容。稍后再试一次。");
  }
}

document.getElementById('radio-outcomes-reset')?.addEventListener('click', async (event) => {
  // Taken before the question: once it is awaited the event no longer says which button it was.
  const button = event.currentTarget;
  if (!(await askConfirm("忘记电台学了什么？", "每个听众都回到基本权重，电台再次开始学习。", '忘记'))) return;
  button.disabled = true;
  try {
    const response = await api('/api/admin/radio-outcomes/reset', { method: 'POST' });
    if (!response.ok) throw await failure(response, "无法忘记它。稍后再试一次。");
    note(button, 'Forgotten.');
  } catch (error) {
    note(button, failureWords(error, "无法忘记它。稍后再试一次。"), 'error');
  } finally {
    button.disabled = false;
    await loadRadioOutcomes();
  }
});

// ── Weekly upgrade
const upgradeOutcomes = { Applied: 'upgraded', Failed: "没有找到更好的副本", Rehearsed: 'rehearsal',
  Skipped: 'skipped', Unresolved: "找不到文件", Nothing: "没有什么可尝试的了" };

// A setting the words ask for, such as NAME=value: capitals, digits and underscores, an equals sign
// and its value, without the punctuation that ends the sentence.
const NAMED_SETTING = /(^|\s)([A-Z][A-Z0-9_]+=[^\s"']*[^\s"'.,;:!?)])/;

// What stopped the upgrade. A setting it asks for goes on a line of its own under the words, which
// say "this" in its place, so it can be read and copied whole.
function showUpgradeReason(holder, words) {
  const found = NAMED_SETTING.exec(words);
  if (!found) {
    holder.textContent = words;
    return;
  }
  const [whole, space, setting] = found;
  const before = words.slice(0, found.index) + space;
  const after = words.slice(found.index + whole.length);
  const line = `${before}${/(^|[.!?]\s+)$/.test(before) ? 'This' : 'this'}${after}`;
  holder.replaceChildren(`${line.replace(/[.\s]+$/, '')}:`, noticeValue(setting));
}

// The words on the button that opens the page fixing why the weekly upgrade is not running. The
// server sends a tab, not a label; a tab that leads nowhere gets no button.
function qualityUpgradeFixLabel(tab) {
  if (typeof tab !== 'string' || !tab) return '';
  if (tab === 'subsonic/navidrome-admin') return "打开音乐服务器";
  const pane = tab.split('/')[0];
  if (pane === 'soulseek') return "打开Soulseek";
  if (pane === 'lidarr') return "打开Lidarr";
  if (pane === 'libraryactions') return "打开库操作";
  const found = typeof resolveTab === 'function' ? resolveTab(tab)?.pane : null;
  const label = found && typeof document.querySelector === 'function'
    ? document.querySelector(`.sidebar-nav-item[data-tab="${found}"] span`)?.textContent?.trim()
    : '';
  return label ? `打开${label}` : '';
}

// The weekly upgrade's routine words go on its status line, with a button right after the words
// that say why it is not running. What stopped a run is the warning under its row, and a run
// that only rehearses gets a line of its own.
async function loadQualityUpgrade() {
  const output = document.getElementById('quality-upgrade-status');
  if (!output) return;
  const fix = document.getElementById('quality-upgrade-fix');
  const rehearsing = document.getElementById('quality-upgrade-rehearsing');
  const stopped = words => {
    const warning = document.getElementById('quality-upgrade-reason');
    if (!warning) return;
    showUpgradeReason(warning, words || '');
    warning.hidden = !words;
  };
  // The fix button stays inside the status line from the first draw on, hidden while it has
  // nothing to open, so every draw finds it by its id.
  const show = (sentences, label = '', tab = '') => {
    const nodes = [];
    sentences.forEach((words, index) => {
      if (index) nodes.push(' ');
      nodes.push(words);
      if (index === 0 && label && fix) nodes.push(' ', fix);
    });
    if (fix) {
      fix.hidden = !label;
      fix.textContent = label;
      if (label) fix.dataset.openTab = tab;
      else delete fix.dataset.openTab;
      if (!label) nodes.push(fix);
    }
    output.replaceChildren(...nodes);
  };
  const blank = () => {
    show([]);
    stopped('');
    if (rehearsing) rehearsing.hidden = true;
  };
  try {
    const response = await api('/api/admin/quality-upgrade');
    if (!response.ok) { blank(); return; }
    const data = await response.json();
    const when = value => new Date(value).toLocaleString();
    const sentences = [];
    const off = data.perWeek > 0 && data.off ? `未运行：${data.off}` : '';
    if (off) sentences.push(off);
    if (data.lastRunUtc) sentences.push(`上次运行 ${when(data.lastRunUtc)}`
      + (data.lastOutcome ? ` (${upgradeOutcomes[data.lastOutcome] || data.lastOutcome}).` : '.'));
    if (data.nextDueUtc) sentences.push(`下一篇到期 ${when(data.nextDueUtc)}。`);
    show(sentences, off ? qualityUpgradeFixLabel(data.offTab) : '', data.offTab);
    stopped(data.reason);
    if (rehearsing) rehearsing.hidden = data.rehearsing !== true;
  } catch { blank(); }
}
// ── end Weekly upgrade

document.getElementById('lidarr-test-connection')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const form = document.getElementById('lidarr-connection-form');
  const baseUrl = document.getElementById('f-lidarr-url')?.value ?? '';
  const apiKey = document.getElementById('f-lidarr-key')?.value ?? '';
  button.disabled = true;
  saveStatus(form, 'Testing…', 'busy');
  try {
    const r = await api('/api/admin/lidarr/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey }),
    });
    if (!r.ok) throw await failure(r, TEST_CONNECTION_FAILED);
    const result = await r.json().catch(() => ({}));
    if (result.ok === false) {
      saveStatus(form, serverWords(result, TEST_CONNECTION_FAILED), 'error');
      return;
    }
    populateLidarrOptions(result.options || {});
    saveStatus(form, result.message || "连接到Lidarr。");
  } catch (err) {
    saveStatus(form, failureWords(err, TEST_CONNECTION_FAILED), 'error');
  } finally {
    button.disabled = false;
  }
});

// Test connection on the Soulseek and Mornye pages checks what the page holds, saved or not, and
// lists each finding: what answered, what is missing, and what to do about it. Nothing is
// downloaded and nothing is saved.
const TEST_CONNECTION_FAILED = "无法测试连接。稍后再试一次。";

async function testSoulseekConnection(button) {
  const form = document.getElementById('soulseek-connection-form');
  const value = id => document.getElementById(id)?.value ?? '';
  button.disabled = true;
  saveStatus(form, 'Testing…', 'busy');
  try {
    const r = await api('/api/admin/soulseek/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: value('f-slskd-url'),
        username: value('f-slskd-user'),
        password: value('f-slskd-pass'),
      }),
    });
    if (!r.ok) throw await failure(r, TEST_CONNECTION_FAILED);
    const answer = await r.json().catch(() => ({}));
    renderTestChecks('soulseek-test', answer);
    // The list says what passed and what is missing, so the bar only clears "Testing…".
    saveStatus(form, '', 'ok');
  } catch (error) {
    renderTestChecks('soulseek-test', { checks: [] });
    saveStatus(form, failureWords(error, TEST_CONNECTION_FAILED), 'error');
  } finally {
    button.disabled = false;
  }
}

async function testMornyeConnection(button) {
  const form = document.getElementById('spotiflac-connection-form');
  const value = id => document.getElementById(id)?.value ?? '';
  button.disabled = true;
  saveStatus(form, 'Testing…', 'busy');
  try {
    const r = await api('/api/admin/spotiflac/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: value('f-spotiflac-url'),
        token: value('f-spotiflac-token'),
        folder: value('f-spotiflac-folder'),
        enabled: !!document.getElementById('f-spotiflac-enabled')?.checked,
      }),
    });
    if (!r.ok) throw await failure(r, TEST_CONNECTION_FAILED);
    const answer = await r.json().catch(() => ({}));
    renderTestChecks('spotiflac-test', answer);
    // What is missing is in the list; the bar only confirms a pass the list has no sentence for.
    saveStatus(form, answer.ok && !answer.message ? "Mornye 已准备就绪。" : '', 'ok');
  } catch (error) {
    renderTestChecks('spotiflac-test', { checks: [] });
    saveStatus(form, failureWords(error, TEST_CONNECTION_FAILED), 'error');
  } finally {
    button.disabled = false;
  }
}

document.getElementById('soulseek-test-connection')?.addEventListener('click', event => testSoulseekConnection(event.currentTarget));
document.getElementById('spotiflac-test-connection')?.addEventListener('click', event => testMornyeConnection(event.currentTarget));

// A test route's answer, drawn into the list `listId`: the answer's message first, then one line
// per check (a glyph for its state, the state in hidden words, and the check's own text). The
// list's row shows while there is anything to read and hides when there is not, so a request
// that threw draws {checks: []} to clear an old result.
function renderTestChecks(listId, answer) {
  const list = document.getElementById(listId);
  if (!list) return;
  const glyph = { ok: 'i-check-circle-fill', warn: 'i-warning-circle-fill', fail: 'i-x-circle-fill' };
  const words = { ok: 'Passed', warn: 'Warning', fail: 'Missing' };
  const lines = [];
  if (answer?.message) {
    lines.push(`<li class="test-check info">${icon('i-info')}<span>${esc(answer.message)}</span></li>`);
  }
  (answer?.checks ?? []).forEach(check => {
    const state = glyph[check.state] ? check.state : 'warn';
    lines.push(`<li class="test-check ${state}">${icon(glyph[state])}<span class="visually-hidden">${words[state]}: </span><span>${esc(check.text)}</span></li>`);
  });
  list.innerHTML = lines.join('');
  const row = list.closest('.set-row');
  if (row) row.hidden = lines.length === 0;
}

// ────────────────────────────────────────────────────────────────
// Mornye now, and Pass Mornye's check
// ────────────────────────────────────────────────────────────────
// From mornyeWhen to passInputQueue the rules read only their arguments (and esc and icon), so
// tests/mornye_pass.test.mjs runs them outside the page.

// A moment in this browser's own time: the time alone today, with the date on another day and
// with the year in another year. roundUp gives a wait's end the next whole minute, so a "next
// try" is never earlier than the real one. A time never wraps between its hour and its AM or PM.
function mornyeWhen(iso, now = new Date(), roundUp = false, locale = undefined) {
  let ms = new Date(iso ?? '').getTime();
  if (!Number.isFinite(ms)) return '';
  if (roundUp) ms = Math.ceil(ms / 60000) * 60000;
  const at = new Date(ms);
  const time = at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ');
  if (at.toDateString() === now.toDateString()) return time;
  const day = { month: 'short', day: 'numeric' };
  if (at.getFullYear() !== now.getFullYear()) day.year = 'numeric';
  return `${at.toLocaleDateString(locale, day)}, ${time}`;
}

// Mornye's own words end as a sentence, whether or not Mornye ended them.
const mornyeSentence = text => (/[.!?]$/.test(text) ? text : `${text}.`);

// The status card for a Mornye the status does not list: switched off, as the server words it.
const MORNYE_OFF_PROBE = { ok: true, configured: false, warning: false, state: 'off' };

// The off Mornye probe, in the words the server uses for off: "Turn on" while an address is
// saved (the switch is all that is left), "Set up" while there is none. It keeps `ok: true`, so
// the sidebar badge never counts an off Mornye.
function mornyeOffProbe() {
  const saved = String(currentSettings?.Spotiflac?.Url ?? '').trim() !== '';
  return {
    ...MORNYE_OFF_PROBE,
    detail: saved ? 'Off.' : "没有设置。",
    fix: { tab: 'spotiflac', label: saved ? "打开" : "设置" },
  };
}

// The status cards one status answer draws: Octo, each service it lists, and Mornye's card off
// when the status lists no Mornye (it lists one only while Mornye is switched on).
function statusCards(data) {
  const cards = [['octo', data?.octo], ...Object.entries(data?.services || {})];
  if (!data?.services?.mornye) cards.push(['mornye', mornyeOffProbe()]);
  return cards;
}

// Whether the Notifications page shows the switch for Mornye's check: only while Mornye is
// switched on in the saved settings.
function mornyeNotifyShown(settings) {
  return !!settings?.Spotiflac?.Enabled;
}

// Shows or hides `row`, the Notifications switch for Mornye's check, by the saved `settings`.
function applyMornyeNotifyRow(row, settings) {
  if (row) row.hidden = !mornyeNotifyShown(settings);
}

// What the Mornye now card says for one answer of GET /api/admin/spotiflac/status: a tone, a
// headline, one line per finding (plain words, escaped where drawn), the address of Mornye's
// own page, and whether Pass Mornye's check can start.
function mornyeCard(status, now = new Date()) {
  if (status?.on === false && status.enabled) {
    return { tone: 'warn', title: "Mornye 已打开，但没有地址。将其设置在“连接”下。", lines: [], canPass: false, webUrl: null };
  }
  if (!status || status.on === false) {
    return { tone: 'off', title: "Mornye 已关闭。打开“连接”下的“使用Mornye”即可使用它。", lines: [], canPass: false, webUrl: null };
  }
  const lines = [];
  const add = (state, text) => { if (text) lines.push({ state, text: mornyeSentence(String(text)) }); };
  const webUrl = status.webUrl || null;
  if (!status.reachable) {
    add('fail', status.problem || "Mornye没有在其地址上回复。测试下面的连接。");
    return { tone: 'bad', title: "Soulcold 无法到达 Mornye。", lines, canPass: false, webUrl };
  }
  const name = [status.name || 'Mornye', status.version].filter(Boolean).join(' ');
  add('warn', status.problem);
  if (status.utilitiesMissing) {
    add('fail', "Mornye 需要其实用程序扩展，但你的注册表未列出该扩展。");
    return { tone: 'bad', title: `${name} 已回答但无法下载。`, lines, canPass: false, webUrl };
  }

  const checks = Array.isArray(status.checks) ? status.checks : [];
  const paused = checks.filter(check => check.pausedUntilUtc);
  const unpassed = checks.filter(check => !check.pausedUntilUtc && check.since);
  for (const check of checks) {
    const label = check.label || "一个扩展";
    if (!check.pausedUntilUtc) {
      if (check.since) add('warn', `Mornye 自 ${mornyeWhen(check.since, now)} 以来尚未通过对 ${label} 的检查；下一首歌曲让它再试一次`);
      continue;
    }
    const opening = check.since
      ? `自 ${mornyeWhen(check.since, now)} 起，Mornye 尚未通过对 ${label} 的检查`
      : `Mornye 对 ${label} 的检查已暂停`;
    const until = mornyeWhen(check.pausedUntilUtc, now, true);
    add('warn', check.gatewayAsked ? `${opening};网关要求它等待 ${until}` : `${opening};下次尝试 ${until}`);
  }
  const failing = (Array.isArray(status.extensions) ? status.extensions : []).filter(ext => ext.state === 'failing');
  failing.forEach(ext => add('warn', ext.lastError ? `${ext.name} 上次尝试失败：${ext.lastError}` : `${ext.name} 最后一次尝试失败`));
  if (status.reportsCheck === false) add('info', "此 Mornye 不报告其检查");

  const checkSongs = Number(status.checkSongs) || 0;
  if (status.helper === 'no token') add('info', "为 Mornye (SPOTIFLAC_WEB_TOKEN) 设置网络令牌以通过 Soulcold 的检查");
  if (status.helper === 'refused') add('info', "Soulcold 在 Mornye 旁边的助手拒绝了网络令牌。 Soulcold 和 Mornye 必须共享 SPOTIFLAC_WEB_TOKEN");
  if (paused.length && status.helper === 'absent') add('info', "从这里通过检查需要Soulcold的compose文件中的spotiflac服务");
  if (paused.length && status.helper === 'ok' && checkSongs === 0) {
    add('info', "自从检查暂停以来，没有歌曲询问过 Mornye。一旦获得，你可以在此处通过检查");
  }

  const title = paused.length ? `${name} 回答，但其检查已暂停。`
    : unpassed.length ? `${name} 已回答，但尚未通过检查。`
    : failing.length === 1 ? `${name} 已回答，但扩展程序上次尝试失败。`
    : failing.length ? `${name} 已回答，但 ${failing.length} 扩展的最后一次尝试失败了。`
    : status.problem ? `${name} answers.`
    : `${name} 已准备就绪。`;
  const tone = paused.length || unpassed.length || failing.length || status.problem ? 'warn' : 'ok';
  // The server decides when Pass can help (a pause Mornye made, the helper answering, a song to
  // ask with), the same rule the status grid's link follows.
  return { tone, title, lines, canPass: status.passable === true, webUrl };
}

// The card's findings as list items, each Mornye word escaped.
function mornyeLinesHtml(lines) {
  const glyph = { ok: 'i-check-circle-fill', warn: 'i-warning-circle-fill', fail: 'i-x-circle-fill', info: 'i-info-fill' };
  const words = { ok: 'Passed', warn: 'Warning', fail: 'Problem', info: 'Note' };
  return lines.map(line => {
    const state = glyph[line.state] ? line.state : 'info';
    return `<li class="test-check ${state}">${icon(glyph[state])}<span class="visually-hidden">${words[state]}: </span><span>${esc(line.text)}</span></li>`;
  }).join('');
}

// The Pass panel's zoom: a phone's narrow screen starts close enough to press the check's box.
const PASS_ZOOMS = [1, 2, 3, 4];
const passZoomDefault = viewportWidth => (viewportWidth < 600 ? 3 : 1);

// Where a pointer at (clientX, clientY) falls in the frame, in the frame's CSS pixels. rect is the
// drawn image's own box, which already holds the zoom and the scroll; the point is kept inside
// the frame.
function passPoint(clientX, clientY, rect, frameWidth, frameHeight) {
  const inside = (value, size) => Math.min(Math.max(value, 0), Math.max(size - 1, 0));
  return {
    x: Math.round(inside(((clientX - rect.left) / rect.width) * frameWidth, frameWidth)),
    y: Math.round(inside(((clientY - rect.top) / rect.height) * frameHeight, frameHeight)),
  };
}

// What the Pass panel shows for one answer of GET /api/admin/spotiflac/assist: its words, their
// tone, whether the live picture shows, whether to keep asking, the button that starts again,
// and the gateway's own waits.
function passView(assist, now = new Date()) {
  const state = assist?.state || 'idle';
  const waits = [...new Set((Array.isArray(assist?.gatewayAsked) ? assist.gatewayAsked : [])
    .map(row => mornyeWhen(row.until, now, true)).filter(Boolean))]
    .map(until => `网关要求 Mornye 等待 ${until}。`);
  const another = Number(assist?.checkSongs) > 0;
  const views = {
    opening: { text: "正在打开 Mornye 的验证...", busy: true, polls: true },
    live: { text: "Mornye 的验证，实时。单击或点击这里的方框；Soulcold 只会传递你自己的指针。", live: true, polls: true },
    passed: { text: "通过了。歌曲从现在开始再问Mornye；那些在暂停期间无法获得的东西需要再次获得喜欢。", tone: 'ok' },
    closed: { text: "检查在通过之前就关闭了。", tone: 'warn', retry: "再试一次" },
    'no-check': another
      ? { text: "那首歌没有达到Mornye的检查。", tone: 'warn', retry: "尝试另一首歌" }
      : { text: "那首歌没有达到Mornye的检查。没有其他歌曲等待尝试。", tone: 'warn' },
    unavailable: { text: assist?.why || "Soulcold 现在无法打开 Mornye 的验证。", tone: 'warn' },
  };
  const view = views[state] || { text: assist?.why || "Mornye 的验证未打开。", tone: 'warn', retry: "再试一次" };
  return { state, tone: 'info', busy: false, live: false, polls: false, retry: null, ...view, notes: waits };
}

// One line of pointer events into Mornye's check browser. Each post waits for the one before, so
// the browser gets them in the order they happened. Moves waiting their turn merge (the latest
// point wins), at most one goes every `gap` ms, and presses and releases are never merged or
// dropped. A release that fails is sent once more, so the check's box is never left held down.
function passInputQueue(send, { now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), gap = 50, failed = () => {} } = {}) {
  const waiting = [];
  let lastMove = -Infinity;
  let running = null;
  async function run() {
    while (waiting.length) {
      const head = waiting[0];
      if (head.type === 'mouseMoved') {
        const rest = lastMove + gap - now();
        if (rest > 0) { await sleep(rest); continue; }
        lastMove = now();
      }
      waiting.shift();
      for (let tries = head.type === 'mouseReleased' ? 2 : 1; tries > 0; tries--) {
        try { await send(head); break; } catch (error) { if (tries === 1) failed(head, error); }
      }
    }
    running = null;
  }
  return {
    push(event) {
      const last = waiting[waiting.length - 1];
      if (event.type === 'mouseMoved' && last?.type === 'mouseMoved') waiting[waiting.length - 1] = event;
      else waiting.push(event);
      if (!running) running = run();
      return running;
    },
    idle: () => running || Promise.resolve(),
    clear() { waiting.length = 0; },
  };
}

const PASS_TAB_KEY = 'octo.passTab';
const PASS_TAB_OPEN_KEY = 'octo.passTabOpen';

// Which tab and page this load is, as Octo counts the pages on a Pass run. A reload (`reload`)
// keeps the tab kept in sessionStorage, so it takes its old seat back; any other load (a new
// visit, Back or Forward, a copied tab) takes a tab of its own, since another tab may carry the
// same stored name. The page is new on every load, so a stop sent by the page before never gives
// up the seat of the page after it. While a page of the tab is open its mark is set, and leaving
// clears it: a reload that finds the mark set was copied from an open tab (Duplicate tab copies
// sessionStorage) and takes a tab of its own too.
function passViewer(store, makeId, reload = false) {
  const page = makeId();
  let tab = null;
  try {
    const kept = store.getItem(PASS_TAB_KEY);
    tab = reload && kept && store.getItem(PASS_TAB_OPEN_KEY) !== kept ? kept : makeId();
    store.setItem(PASS_TAB_KEY, tab);
    store.setItem(PASS_TAB_OPEN_KEY, tab);
  } catch {
    tab = tab || page;
  }
  return { tab, page };
}

// The tab's mark while one of its pages is open: cleared as the page leaves, set again when the
// browser brings the same page back.
function passViewerShown(store, viewer, shown) {
  try {
    if (shown) store.setItem(PASS_TAB_OPEN_KEY, viewer.tab);
    else store.removeItem(PASS_TAB_OPEN_KEY);
  } catch { /* a blocked store marks nothing */ }
}

// What the page does as it leaves and comes back. Leaving: its tab's open mark goes (so a reload
// finds the same tab), and an open panel, or a start that still owes its stop, closes with the
// stop sent by the leaving sender. Brought back from the browser's page cache: its seat went as it
// left and a copy of this tab may hold the old name, so it takes a tab of its own and marks it
// open.
function passLifecycle(target, { store, viewer, makeId, isOpen, owesStop, close }) {
  target.addEventListener('pagehide', () => {
    passViewerShown(store, viewer, false);
    if (isOpen() || owesStop()) close();
  });
  target.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    viewer.tab = makeId();
    try { store.setItem(PASS_TAB_KEY, viewer.tab); } catch { /* a blocked store keeps nothing */ }
    passViewerShown(store, viewer, true);
  });
}

// The Pass panel's starts and stops, in order. A start waits for the stop sent before it, so a
// Pass right after a Close opens a new check instead of joining the one being stopped, and a
// Close while it waits ends it before it is sent. Each stop names the run its page was on (null
// while the start had not answered, or when its answer never came) and the page itself.
// `send(call, body)` posts to .../assist/<call> and answers the parsed reply; a stop may go by
// another sender (the page's leaving one).
function passCalls(send, viewer) {
  let run = null;
  let turn = 0;
  let stopping = null;
  let owed = false;
  return {
    async start() {
      // Owed from the moment it is asked, so a Close while it waits stops it.
      owed = true;
      const entered = turn;
      const before = stopping;
      stopping = null;
      if (before) await before;
      if (turn !== entered) return { started: false, stopped: true };
      const asked = ++turn;
      let answer;
      try {
        answer = await send('start', { tab: viewer.tab, page: viewer.page });
      } catch (error) {
        if (asked === turn) run = null;
        throw error;
      }
      if (asked === turn) run = typeof answer?.run === 'string' ? answer.run : null;
      return answer;
    },
    // Whether a start went out since the last stop: Octo may hold its seat even when the
    // start's answer never came.
    owesStop: () => owed,
    stop(by = send) {
      turn += 1;
      owed = false;
      const body = { run, tab: viewer.tab, page: viewer.page };
      run = null;
      // Sent before this returns, so a page that is leaving still gets it out.
      let sent;
      try { sent = Promise.resolve(by('stop', body)); } catch (error) { sent = Promise.reject(error); }
      stopping = sent.then(() => {}, () => {});
      return stopping;
    },
    run: () => run,
  };
}

let mornyeNowLoad = null;
let mornyeNowView = null;

// The Notifications switch for Mornye's check, shown only while Mornye is switched on.
function syncMornyeNotifyRow() {
  applyMornyeNotifyRow(document.getElementById('f-notify-mornye-check')?.closest('.set-row'), currentSettings);
}

const MORNYE_STATE_FAILED = "Soulcold 无法读取 Mornye 的状态。稍后再试一次。";
const MORNYE_BROWSER_OPEN_FAILED = "Soulcold 无法打开 Mornye 的浏览器。稍后再试一次。";
const MORNYE_PASS_FAILED = "Soulcold 无法将其传递到 Mornye 的浏览器。";

// The "What you bring" list stays open while Mornye has not answered, is off or is in trouble,
// and folds away once Mornye works.
function mornyeSetupShouldOpen(view) {
  return !view || view.tone === 'bad' || view.tone === 'off';
}

// "Ask Mornye before Soulseek for songs in Chinese, Japanese, Korean or Thai" means nothing while
// the saved order already puts Mornye above Soulseek, so the switch is held with the reason.
function syncAsianScriptsHold() {
  const box = document.getElementById('f-mornye-asian');
  if (!box) return;
  const steps = currentSettings?.Subsonic?.HeartDownloadSources || [];
  const place = name => steps.findIndex(step => String(step?.Source ?? step?.source ?? '').toLowerCase() === name);
  const mornye = place('mornye');
  const soulseek = place('soulseek');
  holdControl(box, mornye !== -1 && soulseek !== -1 && mornye < soulseek, "在“播放源与喜欢”中，Mornye 已经高于 Soulseek。");
}

// The Mornye now card: asked when the page opens, after a Mornye setting is saved, after a pass,
// and from its refresh button. With Mornye switched off in the saved settings it is one quiet line.
function loadMornyeNow() {
  if (!document.getElementById('mornye-card')) return Promise.resolve();
  if (currentSettings && !currentSettings.Spotiflac?.Enabled) {
    drawMornyeNow(mornyeCard({ on: false }));
    return Promise.resolve();
  }
  if (mornyeNowLoad) return mornyeNowLoad;
  const refresh = document.getElementById('mornye-refresh');
  refresh?.classList.add('busy');
  mornyeNowLoad = (async () => {
    try {
      const r = await api('/api/admin/spotiflac/status', { cache: 'no-store' });
      if (!r.ok) throw await failure(r, MORNYE_STATE_FAILED);
      const body = await r.json().catch(() => ({}));
      drawMornyeNow(mornyeCard(body));
    } catch (error) {
      drawMornyeNow({ tone: 'bad', title: "Soulcold 无法读取 Mornye 的状态。", lines: [{ state: 'fail', text: mornyeSentence(failureWords(error, MORNYE_STATE_FAILED)) }], canPass: false, webUrl: null });
    } finally {
      refresh?.classList.remove('busy');
      mornyeNowLoad = null;
    }
  })();
  return mornyeNowLoad;
}

function drawMornyeNow(view) {
  mornyeNowView = view;
  const card = document.getElementById('mornye-card');
  const dot = document.getElementById('mornye-dot');
  const title = document.getElementById('mornye-title');
  const findings = document.getElementById('mornye-findings');
  const actions = document.getElementById('mornye-actions');
  const open = document.getElementById('mornye-open');
  const passButton = document.getElementById('mornye-pass-open');
  const refresh = document.getElementById('mornye-refresh');
  if (!card || !title) return;
  const setup = document.getElementById('mornye-setup-fold');
  if (setup) {
    if (mornyeSetupShouldOpen(view)) openFoldOnce(setup, true);
    else closeFoldOnce(setup);
  }
  card.classList.toggle('off', view.tone === 'off');
  if (dot) dot.className = `status-dot ${view.tone}`;
  title.textContent = view.title;
  if (findings) {
    findings.innerHTML = mornyeLinesHtml(view.lines);
    findings.hidden = view.lines.length === 0;
  }
  const url = safeHttpUrl(view.webUrl);
  if (open) {
    open.hidden = !url;
    if (url) open.href = url;
  }
  if (passButton) passButton.hidden = !view.canPass || passState.open;
  if (actions) actions.hidden = !url && !view.canPass;
  if (refresh) refresh.hidden = view.tone === 'off';
}

document.getElementById('mornye-refresh')?.addEventListener('click', () => loadMornyeNow());

// ── The Pass panel ──
// Opens Mornye's check through POST .../assist/start, then asks .../assist each second. While the
// check is live it draws Mornye's check browser from .../assist/frame about five times a second
// and sends the person's own pointer, and only that, to .../assist/input.
const passState = {
  open: false,
  run: 0,             // which opening of the panel the timers and loops belong to
  view: null,
  browser: null,
  seq: 0,
  frameWidth: 0,
  frameHeight: 0,
  zoom: 1,
  pointer: null,      // the pointer held down on the picture, if any
  frameUrl: null,
  pollTimer: null,
  queue: null,
};

const passEl = id => document.getElementById(id);

let passStore = null;
try { passStore = window.sessionStorage; } catch { /* a blocked store: each load is its own tab */ }
const passId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
// How this page was loaded, from the browser's own navigation entry.
const passReloaded = (() => {
  try {
    const entry = performance.getEntriesByType?.('navigation')?.[0];
    return entry ? entry.type === 'reload' : performance.navigation?.type === 1;
  } catch {
    return false;
  }
})();
const passPage = passViewer(passStore, passId, passReloaded);

async function passSend(call, body) {
  const r = await api(`/api/admin/spotiflac/assist/${call}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok && !answer.state) return { started: false, why: serverWords(answer, MORNYE_BROWSER_OPEN_FAILED) };
  return answer;
}

// A stop sent as the page leaves: the browser still delivers it once the page has gone.
const passLeaveSend = (call, body) => fetch(`/api/admin/spotiflac/assist/${call}`, {
  method: 'POST',
  keepalive: true,
  credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json', 'X-Octo-Admin': '1' },
  body: JSON.stringify(body),
});

const passLine = passCalls(passSend, passPage);

passLifecycle(window, {
  store: passStore,
  viewer: passPage,
  makeId: passId,
  isOpen: () => passState.open,
  owesStop: () => passLine.owesStop(),
  close: () => closePass(passLeaveSend),
});

function passQueue() {
  if (passState.queue) return passState.queue;
  passState.queue = passInputQueue(async event => {
    const r = await api('/api/admin/spotiflac/assist/input', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (!r.ok) throw await failure(r, MORNYE_PASS_FAILED);
    if (event.type !== 'mouseMoved') passNote('');
  }, {
    failed: (event, error) => {
      if (event.type !== 'mouseMoved') passNote(mornyeSentence(failureWords(error, MORNYE_PASS_FAILED)));
    },
  });
  return passState.queue;
}

function passNote(message) {
  const note = passEl('mornye-pass-note');
  if (!note) return;
  note.textContent = message;
  note.hidden = !message;
}

function openPass() {
  const panel = passEl('mornye-pass');
  if (!panel) return;
  passState.open = true;
  panel.hidden = false;
  passEl('mornye-pass-open').hidden = true;
  setPassZoom(passZoomDefault(window.innerWidth), false);
  const heading = passEl('mornye-pass-title');
  heading?.focus({ preventScroll: true });
  panel.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  startPass();
}

// `by` sends the stop another way (the leaving page's).
function closePass(by = undefined) {
  // The run this page started or joined is left on the server too (stopped once no other page
  // is on it, its song's job cancelled), whatever the panel shows; a Pass right after waits for
  // that first.
  if (passLine.owesStop()) passLine.stop(by);
  passState.open = false;
  passState.run += 1;
  clearTimeout(passState.pollTimer);
  passState.queue?.clear();
  passState.pointer = null;
  passEl('mornye-pass').hidden = true;
  showPassFrame(null);
  passState.browser = null;
  const button = passEl('mornye-pass-open');
  if (button) {
    button.hidden = !mornyeNowView?.canPass;
    if (!button.hidden) button.focus();
  }
}

async function startPass() {
  const run = ++passState.run;
  clearTimeout(passState.pollTimer);
  passNote('');
  drawPass(passView({ state: 'opening' }));
  let answer = null;
  try {
    // A Close just before has left the old run first, so this one is new.
    answer = await passLine.start();
  } catch (error) {
    answer = { started: false, why: failureWords(error, MORNYE_BROWSER_OPEN_FAILED) };
  }
  if (run !== passState.run) return;
  // A start that did not open a check shows why, unless a check this one joined is already open.
  const joined = answer.state === 'opening' || answer.state === 'live';
  if (answer.started === false && !joined) {
    drawPass(passView({ ...answer, state: 'unavailable', why: answer.why || answer.error }));
    return;
  }
  if (answer.state) drawPass(passView(answer), answer);
  if (!answer.state || passState.view?.polls) passState.pollTimer = setTimeout(() => pollPass(run), 1000);
}

async function pollPass(run) {
  if (run !== passState.run || !passState.open) return;
  let assist = null;
  try {
    const r = await api('/api/admin/spotiflac/assist', { cache: 'no-store' });
    if (r.ok) assist = await r.json();
  } catch { /* asked again below */ }
  if (run !== passState.run || !passState.open) return;
  if (assist) drawPass(passView(assist), assist);
  if (!assist || passState.view?.polls) passState.pollTimer = setTimeout(() => pollPass(run), 1000);
}

function drawPass(view, assist = null) {
  const before = passState.view?.state;
  passState.view = view;
  const line = passEl('mornye-pass-line');
  if (line) {
    const glyph = view.busy ? 'i-circle-notch' : view.tone === 'ok' ? 'i-check-circle-fill'
      : view.tone === 'warn' ? 'i-warning-circle-fill' : 'i-info-fill';
    line.className = `pass-line ${view.busy ? 'busy' : view.tone}`;
    line.innerHTML = `${icon(glyph)}<span>${esc(view.text)}</span>`;
  }
  const notes = passEl('mornye-pass-notes');
  if (notes) {
    notes.innerHTML = mornyeLinesHtml(view.notes.map(text => ({ state: 'warn', text })));
    notes.hidden = view.notes.length === 0;
  }
  const retry = passEl('mornye-pass-retry');
  if (retry) {
    retry.hidden = !view.retry;
    retry.querySelector('span').textContent = view.retry || '';
  }
  passEl('mornye-pass-actions').hidden = !view.retry;
  passEl('mornye-pass-live').hidden = !view.live;

  const browser = view.live ? assist?.browser ?? null : null;
  if (browser?.id && String(browser.id) !== passState.browser) {
    passState.browser = String(browser.id);
    passState.seq = 0;
    showPassFrame(null);
    setPassFrameSize(Number(browser.width) || 0, Number(browser.height) || 0);
    passFrames(passState.run, passState.browser);
  } else if (!view.live && passState.browser) {
    passState.browser = null;
    showPassFrame(null);
  }
  if (view.state === 'passed' && before !== 'passed') {
    loadMornyeNow();
    refreshStatus();
  }
}

function setPassFrameSize(width, height) {
  if (!(width > 0 && height > 0)) return;
  passState.frameWidth = width;
  passState.frameHeight = height;
  passEl('mornye-pass-box')?.style.setProperty('aspect-ratio', `${width} / ${height}`);
}

function showPassFrame(blob) {
  const img = passEl('mornye-pass-frame');
  const wait = passEl('mornye-pass-wait');
  if (!img) return;
  if (!blob) {
    img.hidden = true;
    img.removeAttribute('src');
    if (passState.frameUrl) URL.revokeObjectURL(passState.frameUrl);
    passState.frameUrl = null;
    if (wait) wait.hidden = false;
    return;
  }
  const old = passState.frameUrl;
  const url = URL.createObjectURL(blob);
  passState.frameUrl = url;
  img.onload = img.onerror = () => { if (old) URL.revokeObjectURL(old); };
  img.src = url;
  img.hidden = false;
  if (wait) wait.hidden = true;
}

// Frames, while the panel is open on this browser, the page is on screen and the check is live.
async function passFrames(run, browser) {
  const current = () => run === passState.run && passState.open && passState.browser === browser && passState.view?.live;
  while (current()) {
    const onScreen = !document.hidden && document.querySelector('section[data-pane="spotiflac"].active');
    if (onScreen) {
      try {
        const r = await api(`/api/admin/spotiflac/assist/frame?browser=${encodeURIComponent(browser)}&after=${passState.seq}`, { cache: 'no-store' });
        if (r.status === 200 && current()) {
          const seq = Number(r.headers.get('X-Frame-Seq'));
          const blob = await r.blob();
          if (current()) {
            if (Number.isFinite(seq)) passState.seq = seq;
            setPassFrameSize(Number(r.headers.get('X-Frame-Width')), Number(r.headers.get('X-Frame-Height')));
            showPassFrame(blob);
          }
        }
      } catch { /* the state, asked each second, says what happened */ }
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

// A new zoom keeps the spot of the frame at the view's top left corner where it was. Mornye's
// check sits at the top left of its page, so zooming in from the whole frame keeps it in view.
function setPassZoom(zoom, keepView = true) {
  const box = passEl('mornye-pass-box');
  if (!box) return;
  const scale = zoom / (passState.zoom || 1);
  const [left, top] = keepView ? [box.scrollLeft * scale, box.scrollTop * scale] : [0, 0];
  passState.zoom = zoom;
  box.dataset.zoom = String(zoom);
  box.style.setProperty('--pass-zoom', String(zoom));
  document.querySelectorAll('#mornye-pass-zoom button').forEach(button => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.zoom) === zoom));
  });
  box.scrollLeft = left;
  box.scrollTop = top;
}

function relayPointer(type, event) {
  const img = passEl('mornye-pass-frame');
  if (!img || img.hidden || !passState.browser || !passState.frameWidth) return;
  const point = passPoint(event.clientX, event.clientY, img.getBoundingClientRect(), passState.frameWidth, passState.frameHeight);
  passQueue().push({ browser: passState.browser, type, x: point.x, y: point.y });
}

(() => {
  const img = passEl('mornye-pass-frame');
  if (!img) return;
  img.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (passState.pointer !== null) return;
    event.preventDefault();
    passState.pointer = event.pointerId;
    img.setPointerCapture?.(event.pointerId);
    relayPointer('mousePressed', event);
  });
  img.addEventListener('pointermove', event => {
    // A mouse moving over the picture is passed on too; a finger only while it is down.
    if (passState.pointer === null ? event.pointerType !== 'mouse' : event.pointerId !== passState.pointer) return;
    relayPointer('mouseMoved', event);
  });
  const lift = event => {
    if (event.pointerId !== passState.pointer) return;
    passState.pointer = null;
    relayPointer('mouseReleased', event);
  };
  img.addEventListener('pointerup', lift);
  img.addEventListener('pointercancel', lift);
  img.addEventListener('contextmenu', event => event.preventDefault());
  img.addEventListener('dragstart', event => event.preventDefault());
})();

passEl('mornye-pass-open')?.addEventListener('click', openPass);
passEl('mornye-pass-close')?.addEventListener('click', () => closePass());
passEl('mornye-pass-retry')?.addEventListener('click', startPass);
passEl('mornye-pass-zoom')?.addEventListener('click', event => {
  const button = event.target.closest('button[data-zoom]');
  if (button) setPassZoom(Number(button.dataset.zoom));
});

function isFieldDirty(el) {
  if (!currentSettings || !el.name?.includes('.')) return false;
  const [section, key] = el.name.split('.');
  const saved = currentSettings?.[section]?.[key];
  let live;
  if (el.type === 'checkbox') live = el.checked;
  else if (el.type === 'number' || el.type === 'range' || el.dataset.number === 'true') {
    live = el.value === '' ? null : Number(el.value);
  }
  else live = el.value;
  if ((saved === null || saved === undefined || saved === '') &&
      (live === null || live === undefined || live === '')) return false;
  return saved != live;
}

const LIDARR_CHOICES_FAILED = "无法从 Lidarr 加载选择。测试上面的连接。";

// "Send played albums to Lidarr" has nowhere to send to until Lidarr is connected: it is held
// with a note while the saved address or key is empty.
function syncLidarrGets() {
  const connected = !!(currentSettings?.Lidarr?.BaseUrl && currentSettings?.Lidarr?.ApiKey);
  holdControl(document.getElementById('f-lidarr-album-on-play'), !connected, "首先连接Lidarr。");
  holdControl(document.getElementById('f-lidarr-keeps-albums'), !connected, "首先连接Lidarr。");
  syncLidarrKeeps(connected);
}

// What the page says and offers follows "Leave hearted albums to Lidarr" as it is set on the page.
function syncLidarrKeeps(connected) {
  const hasConnection = typeof connected === 'boolean'
    ? connected
    : Boolean(currentSettings?.Lidarr?.BaseUrl && currentSettings?.Lidarr?.ApiKey);
  const keeps = hasConnection && Boolean(document.getElementById('f-lidarr-keeps-albums')?.checked);
  const show = (id, on) => {
    const notice = document.getElementById(id);
    if (notice) notice.hidden = !on;
  };
  show('lidarr-octo-files', !keeps);
  show('lidarr-keeps-files', keeps);
  holdControl(
    document.getElementById('f-lidarr-completion'),
    keeps,
    "Soulcold 告诉你一张喜欢的专辑何时到来。",
  );
  const rootEl = document.getElementById('f-lidarr-root');
  const qualityEl = document.getElementById('f-lidarr-quality');
  const metadataEl = document.getElementById('f-lidarr-metadata');
  const root = rootEl && !rootEl.disabled
    ? rootEl.value.trim()
    : (rootEl?.value?.trim() || currentSettings?.Lidarr?.RootFolderPath?.trim() || '');
  const quality = Number(qualityEl && !qualityEl.disabled
    ? qualityEl.value
    : (qualityEl?.value && qualityEl.value !== '0'
      ? qualityEl.value
      : currentSettings?.Lidarr?.QualityProfileId ?? 0));
  const metadata = Number(metadataEl && !metadataEl.disabled
    ? metadataEl.value
    : (metadataEl?.value && metadataEl.value !== '0'
      ? metadataEl.value
      : currentSettings?.Lidarr?.MetadataProfileId ?? 0));
  show('lidarr-keeps-choices-warn', keeps && (!root || quality <= 0 || metadata <= 0));
  const words = document.getElementById('lidarr-timeout-words');
  if (words) {
    words.textContent = keeps
      ? "更换歌曲需要等待 Lidarr 导入多长时间。热情的专辑需要他们需要的时间。"
      : "在尝试下一个来源之前，喜欢需要等待导入多长时间。";
  }
}
document.getElementById('f-lidarr-keeps-albums')?.addEventListener('change', () => syncLidarrKeeps());

// Lidarr owns these choices. Keep them disabled until a saved connection can
// supply real values; this avoids persisting a made-up profile id.
async function loadLidarrOptions() {
  const status = document.getElementById('lidarr-options-status');
  const root = document.getElementById('f-lidarr-root');
  const quality = document.getElementById('f-lidarr-quality');
  const metadata = document.getElementById('f-lidarr-metadata');
  if (!root || !quality || !metadata) return;

  if (status) status.textContent = "正在加载选择...";
  [root, quality, metadata].forEach(el => { el.disabled = true; });
  try {
    const r = await api('/api/admin/lidarr/options', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, LIDARR_CHOICES_FAILED);
    const data = await r.json();

    populateLidarrOptions(data);
  } catch (err) {
    if (status) status.textContent = failureWords(err, LIDARR_CHOICES_FAILED);
  }
}

function populateLidarrOptions(data) {
  const root = document.getElementById('f-lidarr-root');
  if (!root) return;
  markCleanIfWasClean(root.closest('form'), () => fillLidarrOptions(data));
}

function fillLidarrOptions(data) {
  const status = document.getElementById('lidarr-options-status');
  const root = document.getElementById('f-lidarr-root');
  const quality = document.getElementById('f-lidarr-quality');
  const metadata = document.getElementById('f-lidarr-metadata');
  if (!root || !quality || !metadata) return;
  const selectedRoot = root.value || currentSettings?.Lidarr?.RootFolderPath || '';
  const selectedQuality = quality.value !== '0'
    ? quality.value : String(currentSettings?.Lidarr?.QualityProfileId ?? 0);
  const selectedMetadata = metadata.value !== '0'
    ? metadata.value : String(currentSettings?.Lidarr?.MetadataProfileId ?? 0);
  root.innerHTML = "<option value=\"\">选择根文件夹</option>" +
    (data.rootFolders || []).map(x => `<option value="${esc(x.path)}">${esc(x.path)}</option>`).join('');
  quality.innerHTML = "<option value=\"0\">选择质量配置文件</option>" +
    (data.qualityProfiles || []).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  metadata.innerHTML = "<option value=\"0\">选择元数据配置文件</option>" +
    (data.metadataProfiles || []).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  root.value = selectedRoot;
  quality.value = selectedQuality;
  metadata.value = selectedMetadata;
  [root, quality, metadata].forEach(el => { el.disabled = false; });
  const empty = [];
  if (!(data.rootFolders || []).length) empty.push("根文件夹");
  if (!(data.qualityProfiles || []).length) empty.push("质量概况");
  if (!(data.metadataProfiles || []).length) empty.push("元数据配置文件");
  if (status) status.textContent = empty.length
    ? `已连接，但 Lidarr 未返回 ${empty.join(', ')}。`
    : "已连接。从 Lidarr 加载的选项。";
  if (typeof syncLidarrKeeps === 'function') syncLidarrKeeps();
}

['f-lidarr-root', 'f-lidarr-quality', 'f-lidarr-metadata'].forEach(id => {
  document.getElementById(id)?.addEventListener('change', () => syncLidarrKeeps());
});

// ────────────────────────────────────────────────────────────────
// Settings file: where it lives, and the editor
// ────────────────────────────────────────────────────────────────
// ── Config words
// Where settings.json lives and the environment's name, in the words for this install
// (`currentSettings._meta.Install`: docker, native or other). The Settings file page and About
// share them.
function configWhereWords(meta) {
  if (meta?.Install === 'docker') return "保存在映射到 docker-compose.yml 中 /app/config 的文件夹中（./octo-config，除非你更改了它）。";
  return meta?.ConfigFilePath ? `保存在${meta.ConfigFilePath}。` : '';
}

// The environment in this install's words: the From column's word, and where a person changes it.
function configEnvWords(meta) {
  return meta?.Install === 'docker'
    ? { from: "环境（docker-compose.yml 或 .env）", where: "在 docker-compose.yml 或 .env 中" }
    : { from: 'Environment', where: "在环境中" };
}

// Fills the lines that say where settings.json lives, and the environment's place in "Which one
// wins". Before settings load, or from a server that sends no install, they keep their plain words.
function fillConfigWhere(meta = currentSettings?._meta) {
  const words = configWhereWords(meta);
  for (const id of ['raw-config-path', 'meta-config-path']) {
    const line = document.getElementById(id);
    if (line && words) line.textContent = words;
  }
  const rank = document.getElementById('config-env-rank');
  if (rank) {
    rank.innerHTML = meta?.Install === 'docker'
      ? "环境变量，来自 <code>docker-compose.yml</code> 或 <code>.env</code>。"
      : "环境变量。";
  }
}
// ── end Config words

// ── Settings file
// The Edit settings.json view: the file's own text, each secret shown as the placeholder, saved
// whole with the version it was read at, so a file changed meanwhile is never replaced unasked.
const rawEditor = document.getElementById('raw-editor');
const rawError = document.getElementById('raw-error');
const rawForm = document.getElementById('raw-form');
const rawSavedStatus = document.getElementById('raw-saved-status');
// Edits in the editor survive switching away and back; only an explicit reload replaces them.
let rawDirty = false;
// The file's version when the editor's text was read; a save sends it back as If-Match.
let rawVersion = null;

// Marks the editor as holding edits or not. The form's `unsaved` class carries the sidebar dot and
// the view tab's dot, as a card's does, and Let .env decide waits while there are edits.
function setRawDirty(dirty) {
  rawDirty = dirty;
  rawForm?.classList.toggle('unsaved', dirty);
  if (typeof updateNavDirty === 'function') updateNavDirty();
  if (typeof syncUnpinHold === 'function') syncUnpinHold();
}

// Shows `words` under the editor, or hides the line when there are none.
function showRawError(words) {
  if (!rawError) return;
  rawError.textContent = words;
  rawError.hidden = !words;
}

// What is wrong with `text` as a settings file, in the server's words for the same problems, or ''
// when it is one JSON object. The line and column come from the parser's message, which names a
// line and column (Firefox, newer Chrome) or a position (older Chrome).
function rawJsonProblem(text) {
  if (!text.trim()) return "文字为空。为没有设置的设置文件写入 {}。";
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const said = String(error?.message ?? ''); // error-words: only the line and column are read from it
    const lineColumn = /line (\d+) column (\d+)/.exec(said);
    if (lineColumn) return `这不是有效的 JSON。查看行 ${lineColumn[1]}、列 ${lineColumn[2]} 附近。`;
    const position = /position (\d+)/.exec(said);
    if (position) {
      const before = text.slice(0, Number(position[1])).split('\n');
      return `这不是有效的 JSON。查看行 ${before.length}、列 ${before[before.length - 1].length + 1} 附近。`;
    }
    return "这不是有效的 JSON。";
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return "settings.json 必须是一个 JSON 对象，以 { 开头并以 } 结尾。";
  }
  return '';
}

// Puts the editor's caret at a 1-based line and column, with the keyboard in the editor.
function rawCaretTo(line, column) {
  const lines = rawEditor.value.split('\n');
  let at = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i += 1) at += lines[i].length + 1;
  at = Math.min(at + Math.max(column - 1, 0), rawEditor.value.length);
  rawEditor.focus();
  rawEditor.setSelectionRange(at, at);
}

// The line above the editor that says what its text is: a broken file's own text, or an empty
// file standing in for a missing one.
function showRawSource(answer) {
  const unreadable = document.getElementById('raw-unreadable');
  const missing = document.getElementById('raw-missing');
  const at = answer?.error;
  if (unreadable) {
    unreadable.hidden = answer?.source !== 'unreadable';
    unreadable.textContent = at
      ? `settings.json 不是有效的 JSON。查看第 ${at.line} 行、${at.column} 列附近，修复下面的文本，然后保存。`
      : "settings.json 不是有效的 JSON。修改下面的文本，然后保存。";
  }
  if (missing) missing.hidden = answer?.source !== 'missingFile';
}

// Reads settings.json into the editor, unless it holds edits and `force` is not set. True when the
// text was read.
async function loadRawConfig(force = false) {
  if (!rawEditor) return false;
  if (rawDirty && !force) return false;
  try {
    const response = await api('/api/admin/settings-file', { cache: 'no-store' });
    if (!response.ok) throw await failure(response, "Soulcold 无法读取 settings.json。尝试从磁盘重新加载。");
    const answer = await response.json();
    // Typing that started while the file was being read wins over the file.
    if (rawDirty && !force) return false;
    rawEditor.value = answer.text ?? '';
    rawVersion = answer.version ?? null;
    showRawSource(answer);
    showRawError('');
    setRawDirty(false);
    return true;
  } catch (error) {
    showRawError(failureWords(error, "Soulcold 无法读取 settings.json。尝试从磁盘重新加载。"));
    return false;
  }
}

// The pages whose cards hold unsaved edits, by page title, each once. The editor's own form is
// never one of them.
function rawUnsavedPages() {
  const pages = [];
  for (const form of document.querySelectorAll('form[data-section].unsaved')) {
    const name = form.closest('section[data-pane]')?.querySelector('h1')?.textContent.trim();
    if (name && !pages.includes(name)) pages.push(name);
  }
  return pages;
}

// The save confirm's words. Unsaved card edits are named, because every card reloads after the
// file is saved.
function rawSaveWords(pages) {
  const named = pages.length > 1 ? `${pages.slice(0, -1).join(', ')} 和 ${pages[pages.length - 1]}` : pages[0];
  const lost = named ? ` ${named} 上未保存的更改将会丢失，因为每张卡都会重新加载。` : '';
  return `Soulcold 准确保存此文本并应用它。此文件中的值优于你环境中的相同值。${lost}`;
}

// Sends `text` with If-Match `match`, or with none when the file was never read, which the server
// refuses in its own words. A 409 means the file changed since it was read: the person saves over
// it (If-Match: *) or keeps the edits unsaved. True when saved.
async function saveRawFile(text, match) {
  const submit = rawForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  if (rawSavedStatus) rawSavedStatus.textContent = 'Saving…';
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (match) headers['If-Match'] = match;
    const response = await api('/api/admin/settings-file', { method: 'PUT', headers, body: text });
    if (response.status === 409) {
      const answer = await response.json().catch(() => null);
      if (rawSavedStatus) rawSavedStatus.textContent = '';
      if (await askConfirm("settings.json 已更改", serverWords(answer, "settings.json 自你打开以来已更改。"), "保存下来", true)) {
        return await saveRawFile(text, '*');
      }
      showRawError("没有保存。从磁盘重新加载以查看新文本。");
      return false;
    }
    if (response.status === 400 || response.status === 428) {
      const answer = await response.json().catch(() => null);
      if (rawSavedStatus) rawSavedStatus.textContent = '';
      showRawError(serverWords(answer, response.status === 428 ? "重新加载此页面，然后再次保存。" : "Soulcold 无法保存此文本。检查并重试。"));
      if (Number.isInteger(answer?.line) && Number.isInteger(answer?.column)) rawCaretTo(answer.line, answer.column);
      return false;
    }
    if (!response.ok) throw await failure(response, "Soulcold 无法保存 settings.json。再试一次。");
    const answer = await response.json();
    rawVersion = answer.version ?? rawVersion;
    showRawError('');
    showRawSource({ source: 'file' });
    const time = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (rawSavedStatus) rawSavedStatus.innerHTML = `${icon('i-check-circle-fill')}<span>保存在${esc(time)}，${esc(answer.bytes)}字节</span>`;
    setRawDirty(false);
    // Every card reloads, so each shows what the file now says.
    await loadSettings();
    if (typeof refreshStatus === 'function') refreshStatus();
    if (typeof refreshLibraryStatus === 'function') refreshLibraryStatus();
    return true;
  } catch (error) {
    if (rawSavedStatus) rawSavedStatus.textContent = '';
    showRawError(failureWords(error, "Soulcold 无法保存 settings.json。再试一次。"));
    return false;
  } finally {
    submit.disabled = false;
  }
}

if (rawForm) {
  // The live check as the person types, so a problem shows before Save file.
  rawEditor.addEventListener('input', () => {
    if (!rawDirty) setRawDirty(true);
    showRawError(rawEditor.value.trim() ? rawJsonProblem(rawEditor.value) : '');
  });

  rawForm.addEventListener('submit', async event => {
    event.preventDefault();
    const text = rawEditor.value;
    const problem = rawJsonProblem(text);
    if (problem) {
      showRawError(problem);
      rawEditor.focus();
      return;
    }
    const pages = rawUnsavedPages();
    if (!(await askConfirm("保存设置.json？", rawSaveWords(pages), "保存文件", pages.length > 0))) return;
    await saveRawFile(text, rawVersion);
  });

  document.getElementById('raw-reload')?.addEventListener('click', async () => {
    if (rawDirty && !(await askConfirm("放弃你的编辑吗？", "再次从磁盘读取settings.json。", "放弃编辑", true))) return;
    if ((await loadRawConfig(true)) && rawSavedStatus) {
      rawSavedStatus.innerHTML = `${icon('i-check-circle-fill')}<span>已从磁盘重新加载</span>`;
    }
  });
}
// ── end Settings file

// ────────────────────────────────────────────────────────────────
// Values in use: what Octo runs with, and where each value comes from
// ────────────────────────────────────────────────────────────────
// ── Values in use
// The Values in use view: every setting Octo runs with and where its value comes from. It is read
// again each time the view shows, so a save anywhere is always reflected.
const configTable = document.getElementById('config-table');
// The last answer, drawn again when the search or the From filter changes; null after a failed read.
let configAnswer = null;
// Counts reads, so an answer that lands after a newer read started is dropped.
let configReads = 0;

// A setting's name or value as HTML that breaks only between its parts: after a colon, dot,
// underscore or slash that stands between two other characters (so never after a leading slash or
// inside "://"), and between the words of a camelCase part too long to sit on a line of its own.
function configBreaks(text) {
  return escapeHtml(text)
    .replace(/(?<=[^\s:._/])([:._/])(?=[^\s:._/])/g, '$1<wbr>')
    .replace(/[A-Za-z0-9]{20,}/g, part => part.replace(/([a-z])(?=[A-Z])/g, '$1<wbr>'));
}

// A row's value as shown: the server's text, a list or object as its JSON, '' when not set.
function configValue(row) {
  if (row.Value === undefined || row.Value === null) return '';
  return typeof row.Value === 'string' ? row.Value : JSON.stringify(row.Value);
}

// The From column's words for a row, first match wins. A row with no SameAsDefault (an older
// server) reads as a plain settings.json value.
function configFrom(row, meta) {
  if (row.Pinned) return 'settings.json';
  if (row.Source === 'file') return row.SameAsDefault === true ? "settings.json（与默认值相同）" : 'settings.json';
  if (row.Source === 'environment') return configEnvWords(meta).from;
  return 'Default';
}

// What each From filter choice keeps, judged on the From words, so "settings.json" keeps both
// settings.json words and "Environment" keeps the environment's word on every install.
const CONFIG_FROM_FILTERS = {
  file: from => from.startsWith('settings.json'),
  environment: from => from.startsWith('Environment'),
  default: from => from === 'Default',
};

// Removes every row but the header, and any loading, empty or error line.
function clearConfigRows() {
  configTable.querySelectorAll(".config-row:not(.config-row-head), .config-loading").forEach(el => el.remove());
}

// A loading, empty or error line in the table.
function addConfigState(html) {
  const holder = document.createElement('div');
  holder.className = 'config-loading';
  holder.innerHTML = html;
  configTable.appendChild(holder);
}

// Draws the last answer's rows with the current search and From filter applied.
function drawConfigValues() {
  if (!configTable || !configAnswer) return;
  const meta = currentSettings?._meta;
  const search = (document.getElementById('config-search')?.value ?? '').trim().toLowerCase();
  const keep = CONFIG_FROM_FILTERS[document.getElementById('config-from-filter')?.value ?? ''];
  clearConfigRows();
  let shown = 0;
  for (const row of configAnswer.keys ?? []) {
    const value = configValue(row);
    const from = configFrom(row, meta);
    if (search && !`${row.Key}\n${value}`.toLowerCase().includes(search)) continue;
    if (keep && !keep(from)) continue;
    const div = document.createElement('div');
    div.className = 'config-row';
    const valueClass = row.IsSecret ? 'value secret' : (value === '' ? 'value empty' : 'value');
    div.innerHTML = `
      <span class="key">${configBreaks(row.Key)}</span>
      <span class="${valueClass}">${value === '' ? "未设置" : configBreaks(value)}</span>
      <span class="from config-from">${escapeHtml(from)}</span>
    `;
    configTable.appendChild(div);
    shown += 1;
  }
  if (!shown) addConfigState(stateBlock('empty', "没有设置匹配。"));
}

// Let .env decide waits while the editor holds edits: removing keys would change the file under them.
function syncUnpinHold() {
  const button = document.getElementById('config-unpin');
  if (button) button.disabled = rawDirty;
  const held = document.getElementById('config-unpin-held');
  if (held) held.hidden = !rawDirty;
}

// The parts of the view that follow the answer. A broken settings.json shows its line and hides the
// From column, the From filter and the pinned notice; otherwise the notice shows when settings.json
// repeats what the environment sets.
function drawConfigNotices() {
  const unreadable = configAnswer?.fileSource === 'unreadable';
  const line = document.getElementById('config-unreadable');
  if (line) line.hidden = !unreadable;
  configTable?.classList.toggle('no-from', unreadable);
  const pick = document.getElementById('config-from-pick');
  if (pick) pick.hidden = unreadable;
  const box = document.getElementById('config-pinned');
  if (!box) return;
  const pinned = configAnswer && !unreadable ? configAnswer.pinned ?? [] : [];
  box.hidden = !pinned.length;
  const words = document.getElementById('config-pinned-words');
  if (pinned.length && words) {
    const one = pinned.length === 1;
    words.textContent = `settings.json 中的 ${pinned.length} ${one ? 'setting' : 'settings'} ${one ? 'repeats' : 'repeat'} 你的环境设置，因此更改 ${one ? 'it' : 'them'} ${configEnvWords(currentSettings?._meta).where} 不会执行任何操作。`;
  }
  syncUnpinHold();
}

// Reads the values in use and draws them. A failed read clears the rows and the notices, so
// nothing from an earlier read stays on screen under the error.
async function loadConfigSources() {
  if (!configTable) return;
  const read = ++configReads;
  let answer;
  try {
    const response = await api('/api/admin/config-sources', { cache: 'no-store' });
    if (!response.ok) throw await failure(response, "Soulcold 无法读取正在使用的值。再试一次。");
    answer = await response.json();
  } catch (error) {
    if (read !== configReads) return;
    configAnswer = null;
    clearConfigRows();
    drawConfigNotices();
    const words = failureWords(error, "Soulcold 无法读取正在使用的值。再试一次。");
    if (words) addConfigState(stateBlock('error', words));
    return;
  }
  if (read !== configReads) return;
  configAnswer = answer;
  // A hidden filter must never hide rows.
  const filter = document.getElementById('config-from-filter');
  if (answer.fileSource === 'unreadable' && filter) filter.value = '';
  drawConfigNotices();
  drawConfigValues();
}

// Let .env decide: removes the pinned keys from settings.json, sent with the version the list was
// read at. On a 409 the file changed meanwhile: the list is read again first, so the words that
// follow are true when read.
async function unpinConfig() {
  const answer = configAnswer;
  const keys = answer?.pinned ?? [];
  const button = document.getElementById('config-unpin');
  if (!keys.length || rawDirty || !button) return;
  if (!(await askConfirm("让 .env 决定吗？", `${keys.join(', ')}

它们已从 settings.json 中删除。每个都保持相同的值，现在从你的环境中读取。`, "让 .env 决定"))) return;
  button.disabled = true;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (answer.version) headers['If-Match'] = answer.version;
    const response = await api('/api/admin/settings-file/unpin', { method: 'POST', headers, body: JSON.stringify({ keys }) });
    if (response.status === 409) {
      const refused = await response.json().catch(() => null);
      await loadConfigSources();
      noteOrToast(button, serverWords(refused, "同时settings.json发生了变化。该列表现已更新；按 让 .env 再次决定。"), 'error');
      return;
    }
    if (!response.ok) throw await failure(response, "Soulcold 无法更改 settings.json。再试一次。");
    const done = await response.json();
    const kept = (done.kept ?? []).map(entry => `${entry.key}: ${entry.why}`);
    await loadConfigSources();
    // A clean editor follows the file, so its next save carries the new version.
    if (!rawDirty) await loadRawConfig();
    if (typeof loadSettings === 'function') await loadSettings();
    if (typeof refreshStatus === 'function') refreshStatus();
    if (typeof refreshLibraryStatus === 'function') refreshLibraryStatus();
    noteOrToast(button, kept.length ? kept.join(' ') : "从 settings.json 中删除。你的环境现在就决定了这些。", kept.length ? 'info' : 'ok');
  } catch (error) {
    const words = failureWords(error, "Soulcold 无法更改 settings.json。再试一次。");
    if (words) noteOrToast(button, words, 'error');
  } finally {
    syncUnpinHold();
  }
}

document.getElementById('config-search')?.addEventListener('input', drawConfigValues);
document.getElementById('config-from-filter')?.addEventListener('change', drawConfigValues);
document.getElementById('config-unpin')?.addEventListener('click', unpinConfig);
// ── end Values in use

// ── Settings file views
// Each view reads when it shows: Edit reads the file unless the editor holds edits, and Values in
// use reads the values every time, so a save anywhere is always reflected.
pageViews.onShow('raw', 'edit', () => loadRawConfig());
pageViews.onShow('raw', 'values', () => loadConfigSources());
// ── end Settings file views

// ────────────────────────────────────────────────────────────────
// Restart button
// ────────────────────────────────────────────────────────────────
function broadcastServerModeChange(mode) {
  const payload = { mode: String(mode || ''), at: Date.now() };
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel('octo-server-mode');
      ch.postMessage(payload);
      ch.close();
    }
  } catch {}
  try {
    window.localStorage?.setItem('octo.server.modeChangedAt', JSON.stringify(payload));
  } catch {}
}

// The sentence the Restart question adds for someone signed in with the recovery code: the
// restart ends that sign-in, and what they sign in with next depends on a saved Navidrome address.
function restartSignInNote() {
  if (!signedInWithCode) return '';
  return currentSettings?.Subsonic?.Url?.trim()
    ? "\n\n重新启动后，你将使用你的 Navidrome 管理员账户再次登录。"
    : "\n\n重新启动后，你将使用新的恢复代码再次登录。 Soulcold 启动时将其打印在日志中。";
}

document.getElementById('restart-btn').addEventListener('click', async () => {
  const unsavedCards = document.querySelectorAll('form[data-section].unsaved').length;
  const unsavedNote = unsavedCards
    ? `

你在${unsavedCards}卡${unsavedCards === 1 ? '' : 's'}上有未保存的更改；重新启动会丢弃它们。`
    : '';
  if (!(await askConfirm("重新启动Soulcold？", `正在传输的请求将被丢弃，Soulcold 将在 5 到 10 秒内返回。${restartSignInNote()}${unsavedNote}`, '重启', true))) return;
  if (restartSwitchesToOcto() && ensureLibScan()) {
    ensureLibScan().beginSwitch({ fromMigration: false });
    return;
  }
  const btn = document.getElementById('restart-btn');
  const label = btn.querySelector('span');
  btn.disabled = true;
  if (label) label.textContent = 'Restarting…';
  toast("重启已触发。等待服务...");

  try { await api('/api/admin/restart', { method: 'POST' }); }
  catch { /* expected: the connection drops */ }

  const startedWaiting = Date.now();
  const deadline = startedWaiting + 60_000;
  let sawItGo = false;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const r = await api('/api/admin/status', { cache: 'no-store' });
      const waitedForExit = Date.now() - startedWaiting > 15_000;
      if (r.ok && (sawItGo || waitedForExit)) {
        toast("Soulcold 已恢复在线。", 'ok');
        btn.disabled = false;
        if (label) label.textContent = '重启';
        await loadSettings();
        await refreshStatus();
        await loadBackup();
        const activeMode = startupMode || currentSettings?.Server?.Mode || currentServerMode || 'octo';
        broadcastServerModeChange(String(activeMode).toLowerCase());
        return;
      }
      if (!r.ok) sawItGo = true;
    } catch { sawItGo = true; }
  }
  toast("Soulcold 一分钟后还没有回来。它在服务器上的日志说明了原因。", 'error');
  btn.disabled = false;
  if (label) label.textContent = '重启';
});

// Pinned tag stations. The editor keeps each original object intact so fields introduced by a
// newer Octo are not erased when an older browser session edits a row. Station display order
// belongs to each Subsonic client, so the admin UI intentionally does not promise reordering.
let radioDiscoveryStations = [];
const radioPresets = {
  rock: { Name: "岩石探索", Tags: ['rock', "另类摇滚"] },
  jazz: { Name: "爵士乐探索", Tags: ['jazz', "当代爵士乐"] },
  electronic: { Name: "电子发现", Tags: ['electronic', 'electronica', 'idm'] },
};

function radioId() {
  return (crypto.randomUUID?.() || `${Date.now()}${Math.random()}`).replace(/[^a-z0-9]/gi, '').slice(0, 24).toLowerCase();
}

function normalizeRadioStation(item = {}) {
  return { ...item, Id: String(item.Id ?? item.id ?? radioId()), Name: String(item.Name ?? item.name ?? ''),
    Enabled: Boolean(item.Enabled ?? item.enabled ?? true),
    Tags: Array.isArray(item.Tags ?? item.tags) ? [...(item.Tags ?? item.tags)] : [] };
}

function renderRadioDiscovery(stations = radioDiscoveryStations) {
  const list = document.getElementById('radio-discovery-list');
  if (!list) return;
  radioDiscoveryStations = (Array.isArray(stations) ? stations : []).map(normalizeRadioStation);
  list.innerHTML = radioDiscoveryStations.length ? radioDiscoveryStations.map((station, index) => `
 <div class="radio-discovery-row${station.Enabled ? '' : ' is-disabled'}" data-index="${index}">
 <div class="radio-discovery-fields">
<label><span>站名称</span><input class="set-input" data-radio-field="Name" value="${escapeHtml(station.Name)}" maxlength="100" /></label>
<label><span>标签</span><input class="set-input" data-radio-field="Tags" value="${escapeHtml(station.Tags.join(', '))}" placeholder="电子、Electronica、IDM" /></label>
 </div>
<label class="switch" title="显示此电台"><input type="checkbox" data-radio-field="Enabled" ${station.Enabled ? 'checked' : ''} aria-label="启用 ${escapeHtml(station.Name || 'station')}" /><span class="sw-track"></span><span class="sw-thumb"></span></label>
 <div class="radio-row-actions" role="group" aria-label="行动： ${escapeHtml(station.Name || 'station')}">
<button class="btn btn-ghost" type="button" data-radio-action="remove" data-held-too>删除</button>
</div>
</div>`).join('') : "<div class=\"radio-empty\">尚无标签站。上面加一个。</div>";
  syncRadioDiscoveryInput(false);
  syncDependents();
}

function readRadioDiscoveryRows() {
  document.querySelectorAll('.radio-discovery-row').forEach((row, index) => {
    const station = radioDiscoveryStations[index]; if (!station) return;
    station.Name = row.querySelector('[data-radio-field="Name"]')?.value.trim() || '';
    station.Enabled = Boolean(row.querySelector('[data-radio-field="Enabled"]')?.checked);
    station.Tags = (row.querySelector('[data-radio-field="Tags"]')?.value || '').split(',')
      .map(tag => tag.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean).filter((tag, i, all) => all.indexOf(tag) === i);
  });
}

function syncRadioDiscoveryInput(showErrors = true) {
  readRadioDiscoveryRows(); const errors = []; const names = new Set();
  if (radioDiscoveryStations.length > 12) errors.push("使用不超过 12 个标签站。");
  radioDiscoveryStations.forEach((station, index) => {
    const label = `站 ${index + 1}`; const nameKey = station.Name.toLowerCase();
    if (!station.Name) errors.push(`${label} 需要一个名称。`);
    else if (names.has(nameKey)) errors.push(`站名称必须是唯一的 (${station.Name})。`);
    names.add(nameKey);
    if (!station.Tags.length) errors.push(`${station.Name || label} 需要至少一个标签。`);
    if (station.Tags.length > 5) errors.push(`${station.Name || label} 具有五个以上标签。`);
  });
  const error = document.getElementById('radio-discovery-error');
  if (error) { error.hidden = !showErrors || errors.length === 0; error.textContent = errors.join(' '); }
  if (errors.length && showErrors) { document.querySelector('.radio-discovery-row .set-input')?.focus(); return false; }
  const input = document.getElementById('radio-discovery-json'); if (input) input.value = JSON.stringify(radioDiscoveryStations);
  return true;
}

document.querySelectorAll('[data-radio-preset]').forEach(button => button.addEventListener('click', () => {
  readRadioDiscoveryRows();
  if (radioDiscoveryStations.length >= 12) return toast("最多 12 个标签站。", 'error');
  radioDiscoveryStations.push(normalizeRadioStation({ Id: radioId(), Enabled: true, ...radioPresets[button.dataset.radioPreset] })); renderRadioDiscovery();
}));
document.getElementById('radio-add-custom')?.addEventListener('click', () => {
  readRadioDiscoveryRows();
  if (radioDiscoveryStations.length >= 12) return toast("最多 12 个标签站。", 'error');
  radioDiscoveryStations.push(normalizeRadioStation({ Id: radioId(), Name: "定制发现", Enabled: true, Tags: [] })); renderRadioDiscovery();
  document.querySelector('.radio-discovery-row:last-child [data-radio-field="Name"]')?.focus();
});
document.getElementById('radio-discovery-list')?.addEventListener('input', () => syncRadioDiscoveryInput(false));
document.getElementById('radio-discovery-list')?.addEventListener('change', event => {
  if (!event.target.matches('[data-radio-field="Enabled"]')) return;
  event.target.closest('.radio-discovery-row')?.classList.toggle('is-disabled', !event.target.checked);
});
document.getElementById('radio-discovery-list')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-radio-action]'); const row = button?.closest('.radio-discovery-row');
  if (!button || !row) return; readRadioDiscoveryRows(); const index = Number(row.dataset.index);
  if (button.dataset.radioAction === 'remove') radioDiscoveryStations.splice(index, 1);
  renderRadioDiscovery();
});

async function loadRadioStatus() {
  const output = document.getElementById('radio-status'); const select = document.getElementById('radio-user');
  if (!output || !select) return; output.textContent = "正在加载电台状态…";
  try {
    const query = select.value ? `?user=${encodeURIComponent(select.value)}` : '';
    const response = await api(`/api/admin/lastfm/radio${query}`);
    if (!response.ok) throw await failure(response, RADIO_READ_WORDS);
    const data = await response.json(); const previous = select.value; const users = data.users || [];
    lastFmKeyState = keyStateFrom(data);
    radioNotes = data.notes || {};
    drawKeyLines();
    drawRadioNotes();
    select.innerHTML = users.map(user => `<option value="${escapeHtml(user.username)}">${escapeHtml(user.username)}</option>`).join('');
    select.value = users.some(user => user.username === previous) ? previous : (data.selectedUser || '');
    // Most Octo installs have one Navidrome account. Keep the profile selector out
    // of that path, but reveal it when the proxy has genuinely observed multiple
    // authenticated listeners whose histories must remain isolated.
    select.hidden = users.length < 2;
    select.disabled = users.length === 0;
    const listenerSummary = document.getElementById('radio-listener-summary');
    if (listenerSummary) listenerSummary.textContent = users.length === 0
      ? "一旦有人通过 Soulcold 播放音乐就会出现。"
      : users.length === 1
        ? `电台从${users[0].username}的播放中学习。`
        : "选择要查看的电台。";
    const resetTitle = document.getElementById('radio-reset-title');
    if (resetTitle) resetTitle.textContent = select.value ? `忘记电台学到了什么${select.value}` : "忘记电台学过的内容";
    const resetButton = document.getElementById('radio-reset');
    if (resetButton) resetButton.disabled = users.length === 0;
    const learning = data.learning;
    // Stations the last refresh kept as they were get a line of their own, never "failed".
    const carried = learning?.carriedNote || '';
    const refreshError = learning?.lastRefreshError && learning.lastRefreshError !== carried ? learning.lastRefreshError : '';
    const refreshWords = refreshError ? peopleText(refreshError) : false;
    const refreshFailed = !refreshError ? ''
      : refreshWords ? `上次刷新失败：${refreshWords}`
      : "上次刷新失败。 Soulcold 自行再次尝试。";
    const stateMessage = !data.enabled ? "电台已关闭。电台及其历史记录均被保留。"
      : lastFmKeyState === 'refused' ? "Last.fm 拒绝了保存的密钥，因此电台会使用其他来源。"
      : !learning ? "等待第一首歌播放到结束。"
      : learning.needed > 0 ? `${learning.plays} 首歌曲已播放到最后 · ${learning.needed} 首歌曲在你的电台之前播放。`
      : learning.refreshing ? "现在神清气爽。最后的好听歌曲仍然可以播放。"
      : refreshFailed || `${learning.plays}歌曲播放至最后。`;
    // A no-break space keeps the number and its unit on one line.
    const carriedLine = carried
      ? `<p class="radio-carried-note">${escapeHtml(`${carried}。 Soulcold 每 ${learning.carriedRetryMinutes} 分钟重试一次。`)}</p>`
      : '';
    output.innerHTML = `<p class="radio-state-copy">${escapeHtml(stateMessage)}</p>` + carriedLine + ((data.stations || []).length
      ? `<div class="radio-station-grid">${data.stations.map(station => `<article class="radio-station-item"><div><strong>${escapeHtml(station.name)}</strong><span>${escapeHtml(station.kind)}·${station.trackCount}歌曲</span></div><p>${(station.preview || []).map(track => `${escapeHtml(track.title)} by ${escapeHtml(track.artist)}`).join(' · ') || "还没有可以显示的歌曲。"}</p></article>`).join('')}</div>`
      : "<div class=\"radio-empty\">尚无电台。它们在 Soulcold 学习演奏的内容时出现。</div>");
  } catch (error) { output.textContent = failureWords(error, RADIO_READ_WORDS); }
}

const RADIO_READ_WORDS = "Soulcold 无法读取电台。稍后再试一次。";
const RADIO_FORGET_WORDS = "无法忘记它。稍后再试一次。";

// Whether the saved Last.fm key works, as the radio answer says it: 'ok', 'missing' (no key),
// 'refused' (a key Last.fm does not accept), or null while that is not known.
let lastFmKeyState = null;
// The server's own notes for the stations: `tag`, `artistGenre` and `discovery`.
let radioNotes = {};

function keyStateFrom(answer) {
  if (answer?.keyUsable === true) return 'ok';
  if (answer?.hasApiKey === false) return 'missing';
  if (answer?.hasApiKey === true && answer?.keyUsable === false) return 'refused';
  return null;
}

function keyLineHtml(state) {
  const page = "<button type=\"button\" class=\"link-button\" data-open-tab=\"lastfm\">Last.fm页</button>";
  if (state === 'ok') return "开启：Last.fm 的建议会加入混音电台。";
  if (state === 'missing') return `关闭：无 Last.fm 键。在${page}上加一；一键需要 Last.fm Pro。`;
  if (state === 'refused') return `关：Last.fm 拒绝保存的密钥。在${page}上检查一下。`;
  return "当 Last.fm 键起作用时使用。";
}

// The Radio sources line that depends on the key.
function drawKeyLines() {
  const line = document.getElementById('radio-lastfm-line');
  if (line) line.innerHTML = keyLineHtml(lastFmKeyState);
}

function setRadioNote(id, text) {
  const el = document.getElementById(id);
  if (!el) return;
  const words = peopleText(text);
  el.textContent = words || '';
  el.hidden = !words;
}

function drawRadioNotes() {
  setRadioNote('radio-tag-note', radioNotes.tag);
  setRadioNote('radio-artist-genre-note', radioNotes.artistGenre);
  setRadioNote('mix-artist-nokey', radioNotes.artistMix);
  renderNewShareMirror();
}

// The share of each Discovery Radio kept for songs new to the listener is set on Mixes; the
// Radio page repeats it, with a link to where it changes.
function renderNewShareMirror() {
  const line = document.getElementById('radio-newshare-line');
  if (!line) return;
  const share = Math.round(Number(currentSettings?.GeneratedPlaylists?.NewShare) || 0);
  const lead = share > 0
    ? `还保留 ${share}% 库歌曲对听众来说是新的。`
    : "对于听众来说新的歌曲：没有一个被搁置。";
  const set = "<button type=\"button\" class=\"link-button\" data-open-tab=\"mixes/mix-new-share\">设置混音电台</button>查看详情。";
  const extra = peopleText(radioNotes.discovery);
  line.innerHTML = `${lead} ${set}${extra ? ` ${escapeHtml(extra)}` : ''}`;
  line.hidden = false;
}

// The Mixes page needs only the key state; it reads the same answer, without a person.
async function loadRadioKeyState() {
  try {
    const response = await api('/api/admin/lastfm/radio');
    if (!response.ok) return;
    const data = await response.json();
    lastFmKeyState = keyStateFrom(data);
    radioNotes = data.notes || {};
    drawKeyLines();
    drawRadioNotes();
  } catch { /* the lines stay as they were */ }
}
document.getElementById('radio-user')?.addEventListener('change', loadRadioStatus);
document.getElementById('radio-reset')?.addEventListener('click', async event => {
  const user = document.getElementById('radio-user')?.value; if (!user || !(await askConfirm(`忘记了哪些电台了解了 ${user}？`, "下载的音乐不会被删除。", '忘记', true))) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await api(`/api/admin/lastfm/radio/history?user=${encodeURIComponent(user)}`, { method: 'DELETE' });
    if (!response.ok) throw await failure(response, RADIO_FORGET_WORDS);
    toast('Forgotten.'); await loadRadioStatus();
  } catch (error) { toast(failureWords(error, RADIO_FORGET_WORDS), 'error'); } finally { button.disabled = false; }
});

// ────────────────────────────────────────────────────────────────
// Last.fm account: check the API key and shared secret with Last.fm
// ────────────────────────────────────────────────────────────────
const LFM_KEY_TEXT = {
  ok: ['ok', "Last.fm 知道这个键。"],
  invalid: ['bad', "Last.fm 不知道这个密钥。从 Last.fm 上的应用程序页面复制 API 密钥。"],
  unreachable: ['warn', "无法到达 Last.fm 来检查此密钥。"],
};
const LFM_SECRET_TEXT = {
  ok: ['ok', "密钥匹配。可以开始记录播放。"],
  invalid: ['bad', "这不是该 API 密钥的共享密钥。请从 Last.fm 上的同一个应用复制这两个值。"],
  'same-as-key': ['bad', "这又是 API 密钥。共享密钥是另一个值，位于下一行。"],
  missing: ['warn', "请将其添加到 Last.fm 播放记录。电台只使用这个密钥。"],
};

function showLastFmCheck(id, entry) {
  const el = document.getElementById(id);
  if (!el) return;
  el.hidden = !entry;
  if (!entry) return;
  el.className = `lfm-check lfm-check-${entry[0]}`;
  el.textContent = entry[1];
}

function renderLastFmCheck(check) {
  showLastFmCheck('lfm-key-check', LFM_KEY_TEXT[check.key]);
  showLastFmCheck('lfm-secret-check', check.key === 'ok' ? LFM_SECRET_TEXT[check.secret] : null);
  const guide = document.getElementById('lfm-setup-guide');
  if (guide) guide.hidden = check.key === 'ok' && check.secret === 'ok';
}

async function checkLastFmAccount(apiKey, apiSecret) {
  const r = await api('/api/admin/lastfm/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey, apiSecret }),
  });
  if (!r.ok) throw await failure(r, "Last.fm没有回答。稍后再试一次。");
  return r.json();
}

// On opening the tab: what the saved values are worth, without asking Last.fm when nothing is saved.
async function loadLastFmAccount() {
  if (!currentSettings) return; // the settings load calls this once they are in
  const key = currentSettings.LastFm?.ApiKey;
  if (!key) { renderLastFmCheck({ key: 'missing', secret: 'missing' }); return; }
  try { renderLastFmCheck(await checkLastFmAccount(null, null)); } catch { /* the notes stay as they were */ }
}

// Called by the form's Save before anything is written. False stops the save.
async function lastFmAccountMaySave(form) {
  const key = form.querySelector('[name="LastFm.ApiKey"]')?.value.trim() || '';
  const secret = form.querySelector('[name="LastFm.ApiSecret"]')?.value.trim() || '';
  if (!key) { renderLastFmCheck({ key: 'missing', secret: 'missing' }); return true; }
  let check;
  try { check = await checkLastFmAccount(key, secret); } catch { return true; }
  renderLastFmCheck(check);
  if (check.key === 'invalid' || ['invalid', 'same-as-key'].includes(check.secret)) {
    toast("什么也没保存。 Last.fm不接受这些；请参阅每个字段下的注释。", 'error');
    return false;
  }
  return true;
}

// ────────────────────────────────────────────────────────────────
// Last.fm scrobbling: connect each Navidrome user to their own Last.fm
// ────────────────────────────────────────────────────────────────
// Connect opens Last.fm in a new tab, and this page asks Octo every few seconds whether the
// approval has happened, so there is nothing to come back and press. The link lives on the
// server while it waits, so a reload picks the wait up again.
const LFM_POLL_MS = 3000;
const lfmPolls = new Map();      // user (lower case) -> timer
const lfmTabs = new Map();       // user (lower case) -> the tab this page opened for them
const lfmChecking = new Set();   // users with a check out right now
let lfmLastUsers = [];

function lfmAgo(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 90) return "刚才";
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return new Date(iso).toLocaleDateString();
}

async function loadLastFmScrobbling() {
  const list = document.getElementById('lfm-scrobble-users');
  const state = document.getElementById('lfm-scrobble-state');
  if (!list || !state) return;
  try {
    const r = await api('/api/admin/lastfm/scrobble', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, "无法加载听众。稍后再试一次。");
    const d = await r.json();
    const ready = d.hasApiKey && d.hasApiSecret;
    state.hidden = d.available && ready && d.enabled;
    state.className = `lfm-scrobble-state notice ${ready ? '' : 'notice-warn'}`;
    state.textContent = !d.available ? "Last.fm 记录功能在此版本中不可用。"
      : !d.hasApiKey ? "保存上面的 Last.fm API 密钥和共享密钥后才能连接听众。"
      : !d.hasApiSecret ? "保存上面的共享密钥以连接听众。Last.fm 需要它来接收来自 Soulcold 的播放记录。"
      : "记录播放已关闭。已连接的听众仍保持连接。";
    const users = d.users || [];
    lfmLastUsers = users;
    list.innerHTML = users.length ? users.map(u => lfmRow(u, ready)).join('')
      : "<div class=\"radio-empty\">听众一旦使用了Soulcold就会出现在这里。你还可以通过下面的名称连接之一。</div>";
    const add = document.getElementById('lfm-scrobble-add');
    if (add) add.disabled = !ready;
    // Keep waiting on every Connect the server still holds, and stop for the rest.
    const waiting = new Set(users.filter(u => u.awaitingApproval && !u.connected).map(u => u.user.toLowerCase()));
    for (const u of users) if (waiting.has(u.user.toLowerCase())) lfmWatch(u.user);
    for (const key of [...lfmPolls.keys()]) if (!waiting.has(key)) lfmStopWatching(key);
  } catch (e) {
    list.innerHTML = `<div class="radio-empty">${escapeHtml(failureWords(e, "无法加载听众。稍后再试一次。"))}</div>`;
  }
}

function lfmRow(u, ready) {
  const name = escapeHtml(u.user);
  const waiting = u.awaitingApproval && !u.connected && u.approvalUrl;
  let detail;
  let actions;
  if (u.connected) {
    const sent = u.lastSent
      ? `<span class="set-info-d">最后发送：${escapeHtml(u.lastSent.title)}，作者：${escapeHtml(u.lastSent.artist)}，${lfmAgo(u.lastSent.playedAtUtc)}。</span>`
      : '';
    detail = `<span class="set-info-d lfm-state"><span class="status-dot ok"></span><span>连接为<strong>${escapeHtml(u.lastFmUser || "Last.fm账户")}</strong>.</span></span>${sent}`;
    actions = `<button class="btn btn-ghost" type="button" data-lfm-action="disconnect" data-user="${name}">断开连接</button>`;
  } else if (waiting) {
    detail = `<span class="set-info-d lfm-state"><span class="status-dot pending"></span><span>等待Last.fm。允许在打开的选项卡中进行访问；这会自行更新。</span></span>
<span class="set-info-d lfm-hint">以其他人身份登录到 Last.fm？首先以 ${name} 身份登录，或复制链接并将其发送给他们。</span>`;
    actions = `<a class="btn btn-primary" href="${escapeHtml(u.approvalUrl)}" target="lastfm-${name}" rel="noopener">打开Last.fm</a>
<button class="btn btn-ghost" type="button" data-lfm-action="copy" data-user="${name}">复制链接</button>
<button class="btn btn-ghost" type="button" data-lfm-action="cancel" data-user="${name}">取消</button>`;
  } else {
    detail = "<span class=\"set-info-d\">未连接。</span>";
    actions = `<button class="btn" type="button" data-lfm-action="connect" data-user="${name}" ${ready ? '' : 'disabled title="请先保存 API 密钥和共享密钥"'}>连接</button>`;
  }
  const notice = u.notice ? `<span class="set-info-d lfm-user-notice">${escapeHtml(u.notice)}</span>` : '';
  return `<div class="set-row lfm-user"><div class="set-info"><span class="set-info-t">${name}</span>${detail}${notice}</div><div class="set-ctrl lfm-actions">${actions}</div></div>`;
}

function lfmWatch(user) {
  const key = user.toLowerCase();
  if (lfmPolls.has(key)) return;
  lfmPolls.set(key, setInterval(() => lfmTryFinish(user), LFM_POLL_MS));
}

function lfmStopWatching(key) {
  clearInterval(lfmPolls.get(key));
  lfmPolls.delete(key);
}

// One quiet check: 409 means Last.fm has not seen the approval yet, so keep waiting.
async function lfmTryFinish(user) {
  const key = user.toLowerCase();
  if (lfmChecking.has(key)) return;
  lfmChecking.add(key);
  try {
    const r = await api('/api/admin/lastfm/scrobble/finish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user }),
    });
    if (r.status === 409) return;
    const d = await r.json().catch(() => ({}));
    lfmStopWatching(key);
    const tab = lfmTabs.get(key);
    lfmTabs.delete(key);
    if (r.ok) {
      try { tab?.close(); } catch { /* not ours to close any more */ }
      toast(`${user} 作为 ${d.lastFmUser || "他们的账户"} 连接到 Last.fm。`, 'ok');
    } else {
      toast(d.error || `连接 ${user} 失败。`, 'error');
    }
    await loadLastFmScrobbling();
  } catch {
    // A check that did not get through is tried again on the next tick.
  } finally {
    lfmChecking.delete(key);
  }
}

async function lastFmScrobbleAction(action, user, button) {
  if (!user) return;
  const key = user.toLowerCase();
  if (action === 'copy') {
    const url = lfmLastUsers.find(u => u.user.toLowerCase() === key)?.approvalUrl;
    if (!url) return;
    try { await navigator.clipboard.writeText(url); toast("链接已复制。有效期一小时。", 'ok'); }
    catch { await askDialog({ title: "复制此链接", message: "有效期一小时。", confirm: '完成', cancel: null, input: { value: url, readOnly: true } }); }
    return;
  }
  if (action === 'disconnect'
      && !(await askConfirm(`停止为“${user}”记录 Soulcold 播放之外的播放吗？`, "他们的 Last.fm 历史不受影响。", "停止记录", true))) return;
  // The tab has to open inside the click or the browser blocks it; Last.fm's page goes into it
  // once Octo has the link.
  let tab = null;
  if (action === 'connect') {
    tab = window.open('', `lastfm-${user}`);
    try {
      tab?.document.write("<title>Last.fm</title><p style=\"font:15px system-ui;padding:32px;color:#555\">打开 Last.fm…</p>");
    } catch { /* already showing Last.fm */ }
  }
  if (button) button.disabled = true;
  try {
    const r = await api(`/api/admin/lastfm/scrobble/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user }),
    });
    if (!r.ok) throw await failure(r, "Last.fm没有回答。稍后再试一次。");
    const d = await r.json().catch(() => ({}));
    if (action === 'connect') {
      if (tab && !tab.closed) {
        // Last.fm's page gets no hold on this one.
        try { tab.opener = null; } catch { /* ignore */ }
        tab.location.href = d.url;
        lfmTabs.set(key, tab);
      } else {
        toast("你的浏览器无法打开 Last.fm 选项卡。使用打开Last.fm。", 'error');
      }
      lfmWatch(user);
    } else if (action === 'cancel') {
      lfmStopWatching(key);
      try { lfmTabs.get(key)?.close(); } catch { /* ignore */ }
      lfmTabs.delete(key);
    } else if (action === 'disconnect') {
      toast(d.message || 'Disconnected.', 'ok');
    }
    await loadLastFmScrobbling();
  } catch (e) {
    try { tab?.close(); } catch { /* ignore */ }
    toast(failureWords(e, "Last.fm没有回答。稍后再试一次。"), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

document.getElementById('lfm-scrobble-users')?.addEventListener('click', event => {
  const button = event.target.closest('[data-lfm-action]');
  if (button) lastFmScrobbleAction(button.dataset.lfmAction, button.dataset.user, button);
});
document.getElementById('lfm-scrobble-add')?.addEventListener('click', async event => {
  const input = document.getElementById('lfm-scrobble-new-user');
  const user = input?.value.trim();
  if (!user) { input?.focus(); return; }
  await lastFmScrobbleAction('connect', user, event.currentTarget);
  if (lfmPolls.has(user.toLowerCase())) input.value = '';
});
// Coming back from the Last.fm tab: check straight away rather than on the next tick.
function lfmCheckNow() {
  for (const u of lfmLastUsers) if (lfmPolls.has(u.user.toLowerCase())) lfmTryFinish(u.user);
}
window.addEventListener('focus', lfmCheckNow);
document.addEventListener('visibilitychange', () => { if (!document.hidden) lfmCheckNow(); });

// ────────────────────────────────────────────────────────────────
// ListenBrainz: the main token, a token for each listener, and the radio reach
// ────────────────────────────────────────────────────────────────
const LB_CHECK_WORDS = "无法检查令牌。稍后再试一次。";
// Names of the people who have used Octo, from the last read of the listeners.
let lbListeners = [];

// A check's answer as [kind, words], kind being what `lfm-check-` styles: ok, bad or warn.
function lbCheckLine(answer) {
  if (!answer?.configured) return ['warn', "没有保存或输入令牌。"];
  if (answer.valid) return ['ok', answer.userName ? `对于 ${answer.userName} 有效。` : "有效令牌。"];
  return ['bad', peopleText(answer.detail) || "该令牌未被接受。"];
}

function showLbCheck(el, entry) {
  if (!el) return;
  el.hidden = !entry;
  if (!entry) return;
  el.className = `lfm-check lfm-check-${entry[0]}`;
  el.textContent = entry[1];
}

// Asks the token's server about what is typed, saved or not. A box that still holds the saved
// token's placeholder sends no token, so the server checks the saved one.
async function checkListenBrainzToken(user, typed, url, line, button) {
  const placeholder = currentSettings?._meta?.SecretPlaceholder;
  const token = !typed || typed === placeholder ? null : typed;
  showLbCheck(line, ['warn', 'Checking…']);
  if (button) button.disabled = true;
  try {
    const r = await api('/api/admin/listenbrainz/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(user ? { user, token, url } : { token, url }),
    });
    if (!r.ok) throw await failure(r, LB_CHECK_WORDS);
    showLbCheck(line, lbCheckLine(await r.json()));
  } catch (error) {
    showLbCheck(line, ['bad', failureWords(error, LB_CHECK_WORDS) || LB_CHECK_WORDS]);
  } finally {
    if (button) button.disabled = false;
  }
}

// A listener's server: a quiet button while their token is ListenBrainz's, the address box once
// they have one of their own.
function lbServerElement(name, url) {
  const holder = document.createElement('div');
  holder.className = 'lb-token-server';
  if (!url) {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'link-btn';
    open.textContent = "使用另一台服务器";
    open.dataset.lbElsewhere = name;
    open.setAttribute('aria-label', `使用另一台服务器 ${name}`);
    holder.append(open);
    return holder;
  }
  holder.append(lbAddressInput(name, url));
  return holder;
}

function lbAddressInput(name, url) {
  const input = document.createElement('input');
  input.className = 'set-input';
  input.type = 'url';
  input.inputMode = 'url';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = "服务器地址，ListenBrainz 为空";
  input.value = url;
  input.dataset.lbUrl = name;
  input.setAttribute('aria-label', `${name} 为服务器地址，ListenBrainz 为空白`);
  return input;
}

function openListenBrainzAddress(button) {
  const holder = button.closest('.lb-token-server');
  const input = lbAddressInput(button.dataset.lbElsewhere, document.getElementById('f-lb-url')?.value.trim() ?? '');
  holder.replaceChildren(input);
  input.focus();
  input.select();
  syncListenBrainzTokensInput();
}

function lbRowElement(name, value, url) {
  const row = document.createElement('div');
  row.className = 'lb-token-row';
  row.dataset.lbRow = name;
  const label = document.createElement('div');
  label.className = 'lb-token-name';
  label.textContent = name;
  const ctrl = document.createElement('div');
  ctrl.className = 'lb-token-ctrl set-inline';
  const input = document.createElement('input');
  input.className = 'set-input';
  input.type = 'password';
  input.autocomplete = 'new-password';
  input.value = value || '';
  input.dataset.lbUser = name;
  input.setAttribute('aria-label', `ListenBrainz ${name} 的令牌`);
  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'btn';
  check.textContent = '检查';
  check.dataset.lbCheck = name;
  check.disabled = !input.value;
  ctrl.append(input, check);
  const result = document.createElement('div');
  result.className = 'lfm-check';
  result.hidden = true;
  result.setAttribute('role', 'status');
  row.append(label, ctrl, lbServerElement(name, url || ''), result);
  return row;
}

function lbRows() {
  return Array.from(document.getElementById('lb-token-list')?.children || []);
}

function lbEmptyLine() {
  const empty = document.getElementById('lb-token-empty');
  if (empty) empty.hidden = lbRows().length > 0;
}

// The full redraw: a row for each saved name, in saved order, then an empty row for each listener
// not among them. Only the settings load and Undo draw this way; the field is left as it is.
function renderListenBrainzTokens(saved, savedUrls) {
  const list = document.getElementById('lb-token-list');
  if (!list) return;
  const tokens = saved && typeof saved === 'object' ? saved : {};
  const urls = new Map(Object.entries(savedUrls && typeof savedUrls === 'object' ? savedUrls : {})
    .map(([name, url]) => [name.toLowerCase(), url]));
  const names = Object.keys(tokens);
  lbListeners.forEach(name => {
    if (!names.some(known => known.toLowerCase() === name.toLowerCase())) names.push(name);
  });
  list.replaceChildren(...names.map(name => lbRowElement(name, tokens[name], urls.get(name.toLowerCase()))));
  lbEmptyLine();
  syncDependents();
}

// Adds an empty row for each name not on screen. It never touches a row that is there, or the
// field the rows feed.
function mergeListenBrainzListeners(names) {
  const list = document.getElementById('lb-token-list');
  if (!list) return;
  const shown = new Set(lbRows().map(row => row.dataset.lbRow.toLowerCase()));
  names.forEach(name => {
    if (!name || shown.has(name.toLowerCase())) return;
    shown.add(name.toLowerCase());
    list.appendChild(lbRowElement(name, ''));
  });
  lbEmptyLine();
}

function applyListenBrainzTroubles(status) {
  if (!status || typeof status !== 'object') return;
  const troubles = status.troubles && typeof status.troubles === 'object' ? status.troubles : {};
  const byLower = new Map(Object.entries(troubles).map(([user, info]) => [user.toLowerCase(), info]));
  const entryFor = info => [info.status === 429 ? 'warn' : 'bad', peopleText(info.message) || "ListenBrainz 最近记录播放时遇到问题。"];
  lbRows().forEach(row => {
    const info = byLower.get(String(row.dataset.lbRow || '').toLowerCase());
    const line = row.querySelector('.lfm-check');
    if (info && info.message && line) showLbCheck(line, entryFor(info));
  });
  if (status.defaultTrouble && status.defaultTrouble.message) {
    showLbCheck(document.getElementById('lb-token-check'), entryFor(status.defaultTrouble));
  }
}

async function loadListenBrainzListeners() {
  try {
    const r = await api('/api/admin/lastfm/scrobble', { cache: 'no-store' });
    if (!r.ok) return;
    const names = ((await r.json()).users || []).map(entry => entry.user).filter(Boolean);
    lbListeners = names;
    mergeListenBrainzListeners(names);
    try {
      const status = await api('/api/admin/listenbrainz/status', { cache: 'no-store' });
      if (status.ok) applyListenBrainzTroubles(await status.json());
    } catch { /* trouble notices stay hidden when the status read is unavailable */ }
  } catch { /* the rows stay as they are */ }
}

function lbRowValue(row, selector) {
  return row?.querySelector(selector)?.value.trim() ?? '';
}

// The hidden fields hold the rows that have a token, so a cleared row is left out and its token
// and address are removed on Save. A value that is still the saved placeholder passes through as
// it is.
function syncListenBrainzTokensInput() {
  const field = document.getElementById('f-lb-user-tokens');
  if (!field) return;
  const tokens = {};
  const urls = {};
  lbRows().forEach(row => {
    const token = lbRowValue(row, '[data-lb-user]');
    const url = lbRowValue(row, '[data-lb-url]');
    if (token) tokens[row.dataset.lbRow] = token;
    if (token && url) urls[row.dataset.lbRow] = url;
  });
  const addresses = document.getElementById('f-lb-user-urls');
  if (addresses) addresses.value = JSON.stringify(urls);
  field.value = JSON.stringify(tokens);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function addListenBrainzListener() {
  const field = document.getElementById('lb-token-new-user');
  const name = field?.value.trim();
  if (!name) { field?.focus(); return; }
  const known = lbRows().find(row => row.dataset.lbRow.toLowerCase() === name.toLowerCase());
  if (!known) mergeListenBrainzListeners([name]);
  (known || lbRows().at(-1))?.querySelector('input')?.focus();
  field.value = '';
}

// While no main token of ListenBrainz's own is saved, the artist and genre reach has nothing to use.
function syncLbReach() {
  const select = document.querySelector('select[name="RadioSources.ListenBrainzRadioMode"]');
  const saved = currentSettings?.ListenBrainz;
  holdControl(select, !saved?.Token || Boolean(saved.Url), saved?.Url
    ? "需要 ListenBrainz 本身的主要令牌。你的是另一台服务器的。"
    : "需要 ListenBrainz 页面上的主 ListenBrainz 令牌。");
}

document.getElementById('lb-token-check-main')?.addEventListener('click', event => {
  checkListenBrainzToken('', document.getElementById('f-lb-token')?.value.trim() ?? '', document.getElementById('f-lb-url')?.value.trim() ?? '', document.getElementById('lb-token-check'), event.currentTarget);
});
document.getElementById('lb-token-rows')?.addEventListener('input', event => {
  const input = event.target;
  if (input?.dataset?.lbUrl) syncListenBrainzTokensInput();
  // The Add box has no data-lb-user: typing a name there changes no token.
  if (!input?.dataset?.lbUser) return;
  const check = input.closest('.lb-token-row')?.querySelector('[data-lb-check]');
  if (check) check.disabled = !input.value.trim();
  syncListenBrainzTokensInput();
});
document.getElementById('lb-token-rows')?.addEventListener('focusin', event => {
  const input = event.target;
  if (input?.dataset?.lbUser && input.value === currentSettings?._meta?.SecretPlaceholder) input.select();
});
document.getElementById('lb-token-rows')?.addEventListener('click', event => {
  const elsewhere = event.target.closest?.('[data-lb-elsewhere]');
  if (elsewhere) { openListenBrainzAddress(elsewhere); return; }
  const button = event.target.closest?.('[data-lb-check]');
  if (!button) return;
  const row = button.closest('.lb-token-row');
  checkListenBrainzToken(button.dataset.lbCheck, lbRowValue(row, '[data-lb-user]'), lbRowValue(row, '[data-lb-url]'), row?.querySelector('.lfm-check'), button);
});
document.getElementById('lb-token-add')?.addEventListener('click', addListenBrainzListener);
document.getElementById('lb-token-new-user')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  addListenBrainzListener();
});

// ────────────────────────────────────────────────────────────────
// Notifications: send a test through every configured transport
// ────────────────────────────────────────────────────────────────
// ── Notifications
const NOTIFY_TEST_FAILED = "无法发送测试。稍后再试一次。";

// The Notifications page on load: the Family alert rows follow Family, and the sign-in fold opens
// when a token is saved.
function syncNotificationsPage() {
  syncFamilyAlertRows();
  openFoldOnce(document.getElementById('ntfy-sign-in-fold'), !!currentSettings?.Notifications?.NtfyToken);
}

// Draws a test answer under the fields: the server's top line, one dotted line per place, and a
// quiet reminder when what was tested is not saved yet. A null answer clears it.
function drawNotifyTest(answer, unsaved) {
  const out = document.getElementById('notify-test-result');
  const row = document.getElementById('notify-test-row');
  if (!out) return;
  const parts = [];
  if (answer?.words) parts.push(`<div class="set-info-d">${esc(answer.words)}</div>`);
  const results = Array.isArray(answer?.results) ? answer.results : [];
  results.forEach(item => {
    const state = item.ok ? 'ok' : item.configured === false ? 'off' : 'bad';
    parts.push(`<div class="dot-line"><span class="status-dot ${state}" aria-hidden="true"></span><div class="dot-line-body"><div class="set-info-d">${esc(item.words || '')}</div></div></div>`);
  });
  if (unsaved && results.some(item => item.ok)) parts.push("<div class=\"set-info-d\">这测试了你输入的内容。保存以保留它。</div>");
  out.innerHTML = parts.join('');
  if (row) row.hidden = parts.length === 0;
}

// Sends a test message with what the card holds right now, saved or not. Nothing is saved, and
// the card keeps whatever unsaved state it had.
async function sendNotificationTest(button) {
  const form = document.getElementById('notify-transports-form');
  const value = id => document.getElementById(id)?.value ?? '';
  const unsaved = !!form?.classList.contains('unsaved');
  button.disabled = true;
  saveStatus(form, 'Sending…', 'busy');
  try {
    const response = await api('/api/admin/test-notification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ntfyUrl: value('f-ntfy-url'),
        ntfyToken: value('f-ntfy-token'),
        discordWebhookUrl: value('f-discord-webhook'),
      }),
    });
    if (!response.ok) throw await failure(response, NOTIFY_TEST_FAILED);
    drawNotifyTest(await response.json(), unsaved);
    saveStatus(form, '');
  } catch (error) {
    drawNotifyTest(null, false);
    saveStatus(form, failureWords(error, NOTIFY_TEST_FAILED), 'error');
  } finally {
    button.disabled = false;
  }
}
document.getElementById('notify-send-test')?.addEventListener('click', event => sendNotificationTest(event.currentTarget));
// ── end Notifications

// ────────────────────────────────────────────────────────────────
// Library status, library picker, and the download-folder browser
//
// Octo fronts Navidrome, so Navidrome's library is the source of truth for where
// downloads belong. The status line states the whole chain (what Navidrome
// reports, whether Octo can see it, what is therefore in effect) because when
// that chain breaks the symptom is silent: files download fine and never appear.
// ────────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function refreshLibraryStatus() {
  const row = document.getElementById('library-status-row');
  const out = document.getElementById('library-status');
  const pickRow = document.getElementById('library-pick-row');
  const pick = document.getElementById('f-library-path');
  if (!row || !out) return;
  try {
    const r = await api('/api/admin/library-status', { cache: 'no-store' });
    if (!r.ok) return;
    const s = await r.json();
    effectiveLibraryPath = s.effectiveDownloadPath || '';
    libraryFacts = s;
    renderNavidromeAdminLine();
    lastLibraryStatus = s;
    renderSetupChecklist();

    out.innerHTML = libraryStatusLines(s);
    buildHints();
    row.hidden = false;

    // Only ask which library when there is genuinely a choice to make.
    const libs = s.libraries || [];
    if (pick && pickRow && libs.length > 1) {
      markCleanIfWasClean(pick.closest('form'), () => {
        pick.innerHTML = [`<option value="">第一个曲库Navidrome报告</option>`]
          .concat(libs.map(l => {
            const label = `${l.name || l.folder}${l.visible ? '' : " （Soulcold不可见）"}`;
            return `<option value="${esc(l.folder)}">${esc(label)}</option>`;
          })).join('');
        pick.value = s.pinnedLibraryPath || '';
        pick.disabled = false;
        pickRow.hidden = false;
      });
    } else if (pick) {
      // With one library there is nothing to choose, and an empty select would save "" over a
      // pinned library. Disabled fields are not saved.
      pick.disabled = true;
    }
  } catch { /* status is informational; never block the settings UI on it */ }
}
ready.then(refreshLibraryStatus);

// ── Library folder
const BROWSE_FAILED = "无法列出文件夹。稍后再试一次。";

// The dotted lines under "Where songs go", from the answer of /api/admin/library-status.
function libraryStatusLines(status) {
  const line = (state, words, more = '') =>
    `<div class="dot-line"><span class="status-dot ${state}" aria-hidden="true"></span><div class="dot-line-body"><div class="set-info-d">${words}</div>${more}</div></div>`;
  const lines = [];
  if (status.serverMode === 'octo') {
    const folder = `<code>${esc(status.effectiveDownloadPath || '(unset)')}</code>`;
    if (!status.visibleToOcto) {
      return line('bad', `Soulcold 找不到你的音乐文件夹，${folder}。`,
        `<div class="set-info-more">在 Docker 中，在此路径上为 Soulcold 的容器提供一个文件夹。或者选择下面的另一个。</div>`);
    }
    return line('ok', `Soulcold 播放 ${folder} 中的音乐。`)
      + (status.writable
        ? line('ok', "新歌曲也保存在那里。")
        : line('bad', `Soulcold 无法写入 ${folder}，因此无法保存新歌曲。`));
  }
  const navidromeFolder = `<code>${esc(status.navidromeReports || '')}</code>`;
  if (status.navidromeReports && status.visibleToOcto) {
    lines.push(line('ok', `Navidrome 将你的音乐保存在 ${navidromeFolder} 中。 Soulcold可以看到。`));
  } else if (status.navidromeReports) {
    lines.push(line('bad', `Navidrome 将你的音乐保存在 ${navidromeFolder} 中。 Soulcold看不到。`,
      `<div class="set-info-more" id="library-unseen-more">在 Docker 中，为 Soulcold 的容器提供相同路径下的相同文件夹。或者选择我在下面选择的文件夹。</div>`));
  } else if (status.autoDetect) {
    lines.push(line('pending', "等待Navidrome说出它的音乐在哪里。"));
  }
  const saving = `<code>${esc(status.effectiveDownloadPath || '(unset)')}</code>`;
  lines.push(status.writable
    ? line('ok', `新歌曲将保存到 ${saving}。`)
    : line('bad', `Soulcold 无法写入 ${saving}。`));
  if (!status.rescanAuthenticated) {
    lines.push(line('warn', "在 Soulcold 拥有管理员账户之前，Navidrome 可能不会注意到新歌曲。 <button type=\"button\" class=\"link-button\" data-open-tab=\"subsonic/navidrome-admin\">在音乐服务器上添加一个</button>"));
  }
  return lines.join('');
}

// "Save songs in" follows the saved checkbox: checked means Navidrome's folder.
function syncSaveSongsInControl() {
  const control = document.getElementById('f-save-songs-in');
  const follow = document.getElementById('f-autodetect-path');
  if (!control || !follow) return;
  control.value = follow.checked ? 'navidrome' : 'chosen';
}

document.getElementById('f-save-songs-in')?.addEventListener('change', event => {
  const follow = document.getElementById('f-autodetect-path');
  if (!follow) return;
  follow.checked = event.target.value === 'navidrome';
  follow.dispatchEvent(new Event('input', { bubbles: true }));
});

// "More options" opens by itself while the setting inside it is on.
function syncLibraryOptionsFold() {
  openFoldOnce(document.getElementById('library-more-options'), !!document.getElementById('f-local-staging')?.checked);
}
// ── end Library folder

// ── Browse for a download folder ────────────────────────────────
// The endpoint requires a Navidrome admin, because an unauthenticated directory
// lister would turn every Octo install into one. The token lives in memory only:
// not sessionStorage, so it dies with the tab.
// The session lives in an HttpOnly cookie the server sets, so it survives a page
// reload and this script never holds it (and could not read it if it tried).
// Nothing about the sign-in is stored client-side, least of all the password.
// Where Navidrome says its library is. Used as the browser's starting point when
// the path field is empty, so it opens on the folder Octo is actually using
// rather than at the filesystem root.
let effectiveLibraryPath = '';

async function browseFetch(path) {
  const url = '/api/admin/browse' + (path ? `?path=${encodeURIComponent(path)}` : '');
  // same-origin credentials carry the session cookie; nothing to attach by hand.
  return api(url, { cache: 'no-store' });
}

// Resolves to {username, password} or null if dismissed. A native prompt() was
// used here first: it cannot be themed, and it has no password mode, so the
// password appeared in clear on screen.
let credentialsPending = null;
function askCredentials() {
  if (!credentialsPending) {
    credentialsPending = askCredentialsOnce();
    credentialsPending.finally(() => { credentialsPending = null; });
  }
  return credentialsPending;
}

function askCredentialsOnce() {
  const modal = document.getElementById('signin-modal');
  const user = document.getElementById('signin-user');
  const pass = document.getElementById('signin-pass');
  const err = document.getElementById('signin-error');
  const submit = document.getElementById('signin-submit');
  const cancel = document.getElementById('signin-cancel');
  if (!modal) return Promise.resolve(null);

  user.value = '';
  pass.value = '';
  err.textContent = '';
  // Keep focus and assistive tech inside the dialog: the page behind it is inert while it is open.
  const opener = document.activeElement;
  const app = document.querySelector('.app');
  if (app) app.inert = true;
  modal.hidden = false;
  // Focus straight away rather than inside requestAnimationFrame: rAF only runs
  // when the page is producing frames, so a background or non-compositing tab
  // would open the dialog with nothing focused. setTimeout is the belt-and-braces
  // retry for browsers that will not focus an element in the same tick it is shown.
  user.focus();
  if (document.activeElement !== user) setTimeout(() => user.focus(), 0);

  return new Promise(resolve => {
    const close = (value) => {
      modal.hidden = true;
      if (app) app.inert = false;
      if (opener && typeof opener.focus === 'function') opener.focus();
      submit.removeEventListener('click', onSubmit);
      cancel.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      modal.removeEventListener('mousedown', onBackdrop);
      pass.value = '';
      resolve(value);
    };
    const onSubmit = () => {
      if (!user.value.trim() || !pass.value) {
        err.textContent = "需要用户名和密码。";
        return;
      }
      close({ username: user.value.trim(), password: pass.value });
    };
    const onCancel = () => close(null);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); return; }
      // Enter submits from a field or the Sign in button. On Cancel it cancels, like a click.
      if (e.key === 'Enter' && (e.target.tagName === 'INPUT' || e.target === submit)) {
        e.preventDefault();
        onSubmit();
        return;
      }
      if (e.key === 'Tab') {
        const stops = Array.from(modal.querySelectorAll('input, button')).filter(el => !el.disabled);
        const first = stops[0];
        const last = stops[stops.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    // Clicking the backdrop dismisses, but only the backdrop itself: a drag
    // that starts inside the card must not count as an outside click.
    const onBackdrop = (e) => { if (e.target === modal) onCancel(); };

    submit.addEventListener('click', onSubmit);
    cancel.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
    modal.addEventListener('mousedown', onBackdrop);
  });
}

// ── Crashes ─────────────────────────────────────────────────────────────────
// Mounted the first time the page opens. Leaving it stops its work; coming back reloads it.
let crashesPage = null;
let crashesShown = false;
const crashesBadge = document.querySelector('[data-crashes-badge]');

// New crashes are news, not a fault, so the count is neutral and says how many in words.
function setCrashesBadge(count) {
  if (!crashesBadge) return;
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  crashesBadge.className = n ? 'sidebar-nav-badge neutral' : 'sidebar-nav-badge';
  crashesBadge.textContent = n ? String(n) : '';
  if (n) crashesBadge.setAttribute('aria-label', `${n}新崩溃${n === 1 ? '' : 'es'}`);
  else crashesBadge.removeAttribute('aria-label');
  // Status says it too, with the way to them, since Crashes & logs sits low in the sidebar.
  const line = document.getElementById('status-crashes');
  const words = document.getElementById('status-crashes-words');
  if (line && words) {
    line.hidden = !n;
    words.textContent = n ? `自你上次查看以来的${n}新的崩溃报告${n === 1 ? '' : 's'}。` : '';
  }
}

function crashesSpot() {
  return location.hash.startsWith('#crashes/') ? location.hash.slice('#crashes/'.length) : '';
}

function showCrashes(on) {
  if (!on) {
    if (crashesShown) crashesPage?.hide();
    crashesShown = false;
    return;
  }
  crashesShown = true;
  if (!crashesPage) {
    const holder = document.getElementById('crashes-root');
    if (!holder || !window.OctoCrashes) return;
    crashesPage = window.OctoCrashes.mount(holder, {
      header: document.getElementById('crashes-header'),
      viewsBar: document.getElementById('crashes-views'),
      barEnd: document.getElementById('crashes-bar-end'),
      api,
      // Public issue data read anonymously: no cookies, no credentials, and no page address sent along.
      github: url => fetch(url, { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', referrerPolicy: 'no-referrer' }),
      open: (url, target) => window.open(url, target),
      navigator,
      document,
      isSecure: window.isSecureContext,
      askDialog,
      askConfirm,
      note,
      toast,
      failure,
      failureWords,
      setBadge: setCrashesBadge,
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: id => window.clearTimeout(id),
      history: {
        pushState: (state, title, url) => history.pushState(state, title, url),
        replaceState: (state, title, url) => history.replaceState(state, title, url),
        back: () => history.back(),
        get state() { return history.state; },
      },
      saveBlob: (blob, name) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      },
      now: () => Date.now(),
    });
  }
  crashesPage.show(crashesSpot());
}

// Called when the address changes while the pane is open. True once the page has taken the spot.
function routeCrashes(spot) {
  if (!crashesPage) return false;
  crashesPage.route(spot);
  return true;
}

document.getElementById('crashes-refresh')?.addEventListener('click', () => crashesPage?.reload());

// The browser's own confirm(), alert() and prompt() boxes ignore the dashboard's look, so every
// question goes through this one dialog: a title, the words, and buttons named for what they do.
// A destructive question opens on Cancel and colours its button red. Resolves true or false, or,
// with a typed answer, the text entered or null. `mustEqual` keeps the button off until it matches.
// A `link` ({ href, label }, https only) swaps OK for a real link that opens in a new tab and closes the box.
function askDialog({ title, message = '', confirm = '确定', cancel = '取消', danger = false, input = null, link = null }) {
  const modal = document.getElementById('ask-modal');
  if (!modal) return Promise.resolve(input && !input.readOnly ? null : false);
  const byId = id => document.getElementById(id);
  const ok = byId('ask-ok');
  const no = byId('ask-cancel');
  const field = byId('ask-input');
  const typed = !!input && !input.readOnly;
  byId('ask-title').textContent = title;
  byId('ask-desc').textContent = message;
  ok.textContent = confirm;
  ok.classList.toggle('btn-destructive', danger);
  const go = byId('ask-link');
  const linked = !!link && !!go && /^https:\/\//.test(String(link.href));
  ok.hidden = linked;
  if (go) {
    go.hidden = !linked;
    if (linked) {
      go.href = link.href;
      go.textContent = link.label || confirm;
    }
  }
  no.textContent = cancel ?? '';
  no.hidden = cancel === null;
  byId('ask-fields').hidden = !input;
  if (input) {
    byId('ask-label').textContent = input.label ?? '';
    byId('ask-label').hidden = !input.label;
    field.value = input.value ?? '';
    field.placeholder = input.placeholder ?? '';
    field.readOnly = !!input.readOnly;
  }
  const sync = () => { ok.disabled = input?.mustEqual != null && field.value.trim() !== input.mustEqual; };
  sync();

  const opener = document.activeElement;
  const app = document.querySelector('.app');
  if (app) app.inert = true;
  modal.hidden = false;
  const first = input ? field : (linked ? go : (danger && cancel !== null ? no : ok));
  first.focus();
  if (document.activeElement !== first) setTimeout(() => first.focus(), 0);
  if (input?.readOnly) field.select();

  return new Promise(resolve => {
    const close = value => {
      modal.hidden = true;
      if (app) app.inert = false;
      if (opener && typeof opener.focus === 'function') opener.focus();
      ok.removeEventListener('click', onOk);
      go?.removeEventListener('click', onGo);
      ok.hidden = false;
      if (go) go.hidden = true;
      no.removeEventListener('click', onNo);
      modal.removeEventListener('keydown', onKey);
      modal.removeEventListener('mousedown', onBackdrop);
      field.removeEventListener('input', sync);
      resolve(value);
    };
    const onOk = () => { if (!ok.disabled) close(typed ? field.value.trim() : true); };
    const onNo = () => close(typed ? null : false);
    const onGo = () => close(true);
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); onNo(); return; }
      if (e.key === 'Enter' && (e.target === field || e.target === ok)) { e.preventDefault(); onOk(); return; }
      if (e.key === 'Tab') {
        const stops = Array.from(modal.querySelectorAll('input, button, a[href]')).filter(el => !el.disabled && !el.hidden && el.offsetParent !== null);
        const head = stops[0];
        const tail = stops[stops.length - 1];
        if (e.shiftKey && document.activeElement === head) { e.preventDefault(); tail.focus(); }
        else if (!e.shiftKey && document.activeElement === tail) { e.preventDefault(); head.focus(); }
      }
    };
    // Only the backdrop itself: a drag that starts inside the card is not an outside click.
    const onBackdrop = e => { if (e.target === modal) onNo(); };
    ok.addEventListener('click', onOk);
    if (linked) go.addEventListener('click', onGo);
    no.addEventListener('click', onNo);
    modal.addEventListener('keydown', onKey);
    modal.addEventListener('mousedown', onBackdrop);
    field.addEventListener('input', sync);
  });
}

const askConfirm = (title, message, confirm, danger = false) => askDialog({ title, message, confirm, danger });

// One sign-in at a time: callers that ask while one is open share its answer, so two lists loading
// together make one prompt and one request, and both go on once it is done.
let browseAuthPending = null;

async function browseAuthenticateOnce() {
  const creds = await askCredentials();
  if (!creds) return { ok: false, words: "登录已取消。这需要一个 Navidrome 管理员账户。" };
  const r = await api('/api/admin/browse/auth', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(creds),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, words: serverWords(data, "无法登录。请稍后再试。") };
  showSignedIn(data.user);
  return { ok: true, words: '' };   // the session is now in the cookie the response set, kept for this browser
}

async function browseAuthenticate(result) {
  if (!browseAuthPending) {
    browseAuthPending = browseAuthenticateOnce();
    browseAuthPending.finally(() => { browseAuthPending = null; });
  }
  const outcome = await browseAuthPending;
  // Without these words the area that asked kept saying "Loading…" forever.
  if (!outcome.ok && result) result.textContent = outcome.words;
  return outcome.ok;
}

// The one way a page says it needs a Navidrome admin's sign-in. It waits for the person: nothing
// opens until they press the button, and a canceled or refused sign-in says so under it.
function needsAdminCard(holder, retry, words = '') {
  if (!holder) return;
  holder.innerHTML = `<div class="notice notice-warn needs-admin" role="status">
 <p>这需要你的Navidrome管理员账户。${signedInWithCode ? " 你已使用恢复代码登录，但这在这里还不够。" : ''}</p>
${words ? `<p class="needs-admin-words">${esc(words)}</p>` : ''}
<button type="button" class="btn btn-sm" data-needs-admin>登录Navidrome</button>
</div>`;
  holder.querySelector('[data-needs-admin]').addEventListener('click', async () => {
    const scratch = document.createElement('div');
    if (await browseAuthenticate(scratch)) { retry(); return; }
    needsAdminCard(holder, retry, scratch.textContent);
  });
}

// Whether this browser is signed in with the recovery code (nobody's account).
let signedInWithCode = false;

// The footer says who this browser is signed in as. The sign-in is remembered across restarts
// and lapses only after 90 days without a visit (an hour for the recovery code); Sign out ends it now.
function showSignedIn(user, recovery = false) {
  signedInAs = user && !recovery ? user : null;
  signedInWithCode = !!user && !!recovery;
  forgetFamilySupport(user || null);
  const line = document.getElementById('signed-in');
  if (!line) return;
  line.hidden = !user;
  document.getElementById('signed-in-user').textContent =
    !user ? '' : recovery ? "使用恢复代码登录" : `登录身份为 ${user}`;
  const everywhere = document.getElementById('sign-out-everywhere');
  if (everywhere) everywhere.hidden = !user || recovery;
  const navidrome = document.getElementById('sign-in-navidrome');
  if (navidrome) navidrome.hidden = !user || !recovery;
}

async function loadSignedIn() {
  try {
    const r = await api('/api/admin/browse/session', { credentials: 'same-origin' });
    const body = await r.json();
    showSignedIn(body.signedIn ? body.user : null, body.recovery);
  } catch { showSignedIn(null); }
}

document.getElementById('sign-in-navidrome')?.addEventListener('click', () => {
  browseAuthenticate(document.createElement('div'));
});

document.getElementById('sign-out')?.addEventListener('click', async () => {
  await api('/api/admin/browse/signout', { method: 'POST', credentials: 'same-origin' });
  // Back to the sign-in screen, or to the dashboard when the sign-in is off.
  location.reload();
});

document.getElementById('sign-out-everywhere')?.addEventListener('click', async () => {
  if (!await askConfirm("到处注销？", "每个浏览器和脚本都已登录，因为你必须再次登录。", "到处注销", true)) return;
  await api('/api/admin/browse/signout?everywhere=true', { method: 'POST' });
  location.reload();
});

function renderBrowse(data, result, input) {
  const rows = [];
  if (data.parent) {
    rows.push(`<button type="button" class="btn btn-ghost detect-pick browse-nav" data-path="${esc(data.parent)}">..<span class="detect-tag">向上</span></button>`);
  }
  for (const e of data.entries || []) {
    rows.push(`<button type="button" class="btn btn-ghost detect-pick browse-nav" data-path="${esc(e.path)}">${esc(e.name)}<span class="detect-tag">${e.writable ? 'writable' : 'read-only'}</span></button>`);
  }
  // The track count is what tells you this is the right folder. A library of
  // loose files under a few album folders otherwise renders as almost empty,
  // because only directories are listed.
  const tracks = data.audioFiles > 0
    ? ` <span class="detect-tag">${data.audioFiles.toLocaleString()} 音频 ${data.audioFiles === 1 ? 'file' : 'files'} 这里</span>`
    : (data.path && !data.entries?.length ? " <span class=\"detect-tag\">空</span>" : '');
  const here = data.path
    ? `<code>${esc(data.path)}</code>${tracks}${data.writable ? '' : "<strong>(Soulcold这里不能写)</strong>"}`
    : 'Drives';
  const note = data.containerised
    ? "<div class=\"detect-tag\">Soulcold 在容器中运行，因此这是它可以看到的内容。主机自己的驱动器仅在安装后才会显示。</div>"
    : '';
  const useBtn = data.path && data.exists
    ? `<button type="button" class="btn" id="browse-use" data-path="${esc(data.path)}">使用此文件夹</button>`
    : '';
  const truncated = data.truncated ? "<div class=\"detect-tag\">显示前 1000 个文件夹。</div>" : '';

  result.innerHTML = `${here}${note}<div class="detect-list">${rows.join('')}</div>${truncated}<div style="margin-top:8px">${useBtn}</div>`;

  result.querySelectorAll('.browse-nav').forEach(b =>
    b.addEventListener('click', () => openBrowse(b.dataset.path)));
  document.getElementById('browse-use')?.addEventListener('click', () => {
    input.value = data.path;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    result.innerHTML = `设置为 <code>${esc(data.path)}</code>。保存，然后重新启动Soulcold即可应用。`;
  });
}

async function openBrowse(path) {
  const result = document.getElementById('browse-result');
  const input = document.getElementById('f-download-path');
  if (!result || !input) return;
  result.hidden = false;
  result.textContent = 'Loading…';
  try {
    let r = await browseFetch(path);
    if (r.status === 401) {
      if (!await browseAuthenticate(result)) return;
      r = await browseFetch(path);
    }
    if (!r.ok) throw await failure(r, BROWSE_FAILED);
    renderBrowse(await r.json(), result, input);
  } catch (e) {
    result.textContent = failureWords(e, BROWSE_FAILED);
  }
}

document.getElementById('btn-browse-path')?.addEventListener('click', () => {
  const current = document.getElementById('f-download-path')?.value?.trim();
  openBrowse(current || effectiveLibraryPath || '');
});

// ────────────────────────────────────────────────────────────────
// Music server: what access Octo has, Test connection, and the reverse proxy fold
// ────────────────────────────────────────────────────────────────
// ── Music server
const NAVIDROME_TEST_FAILED = "无法测试连接。稍后再试一次。";
const DETECT_FAILED = "无法寻找服务器。请输入 Navidrome 的地址。";
const DETECT_NONE = "未找到服务器。 Docker 中的 Soulcold 经常看不到你的网络。如果 Navidrome 在 Soulcold 的 docker-compose 中运行，则输入 http://navidrome:4533. 否则输入其网络地址，例如 http://192.168.1.10:4533.";
const DEFAULT_TRUSTED_PROXIES = ['127.0.0.0/8', '::1/128'];

// The last answer of /api/admin/library-status, kept for the line under the admin account.
let libraryFacts = null;

// One dotted line under the admin account fields, from what Octo has and the saved account.
function renderNavidromeAdminLine() {
  const line = document.getElementById('navidrome-admin-line');
  if (!line) return;
  if (!libraryFacts) { line.hidden = true; return; }
  const user = currentSettings?.Subsonic?.AdminUsername || '';
  let state;
  let words;
  if (libraryFacts.isNavidrome === false) {
    state = 'bad';
    words = "该地址的服务器没有说它是Navidrome。音乐仍然可以播放，但其账户都无法打开此仪表板，只能打开恢复代码。";
  } else if (libraryFacts.rescanAuthenticated && user) {
    state = 'ok';
    words = `Soulcold 具有 ${user} 的管理员访问权限。`;
  } else if (libraryFacts.rescanAuthenticated) {
    state = 'warn';
    words = "Soulcold 现在通过你的登录获得管理员访问权限。在此处保存账户，以便在重新启动后保留该账户。";
  } else {
    state = 'bad';
    words = "Soulcold 尚无管理员权限，因此 Navidrome 可能不会注意到新歌曲。";
  }
  line.querySelector('.status-dot').className = `status-dot ${state}`;
  line.querySelector('.dot-line-body').textContent = words;
  line.hidden = false;
}

// Tests what the Connection card holds right now, saved or not. Nothing is saved.
async function testNavidromeConnection(button) {
  const form = document.getElementById('subsonic-connection-form');
  const value = id => document.getElementById(id)?.value ?? '';
  button.disabled = true;
  saveStatus(form, 'Testing…', 'busy');
  try {
    const response = await api('/api/admin/navidrome/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: value('f-subsonic-url'),
        adminUsername: value('f-admin-user'),
        adminPassword: value('f-admin-pass'),
      }),
    });
    if (!response.ok) throw await failure(response, NAVIDROME_TEST_FAILED);
    renderTestChecks('navidrome-test-list', await response.json());
    saveStatus(form, '');
  } catch (error) {
    renderTestChecks('navidrome-test-list', { checks: [] });
    saveStatus(form, failureWords(error, NAVIDROME_TEST_FAILED), 'error');
  } finally {
    button.disabled = false;
  }
}
document.getElementById('navidrome-test-connection')?.addEventListener('click', event => testNavidromeConnection(event.currentTarget));

// The reverse proxy fold opens by itself when a proxy is listed, needs attention, or is set by the environment.
function syncProxyFold() {
  const fold = document.getElementById('proxy-fold');
  if (!fold) return;
  const listed = new Set((document.getElementById('f-trusted-proxies')?.value || '').split(',').map(part => part.trim()).filter(Boolean));
  const differs = listed.size > 0 && (listed.size !== DEFAULT_TRUSTED_PROXIES.length || !DEFAULT_TRUSTED_PROXIES.every(part => listed.has(part)));
  const warning = document.getElementById('trusted-proxies-fix');
  const environment = document.getElementById('trusted-proxies-environment');
  openFoldOnce(fold, differs || !!(warning && !warning.hidden) || !!(environment && !environment.hidden));
}
// ── end Music server

// ────────────────────────────────────────────────────────────────
// Detect Subsonic/Navidrome server on the local network
// ────────────────────────────────────────────────────────────────
const detectBtn = document.getElementById('btn-detect-server');
detectBtn?.addEventListener('click', async () => {
  const urlInput = document.getElementById('f-subsonic-url');
  const result = document.getElementById('detect-server-result');
  detectBtn.disabled = true;
  const label = detectBtn.querySelector('span') ?? detectBtn;
  const original = label.textContent;
  label.textContent = 'Scanning…';
  if (result) { result.hidden = false; result.textContent = "正在扫描本地网络..."; }
  try {
    const r = await api('/api/admin/discover-servers', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, DETECT_FAILED);
    const data = await r.json();
    const servers = data.servers || [];
    if (!servers.length) {
      if (result) result.textContent = DETECT_NONE;
    } else if (servers.length === 1) {
      urlInput.value = servers[0].url;
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      if (result) result.innerHTML =
        `在<code>${esc(servers[0].url)}</code>找到<strong>${esc(servers[0].type || 'Subsonic')}</strong>${esc(servers[0].serverVersion || '')}，在上面填写。保存即可申请。`;
    } else {
      const rows = servers.map(s =>
        `<button type="button" class="btn btn-ghost detect-pick" data-url="${esc(s.url)}">${esc(s.url)} <span class="detect-tag">${esc(s.type || 'subsonic')} ${esc(s.serverVersion || '')}</span></button>`).join('');
      if (result) result.innerHTML = `找到 ${servers.length} 服务器。选择一项：<div class="detect-list">${rows}</div>`;
      result.querySelectorAll('.detect-pick').forEach(b =>
        b.addEventListener('click', () => {
          urlInput.value = b.dataset.url;
          urlInput.dispatchEvent(new Event('input', { bubbles: true }));
          result.querySelectorAll('.detect-pick').forEach(other => other.classList.toggle('is-picked', other === b));
          note(result.querySelector('.detect-list'), "上面已经填了。保存即可申请。");
        }));
    }
  } catch (e) {
    if (result) result.textContent = failureWords(e, DETECT_FAILED);
  } finally {
    detectBtn.disabled = false;
    label.textContent = original;
  }
});

// ────────────────────────────────────────────────────────────────
// Fetched songs: the running download log
// ────────────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function relTime(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "刚才";
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  if (s < 604800) return `${Math.floor(s / 86400)}天前`;
  return new Date(t).toLocaleDateString();
}
function fmtSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / 1048576;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} 知识库`;
}
// Hearted downloads still running, or failed in the last three hours. Finished ones are left to
// the log below, which gets them the moment they land. Polled while the pane is open and
// something is still moving, and not otherwise.
const ACQ_LABELS = {
  queued: 'Queued', searching: 'Searching', downloading: 'Downloading',
  verifying: 'Checking', importing: "添加到库", failed: 'Failed',
};
let acqTimer = null;
let acqMoving = new Set();
// Drawing the list replaces its buttons, and a button replaced between the press and the release
// loses its click, so a list that comes in during a press is drawn once the press has ended (the
// click it ends in comes first).
let acqPressing = false;
let acqDrawOwed = false;
function acqPressEnded() {
  if (!acqPressing) return;
  acqPressing = false;
  if (!acqDrawOwed) return;
  acqDrawOwed = false;
  setTimeout(loadAcquisitions, 0);
}
document.getElementById('acq-list')?.addEventListener('pointerdown', () => { acqPressing = true; });
for (const ended of ['pointerup', 'pointercancel']) document.addEventListener?.(ended, acqPressEnded);
// A button let go outside the window is only seen when the pointer is back with none held.
document.addEventListener?.('pointermove', event => { if (event.buttons === 0) acqPressEnded(); });
globalThis.addEventListener?.('blur', acqPressEnded);
function acqModalOpen() {
  const ask = document.getElementById('ask-modal');
  const sign = document.getElementById('signin-modal');
  return Boolean((ask && ask.hidden === false) || (sign && sign.hidden === false));
}
async function loadAcquisitions() {
  const wrap = document.getElementById('acq-wrap');
  const list = document.getElementById('acq-list');
  if (!wrap || !list) return;
  clearTimeout(acqTimer);
  let rows = [];
  let loaded = false;
  try {
    const r = await api('/api/admin/acquisitions', { cache: 'no-store' });
    // A done row whose kept copy still waits for Lidarr is still waiting, so it stays.
    if (r.ok) {
      rows = ((await r.json()).acquisitions || []).filter(a => a.state !== 'done' || a.waitsAside);
      loaded = true;
    }
  } catch { /* keep existing cards and retry on the next tick */ }
  if (!loaded) {
    const open = document.querySelector('section[data-pane="fetched"]')?.classList.contains('active');
    if (acqMoving.size && open) acqTimer = setTimeout(loadAcquisitions, 3000);
    return;
  }
  if (acqPressing || acqModalOpen()) {
    acqDrawOwed = true;
    const open = document.querySelector('section[data-pane="fetched"]')?.classList.contains('active');
    if (acqModalOpen() && acqMoving.size && open) acqTimer = setTimeout(loadAcquisitions, 3000);
    return;
  }

  const moving = new Set(rows.filter(a => a.state !== 'failed').map(a => a.id));
  // Something that was moving and no longer is has most likely just landed in the log.
  const landed = [...acqMoving].some(id => !moving.has(id));
  acqMoving = moving;
  // What each card's Remove question says of its row is read from here, by key.
  acqRows.clear();
  for (const a of rows) if (a.key) acqRows.set(a.key, a);

  list.hidden = rows.length === 0;
  acqFitWrap();
  const focused = dlogFocusKey(list);
  list.innerHTML = rows.map(a => {
    const pct = typeof a.progress === 'number' ? Math.round(a.progress * 100) : null;
    const failed = a.state === 'failed';
    // A row that offers its holder menu has stopped and waits for a person, whatever its state.
    const held = !failed && acqOffersKeep(a);
    const label = held
      ? 'Waiting'
      : a.waitsAside
        ? 'Kept'
        : a.state === 'downloading' && pct !== null
          ? `正在下载 ${pct}%`
          : a.state === 'queued' && a.ahead > 0
            ? `已排队，${a.ahead} 领先`
            : (ACQ_LABELS[a.state] || a.state);
    const askers = Array.isArray(a.requestedBy) ? a.requestedBy.filter(Boolean) : [];
    const size = fmtSize(a.bytesTotal);
    const sub = [
      a.artist ? escapeHtml(a.artist) : '',
      a.source ? escapeHtml(a.source) : '',
      askers.length ? `<span class="dl-asker">${escapeHtml(askers.join(', '))}</span> 询问` : '',
      escapeHtml(relTime(a.startedAt)),
      size,
    ].filter(Boolean).join(' · ');
    const detail = failed && a.error
      ? `<div class="acq-error">${escapeHtml(a.error)}</div>`
      : pct !== null && a.state === 'downloading'
        ? `<div class="acq-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>`
        : a.note
          ? `<div class="dl-sub acq-note">${escapeHtml(a.note)}</div>`
          : '';
    // No cover yet for a song still on its way: its state's glyph on a tile instead.
    const glyph = failed ? 'i-warning' : a.state === 'queued' ? 'i-clock' : 'i-tray-arrow-down';
    return `<div class="acq-card${failed ? ' failed' : ''}${dlogIsOpen(a.key) ? ' has-log' : ''}">
      <div class="acq-art"><svg class="icon" aria-hidden="true"><use href="#${glyph}"/></svg></div>
      <div class="dl-main">
        <div class="acq-head">
          <div class="dl-title">${escapeHtml(a.title || '?')}</div>
          <span class="dl-badge ${failed ? 'failed' : held ? 'waiting' : 'state'}">${escapeHtml(label)}</span>
        </div>
        <div class="dl-sub">${sub}</div>
        ${detail}
        ${acqActions(a)}
      </div>
      ${acqLog(a)}
    </div>`;
  }).join('');
  dlogAfterRender(list, focused);

  const open = document.querySelector('section[data-pane="fetched"]')?.classList.contains('active');
  if (moving.size && open) acqTimer = setTimeout(loadAcquisitions, 3000);
  if (landed) loadFetched({ withAcquisitions: false });
}

// One Fetched songs row: the file, where it came from, how it was tagged and its saved log. The
// details under it always exist: where the file was saved, and the tagging report when there is one.
function fetchedRow(d) {
  const fmt = (d.format || '?').toUpperCase();
  const badgeClass = fmt === 'FLAC' ? 'flac' : 'mp3';
  // Octo serves the cover (from the song's file, else the address saved with it); the page never
  // loads one from Deezer itself.
  const art = findArt(d.cover);
  const size = fmtSize(d.sizeBytes);
  // Absent on entries written before attribution existed and while Show who asked is off; a row
  // whose name the server holds back says Hidden. The row reads the same either way.
  const askers = Array.isArray(d.requestedBy) ? d.requestedBy.filter(Boolean) : [];
  const who = askers.length
    ? `<span class="dl-asker">${escapeHtml(askers.join(', '))}</span>`
    : d.nameHidden ? "<span class=\"dl-asker dl-asker-hidden\">隐藏</span>" : '';
  const by = [d.artist, d.album].filter(Boolean).map(escapeHtml).join(" <span class=\"dl-dash\">·</span> ");
  const saved = `<div class="dl-saved">保存在<bdi>${escapeHtml(d.path)}</bdi></div>`;
  const more = `<details class="dl-tagging"><summary>${d.tagging ? "它是如何被标记的" : "保存在哪里"}</summary>${saved}${d.tagging ? renderTagReport(d.tagging) : ''}</details>`;
  return `<div class="dl-item">
    ${art}
    <div class="dl-main">
      <div class="dl-title">${escapeHtml(d.title)}</div>
      <div class="dl-by">${by}</div>
    </div>
    <div class="dl-side">
      <div class="dl-tags"><span class="dl-badge ${badgeClass}">${escapeHtml(fmt)}</span><span class="dl-source">${escapeHtml(d.source)}</span>${fetchedFindButton(d)}</div>
      <div class="dl-sub">${escapeHtml(relTime(d.downloadedAt))}${size ? ' · ' + size : ''}${who ? ' · ' + who : ''}</div>
    </div>
  </div>${more}${fetchedLog(d)}`;
}

async function loadFetched({ withAcquisitions = true } = {}) {
  if (withAcquisitions) loadAcquisitions();
  const list = document.getElementById('fetched-list');
  if (!list) return;
  // The filter's words are read here, so Refresh, the activity refresh and opening the page all
  // keep the filter; an empty one lists the newest.
  const q = (document.getElementById('fetched-q')?.value || '').trim();
  const words = q ? "无法搜索获取的歌曲。稍后再试一次。" : "无法加载获取的歌曲。尝试刷新。";
  const token = ++fetchedToken;
  try {
    const r = await api(q ? `/api/admin/downloads?q=${encodeURIComponent(q)}` : '/api/admin/downloads', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, words);
    const items = (await r.json()).downloads || [];
    if (token !== fetchedToken) return;
    delete list.dataset.empty;
    if (items.length) {
      list.innerHTML = items.map(fetchedRow).join('');
    } else if (q) {
      list.innerHTML = stateBlock('empty', "没有获取匹配的歌曲。仅列出下载的歌曲Soulcold，并且仅保留最新的 500 首。");
    } else {
      list.dataset.empty = 'true';
      list.innerHTML = fetchedEmptyBlock();
    }
  } catch (error) {
    if (token !== fetchedToken) return;
    delete list.dataset.empty;
    list.innerHTML = stateBlock('error', failureWords(error, words) || words);
  }
}
document.getElementById('fetched-refresh')?.addEventListener('click', loadFetched);

// Only the newest answer to the typed words draws, so a slow earlier one never replaces it.
let fetchedToken = 0;
let fetchedFilterTimer = null;
// The number of required setup steps missing at the last status read (null: none read, or an
// older server), so the empty list is drawn again when it changes.
let fetchedSetupMissing = null;

// The empty list's words. While setup is unfinished they say so and point at Status.
function fetchedEmptyBlock() {
  const missing = lastStatus?.setup?.summary?.missing;
  const setup = missing > 0
    ? " 设置尚未完成。 <button type=\"button\" class=\"link-button\" data-open-tab=\"status\">查看状态</button>"
    : '';
  const words = "还没有获取到任何歌曲。在音乐应用中给 Soulcold 为你找到的一首歌点喜欢，等它进入你的曲库后，就会显示在这里。";
  return `<div class="state state-empty">${icon('i-circle-dashed')}<span>${escapeHtml(words)}${setup}</span></div>`;
}

// Every drawn status read says how many required steps are missing; the empty list is drawn again
// when that changes.
function syncFetchedEmpty(missing) {
  const next = typeof missing === 'number' ? missing : null;
  if (next === fetchedSetupMissing) return;
  fetchedSetupMissing = next;
  const list = document.getElementById('fetched-list');
  if (list?.dataset.empty === 'true') list.innerHTML = fetchedEmptyBlock();
}

// Typing waits 300 ms for the next key; Enter searches at once.
const fetchedFilter = document.getElementById('fetched-q');
fetchedFilter?.addEventListener('input', () => {
  clearTimeout(fetchedFilterTimer);
  fetchedFilterTimer = setTimeout(() => loadFetched({ withAcquisitions: false }), 300);
});
fetchedFilter?.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  clearTimeout(fetchedFilterTimer);
  loadFetched({ withAcquisitions: false });
});

// ── Afterglow: the page takes its light from a fetched song's cover ─────────────────────────
// Octo reads each cover with the station covers' colour rules (GET /api/admin/ambient): three
// lights behind the glass and an accent. The song chosen under Recently added is remembered in
// this browser; with none chosen, the newest song lights the page. A cover with no colour at
// all leaves Octo's own blue-greys. The last palette is kept too, so a reload starts in it.
const AMBIENT_PICK_KEY = 'octo.ambient.pick';
const AMBIENT_LAST_KEY = 'octo.ambient.last';
let ambientSongs = [];
// The Listening page, once mounted, and whether it is the page on screen.
let listeningPage = null;
let listeningShown = false;

function ambientStoreGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function ambientStoreSet(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* storage off */ }
}
const ambientHex = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const ambientKey = s => `${s.downloadedAt}|${s.artist}|${s.title}`;
// A clear pixel: the Latest fetched tile of a song with no picture shows only its own background.
const NO_ART = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function applyAmbient(colors, accent) {
  const style = document.documentElement.style;
  if (!Array.isArray(colors) || colors.length < 3 || !colors.every(ambientHex) || !ambientHex(accent)) {
    ['--amb-1', '--amb-2', '--amb-3', '--accent-rgb'].forEach(p => style.removeProperty(p));
    return false;
  }
  colors.slice(0, 3).forEach((c, i) => style.setProperty(`--amb-${i + 1}`, c));
  const n = parseInt(accent.slice(1), 16);
  style.setProperty('--accent-rgb', `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`);
  return true;
}

// Start in the last colour before anything has loaded.
function applyLastAmbient() {
  try {
    const last = JSON.parse(ambientStoreGet(AMBIENT_LAST_KEY) || 'null');
    if (last) applyAmbient(last.colors, last.accent);
    else applyAmbient(null, null);
  } catch { /* nothing kept */ }
}
applyLastAmbient();
let ambientLoaded = false;

function chosenAmbientSong() {
  const picked = ambientStoreGet(AMBIENT_PICK_KEY);
  // The chosen song, else the newest: never some other song that happens to have colour, or
  // choosing the newest would show a different one.
  return ambientSongs.find(s => ambientKey(s) === picked) || ambientSongs[0] || null;
}

// lights: true puts the dashboard's lights back even while the Listening page is open (it
// lights the page from its own top cover, and asks for these back when it has none).
function renderLatestFetched(lights = false) {
  const card = document.getElementById('latest-fetched');
  if (!card) return;
  const song = chosenAmbientSong();
  if (!lights && listeningShown) {
    // The Listening page keeps its own lights while it is open.
  } else if (applyAmbient(song?.colors, song?.accent)) {
    ambientStoreSet(AMBIENT_LAST_KEY, JSON.stringify({ colors: song.colors, accent: song.accent }));
  } else {
    ambientStoreSet(AMBIENT_LAST_KEY, null);
  }
  card.hidden = !song;
  if (!song) return;

  // A song with no picture keeps the tile, filled with the page's own light, so the card's text
  // stays where it is from song to song.
  const art = document.getElementById('latest-art');
  art.hidden = false;
  art.onerror = () => { art.onerror = null; art.src = NO_ART; };
  art.src = song.cover ? `${song.cover}&size=504` : NO_ART;
  document.getElementById('latest-kicker').textContent = song === ambientSongs[0] ? "最新获取的" : "为仪表板着色";
  document.getElementById('latest-title').textContent = song.title;
  document.getElementById('latest-sub').textContent = [song.artist, song.album].filter(Boolean).join(' · ');
  const chips = [
    `<span class="now-chip format">${escapeHtml((song.format || '?').toUpperCase())}</span>`,
    song.source ? `<span class="now-chip">${escapeHtml(song.source)}</span>` : '',
    fmtSize(song.sizeBytes) ? `<span class="now-chip">${escapeHtml(fmtSize(song.sizeBytes))}</span>` : '',
    relTime(song.downloadedAt) ? `<span class="now-chip">${escapeHtml(relTime(song.downloadedAt))}</span>` : '',
  ];
  document.getElementById('latest-chips').innerHTML = chips.join('');

  const covers = document.getElementById('latest-covers');
  covers.innerHTML = ambientSongs.map((s, i) => {
    const on = s === song;
    const label = `从 ${s.title}${s.colors ? '' : " （本封面无颜色）"} 为仪表板着色`;
    const img = s.cover
      ? `<img src="${escapeHtml(s.cover)}" alt="" loading="lazy" onerror="this.remove()">`
      : '';
    return `<button type="button" class="now-cover" data-ambient="${i}" aria-pressed="${on}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${img}</button>`;
  }).join('');
}

document.getElementById('latest-covers')?.addEventListener('click', e => {
  const button = e.target.closest('[data-ambient]');
  if (!button) return;
  const song = ambientSongs[Number(button.dataset.ambient)];
  if (!song) return;
  // Choosing the newest song means "follow the newest", so a song fetched later takes over.
  ambientStoreSet(AMBIENT_PICK_KEY, song === ambientSongs[0] ? null : ambientKey(song));
  renderLatestFetched();
  document.querySelector(`#latest-covers [data-ambient="${button.dataset.ambient}"]`)?.focus();
});

let ambientLoading = null;
function loadAmbient() {
  ambientLoading ??= (async () => {
    try {
      const r = await api('/api/admin/ambient', { cache: 'no-store' });
      if (!r.ok) return;
      const data = await r.json();
      ambientSongs = Array.isArray(data.songs) ? data.songs : [];
      ambientLoaded = true;
      renderLatestFetched();
    } catch {
      // The light is a nicety: the page keeps whatever colour it has.
    } finally {
      ambientLoading = null;
    }
  })();
  return ambientLoading;
}

// ── Listening: each person's plays, drawn by /admin/listening.js ───────────────────────────
// The days kept as a choice of its own when it is not one of the presets (set in settings.json).
function ensureKeepDaysChoice(days) {
  const select = document.getElementById('f-listening-keep');
  const n = Number(days);
  if (!select || !Number.isInteger(n) || n <= 0) return;
  if (![...select.options].some(option => Number(option.value) === n)) {
    const option = document.createElement('option');
    option.value = String(n);
    option.textContent = `${n} 天`;
    const after = [...select.options].find(o => Number(o.value) > n);
    select.insertBefore(option, after || null);
  }
}
// Turns recording on from the Listening page itself: saves the one setting, tells the Recording
// card (so it is not left showing off, and is marked changed only for the person's other edit),
// and reads the page again. Answers true, or the words to show when it did not work.
async function turnOnListeningRecording() {
  const words = "无法开启收听记录。请使用下方的“记录收听”开关。";
  try {
    const r = await api('/api/admin/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Listening: { Enabled: true } }),
    });
    if (!r.ok) throw await failure(r, words);
  } catch (error) {
    return failureWords(error, words) || words;
  }
  const input = document.getElementById('f-listening-enabled');
  if (input) {
    input.checked = true;
    rebaseSaved(input.closest('form'), input);
  }
  if (currentSettings) currentSettings.Listening = { ...(currentSettings.Listening || {}), Enabled: true };
  listeningPage?.reload();
  return true;
}

// Mounted the first time the page opens. Leaving it gives the dashboard its own lights back;
// coming back reloads it.
function showListening(on) {
  if (on === listeningShown) {
    if (on) listeningPage?.reload();
    return;
  }
  listeningShown = on;
  if (!on) {
    listeningPage?.pause();
    return;
  }
  const holder = document.getElementById('listening-root');
  if (!holder || !window.OctoListening) return;
  if (listeningPage) {
    listeningPage.resume();
    return;
  }
  listeningPage = window.OctoListening.mount(holder, {
    title: 'Listening',
    canSeeEveryone: true,
    turnOnRecording: turnOnListeningRecording,
    // The dashboard's own lights, as its song picks them; before they have loaded (the page
    // opened at #listening), the last ones kept, then the song's once they answer.
    restoreLights: () => {
      if (ambientLoaded) renderLatestFetched(true);
      else {
        applyLastAmbient();
        loadAmbient();
      }
    },
    cover: (item, size) => (item.songId ? `/api/admin/find/cover?id=${encodeURIComponent(item.songId)}&size=${size || ''}` : ''),
    fetch: async (days, user) => {
      const query = `range=${days}${user ? `&user=${encodeURIComponent(user)}` : ''}`;
      const r = await api(`/api/admin/listening?${query}`, { cache: 'no-store' });
      const data = await r.json().catch(() => null);
      return { ok: r.ok, status: r.status, data, error: serverWords(data ?? {}, "无法加载收听。稍后再试一次。") };
    },
  });
}

document.getElementById('listening-clear')?.addEventListener('click', async () => {
  if (!(await askConfirm("清除播放历史？", "所有人的播放记录都会被删除，收听页面会重新开始。", "清除历史记录", true))) return;
  try {
    const r = await api('/api/admin/listening/clear', { method: 'POST' });
    if (!r.ok) throw await failure(r, "无法清除历史记录。稍后再试一次。");
    const data = await r.json().catch(() => ({}));
    toast(data.cleared === 1 ? "已清除 1 次播放" : `已清除 ${data.cleared ?? 0} 次播放`);
    listeningPage?.reload();
  } catch (e) {
    toast(failureWords(e, "无法清除历史记录。稍后再试一次。"), 'err');
  }
});

// ── How a download was tagged ───────────────────────────────────────────────
// The same block under a Fetched songs row and under "Try it on a song": the release that won
// and how sure Octo is, every candidate it weighed with its biggest penalties, what each field
// was set to and from, the notes, the stage timings and the loudness.
function renderTagReport(report) {
  if (!report) return '';
  const confidence = String(report.confidence || 'None');
  const badge = { Strong: 'good', Medium: 'state', Ambiguous: 'warn', Low: 'warn', None: 'mp3' }[confidence] || 'mp3';
  const distance = typeof report.distance === 'number' ? ` ·距离${report.distance.toFixed(3)}` : '';
  const chosen = report.releaseTitle
    ? `<strong>${escapeHtml(report.releaseTitle)}</strong>${report.releaseDate ? ' (' + escapeHtml(report.releaseDate) + ')' : ''} 来自 ${escapeHtml(report.source || '?')}`
    : "没有选择发布；标签像以前一样来自目录和文件。";
  const rehearsed = report.rehearsed ? "<span class=\"dl-badge warn\">试运行</span>" : '';

  const candidates = (report.candidates || []).map(c => `<div class="config-row tag-candidate">
<div><span class="key">${escapeHtml(c.source)}</span> ${escapeHtml(c.title)}<div class="tag-sub">${escapeHtml(c.album || '')}${c.type ? ' · ' + escapeHtml(c.type) : ''}${c.date ? ' · ' + escapeHtml(c.date) : ''}</div></div>
 <div class="value">${Number(c.distance).toFixed(3)}<div class="tag-sub">${escapeHtml((c.biggestPenalties || []).join(', ') || "没有什么反对的")}</div></div>
</div>`).join('');

  const fields = Object.entries(report.fields || {}).map(([name, f]) => `<div class="config-row">
 <div class="key">${escapeHtml(name)}</div>
 <div class="value">${escapeHtml(f?.value ?? '')}<span class="tag-sub"> 来自${escapeHtml(f?.source || '?')}</span></div>
</div>`).join('');

  const notes = (report.notes || []).map(n => `<li>${escapeHtml(n)}</li>`).join('');
  const stages = Object.entries(report.stageSeconds || {}).map(([k, v]) => `${escapeHtml(k)} ${Number(v).toFixed(1)}s`).join(' · ');
  const loudness = typeof report.integratedLufs === 'number'
    ? `${report.integratedLufs.toFixed(1)} LUFS，峰值 ${Number(report.truePeakDbfs ?? 0).toFixed(1)} dBTP`
    : "未测量";

  return `<div class="tag-report">
 <div class="tag-report-head"><span class="dl-badge ${badge}">${escapeHtml(confidence)}</span>${rehearsed}<span>${chosen}${distance}</span></div>
${candidates ? `<div class="tag-report-title">候选人</div><div class="config-table">${candidates}</div>` : ''}
 ${fields ? `<div class="tag-report-title">字段</div><div class="config-table">${fields}</div>` : ''}
 ${notes ? `<ul class="tag-report-notes">${notes}</ul>` : ''}
 <div class="tag-sub">${stages ? stages + ' · ' : ''}响度${escapeHtml(loudness)}${report.detailsPrefetchHit ? " · 预取发布详细信息" : ''}</div>
</div>`;
}

// "Try it on a song": the whole identification on a library file or on a name, never written.
document.getElementById('tags-preview-run')?.addEventListener('click', async () => {
  const button = document.getElementById('tags-preview-run');
  const status = document.getElementById('tags-preview-status');
  const out = document.getElementById('tags-preview-out');
  const body = {
    path: document.getElementById('tags-preview-path')?.value.trim() || null,
    artist: document.getElementById('tags-preview-artist')?.value.trim() || null,
    title: document.getElementById('tags-preview-title')?.value.trim() || null,
    album: document.getElementById('tags-preview-album')?.value.trim() || null,
  };
  if (!body.path && !(body.artist && body.title)) { // error-words: request field
    status.textContent = "给出音乐文件夹内的路径，或艺人和标题。";
    status.hidden = false;
    return;
  }
  button.disabled = true;
  status.textContent = "询问指纹服务、目录和音乐数据库……";
  status.hidden = false;
  out.hidden = true;
  try {
    const r = await genreBackfillFetch('/api/admin/tags/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw await failure(r, "无法尝试。检查路径或名称，然后重试。");
    const result = await r.json().catch(() => ({}));
    out.innerHTML = renderTagReport(result);
    out.hidden = false;
    status.hidden = true;
  } catch (e) {
    status.textContent = failureWords(e, "无法尝试。检查路径或名称，然后重试。");
  } finally {
    button.disabled = false;
  }
});

// ────────────────────────────────────────────────────────────────
// Download logs, Find songs and Recently removed: what the Octo apps show, for every admin
// ────────────────────────────────────────────────────────────────
// Every call here needs a Navidrome admin's own sign-in (the recovery code is not enough: these
// name peers and files), so a refusal opens the same Navidrome sign-in the Better quality page uses.
// With ask false, a refusal comes back as it is and no sign-in box opens.
async function parityFetch(path, options = {}, holder = null, { ask = true } = {}) {
  let response = await api(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  if (response.status === 401 && ask && await browseAuthenticate(holder)) {
    response = await api(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  }
  return response;
}
const parityJson = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const PARITY_FALLBACK = "Soulcold 无法做到这一点。稍后再试一次。";
async function parityError(response, fallback = PARITY_FALLBACK) {
  return failureWords(await failure(response, fallback), fallback);
}

// "3:07" from seconds.
function parityLength(seconds) {
  if (typeof seconds !== 'number' || seconds <= 0) return '';
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
const parityLossless = format => ['flac', 'wav', 'alac', 'ape', 'aiff', 'aif', 'wv'].includes(String(format || '').toLowerCase().replace(/^\./, '').split(/[ -]/)[0]);
const parityFileName = path => String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';

// ── A download's log ────────────────────────────────────────────────────────
// The same timeline the apps' downloads drawer draws: the searches, the copies found (best
// first, with why each was passed over), the one tried and why, the checks, the tags, the cover,
// the lyrics, the library and the end. In progress cards open it in place; Fetched songs rows
// fold it under the row like "How it was tagged". Saved logs outlive the live list's 3 hours.
const DLOG_GLYPH = {
  queued: 'i-clock', search: 'i-magnifying-glass', found: 'i-stack', try: 'i-arrow-square-out',
  transfer: 'i-tray-arrow-down', check: 'i-check-circle', tags: 'i-tag', cover: 'i-image-square',
  lyrics: 'i-microphone-stage', library: 'i-folder-open', done: 'i-check-circle-fill',
  failed: 'i-x-circle-fill', note: 'i-info',
};
const dlog = { open: new Set(), cache: new Map(), loading: new Set() };
const dlogIsOpen = key => !!key && dlog.open.has(key);

function dlogClock(iso) {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// One copy on a log line: its quality, size, length and peer, and Octo's verdict on it.
function dlogCopy(c) {
  const facts = [c.quality || (c.format || '').toUpperCase(), fmtSize(c.size), parityLength(c.length),
    c.peer ? `来自 ${c.peer}` : '', typeof c.queueLength === 'number' && c.queueLength > 0 ? `${c.queueLength} 在他们的队列中` : '',
    c.freeSlot === true ? "空闲槽位" : ''].filter(Boolean);
  const verdict = typeof c.rank === 'number'
    ? `<span class="dl-badge good">${c.rank === 1 ? "Soulcold的首选" : `选择${c.rank}`}</span>`
    : '';
  return `<div class="dlog-copy">
<div class="dlog-copy-head">${verdict}<span class="dlog-copy-facts">${escapeHtml(facts.join(' · '))}</span></div>
${c.file ? `<div class="dl-path" title="${escapeHtml(c.file)}"><bdi>${escapeHtml(c.file)}</bdi></div>` : ''}
 ${c.note ? `<div class="dlog-copy-note">${escapeHtml(c.note)}</div>` : ''}
</div>`;
}

function renderDlog(events) {
  if (!events?.length) return stateBlock('empty', "尚未记录任何内容。");
  return `<ol class="dlog">${events.map(line => {
    const kind = DLOG_GLYPH[line.kind] ? line.kind : 'note';
    const copies = Array.isArray(line.candidate) ? line.candidate : [];
    const heard = Array.isArray(line.heard) ? line.heard : [];
    const many = copies.length > 3;
    const list = copies.length
      ? (many
        ? `<details class="dlog-more"><summary>${copies.length}份</summary><div class="dlog-copies">${copies.map(dlogCopy).join('')}</div></details>`
        : `<div class="dlog-copies">${copies.map(dlogCopy).join('')}</div>`)
      : '';
    return `<li class="dlog-line k-${kind}">
      <span class="dlog-dot">${icon(DLOG_GLYPH[kind])}</span>
      <div class="dlog-body">
        <div class="dlog-head"><span class="dlog-text">${escapeHtml(line.text)}</span><time class="dlog-time" datetime="${escapeHtml(line.at)}">${escapeHtml(dlogClock(line.at))}</time></div>
        ${line.detail ? `<div class="dlog-detail">${escapeHtml(line.detail)}</div>` : ''}
        ${heard.length ? `<div class="dlog-detail">还听过：${escapeHtml(heard.map(h => `${h.artist} - ${h.title}, ${h.score}% 确定`).join('; '))}</div>` : ''}
        ${list}
      </div>
    </li>`;
  }).join('')}</ol>`;
}

const DLOG_NONE = "Soulcold 没有保留此下载的日志。它会保存从此版本开始的每个下载日志，空间用满后就让最旧的日志消失。";

// What a log answer draws, cached so a list that redraws every few seconds keeps it in place.
function dlogBody(entry) {
  if (!entry) return stateBlock('loading', "正在阅读日志...");
  if (entry.error) return stateBlock('error', entry.error);
  if (entry.kept === 'none') return stateBlock('empty', DLOG_NONE);
  return renderDlog(entry.events);
}

async function dlogLoad(cacheKey, key, at, holder) {
  if (!key) { dlog.cache.set(cacheKey, { kept: 'none', events: [] }); if (holder) holder.innerHTML = dlogBody(dlog.cache.get(cacheKey)); return; }
  if (dlog.loading.has(cacheKey)) return;
  dlog.loading.add(cacheKey);
  try {
    const query = new URLSearchParams({ key });
    if (at) query.set('at', at);
    const response = await parityFetch(`/api/admin/downloads/log?${query}`, {}, holder);
    if (!response.ok) throw await failure(response, "无法读取下载日志。稍后再试一次。");
    const body = await response.json();
    dlog.cache.set(cacheKey, { kept: body.kept, events: body.event || [] });
  } catch (error) {
    dlog.cache.set(cacheKey, { error: failureWords(error, "无法读取下载日志。稍后再试一次。") });
  } finally {
    dlog.loading.delete(cacheKey);
  }
  // The row may have been drawn again meanwhile; fill whichever holder is on the page now.
  document.querySelectorAll('[data-dlog-holder]').forEach(el => {
    if (el.dataset.dlogHolder === cacheKey) el.innerHTML = dlogBody(dlog.cache.get(cacheKey));
  });
}

// In progress: Log, Find songs (an album's row is no one song, so it has no Find songs) and
// Cancel (while still running/queued) under each card, a held one's Keep anyway, and the log
// across the panel when open.
function acqActions(a) {
  if (!a.key) return '';
  const open = dlogIsOpen(a.key);
  const album = a.kind === 'album' || a.heldTracks != null;
  const inProgress = Boolean(a.state && a.state !== 'done' && a.state !== 'failed');
  const cancelling = typeof acqCancelling !== 'undefined' && acqCancelling.has(a.key);
  const cancelLabel = cancelling ? '取消中…' : (a.removable ? "取消下载" : '取消');
  const cancel = inProgress ? `
    <button type="button" class="btn btn-ghost btn-sm btn-danger${cancelling ? ' is-busy' : ''}" data-acq-cancel="${escapeHtml(a.key)}" data-focus-id="cancel:${escapeHtml(a.key)}" aria-disabled="${cancelling ? 'true' : 'false'}" aria-busy="${cancelling ? 'true' : 'false'}"${a.removable ? ' aria-label="取消所有人的下载"' : ''}>${icon(cancelling ? 'i-circle-notch' : 'i-x-circle')}<span>${cancelLabel}</span></button>` : '';
  const find = album ? '' : `
 <button type="button" class="btn btn-ghost btn-sm" data-find-id="${escapeHtml(a.key)}" data-find-title="${escapeHtml(a.title || '')}" data-find-artist="${escapeHtml(a.artist || '')}" data-focus-id="find:${escapeHtml(a.key)}">${icon('i-magnifying-glass')}<span>查找歌曲</span></button>`;
  return `<div class="acq-actions">
<button type="button" class="btn btn-ghost btn-sm" data-dlog-toggle="${escapeHtml(a.key)}" aria-expanded="${open}" data-focus-id="log:${escapeHtml(a.key)}">${icon(open ? 'i-caret-down' : 'i-caret-right')}<span>日志${a.logLines ? ` (${a.logLines})` : ''}</span></button>${find}${cancel}
 ${acqHeldMenus(a)}
</div>`;
}
function acqLog(a) {
  if (!dlogIsOpen(a.key)) return '';
  return `<div class="acq-log" data-dlog-holder="${escapeHtml(a.key)}">${dlogBody(dlog.cache.get(a.key))}</div>`;
}
// Which control had focus, so a redraw every few seconds never throws a keyboard user out.
function dlogFocusKey(list) {
  const active = document.activeElement;
  return active && list.contains(active) ? active.dataset.focusId || null : null;
}
function dlogAfterRender(list, focused) {
  // A running download's log keeps growing, so an open one is read again with each redraw.
  for (const key of dlog.open) if (list.querySelector(`[data-dlog-holder="${CSS.escape(key)}"]`)) dlogLoad(key, key, null, null);
  if (focused) list.querySelector(`[data-focus-id="${CSS.escape(focused)}"]`)?.focus();
}
document.getElementById('acq-list')?.addEventListener('click', event => {
  const toggle = event.target.closest('[data-dlog-toggle]');
  if (!toggle) return;
  const key = toggle.dataset.dlogToggle;
  const card = toggle.closest('.acq-card');
  if (dlog.open.has(key)) {
    dlog.open.delete(key);
    card?.classList.remove('has-log');
    card?.querySelector('.acq-log')?.remove();
  } else {
    dlog.open.add(key);
    card?.classList.add('has-log');
    card?.insertAdjacentHTML('beforeend', acqLog({ key }));
    dlogLoad(key, key, null, card?.querySelector('.acq-log'));
  }
  const open = dlog.open.has(key);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.querySelector('use')?.setAttribute('href', `#${open ? 'i-caret-down' : 'i-caret-right'}`);
});

// ── A held download: Keep anyway ────────────────────────────────────────────
// A held card offers Keep anyway (Keep these anyway on an album holding two or more tracks). It
// acts for one person: its menu lists who may, read when it opens (only to a Navidrome admin's own
// sign-in), each with the label the server gives (their name while Show who asked is on, else
// "Listener 1" and so on) and an opaque token that names them back. A person picked runs the
// action the apps' keepAcquisitionAnyway runs, for that token. What the menu shows is kept here,
// so the list's redraw every few seconds leaves an open menu as it was.
const ACQ_MENUS = {
  keep: { people: 'keepers', path: '/api/admin/acquisitions/keep', caption: "保留谁的副本", none: "没有什么等待被保留", doing: 'Keeping', done: 'Kept' },
  remove: { people: 'removers', path: '/api/admin/acquisitions/remove', caption: "要删除谁的下载", none: "没有什么可删除的", doing: 'Removing', done: 'Removed' },
};
// The rows of the list on screen, by key, so a card's Remove question can name what it removes.
const acqRows = new Map();
// Per menu: which are open, the refusal each shows and the label of the person it acts for right
// now; per row: the people read for its menus, and whether they are being read.
const acqMenu = { open: new Set(), people: new Map(), reading: new Set(), error: new Map(), busy: new Map() };
const acqMenuId = (kind, key) => `${kind}|${key}`;
// Row keys currently being cancelled, so 3s polling redraws keep the button busy and disabled.
const acqCancelling = new Set();

// A menu's person in a sentence: "you" when they are the admin signed in, else their label.
const acqIsViewer = label => Boolean(label && signedInAs) && label.toLowerCase() === signedInAs.toLowerCase();
const acqFor = label => (acqIsViewer(label) ? 'you' : label || "这个人");
// What a row is called: an album's row by its album.
const acqName = row => (row.kind === 'album' ? row.album || row.title : row.title || row.album) || '';

// The line above the In progress list saying what a Keep or a Remove did. It goes after a while, or
// with the next act. Its words stay in place out of sight, so a line longer than the heading's own
// leaves its room behind and nothing under it moves.
let acqSaidTimer = null;
function acqSay(words, kind = 'ok') {
  const said = document.getElementById('acq-said');
  if (!said) return;
  clearTimeout(acqSaidTimer);
  const isError = kind === 'error';
  said.classList.toggle('ok', !isError);
  said.classList.toggle('error', isError);
  said.setAttribute?.('role', isError ? 'alert' : 'status');
  said.querySelector('use')?.setAttribute?.('href', isError ? '#i-x-circle-fill' : '#i-check-circle-fill');
  const span = said.querySelector('span');
  if (words && span) {
    span.textContent = '';
    span.textContent = words;
  }
  said.classList.toggle('on', Boolean(words));
  acqFitWrap();
  if (words && !isError) acqSaidTimer = setTimeout(() => acqSay(''), 8000);
}

// The In progress part shows while it has a row, or the line to say.
function acqFitWrap() {
  const wrap = document.getElementById('acq-wrap');
  const list = document.getElementById('acq-list');
  const said = document.getElementById('acq-said');
  if (!wrap || !list) return;
  wrap.hidden = list.hidden && !said?.classList.contains('on');
  if (wrap.hidden && said) said.querySelector('span').textContent = '';
}

function acqKeepLabel(a) {
  return a.heldTracks >= 2 ? "无论如何保留这些" : "无论如何都要保留";
}

// Whether a row draws its holder menu (Keep anyway): someone waiting in its holds may keep it. The
// row's Waiting badge reads the same, so the two never disagree.
function acqOffersKeep(a) {
  return Boolean(a.key && a.keepAnyway);
}
// Whether a row draws its Remove menu: someone's heart on it can be taken back.
function acqOffersRemove(a) {
  return Boolean(a.key && a.removable);
}
function acqHeldMenus(a) {
  return [
    acqOffersKeep(a) ? acqMenuMarkup(a.key, 'keep', acqKeepLabel(a)) : '',
    acqOffersRemove(a) ? acqMenuMarkup(a.key, 'remove', '移除') : '',
  ].join('');
}

// The words of the Remove question for a row and the person it is for, by what it is: a song's row,
// a hearted album held before any track was fetched (both say Octo stops getting it), and an album
// row with tracks still waiting (they are deleted; songs already in the library stay).
function acqRemoveWords(a, label) {
  const row = a || {};
  const held = Number(row.heldTracks) || 0;
  if (row.kind === 'album' && held > 0) {
    const stay = `歌曲已在 ${acqIsViewer(label) ? 'your' : 'their'} 库中保留。`;
    return held > 1
      ? `${acqName(row)}等待的${held}歌曲被删除； ${stay}`
      : `等待的${acqName(row)}歌曲被删除； ${stay}`;
  }
  return `Soulcold 停止获取 ${acqFor(label)} 的 ${acqName(row)}。`;
}

function acqMenuMarkup(key, kind, label) {
  const id = acqMenuId(kind, key);
  const open = acqMenu.open.has(id);
  return `<details class="acq-menu" data-acq-menu="${kind}" data-acq-key="${escapeHtml(key)}"${open ? ' open' : ''}>
    <summary class="btn btn-ghost btn-sm${kind === 'remove' ? ' btn-danger' : ''}" data-focus-id="${escapeHtml(id)}"><span>${escapeHtml(label)}</span>${icon('i-caret-down')}</summary>
    <div class="acq-menu-body" data-acq-menu-body="${kind}" data-acq-key="${escapeHtml(key)}">${open ? acqMenuBody(key, kind) : ''}</div>
  </details>`;
}

function acqMenuBody(key, kind) {
  const menu = ACQ_MENUS[kind];
  const id = acqMenuId(kind, key);
  const people = acqMenu.people.get(key);
  if (!people) return stateBlock('loading', "读着谁在等待……");
  if (people.error) return stateBlock('error', people.error);
  const holders = (Array.isArray(people[menu.people]) ? people[menu.people] : [])
    .filter(holder => holder && holder.token);
  const error = acqMenu.error.get(id);
  const busy = acqMenu.busy.has(id);
  // While one runs, the caption's line says so, so nothing under it moves.
  const caption = busy
    ? `<div class="acq-menu-caption acq-busy" role="status">${icon('i-circle-notch')}<span>${escapeHtml(`${menu.doing} ${acqFor(acqMenu.busy.get(id))}…`)}</span></div>`
    : `<div class="acq-menu-caption">${escapeHtml(menu.caption)}</div>`;
  const list = holders.length
    ? `${caption}
<div class="acq-menu-people">${holders.map(holder => `<button type="button" class="btn btn-ghost btn-sm" data-acq-act="${kind}" data-acq-key="${escapeHtml(key)}" data-acq-token="${escapeHtml(holder.token)}" data-acq-label="${escapeHtml(holder.label || '')}" data-focus-id="${escapeHtml(`${id}|${holder.token}`)}"${busy ? ' disabled' : ''}>${escapeHtml(holder.label || '')}</button>`).join('')}</div>`
    : stateBlock('empty', menu.none);
  return `${list}${error ? `<div class="acq-error acq-refused" role="alert">${icon('i-x-circle-fill')}<span>${escapeHtml(error)}</span></div>` : ''}`;
}

// Every open body of the row's menus drawn again from what is kept.
function acqMenuFill(key) {
  document.querySelectorAll('[data-acq-menu-body]').forEach(body => {
    const kind = body.dataset.acqMenuBody;
    if (body.dataset.acqKey === key && acqMenu.open.has(acqMenuId(kind, key))) body.innerHTML = acqMenuBody(key, kind);
  });
}

// Who the row's menus can act for, read fresh.
async function acqMenuLoad(key, holder) {
  acqMenu.people.delete(key);
  acqMenu.reading.add(key);
  acqMenuFill(key);
  let people;
  try {
    const response = await parityFetch(`/api/admin/acquisitions/holders?key=${encodeURIComponent(key)}`, {}, holder);
    if (!response.ok) throw await failure(response, "无法读取谁在等待。稍后再试一次。");
    people = await response.json();
  } catch (error) {
    people = { error: failureWords(error, "无法读取谁在等待。稍后再试一次。") };
  }
  acqMenu.reading.delete(key);
  acqMenu.people.set(key, people);
  acqMenuFill(key);
}

// A menu opened or closed by hand. A redraw of an open menu opens it again too, which reads
// nothing new while its people are known or on their way.
function acqMenuToggled(details) {
  const kind = details.dataset.acqMenu;
  const key = details.dataset.acqKey;
  const id = acqMenuId(kind, key);
  if (!details.open) {
    acqMenu.open.delete(id);
    acqMenu.error.delete(id);
    return;
  }
  if (acqMenu.open.has(id) && (acqMenu.people.has(key) || acqMenu.reading.has(key))) return;
  acqMenu.open.add(id);
  acqMenuLoad(key, details.querySelector('[data-acq-menu-body]') || details);
}

// A person picked: their copy is kept, or their download removed. The card is drawn again either
// way: a done row offers it no more, and a refusal shows its words in the menu. The row's other
// menu, still open, reads who is left.
async function acqMenuAct(button) {
  const kind = button.dataset.acqAct;
  const key = button.dataset.acqKey;
  const token = button.dataset.acqToken;
  const label = button.dataset.acqLabel || '';
  const id = acqMenuId(kind, key);
  const menu = ACQ_MENUS[kind];
  if (!menu || acqMenu.busy.has(id)) return;
  const row = acqRows.get(key) || {};
  // Remove takes a heart back, so it asks first, naming the person it acts for.
  if (kind === 'remove') {
    const title = acqIsViewer(label) ? "删除你的下载内容？" : `删除 ${acqFor(label)} 的此下载吗？`;
    if (!(await askConfirm(title, acqRemoveWords(row, label), '移除', true))) {
      if (typeof acqDrawOwed !== 'undefined' && acqDrawOwed) {
        acqDrawOwed = false;
        setTimeout(loadAcquisitions, 0);
      }
      return;
    }
  }
  const holder = button.closest('[data-acq-menu-body]') || button;
  acqMenu.busy.set(id, label);
  acqMenu.error.delete(id);
  acqMenuFill(key);
  acqSay('');
  let done = false;
  try {
    const response = await parityFetch(menu.path, parityJson({ key, token }), holder);
    if (!response.ok) throw await failure(response, "不能那样做。稍后再试一次。");
    done = true;
    acqMenu.open.delete(id);
    acqMenu.people.delete(key);
  } catch (error) {
    // The menu still lists the person, so the refusal says whom nothing is left for.
    const said = failureWords(error, "不能那样做。稍后再试一次。");
    acqMenu.error.set(id, said === menu.none ? `对于 ${acqFor(label)}，Soulcold 已没有剩余 ${kind}。` : said);
  } finally {
    acqMenu.busy.delete(id);
  }
  const reading = done && Object.keys(ACQ_MENUS).some(other => acqMenu.open.has(acqMenuId(other, key)))
    ? acqMenuLoad(key, holder)
    : null;
  if (done) acqSay(`${menu.done} ${acqName(row) || "下载"} 为 ${acqFor(label)}。`);
  await loadAcquisitions();
  if (done) document.getElementById('acq-said')?.scrollIntoView({ block: 'nearest' });
  await reading;
}

// Honest confirmation words for cancelling an in-progress row: names household/multi-listener
// impact, held copies that will be deleted, and preserves songs already in the library for albums.
function acqCancelWords(row) {
  const r = row || {};
  const name = acqName(r) || "这个下载";
  const isAlbum = r.kind === 'album' || r.heldTracks != null;
  const held = Number(r.heldTracks) || 0;
  const askers = Array.isArray(r.requestedBy) ? r.requestedBy.filter(Boolean) : [];
  const hasOthers = askers.some(who => !acqIsViewer(who));
  const scope = askers.length > 1 || (hasOthers && r.removable)
    ? "对于所有提出问题的人"
    : hasOthers && askers.length === 1
      ? ` 对于 ${askers[0]}`
      : r.removable
        ? "对于所有提出问题的人"
        : '';
  const lead = `Soulcold 停止下载 ${name}${scope} 并将其从“正在进行”中删除。`;
  if (r.keepAnyway || held > 0) {
    return `${lead} 任何尚未保留的等待副本都将被删除；库中已有的歌曲将保留。`;
  }
  if (isAlbum) {
    return `${lead} 歌曲已在库中保留。`;
  }
  return lead;
}

function acqLiveCancelButton(key, fallback) {
  return document.querySelector?.(`#acq-list [data-acq-cancel="${CSS.escape(key)}"]`) || fallback;
}

// Cancels a stuck or in-progress download row directly from its In progress card.
async function acqCancel(button) {
  const key = button.dataset.acqCancel;
  if (!key || acqCancelling.has(key)) return;
  const row = acqRows.get(key) || {};
  const name = acqName(row) || "这个下载";
  const body = acqCancelWords(row);
  const confirmed = typeof askDialog === 'function'
    ? await askDialog({ title: "停止此下载吗？", message: body, confirm: "停止下载", cancel: "继续前进", danger: true })
    : await askConfirm("停止此下载吗？", body, "停止下载", true);
  if (!confirmed) {
    if (button.isConnected === false) {
      document.querySelector?.(`#acq-list [data-focus-id="cancel:${CSS.escape(key)}"]`)?.focus?.();
    }
    if (typeof acqDrawOwed !== 'undefined' && acqDrawOwed) {
      acqDrawOwed = false;
      setTimeout(loadAcquisitions, 0);
    }
    return;
  }
  acqCancelling.add(key);
  const liveBtn = acqLiveCancelButton(key, button);
  liveBtn.setAttribute?.('aria-disabled', 'true');
  liveBtn.setAttribute?.('aria-busy', 'true');
  liveBtn.classList?.add('is-busy');
  liveBtn.innerHTML = `${icon('i-circle-notch')}<span>取消…</span>`;
  acqSay('');
  // Pass a scratch holder so browseAuthenticate never overwrites the Cancel button's own markup.
  const authHolder = document.createElement?.('div') || { textContent: '' };
  let done = false;
  let errorWords = '';
  try {
    const response = await parityFetch('/api/admin/acquisitions/cancel', parityJson({ key }), authHolder);
    if (!response.ok) {
      const authNote = response.status === 401 && authHolder.textContent ? authHolder.textContent.trim() : '';
      if (authNote) errorWords = authNote;
      else throw await failure(response, "无法取消此下载。稍后再试一次。");
    } else {
      done = true;
      for (const kind of Object.keys(ACQ_MENUS)) acqMenu.open.delete(acqMenuId(kind, key));
      acqMenu.people.delete(key);
      if (typeof dlog !== 'undefined' && dlog) {
        dlog.open?.delete(key);
        dlog.cache?.delete(key);
      }
    }
  } catch (error) {
    errorWords = failureWords(error, "无法取消此下载。稍后再试一次。");
  } finally {
    acqCancelling.delete(key);
    if (!done) {
      const resetBtn = acqLiveCancelButton(key, liveBtn);
      resetBtn.setAttribute?.('aria-disabled', 'false');
      resetBtn.setAttribute?.('aria-busy', 'false');
      resetBtn.classList?.remove?.('is-busy');
      const label = row.removable ? "取消下载" : '取消';
      resetBtn.innerHTML = `${icon('i-x-circle')}<span>${label}</span>`;
    }
  }
  if (done) acqSay(`已取消${name}。`, 'ok');
  else if (errorWords) acqSay(errorWords, 'error');
  await loadAcquisitions();
  if (done) {
    const active = document.activeElement;
    const listEl = document.getElementById('acq-list');
    const inListOrLost = !active || active === document.body || active === document.documentElement || (listEl?.contains?.(active) ?? false);
    if (inListOrLost) {
      const nextBtn = document.querySelector?.('#acq-list .acq-actions button');
      if (nextBtn) {
        nextBtn.focus?.();
      } else {
        const saidEl = document.getElementById('acq-said');
        if (saidEl) {
          saidEl.setAttribute?.('tabindex', '-1');
          saidEl.focus?.();
        } else {
          document.getElementById('fetched-refresh')?.focus?.();
        }
      }
    }
  }
  if (done || errorWords) document.getElementById('acq-said')?.scrollIntoView({ block: 'nearest' });
}

document.getElementById('acq-list')?.addEventListener('toggle', event => {
  if (event.target.matches?.('details.acq-menu')) acqMenuToggled(event.target);
}, true);
document.getElementById('acq-list')?.addEventListener('click', event => {
  const cancelBtn = event.target.closest?.('[data-acq-cancel]');
  if (cancelBtn && cancelBtn.getAttribute?.('aria-disabled') !== 'true') { acqCancel(cancelBtn); return; }
  const button = event.target.closest?.('[data-acq-act]');
  if (button && !button.disabled) acqMenuAct(button);
});

// Fetched songs: the log folds under the row, read when it is first opened.
function fetchedLog(d) {
  const cacheKey = `${d.key || ''}|${d.downloadedAt || ''}`;
  const open = dlog.open.has(cacheKey);
  return `<details class="dl-tagging dl-log" data-dlog-key="${escapeHtml(d.key || '')}" data-dlog-at="${escapeHtml(d.downloadedAt || '')}"${open ? ' open' : ''}>
 <summary>下载日志${d.hasLog ? '' : d.key ? '' : " （未保留）"}</summary>
<div data-dlog-holder="${escapeHtml(cacheKey)}">${open ? dlogBody(dlog.cache.get(cacheKey)) : ''}</div>
</details>`;
}
function fetchedFindButton(d) {
  const title = d.title || '';
  // An entry written before keys were kept is found by its name instead.
  const data = d.key
    ? `data-find-id="${escapeHtml(d.key)}"`
    : `data-find-q="${escapeHtml([d.artist, title].filter(Boolean).join(' '))}"`;
  return `<button type="button" class="btn btn-ghost btn-icon btn-sm dl-find" ${data} data-find-title="${escapeHtml(title)}" data-find-artist="${escapeHtml(d.artist || '')}" data-find-cover="${escapeHtml(d.cover || '')}" aria-label="查找歌曲 ${escapeHtml(title)}" title="查找歌曲">${icon('i-magnifying-glass')}</button>`;
}
function fetchedLogToggle(event) {
  const details = event.target;
  if (!details.matches?.('details.dl-log')) return;
  const key = details.dataset.dlogKey;
  const cacheKey = `${key}|${details.dataset.dlogAt}`;
  if (!details.open) { dlog.open.delete(cacheKey); return; }
  dlog.open.add(cacheKey);
  const holder = details.querySelector('[data-dlog-holder]');
  const cached = dlog.cache.get(cacheKey);
  holder.innerHTML = dlogBody(cached);
  if (!cached || cached.error || cached.kept === 'live') dlogLoad(cacheKey, key, details.dataset.dlogAt, holder);
}
document.getElementById('fetched-list')?.addEventListener('toggle', fetchedLogToggle, true);

// ── Find songs ─────────────────────────────────────────────────────────────
// The apps' Find songs: a song's search run again on the admin's own download sources, every
// copy listed with its details and Octo's verdict, and the one picked fetched through the same
// checks as any download. A library song's pick replaces its file through Better quality, so it
// asks first. Started from the search box, or from a row anywhere a song is listed.
const finder = { search: null, look: null, hint: {}, timer: null, shown: 40, token: 0, status: {} };
const FIND_PAGE = 40;
const findEl = id => document.getElementById(id);
const findCover = (song, hint) => hint?.cover || (song?.coverArt ? `/api/admin/find/cover?id=${encodeURIComponent(song.coverArt)}` : '');
const findArt = (src, cls = 'dl-art') => src
  ? `<img class="${cls}" src="${escapeHtml(src)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'${cls} dl-art-ph'}))">`
  : `<div class="${cls} dl-art-ph"></div>`;

function lossyFindButton(row) {
  if (!row?.id) return '';
  return ` <button type="button" class="btn btn-ghost btn-sm lossy-find" data-find-id="${esc(row.id)}" data-find-title="${esc(row.title || '')}" data-find-artist="${esc(row.artist || '')}">${icon('i-magnifying-glass')}<span>查找歌曲</span></button>`;
}

// Anywhere a row offers Find songs, it lands here.
document.addEventListener('click', event => {
  const button = event.target.closest('[data-find-id], [data-find-q]');
  if (!button) return;
  event.preventDefault();
  const hint = { title: button.dataset.findTitle || '', artist: button.dataset.findArtist || '', cover: button.dataset.findCover || '' };
  if (button.dataset.findId) findSongs(button.dataset.findId, hint);
  else findSearch(button.dataset.findQ, true);
});

function findShowSection() {
  if (!document.querySelector('section[data-pane="fetched"].active')) openTab('fetched');
  findEl('find-section')?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

// The search box: songs in the library (the lyrics page's search) and songs outside it (Octo's own search).
async function findSearch(query, reveal = false) {
  const q = String(query || '').trim();
  const box = findEl('find-q');
  if (box && box.value !== q) box.value = q;
  if (reveal) findShowSection();
  const holder = findEl('find-results');
  if (!holder) return;
  if (!q) { holder.hidden = true; holder.innerHTML = ''; return; }
  holder.hidden = false;
  holder.innerHTML = stateBlock('loading', "搜索你的曲库及其他地方...");
  const token = ++finder.token;
  const words = "无法搜索你的下载源。请稍后再试。";
  const [library, outside] = await Promise.all([
    parityFetch(`/api/admin/lyrics/songs?q=${encodeURIComponent(q)}`, {}, holder)
      .then(async r => {
        if (!r.ok) throw await failure(r, words);
        return { songs: (await r.json()).songs || [] };
      })
      .catch(error => ({ error: failureWords(error, words) })),
    parityFetch(`/api/admin/find/outside?q=${encodeURIComponent(q)}`, {}, holder)
      .then(async r => {
        if (!r.ok) throw await failure(r, words);
        return r.json();
      })
      .catch(error => ({ error: failureWords(error, words) })),
  ]);
  if (token !== finder.token) return;
  const row = (song, cover, where) => {
    const outside = where !== "在你的曲库里";
    const hint = `data-find-title="${escapeHtml(song.title || '')}" data-find-artist="${escapeHtml(song.artist || '')}" data-find-cover="${escapeHtml(outside ? (cover || '') : '')}"`;
    // A song found online plays from a YouTube video, so it can be given another one.
    const versions = outside
      ? `<button type="button" class="btn btn-ghost btn-sm" data-versions-id="${escapeHtml(song.id)}" ${hint}>${icon('i-stack')}<span>${VERSION_WORDS.menuRow}</span></button>`
      : '';
    return `<div class="dl-item find-hit">
${findArt(cover)}
<div class="dl-main">
<div class="dl-title">${escapeHtml(song.title || '?')}</div>
 <div class="dl-by">${[song.artist, song.album].filter(Boolean).map(escapeHtml).join(' <span class="dl-dash">·</span> ')}</div>
<div class="dl-sub">${escapeHtml([where, parityLength(song.duration)].filter(Boolean).join(' · '))}</div>
</div>
 <div class="dl-side find-hit-actions">
<button type="button" class="btn btn-ghost btn-sm" data-find-id="${escapeHtml(song.id)}" ${hint}>${icon('i-magnifying-glass')}<span>查找副本</span></button>
${versions}
 </div>
</div>`;
  };
  const group = (title, body) => `<div class="find-group"><h4 class="find-group-title">${escapeHtml(title)}</h4>${body}</div>`;
  const libraryBody = library.error ? stateBlock('error', library.error)
    : library.songs.length ? library.songs.map(song => row(song, `/api/admin/find/cover?id=${encodeURIComponent(song.id)}`, "在你的曲库里")).join('')
      : stateBlock('empty', "你的曲库中没有匹配的歌曲。");
  const outsideBody = outside.error ? stateBlock('error', outside.error)
    : (outside.songs || []).length ? outside.songs.map(song => row(song, song.coverUrl, "不在你的曲库里")).join('')
        : stateBlock('empty', "你的曲库之外没有任何东西可以匹配。");
  holder.innerHTML = group("在你的曲库里", libraryBody) + group("不在你的曲库里", outsideBody);
}
findEl('find-form')?.addEventListener('submit', event => {
  event.preventDefault();
  findSearch(findEl('find-q').value);
});

// A look: start it, then follow it until every source has answered.
async function findSongs(id, hint = {}) {
  const look = findEl('find-look');
  if (!look) return;
  // One song at a time below the search: a look closes Choose the version.
  closeVersions();
  clearTimeout(finder.timer);
  const token = ++finder.token;
  finder.look = null;
  finder.status = {};
  finder.hint = hint;
  finder.shown = FIND_PAGE;
  look.hidden = false;
  look.innerHTML = findTargetHead({ title: hint.title, artist: hint.artist }, hint) + stateBlock('loading', "开始搜索...");
  findShowSection();
  try {
    const response = await parityFetch('/api/admin/find', parityJson({ id }), look);
    if (!response.ok) throw await failure(response, "无法找到这首歌的副本。稍后再试一次。");
    if (token !== finder.token) return;
    finder.look = await response.json();
    renderFindLook();
    findFollow(token);
  } catch (error) {
    if (token !== finder.token) return;
    look.innerHTML = findTargetHead({ title: hint.title, artist: hint.artist }, hint) + stateBlock('error', failureWords(error, "无法找到这首歌的副本。稍后再试一次。"));
  }
}

function findFollow(token) {
  clearTimeout(finder.timer);
  if (finder.look?.state !== 'searching') return;
  finder.timer = setTimeout(async () => {
    if (token !== finder.token) return;
    try {
      const response = await parityFetch(`/api/admin/find/${encodeURIComponent(finder.look.id)}`);
      if (!response.ok) throw await failure(response, "Soulcold 丢失了此搜索。再搜索一下。");
      const body = await response.json();
      if (token !== finder.token) return;
      finder.look = body;
      renderFindLook();
    } catch (error) {
      if (token !== finder.token) return;
      finder.look = { ...finder.look, state: 'failed', error: failureWords(error, "Soulcold 丢失了此搜索。再搜索一下。") };
      renderFindLook();
      return;
    }
    findFollow(token);
  }, 1500);
}

function findTargetHead(song, hint) {
  const owned = song.libraryId
    ? `在你的库中为 ${[song.quality || (song.format || '').toUpperCase(), fmtSize(song.size)].filter(Boolean).join(', ')}`
    : song.title ? "尚未在你的曲库中" : '';
  return `<div class="find-target">
${findArt(findCover(song, hint))}
<div class="dl-main">
<div class="find-target-title">${escapeHtml(song.title || hint.title || "寻找歌曲...")}</div>
 <div class="dl-by">${[song.artist || hint.artist, song.album].filter(Boolean).map(escapeHtml).join(' <span class="dl-dash">·</span> ')}${parityLength(song.duration) ? ` <span class="dl-dash">·</span> ${parityLength(song.duration)}` : ''}</div>
${owned ? `<div class="dl-sub">${escapeHtml(owned)}</div>` : ''}
</div>
 <button type="button" class="btn btn-ghost btn-icon" id="find-close" aria-label="关闭此搜索" title="关闭">${icon('i-x')}</button>
</div>`;
}

const FIND_SOURCE_WORDS = { searching: '搜索中', done: '完成', failed: '失败', off: '关闭' };
const FIND_SOURCE_TONE = { searching: 'state', done: 'good', failed: 'failed', off: 'mp3' };

function findCopyRow(c, song, cover, searching) {
  const lossless = parityLossless(c.format);
  const quality = c.bitDepth && c.sampleRate
    ? `${c.bitDepth} 位 ${(c.sampleRate / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} kHz`
    : c.bitRate ? `${c.bitRate} kbps` : '';
  const facts = [quality, fmtSize(c.size), parityLength(c.length),
    typeof c.queueLength === 'number' ? (c.queueLength > 0 ? `${c.queueLength} 在他们的队列中` : "没有队列") : '',
    c.freeSlot === true ? "空闲槽位" : c.freeSlot === false ? "没有空闲插槽" : '',
    typeof c.speed === 'number' && c.speed > 0 ? `${fmtSize(c.speed)}/s` : ''].filter(Boolean);
  const title = c.title || parityFileName(c.file) || song.title;
  const ranked = typeof c.rank === 'number';
  const why = ranked
    ? `<div class="find-why good">${escapeHtml(c.rank === 1 ? "Soulcold的首选" : `Soulcold的选择${c.rank}`)}${c.note ? ` <span class="find-why-more">${escapeHtml(c.note)}</span>` : ''}</div>`
    : c.note ? `<div class="find-why">${escapeHtml(c.note)}</div>` : '';
  const format = (c.format || '').replace(/^\./, '').toUpperCase() || '?';
  return `<div class="dl-item find-copy${ranked && c.rank === 1 ? ' best' : ''}">
${findArt(cover)}
<div class="dl-main">
<div class="dl-title">${escapeHtml(title)}</div>
 <div class="dl-by">${[c.album || song.album, c.source, c.peer].filter(Boolean).map(escapeHtml).join(' <span class="dl-dash">·</span> ')}</div>
${c.file ? `<div class="dl-path" title="${escapeHtml(c.file)}"><bdi>${escapeHtml(c.file)}</bdi></div>` : ''}
${why}
</div>
 <div class="dl-side">
<div class="dl-tags"><span class="dl-badge ${lossless ? 'flac' : 'mp3'}">${escapeHtml(format)}</span>${c.vsYoursText ? `<span class="dl-badge state find-vs" aria-label="${escapeHtml(`质量${c.vsYoursText}`)}">${escapeHtml(c.vsYoursText)}</span>` : ''}</div>
${facts.length ? `<div class="dl-sub">${escapeHtml(facts.join(' · '))}</div>` : ''}
 <button type="button" class="btn btn-sm ${ranked && c.rank === 1 ? 'btn-primary' : 'btn-ghost'}" data-find-pick="${escapeHtml(c.id)}"
        ${searching ? 'disabled title="搜索结束后选择一份副本"' : ''}>获取此副本</button>
${findStatusHtml(c.id)}
</div>
</div>`;
}

// What happened to a copy picked to replace the library's, kept across redraws of the list:
// replacing (with the download's step), replaced (with Undo), or why it did not go in.
function findStatusHtml(copyId) {
  const status = finder.status?.[copyId];
  if (!status) return '';
  const glyph = { ok: 'i-check-circle-fill', error: 'i-x-circle-fill', info: 'i-info-fill', busy: 'i-circle-notch' }[status.kind] ?? 'i-info-fill';
  const undo = status.undo ? ` <button type="button" class="btn btn-ghost btn-sm" data-find-undo="${escapeHtml(status.undo)}">${icon('i-arrow-counter-clockwise')}<span>撤消</span></button>` : '';
  return `<div class="inline-note ${status.kind} find-status" role="status" data-find-status="${escapeHtml(copyId)}">${icon(glyph)}<span>${escapeHtml(status.text)}</span>${undo}</div>`;
}

function setFindStatus(copyId, status) {
  finder.status = finder.status || {};
  if (status) finder.status[copyId] = status; else delete finder.status[copyId];
  const old = document.querySelector(`[data-find-status="${CSS.escape(copyId)}"]`);
  const html = findStatusHtml(copyId);
  if (old) { old.outerHTML = html; return; }
  const pick = document.querySelector(`[data-find-pick="${CSS.escape(copyId)}"]`);
  if (pick && html) pick.insertAdjacentHTML('afterend', html);
}

// Follows a library replacement on the upgrade queue until it ends, on the copy's own row.
function followReplacement(copyId, libraryId, plain) {
  const step = async () => {
    if (!finder.look || finder.look.song?.libraryId !== libraryId) return;
    let job = null;
    try {
      const response = await lossyFetch('/api/admin/upgrades');
      if (response.ok) job = ((await response.json()).jobs || []).find(j => j.id === libraryId) || null;
    } catch { /* tried again below */ }
    const state = job?.state || 'queued';
    if (['queued', 'waiting', 'working'].includes(state)) {
      const pct = typeof job?.progress === 'number' ? ` ${Math.round(job.progress * 100)}%` : '';
      const how = state === 'waiting' ? "等待Soulseek" : job?.note || (state === 'queued' ? "等待轮到" : "得到它");
      setFindStatus(copyId, { kind: 'busy', text: `正在替换...${pct}${how.replace(/\.$/, '')}。` });
      setTimeout(step, 2000);
      return;
    }
    if (state === 'upgraded') {
      setFindStatus(copyId, { kind: 'ok', text: `替换为 ${plain ? "朴素的歌" : "你选择的副本"}。将撑条放回最近移除的位置。`, undo: libraryId });
      loadAcquisitions();
      return;
    }
    setFindStatus(copyId, { kind: 'error', text: `${job?.detail || "你选择的副本并未取代你的副本。你的副本已保留。"} 详细信息在下载中。` });
  };
  step();
}

function renderFindLook() {
  const look = findEl('find-look');
  const found = finder.look;
  if (!look || !found) return;
  const song = found.song || {};
  const cover = findCover(song, finder.hint);
  const searching = found.state === 'searching';
  const sources = (found.source || []).map(source => `<div class="find-source">
      <strong>${escapeHtml(source.name)}</strong>
      <span class="dl-badge ${FIND_SOURCE_TONE[source.state] || 'state'}">${escapeHtml(FIND_SOURCE_WORDS[source.state] || source.state)}</span>
      ${source.text ? `<span class="find-source-text">${escapeHtml(source.text)}</span>` : ''}
      ${(source.query || []).length ? `<span class="find-source-text">询问：${escapeHtml(source.query.join(', '))}</span>` : ''}
    </div>`).join('');
  const copies = found.candidate || [];
  const shown = copies.slice(0, finder.shown);
  const list = copies.length
    ? `<div class="find-copies">${shown.map(c => findCopyRow(c, song, cover, searching)).join('')}</div>
${copies.length > shown.length ? `<button type="button" class="btn btn-ghost" id="find-more">显示${Math.min(FIND_PAGE, copies.length - shown.length)}更多${copies.length - shown.length}</button>` : ''}`
    : searching ? stateBlock('loading', "询问每一位同行。这最多需要一分钟。") : stateBlock('empty', "没有找到副本。");
  const failed = found.state === 'failed' && found.error ? `<div class="notice notice-warn">${escapeHtml(found.error)}</div>` : '';
  const replaces = song.libraryId && copies.length
    ? `<p class="set-info-d">你选择的副本将通过更好的质量替换你库中的副本。不比你的更好的会先提出要求，而你的会一直保留，直到新的通过每项检查。</p>` : '';
  const take = song.libraryId && song.take ? `<div class="notice find-take" role="note">${escapeHtml(song.take)}</div>` : '';
  look.innerHTML = `${findTargetHead(song, finder.hint)}
<div class="find-sources">${sources}</div>
${failed}${take}${replaces}${list}`;
}

findEl('find-look')?.addEventListener('click', async event => {
  if (event.target.closest('#find-close')) {
    clearTimeout(finder.timer);
    finder.token++;
    finder.look = null;
    findEl('find-look').hidden = true;
    findEl('find-look').innerHTML = '';
    return;
  }
  if (event.target.closest('#find-more')) { finder.shown += FIND_PAGE; renderFindLook(); return; }
  const undo = event.target.closest('[data-find-undo]');
  if (undo) {
    const copyId = undo.closest('[data-find-status]')?.dataset.findStatus;
    undo.disabled = true;
    try {
      const response = await parityFetch('/api/admin/trash/restore', parityJson({ id: undo.dataset.findUndo }), findEl('find-look'));
      if (!response.ok) throw await failure(response, "无法把它放回去。稍后再试一次。");
      const body = await response.json().catch(() => ({}));
      setFindStatus(copyId, { kind: body.state === 'applied' ? 'ok' : 'info', text: body.detail || "放回去。" });
    } catch (error) {
      setFindStatus(copyId, { kind: 'error', text: failureWords(error, "无法把它放回去。稍后再试一次。") });
    }
    return;
  }
  const pick = event.target.closest('[data-find-pick]');
  if (!pick || !finder.look) return;
  const found = finder.look;
  const song = found.song || {};
  const copyId = pick.dataset.findPick;
  const copy = (found.candidate || []).find(c => c.id === copyId);
  pick.disabled = true;
  try {
    const send = async anyway => {
      const response = await parityFetch(`/api/admin/find/${encodeURIComponent(found.id)}/pick`, parityJson({ copy: copyId, anyway }), findEl('find-look'));
      if (!response.ok) throw await failure(response, "无法获取此副本。稍后再试一次。");
      return response.json();
    };
    // A library song is asked about first: nothing is fetched until the person says yes, and
    // they are asked once, the way the answer calls for.
    let outcome = await send(false);
    let plain = false;
    if (outcome.state === 'ready') {
      const what = [copy?.quality || (copy?.format || '').toUpperCase(), copy?.peer ? `来自 ${copy.peer}` : copy?.source].filter(Boolean).join(' ');
      const yours = song.quality || (song.format || '').toUpperCase() || "你的副本";
      if (!(await askConfirm(`替换你的 ${song.title} 副本？`,
        `Soulcold 获取 ${what || "这个副本"} 并在通过每项检查后将其替换为 ${yours}。在此之前，你的副本将在垃圾箱中等待。`,
        "更换它"))) return;
      outcome = await send(true);
    } else if (outcome.state === 'confirm') {
      const side = (label, facts) => `${label}: ${[facts?.quality, parityLength(facts?.length), facts?.take].filter(Boolean).join(', ')}`;
      const compare = outcome.compare
        ? `${side('Yours', outcome.compare.yours)}\n${side("这个副本", outcome.compare.copy)}\n\n` : '';
      plain = outcome.compare?.copy?.take === 'the plain song';
      const replace = await askDialog({ title: "替换你的副本？", message: `${song.title}\n\n${compare}${outcome.detail}`, confirm: "无论如何都要更换", cancel: "保留我的" });
      if (!replace) { setFindStatus(copyId, { kind: 'info', text: "保留了你的。什么也没取出来。" }); return; }
      outcome = await send(true);
    }
    const queued = outcome.state === 'queued';
    if (song.libraryId && queued) {
      setFindStatus(copyId, { kind: 'busy', text: 'Replacing...' });
      followReplacement(copyId, song.libraryId, plain);
    } else {
      note(pick, outcome.detail, queued ? 'ok' : 'info');
    }
    if (queued) loadAcquisitions();
  } catch (error) {
    note(pick, failureWords(error, "无法获取此副本。稍后再试一次。"), 'error');
  } finally {
    pick.disabled = false;
  }
});

// ── Try another version ──────────────────────────────────────────────────────
// The apps' Try another version, for a song found online: the YouTube videos the server offers,
// the one playing marked, a pick that plays for everyone from each play's next start, and the
// way back to Octo's pick. The words and the rules are the apps' own (StreamVersionWords and
// StreamVersionsSheetState there), so the dashboard says and does what the phones do.
// tests/song_versions.test.mjs runs this part outside the page.
const VERSION_WORDS = {
  menuRow: "尝试另一个版本",
  title: "选择版本",
  done: '完成',
  playingNow: "正在播放",
  otherVersions: "其他版本",
  yourPick: "你的选择",
  pickedBySomeone: "由该服务器上的某人挑选",
  pickFromBefore: "之前的精选",
  octosPick: "Soulcold的选择",
  nextStart: "从你下一次开始播放",
  kindRelease: "官方音频",
  kindMusicVideo: "音乐录影带",
  kindVideo: 'Video',
  looking: "正在看YouTube",
  couldNotReach: "刚才无法到达YouTube。",
  serverUnreachable: "刚才无法访问你的服务器。",
  tryAgain: "再试一次",
  nothing: "没有找到其他版本。",
  missedYouTubeMusic: "YouTube Music 这次无法回答，所以这个列表可能很短。",
  missedYouTube: "YouTube 这次无法回答，所以这个列表可能很短。",
  checking: 'Checking',
  playsFromDownload: "该服务器将其播放的每首歌曲添加到库中，因此无法在此处选择歌曲的版本。",
  playsFromFile: "这首歌曲从你的曲库中的文件中播放，因此无法在此处选择其版本。",
  busy: "这首歌正在添加到你的曲库中。完成后你可以选择其版本。",
  note: "你选择的版本可供该服务器上的每个设备上的每个人播放。",
  goBack: "返回Soulcold的选择",
  pickUnreachable: "无法到达你的服务器。再试一次。",
};
// The video a pick names to go back to Octo's own pick.
const VERSION_AUTO = 'auto';
const VERSIONS_CLOSED = { kind: 'closed' };

const versionPickedBy = name => `由 ${name} 选择`;
// The panel's muted second line: the song and its artist.
const versionSongLine = (title, artist) => (String(artist ?? '').trim() ? `${title} 由 ${artist}` : title);
const versionLength = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
const versionKind = kind => ({ release: VERSION_WORDS.kindRelease, musicVideo: VERSION_WORDS.kindMusicVideo, video: VERSION_WORDS.kindVideo }[kind] ?? null);

// A row's line under its title: channel, length and kind, each only when known.
function versionRowDetail(channel, seconds, kind) {
  return [
    String(channel ?? '').trim() || null,
    typeof seconds === 'number' && seconds >= 0 ? versionLength(seconds) : null,
    versionKind(kind),
  ].filter(Boolean).join(' · ');
}

// Who picked the video playing, and, when the signed-in admin last heard another, that this one
// plays from their next start.
function versionPlayingNote(playing, heardVideoId) {
  const by = String(playing.pickedBy ?? '').trim();
  const who = playing.picked === 'person'
    ? (playing.mine ? VERSION_WORDS.yourPick : by ? versionPickedBy(by) : VERSION_WORDS.pickedBySomeone)
    : playing.picked === 'earlier' ? VERSION_WORDS.pickFromBefore : VERSION_WORDS.octosPick;
  return heardVideoId != null && heardVideoId !== playing.videoId ? `${who} · ${VERSION_WORDS.nextStart}` : who;
}

// The line above the list when it holds no choices or may be short; null when the list is whole.
function versionNotice(answer) {
  const missed = answer.missed || [];
  if (answer.playsFrom === 'download') return VERSION_WORDS.playsFromDownload;
  if (answer.playsFrom === 'file') return VERSION_WORDS.playsFromFile;
  if (answer.busy) return VERSION_WORDS.busy;
  if (missed.includes('youtubeMusic')) return VERSION_WORDS.missedYouTubeMusic;
  if (missed.includes('youtube')) return VERSION_WORDS.missedYouTube;
  return null;
}

// What a shown answer offers: picks while the song streams and no download of the admin's runs,
// the video playing while it streams, and the way back while a person's pick (or one from
// before) stands.
const versionPicksOpen = state => state.answer.playsFrom === 'stream' && !state.answer.busy;
const versionPlaying = state => (state.answer.playsFrom === 'stream' ? state.answer.playing || null : null);
const versionRows = state => (versionPicksOpen(state) ? state.answer.version || [] : []);
const versionCanUndo = state => state.answer.playsFrom === 'stream'
  && (state.answer.playing?.picked === 'person' || state.answer.playing?.picked === 'earlier');

// A listing that found no video at all because neither source answered could not reach YouTube.
function versionsListed(song, answer) {
  const missed = answer.missed || [];
  if (answer.playsFrom === 'stream' && !(answer.version || []).length
    && missed.includes('youtubeMusic') && missed.includes('youtube')) {
    return { kind: 'couldNotReach', song, server: false };
  }
  return { kind: 'shown', song, answer, checking: null, refused: null, refusal: null };
}

// The panel after `event`. An event that does not apply hands back the same state, so a refused
// pick is told from one that started. `checking` is the video a pick waits on (VERSION_AUTO while
// going back); `refused` is the one the server turned down, its words in `refusal`.
function versionsOn(state, event) {
  switch (event.type) {
    case 'open': return { kind: 'looking', song: event.song };
    case 'close': return VERSIONS_CLOSED;
    case 'listed':
      return state.kind === 'looking' && event.answer?.id === state.song.id ? versionsListed(state.song, event.answer) : state;
    case 'listFailed':
      if (state.kind !== 'looking') return state;
      return event.message == null
        ? { kind: 'couldNotReach', song: state.song, server: true }
        : { kind: 'unavailable', song: state.song, message: event.message };
    case 'retry':
      return state.kind === 'couldNotReach' ? { kind: 'looking', song: state.song } : state;
    case 'pick':
      return state.kind === 'shown' && !state.checking && versionRows(state).some(row => row.videoId === event.video)
        ? { ...state, checking: event.video, refused: null, refusal: null } : state;
    case 'undo':
      return state.kind === 'shown' && !state.checking && versionCanUndo(state)
        ? { ...state, checking: VERSION_AUTO, refused: null, refusal: null } : state;
    case 'picked':
      return state.kind === 'shown' && state.checking && event.answer?.id === state.song.id
        ? { kind: 'shown', song: state.song, answer: event.answer, checking: null, refused: null, refusal: null } : state;
    case 'pickFailed':
      return state.kind === 'shown' && state.checking
        ? { ...state, checking: null, refused: state.checking, refusal: event.message } : state;
    default: return state;
  }
}

// The panel as drawn from its state: its line (looking, could not reach, the server's words, or
// the notice above the list), the video playing and who picked it, the others or the line saying
// there are none, the row being checked and the one refused, and whether the footer and the way
// back show.
function versionsView(state) {
  switch (state.kind) {
    case 'looking': return { line: VERSION_WORDS.looking, busy: true, versions: [] };
    case 'couldNotReach':
      return { line: state.server ? VERSION_WORDS.serverUnreachable : VERSION_WORDS.couldNotReach, error: true, retry: true, versions: [] };
    case 'unavailable': return { line: state.message, error: true, versions: [] };
    case 'shown': {
      const playing = versionPlaying(state);
      const open = versionPicksOpen(state);
      return {
        line: versionNotice(state.answer),
        listed: open,
        playing,
        playingNote: playing ? versionPlayingNote(playing, state.answer.heardVideoId ?? null) : null,
        versions: versionRows(state),
        empty: open && !(state.answer.version || []).length ? VERSION_WORDS.nothing : null,
        checking: state.checking,
        refused: state.refused,
        refusal: state.refusal,
        undo: versionCanUndo(state),
        footer: state.answer.playsFrom === 'stream',
      };
    }
    default: return { versions: [] };
  }
}

// A line in place of rows: a spinner while it waits, else a mark (an error's in the error words).
function versionLineHtml(text, { busy = false, error = false } = {}) {
  const glyph = busy ? icon('i-circle-notch', 'ver-spin') : icon(error ? 'i-warning-circle' : 'i-info');
  return `<div class="ver-line${error ? ' error' : ''}" role="${error ? 'alert' : 'status'}">${glyph}<span>${esc(text)}</span></div>`;
}

// The panel: the title with the song and Done; the version playing (accent fill and a check,
// never a button) and the others, each a button; the footer's note and, while a person's pick
// stands, the way back to Octo's pick. A row waiting on another pick is dimmed and does nothing.
function versionsHtml(state) {
  if (state.kind === 'closed') return '';
  const view = versionsView(state);
  const song = state.song;
  const waiting = view.checking != null;
  const head = `<div class="ver-head">
${findArt(song.cover)}
<div class="dl-main">
<div class="ver-title-row">
 <h4 class="ver-title" id="ver-title">${esc(VERSION_WORDS.title)}</h4>
<button type="button" class="btn btn-ghost btn-sm ver-done" id="ver-done" data-ver-focus="done">${esc(VERSION_WORDS.done)}</button>
</div>
 <div class="ver-song">${esc(versionSongLine(song.title || '', song.artist || ''))}</div>
</div>
</div>`;
  const parts = [];
  if (view.playing) {
    const p = view.playing;
    const detail = versionRowDetail(p.channel, p.duration, p.kind);
    parts.push(`<div class="ver-group">
<h5 class="ver-section">${esc(VERSION_WORDS.playingNow)}</h5>
<div class="ver-list"><div class="ver-row ver-playing" aria-current="true">
<span class="ver-main">
 <span class="ver-row-title">${esc(p.title || p.videoId)}</span>
${detail ? `<span class="ver-row-detail">${esc(detail)}</span>` : ''}
<span class="ver-row-note">${esc(view.playingNote || '')}</span>
 </span>
<span class="ver-mark" aria-hidden="true">${icon('i-check')}</span>
</div></div>
</div>`);
  }
  if (!view.listed && view.line) parts.push(versionLineHtml(view.line, view));
  if (view.retry) parts.push(`<div class="ver-retry"><button type="button" class="btn btn-sm" id="ver-retry" data-ver-focus="retry">${icon('i-arrow-clockwise')}<span>${esc(VERSION_WORDS.tryAgain)}</span></button></div>`);
  if (view.listed) {
    const rows = view.versions.map(row => {
      const checking = view.checking === row.videoId;
      const detail = checking ? VERSION_WORDS.checking : versionRowDetail(row.channel, row.duration, row.kind);
      const refusal = view.refused === row.videoId && view.refusal
        ? `<div class="ver-refusal" role="alert">${icon('i-warning-circle')}<span>${esc(view.refusal)}</span></div>` : '';
      return `<button type="button" class="ver-row ver-pick${checking ? ' checking' : ''}${waiting && !checking ? ' waiting' : ''}"
          data-ver-pick="${esc(row.videoId)}" data-ver-focus="pick:${esc(row.videoId)}"${waiting ? ' aria-disabled="true"' : ''}${checking ? ' aria-busy="true"' : ''}>
          <span class="ver-main">
            <span class="ver-row-title">${esc(row.title || row.videoId)}</span>
            ${detail ? `<span class="ver-row-detail">${esc(detail)}</span>` : ''}
          </span>
          <span class="ver-mark" aria-hidden="true">${checking ? icon('i-circle-notch', 'ver-spin') : ''}</span>
        </button>${refusal}`;
    }).join('');
    parts.push(`<div class="ver-group">
        <h5 class="ver-section">${esc(VERSION_WORDS.otherVersions)}</h5>
        ${view.line ? versionLineHtml(view.line) : ''}
        ${view.empty ? versionLineHtml(view.empty) : ''}
        ${rows ? `<div class="ver-list">${rows}</div>` : ''}
      </div>`);
  }
  let foot = '';
  if (view.footer) {
    const undoing = view.checking === VERSION_AUTO;
    const undo = view.undo
      ? `<button type="button" class="btn btn-sm ver-undo" id="ver-undo" data-ver-focus="undo"${waiting ? ' aria-disabled="true"' : ''}${undoing ? ' aria-busy="true"' : ''}>${undoing ? icon('i-circle-notch', 'ver-spin') : icon('i-arrow-counter-clockwise')}<span>${esc(VERSION_WORDS.goBack)}</span></button>` : '';
    const refusal = view.refused === VERSION_AUTO && view.refusal
      ? `<div class="ver-refusal" role="alert">${icon('i-warning-circle')}<span>${esc(view.refusal)}</span></div>` : '';
    foot = `<div class="ver-foot"><p class="ver-note">${esc(VERSION_WORDS.note)}</p>${undo}${refusal}</div>`;
  }
  return `${head}<div class="ver-body">${parts.join('')}</div>${foot}`;
}

// Choose the version on the page: one panel under the search, for one song at a time.
const versions = { state: VERSIONS_CLOSED, token: 0 };

// Draws the panel, keeping the keyboard on the control it was on, or on Done when that control
// went (a picked row moves up to Playing now).
function renderVersions() {
  const holder = findEl('find-versions');
  if (!holder) return;
  const focused = holder.contains(document.activeElement) ? document.activeElement.closest('[data-ver-focus]')?.dataset.verFocus : null;
  holder.hidden = versions.state.kind === 'closed';
  holder.innerHTML = versionsHtml(versions.state);
  if (focused) {
    const again = [...holder.querySelectorAll('[data-ver-focus]')].find(el => el.dataset.verFocus === focused);
    (again || findEl('ver-done'))?.focus({ preventScroll: true });
  }
}

// Takes `event`; false when it does not apply, so nothing is sent for it.
function setVersions(event) {
  const next = versionsOn(versions.state, event);
  if (next === versions.state) return false;
  versions.state = next;
  renderVersions();
  return true;
}

function closeVersions() {
  versions.token++;
  setVersions({ type: 'close' });
}

// The server's words for a refusal, null when there are none (it could not be reached).
async function versionRefusal(response) {
  const body = await response.json().catch(() => null);
  return serverWords(body ?? {}, null);
}

async function openVersions(id, hint = {}) {
  // One song at a time below the search: Choose the version closes a look.
  clearTimeout(finder.timer);
  finder.token++;
  finder.look = null;
  const look = findEl('find-look');
  if (look) { look.hidden = true; look.innerHTML = ''; }
  versions.token++;
  setVersions({ type: 'open', song: { id: String(id).trim(), title: hint.title || '', artist: hint.artist || '', cover: hint.cover || '' } });
  const holder = findEl('find-versions');
  holder?.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  findEl('ver-done')?.focus({ preventScroll: true });
  await listVersions();
}

async function listVersions() {
  const token = versions.token;
  const id = versions.state.song?.id;
  if (!id) return;
  let event;
  try {
    const response = await parityFetch(`/api/admin/versions?id=${encodeURIComponent(id)}`, {}, findEl('find-versions'));
    event = response.ok ? { type: 'listed', answer: await response.json() } : { type: 'listFailed', message: await versionRefusal(response) };
  } catch {
    event = { type: 'listFailed', message: null };
  }
  if (token === versions.token) setVersions(event);
}

// A pick (`video`) or the way back (null), sent once the panel takes it.
async function chooseVersion(video) {
  if (!setVersions(video == null ? { type: 'undo' } : { type: 'pick', video })) return;
  const token = versions.token;
  const id = versions.state.song.id;
  let event;
  try {
    const response = await parityFetch('/api/admin/versions', parityJson({ id, video: video ?? VERSION_AUTO }), findEl('find-versions'));
    event = response.ok
      ? { type: 'picked', answer: await response.json() }
      : { type: 'pickFailed', message: (await versionRefusal(response)) || VERSION_WORDS.pickUnreachable };
  } catch {
    event = { type: 'pickFailed', message: VERSION_WORDS.pickUnreachable };
  }
  if (token === versions.token) setVersions(event);
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-versions-id]');
  if (!button) return;
  event.preventDefault();
  openVersions(button.dataset.versionsId, { title: button.dataset.findTitle, artist: button.dataset.findArtist, cover: button.dataset.findCover });
});

findEl('find-versions')?.addEventListener('click', event => {
  if (event.target.closest('#ver-done')) { closeVersions(); return; }
  if (event.target.closest('#ver-retry')) { if (setVersions({ type: 'retry' })) listVersions(); return; }
  if (event.target.closest('#ver-undo')) { chooseVersion(null); return; }
  const pick = event.target.closest('[data-ver-pick]');
  if (pick) chooseVersion(pick.dataset.verPick);
});

// ── Recently removed ─────────────────────────────────────────────────────────
// Put back on Library health: the songs still in the server's trash, who or which fix removed
// each and when, how long the sweep keeps it, and the lyrics that went with it. Read whenever
// Library health opens and when a fix ends, with no sign-in box unless a person asks.
const TRASH_DAY = 24 * 3600 * 1000;
function trashLeft(goneAt) {
  if (!goneAt) return { text: "保留直至清空垃圾箱", tone: 'mp3' };
  const days = Math.ceil((Date.parse(goneAt) - Date.now()) / TRASH_DAY);
  if (days <= 1) return { text: "一天内永久删除", tone: 'warn' };
  return { text: `还剩 ${days} 天`, tone: days <= 3 ? 'warn' : 'state' };
}

async function loadTrash({ ask = true } = {}) {
  if (typeof manageHidden === 'function' && manageHidden('trash')) return;
  const list = findEl('trash-list');
  const summary = findEl('trash-summary');
  if (!list) return;
  list.innerHTML = stateBlock('loading', "阅读垃圾...");
  try {
    const response = await parityFetch('/api/admin/trash', {}, list, { ask });
    if (response.status === 401 && !ask) {
      summary.innerHTML = "需要你的 Navidrome 管理员登录。 <button type=\"button\" class=\"link-button\" data-trash-signin>登录</button>";
      list.innerHTML = '';
      return;
    }
    if (!response.ok) throw await failure(response, "Soulcold 无法读取垃圾箱。尝试刷新。");
    const body = await response.json();
    const songs = body.songs || [];
    const keep = body.keepDays > 0 ? `删除歌曲后，扫描会删除歌曲 ${body.keepDays} ${body.keepDays === 1 ? 'day' : 'days'}。` : "垃圾箱中没有任何内容被删除。";
    summary.innerHTML = `${songs.length} ${songs.length === 1 ? 'song' : 'songs'} 在垃圾桶中。 ${escapeHtml(keep)} <a class="link-button" href="#libraryactions/history">更改多长时间</a>`;
    const foot = findEl('health-foot-keep');
    if (foot && typeof body.keepDays === 'number') {
      foot.textContent = body.keepDays > 0
        ? `修复了将 ${body.keepDays} ${body.keepDays === 1 ? 'day' : 'days'} 的文件移至 Soulcold 垃圾箱的问题。`
        : "修复了将文件移至 Soulcold 垃圾箱的问题。";
    }
    if (!songs.length) { list.innerHTML = stateBlock('empty', "最近没有删除任何内容。"); return; }
    list.innerHTML = songs.map(song => {
      const left = trashLeft(song.goneAt);
      const sidecars = (song.sidecars || []).length ? `与 ${song.sidecars.join(', ')}` : '';
      const replaced = song.kind === 'replaced';
      const sub = [`${replaced ? 'Replaced' : 'Removed'} ${relTime(song.removedAt)} 由 ${song.removedBy || 'someone'}`, sidecars].filter(Boolean).join(' · ');
      const both = replaced ? `<div class="dl-sub">以前是${escapeHtml(song.was || "旧副本")}，现在是${escapeHtml(song.now || "新副本")}。把它们放回去交换。</div>` : '';
      return `<div class="dl-item trash-item">
<div class="acq-art">${icon('i-trash')}</div>
<div class="dl-main">
 <div class="dl-title">${escapeHtml(song.title || '?')}</div>
<div class="dl-by">${[song.artist, song.album].filter(Boolean).map(escapeHtml).join(' <span class="dl-dash">·</span> ')}</div>
 <div class="dl-sub">${escapeHtml(sub)}</div>
${both}${song.blocksDownloads ? "<div class=\"dl-sub\">已从磁盘中删除，因此喜欢不会再次下载它。</div>" : ''}
</div>
 <div class="dl-side">
<div class="dl-tags"><span class="dl-badge ${left.tone}">${escapeHtml(left.text)}</span></div>
<div class="trash-actions">
 ${song.blocksDownloads ? `<button type="button" class="btn btn-ghost btn-sm" data-trash-allow="${escapeHtml(song.key || '')}">允许再次下载</button>` : ''}
<button type="button" class="btn btn-primary btn-sm" data-trash-restore="${escapeHtml(song.id)}">${icon('i-arrow-counter-clockwise')}<span>放回去</span></button>
</div>
 </div>
</div>`;
    }).join('');
  } catch (error) {
    summary.textContent = "需要你的 Navidrome 管理员登录。";
    list.innerHTML = stateBlock('error', failureWords(error, "Soulcold 无法读取垃圾箱。尝试刷新。"));
  }
}

findEl('trash-refresh')?.addEventListener('click', () => loadTrash());
findEl('trash-summary')?.addEventListener('click', event => {
  if (event.target.closest('[data-trash-signin]')) loadTrash();
});
findEl('trash-list')?.addEventListener('click', async event => {
  const restore = event.target.closest('[data-trash-restore]');
  const allow = event.target.closest('[data-trash-allow]');
  const button = restore || allow;
  if (!button) return;
  button.disabled = true;
  try {
    const response = restore
      ? await parityFetch('/api/admin/trash/restore', parityJson({ id: restore.dataset.trashRestore }), findEl('trash-list'))
      : await parityFetch('/api/admin/library-actions/allow-download', parityJson({ key: allow.dataset.trashAllow }), findEl('trash-list'));
    if (!response.ok) throw await failure(response, restore ? "Soulcold 无法放回这首歌。再试一次。" : "Soulcold 无法允许此下载。再试一次。");
    const body = await response.json().catch(() => ({}));
    const done = restore ? body.state === 'applied' : true;
    if (!done) { note(button, serverWords({ error: body.detail }, "Soulcold 无法放回这首歌。再试一次。"), 'error'); button.disabled = false; return; }
    const words = restore ? body.detail || "已放回。" : "可以再次下载。";
    toast(restore ? `${words} Navidrome 在下次扫描后显示它。` : words);
    await loadTrash();
  } catch (error) {
    const words = failureWords(error, restore ? "Soulcold 无法放回这首歌。再试一次。" : "Soulcold 无法允许此下载。再试一次。");
    if (words) note(button, words, 'error');
    button.disabled = false;
  }
});
// Read each time Library health opens, without touching the shared tab switcher, and with no
// sign-in box: a missing sign-in shows as a line with a Sign in button instead.
(() => {
  const pane = document.querySelector('section[data-pane="health"]');
  if (!pane) return;
  let wasActive = pane.classList.contains('active');
  new MutationObserver(() => {
    const active = pane.classList.contains('active');
    if (active && !wasActive) loadTrash({ ask: false });
    wasActive = active;
  }).observe(pane, { attributes: true, attributeFilter: ['class'] });
  if (wasActive) ready.then(() => loadTrash({ ask: false }));
})();

// ────────────────────────────────────────────────────────────────
// Charts card: Popular right now's switch is a plain setting; the chart country and the other
// lists come from /api/admin/charts (Apple Music's countries and the country's genres), so they
// are drawn here. Every word from Apple (a genre's or a list's name, an error) goes on the page
// as text, never as HTML.
let chartsInfo = null;

async function loadCharts() {
  const details = document.querySelectorAll('#charts-section .charts-detail');
  let r;
  try {
    r = await api('/api/admin/charts', { cache: 'no-store' });
  } catch {
    return;
  }
  // A server without charts (the C# build) keeps only the switch.
  if (!r.ok) {
    details.forEach(el => { el.hidden = true; });
    return;
  }
  chartsInfo = await r.json();
  details.forEach(el => { el.hidden = false; });
  renderChartCountry();
  renderChartChoices(currentSettings?.GeneratedPlaylists?.Charts ?? '');
  renderChartStatus();
  const form = document.querySelector('form[data-section="generated-playlists-charts"]');
  if (form) markClean(form);
  loadChartPeople();
}

function regionName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(String(code).toUpperCase()) || code;
  } catch {
    return code;
  }
}

function renderChartCountry() {
  const select = document.getElementById('f-chart-country');
  if (!select || !chartsInfo) return;
  const detected = chartsInfo.country?.detected;
  const options = [['auto', detected ? `自动（${regionName(detected)}）` : 'Automatic']]
    .concat((chartsInfo.countries || [])
      .map(code => [code, regionName(code)])
      .sort((a, b) => a[1].localeCompare(b[1])));
  select.replaceChildren(...options.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  const saved = String(currentSettings?.GeneratedPlaylists?.ChartCountry || 'auto').toLowerCase();
  select.value = options.some(([value]) => value === saved) ? saved : 'auto';
}

function renderChartChoices(saved) {
  const box = document.getElementById('charts-choices');
  const input = document.getElementById('f-charts');
  if (!box || !input || !chartsInfo) return;
  const on = String(saved ?? input.value ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean);
  input.value = on.join(',');
  box.replaceChildren(...(chartsInfo.choices || []).map(choice => {
    const label = document.createElement('label');
    label.className = 'chart-choice';
    const tick = document.createElement('input');
    tick.type = 'checkbox';
    tick.value = choice.id;
    tick.checked = on.includes(String(choice.id));
    label.append(tick, document.createTextNode(choice.name));
    return label;
  }));
}

document.getElementById('charts-choices')?.addEventListener('change', event => {
  if (!event.target.matches('input[type="checkbox"]')) return;
  const input = document.getElementById('f-charts');
  const checked = Array.from(document.querySelectorAll('#charts-choices input[type="checkbox"]'))
    .filter(box => box.checked)
    .map(box => box.value);
  // Keep the saved order for lists still on, then the newly checked ones in page order.
  const before = input.value.split(',').map(id => id.trim()).filter(Boolean);
  const order = before.filter(id => checked.includes(id)).concat(checked.filter(id => !before.includes(id)));
  input.value = order.join(',');
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

function renderChartStatus() {
  const box = document.getElementById('charts-status');
  if (!box || !chartsInfo) return;
  const sourceWords = { apple: "Apple Music", deezer: "Deezer（服务器所在国家/地区）", lastfm: 'Last.fm' };
  const lines = (chartsInfo.lists || []).map(list => {
    const line = document.createElement('div');
    if (list.inCountry === false) {
      line.textContent = `${list.name}：不在该国家/地区的排行榜中`;
    } else if (list.error && !list.songs) {
      line.textContent = `${list.name}: ${list.error}`;
    } else if (list.source) {
      const when = list.fetchedUtc ? ` ${relativeTime(list.fetchedUtc)}` : '';
      line.textContent = `${list.name}：${list.songs}来自${sourceWords[list.source] || list.source}、${when}的歌曲`;
    } else {
      line.textContent = `${list.name}：尚未获取`;
    }
    return line;
  });
  const chosen = (chartsInfo.listenerCountries || []).map(code => regionName(code));
  if (chosen.length) {
    const line = document.createElement('div');
    line.textContent = `另请阅读人们选择的 ${chosen.join(', ')}。`;
    lines.push(line);
  }
  const note = document.createElement('div');
  note.className = 'chart-status-note';
  note.textContent = "阅读 Apple Music 的公共网页。";
  box.replaceChildren(...lines, note);
}

// Each person's charts: their own chart country and up to three pinned countries, from
// /api/admin/charts/listeners. Saved on every change with their own PUT, outside the settings
// form, one run per person.
let chartPeople = null;
let chartPeopleUser = null;

// What a run compares for one person: their country and pinned countries.
function chartPersonState(country, pinned) {
  return JSON.stringify({ country, pinned });
}

async function loadChartPeople() {
  const row = document.getElementById('charts-people');
  if (!row) return;
  let r;
  try {
    r = await api('/api/admin/charts/listeners', { cache: 'no-store' });
  } catch {
    row.hidden = true;
    return;
  }
  if (!r.ok) {
    row.hidden = true;
    return;
  }
  const body = await r.json();
  // The person on screen draws from the answer to their own save, not from this older read.
  if (chartPeopleUser && inlineBusy(`chart:${chartPeopleUser}`)) return;
  chartPeople = body;
  row.hidden = false;
  renderChartPeople();
}

// Options for a country select: `first` leads, then Apple Music's countries by name. A saved
// country Apple no longer has stays listed, marked, so it can be seen and changed.
function fillChartCountries(select, first, saved, missing) {
  const codes = (chartsInfo?.countries || [])
    .map(code => [code, regionName(code)])
    .sort((a, b) => a[1].localeCompare(b[1]));
  const options = [first].concat(codes);
  if (saved && !options.some(([value]) => value === saved)) {
    options.push([saved, `${regionName(saved)}（不在 Apple Music 上）`]);
  } else if (saved && missing.includes(saved)) {
    const at = options.findIndex(([value]) => value === saved);
    options[at] = [saved, `${regionName(saved)}（不在 Apple Music 上）`];
  }
  select.replaceChildren(...options.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = saved || first[0];
}

function renderChartPeople(force = false) {
  // A row being saved shows what was chosen until its run ends; the person picker forces a draw.
  if (!force && chartPeopleUser && inlineBusy(`chart:${chartPeopleUser}`)) return;
  const people = chartPeople?.people || [];
  const person = document.getElementById('charts-person');
  const country = document.getElementById('charts-person-country');
  const pinsBox = document.querySelector('#charts-people .charts-pins');
  const pins = Array.from(document.querySelectorAll('#charts-people .charts-pin'));
  const empty = document.getElementById('charts-people-note');
  const labels = document.querySelectorAll('#charts-people .charts-people-label');
  if (!person || !country || !pinsBox || !empty) return;
  if (!people.length) {
    [person, country, pinsBox, ...labels].forEach(el => { el.hidden = true; });
    chartPeopleNote("一旦有人播放过某些东西，人们就会出现在这里。", 'info');
    return;
  }
  [country, pinsBox, ...labels].forEach(el => { el.hidden = false; });
  if (!people.some(p => p.user === chartPeopleUser)) chartPeopleUser = people[0].user;
  person.replaceChildren(...people.map(p => {
    const option = document.createElement('option');
    option.value = p.user;
    option.textContent = p.user;
    return option;
  }));
  person.value = chartPeopleUser;
  person.hidden = people.length < 2;
  document.getElementById('charts-person-label').hidden = person.hidden;
  const mine = people.find(p => p.user === chartPeopleUser);
  const missing = mine.notOnAppleMusic || [];
  const used = chartsInfo?.country?.used;
  const server = used ? `与服务器相同 (${regionName(used)})` : "与服务器相同";
  fillChartCountries(country, ['auto', server], mine.country === 'auto' ? '' : mine.country, missing);
  pins.forEach((select, i) => fillChartCountries(select, ['', 'None'], mine.pinned?.[i] || '', missing));
}

function saveChartPeople() {
  const user = chartPeopleUser;
  if (!user) return Promise.resolve();
  const country = document.getElementById('charts-person-country')?.value || 'auto';
  const pinned = Array.from(document.querySelectorAll('#charts-people .charts-pin'))
    .map(select => select.value)
    .filter(Boolean);
  const mine = () => (chartPeople?.people || []).find(p => p.user.toLowerCase() === user.toLowerCase());
  return saveInline(`chart:${user}`, {
    was: chartPersonState(mine()?.country || 'auto', mine()?.pinned || []),
    want: chartPersonState(country, pinned),
    save: async sent => {
      const wanted = JSON.parse(sent);
      // The row as the last answer left it, so a second save builds on the first.
      const r = await api('/api/admin/charts/listeners', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user, country: wanted.country, pinned: wanted.pinned, revision: mine()?.revision || 0 }),
      });
      if (r.status === 409) {
        // A refusal for a row that changed elsewhere carries the latest rows.
        const latest = await r.clone().json().catch(() => null);
        if (latest?.people) chartPeople = latest;
        throw await failure(r, "刚才在别处改了；显示最新的。");
      }
      if (!r.ok) throw await failure(r, "没有保存。稍后再试一次。");
      chartPeople = await r.json();
    },
    restore: () => { if (chartPeopleUser === user) renderChartPeople(); },
    row: document.getElementById('charts-people'),
    after: () => {
      refreshChartCountries();
      if (chartPeopleUser === user) renderChartPeople();
    },
  });
}

// What a save did, on the row's own line, which keeps its height whether it says something or
// not. Good news fades after a while, as `note` does; a problem stays.
let chartPeopleNoteTimer = 0;
function chartPeopleNote(message, kind = 'ok') {
  const holder = document.getElementById('charts-people-note');
  if (!holder) return;
  clearTimeout(chartPeopleNoteTimer);
  const glyph = { ok: 'i-check-circle-fill', error: 'i-x-circle-fill', info: 'i-info-fill' }[kind] ?? 'i-info-fill';
  holder.className = `charts-people-note inline-note ${kind}`;
  holder.innerHTML = `${icon(glyph)}<span>${esc(message)}</span>`;
  if (kind === 'error' && srAlert) {
    srAlert.textContent = '';
    setTimeout(() => { srAlert.textContent = message; }, 50);
  }
  if (kind === 'ok') chartPeopleNoteTimer = setTimeout(() => { holder.replaceChildren(); }, 8000);
}

// The countries people chose, read again after a save so the status line under the card is
// current, without drawing the rest of the card again.
async function refreshChartCountries() {
  try {
    const r = await api('/api/admin/charts', { cache: 'no-store' });
    if (!r.ok || !chartsInfo) return;
    chartsInfo.listenerCountries = (await r.json()).listenerCountries || [];
    renderChartStatus();
  } catch {
    // The status line stays as it was until the card loads again.
  }
}

document.getElementById('charts-person')?.addEventListener('change', event => {
  chartPeopleUser = event.currentTarget.value;
  renderChartPeople(true);
});
document.getElementById('charts-person-country')?.addEventListener('change', saveChartPeople);
document.querySelectorAll('#charts-people .charts-pin').forEach(select => {
  select.addEventListener('change', saveChartPeople);
});

function relativeTime(iso) {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 90) return "刚才";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} 分钟前`;
  return `${Math.round(minutes / 60)} 小时前`;
}

// Segmented controls: buttons built from a hidden <select> they proxy to,
// so the load/save logic keeps reading the select's name + value.
// ────────────────────────────────────────────────────────────────
function buildSegments() {
  document.querySelectorAll('.seg[data-seg-for]').forEach(seg => {
    if (seg.dataset.built) return;
    const sel = document.getElementById(seg.dataset.segFor);
    if (!sel) return;
    seg.setAttribute('role', 'group');
    const title = seg.closest('.set-row')?.querySelector('.set-info-t');
    if (title?.id) seg.setAttribute('aria-labelledby', title.id);
    else if (sel.getAttribute('aria-label')) seg.setAttribute('aria-label', sel.getAttribute('aria-label'));
    Array.from(sel.options).forEach(opt => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = opt.textContent;
      b.dataset.value = opt.value;
      b.addEventListener('click', () => {
        sel.value = opt.value;
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        syncSegment(seg, true);
      });
      seg.appendChild(b);
    });
    seg.dataset.built = '1';
    // The highlight is placed in pixels, so it is placed again whenever the control's size
    // changes: the web font arriving, or the page holding it being opened.
    if ('ResizeObserver' in window) new ResizeObserver(() => syncSegment(seg, false)).observe(seg);
  });
}
function syncSegment(seg, animate) {
  const sel = document.getElementById(seg.dataset.segFor);
  if (!sel) return;
  const thumb = seg.querySelector('.seg-thumb');
  let active = null;
  seg.querySelectorAll('button').forEach(b => {
    const on = b.dataset.value === sel.value;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
    if (on) active = b;
  });
  if (active && thumb && active.offsetWidth) {
    if (!animate) thumb.style.transition = 'none';
    thumb.style.left = active.offsetLeft + 'px';
    thumb.style.top = active.offsetTop + 'px';
    thumb.style.width = active.offsetWidth + 'px';
    thumb.style.height = active.offsetHeight + 'px';
    thumb.style.opacity = '1';
    if (!animate) requestAnimationFrame(() => { thumb.style.transition = ''; });
  }
}
function syncSegments(animate) {
  document.querySelectorAll('.seg[data-seg-for]').forEach(s => syncSegment(s, animate));
}
decoratePageHeaders();
buildHints();
labelSettingControls();
buildSegments();
window.addEventListener('resize', () => syncSegments(false));
// A font can change the buttons' widths without changing the control's own width.
document.fonts?.ready.then(() => syncSegments(false));

// ────────────────────────────────────────────────────────────────
// "Point your apps at Octo" address + copy
// ────────────────────────────────────────────────────────────────
// The local address is derived, because that one genuinely moves: a DHCP lease
// changes it and nobody memorises a container IP. The remote address is not
// derived, because it cannot be. Octo does see the public hostname on relayed
// Subsonic calls, but only /admin would display it and a sane proxy setup keeps
// /admin off the public internet, so the value never reaches the page that wants
// it. Detecting it would also be answering a question nobody has: whoever set up
// the proxy picked that hostname and has already typed it into a client. So it is
// stored, not discovered, and the row stays hidden until they store it.
function normalizeAddress(raw) {
  const v = (raw || '').trim().replace(/\/+$/, '');
  if (!v) return '';
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

// Browsers give the clipboard API only to https pages and localhost, and a home server is opened
// at http://192.168.x.x, so the copy falls back to a hidden field and the browser's own copy.
async function copyText(text) {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* try the field next */ }
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  Object.assign(field.style, { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', opacity: '0' });
  const before = document.activeElement;
  document.body.appendChild(field);
  let ok = false;
  try {
    field.focus();
    field.select();
    field.setSelectionRange(0, text.length);
    ok = document.execCommand('copy') === true;
  } catch { ok = false; }
  field.remove();
  if (before && typeof before.focus === 'function') before.focus();
  return ok;
}

function bindCopy(buttonId, getAddress) {
  document.getElementById(buttonId)?.addEventListener('click', async () => {
    const addr = getAddress();
    if (!addr) return;
    const label = document.getElementById(buttonId)?.querySelector('span');
    const copied = await copyText(addr);
    if (!copied) {
      const shown = document.getElementById(buttonId)?.closest('.callout-address, .app-signin')?.querySelector('code');
      if (shown && window.getSelection) {
        const range = document.createRange();
        range.selectNodeContents(shown);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    if (label) {
      label.textContent = copied ? 'Copied' : "按 Ctrl+C";
      setTimeout(() => { label.textContent = '复制'; }, copied ? 1600 : 3200);
    }
  });
}

const ADDRESS_FINDING = "寻找地址...";

// Where music apps reach Octo on this network, from the status read's appAddress and from how
// this page was opened. Returns { url, sentence, hint, port }; exactly one of url and sentence is
// set. The first row that fits wins: not read yet; opened on this machine (any install); no
// appAddress or one port; a port the server guessed; opened through another port than the admin
// page's own; opened on the admin port. The host is location.hostname as the browser gives it.
function appAddress() {
  const info = lastStatus?.appAddress;
  const pagePort = location.port || '5274';
  const says = port => `使用此服务器的网络地址和端口 ${port}。`;
  if (!lastStatus) return { url: null, sentence: ADDRESS_FINDING, hint: null, port: null };
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(location.hostname);
  if (loopback) {
    const port = info?.split ? info.appPort : pagePort;
    return { url: null, sentence: says(port), hint: null, port };
  }
  if (!info?.split) return { url: location.origin, sentence: null, hint: null, port: pagePort };
  if (info.appPortGuessed) {
    const hint = info.publicUrl
      ? "这是 Soulcold 监听的端口。如果 Docker 将其映射到不同的端口，请使用该端口。"
      : "这是 Soulcold 监听的端口。如果 Docker 将其映射到其他端口，请使用该端口，或在音乐服务器上设置外部地址。";
    return { url: null, sentence: says(info.appPort), hint, port: info.appPort };
  }
  const openedOn = Number(location.port || (location.protocol === 'https:' ? 443 : 80));
  if (openedOn !== info.adminPort) return { url: null, sentence: says(info.appPort), hint: null, port: info.appPort };
  return { url: `${location.protocol}//${location.hostname}:${info.appPort}`, sentence: null, hint: null, port: info.appPort };
}

// Where Lidarr's Webhook connection posts. Lidarr usually runs beside Octo, so the address on
// this network is the one to paste; the outside address is never used here.
function lidarrWebhookAddress() {
  const where = appAddress();
  if (where.url) return `${where.url}/api/lidarr/webhook`;
  if (where.port === null) return ADDRESS_FINDING;
  return `使用此服务器的网络地址和端口 ${where.port}，后跟 /api/lidarr/webhook。`;
}

// The outside address as saved: from the status read when it carries appAddress, else from the
// settings (an older server).
function publicAddressValue() {
  return lastStatus?.appAddress ? lastStatus.appAddress.publicUrl : currentSettings?.Server?.PublicUrl;
}

function renderOctoAddresses() {
  const where = appAddress();
  const code = document.getElementById('octo-address');
  const words = document.getElementById('octo-address-words');
  const copy = document.getElementById('copy-octo-address');
  const hint = document.getElementById('octo-address-hint');
  if (code) { code.textContent = where.url || ''; code.hidden = !where.url; }
  if (words) { words.textContent = where.sentence || ''; words.hidden = !!where.url; }
  if (copy) copy.hidden = !where.url;
  if (hint) { hint.textContent = where.hint || ''; hint.hidden = !where.hint; }
  const signinCode = document.getElementById('apps-signin-address');
  const signinWords = document.getElementById('apps-signin-words');
  const signinCopy = document.getElementById('copy-apps-signin-address');
  if (signinCode) { signinCode.textContent = where.url || ''; signinCode.hidden = !where.url; }
  if (signinWords) { signinWords.textContent = where.sentence || ''; signinWords.hidden = !!where.url; }
  if (signinCopy) signinCopy.hidden = !where.url;
  const webhook = document.getElementById('lidarr-webhook-address');
  if (webhook) webhook.textContent = lidarrWebhookAddress();
  const webhookCopy = document.getElementById('copy-lidarr-webhook-address');
  if (webhookCopy) webhookCopy.hidden = !where.url;

  // Away from home: the outside address with Copy, or "Not set." and the way to set one.
  const row = document.getElementById('octo-public-address-row');
  const publicCode = document.getElementById('octo-public-address');
  if (!row || !publicCode) return;
  const publicAddr = normalizeAddress(publicAddressValue());
  row.hidden = !lastStatus && !currentSettings;
  publicCode.textContent = publicAddr;
  publicCode.hidden = !publicAddr;
  const publicCopy = document.getElementById('copy-octo-public-address');
  if (publicCopy) publicCopy.hidden = !publicAddr;
  const notSet = document.getElementById('octo-public-address-words');
  if (notSet) notSet.hidden = !!publicAddr;
  const setLink = document.getElementById('octo-public-address-set');
  if (setLink) setLink.hidden = !!publicAddr;
}

function mountApps() {
  if (!window.OctoApps) return;
  document.getElementById('apps-tiles')?.replaceChildren(window.OctoApps.tiles(document));
  document.getElementById('apps-list')?.replaceChildren(window.OctoApps.list(document));
}

mountApps();
bindCopy('copy-octo-address', () => appAddress().url);
bindCopy('copy-apps-signin-address', () => appAddress().url);
bindCopy('copy-lidarr-webhook-address', () => (appAddress().url ? lidarrWebhookAddress() : null));
bindCopy('copy-octo-public-address', () => normalizeAddress(publicAddressValue()) || null);
renderOctoAddresses();

// ────────────────────────────────────────────────────────────────
// Page headers, the folded sidebar, and hints
// ────────────────────────────────────────────────────────────────
// Each page's header carries the icon its sidebar entry has, so the two are always the same
// picture. Copied from the sidebar rather than written twice.
function decoratePageHeaders() {
  navItems.forEach(item => {
    const header = document.querySelector(`section[data-pane="${item.dataset.tab}"] .page-header`);
    const glyph = item.querySelector("svg.icon, img.icon");
    if (!header || !glyph || header.querySelector('.page-icon')) return;
    const tile = document.createElement('span');
    tile.className = 'page-icon';
    tile.setAttribute('aria-hidden', 'true');
    tile.appendChild(glyph.cloneNode(true));
    header.prepend(tile);
    // A folded sidebar shows icons only, so each keeps its name as a tooltip.
    const label = item.querySelector('span:not(.sidebar-nav-badge):not(.nav-flag):not(.sidebar-nav-icon)')?.textContent.trim();
    if (label) item.title = label;
  });

}

// A description says one thing. Anything more sits in a .set-info-more beside it, folded away
// behind a "More" link, so a page reads as a list of settings rather than a wall of text.
function buildHints() {
  let n = 0;
  document.querySelectorAll('.set-info-more').forEach(more => {
    if (more.dataset.built) return;
    more.dataset.built = '1';
    if (!more.id) more.id = `set-more-${++n}`;
    more.hidden = true;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'hint-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', more.id);
    toggle.innerHTML = `<span>更多</span>${icon('i-caret-down')}`;
    toggle.addEventListener('click', () => {
      const open = more.hidden;
      more.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.querySelector('span').textContent = open ? '更少' : '更多';
    });
    const desc = more.previousElementSibling?.classList.contains('set-info-d') ? more.previousElementSibling : null;
    if (desc) desc.append(' ', toggle);
    else more.before(toggle);
  });
}

// ────────────────────────────────────────────────────────────────
// Accessible names and restart chips
// ────────────────────────────────────────────────────────────────
// Most rows describe their control in a sibling .set-info rather than a <label>, which left
// switches and inputs with no accessible name. Wire each one to its row's own title and text,
// and mark every restart-only setting where it is edited, not only after saving it.
function labelSettingControls() {
  let n = 0;
  document.querySelectorAll('.set-row').forEach(row => {
    const title = row.querySelector(':scope > .set-info .set-info-t');
    if (!title) return;
    if (!title.id) title.id = `set-t-${++n}`;
    const desc = row.querySelector(':scope > .set-info .set-info-d');
    if (desc && !desc.id) desc.id = `set-d-${n}`;
    const more = row.querySelector(':scope > .set-info .set-info-more');
    const described = [desc?.id, more?.id].filter(Boolean).join(' ');
    row.querySelectorAll('input:not([type="hidden"]), select, textarea').forEach(ctrl => {
      if (ctrl.closest('.source-priority-row, .radio-discovery-row')) return;
      // A switch's <label> wraps only the track and thumb, so it gives no name of its own.
      const namedByLabel = Array.from(ctrl.labels || []).some(label => label.textContent.trim());
      if (namedByLabel || ctrl.hasAttribute('aria-label') || ctrl.hasAttribute('aria-labelledby')) return;
      ctrl.setAttribute('aria-labelledby', title.id);
      if (described) ctrl.setAttribute('aria-describedby', described);
    });
    if (row.querySelector('[data-restart="true"]') && !title.querySelector('.restart-badge')) {
      title.insertAdjacentHTML('beforeend',
        " <span class=\"restart-badge restart-badge-inline\" title=\"Soulcold重启后生效\">重新启动</span>");
    }
  });
}

// ────────────────────────────────────────────────────────────────
// Setup checklist (Status)
// ────────────────────────────────────────────────────────────────
// The rows come from the status read (`setup`): the server owns them, so the list can never
// disagree with the pages it links to.

// The setup rows and their sentences come from the status read in English. The dashboard is
// Chinese, so a row's title, its sentence and its button are drawn through this map; a word or
// sentence nobody mapped here stays as the server sent it.
// One checklist row: the mark, the title with its hidden state label, the words, and one button
// (Connect for the AcoustID row that asks for it, else the row's fix).
const SETUP_ZH = {
  'Music server': '音乐服务器',
  'Your music library': '你的音乐库',
  'A folder to save songs in': '保存歌曲的文件夹',
  'Somewhere to download songs from': '歌曲下载来源',
  'Song check account (AcoustID)': '歌曲校验账号（AcoustID）',
  'Radio and Last.fm': '电台与 Last.fm',
  'Notifications': '通知',
  'Open': '打开',
  'Fix': '修复',
  'Set up': '设置',
  'Turn on': '开启',
  'Setup complete. Point your music apps at the address below.': '设置完成。把你的音乐应用指向下面的地址。',
  '1 step needs attention.': '有 1 步需要注意。',
  'Checking setup…': '正在检查设置…',
  '1 step left before hearts work.': '还差 1 步，喜欢的歌曲就能下载了。',
  'Checking the folder…': '正在检查文件夹…',
  'No download source is switched on, so hearting a song downloads nothing.': '没有开启任何下载来源，给歌曲点喜欢也不会下载。',
  "Soulseek is switched on but isn't signed in to the Soulseek network, so hearts can't download from it.": 'Soulseek 已开启，但未登录 Soulseek 网络，喜欢的歌曲无法从它下载。',
  'Connected.': '已连接。',
  'Waiting for AcoustID to answer.': '正在等待 AcoustID 应答。',
  'Connecting to AcoustID was cancelled. Connect again to keep the song check on.': '连接 AcoustID 已取消。重新连接即可继续歌曲校验。',
  'The AcoustID connection ran out. Connect again to keep the song check on.': 'AcoustID 连接已过期。重新连接即可继续歌曲校验。',
  'AcoustID access was taken back. Connect again to keep the song check on.': 'AcoustID 访问权限已被收回。重新连接即可继续歌曲校验。',
  "Song checks are off, so downloads aren't checked by their sound.": '歌曲校验已关闭，下载不会按声音校验。',
  "Octo checks each download's sound on its own. Connect a free AcoustID account before January 1, 2027 to keep naming the exact recording.": 'Soulcold 单独检查每个下载的声音。在 2027 年 1 月 1 日之前连接免费的 AcoustID 账户，以保持准确的录音命名。',
  "Octo checks each download's sound on its own. Connect a free AcoustID account to name the exact recording.": 'Soulcold 单独检查每个下载的声音。连接免费的 AcoustID 账户来命名确切的录音。',
  'Your AcoustID account was connected for an older version of Octo. Connect again to keep the song check on.': '你的 AcoustID 账户是为旧版本 Soulcold 连接的。重新连接即可继续歌曲校验。',
  "AcoustID doesn't accept the user key you pasted. Fix or clear it on the Download checks page, under Paste a user key instead.": 'AcoustID 不接受你粘贴的用户密钥。请在“下载校验”页面的“改为粘贴用户密钥”里修改或清除它。',
  "AcoustID refused Octo's own key, so the song check is off. Update Octo. Until then, your own AcoustID application works: set it on the Download checks page, under Use your own AcoustID application.": 'AcoustID 拒绝了 Soulcold 自带的密钥，歌曲校验已关闭。请更新 Soulcold；在此之前可以用你自己的 AcoustID 应用：在“下载校验”页面的“使用你自己的 AcoustID 应用程序”里填写。',
  'This build of Octo has no AcoustID application key. Set your own on the Download checks page, under Use your own AcoustID application.': '这个 Soulcold 构建没有 AcoustID 应用程序密钥。请在“下载校验”页面“使用你自己的 AcoustID 应用程序”下填写自己的密钥。',
  "Octo's library database is damaged, so your apps can't reach your music. Rebuild it from Octo's own library, further down this page.": 'Soulcold 的曲库数据库已损坏，你的应用无法访问音乐。请在本页下方的“Soulcold 自己的曲库”里重建。',
  "Another Octo took over this library, so this server stopped serving it. Octo's own library, further down this page, says which one.": '另一个 Soulcold 接管了这个曲库，所以本服务器不再提供它。本页下方的“Soulcold 自己的曲库”会说明是哪一个。',
  "Another Octo is using this library, so this server waits for it to be free before serving it. Octo's own library, further down this page, says which one.": '另一个 Soulcold 正在使用这个曲库，本服务器会等它空闲后再提供。本页下方的“Soulcold 自己的曲库”会说明是哪一个。',
  "Octo is opening its library database. If this doesn't clear, Octo's own library, further down this page, says why.": 'Soulcold 正在打开曲库数据库。如果一直没有恢复，本页下方的“Soulcold 自己的曲库”会说明原因。',
  "Your music folder stopped answering, so Octo changes nothing in the library until it does. Octo's own library, further down this page, says more.": '你的音乐文件夹没有响应了，在它恢复之前 Soulcold 不会改动曲库。本页下方的“Soulcold 自己的曲库”有更多说明。',
  "Your music folder looks different from the library Octo knows, so Octo changes nothing until you choose. Octo's own library, further down this page, has the choices.": '你的音乐文件夹和 Soulcold 认识的曲库不一样，在你做出选择之前 Soulcold 不会改动。本页下方的“Soulcold 自己的曲库”里有选项。',
  "Waiting for Octo's first look at your music folder.": '正在等待 Soulcold 第一次查看你的音乐文件夹。',
  'Not set up yet. Add your Navidrome address on Music server.': '尚未设置。请在“音乐服务器”页面添加 Navidrome 地址。',
  'Navidrome answered with an error. Check the address on Music server.': 'Navidrome 返回了错误。请在“音乐服务器”页面检查地址。',
  "The Navidrome address isn't valid. Check it on Music server.": 'Navidrome 地址无效。请在“音乐服务器”页面检查。',
  'Radio is off.': '电台已关闭。',
  'A working key adds Last.fm to radio, artist mixes and search, and lets Octo scrobble. Since December 1, 2026 a key needs Last.fm Pro.': '配置密钥后，Last.fm 会用于电台、艺人混音和搜索，并让 Soulcold 记录播放。自 2026 年 12 月 1 日起，该密钥需要 Last.fm Pro。',
  'Last.fm refused this key. Since December 1, 2026 a key needs Last.fm Pro.': 'Last.fm 拒绝了这个密钥。自 2026 年 12 月 1 日起，该密钥需要 Last.fm Pro。',
  'Last.fm answers.': 'Last.fm 有响应。',
  'A message on your phone when a heart fails.': '喜欢的歌曲下载失败时，在手机上发消息。',
  'Messages are set up. Send a test from Notifications.': '消息已设置。可以在“通知”页面发送测试。',
};
const SETUP_ZH_PATTERNS = [
  [/^Octo serves your library to your apps itself, over OpenSubsonic\. Your music folder has no songs yet\.$/,
    () => 'Soulcold 直接通过 OpenSubsonic 向你的应用提供曲库。你的音乐文件夹里还没有歌曲。'],
  [/^Octo serves your 1 song to your apps itself, over OpenSubsonic\.$/,
    () => 'Soulcold 直接通过 OpenSubsonic 向你的应用提供 1 首歌曲。'],
  [/^Octo serves your ([\d,]+) songs to your apps itself, over OpenSubsonic\.$/,
    m => `Soulcold 直接通过 OpenSubsonic 向你的应用提供 ${m[1]} 首歌曲。`],
  [/^Octo is indexing your music folder for the first time: (.+)\.$/,
    m => `Soulcold 正在首次索引你的音乐文件夹：${setupProgressZh(m[1])}。`],
  [/^New songs are saved to (.+)\.$/, m => `新歌曲保存到 ${m[1]}。`],
  [/^Octo can't write to (.+)\. Check the folder's permissions, or pick another folder\.$/,
    m => `Soulcold 无法写入 ${m[1]}。请检查该文件夹的权限，或者换一个文件夹。`],
  [/^(.+?) (?:is|are) switched on but (?:isn't|aren't) answering\.$/, m => `${m[1]} 已开启，但没有响应。`],
  [/^Hearting a song in your app downloads it\. (.+?) (?:is|are) answering\.$/,
    m => `在应用里给歌曲点喜欢就会下载。${m[1]} 正在响应。`],
  [/^(\d+) steps need attention\.$/, m => `有 ${m[1]} 步需要注意。`],
  [/^(\d+) steps left before hearts work\.$/, m => `还差 ${m[1]} 步，喜欢的歌曲就能下载了。`],
  [/^Connected to (.+)\.$/, m => `已连接到 ${m[1]}。`],
  [/^Octo can't reach Navidrome at (.+)\. Check the address on Music server\.$/,
    m => `Soulcold 无法访问 ${m[1]} 上的 Navidrome。请在“音乐服务器”页面检查地址。`],
];
function setupProgressZh(text) {
  let m = text.match(/^([\d,]+) of ([\d,]+) files? read$/);
  if (m) return `已读取 ${m[1]} / ${m[2]} 个文件`;
  m = text.match(/^([\d,]+) files? found so far$/);
  if (m) return `已找到 ${m[1]} 个文件`;
  return text;
}
function setupZh(text) {
  if (typeof text !== 'string' || !text) return text;
  if (Object.prototype.hasOwnProperty.call(SETUP_ZH, text)) return SETUP_ZH[text];
  const checking = " It's checking your music folder for changes now.";
  if (text.endsWith(checking)) return `${setupZh(text.slice(0, -checking.length))}正在检查你的音乐文件夹是否有变化。`;
  const signedOut = "Soulseek is switched on but isn't signed in to the Soulseek network, so hearts can't download from it.";
  if (text.startsWith(signedOut)) {
    const rest = text.slice(signedOut.length).trim();
    const head = 'Soulseek 已开启，但未登录 Soulseek 网络，喜欢的歌曲无法从它下载。';
    return rest ? `${head}${setupZh(rest)}` : head;
  }
  for (const [pattern, to] of SETUP_ZH_PATTERNS) {
    const match = text.match(pattern);
    if (match) return to(match);
  }
  return text;
}

function setupRowMarkup(row) {
  const title = setupZh(row.title);
  const text = setupZh(row.text);
  const fix = row.fix ? { ...row.fix, label: setupZh(row.fix.label) } : row.fix;
  const button = row.action === 'acoustidConnect'
    ? "<button type=\"button\" class=\"btn btn-primary btn-sm\" data-acoustid=\"connect\">连接 AcoustID</button>"
    : fixButton(fix, title);
  return `<li class="setup-row">
      <span class="setup-state ${escapeHtml(row.state)}" aria-hidden="true"></span>
      <span class="setup-copy">
        <span class="setup-title">${escapeHtml(title)}<span class="visually-hidden">: ${stateWord(row.state, fix, false, row.required === true)}</span></span>
        <span class="setup-detail">${escapeHtml(text)}</span>
      </span>
      ${button}
    </li>`;
}

// The required rows numbered, the rest under their own heading.
function setupMarkup(rows) {
  const required = rows.filter(row => row.required);
  const others = rows.filter(row => !row.required);
  return (required.length ? `<ol class="setup-list">${required.map(setupRowMarkup).join('')}</ol>` : '')
    + (others.length ? `<h4 class="setup-group">也值得设置</h4><ul class="setup-list">${others.map(setupRowMarkup).join('')}</ul>` : '');
}

// The summary line: the server's words, and a meter of the required steps done (left out while
// any are still being checked).
function setupSummaryMarkup(summary) {
  const text = `<span class="setup-summary-text">${escapeHtml(setupZh(summary.text))}</span>`;
  if (summary.checking > 0 || !(summary.required > 0)) return text;
  return `${text}<span class="setup-meter" role="img" aria-label="${summary.done} 的 ${summary.required} 完成所需步骤"><span style="width:${Math.round(100 * summary.done / summary.required)}%"></span></span>`;
}

// The sidebar marks the page where each missing required step is fixed, so setup shows from every
// page. A page two rows point at keeps its flag while either is missing; a row whose tab does not
// resolve is skipped.
function syncSetupFlags(rows) {
  const paneOf = row => (row.fix?.tab ? resolveTab(row.fix.tab)?.pane : null);
  const flagged = new Set(rows.filter(row => row.required && (row.state === 'bad' || row.state === 'warn')).map(paneOf).filter(Boolean));
  document.querySelectorAll('.sidebar-nav-item[data-tab]').forEach(item => {
    const flag = item.querySelector('.nav-flag[data-setup]');
    const wanted = flagged.has(item.dataset.tab);
    if (wanted && !flag) {
      const made = document.createElement('span');
      made.className = 'nav-flag';
      made.dataset.setup = '1';
      made.innerHTML = "<span class=\"visually-hidden\">（需要设置）</span>";
      item.appendChild(made);
    } else if (!wanted && flag) {
      flag.remove();
    }
  });
}

function renderSetupChecklist() {
  const holder = document.getElementById('setup-checklist');
  const summary = document.getElementById('setup-summary');
  const wrap = document.getElementById('setup-checklist-wrap');
  if (!holder || !summary || !wrap) return;
  const setup = lastStatus?.setup;
  // A server older than this page sends no rows: there is nothing to show, and nothing to flag.
  if (lastStatus && !setup) {
    wrap.hidden = true;
    syncSetupFlags([]);
    return;
  }
  wrap.hidden = false;
  const rows = Array.isArray(setup?.rows) ? setup.rows : [];
  const markup = setupMarkup(rows);
  // Only when something changed, so a status refresh does not pull focus off a button, and never
  // during a press.
  if (holder.dataset.rendered !== markup && pressGuard(holder, renderSetupChecklist)) {
    holder.innerHTML = markup;
    holder.dataset.rendered = markup;
  }
  const summaryMarkup = setup?.summary ? setupSummaryMarkup(setup.summary) : "<span class=\"setup-summary-text\">正在检查设置...</span>";
  if (summary.innerHTML !== summaryMarkup) summary.innerHTML = summaryMarkup;
  syncSetupFlags(rows);
  if (!setup?.summary) return;
  const missing = setup.summary.missing > 0 || rows.some(row => row.required && row.state === 'warn');
  wrap.classList.toggle('needs-attention', missing);
  // Open while something required is missing or warns, closed once nothing is, unless the person
  // opened or closed it themselves.
  if (missing) openFoldOnce(wrap, true);
  else closeFoldOnce(wrap);
  const guideVisible = typeof window === 'undefined' ? undefined
    : window.OctoAdminQuickJump?.renderSetupGuide?.(lastStatus, currentSettings, { playerUrl: managePlayerUrl });
  if (typeof guideVisible === 'boolean') {
    wrap.hidden = guideVisible && !missing;
  }
}
// Once the user opens or closes it themselves, stop opening and closing it for them.
document.getElementById('setup-summary')?.addEventListener('click', () => {
  document.getElementById('setup-checklist-wrap').dataset.userToggled = '1';
});

// ---- Lyrics sources ------------------------------------------------------
//
// The order is the saved LYRICS_SOURCES string: the sources that are on, top first. A source
// that is off keeps its place on the page until the next load, where it goes to the bottom.
const lyricsSourceMeta = {
  song: { title: "这首歌自己的歌词", detail: "已经在它的标签或旁边的文件中。始终开启；对其进行排名以决定他们何时获胜。", fixed: true },
  kugou: { title: 'KuGou', detail: "大多数歌曲的歌词。非官方 API，可能会更改，恕不另行通知。" },
  lrclib: { title: 'LRCLIB', detail: "打开且无密钥。逐行计时，时不时逐字计时。" },
  netease: { title: 'NetEase', detail: "深入研究非西方和古老的音乐。非官方 API。" },
  lyricsovh: { title: 'lyrics.ovh', detail: "仅纯文本，最后的手段。" },
};
let lyricsSources = [];

function renderLyricsSources(saved) {
  const list = document.getElementById('lyrics-source-order');
  if (!list) return;
  if (saved !== undefined) {
    const on = String(saved ?? '').split(',').map(name => name.trim().toLowerCase()).filter(name => lyricsSourceMeta[name]);
    // The song's own lyrics are always in the order: first when an older saved order leaves them out.
    const unique = [...new Set(on.includes('song') ? on : ['song', ...on])];
    lyricsSources = [
      ...unique.map(name => ({ name, on: true })),
      ...Object.keys(lyricsSourceMeta).filter(name => !unique.includes(name)).map(name => ({ name, on: false })),
    ];
  }
  list.innerHTML = lyricsSources.map((source, index) => {
    const meta = lyricsSourceMeta[source.name];
    return `
      <div class="source-priority-row${source.on ? '' : ' is-disabled'}" data-source="${source.name}" data-index="${index}">
        <button type="button" class="source-drag" draggable="true"
                aria-label="拖动 ${esc(meta.title)} 重新排序。使用箭头键移动它。"
                title="拖动可排序；方向键也可移动">
          ${icon('i-dots-six-vertical')}
        </button>
        <span class="source-step" aria-hidden="true">${index + 1}</span>
        <span class="source-copy">
          <span class="source-title">${esc(meta.title)}</span>
          <span class="source-detail">${esc(meta.detail)}</span>
        </span>
        ${meta.fixed ? '' : `<label class="switch source-kind-switch">
          <input type="checkbox" data-lyrics-source-on aria-label="使用 ${esc(meta.title)}" ${source.on ? 'checked' : ''} />
          <span class="sw-track"></span><span class="sw-thumb"></span>
        </label>`}
      </div>`;
  }).join('');
  syncLyricsSourcesInput();
}

function syncLyricsSourcesInput() {
  const input = document.getElementById('f-lyrics-sources');
  const help = document.getElementById('lyrics-source-order-help');
  const value = lyricsSources.filter(source => source.on).map(source => source.name).join(',');
  if (input && input.value !== value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const looksUp = lyricsSources.some(source => source.on && !lyricsSourceMeta[source.name].fixed);
  if (help) {
    help.hidden = looksUp;
    help.textContent = looksUp ? '' : "所有来源均已关闭，因此只会显示已有的歌词歌曲。";
  }
}

function moveLyricsSource(from, to) {
  if (from === to || to < 0 || to >= lyricsSources.length) return;
  const [source] = lyricsSources.splice(from, 1);
  lyricsSources.splice(to, 0, source);
  renderLyricsSources();
  document.querySelector(`#lyrics-source-order .source-priority-row[data-index="${to}"] .source-drag`)?.focus();
}

const lyricsSourceList = document.getElementById('lyrics-source-order');
let draggedLyricsRow = null;
lyricsSourceList?.addEventListener('change', event => {
  if (!event.target.matches('[data-lyrics-source-on]')) return;
  const row = event.target.closest('.source-priority-row');
  lyricsSources[Number(row.dataset.index)].on = event.target.checked;
  row.classList.toggle('is-disabled', !event.target.checked);
  syncLyricsSourcesInput();
});
lyricsSourceList?.addEventListener('keydown', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const from = Number(handle.closest('.source-priority-row').dataset.index);
  moveLyricsSource(from, from + (event.key === 'ArrowUp' ? -1 : 1));
});
lyricsSourceList?.addEventListener('dragstart', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle) return;
  draggedLyricsRow = handle.closest('.source-priority-row');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', draggedLyricsRow.dataset.source);
  draggedLyricsRow.classList.add('is-dragging');
});
lyricsSourceList?.addEventListener('dragover', event => {
  const target = event.target.closest('.source-priority-row');
  if (!target || !draggedLyricsRow || target === draggedLyricsRow) return;
  event.preventDefault();
  previewLyricsRowMove(target, event.clientY);
});
lyricsSourceList?.addEventListener('drop', event => event.preventDefault());
lyricsSourceList?.addEventListener('dragend', () => finishLyricsDrag());
// Touch and pen: the same move, by pointer, since those never fire drag events.
lyricsSourceList?.addEventListener('pointerdown', event => {
  const handle = event.target.closest('.source-drag');
  if (!handle || event.pointerType === 'mouse') return;
  event.preventDefault();
  draggedLyricsRow = handle.closest('.source-priority-row');
  draggedLyricsRow.classList.add('is-dragging');
  handle.setPointerCapture(event.pointerId);
});
lyricsSourceList?.addEventListener('pointermove', event => {
  if (!draggedLyricsRow || event.pointerType === 'mouse') return;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('#lyrics-source-order .source-priority-row');
  if (target) previewLyricsRowMove(target, event.clientY);
});
lyricsSourceList?.addEventListener('pointerup', event => { if (event.pointerType !== 'mouse') finishLyricsDrag(); });
lyricsSourceList?.addEventListener('pointercancel', event => { if (event.pointerType !== 'mouse') finishLyricsDrag(); });

function previewLyricsRowMove(target, clientY) {
  if (!draggedLyricsRow || target === draggedLyricsRow) return;
  const after = clientY > target.getBoundingClientRect().top + target.offsetHeight / 2;
  lyricsSourceList.insertBefore(draggedLyricsRow, after ? target.nextSibling : target);
}

function finishLyricsDrag() {
  if (!draggedLyricsRow) return;
  draggedLyricsRow.classList.remove('is-dragging');
  draggedLyricsRow = null;
  const byName = new Map(lyricsSources.map(source => [source.name, source]));
  lyricsSources = [...lyricsSourceList.querySelectorAll('.source-priority-row')]
    .map(row => byName.get(row.dataset.source)).filter(Boolean);
  renderLyricsSources();
}

// ---- Find lyrics for the library -----------------------------------------
//
// Gated on the Navidrome admin sign-in, as the genre backfill is: it writes files and names
// them. A 401 asks for the sign-in once and tries again.

let lyricsLibraryPoll = null;

async function lyricsFetch(url, options = {}, retry = true, holderId = 'lyrics-bar') {
  const response = await api(url, options);
  if (response.status === 401 && retry) {
    const holder = document.getElementById(holderId);
    if (await browseAuthenticate(holder ?? document.createElement('div'))) return lyricsFetch(url, options, false, holderId);
  }
  return response;
}

const LYRICS_FALLBACK = "无法访问歌词来源。稍后再试一次。";
async function lyricsError(response) {
  return failureWords(await failure(response, LYRICS_FALLBACK), LYRICS_FALLBACK);
}

// ---- Better lyrics ------------------------------------------------------
//
// The soft covers wall's steps, for lyrics: Scan lists the songs with no lyrics or weaker ones and
// changes nothing, Find better lyrics looks the picked ones up and changes nothing, Save writes
// what was found, and Undo puts back everything Save wrote over.

let lyricsRun = null;
let lyricsPickedRows = new Set();
let lyricsListRunId = null;
let lyricsShowAll = false;
let lyricsControlsSet = false;
let lyricsPace = null;
const LYRICS_ROW_CAP = 400;
const lyricsEl = id => document.getElementById(id);
const lyricsHasLabel = { none: "没有歌词", plain: "不定时", line: "按线路计时", word: "逐字逐句" };
const lyricsKindLabel = { word: "逐字逐句", line: "按线路计时", plain: "不定时", instrumental: 'Instrumental' };
const lyricsSaveLabel = { beside: "每首歌旁边", inside: "每首歌里面", both: "每首歌的旁边和里面" };

function lyricsNote(message, kind = 'ok') {
  note(lyricsEl('lyrics-head')?.closest('.cover-summary'), message, kind);
}

// Set when a step was started from this page, so the page keeps watching (and says so) even
// while a status request fails, instead of going quiet.
let lyricsExpectRunning = false;
let lyricsLoadError = '';

// A scan lists every song it found wanting (the Show chip can narrow it to songs with none);
// later steps list the songs they worked on.
function lyricsRows(run) {
  let rows = run?.rows || [];
  if (run?.mode && run.mode !== 'Scan') rows = rows.filter(row => row.result !== 'weak');
  if (lyricsEl('lyrics-show')?.value === 'none') rows = rows.filter(row => row.has === 'none');
  return rows;
}

function lyricsPickable(run, row) {
  if (!run || run.status === 'Running' || run.mode === 'Undo') return false;
  if (run.mode === 'Scan') return true;
  if (run.mode === 'Preview') return row.result === 'found';
  return false;
}

function lyricsItem(run, row) {
  const pickable = lyricsPickable(run, row);
  const picked = pickable && lyricsPickedRows.has(row.id);
  const badges = [`<span class="lyrics-badge">${esc(lyricsHasLabel[row.has] || row.has)}</span>`];
  const kind = lyricsKindLabel[row.kind] || row.kind || '';
  if (row.result === 'found') {
    badges.push(row.doubt
      ? `<span class="lyrics-badge warn" title="${esc(row.doubt)}">${esc(kind)}·${esc(row.source)}·不确定</span>`
      : `<span class="lyrics-badge good">${esc(kind)}·${esc(row.source)}</span>`);
  } else if (row.result === 'saved') badges.push(`<span class="lyrics-badge done">${icon('i-check')} ${esc(kind)}·已保存</span>`);
  else if (row.result === 'none') badges.push(`<span class="lyrics-badge">${row.kind === 'instrumental' ? 'Instrumental' : "没有什么比这更好的了"}</span>`);
  else if (row.result === 'busy') badges.push("<span class=\"lyrics-badge warn\">无人应答，请重试</span>");
  else if (row.result === 'kept') badges.push("<span class=\"lyrics-badge\">已经很好了</span>");
  else if (row.result === 'blocked') badges.push("<span class=\"lyrics-badge warn\" title=\"它的歌词文件不是奥克托写的，所以奥克托不管它。\">有歌词Soulcold不会取代</span>");
  else if (row.result === 'failed') badges.push("<span class=\"lyrics-badge warn\">无法读取文件</span>");
  const preview = row.preview?.length && ['found', 'saved'].includes(row.result)
    ? `<span class="lyrics-preview">${row.preview.map(esc).join(' / ')}</span>` : '';
  return `<div class="lyrics-item" role="listitem">
<button type="button" class="lyrics-pick" data-lyrics-row="${esc(row.id)}" title="${esc(row.path)}"
        ${pickable ? `role="checkbox" aria-checked="${picked}"` : 'aria-disabled="true"'}
        aria-label="${esc(`${row.title} by ${row.artist}`)}">
<span class="lyrics-check">${icon('i-check')}</span>
<span class="lyrics-song">
 <span class="lyrics-title">${esc(row.title)}</span>
<span class="set-info-d">${esc([row.artist, row.album].filter(Boolean).join(' · '))}</span>
${preview}
 </span>
<span class="lyrics-badges">${badges.join('')}</span>
</button>
 <button type="button" class="link-btn" data-lyrics-choose="${esc(row.path)}">选择</button>
</div>`;
}

function renderLyricsBar(run) {
  const rows = lyricsRows(run);
  const running = run.status === 'Running';
  const pickableRows = rows.filter(row => lyricsPickable(run, row));
  const count = pickableRows.filter(row => lyricsPickedRows.has(row.id)).length;
  const go = lyricsEl('lyrics-go');
  const hint = lyricsEl('lyrics-hint');
  const countEl = lyricsEl('lyrics-count');

  lyricsEl('lyrics-stop').hidden = !running || run.mode === 'Undo';
  // A scan is quick to start over; lookups and saves are worth resuming.
  lyricsEl('lyrics-resume').hidden = running || !run.canResume || run.mode === 'Scan';
  lyricsEl('lyrics-undo').hidden = running || !run.canUndo;
  lyricsEl('lyrics-select').hidden = pickableRows.length === 0;
  go.hidden = true;
  countEl.textContent = '';
  hint.textContent = '';

  if (running) {
    hint.textContent = {
      Scan: "读取你的歌曲。没有任何内容被查找或更改。",
      Preview: "查找每首精选歌曲，每首歌曲几秒钟。一切还没有改变。",
      Save: "保存歌词。无论它们替换的内容都会保留，以便你可以撤消。",
      Undo: "把旧歌词放回去。",
    }[run.mode] || 'Working.';
  } else if (run.mode === 'Scan' && pickableRows.length) {
    countEl.textContent = `已选择 ${count.toLocaleString()}`;
    // A lookup and the pause after it come to about 2.5 seconds a song.
    const minutes = Math.round(count * 2.5 / 60);
    const takes = minutes >= 90 ? `约 ${Math.round(minutes / 60)} 小时` : minutes >= 2 ? `约 ${minutes} 分钟` : "一两分钟";
    hint.textContent = `为每个查找更好的歌词，${takes}。一切都还没有改变，你可以停下来然后继续。`;
    go.textContent = "寻找更好的歌词";
    go.hidden = false;
  } else if (run.mode === 'Preview' && pickableRows.length) {
    countEl.textContent = `已选择 ${count.toLocaleString()}`;
    hint.textContent = `已保存${lyricsSaveLabel[run.saveTo] || "每首歌旁边"}。无论它们替换的内容都会保留，以便你可以撤消。`;
    go.textContent = `保存${count}歌词${count === 1 ? '' : 's'}`;
    go.hidden = false;
  } else if (run.mode === 'Save' && run.status === 'Completed') {
    hint.textContent = !run.written ? "没有什么需要保存的。"
      : run.saveTo === 'beside' ? "现在每个应用程序都会显示它们。" : "Navidrome 在下次扫描时拾取歌曲中的歌词，这是 Soulcold 要求的。";
  } else if (run.mode === 'Undo' && run.status === 'Completed') {
    hint.textContent = run.reason || "旧歌词又回来了。";
  } else if (run.status === 'Cancelled' || run.status === 'Interrupted') {
    hint.textContent = run.mode === 'Scan' ? "中途停了下来。再次扫描即可查看每首歌曲。" : (run.reason || "已停止。");
  }
  lyricsEl('lyrics-bar').hidden = run.status === 'Idle'
    || (go.hidden && lyricsEl('lyrics-stop').hidden && lyricsEl('lyrics-resume').hidden && lyricsEl('lyrics-undo').hidden && !hint.textContent);
}

function renderLyricsLibrary(run) {
  if (!lyricsEl('lyrics-list')) return;
  const rows = lyricsRows(run);
  const running = run.status === 'Running';

  // A fresh list from a finished step: pick everything worth carrying on. Lyrics the sources
  // were not sure of are shown, not pre-picked.
  if (!running && run.runId && run.runId !== lyricsListRunId) {
    lyricsListRunId = run.runId;
    lyricsShowAll = false;
    lyricsPickedRows = new Set(rows.filter(row => lyricsPickable(run, row) && !row.doubt).map(row => row.id));
  }

  const progress = lyricsEl('lyrics-progress');
  progress.hidden = !running;
  const starting = running && (run.starting || !run.total);
  progress.classList.toggle('starting', starting);
  if (running && !starting) lyricsEl('lyrics-progress-fill').style.width = `${run.total ? Math.min(100, Math.round(100 * run.processed / run.total)) : 0}%`;

  const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const all = run.rows || [];
  const countHas = has => all.filter(row => row.has === has).length;
  let head = '';
  let sub = '';
  if (run.status === 'Idle') head = '';
  else if (starting) {
    head = "开始使用";
    sub = "列出你的歌曲";
  } else if (running) {
    head = { Scan: 'Scanning', Preview: "寻找更好的歌词", Save: "保存歌词", Undo: "把歌词放回去", Walk: "寻找歌词" }[run.mode] || 'Working';
    sub = `${plural(run.total, 'song')} 的 ${run.processed.toLocaleString()}`;
    if (run.mode === 'Scan' && all.length) sub += ` · ${all.length.toLocaleString()} 到目前为止可能有更好的歌词`;
    if (run.mode === 'Preview' && run.upgraded) sub += ` · 到目前为止找到的${run.upgraded.toLocaleString()}`;
    if (lyricsPace?.runId !== run.runId) lyricsPace = { runId: run.runId, at: Date.now(), done: run.processed };
    const moved = run.processed - lyricsPace.done;
    if (moved >= 3) {
      const left = (Date.now() - lyricsPace.at) / moved * Math.max(0, run.total - run.processed) / 1000;
      if (left >= 5) sub += left < 90 ? ` · 还剩 ${Math.round(left / 5) * 5} 秒` : ` · 大约还剩 ${Math.round(left / 60)} 分钟`;
    }
  } else if (run.mode === 'Scan') {
    head = all.length ? plural(all.length, "歌曲可以有更好的歌词", "歌曲可以有更好的歌词") : "每首歌都有逐字歌词";
    const n = value => value.toLocaleString();
    sub = [countHas('none') ? `${n(countHas('none'))} 没有` : '', countHas('plain') ? `${n(countHas('plain'))} 未计时` : '',
      countHas('line') ? `${n(countHas('line'))} 按行计时` : '', run.wordAlready ? `${n(run.wordAlready)} 已经逐字逐句` : '']
      .filter(Boolean).join(' · ');
  } else if (run.mode === 'Preview') {
    const found = all.filter(row => row.result === 'found');
    head = found.length ? `为 ${plural(found.length, 'song')} 找到更好的歌词` : "没有找到更好的歌词";
    const unsure = found.filter(row => row.doubt).length;
    sub = [run.notFound ? `${run.notFound} 没有更好的了` : '', unsure ? `${unsure} 不确定，未选择` : '',
      run.busy ? `${run.busy} 未回复` : ''].filter(Boolean).join(' · ');
  } else if (run.mode === 'Save') {
    head = run.written ? `歌词已保存为 ${plural(run.written, 'song')}` : "没有保存任何内容";
    sub = [run.alreadyHad ? `${run.alreadyHad} 已经很好了` : '', run.skipped ? `${run.skipped} 歌词 Soulcold 不会替换` : '',
      run.failed ? `${run.failed} 失败` : ''].filter(Boolean).join(' · ');
  } else if (run.mode === 'Undo') {
    head = run.written ? `旧歌词放回${plural(run.written, 'file')}` : "没有放回任何东西";
  } else {
    head = "曲库漫步";
    sub = `${run.written} 已写 · ${run.notFound} 未找到`;
  }
  if (!running && ['Cancelled', 'Interrupted', 'Failed'].includes(run.status)) head = `${head || 'Stopped'} (${run.status.toLowerCase()})`;
  lyricsEl('lyrics-head').textContent = head;
  lyricsEl('lyrics-sub').textContent = sub;

  lyricsEl('lyrics-empty').hidden = run.status !== 'Idle';
  const shown = lyricsShowAll ? rows : rows.slice(0, LYRICS_ROW_CAP);
  lyricsEl('lyrics-list').innerHTML = shown.map(row => lyricsItem(run, row)).join('');
  const more = lyricsEl('lyrics-more');
  const lastError = run.errors?.length ? run.errors[run.errors.length - 1] : '';
  more.hidden = !(rows.length > shown.length || lastError);
  more.innerHTML = [
    rows.length > shown.length ? `显示 ${rows.length} 的 ${shown.length}。 <button type="button" class="link-btn" id="lyrics-show-all">显示全部</button>选择全部包括其余的。` : '',
    lastError ? `<span class="field-error">${esc(lastError)}</span>` : '',
  ].filter(Boolean).join(' ');
  lyricsEl('lyrics-scan').disabled = running;
  renderLyricsBar(run);
}

function lyricsWatch(on) {
  if (on && !lyricsLibraryPoll) lyricsLibraryPoll = setInterval(() => loadLyricsLibrary(), 1500);
  if (!on && lyricsLibraryPoll) {
    clearInterval(lyricsLibraryPoll);
    lyricsLibraryPoll = null;
  }
}

// What the page shows when Octo could not say how the lyrics run stands.
function renderLyricsTrouble(message, signIn) {
  if (!lyricsEl('lyrics-list')) return;
  lyricsEl('lyrics-head').textContent = signIn ? '' : lyricsExpectRunning ? "仍在工作" : "无法加载歌词扫描";
  lyricsEl('lyrics-sub').textContent = signIn ? '' : message;
  if (signIn && !lyricsRun) {
    lyricsEl('lyrics-empty').hidden = false;
    lyricsEl('lyrics-empty').querySelector('.set-info-d').textContent =
      "使用你的 Navidrome 管理员账户登录进行扫描。扫描仅读取你的歌曲：它不会查找任何内容，也不会更改任何内容。";
  }
}

async function loadLyricsLibrary(retry = false) {
  let response;
  try {
    response = await lyricsFetch('/api/admin/lyrics/library', {}, retry);
  } catch (error) {
    response = null;
  }
  if (!response?.ok) {
    const signIn = response?.status === 401;
    lyricsLoadError = signIn ? '' : response ? await lyricsError(response) : "Soulcold没有回答。";
    renderLyricsTrouble(lyricsExpectRunning
      ? `Soulcold 没有说它走了多远（${lyricsLoadError}）。再次检查。`
      : lyricsLoadError, signIn);
    // A step started from here goes on on the server; keep asking until it can be shown.
    lyricsWatch(lyricsExpectRunning && !signIn);
    return null;
  }
  lyricsLoadError = '';
  const run = await response.json();
  // Accepted but not started yet: shown as starting, so the page keeps watching.
  if (run.running && run.status !== 'Running') Object.assign(run, { status: 'Running', starting: true });
  if (run.status !== 'Running') lyricsExpectRunning = false;
  const previous = lyricsRun;
  lyricsRun = run;
  if (!lyricsControlsSet && run.status !== 'Idle' && run.scope) {
    lyricsEl('lyrics-scope').value = run.scope;
    document.querySelectorAll('.seg[data-seg-for="lyrics-scope"]').forEach(seg => syncSegment(seg, false));
  }
  lyricsControlsSet = true;
  renderLyricsLibrary(run);
  if (previous?.status === 'Running' && run.status === 'Failed') lyricsNote(run.reason || "奔跑停止了。", 'error');

  lyricsWatch(run.status === 'Running');
  return run;
}

async function startLyrics(mode, picked = null) {
  const scope = picked ? lyricsRun?.scope : lyricsEl('lyrics-scope').value;
  const response = await lyricsFetch('/api/admin/lyrics/library', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, scope, picked }),
  });
  if (!response.ok) {
    lyricsNote(await lyricsError(response), 'error');
    return;
  }
  // Said at once, before Octo's first answer: the step has been handed over.
  lyricsNote('');
  lyricsExpectRunning = true;
  const base = lyricsRun || { rows: [], errors: [] };
  renderLyricsLibrary({ ...base, runId: base.runId, mode, status: 'Running', starting: true, total: 0, processed: 0,
    rows: mode === 'Scan' ? [] : base.rows });
  lyricsWatch(true);
  await loadLyricsLibrary();
}

function lyricsPickedIds() {
  return lyricsRows(lyricsRun).filter(row => lyricsPickable(lyricsRun, row) && lyricsPickedRows.has(row.id)).map(row => row.id);
}

lyricsEl('lyrics-scan')?.addEventListener('click', () => startLyrics('Scan'));
lyricsEl('lyrics-scan-first')?.addEventListener('click', () => startLyrics('Scan'));
lyricsEl('lyrics-show')?.addEventListener('change', () => { if (lyricsRun) renderLyricsLibrary(lyricsRun); });
lyricsEl('lyrics-list')?.addEventListener('click', event => {
  const choose = event.target.closest('[data-lyrics-choose]');
  if (choose) {
    openLyricsPicker({ path: choose.dataset.lyricsChoose });
    document.getElementById('lyrics-picker')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const item = event.target.closest('.lyrics-pick[role="checkbox"]');
  if (!item || !lyricsRun) return;
  const id = item.dataset.lyricsRow;
  if (lyricsPickedRows.has(id)) lyricsPickedRows.delete(id); else lyricsPickedRows.add(id);
  item.setAttribute('aria-checked', String(lyricsPickedRows.has(id)));
  renderLyricsBar(lyricsRun);
});
lyricsEl('lyrics-more')?.addEventListener('click', event => {
  if (event.target.id !== 'lyrics-show-all' || !lyricsRun) return;
  lyricsShowAll = true;
  renderLyricsLibrary(lyricsRun);
});
lyricsEl('lyrics-all')?.addEventListener('click', () => {
  lyricsPickedRows = new Set(lyricsRows(lyricsRun).filter(row => lyricsPickable(lyricsRun, row)).map(row => row.id));
  renderLyricsLibrary(lyricsRun);
});
lyricsEl('lyrics-none')?.addEventListener('click', () => {
  lyricsPickedRows = new Set();
  renderLyricsLibrary(lyricsRun);
});
lyricsEl('lyrics-go')?.addEventListener('click', async () => {
  const run = lyricsRun;
  const ids = lyricsPickedIds();
  if (!run || !ids.length) { lyricsNote("首先至少选择一首歌曲。", 'info'); return; }
  if (run.mode === 'Scan') { await startLyrics('Preview', ids); return; }
  if (run.mode === 'Preview') {
    if (!(await askConfirm(`保存 ${ids.length} 歌曲 ${ids.length === 1 ? '' : 's'} 的歌词吗？`,
      "Soulcold 仅替换其编写的歌词，并保留其替换的内容，因此“撤消”将其放回原处。", "保存歌词"))) return;
    await startLyrics('Save', ids);
  }
});
lyricsEl('lyrics-stop')?.addEventListener('click', async () => {
  const response = await lyricsFetch('/api/admin/lyrics/library/cancel', { method: 'POST' });
  if (!response.ok) { lyricsNote("无法停下来。", 'error'); return; }
  lyricsNote("在当前歌曲后停止。", 'info');
  await loadLyricsLibrary();
});
lyricsEl('lyrics-resume')?.addEventListener('click', async () => {
  const response = await lyricsFetch('/api/admin/lyrics/library/resume', { method: 'POST' });
  if (!response.ok) { lyricsNote(await lyricsError(response), 'error'); return; }
  await loadLyricsLibrary();
});
lyricsEl('lyrics-undo')?.addEventListener('click', async () => {
  if (!(await askConfirm("把旧歌词放回去？", "保存写入的每个歌词文件和标签都会恢复到原来的状态。此后发生的任何变化都将被保留。", "把歌词放回去"))) return;
  await startLyrics('Undo');
});

// ---- Fix a song's lyrics -------------------------------------------------

let lyricsPicked = null;
const lyricsChoiceLabel = choice => choice === 'auto' ? 'Automatic' : choice === 'none' ? 'Hidden' : "手工挑选";

async function searchLyricsSongs() {
  const q = document.getElementById('lyrics-song-search')?.value.trim();
  const results = document.getElementById('lyrics-song-results');
  if (!q || !results) return;
  results.innerHTML = stateBlock('loading', 'Searching…');
  const response = await lyricsFetch(`/api/admin/lyrics/songs?q=${encodeURIComponent(q)}`, {}, true, 'lyrics-song-results');
  if (!response.ok) {
    results.innerHTML = stateBlock('error', await lyricsError(response));
    return;
  }
  const { songs } = await response.json();
  results.innerHTML = songs.length ? songs.map(song => `
 <div class="config-row lyrics-row">
 <span class="lyrics-song"><strong>${esc(song.title)}</strong> <span class="set-opt">${esc(song.artist)}</span>
 <span class="set-info-d">${esc(song.album ?? '')}${song.choice !== 'auto' ? ` · ${lyricsChoiceLabel(song.choice)}` : ''}</span></span>
<span><button class="btn btn-ghost" type="button" data-lyrics-song="${esc(song.id)}">歌词…</button></span>
</div>`).join('') : stateBlock('empty', "没有找到歌曲。");
}

document.getElementById('lyrics-song-search-go')?.addEventListener('click', searchLyricsSongs);
document.getElementById('lyrics-song-search')?.addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); searchLyricsSongs(); }
});
document.getElementById('lyrics-song-results')?.addEventListener('click', event => {
  const button = event.target.closest('[data-lyrics-song]');
  if (button) openLyricsPicker({ id: button.dataset.lyricsSong });
});

async function openLyricsPicker(target, manual = null) {
  const picker = document.getElementById('lyrics-picker');
  const list = document.getElementById('lyrics-candidates');
  if (!picker || !list) return;
  picker.hidden = false;
  list.innerHTML = stateBlock('loading', "询问每首歌词的来源。这需要几秒钟。");
  picker.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const query = new URLSearchParams();
  if (target.id) query.set('id', target.id);
  if (target.path) query.set('path', target.path);
  if (manual?.artist) query.set('artist', manual.artist);
  if (manual?.title) query.set('title', manual.title);
  const response = await lyricsFetch(`/api/admin/lyrics/candidates?${query}`, {}, true, 'lyrics-candidates');
  if (!response.ok) {
    list.innerHTML = stateBlock('error', await lyricsError(response));
    return;
  }
  const song = await response.json();
  lyricsPicked = { id: song.id, path: song.path };
  document.getElementById('lyrics-picker-title').textContent = `${song.title} · ${song.artist}`;
  document.getElementById('lyrics-picker-state').textContent = `现在：${lyricsChoiceLabel(song.choice)}。`;
  if (!manual) {
    document.getElementById('lyrics-picker-artist').value = song.artist ?? '';
    document.getElementById('lyrics-picker-song').value = song.title ?? '';
  }
  document.getElementById('lyrics-picker-hide').disabled = !song.id;

  list.innerHTML = song.candidates.length ? song.candidates.map(candidate => `
    <div class="config-row lyrics-row${candidate.id === song.choice ? ' is-chosen' : ''}">
      <span class="lyrics-song">
        <strong>${esc(candidate.title)}</strong> <span class="set-opt">${esc(candidate.artist)}</span>
        <span class="set-info-d">${esc(lyricsSourceMeta[candidate.source]?.title ?? candidate.source)} · ${esc({ word: "逐字计时", line: "逐行计时", plain: "不定时", instrumental: 'instrumental' }[candidate.kind] ?? candidate.kind)}${candidate.album ? ` · ${esc(candidate.album)}` : ''}${candidate.duration ? ` · ${Math.floor(candidate.duration / 60)}:${String(candidate.duration % 60).padStart(2, '0')}` : ''}${candidate.sameSong ? '' : " · <em>可能是另一首歌</em>"}</span>
        <span class="lyrics-preview">${candidate.preview.map(esc).join('<br>')}</span>
      </span>
      <span><button class="btn btn-ghost" type="button" data-lyrics-candidate="${esc(candidate.id)}" ${candidate.kind === 'instrumental' ? 'disabled' : ''}>${candidate.id === song.choice ? "使用中" : "使用这些"}</button></span>
    </div>`).join('') : stateBlock('empty', "没有来源有这方面的歌词。尝试上面的其他标题或艺人。");
}

async function chooseLyrics(candidate) {
  if (!lyricsPicked) return;
  const response = await lyricsFetch('/api/admin/lyrics/choice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: lyricsPicked.id, path: lyricsPicked.path, candidate }),
  }, true, 'lyrics-candidates');
  const picker = document.getElementById('lyrics-picker');
  const where = picker && !picker.hidden
    ? picker.querySelector('.genre-preset-actions')
    : document.getElementById('lyrics-choices-list');
  if (!response.ok) {
    note(where, await lyricsError(response), 'error');
    return;
  }
  note(where, candidate === 'none' ? "这首歌的歌词被隐藏。" : candidate === 'auto' ? "回到自动歌词。" : "为这首歌选择的歌词。");
  document.getElementById('lyrics-picker-state').textContent = `现在：${lyricsChoiceLabel(candidate === 'none' || candidate === 'auto' ? candidate : 'pinned')}。`;
  loadLyricsChoices();
  loadLyricsLibrary();
}

document.getElementById('lyrics-candidates')?.addEventListener('click', event => {
  const button = event.target.closest('[data-lyrics-candidate]');
  if (button) chooseLyrics(button.dataset.lyricsCandidate);
});
document.getElementById('lyrics-picker-hide')?.addEventListener('click', () => chooseLyrics('none'));
document.getElementById('lyrics-picker-auto')?.addEventListener('click', () => chooseLyrics('auto'));
document.getElementById('lyrics-picker-search')?.addEventListener('click', () => {
  if (!lyricsPicked) return;
  openLyricsPicker(lyricsPicked, {
    artist: document.getElementById('lyrics-picker-artist')?.value.trim(),
    title: document.getElementById('lyrics-picker-song')?.value.trim(),
  });
});

async function loadLyricsChoices(retry = false) {
  const response = await lyricsFetch('/api/admin/lyrics/choices', {}, retry, 'lyrics-choices-list');
  if (!response.ok) return;
  const { choices } = await response.json();
  const wrap = document.getElementById('lyrics-choices');
  const list = document.getElementById('lyrics-choices-list');
  if (!wrap || !list) return;
  wrap.hidden = !choices.length;
  list.innerHTML = choices.slice(0, 100).map(choice => `
 <div class="config-row lyrics-row">
 <span class="lyrics-song"><strong>${esc(choice.title ?? choice.id)}</strong> <span class="set-opt">${esc(choice.artist ?? '')}</span>
 <span class="set-info-d">${choice.choice === 'none' ? 'Hidden' : `${esc(lyricsSourceMeta[choice.source?.toLowerCase()]?.title ?? choice.source ?? '')}, ${esc(choice.kind)}`}${choice.setBy ? ` · ${esc(choice.setBy)}` : ''}</span></span>
 <span><button class="btn btn-ghost" type="button" data-lyrics-reset="${esc(choice.id)}">返回自动</button></span>
</div>`).join('');
}

document.getElementById('lyrics-choices-list')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-lyrics-reset]');
  if (!button) return;
  lyricsPicked = { id: button.dataset.lyricsReset };
  await chooseLyrics('auto');
});

// ────────────────────────────────────────────────────────────────
// Better quality: the library's lossy songs, found again in higher quality
// ────────────────────────────────────────────────────────────────
const lossy = {
  rows: [], picked: new Set(), shown: 200, timer: null, view: null, viewError: null, open: 0,
  // What one press may send and how many songs may wait at once; the server's answer replaces these.
  limits: { perPress: 2000, openJobs: 5000 },
  // Why the last pick stopped short, until the picks change again.
  note: '',
};
const LOSSY_PAGE = 200;
const LOSSY_RECENT_MS = 28 * 24 * 3600 * 1000;
const LOSSY_DAY_MS = 24 * 3600 * 1000;
const lossyFilterIds = ['lossy-q', 'lossy-format', 'lossy-bitrate', 'lossy-match', 'lossy-added', 'lossy-genre', 'lossy-youtube', 'lossy-hide-tried'];
// The filters inside the More filters fold.
const lossyFoldFilterIds = ['lossy-bitrate', 'lossy-match', 'lossy-added', 'lossy-genre', 'lossy-youtube', 'lossy-hide-tried'];
const lossyNum = n => Number(n).toLocaleString();
const lossySongs = n => `${lossyNum(n)} ${n === 1 ? 'song' : 'songs'}`;
const upgradeWords = {
  queued: 'Queued', waiting: "等待Soulseek", working: 'Looking', upgraded: 'Upgraded',
  notFound: "没有找到更高质量的", rehearsed: 'Rehearsed', skipped: 'Skipped', failed: 'Failed',
};
const upgradeTone = { upgraded: 'good', waiting: 'warn', notFound: 'warn', skipped: 'warn', failed: 'failed' };
const isOpenJob = job => ['queued', 'waiting', 'working'].includes(job?.state);

// The page's reads and writes need the Navidrome admin sign-in, like the library actions history.
async function lossyFetch(path, options = {}) {
  let response = await api(path, { credentials: 'same-origin', ...options });
  if (response.status === 401 && await browseAuthenticate(document.getElementById('lossy-list'))) {
    response = await api(path, { credentials: 'same-origin', ...options });
  }
  return response;
}

async function loadLossy(refresh = false) {
  if (typeof manageHidden === 'function' && manageHidden('lossy')) return loadUpgrades();
  const list = document.getElementById('lossy-list');
  if (!list) return;
  list.innerHTML = stateBlock('loading', "阅读你的曲库...");
  try {
    const response = await lossyFetch(`/api/admin/lossy${refresh ? '?refresh=true' : ''}`);
    if (!response.ok) throw await failure(response, "Soulcold 无法读取你的曲库。请尝试刷新。");
    const body = await response.json().catch(() => ({}));
    lossy.rows = body.songs || [];
    if (body.limits) lossy.limits = body.limits;
    lossy.shown = LOSSY_PAGE;
    const formats = [...new Set(lossy.rows.map(row => (row.suffix || '').toLowerCase()).filter(Boolean))].sort();
    const select = document.getElementById('lossy-format');
    const current = select.value;
    select.innerHTML = "<option value=\"\">每种格式</option>"
      + formats.map(f => `<option value="${esc(f)}">${esc(f.toUpperCase())}</option>`).join('');
    select.value = formats.includes(current) ? current : '';
    // Genres by how many of these songs carry them, the commonest first.
    const genres = new Map();
    for (const row of lossy.rows) for (const genre of row.genres || []) genres.set(genre, (genres.get(genre) || 0) + 1);
    const genreSelect = document.getElementById('lossy-genre');
    const genre = genreSelect.value;
    const named = [...genres].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    genreSelect.innerHTML = "<option value=\"\">每个流派</option>"
      + named.map(([name, n]) => `<option value="${esc(name)}">${esc(name)} (${lossyNum(n)})</option>`).join('');
    genreSelect.value = genres.has(genre) ? genre : '';
    await loadUpgrades();
  } catch (error) {
    list.innerHTML = stateBlock('error', failureWords(error, "Soulcold 无法读取你的曲库。请尝试刷新。"));
  }
}

async function loadUpgrades() {
  clearTimeout(lossy.timer);
  let open = lossy.open;
  try {
    const response = await lossyFetch('/api/admin/upgrades');
    if (response.status === 401) {
      lossy.view = null;
      lossy.viewError = null;
      renderLossy();
      return;
    }
    if (!response.ok) throw await failure(response, "Soulcold 无法检查升级队列。再试一次。");
    lossy.view = await response.json();
    lossy.viewError = null;
    const jobs = new Map((lossy.view.jobs || []).map(job => [job.id, job]));
    for (const row of lossy.rows) {
      const job = jobs.get(row.id);
      if (job) row.job = job;
    }
    open = (lossy.view.jobs || []).filter(isOpenJob).length;
    const finishedSome = lossy.open > 0 && open < lossy.open;
    lossy.open = open;
    renderLossy();
    // A song that became lossless leaves the list, so the list is read again once work ends.
    if (finishedSome && open === 0) { loadLossy(true); return; }
  } catch (error) {
    lossy.viewError = failureWords(error, "Soulcold 无法检查升级队列。再试一次。");
    renderLossy();
  }
  if (open > 0 && document.querySelector('section[data-pane="lossy"].active')) {
    lossy.timer = setTimeout(loadUpgrades, 2000);
  }
}

function lossyVisible() {
  const q = document.getElementById('lossy-q').value.trim().toLowerCase();
  const format = document.getElementById('lossy-format').value;
  const below = Number(document.getElementById('lossy-bitrate').value) || 0;
  const match = document.getElementById('lossy-match').value;
  const days = Number(document.getElementById('lossy-added').value) || 0;
  const genre = document.getElementById('lossy-genre').value;
  const youTubeOnly = document.getElementById('lossy-youtube').checked;
  const hideTried = document.getElementById('lossy-hide-tried').checked;
  const now = Date.now();
  // A positive count of days is "added since then", a negative one "added before then".
  const addedOk = row => {
    if (!days) return true;
    const added = Date.parse(row.added ?? '');
    if (Number.isNaN(added)) return false;
    return days > 0 ? now - added <= days * LOSSY_DAY_MS : now - added > -days * LOSSY_DAY_MS;
  };
  return lossy.rows.filter(row =>
    (!q || `${row.title} ${row.artist} ${row.album ?? ''}`.toLowerCase().includes(q))
    && (!format || (row.suffix || '').toLowerCase() === format)
    && (!below || (row.bitRate > 0 && row.bitRate < below))
    && (!match || (row.match?.state ?? 'unchecked') === match)
    && addedOk(row)
    && (!genre || (row.genres || []).includes(genre))
    && (!youTubeOnly || row.fromYouTube)
    && (!hideTried || !row.lastTried || now - Date.parse(row.lastTried.atUtc) > LOSSY_RECENT_MS));
}

// Whether one filter narrows the list.
function lossyFilterSet(id) {
  const input = document.getElementById(id);
  return !!input && (input.type === 'checkbox' ? input.checked : String(input.value ?? '').trim() !== '');
}

// Whether any filter narrows the list.
function lossyFiltered() {
  return lossyFilterIds.some(id => lossyFilterSet(id));
}

// The More filters fold: its summary counts the filters set inside it, and it opens by itself
// while one is set, so a set filter is never out of sight. A fold the person closed stays closed.
function syncLossyFilterFold() {
  const fold = document.getElementById('lossy-filter-fold');
  const summary = fold?.querySelector('summary');
  if (!summary) return;
  const set = lossyFoldFilterIds.filter(id => lossyFilterSet(id)).length;
  summary.textContent = set ? `更多滤镜·${set}` : "更多过滤器";
  if (set) summary.setAttribute('aria-label', `更多滤镜，${set}已设置`);
  else summary.removeAttribute('aria-label');
  if (typeof openFoldOnce === 'function') openFoldOnce(fold, set > 0);
}

// How many more songs may be picked before one press is full.
const lossyRoom = () => Math.max(0, lossy.limits.perPress - lossy.picked.size);

// What the select button takes: the songs the filters show that are not running or picked yet,
// as many as one press still takes. `all` is true when that is every one of them.
function lossyOffer(visible = lossyVisible()) {
  const unpicked = visible.filter(row => !isOpenJob(row.job) && !lossy.picked.has(row.id)).length;
  const n = Math.min(unpicked, lossyRoom());
  return { n, all: n === unpicked };
}

// The select button's label.
function lossySelectWords(n, all) {
  return all ? `选择所有匹配的 ${lossyNum(n)}` : `选择更多匹配的${lossyNum(n)}`;
}

// Picks what the select button offers.
function lossySelectMatching() {
  const candidates = lossyVisible().filter(row => !isOpenJob(row.job) && !lossy.picked.has(row.id));
  return lossyPick(candidates.slice(0, lossyRoom()));
}

// The first status line: how many compressed songs, and how many of them came from YouTube.
function lossyTotalWords(total, youTube) {
  return `${lossyNum(total)}压缩${total === 1 ? 'song' : 'songs'}${youTube ? `, 其中${lossyNum(youTube)}来自YouTube` : ''}。`;
}

// Picks `rows` in order until one press is full; says so when that stopped it.
function lossyPick(rows) {
  let added = 0;
  for (const row of rows) {
    if (lossy.picked.has(row.id)) continue;
    if (!lossyRoom()) {
      lossy.note = `${lossyNum(lossy.limits.perPress)} 为最多一按发送；这些排队后再次选择。`;
      return added;
    }
    lossy.picked.add(row.id);
    added += 1;
  }
  lossy.note = '';
  return added;
}

// The song's AcoustID match in words, when it is worth saying: unsure, with its score.
function lossyMatchWords(row) {
  const match = row.match;
  if (match?.state !== 'unsure') return '';
  const score = typeof match.score === 'number' ? ` (${match.score}%)` : '';
  return match.by === 'tagCheck' ? "标签检查不确定" : `AcoustID 不确定${score}`;
}

// Why the page can't find copies now, or null. The server says it, with the pages that fix it.
function lossyGateClosed() {
  if (lossy.viewError) return lossy.viewError;
  const gate = lossy.view?.gate;
  if (!gate) return "使用你的 Navidrome 管理员账户登录以使用此页面。";
  if (gate.open === false) return gate.why;
  return null;
}

// What a running upgrade is doing, from its download's own row.
const stageWords = {
  Queued: "等待下载槽", Searching: 'Searching', Downloading: 'Downloading',
  Verifying: "检查它是同一首歌并且质量非常好", Importing: "换进去",
};
const mb = bytes => typeof bytes === 'number' && bytes > 0 ? `${(bytes / 1048576).toFixed(1)} MB` : '';

function lossyStage(job) {
  const pct = typeof job.progress === 'number' ? Math.round(job.progress * 100) : null;
  let words = stageWords[job.stage] ?? 'Starting';
  // The download's own source, never a name the page assumes.
  const source = job.source ?? lossy.view?.source;
  if (source && job.stage === 'Searching') words += ` ${source}`;
  if (source && job.stage === 'Downloading') words += ` 来自 ${source}`;
  if (job.stage === 'Downloading' && pct !== null) {
    words += ` ${pct}%`;
    if (job.bytesTotal) words += `, ${mb(job.bytesDone)} 的 ${mb(job.bytesTotal)}`;
  }
  const meter = pct !== null ? `<span class="lossy-meter"><span style="width:${pct}%"></span></span>` : '';
  return `<span class="dl-badge state">正在工作</span><span class="lossy-detail">${esc(words)}${job.note ? ` · ${esc(job.note)}` : ''}</span>${meter}`;
}

function lossyStatus(row) {
  if (row.job) {
    if (row.job.state === 'working') return lossyStage(row.job);
    const word = upgradeWords[row.job.state] ?? row.job.state;
    const tone = upgradeTone[row.job.state] ?? 'state';
    const line = row.job.state === 'queued' ? (row.job.note ?? '') : (row.job.detail ?? '');
    return `<span class="dl-badge ${tone}">${esc(word)}</span>${line ? `<span class="lossy-detail">${esc(line)}</span>` : ''}`;
  }
  if (row.lastTried) {
    return `<span class="lossy-sub">尝试${esc(new Date(row.lastTried.atUtc).toLocaleDateString())}：${esc(row.lastTried.outcome)}</span>`;
  }
  return '';
}

function renderLossy() {
  const list = document.getElementById('lossy-list');
  const visible = lossyVisible();
  const view = lossy.view;
  const youTube = lossy.rows.filter(row => row.fromYouTube).length;
  const jobs = Array.isArray(view?.jobs) ? view.jobs : [];
  const total = document.getElementById('lossy-total');
  if (total) {
    total.textContent = typeof manageHidden === 'function' && manageHidden('lossy')
      ? (jobs.length ? '' : "目前没有更好的副本被获取。")
      : lossyTotalWords(lossy.rows.length, youTube);
    total.hidden = !total.textContent;
  }
  const count = state => jobs.filter(job => job.state === state).length;
  const tally = [
    [count('working'), 'running', 'state'], [count('queued'), 'waiting', 'state'],
    [count('waiting'), "等待Soulseek", 'warn'], [count('upgraded'), 'upgraded', 'good'],
    [count('notFound'), "没有找到副本", 'warn'], [count('failed'), 'failed', 'failed'],
  ].filter(([n]) => n > 0);
  const queue = document.getElementById('lossy-queue');
  if (queue) {
    queue.hidden = !tally.length;
    queue.innerHTML = tally.map(([n, label, tone]) => `<span class="dl-badge ${tone}">${esc(`${lossyNum(n)} ${label}`)}</span>`).join('');
  }
  const from = [];
  if (view?.source) from.push(`副本来自${view.source}。`);
  if (view?.why) from.push(view.why);
  // Soulseek's state matters only while Soulseek is one of the sources, and with Lidarr beside
  // it an outage just means Lidarr is asked alone.
  const plan = Array.isArray(view?.plan) ? view.plan : ['Soulseek'];
  if (view?.soulseek?.warning && plan.includes('Soulseek'))
    from.push(plan.includes('Lidarr') ? `${view.soulseek.detail} Lidarr 被单独询问，直到它回来。` : view.soulseek.detail);
  const sourceLine = document.getElementById('lossy-source');
  if (sourceLine) {
    sourceLine.textContent = from.join(' ');
    sourceLine.hidden = !from.length;
  }

  const shut = lossyGateClosed();
  const savesOff = typeof outsideMusicSavesOff === 'function' ? outsideMusicSavesOff() : '';
  const closed = shut || (savesOff ? `${savesOff}，因此 Soulcold 现在不会下载更好的歌曲副本。` : null);
  const gate = document.getElementById('lossy-gate');
  gate.hidden = !closed;
  if (closed) {
    const fixTabs = !shut ? [OUTSIDE_MUSIC_FIX] : !lossy.viewError && Array.isArray(view?.gate?.fixTabs) ? view.gate.fixTabs : [];
    const fixes = fixTabs.filter(fix => fix?.tab && fix?.label)
      .map(fix => ` <button type="button" class="link-button" data-open-tab="${esc(fix.tab)}">${esc(fix.label)}</button>`);
    gate.innerHTML = `${esc(closed)}${fixes.join('')}`;
  }

  const shownLine = document.getElementById('lossy-shown');
  if (shownLine) {
    const filtered = lossyFiltered();
    shownLine.hidden = !lossy.rows.length;
    shownLine.innerHTML = filtered
      ? `${esc(lossyNum(lossy.rows.length))} 的 ${esc(lossySongs(visible.length))} 与这些过滤器匹配。 <button type="button" class="link-btn" id="lossy-unfilter">清除过滤器</button>`
      : `显示所有${esc(lossySongs(lossy.rows.length))}。`;
    document.getElementById('lossy-unfilter')?.addEventListener('click', () => {
      for (const id of lossyFilterIds) {
        const input = document.getElementById(id);
        if (!input) continue;
        if (input.type === 'checkbox') input.checked = false; else input.value = '';
      }
      lossy.shown = LOSSY_PAGE;
      renderLossy();
    });
  }

  syncLossyFilterFold();

  // A song that started meanwhile is no longer something to pick.
  for (const row of lossy.rows) if (isOpenJob(row.job)) lossy.picked.delete(row.id);

  if (!lossy.rows.length) {
    list.innerHTML = stateBlock('empty', "你库中的每首歌曲都已经是 FLAC 或其他全质量格式。");
  } else if (!visible.length) {
    list.innerHTML = stateBlock('empty', "没有歌曲符合这些过滤器。");
  } else {
    const shown = visible.slice(0, lossy.shown);
    const added = row => {
      const at = Date.parse(row.added ?? '');
      return Number.isNaN(at) ? '' : `添加了 ${new Date(at).toLocaleDateString()}`;
    };
    list.innerHTML = `
<div class="config-table">
<div class="config-row config-row-head lossy-row">
<span><input type="checkbox" class="pick" id="lossy-pick-all" aria-label="选择本页歌曲" title="选择本页歌曲" /></span>
 <span>歌曲</span><span>专辑</span><span>格式</span><span>状态</span>
</div>
 ${shown.map(row => {
          const match = lossyMatchWords(row);
          const albumSub = [added(row), (row.genres || []).join(', ')].filter(Boolean).join(' · ');
          return `
          <label class="config-row lossy-row${lossy.picked.has(row.id) ? ' picked' : ''}">
            <span><input type="checkbox" class="pick" data-lossy-id="${esc(row.id)}" ${lossy.picked.has(row.id) ? 'checked' : ''}
              ${isOpenJob(row.job) ? 'disabled' : ''} aria-label="Pick ${esc(row.title)}" /></span>
            <span class="key">${esc(row.title)}<span class="lossy-sub">${esc(row.artist)}${row.fromYouTube ? " · 从YouTube开始" : ''}${match ? ` · <span class="lossy-unsure">${esc(match)}</span>` : ''}</span></span>
            <span class="value">${esc(row.album ?? '')}${albumSub ? `<span class="lossy-sub">${esc(albumSub)}</span>` : ''}</span>
            <span><span class="dl-badge mp3">${esc((row.suffix || '?').toUpperCase())}</span>${row.bitRate > 0 ? `<span class="lossy-sub">${esc(lossyNum(row.bitRate))} kbps</span>` : ''}</span>
            <span>${lossyStatus(row)}${lossyFindButton(row)}</span>
          </label>`;
        }).join('')}
</div>
${visible.length > shown.length
        ? `<button type="button" class="btn btn-ghost" id="lossy-more">显示${Math.min(LOSSY_PAGE, visible.length - shown.length)}更多${visible.length - shown.length}</button>`
        : ''}`;
    document.getElementById('lossy-more')?.addEventListener('click', () => { lossy.shown += LOSSY_PAGE; renderLossy(); });
  }

  const n = lossy.picked.size;

  // The box in the header is this page's rows; the select button takes the songs the filters
  // show, drawn or not, that are not running or picked yet, as many as one press still takes.
  const onPage = visible.slice(0, lossy.shown).filter(row => !isOpenJob(row.job));
  const pickedOnPage = onPage.filter(row => lossy.picked.has(row.id)).length;
  const all = document.getElementById('lossy-pick-all');
  if (all) {
    all.checked = onPage.length > 0 && pickedOnPage === onPage.length;
    all.indeterminate = pickedOnPage > 0 && pickedOnPage < onPage.length;
    all.disabled = onPage.length === 0;
  }
  const offer = lossyOffer(visible);
  const select = document.getElementById('lossy-all');
  select.hidden = offer.n === 0;
  select.textContent = lossySelectWords(offer.n, offer.all);
  document.getElementById('lossy-none').hidden = n === 0;
  document.getElementById('lossy-count').textContent = n ? `${lossySongs(n)} 已选择` : "没有挑选任何东西";
  // What pressing Find does with these picks: how many go, how many run at once, and how many
  // the queue still has room for.
  const hint = [];
  if (lossy.note) hint.push(lossy.note);
  if (n) {
    const room = Math.max(0, lossy.limits.openJobs - lossy.open);
    if (n > room) {
      hint.push(`现在只有 ${lossyNum(room)} 适合队列，${lossyNum(lossy.open)} 已经在等待；其余的都被排除在外。`);
    } else if (typeof view?.parallel === 'number') {
      hint.push(`${lossyNum(view.parallel)} 一次运行。`);
    }
  } else if (!lossy.note) {
    hint.push(`按一次最多可播放 ${lossyNum(lossy.limits.perPress)} 首歌曲。`);
  }
  document.getElementById('lossy-hint').textContent = hint.join(' ');
  const go = document.getElementById('lossy-go');
  go.textContent = n ? `寻找更高质量的 ${lossySongs(n)}` : "寻找更高品质";
  go.disabled = !n || !!closed;
  document.getElementById('lossy-cancel').hidden = !(view?.jobs || []).some(job => ['queued', 'waiting'].includes(job.state));
  renderLossyResults();
  document.getElementById('lossy-clear').hidden = !(view?.jobs || []).some(job => job && !isOpenJob(job));
}

// Every finished job, newest first, with its proof. A song that became lossless leaves the list
// above, so this is where its upgrade can still be read.
function renderLossyResults() {
  const holder = document.getElementById('lossy-results');
  if (!holder) return;
  const done = (lossy.view?.jobs || []).filter(job => !isOpenJob(job))
    .sort((a, b) => Date.parse(b.updatedUtc) - Date.parse(a.updatedUtc));
  if (!done.length) { holder.innerHTML = ''; return; }
  const took = s => typeof s === 'number' ? (s >= 90 ? `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒` : `${Math.round(s)} s`) : '';
  holder.className = 'lossy-results';
  holder.innerHTML = `<h4>结果</h4>${done.slice(0, 50).map(job => {
    const r = job.result;
    const facts = [];
    if (r?.before || r?.after) facts.push(['Changed', `${esc(r.before ?? '?')}${r.beforeBytes ? `, ${mb(r.beforeBytes)}` : ''} → ${esc(r.after ?? '?')}${r.afterBytes ? `, ${mb(r.afterBytes)}` : ''}`]);
    if (r?.newFile) facts.push(["新文件", esc(r.newFile)]);
    if (r?.checks?.length) facts.push(['Passed', esc(r.checks.join(', '))]);
    if (r?.keptAt) facts.push(["原件保存在", esc(r.keptAt)]);
    if (r?.seconds != null) facts.push(['Took', took(r.seconds)]);
    if (!r && job.detail) facts.push(['Why', esc(job.detail)]);
    return `<div class="lossy-result">
      <div class="lossy-result-head"><strong>${esc(job.title ?? job.id)} <span class="lossy-sub" style="display:inline">${esc(job.artist ?? '')}</span></strong>
        <span class="dl-badge ${upgradeTone[job.state] ?? 'state'}">${esc(upgradeWords[job.state] ?? job.state)}</span>${lossyFindButton(job)}</div>
      ${facts.length ? `<dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
    </div>`;
  }).join('')}`;
}

document.getElementById('lossy-list')?.addEventListener('change', event => {
  if (event.target.id === 'lossy-pick-all') {
    const onPage = lossyVisible().slice(0, lossy.shown).filter(row => !isOpenJob(row.job));
    if (event.target.checked) {
      lossyPick(onPage);
    } else {
      for (const row of onPage) lossy.picked.delete(row.id);
      lossy.note = '';
    }
    renderLossy();
    return;
  }
  const box = event.target.closest('[data-lossy-id]');
  if (!box) return;
  if (box.checked) lossyPick(lossy.rows.filter(row => row.id === box.dataset.lossyId));
  else { lossy.picked.delete(box.dataset.lossyId); lossy.note = ''; }
  renderLossy();
});
for (const id of lossyFilterIds) {
  const input = document.getElementById(id);
  input?.addEventListener(id === 'lossy-q' ? 'input' : 'change', () => { lossy.shown = LOSSY_PAGE; renderLossy(); });
}
document.getElementById('lossy-refresh')?.addEventListener('click', () => loadLossy(true));
// The select button: what the filters show, drawn or not, as many as one press still takes.
document.getElementById('lossy-all')?.addEventListener('click', () => {
  lossySelectMatching();
  renderLossy();
});
document.getElementById('lossy-none')?.addEventListener('click', () => { lossy.picked.clear(); lossy.note = ''; renderLossy(); });

document.getElementById('lossy-go')?.addEventListener('click', async () => {
  const songs = lossy.rows.filter(row => lossy.picked.has(row.id)).slice(0, lossy.limits.perPress);
  if (!songs.length) return;
  const n = songs.length;
  const pace = typeof lossy.view?.parallel === 'number' ? ` ${lossyNum(lossy.view.parallel)} 一次运行；其余的人等待轮到他们。` : '';
  if (!(await askConfirm(`寻找更高质量的 ${lossySongs(n)}？`, `Soulcold 在 ${lossy.view?.source ?? "升级源"} 上查找每个副本的 FLAC 副本。${pace} 每个原始副本都保留在 Soulcold 的垃圾箱中，直到其替代品通过检查。`, "寻找更高品质"))) return;
  const failed = "Soulcold 无法对这些歌曲进行排队。再试一次。";
  let response;
  try {
    response = await lossyFetch('/api/admin/upgrades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        songs: songs.map(row => ({
          navidromeId: row.id, title: row.title, artist: row.artist, album: row.album, suffix: row.suffix, attemptKey: row.attemptKey,
        })),
      }),
    });
    if (!response.ok) throw await failure(response, failed);
  } catch (error) {
    toast(failureWords(error, failed), 'error');
    return;
  }
  const body = await response.json().catch(() => ({}));
  toast(`寻找更高质量的 ${lossySongs(body.queued)}.${body.refused ? ` ${body.refused}` : ''}`);
  lossy.picked.clear();
  lossy.note = '';
  await loadUpgrades();
});

document.getElementById('lossy-cancel')?.addEventListener('click', async () => {
  const ids = (lossy.view?.jobs || []).filter(job => ['queued', 'waiting'].includes(job.state)).map(job => job.id);
  if (!ids.length) return;
  const failed = "Soulcold无法收回这些歌曲。再试一次。";
  let response;
  try {
    response = await lossyFetch('/api/admin/upgrades/cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
    });
    if (!response.ok) throw await failure(response, failed);
  } catch (error) {
    toast(failureWords(error, failed), 'error');
    return;
  }
  const body = await response.json().catch(() => ({}));
  toast(`收回${body.cancelled}${body.cancelled === 1 ? 'song' : 'songs'}。`);
  for (const row of lossy.rows) if (ids.includes(row.id)) row.job = null;
  await loadUpgrades();
});

document.getElementById('lossy-clear')?.addEventListener('click', async () => {
  const failed = "Soulcold无法清除已完成的歌曲。再试一次。";
  try {
    const response = await lossyFetch('/api/admin/upgrades/clear', { method: 'POST' });
    if (!response.ok) throw await failure(response, failed);
  } catch (error) {
    toast(failureWords(error, failed), 'error');
    return;
  }
  for (const row of lossy.rows) if (row.job && !isOpenJob(row.job)) row.job = null;
  await loadUpgrades();
});

// ────────────────────────────────────────────────────────────────
// Updates: whether a newer release is out, and Update now through the host helper
// ────────────────────────────────────────────────────────────────
// Octo asks GitHub for its releases; the host helper (scripts/updater) does the update when
// asked through a file in the config folder. Without the helper this card shows the command.
let updateInfo = null;
let updateRequestId = null;
let updatePollTimer = null;
let updateOutageSince = null;
const UPDATE_RUNNING = ['accepted', 'fetching', 'building', 'restarting'];
const UPDATE_STEPS = [
  ['accepted', "交给更新助手"],
  ['fetching', "获取新版本"],
  ['building', "准备新版本"],
  ['restarting', "重启 Soulcold"],
];
const UPDATE_LATER_KEY = 'octo.update.later';

function updateLater() {
  try { return localStorage.getItem(UPDATE_LATER_KEY); } catch { return null; }
}

// Release notes are Markdown from GitHub. Everything is escaped first; then only headings,
// lists, bold, inline code, rules and links to github.com come back as markup.
function renderNotes(markdown) {
  const text = String(markdown ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r/g, '');
  const inline = s => escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https:\/\/github\.com\/[^)\s]+)\)/g, "<a href=\"$2\" target=\"_blank\" rel=\"noopener noreferrer\">$1</a>")
    // A link anywhere else keeps its words and loses the address.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`); para = []; };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map(item => `<li>${inline(item)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushPara(); flushList(); continue; }
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) { flushPara(); flushList(); out.push(`<h4>${inline(m[1])}</h4>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); continue; }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (list && list.tag !== tag && !/^\s/.test(line)) flushList();
      if (!list) list = { tag, items: [] };
      list.items.push((bullet || numbered)[1]);
      continue;
    }
    // An indented line under a list item continues it.
    if (list && /^\s/.test(line)) { list.items[list.items.length - 1] += ` ${line.trim()}`; continue; }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return out.join('');
}

function showReleaseNotes() {
  const info = updateInfo;
  const releases = info?.newer?.length ? info.newer : (info?.latest ? [info.latest] : []);
  if (!releases.length) return;
  const modal = document.getElementById('notes-modal');
  document.getElementById('notes-title').textContent = releases.length > 1
    ? `最近 ${releases.length} 个版本的更新内容` : `${releases[0].tag} 的更新内容`;
  document.getElementById('notes-body').innerHTML = releases.map(release => {
    const when = release.publishedUtc ? new Date(release.publishedUtc).toLocaleDateString() : '';
    const notes = renderNotes(release.notes) || "<p>此版本没有更新说明。</p>";
    return `<section class="notes-release"><h3>${escapeHtml(release.name || release.tag)}${when ? ` <span class="notes-date">${escapeHtml(when)}</span>` : ''}</h3>${notes}</section>`;
  }).join('');
  const link = document.getElementById('notes-link');
  const url = releases[0].url || '';
  link.hidden = !url.startsWith('https://github.com/');
  if (!link.hidden) link.href = url;
  const opener = document.activeElement;
  const app = document.querySelector('.app');
  if (app) app.inert = true;
  modal.hidden = false;
  const closeBtn = document.getElementById('notes-close');
  closeBtn.focus();
  const close = () => {
    modal.hidden = true;
    if (app) app.inert = false;
    closeBtn.removeEventListener('click', close);
    modal.removeEventListener('keydown', onKey);
    modal.removeEventListener('mousedown', onBackdrop);
    if (opener && typeof opener.focus === 'function') opener.focus();
  };
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') {
      const stops = Array.from(modal.querySelectorAll('a[href], button')).filter(el => !el.hidden && el.offsetParent !== null);
      const head = stops[0];
      const tail = stops[stops.length - 1];
      if (e.shiftKey && document.activeElement === head) { e.preventDefault(); tail.focus(); }
      else if (!e.shiftKey && document.activeElement === tail) { e.preventDefault(); head.focus(); }
    }
  };
  const onBackdrop = e => { if (e.target === modal) close(); };
  closeBtn.addEventListener('click', close);
  modal.addEventListener('keydown', onKey);
  modal.addEventListener('mousedown', onBackdrop);
}

function updateRunActive(info = updateInfo) {
  return !!info && (info.pending || (!!info.run && UPDATE_RUNNING.includes(info.run.state)));
}

// Update now needs a helper on the host, and not one from 2026.10.05 or earlier. Octo run from
// a release's Linux files is never updated by one.
function updateHelperReady(info = updateInfo) {
  return !!info?.helper?.installed && !info.helper.outdated && info.install !== 'native';
}

// Opens About with the update card in view and the keyboard on it, from any page,
// About included. The card's edge lights up for a moment so the eye finds it.
function showUpdateCard() {
  const card = document.getElementById('update-card');
  if (!card) return;
  if (!card.closest('section[data-pane]')?.classList.contains('active')) openTab('about');
  card.focus({ preventScroll: true });
  card.classList.remove('is-pointed');
  void card.offsetWidth;
  card.classList.add('is-pointed');
  requestAnimationFrame(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    card.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
  });
}
document.getElementById('update-card')?.addEventListener('animationend', event => {
  if (event.target === event.currentTarget) event.currentTarget.classList.remove('is-pointed');
});

// A long path breaks once, at the slash nearest its middle, so neither part is a stub.
function pathParts(word) {
  const cuts = [...word.matchAll(/[^/]\/(?=[^/])/g)].map(m => m.index + 2);
  if (!cuts.length) return [word];
  const mid = word.length / 2;
  const at = cuts.reduce((best, cut) => (Math.abs(cut - mid) < Math.abs(best - mid) ? cut : best));
  return [word.slice(0, at), word.slice(at)];
}

// Code words break only at a space, or after a slash inside a long path; a short command stays whole.
function codeBreaks(text) {
  const html = escapeHtml(text);
  if (html.length <= 24) return `<span class="nobr">${html}</span>`;
  return html.split(' ').map(word => (word.length > 24 ? pathParts(word) : [word])
    .map(part => `<span class="nobr">${part}</span>`).join('<wbr>')).join(' ');
}

// The update card's words for Soulcold run from a release's Linux files: Soulcold's full install
// bundle (vX.Y.Z releases) or upstream Octo's dated files. Escaped HTML, the steps, the same
// steps as one command, and what stays.
function nativeUpdateSteps(native, latest) {
  const tag = escapeHtml(latest?.tag || "新版本");
  const code = text => `<code>${codeBreaks(text)}</code>`;
  const release = latest?.url
    ? `<a href="${escapeHtml(latest.url)}" target="_blank" rel="noopener">发布页</a>`
    : "发布页";
  const heading = `这个 Soulcold 以原生方式运行（未使用 Docker），位置是${code(native.dir)}。`;
  if (native.windows) {
    const version = (latest?.tag || '').replace(/^v/, '');
    const zip = version
      ? `soulcold-${version}-windows-x64-portable.zip`
      : 'soulcold-<版本>-windows-x64-portable.zip';
    return {
      where: `${heading}要升级到 ${tag}，请从${release}下载新的 Windows 绿色包 ${code(zip)}。`,
      items: [
        '解压新的绿色包，先关掉正在运行的 Soulcold。',
        `把新的 ${code('octo.exe')}、${code('wwwroot')}、${code('Assets')} 和 ${code('data')} 复制到 ${code(native.dir)}，覆盖旧文件。`,
        `保留原来的 ${code('config')}、${code('music')} 和 ${code('tools')} 目录，再双击包里的 ${code('start.cmd')}。`,
      ],
      command: null,
      fine: `${native.keeps ? `设置和曲库保留在 ${code(native.keeps)} 等原位置。` : ''}升级不会改动账号和曲库数据。`,
    };
  }
  if (!native.command) {
    return {
      where: `${heading}当前版本没有适用于 ${escapeHtml(native.cpu)} 的发布包，请按当初安装它的方式升级。`,
      items: [],
      command: null,
      fine: '',
    };
  }
  const cpu = { amd64: 'x86-64', arm64: 'ARM64' }[native.arch] || native.arch;
  if (native.bundle) {
    const [bundle] = native.files || [];
    return {
      where: `${heading}要升级到 ${tag}，请在这台服务器上以 root 身份执行：`,
      items: [
        `从${release}下载适用于 ${escapeHtml(cpu)} 的完整安装包 ${code(bundle || '')}。`,
        `解压安装包，然后在包内执行 ${code('sha256sum -c SHA256SUMS')} 校验文件。`,
        `执行包内的 ${code('bash ./install-soulcold.sh <主程序包>')}；安装脚本会保留现有设置和曲库，并更新 Soulcold、yt-dlp shim 与 slskd。`,
      ],
      command: native.command,
      fine: `${native.keeps ? `设置和曲库保留在 ${code(native.keeps)} 等原位置。 ` : ''}升级成功后脚本会自动重启服务。`,
    };
  }
  const [octoFile, shimFile, sums] = native.files;
  return {
    where: `${heading}要升级到 ${tag}，请在这台服务器上以 root 身份执行：`,
    items: [
      `从${release}下载适用于 ${escapeHtml(cpu)} 的 ${code(octoFile)}、${code(shimFile)} 和 ${code(sums)}。`,
      `校验这些文件：${code(`sha256sum -c --ignore-missing ${sums}`)}。`,
      `用新的程序目录替换 ${code(native.dir)}（旧目录会保留为 ${code(`${native.dir}.previous`)}），并把 shim 的 Python 文件与 ${code('requirements.txt')} 更新到 ${code(native.shimDir)}，然后重新安装依赖。`,
      `写入 Soulcold 的内存设置文件 ${code('/etc/systemd/system/octo.service.d/memory.conf')}，然后执行 ${code('systemctl daemon-reload')}。`,
      `重启两个服务：${code('systemctl restart octo-yt-dlp-shim octo')}。`,
    ],
    command: native.command,
    fine: `${native.keeps ? `设置和曲库保留在 ${code(native.keeps)} 等原位置。 ` : ''}命令假定 shim 位于 ${code(native.shimDir)}；如果实际路径不同，请在命令中修改。`,
  };
}

function setUpdateDot(state) {
  const dot = document.getElementById('update-dot');
  if (dot) dot.className = `status-dot ${state}`;
}

function renderUpdate() {
  const info = updateInfo;
  if (!info) return;
  const byId = id => document.getElementById(id);
  const latest = info.latest;
  const helper = info.helper?.installed;
  const active = updateRunActive();
  const run = info.run;
  const ours = !!run && !!updateRequestId && run.id === updateRequestId;

  // The last check's failure in words a person can act on, or '' when it worked.
  const checkProblem = info.error ? serverWords(info, "无法检查更新。稍后再试一次。") : ''; // error-words: a presence test; the words come from serverWords
  const joinWords = (left, right) => {
    if (!left) return right;
    if (!right) return left;
    return /[。！？.!?]$/.test(left) ? `${left}${right}` : `${left} ${right}`;
  };
  let line;
  if (!info.enabled && !info.askedByHand) line = "自动检查已关闭。点“检查更新”可手动查询一次。";
  else if (active) line = `正在更新至 ${run?.tag || latest?.tag || "最新版本"}...`;
  else if (info.updateAvailable) {
    // The version this server runs is the panel's heading, so the line names only the new one.
    const behind = info.newer.length > 1 ? `，共有 ${info.newer.length} 个版本比当前版本新` : '';
    line = `Soulcold ${latest.tag} 已发布${behind}。`;
  } else if (latest) {
    const checked = info.checkedUtc ? `（上次检查：${relTime(info.checkedUtc)}）` : '';
    line = info.standing === 'ahead'
      ? `已是最新：当前版本比最新发布 ${latest.tag} 还新${checked}。`
      : info.standing === 'current' ? `已是最新${checked}。`
        : `最新发布是 ${latest.tag}${checked}。当前版本号 ${info.running || "未知"} 无法比较，因此不会提示更新。`;
  } else line = checkProblem ? '' : "尚未检查更新。";
  if (checkProblem && (info.enabled || info.askedByHand)) line = joinWords(line, checkProblem).trim();
  // With checks off the line says what Check for updates found, then that checks are off.
  if (!info.enabled && info.askedByHand) line = joinWords(line, "自动检查仍为关闭状态。").trim();
  byId('update-line').textContent = line;
  // The dot beside it: green when current, the accent when a release waits, amber when the check
  // failed, a pulse while updating, and hollow when checks are off and nobody has checked by hand,
  // or nothing is known yet.
  setUpdateDot(!info.enabled && !info.askedByHand ? 'off'
    : active ? 'pending'
      : info.updateAvailable ? 'new'
        : checkProblem ? 'warn'
          : latest && (info.standing === 'current' || info.standing === 'ahead') ? 'ok' : 'off');

  // A helper from 2026.10.05 or earlier would restart the same Octo and call it an update, so it
  // gets reinstalled first. An update reinstalls it as its last step; this shows when that failed.
  const helperOld = !!helper && !!info.helper?.outdated;
  // Octo run from a release's Linux files has no helper: its owner replaces the files.
  const native = info.install === 'native' ? info.native : null;
  byId('update-now').hidden = !(info.updateAvailable && updateHelperReady(info) && !active);
  const old = byId('update-helper-old');
  old.hidden = !helperOld || active || !!native;
  if (!old.hidden) {
    byId('update-helper-old-where').textContent = info.helper?.dir || "你的 Soulcold 文件夹";
    byId('update-reinstall-command').innerHTML = codeBreaks(info.reinstallCommand || 'scripts/updater/install-updater.sh');
  }
  byId('update-notes').hidden = !latest;
  // Check for updates works with automatic checks off too: it looks once.
  byId('update-check').hidden = active;
  byId('update-check').disabled = active;

  // The steps, while a run is under way or just after one this page started.
  const steps = byId('update-steps');
  const log = byId('update-log');
  const showSteps = active || ours;
  steps.hidden = !showSteps;
  log.hidden = true;
  if (showSteps) {
    const state = updateOutageSince ? 'restarting' : (info.pending ? 'accepted' : run?.state);
    const at = UPDATE_STEPS.findIndex(([key]) => key === state);
    if (state === 'failed') {
      steps.innerHTML = `<li class="is-failed">${escapeHtml(run.error || "更新失败。")}</li>`;
      if (run.log?.length) { log.textContent = run.log.join('\n'); log.hidden = false; }
    } else if (state === 'done') {
      steps.innerHTML = `<li class="is-done">${escapeHtml(run.step || `Soulcold 现在运行 ${run.tag}`)}</li>`;
    } else {
      steps.innerHTML = UPDATE_STEPS.map(([key, label], i) => {
        const cls = at < 0 ? '' : i < at ? 'is-done' : i === at ? 'is-current' : '';
        const words = i === at && run?.step && !info.pending && !updateOutageSince ? run.step : label;
        return `<li class="${cls}">${escapeHtml(words)}</li>`;
      }).join('');
    }
  } else if (run && run.state === 'failed') {
    // A failed run is worth seeing, even on a page that did not start it.
    steps.hidden = false;
    steps.innerHTML = `<li class="is-failed">上次升级到 ${escapeHtml(run.tag || "新版本")} 失败：${escapeHtml(run.error || "未给出原因")}</li>`;
    if (run.log?.length) { log.textContent = run.log.join('\n'); log.hidden = false; }
  }

  // The command, when there is no helper or it did not answer.
  const manual = byId('update-manual');
  const unanswered = !!info.unanswered && info.unanswered === updateRequestId;
  manual.hidden = !(info.updateAvailable && !active && (native || !helper || unanswered || helperOld));
  const command = byId('update-command');
  if (!manual.hidden && native) {
    const steps = nativeUpdateSteps(native, latest);
    byId('update-manual-where').innerHTML = steps.where;
    const list = byId('update-native-steps');
    list.innerHTML = steps.items.map(item => `<li>${item}</li>`).join('');
    list.hidden = !steps.items.length;
    byId('update-native-all').hidden = !steps.command;
    byId('update-command-row').hidden = !steps.command;
    command.textContent = steps.command || '';
    command.classList.add('is-script');
    requestAnimationFrame(() => updateCommandFade(command));
    byId('update-image-line').hidden = true;
    byId('update-helper-hint').hidden = true;
    const fine = byId('update-native-fine');
    fine.innerHTML = steps.fine;
    fine.hidden = !steps.fine;
  } else if (!manual.hidden) {
    byId('update-native-steps').hidden = true;
    byId('update-native-all').hidden = true;
    byId('update-native-fine').hidden = true;
    byId('update-command-row').hidden = false;
    command.classList.remove('is-script');
    const where = info.helper?.dir ? `在${info.helper.dir}` : "在你的 Soulcold 文件夹中";
    const image = info.helper?.mode === 'image';
    byId('update-manual-where').textContent = unanswered
      ? `主机上的更新助手没有响应，当前没有做任何改动。要手动更新，请在${where}运行：`
      : helperOld ? `也可以手动更新，请在${where}运行：`
        : image ? `要更新，请先在 .env 中设置 OCTO_IMAGE_TAG=latest（如果尚未设置），然后在${where}运行：`
          : `要更新，请在${where}运行：`;
    command.innerHTML = codeBreaks(image ? info.imageCommand : info.command);
    byId('update-image-line').hidden = image;
    byId('update-image-command').innerHTML = codeBreaks(info.imageCommand);
    byId('update-helper-hint').hidden = !!helper;
  }

  // The banner on every page, and the dot on About.
  const banner = byId('update-banner');
  banner.hidden = !(info.updateAvailable && !active && updateLater() !== latest?.tag);
  if (!banner.hidden) {
    byId('update-banner-text').textContent = `Soulcold ${latest.tag} 已发布，你正在运行 ${info.running}。`;
    // Without a helper that takes the update, the About page shows a command to run instead.
    byId('update-banner-go').textContent = updateHelperReady(info) ? '更新' : "如何更新";
  }
  const about = document.querySelector('.sidebar-nav-item[data-tab="about"]');
  let flag = about?.querySelector('.nav-flag');
  if (about && info.updateAvailable && !flag) {
    flag = document.createElement('span');
    flag.className = 'nav-flag nav-flag-update';
    flag.innerHTML = "<span class=\"visually-hidden\">（有更新）</span>";
    about.appendChild(flag);
  } else if (flag && !info.updateAvailable) flag.remove();

  if (active && !updatePollTimer) pollUpdate();
}

async function loadUpdate({ check = false } = {}) {
  try {
    const response = check
      ? await api('/api/admin/update/check', { method: 'POST' })
      : await api('/api/admin/update', { cache: 'no-store' });
    if (!response.ok) throw await failure(response, 'update');
    updateInfo = await response.json();
  } catch {
    if (!updateInfo) {
      document.getElementById('update-line').textContent = "无法向 Soulcold 查询新版本信息。";
      setUpdateDot('warn');
    }
    return;
  }
  updatePageRunning ??= updateInfo.running;
  welcomeFinishedUpdate();
  renderUpdate();
}

// The version this page's own code came with. Once Octo runs another, the page is reloaded so
// the dashboard is the new release's too.
let updatePageRunning = null;
let updatePollBusy = false;
const UPDATE_FINISHED_KEY = 'octo.update.finished';

// After the reload that follows an update: the card shows the finished run, and a toast says so.
function welcomeFinishedUpdate() {
  let finished = null;
  try {
    finished = JSON.parse(sessionStorage.getItem(UPDATE_FINISHED_KEY) || 'null');
    sessionStorage.removeItem(UPDATE_FINISHED_KEY);
  } catch { /* nothing to welcome */ }
  if (!finished || finished.tag !== updateInfo?.running) return;
  updateRequestId = finished.id ?? null;
  toast(`Soulcold 现在运行 ${updateInfo.running}。`, 'ok');
  // The helper reinstalls itself just after Octo is back, so its version is read again.
  setTimeout(() => loadUpdate(), 15_000);
}

// Every 2 seconds while a run is under way. Octo is down while it restarts, so failed polls
// read as "Restarting" for up to 15 minutes before the page gives up. Each ask gives up after
// 5 seconds: a kept-alive connection to the container that was replaced can hang without ever
// failing, and the next ask then goes out on a new one.
function pollUpdate(delay = 2000) {
  clearTimeout(updatePollTimer);
  updatePollTimer = setTimeout(pollUpdateNow, delay);
}

async function pollUpdateNow() {
  updatePollBusy = true;
  try {
    const response = await api('/api/admin/update', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw await failure(response, 'update');
    updateInfo = await response.json();
    updateOutageSince = null;
  } catch {
    updatePollBusy = false;
    updateOutageSince ??= Date.now();
    if (Date.now() - updateOutageSince > 15 * 60_000) {
      updatePollTimer = null;
      updateOutageSince = null;
      document.getElementById('update-line').textContent = "Soulcold 更新后尚未恢复运行。主机上的“docker compose logs octo”会说明原因。";
      setUpdateDot('bad');
      return;
    }
    renderUpdate();
    pollUpdate();
    return;
  }
  updatePollBusy = false;
  updatePollTimer = null;
  const run = updateInfo.run;
  if (run?.state === 'done' && updatePageRunning && updateInfo.running !== updatePageRunning) {
    try {
      sessionStorage.setItem(UPDATE_FINISHED_KEY, JSON.stringify({ id: run.id, tag: updateInfo.running }));
    } catch { /* the reload still shows the new version */ }
    location.reload();
    return;
  }
  renderUpdate();
  if (updateRunActive()) { pollUpdate(); return; }
  if (run?.state === 'failed' && run.id === updateRequestId) {
    toast("更新失败，Soulcold 仍在运行旧版本。", 'error');
  } else if (updateRequestId && updateInfo.unanswered === updateRequestId) {
    toast("更新助手没有响应；所需命令在“关于”页面。", 'error');
  }
}

// A tab in the background has its timers slowed down; coming back asks at once.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && updatePollTimer && !updatePollBusy) pollUpdate(0);
});

document.getElementById('update-check')?.addEventListener('click', async event => {
  const btn = event.currentTarget;
  btn.disabled = true;
  await loadUpdate({ check: true });
  btn.disabled = updateRunActive();
});

async function startUpdate() {
  const tag = updateInfo?.latest?.tag;
  if (!tag) return;
  const unsavedCards = document.querySelectorAll('form.unsaved').length;
  const unsavedNote = unsavedCards
    ? `

有 ${unsavedCards} 处未保存的更改；重启后会丢失。`
    : '';
  if (!(await askConfirm(`更新到 ${tag}？`,
    `Soulcold 将获取 ${tag}、准备新版本并重启。通过 Soulcold 播放会中断一两分钟；如果准备失败，当前版本不会改变。${unsavedNote}`,
    "立即更新"))) return;
  let response;
  try {
    response = await api('/api/admin/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag }),
    });
    if (!response.ok) throw await failure(response, "Soulcold 无法开始更新。请重试。");
  } catch (error) {
    const words = failureWords(error, "Soulcold 无法开始更新。请重试。");
    if (words) toast(words, 'error');
    await loadUpdate();
    return;
  }
  const body = await response.json().catch(() => ({}));
  updateRequestId = body.id;
  updateInfo = { ...updateInfo, pending: true, pendingId: body.id };
  renderUpdate();
}

document.getElementById('update-now')?.addEventListener('click', startUpdate);
// The banner's button goes to the update card, and starts Update now when the helper can take it.
document.getElementById('update-banner-go')?.addEventListener('click', () => {
  showUpdateCard();
  if (updateHelperReady() && updateInfo?.updateAvailable && !updateRunActive()) startUpdate();
});

document.getElementById('update-notes')?.addEventListener('click', showReleaseNotes);
document.getElementById('update-banner-notes')?.addEventListener('click', showReleaseNotes);
document.getElementById('update-banner-later')?.addEventListener('click', () => {
  try { localStorage.setItem(UPDATE_LATER_KEY, updateInfo?.latest?.tag ?? ''); } catch { /* the banner comes back next visit */ }
  document.getElementById('update-banner').hidden = true;
});
async function copyCommand(id) {
  const text = document.getElementById(id).textContent;
  try { await navigator.clipboard.writeText(text); toast("命令已复制。", 'ok'); }
  catch { await askDialog({ title: "复制命令", confirm: '完成', cancel: null, input: { value: text, readOnly: true } }); }
}
document.getElementById('update-copy')?.addEventListener('click', () => copyCommand('update-command'));
document.getElementById('update-reinstall-copy')?.addEventListener('click', () => copyCommand('update-reinstall-command'));

// ────────────────────────────────────────────────────────────────
// Soulseek: Open slskd, and the Sharing card
// ────────────────────────────────────────────────────────────────
// The browser only ever gets slskd's address. slskd asks for its own sign-in, so the login Octo
// uses for slskd stays on the server.
function safeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

function slskdWebUrl() {
  const own = safeHttpUrl(currentSettings?.Soulseek?.WebUrl);
  if (own) return own;
  const base = safeHttpUrl(currentSettings?.Soulseek?.BaseUrl);
  const port = base ? (new URL(base).port || '5030') : '5030';
  if (base) {
    // An address or a dotted name is somewhere this browser can go too. "slskd" is a name only
    // Docker's network knows, and localhost would be this browser's own machine.
    const host = new URL(base).hostname;
    const local = host === 'localhost' || host.startsWith('127.') || host === '[::1]';
    if (!local && (host.includes('.') || host.startsWith('['))) return base;
  }
  return `http://${location.hostname}:${port}/`;
}

function renderSlskdOpen() {
  const open = document.getElementById('slskd-open');
  if (open) open.href = slskdWebUrl();
}

// Smallest file is typed in megabytes while the setting stays in bytes. Only typing in the
// megabytes box writes the bytes field, so showing 4.8 for 5,000,000 bytes never changes them.
const mbFromBytes = bytes => String(Math.round(bytes / 104857.6) / 10);
const bytesFromMb = text => {
  if (String(text ?? '').trim() === '') return '';
  const mb = Number(text);
  return Number.isFinite(mb) && mb >= 0 ? String(Math.round(mb * 1048576)) : '';
};

function syncMinSizeMb() {
  const bytes = document.querySelector('[name="Soulseek.MinFileSizeBytes"]');
  const mb = document.getElementById('f-slskd-minsize-mb');
  if (!bytes || !mb) return;
  mb.value = bytes.value === '' ? '' : mbFromBytes(Number(bytes.value));
}

document.getElementById('f-slskd-minsize-mb')?.addEventListener('input', event => {
  const bytes = document.querySelector('[name="Soulseek.MinFileSizeBytes"]');
  if (bytes) bytes.value = bytesFromMb(event.currentTarget.value);
});

const shareSize = bytes => {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
};
const sharePlural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
// "day", "3 hours", "90 minutes": the plainest whole unit.
const shareEvery = minutes => {
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return n === 1 ? unit : sharePlural(n, unit);
};

function sharePortText(port) {
  const when = port?.checkedAt ? `，经过测试 ${new Date(port.checkedAt).toLocaleString()}` : '';
  const number = port?.port ?? 'unknown';
  switch (port?.state) {
    case 'Open': return `${number}，开放：其他人可以连接${when}`;
    case 'Closed': return `${number}，已关闭：其他人无法连接${when}`;
    case 'Off': return `${number}，未测试（端口检查关闭）`;
    default: return `${number}, ${port?.error ? `不知道。 ${port.error}` : "尚未测试"}`;
  }
}

let shareScanTimer = null;

// Switches a control in the Sharing card off or on from what Soulseek reported. A hold from Use
// Soulseek belongs to the dependents code, so a held control is never switched back on here.
function shareControlOff(el, off) {
  if (!el) return;
  if (!off && el.closest('.is-held')) return;
  el.toggleAttribute('disabled', !!off);
}

// Says Octo cannot reach Soulseek, with Connection as a link to the address field. While Use
// Soulseek is off in the saved settings, "cannot reach" only means it is off, which the held line
// of the Sharing card already says, so nothing is drawn.
function showShareUnreachable(line) {
  if (currentSettings?.Soulseek?.Enabled === false) {
    line.textContent = '';
    return;
  }
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'link-button';
  link.textContent = 'Connection';
  link.addEventListener('click', () => {
    const field = document.getElementById('f-slskd-url');
    field?.scrollIntoView({ block: 'center' });
    field?.focus();
  });
  line.replaceChildren("Soulcold 无法到达 Soulseek。测试地址并登录 ", link, '.');
}

function renderSharing(report) {
  const line = document.getElementById('share-line');
  const facts = document.getElementById('share-facts');
  const warnings = document.getElementById('share-warnings');
  if (!line || !facts || !warnings) return;

  const shared = (report.folders || []).filter(folder => !folder.excluded);
  const choice = report.switch || {};
  const toggle = document.getElementById('share-switch');
  if (toggle && !inlineBusy('share')) {
    toggle.checked = !!choice.on;
    shareControlOff(toggle, !report.reachable);
  }
  const outside = choice.control === 'Outside' ? " 你的共享文件夹设置在 slskd.yml 中的 Soulcold 外部，因此上面的开关处于一边。" : '';
  if (!report.reachable) showShareUnreachable(line);
  else if (shared.length === 0 && !choice.on && choice.control !== 'Outside')
    line.textContent = "分享已关闭，因此曲库中的任何内容都不会被分享。Soulseek 上很多人更愿意向分享者发送文件，所以开启分享也有助于你自己下载。";
  else if (shared.length === 0) line.textContent = `你还没有分享任何内容。${outside}`;
  else {
    let text = report.files == null ? 'Sharing.'
      : `在 ${sharePlural(report.directories ?? 0, 'folder')} 中共享 ${sharePlural(report.files, 'file')}。`;
    if (report.scanning) text += ` Soulseek 正在读取你的文件夹${report.scanProgress != null ? ` (${Math.round(report.scanProgress * 100)}%)` : ''}。`;
    if (report.networkFiles != null && report.files != null && report.networkFiles !== report.files && !report.scanning)
      text += ` Soulseek 已为你记录了 ${sharePlural(report.networkFiles, 'file')}。`;
    line.textContent = text + outside;
  }

  const rows = [];
  if (report.reachable) {
    const folderText = folder => `${folder.alias || folder.path}${folder.alias && folder.path ? ` (${folder.path})` : ''}${folder.files != null ? `, ${sharePlural(folder.files, 'file')}` : ''}`;
    rows.push(['Shared', shared.length ? shared.map(folderText).join('; ') : 'nothing']);
    const kept = (report.folders || []).filter(folder => folder.excluded);
    if (kept.length) rows.push(["被拒之门外", kept.map(folder => folder.path).join('; ')]);
    const up = report.uploads;
    rows.push(["正在上传", `${up.sending.toLocaleString()} 正在发送，${up.waiting.toLocaleString()} 正在等待`]);
    rows.push(["过去 7 天", up.files
      ? `${sharePlural(up.files, 'file')}、${shareSize(up.bytes)}、至 ${sharePlural(up.people, 'person', 'people')}${up.failed ? `; ${up.failed.toLocaleString()} failed` : ''}`
      : `你没有下载任何内容${up.failed ? `; ${up.failed.toLocaleString()} failed` : ''}`]);
    if (up.lastUploadAt) rows.push(["最后上传", new Date(up.lastUploadAt).toLocaleString()]);
    const slots = report.uploadSlots != null ? `一次${report.uploadSlots.toLocaleString()}` : "未知";
    const speed = report.uploadSpeedLimitKiB != null ? `总共 ${report.uploadSpeedLimitKiB.toLocaleString()} KiB/s` : "没有速度限制";
    rows.push(["上传限制", `${slots}, ${speed}`]);
    rows.push(['Rescans', report.rescanMinutes
      ? `每${shareEvery(report.rescanMinutes)}`
      : "当 Soulseek 启动时，或按重新扫描时"]);
    rows.push(["监听端口", sharePortText(report.port)]);
  }
  facts.innerHTML = rows.map(([term, value]) => `<div><dt>${esc(term)}</dt><dd>${esc(value)}</dd></div>`).join('');
  facts.hidden = rows.length === 0;

  const list = report.warnings || [];
  warnings.innerHTML = list.map(warning => `<div class="notice notice-warn" role="status">${esc(warning.text)}</div>`).join('');
  warnings.hidden = list.length === 0;

  shareControlOff(document.getElementById('share-rescan'), !report.reachable || shared.length === 0 || report.scanning);

  // While slskd looks through the folders, look again every few seconds until the count settles.
  clearTimeout(shareScanTimer);
  if (report.scanning && document.querySelector('[data-pane="soulseek"].active'))
    shareScanTimer = setTimeout(() => loadSharing(), 4000);
  shareControlOff(document.getElementById('share-test-port'), !report.reachable || report.port?.state === 'Off' || report.listenPort == null);
}

const SHARING_CHECK_FAILED = "无法检查共享。稍后再试一次。";

async function loadSharing({ testPort = false } = {}) {
  const line = document.getElementById('share-line');
  if (!line) return null;
  try {
    const r = testPort
      ? await api('/api/admin/soulseek/sharing/test-port', { method: 'POST' })
      : await api('/api/admin/soulseek/sharing', { cache: 'no-store' });
    if (!r.ok) throw await failure(r, SHARING_CHECK_FAILED);
    const report = await r.json();
    renderSharing(report);
    return report;
  } catch (e) {
    line.textContent = failureWords(e, SHARING_CHECK_FAILED);
    return null;
  }
}

document.getElementById('share-refresh')?.addEventListener('click', () => loadSharing());
const SHARE_SAVE_FAILED = "没有保存。稍后再试一次。";

// The share switch saves as soon as it changes, one run at a time under the key `share`: the
// run sends the state the person ended on, and a refusal puts the switch back.
document.getElementById('share-switch')?.addEventListener('change', event => {
  const toggle = event.currentTarget;
  const want = toggle.checked;
  const line = document.getElementById('share-line');
  note(line, want ? "正在开启共享..." : "正在关闭共享...", 'busy');
  saveInline('share', {
    was: !want,
    want,
    row: toggle.closest('.set-row'),
    save: async state => {
      const r = await api('/api/admin/soulseek/sharing/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ on: state }),
      });
      if (!r.ok) throw await failure(r, SHARE_SAVE_FAILED);
      const body = await r.json().catch(() => ({}));
      renderSharing(body);
      if (body.switch?.problem) note(line, "已保存，但Soulseek没有接受。请参阅下面的注释。", 'error');
      else note(line, state ? "共享已开启。 Soulseek 正在阅读你的曲库。" : "共享已关闭。没有什么是共享的。", 'ok');
    },
    restore: state => {
      toggle.checked = state;
      note(line, '');
    },
  });
});

// The port check saves as soon as it changes, under the key `port-check`, and the sharing report
// is read again once a save went through, so its port line follows the switch.
document.getElementById('f-port-check')?.addEventListener('change', event => {
  const box = event.currentTarget;
  const want = box.checked;
  saveInline('port-check', {
    was: !want,
    want,
    row: box.closest('.set-row'),
    save: async state => {
      const r = await api('/api/admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Soulseek: { CheckListenPort: state } }),
      });
      if (!r.ok) throw await failure(r, SHARE_SAVE_FAILED);
      if (currentSettings) currentSettings.Soulseek = { ...(currentSettings.Soulseek || {}), CheckListenPort: state };
    },
    restore: state => { box.checked = state; },
    after: loadSharing,
  });
});
document.getElementById('share-test-port')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  note(button, "询问Soulseek的端口测试...", 'busy');
  const report = await loadSharing({ testPort: true });
  const state = report?.port?.state;
  if (state === 'Open') note(button, "打开。其他人可以与你联系。", 'ok');
  else if (state === 'Closed') note(button, "关闭。请参阅下面的注释。", 'error');
  else note(button, report?.port?.error || "端口测试没有答案。", 'info');
});
document.getElementById('share-rescan')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  const r = await api('/api/admin/soulseek/sharing/rescan', { method: 'POST' }).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  if (r?.ok) note(button, "Soulseek 正在读取你的共享文件夹。一个大曲库需要一段时间。", 'ok');
  else note(button, serverWords(body, "无法开始重新扫描。稍后再试一次。"), 'error');
  setTimeout(() => loadSharing(), 2000);
});

// ────────────────────────────────────────────────────────────────
// Import: where a person's music is now (a service, a file or a pasted list), the way to bring it
// from there, what the library has of each list, playlists kept in Navidrome, and the trickle
// that fetches the rest
// ────────────────────────────────────────────────────────────────
const imp = { view: null, user: null, open: null, detail: null, picked: new Set(), timer: null, services: null, choice: null, busy: false, people: null, forUser: null };
const impEl = id => document.getElementById(id);
const impStateWords = {
  have: "在你的曲库里", missing: "尚未在此服务器上", queued: 'Waiting', downloading: 'Fetching',
  done: 'Kept', notFound: "未找到副本", skipped: 'Skipped',
};
const impStateTone = { have: 'good', done: 'good', missing: 'state', queued: 'state', downloading: 'state', notFound: 'warn', skipped: 'warn' };
const impSourceWords = { spotifyLiked: 'Spotify', spotifyPlaylist: 'Spotify', link: "Spotify 链接", file: 'File' };
// Services with a badge in the sprite; any other one the server lists gets a plain note glyph.
const IMP_BADGES = new Set(['spotify', 'apple-music', 'youtube-music', 'amazon-music', 'tidal', 'deezer', 'qobuz', 'soundcloud', 'pandora', 'youtube', 'yandex-music']);
// Two ways in that are not a service, after the services.
const IMP_OTHER = [
  { id: 'file', name: "另一个文件", glyph: 'i-file-arrow-up' },
  { id: 'paste', name: "粘贴列表", glyph: 'i-clipboard-text' },
];
// The services whose public lists can also come in by a link, and the words of the link box.
const IMP_LINK_WAYS = {
  spotify: {
    title: "或者公共播放列表或专辑",
    desc: "在 Spotify 上分享，然后复制链接。无需登录，Soulcold 可以读取其中的每首歌曲。私人播放列表以文件形式出现，如上所示。",
    placeholder: 'https://open.spotify.com/playlist/…',
    label: "Spotify 播放列表或专辑链接",
  },
  'youtube-music': {
    title: "或者公开或不公开的播放列表链接",
    desc: "粘贴 YouTube Music 播放列表链接。无需登录。 Soulcold 使用每个条目的确切视频作为预览，并且可以跟随播放列表的变化。",
    placeholder: 'https://music.youtube.com/playlist?list=…',
    label: "YouTube Music 播放列表链接",
  },
  youtube: {
    title: "或者公开或不公开的播放列表链接",
    desc: "粘贴 YouTube 播放列表链接。无需登录。 Soulcold 使用每个条目的确切视频作为预览，并且可以跟随播放列表的变化。",
    placeholder: 'https://www.youtube.com/playlist?list=…',
    label: "YouTube 播放列表链接",
  },
};
const IMP_CHOICE_KEY = 'octo.import.choice';
// Whom the page imports for, kept for this tab only.
const IMP_FOR_KEY = 'octo.import.for';
// The server takes a file up to this size (ImportFileReader::MAX_BYTES).
const IMP_MAX_BYTES = 64 * 1024 * 1024;

// The address with the person picked under Import for, when it is someone else.
function impFor(path, forUser = imp.forUser) {
  if (!forUser) return path;
  return `${path}${path.includes('?') ? '&' : '?'}for=${encodeURIComponent(forUser)}`;
}

// The page acts for the Navidrome account signed in on it, like Better quality, or for the person
// picked under Import for.
async function impFetch(path, options = {}, forUser = imp.forUser, { ask = true } = {}) {
  const address = impFor(path, forUser);
  let response = await api(address, { credentials: 'same-origin', ...options });
  if (response.status === 401 && ask && await browseAuthenticate(impEl('imp-lists'))) {
    response = await api(address, { credentials: 'same-origin', ...options });
  }
  return response;
}

// The name the page uses for the person picked under Import for.
function impForName() {
  const person = imp.people?.find(p => p.username === imp.forUser);
  return person?.name || imp.forUser || '';
}

// Who the page can import for: yourself first, then every Navidrome user, Family members marked.
async function loadImportPeople() {
  const response = await impFetch('/api/admin/imports/people', {}, null, { ask: false }).catch(() => null);
  const body = await response?.json().catch(() => null);
  const people = response?.ok && Array.isArray(body?.users) ? body.users : [];
  // Asked again on the next load when this one found nobody (a sign-in that was not made).
  imp.people = people.length ? people : null;
  let kept = null;
  try { kept = sessionStorage.getItem(IMP_FOR_KEY); } catch { /* a blocked store remembers nothing */ }
  const keptPerson = kept ? people.find(p => !p.you && p.username.toLowerCase() === kept.toLowerCase()) : null;
  imp.forUser = keptPerson?.username ?? null;
  const select = impEl('imp-for');
  select.innerHTML = people.map(person => {
    const label = person.you ? 'Yourself'
      : person.name && person.name !== person.username ? `${person.name} (${person.username})` : person.username;
    return `<option value="${person.you ? '' : esc(person.username)}">${esc(label)}${person.member ? " · 家庭成员" : ''}</option>`;
  }).join('');
  select.value = imp.forUser ?? '';
  // One account on the server leaves nobody else to import for.
  impEl('imp-for-section').hidden = people.length < 2;
  renderImportFor();
}

function renderImportFor() {
  const person = imp.people?.find(p => p.username === imp.forUser);
  const name = impForName();
  impEl('imp-for-line').textContent = !person
    ? "列表、播放列表和获取的歌曲都会发送给你选择的人。"
    : person.member
      ? `下面的列表和播放列表是 ${name} 的，就像 ${name} 导入它们一样。 ${name} 是家庭成员，因此获取的歌曲会转到他们自己的库中。`
      : `下面的列表和播放列表是 ${name} 的，就像 ${name} 导入它们一样。`;
  impEl('imp-lists-title').textContent = person ? `${name} 的列表` : "你的清单";
}

impEl('imp-for')?.addEventListener('change', event => {
  imp.forUser = event.target.value || null;
  try {
    if (imp.forUser) sessionStorage.setItem(IMP_FOR_KEY, imp.forUser); else sessionStorage.removeItem(IMP_FOR_KEY);
  } catch { /* not remembered */ }
  // Another person's page starts empty: none of the last person's lists, songs or result.
  imp.view = null;
  imp.open = null;
  imp.detail = null;
  imp.picked.clear();
  impEl('imp-detail').hidden = true;
  if (!imp.busy) impEl('imp-result').hidden = true;
  renderImportFor();
  renderImportServices();
  loadImports();
});

async function impPost(path, body, anchor) {
  const response = await impFetch(path, {
    method: 'POST',
    headers: body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    body: body instanceof FormData ? body : JSON.stringify(body ?? {}),
  });
  const answer = await response.json().catch(() => ({}));
  const message = response.ok ? answer.message || '' : impRefusal(answer, "无法到达 Soulcold。稍后再试一次。");
  if (anchor && message) note(anchor, message, response.ok ? 'ok' : 'error');
  return { ok: response.ok, answer, message };
}

// An import route's refusal in words: its `message` (the import routes answer
// `{ok: false, message}`), else its `error`, each only when it reads as a sentence, else
// `fallback`.
function impRefusal(answer, fallback) {
  return peopleText(answer?.message) || serverWords(answer, fallback);
}

// The error for a refused import call, carrying the route's own words when they read as a
// sentence.
async function impFailure(response, fallback) {
  const refused = await failure(response.clone(), fallback);
  if (!refused.noAnswer) refused.message = impRefusal(await response.json().catch(() => null), refused.message);
  return refused;
}

// The switches on each list row, by the name in their `data-imp-<kind>` attribute and in the
// address they post to. `auto-refresh` is drawn only on lists from a link.
const IMP_SWITCH_KINDS = ['stream', 'playlist', 'fetch', 'auto-refresh'];

// The cell of one list's switch as the lists are drawn now, or null.
function impSwitchCell(id, kind) {
  const input = [...(impEl('imp-lists')?.querySelectorAll(`[data-imp-${kind}]`) ?? [])]
    .find(found => found.getAttribute(`data-imp-${kind}`) === id);
  return input?.closest('.imp-switch-cell') ?? null;
}

// The line under a list's Update automatically switch, or '' when the switch says it all. With
// "Read lists again every" at 0 hours nothing is read on a schedule, so a list set to update (or
// kept, which would update anyway) says so; otherwise a kept list says why it updates while off.
// Written out, not only in a hover title, so touch screens see it too.
function impAutoRefreshNote(list, on = Boolean(list.autoRefresh)) {
  const kept = list.keepPlaylist || list.getMissing;
  const hours = imp.view?.refreshHours;
  if ((on || kept) && typeof hours === 'number' && hours <= 0) return "导入设置中的计划检查已关闭";
  if (on || !kept) return '';
  return list.keepPlaylist ? "无论如何更新，同时保留为播放列表" : "无论如何更新，同时丢失歌曲";
}

// Puts the note line of an Update automatically cell in step with `words`, after the switch.
function impSetAutoRefreshNote(cell, words) {
  let line = cell?.querySelector('.imp-switch-note');
  if (!cell || (!line && !words)) return;
  if (!words) { line.remove(); return; }
  if (!line) {
    line = document.createElement('span');
    line.className = 'imp-switch-note';
    cell.appendChild(line);
  }
  line.textContent = words;
}

// The Update automatically cell of one list row. Only a list from a link can be read again, so
// a file, pasted or account list gets an empty cell instead of a switch that could only refuse.
// A list kept as a playlist or getting its missing songs is read again anyway; its note says so.
function impAutoRefreshCell(list) {
  if (!list.canRefresh) return "<span class=\"imp-switch-cell imp-switch-none\"></span>";
  const on = Boolean(list.autoRefresh);
  const anyway = !on && (list.keepPlaylist || list.getMissing);
  const title = anyway ? "无论如何更新，同时将其保留为播放列表或丢失歌曲" : "自动更新";
  const words = impAutoRefreshNote(list, on);
  const note = words ? `<span class="imp-switch-note">${words}</span>` : '';
  return `<span class="imp-switch-cell"><span class="imp-cell-label">自动更新</span><label class="switch" title="${title}"><input type="checkbox" data-imp-auto-refresh="${esc(list.id)}" ${on ? 'checked' : ''}
              aria-label="阅读 ${esc(list.name)} 又在日程上" /><span class="sw-track"></span><span class="sw-thumb"></span></label>${note}</span>`;
}

// Only TuneMyMusic's own https pages are opened from the guide.
function impExportUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && ['tunemymusic.com', 'www.tunemymusic.com'].includes(parsed.hostname) ? parsed.href : null;
  } catch {
    return null;
  }
}

function impLogo(id, extraClass = '') {
  if (IMP_BADGES.has(id)) return icon(`b-svc-${id}`, `imp-logo ${extraClass}`.trim());
  const glyph = IMP_OTHER.find(other => other.id === id)?.glyph ?? 'i-music-notes';
  return `<span class="imp-logo imp-logo-plain ${extraClass}" aria-hidden="true">${icon(glyph)}</span>`;
}

function impSize(bytes) {
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024).toLocaleString()} 知识库`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const impCount = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

async function loadImportServices() {
  if (imp.services) return;
  const response = await impFetch('/api/admin/imports/services', {}, imp.forUser, { ask: false }).catch(() => null);
  if (response?.status === 401) return;
  const body = await response?.json().catch(() => null);
  if (!response?.ok || !Array.isArray(body?.services)) {
    impEl('imp-services').innerHTML = `<p class="set-info-d">Soulcold 无法列出服务。重新加载页面并重试。</p>`;
    return;
  }
  imp.services = body.services.filter(service => impExportUrl(service.exportUrl));
  if (!imp.choice) {
    let kept = null;
    try { kept = localStorage.getItem(IMP_CHOICE_KEY); } catch { /* a blocked store remembers nothing */ }
    if (kept && (imp.services.some(s => s.id === kept) || IMP_OTHER.some(o => o.id === kept))) imp.choice = kept;
  }
  renderImportServices();
}

function renderImportServices() {
  const grid = impEl('imp-services');
  if (!grid || !imp.services) return;
  const tiles = [...imp.services.map(s => ({ id: s.id, name: s.name })), ...IMP_OTHER];
  grid.innerHTML = tiles.map(tile => {
    const on = imp.choice === tile.id;
    return `<button type="button" class="imp-svc${on ? ' selected' : ''}" data-imp-choice="${esc(tile.id)}" aria-pressed="${on}">
      ${impLogo(tile.id)}<span class="imp-svc-name">${esc(tile.name)}</span>
      <span class="imp-svc-check" aria-hidden="true">${icon('i-check')}</span></button>`;
  }).join('');
  renderImportPanel();
}

function renderImportPanel() {
  const panel = impEl('imp-panel');
  const choice = imp.choice;
  panel.hidden = !choice;
  if (!choice) return;
  const service = imp.services?.find(s => s.id === choice);
  const isSpotify = choice === 'spotify';
  const isPaste = choice === 'paste';
  const guided = !!service;

  impEl('imp-panel-logo').innerHTML = impLogo(choice, 'imp-logo-l');
  impEl('imp-panel-title').textContent = service ? `来自 ${service.name}` : isPaste ? "粘贴列表" : "来自文件";
  impEl('imp-panel-sub').textContent = isSpotify
    ? "TuneMyMusic 将你的 Spotify 播放列表和喜欢的歌曲导出到免费的私人播放列表文件中。三个步骤，然后文件就到了这里。一个公共播放列表或专辑也可以通过其链接进入。"
    : guided ? `TuneMyMusic 将你的 ${service.name} 播放列表和喜欢的歌曲免费导出到文件。三个步骤，文件就到了。${IMP_LINK_WAYS[choice] ? " 一个公共或未列出的播放列表也可以通过其链接进入。" : ''}`
      : isPaste ? "每行一首歌，写为“艺人 - 标题”。当 Soulcold 为你的曲库中更多内容命名时，也会显示“标题 - 艺人”。"
        : "来自 Exportify、Soundiiz 或任何其他带有标题和艺人列的工具的 CSV，或者带有一位艺人的简单列表 - 标题一行。";

  const linkWay = IMP_LINK_WAYS[choice];
  impEl('imp-spotify').hidden = !linkWay;
  if (linkWay) {
    impEl('imp-link-title').textContent = linkWay.title;
    impEl('imp-link-desc').textContent = linkWay.desc;
    const input = impEl('imp-link');
    input.placeholder = linkWay.placeholder;
    input.setAttribute('aria-label', linkWay.label);
  }
  impEl('imp-paste-box').hidden = !isPaste;
  impEl('imp-drop').hidden = isPaste;

  const steps = impEl('imp-guide-list');
  const open = impEl('imp-guide-open');
  steps.hidden = !guided;
  open.hidden = !guided;
  if (guided) {
    steps.innerHTML = [
      `打开 TuneMyMusic，选择 <strong>${esc(service.tile)}</strong> 图块并登录到 ${esc(service.name)}。`,
      "选择你的播放列表或喜欢的歌曲，然后<strong>导出到文件</strong>，如CSV。",
      "放下下面的文件。",
    ].map(step => `<li><span>${step}</span></li>`).join('');
    open.href = impExportUrl(service.exportUrl);
    open.querySelector('span').textContent = `打开 TuneMyMusic 为 ${service.name}`;
  }
  impEl('imp-drop-hint').textContent = isSpotify ? "CSV TuneMyMusic 制作，Spotify 下载你的数据 zip，或来自 Exportify 的 CSV"
    : guided ? "CSV 或 TXT 文件 TuneMyMusic"
      : "CSV、TXT、JSON 或 Spotify 的 zip";
}

impEl('imp-services')?.addEventListener('click', event => {
  const tile = event.target.closest('[data-imp-choice]');
  if (!tile || tile.disabled) return;
  if (imp.choice !== tile.dataset.impChoice && !imp.busy) impEl('imp-result').hidden = true;
  imp.choice = tile.dataset.impChoice;
  try { localStorage.setItem(IMP_CHOICE_KEY, imp.choice); } catch { /* not remembered */ }
  renderImportServices();
  if (imp.view) renderImports();
  // On a phone the way in opens under the tiles, off screen.
  impEl('imp-panel').scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});

// ── a file: sent with its progress, then read and matched on the server ──────────────────────
// Steps a file goes through, as the drop area lists them.
const IMP_PHASES = [
  ['send', "发送文件"],
  ['read', "阅读歌曲并检查你的曲库"],
];

function impShowRun(file) {
  impEl('imp-drop-idle').hidden = true;
  impEl('imp-drop-run').hidden = false;
  impEl('imp-drop').classList.add('running');
  impEl('imp-drop-name').textContent = file.name;
  impEl('imp-drop-size').textContent = impSize(file.size);
  impEl('imp-result').hidden = true;
}

function impPhase(key, detail = '', fraction = null) {
  const at = IMP_PHASES.findIndex(([k]) => k === key);
  impEl('imp-phases').innerHTML = IMP_PHASES.map(([k, label], i) => {
    const state = i < at ? 'done' : i === at ? 'now' : 'todo';
    const glyph = state === 'done' ? icon('i-check-circle-fill') : state === 'now' ? icon('i-circle-notch', 'spin') : icon('i-circle-dashed');
    return `<li class="${state}">${glyph}<span>${esc(label)}</span>${i === at && detail ? `<span class="imp-phase-detail">${esc(detail)}</span>` : ''}</li>`;
  }).join('');
  const bar = impEl('imp-drop-bar');
  bar.classList.toggle('indeterminate', fraction === null);
  bar.firstElementChild.style.width = fraction === null ? '' : `${Math.round(fraction * 100)}%`;
}

function impEndRun() {
  impEl('imp-drop-idle').hidden = false;
  impEl('imp-drop-run').hidden = true;
  impEl('imp-drop').classList.remove('running');
  impEl('imp-file').value = '';
}

// One POST of the file with upload progress, which fetch cannot report. Answers the status and the
// parsed body.
function impSendFile(file, onProgress, onSent) {
  return new Promise(resolve => {
    const form = new FormData();
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', impFor('/api/admin/imports/file'));
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Octo-Admin', '1');
    xhr.upload.addEventListener('progress', e => { if (e.lengthComputable) onProgress(e.loaded, e.total); });
    xhr.upload.addEventListener('load', onSent);
    xhr.addEventListener('load', () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText || '{}'); } catch { /* not JSON */ }
      resolve({ status: xhr.status, body });
    });
    xhr.addEventListener('error', () => resolve({ status: 0, body: { message: "文件未到达 Soulcold。检查连接并重试。" } }));
    xhr.addEventListener('abort', () => resolve({ status: 0, body: { message: "文件发送已停止。" } }));
    xhr.send(form);
  });
}

async function impUpload(file) {
  if (!file || imp.busy) return;
  if (file.size > IMP_MAX_BYTES) {
    impShowResult({ error: `${file.name} 是 ${impSize(file.size)}，超过任何导出 Soulcold 读取 (64 MB)。将其分割成更小的文件。` });
    return;
  }
  imp.busy = true;
  // The file goes to the person picked when it was dropped, so the pick holds until it is in.
  impEl('imp-for').disabled = true;
  impShowRun(file);
  try {
    let answer = null;
    // A lapsed sign-in answers 401: sign in through the page's own prompt, then send once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      impPhase('send', `0 个 ${impSize(file.size)}`, 0);
      answer = await impSendFile(file,
        (loaded, total) => impPhase('send', `${impSize(total)} 的 ${impSize(loaded)}`, loaded / total),
        () => impPhase('read'));
      if (answer.status !== 401) break;
      const check = await impFetch('/api/admin/imports');
      if (!check.ok) break;
    }
    impEndRun();
    if (answer.status >= 200 && answer.status < 300 && answer.body.ok !== false) {
      await impFinished(answer.body, file.name);
    } else {
      impShowResult({ error: impRefusal(answer.body, "无法读取该文件。稍后再试一次。") });
    }
  } finally {
    imp.busy = false;
    impEl('imp-for').disabled = false;
  }
}

impEl('imp-file')?.addEventListener('change', event => impUpload(event.target.files?.[0]));

// The whole page takes a dropped file, not only the box, so a near miss never opens the file in
// the browser instead.
(() => {
  const pane = document.querySelector('section[data-pane="imports"]');
  const drop = impEl('imp-drop');
  if (!pane || !drop) return;
  let depth = 0;
  const hasFile = e => [...(e.dataTransfer?.types ?? [])].includes('Files');
  pane.addEventListener('dragenter', e => { if (!hasFile(e)) return; e.preventDefault(); depth++; drop.classList.add('dragging'); });
  pane.addEventListener('dragover', e => { if (!hasFile(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  pane.addEventListener('dragleave', e => { if (!hasFile(e)) return; depth = Math.max(0, depth - 1); if (!depth) drop.classList.remove('dragging'); });
  pane.addEventListener('drop', e => {
    if (!hasFile(e)) return;
    e.preventDefault();
    depth = 0;
    drop.classList.remove('dragging');
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    // A file dropped before picking a service, or on the paste page, is read as a file.
    if (!imp.choice || imp.choice === 'paste') {
      imp.choice = 'file';
      renderImportServices();
    }
    impUpload(file);
  });
})();

// ── what came of an import ───────────────────────────────────────────────────────────────────
function impShowResult({ error = null, list = null, message = '', from = '' }) {
  const box = impEl('imp-result');
  box.hidden = false;
  box.classList.toggle('failed', !!error);
  if (error) {
    box.innerHTML = `
 <div class="imp-result-head">${icon('i-x-circle-fill')}<div><strong>未导入</strong><p>${esc(error)}</p></div></div>`;
    return;
  }
  if (!list) {
    box.innerHTML = `<div class="imp-result-head">${icon('i-check-circle-fill')}<div><strong>${esc(message)}</strong>
<p>每个列表都在下面你的列表中。</p></div></div>
 <div class="imp-result-actions"><button type="button" class="btn" data-imp-jump="lists">查看你的列表</button></div>`;
    return;
  }
  const total = list.total || list.have + list.missing + list.queued + list.downloading + list.done + list.notFound + list.skipped;
  const missing = total - list.have;
  const pct = total ? Math.round(list.have / total * 100) : 0;
  const fetching = list.getMissing && missing > 0;
  box.innerHTML = `
<div class="imp-result-head">${icon('i-check-circle-fill')}<div><strong>已添加${esc(list.name)}</strong>
 <p>${esc(impCount(total, 'song'))}${from ? ` 从 ${esc(from)}` : ''}</p></div></div>
<div class="imp-result-stats">
 <div class="imp-stat"><span class="imp-stat-n">${list.have.toLocaleString()}</span><span class="imp-stat-l">${imp.forUser ? "已经在他们的曲库里了" : "已经在你的曲库里了"}</span></div>
 <div class="imp-stat"><span class="imp-stat-n">${missing.toLocaleString()}</span><span class="imp-stat-l">${missing ? "尚未在此服务器上" : "不在该服务器上，所以没有什么可保留的"}</span></div>
</div>
 <span class="lossy-meter imp-result-meter" aria-hidden="true"><span style="width:${pct}%"></span></span>
${list.partial ? `<p class="imp-result-partial">${icon('i-warning')}<span>${esc(list.partial)}</span></p>` : ''}
<div class="imp-result-actions">
 ${list.streamWithoutDownloading ? `<span class="imp-result-note">${icon('i-check')}流媒体Soulcold</span>`
        : `<button type="button" class="btn btn-primary" data-imp-result-stream="${esc(list.id)}">${icon('i-playlist')}<span>无需下载即可直播</span></button>`}
 ${missing && !fetching ? `<button type="button" class="btn btn-primary" data-imp-result-fetch="${esc(list.id)}">${icon('i-tray-arrow-down')}<span>获取缺失的${missing.toLocaleString()}</span></button>` : ''}
 ${fetching ? `<span class="imp-result-note">${icon('i-check')}获取丢失的歌曲</span>` : ''}
 ${list.keepPlaylist ? `<span class="imp-result-note">${icon('i-check')}保留为播放列表</span>`
        : `<button type="button" class="btn" data-imp-result-playlist="${esc(list.id)}">${icon('i-playlist')}<span>保留为播放列表</span></button>`}
<button type="button" class="btn btn-ghost" data-imp-result-open="${esc(list.id)}">查看歌曲</button>
</div>`;
}

// After a file, a link or a pasted list: the lists read again, then what the new one holds.
async function impFinished(answer, from = '') {
  imp.resultFrom = from;
  await loadImports();
  const list = answer.listId ? imp.view?.lists?.find(l => l.id === answer.listId) : null;
  const several = /^Added \d+ lists/.test(answer.message || '');
  impShowResult({ list: several ? null : list, message: answer.message || 'Added.', from });
  if (!list && !several && answer.listId) await loadImportDetail(answer.listId);
}

impEl('imp-result')?.addEventListener('click', async event => {
  const fetchBtn = event.target.closest('[data-imp-result-fetch]');
  const playlistBtn = event.target.closest('[data-imp-result-playlist]');
  const streamBtn = event.target.closest('[data-imp-result-stream]');
  const openBtn = event.target.closest('[data-imp-result-open]');
  if (event.target.closest('[data-imp-jump]')) {
    impEl('imp-lists').closest('.set-section').scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  if (openBtn) { await loadImportDetail(openBtn.dataset.impResultOpen); return; }
  const button = fetchBtn ?? playlistBtn ?? streamBtn;
  if (!button) return;
  const id = button.dataset.impResultFetch ?? button.dataset.impResultPlaylist ?? button.dataset.impResultStream;
  button.disabled = true;
  const { ok, message } = await impPost(`/api/admin/imports/lists/${encodeURIComponent(id)}/${fetchBtn ? 'fetch' : streamBtn ? 'stream' : 'playlist'}`, { on: true }, null);
  toast(message || 'Done.', ok ? 'ok' : 'error');
  await loadImports();
  const list = imp.view?.lists?.find(l => l.id === id);
  if (list) impShowResult({ list, from: imp.resultFrom });
  else button.disabled = false;
});

async function loadImports() {
  clearTimeout(imp.timer);
  if (!imp.people) await loadImportPeople();
  loadImportServices();
  if (!imp.view) impEl('imp-lists').innerHTML = stateBlock('loading', imp.forUser ? `正在阅读 ${impForName()} 的列表...` : "正在阅读你的清单...");
  const forUser = imp.forUser;
  try {
    const response = await impFetch('/api/admin/imports', {}, imp.forUser, { ask: false });
    if (response.status === 401) {
      needsAdminCard(impEl('imp-lists'), loadImports);
      return;
    }
    const failed = response.ok ? null : await impFailure(response, "无法加载你的列表。稍后再试一次。");
    const body = failed ? null : await response.json().catch(() => ({}));
    // A pick changed while this was read: the newer read shows its own person.
    if (imp.forUser !== forUser) return;
    if (failed) throw failed;
    imp.view = body.overview;
    imp.user = body.user;
    renderImports();
    if (imp.open) await loadImportDetail(imp.open, false);
  } catch (error) {
    const words = failureWords(error, "无法加载你的列表。稍后再试一次。");
    if (words) impEl('imp-lists').innerHTML = stateBlock('error', words);
  }
  // Live while something is moving and the page is open.
  const moving = imp.view && (imp.view.trickle?.queued > 0 || imp.view.trickle?.downloading > 0);
  if (moving && document.querySelector('section[data-pane="imports"].active')) imp.timer = setTimeout(loadImports, 3000);
}

function impWhen(utc) {
  if (!utc) return '';
  const date = new Date(utc);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString();
}

function renderImports() {
  const view = imp.view;
  if (!view) return;
  const problem = impEl('imp-library-problem');
  problem.hidden = !view.libraryProblem;
  if (view.libraryProblem) problem.textContent = view.libraryProblem;

  renderImportLists();
  renderTrickle();
}

function renderImportLists() {
  const lists = imp.view.lists || [];
  const holder = impEl('imp-lists');
  if (!lists.length) {
    holder.innerHTML = stateBlock('empty', imp.forUser
      ? `还没有 ${impForName()} 的列表。在上面选择他们的音乐现在所在的位置，以带来第一首音乐。`
      : "还没有列表。在上方选择你的音乐现在所在的位置，以带来你的第一首音乐。");
    return;
  }
  // A row whose switch is saving stays as it is, so its switch, tick and reason are not drawn over.
  const busy = [...holder.querySelectorAll('[data-imp-row]')]
    .filter(row => IMP_SWITCH_KINDS.some(kind => inlineBusy(`import:${row.getAttribute('data-imp-row')}:${kind}`)));
  holder.innerHTML = `
 <div class="config-table">
 <div class="config-row config-row-head imp-row">
 <span>列表</span><span>在你的曲库中</span><span>流式传输下载</span><span>保留为播放列表</span><span>获取丢失的歌曲</span><span>自动更新</span><span></span>
 </div>
${lists.map(list => {
        const total = list.total || list.have + list.missing + list.queued + list.downloading + list.done + list.notFound + list.skipped;
        const pct = total ? Math.round(list.have / total * 100) : 0;
        const coming = list.queued + list.downloading;
        // A list read from a YouTube or YouTube Music link.
        const fromYouTube = String(list.id ?? '').startsWith('link-youtube-');
        const sub = [
          fromYouTube ? "YouTube 链接" : impSourceWords[list.source] ?? list.source,
          list.by ? `通过 ${list.by}` : null,
          list.gone ? "不再在你的Spotify上" : null,
          `阅读${impWhen(list.readUtc)}`,
        ].filter(Boolean).join(' · ');
        const counts = [`${list.have} / ${total}`, list.missing ? `${list.missing} 尚未在此服务器上` : null,
          coming ? `${coming}来了` : null, list.notFound ? `${list.notFound} 未找到副本` : null].filter(Boolean).join(' · ');
        return `
<div class="config-row imp-row${imp.open === list.id ? ' picked' : ''}" data-imp-row="${esc(list.id)}">
<span class="key imp-list-name">${impLogo(fromYouTube ? 'youtube' : list.source === 'file' ? 'file' : 'spotify', 'imp-logo-s')}<span class="imp-list-words">
 <button type="button" class="link-btn imp-name" data-imp-open="${esc(list.id)}">${esc(list.name)}</button>
<span class="lossy-sub">${esc(sub)}</span>
${list.partial ? `<span class="lossy-detail">${esc(list.partial)}</span>` : ''}
 ${list.playlistNote ? `<span class="lossy-detail">${esc(list.playlistNote)}</span>` : ''}</span></span>
 <span><span class="lossy-sub">${esc(counts)}</span><span class="lossy-meter"><span style="width:${pct}%"></span></span></span>
<span class="imp-switch-cell"><span class="imp-cell-label">无流下载</span><label class="switch" title="仅流式播放，不下载"><input type="checkbox" data-imp-stream="${esc(list.id)}" ${list.streamWithoutDownloading ? 'checked' : ''}
              aria-label="串流${esc(list.name)}在 Soulcold 中，无需下载" /><span class="sw-track"></span><span class="sw-thumb"></span></label></span>
<span class="imp-switch-cell"><span class="imp-cell-label">保留为播放列表</span><label class="switch" title="保留为播放列表"><input type="checkbox" data-imp-playlist="${esc(list.id)}" ${list.keepPlaylist ? 'checked' : ''}
              aria-label="保留 ${esc(list.name)} 作为 Navidrome 播放列表" /><span class="sw-track"></span><span class="sw-thumb"></span></label></span>
<span class="imp-switch-cell"><span class="imp-cell-label">失踪歌曲</span><label class="switch" title="获取缺失歌曲"><input type="checkbox" data-imp-fetch="${esc(list.id)}" ${list.getMissing ? 'checked' : ''}
              aria-label="获取歌曲 ${esc(list.name)} 失踪了" /><span class="sw-track"></span><span class="sw-thumb"></span></label></span>
 ${impAutoRefreshCell(list)}
<span class="imp-row-actions">
${list.canRefresh ? `<button type="button" class="btn btn-ghost" data-imp-refresh="${esc(list.id)}">再读一遍</button>` : ''}
 <button type="button" class="btn btn-ghost" data-imp-remove="${esc(list.id)}" aria-label="删除 ${esc(list.name)}">${icon('i-trash')}</button>
</span>
</div>`;
      }).join('')}
</div>`;
  for (const row of busy) {
    const id = row.getAttribute('data-imp-row');
    const drawn = [...holder.querySelectorAll('[data-imp-row]')].find(found => found.getAttribute('data-imp-row') === id);
    drawn?.replaceWith(row);
  }
}

async function loadImportDetail(id, scroll = true) {
  imp.open = id;
  const box = impEl('imp-detail');
  box.hidden = false;
  if (!imp.detail || imp.detail.list.id !== id) {
    imp.picked.clear();
    box.innerHTML = stateBlock('loading', "阅读列表...");
  }
  let response;
  try {
    response = await impFetch(`/api/admin/imports/lists/${encodeURIComponent(id)}`);
  } catch (error) {
    const words = failureWords(error, "无法打开此列表。稍后再试一次。");
    if (words) box.innerHTML = stateBlock('error', words);
    return;
  }
  if (!response.ok) {
    box.innerHTML = stateBlock('error', (await impFailure(response, "无法打开此列表。稍后再试一次。")).message);
    return;
  }
  const body = await response.json().catch(() => ({}));
  imp.detail = body;
  renderImportDetail();
  renderImportLists();
  if (scroll) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function renderImportDetail() {
  const { list, tracks } = imp.detail;
  const box = impEl('imp-detail');
  const pickable = tracks.filter(t => ['missing', 'notFound', 'skipped'].includes(t.state));
  for (const key of [...imp.picked]) if (!pickable.some(t => t.key === key)) imp.picked.delete(key);
  const n = imp.picked.size;
  const length = s => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '');
  box.innerHTML = `
 <div class="imp-detail-head">
 <h4>${esc(list.name)}</h4>
 <span class="lossy-sub">${list.have} 在你的曲库，${tracks.length - list.have}不</span>
<button type="button" class="btn btn-ghost" id="imp-detail-close">关闭</button>
</div>
<div class="config-table imp-tracks">
 <div class="config-row config-row-head imp-track">
 <span></span><span>歌曲</span><span>专辑</span><span>长度</span><span>状态</span>
 </div>
${tracks.map(track => {
        const can = ['missing', 'notFound', 'skipped'].includes(track.state);
        const pct = typeof track.progress === 'number' ? Math.round(track.progress * 100) : null;
        return `
          <label class="config-row imp-track${imp.picked.has(track.key) ? ' picked' : ''}">
            <span>${can ? `<input type="checkbox" class="pick" data-imp-pick="${esc(track.key)}" ${imp.picked.has(track.key) ? 'checked' : ''} aria-label="挑选 ${esc(track.title)}" />` : ''}</span>
            <span class="key">${esc(track.title)}<span class="lossy-sub">${esc(track.artist)}</span></span>
            <span class="value">${esc(track.album ?? '')}</span>
            <span class="value">${esc(length(track.seconds))}</span>
            <span><span class="dl-badge ${impStateTone[track.state] ?? 'state'}">${esc(impStateWords[track.state] ?? track.state)}</span>
              ${track.detail ? `<span class="lossy-detail">${esc(track.detail)}${pct !== null ? ` ${pct}%` : ''}</span>` : ''}
              ${pct !== null ? `<span class="lossy-meter"><span style="width:${pct}%"></span></span>` : ''}</span>
          </label>`;
      }).join('')}
</div>
<div class="cover-bar">
 <span class="cover-count">${n ? `${n} ${n === 1 ? 'song' : 'songs'} 已选中` : "选择缺失的歌曲以仅获取那些"}</span>
<span class="cover-hint"></span>
${pickable.length ? `<button type="button" class="btn btn-ghost" id="imp-pick-all">全选${pickable.length}</button>` : ''}
<button type="button" class="btn btn-primary" id="imp-get" ${n ? '' : 'disabled'}>获取${n || ''} ${n === 1 ? 'song' : 'songs'}</button>
</div>`;
}

// While songs wait or are fetched and the server checks them with Octo's own AcoustID application
// key (at the pace work nobody waits on goes), the card says at what pace. The words are the
// server's.
function renderImportKeyLine(key, t) {
  const line = impEl('imp-acoustid-key');
  if (!line) return;
  const moving = (t?.queued ?? 0) > 0 || (t?.downloading ?? 0) > 0;
  const shown = Boolean(moving && key?.text);
  line.hidden = !shown;
  line.innerHTML = shown ? `${escapeHtml(key.text)}.` : '';
}

function renderTrickle() {
  const t = imp.view.trickle;
  const words = {
    idle: "没有什么可取的",
    running: t.downloading ? 'Fetching' : "等待下一个转弯",
    paused: 'Paused',
    off: 'Off',
    yielding: "等待其他下载",
    waitingForSoulseek: "等待Soulseek",
    waitingForMornye: "等待Mornye",
    waitingForMornyeCheck: "等待Mornye的检查",
    waitingForMusicDatabase: "等待MusicBrainz",
    waitingForMusicFolder: "等待音乐文件夹",
    savesOff: "等待串流并保存",
  };
  impEl('imp-trickle-title').textContent = (t.state === 'savesOff' ? words.savesOff : t.label) || words[t.state] || t.state;
  const parts = [];
  if (t.state === 'yielding') parts.push("某人自己的下载优先；一旦他们完成，事情就会继续。");
  if (t.state === 'waitingForSoulseek') parts.push("Soulseek 未登录；一旦它回来，它就会继续。");
  if (t.state === 'waitingForMornye') parts.push("Mornye 是唯一的 FLAC 来源，并且它现在没有应答或无法下载（Mornye 页面上的卡片说明了原因）；一旦可以，它就会继续下去。");
  if (t.state === 'waitingForMornyeCheck') parts.push("Mornye 无法通过检查，Soulseek 无法使用；当 Mornye 可能再次尝试检查时，或者一旦你在 Mornye 页面上通过它时，它就会继续。");
  if (t.state === 'waitingForMusicDatabase') parts.push("MusicBrainz 没有接听；一旦它回来，它必须检查歌曲是否继续。");
  if (t.state === 'waitingForMusicFolder') parts.push("音乐文件夹目前不可用；一旦回答，它就会继续。");
  if (t.state === 'off') parts.push(impOffLine());
  else if (t.state === 'savesOff') parts.push(impSavesOffLine());
  else parts.push(`每小时最多 ${t.perHour} ${t.perHour === 1 ? 'song' : 'songs'}。`);
  if (t.state === 'running' && t.nextUtc && !t.downloading) parts.push(`下一首歌曲位于 ${impWhen(t.nextUtc)}。`);
  const tally = [[t.queued, 'waiting'], [t.downloading, 'fetching'], [t.done, 'kept'], [t.notFound, "没有找到副本"], [t.skipped, 'skipped']]
    .filter(([count]) => count > 0).map(([count, label]) => `${count}\u00a0${label}`);
  if (tally.length) parts.push(`${tally.join(', ')}.`);
  impEl('imp-trickle-line').replaceChildren(...parts.flatMap((part, i) => (i ? [' ', part] : [part])));
  renderImportKeyLine(imp.view.acoustIdKey, t);

  const pause = impEl('imp-pause');
  pause.hidden = t.state === 'idle' && t.queued === 0;
  pause.textContent = t.state === 'paused' ? "继续" : '暂停';
  impEl('imp-retry').hidden = !t.notFound || t.state === 'savesOff';
  impEl('imp-clear').hidden = !(t.done + t.notFound + t.skipped);

  const row = (track, action = '') => {
    const pct = typeof track.progress === 'number' ? Math.round(track.progress * 100) : null;
    return `
      <div class="config-row imp-trickle-row">
        <span class="key">${esc(track.title)}<span class="lossy-sub">${esc(track.artist)}</span></span>
        <span><span class="dl-badge ${impStateTone[track.state] ?? 'state'}">${esc(impStateWords[track.state] ?? track.state)}</span>
          ${track.detail ? `<span class="lossy-detail">${esc(track.detail)}${pct !== null ? ` ${pct}%` : ''}</span>` : ''}
          ${pct !== null ? `<span class="lossy-meter"><span style="width:${pct}%"></span></span>` : ''}</span>
        <span class="imp-row-actions">${action}</span>
      </div>`;
  };
  const sections = [];
  if (t.current) sections.push(`<h4 class="imp-subhead">现在</h4><div class="config-table">${row(t.current)}</div>`);
  if (t.next?.length) {
    sections.push(`<h4 class="imp-subhead">下一个</h4><div class="config-table">${t.next.map(track =>
      row(track, `<button type="button" class="btn btn-ghost" data-imp-skip="${esc(track.key)}">跳过</button>`)).join('')}</div>`);
  }
  if (t.recent?.length) {
    sections.push(`<h4 class="imp-subhead">最近</h4><div class="config-table">${t.recent.map(track =>
      row(track, ['notFound', 'skipped'].includes(track.state)
        ? `<button type="button" class="btn btn-ghost" data-imp-retry="${esc(track.key)}">再试一次</button>` : '')).join('')}</div>`);
  }
  impEl('imp-trickle-rows').innerHTML = sections.join('');
}

// The off line: Songs an hour is 0, with a button that opens Import settings at that field.
function impOffLine() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-button';
  button.setAttribute('data-imp-open-settings', '');
  button.textContent = "导入设置";
  const line = document.createElement('span');
  line.append("每小时歌曲数为 0，所以什么也没有开始。将其更改为 ", button, ' below.');
  return line;
}

function impSavesOffLine() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-button';
  button.dataset.openTab = OUTSIDE_MUSIC_FIX.tab;
  button.textContent = OUTSIDE_MUSIC_FIX.label;
  const line = document.createElement('span');
  line.append(`${outsideMusicSavesOff() || "外部音乐未设为“串流并保存”"}，因此该服务器不保存在线找到的歌曲。切换为“串流并保存”后，就会获取等待的歌曲。 `, button);
  return line;
}

// "Import settings" in the off line opens the settings fold and puts the cursor in Songs an hour.
impEl('imp-trickle-line')?.addEventListener('click', event => {
  if (!event.target.closest('[data-imp-open-settings]')) return;
  const fold = impEl('imp-settings');
  if (fold) fold.open = true;
  impEl('imports-form')?.querySelector('[name="Imports.SongsPerHour"]')?.focus();
});

impEl('imp-link-add')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const url = impEl('imp-link').value.trim();
  if (!url) { note(button, "先贴个链接。", 'error'); return; }
  button.disabled = true;
  note(button, "阅读链接...大型播放列表可能需要几分钟的时间。", 'busy');
  const { ok, answer } = await impPost('/api/admin/imports/link', { url }, null);
  button.disabled = false;
  note(button, ok ? '' : impRefusal(answer, "Soulcold 无法读取该链接。"), 'error');
  if (ok) {
    impEl('imp-link').value = '';
    await impFinished(answer);
  }
});

impEl('imp-link')?.addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); impEl('imp-link-add').click(); }
});

function impPasteCount() {
  const lines = impEl('imp-paste-text').value.split(/\r?\n/).filter(line => line.trim()).length;
  impEl('imp-paste-count').textContent = lines ? impCount(lines, 'song') : '';
}
impEl('imp-paste-text')?.addEventListener('input', impPasteCount);

impEl('imp-paste-add')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  const text = impEl('imp-paste-text').value;
  if (!text.trim()) { note(button, "先贴个清单。", 'error'); return; }
  const name = impEl('imp-paste-name').value.trim();
  button.disabled = true;
  note(button, "阅读列表并检查你的曲库......", 'busy');
  const { ok, answer } = await impPost('/api/admin/imports/text', { name, text }, null);
  button.disabled = false;
  note(button, ok ? '' : impRefusal(answer, "Soulcold 无法读取该列表。"), 'error');
  if (ok) {
    impEl('imp-paste-text').value = '';
    impEl('imp-paste-name').value = '';
    impPasteCount();
    await impFinished(answer);
  }
});
impEl('imp-lists')?.addEventListener('click', async event => {
  const open = event.target.closest('[data-imp-open]');
  if (open) { await loadImportDetail(open.dataset.impOpen); return; }
  const refresh = event.target.closest('[data-imp-refresh]');
  if (refresh) {
    refresh.disabled = true;
    await impPost(`/api/admin/imports/lists/${encodeURIComponent(refresh.dataset.impRefresh)}/refresh`, {}, null);
    await loadImports();
    return;
  }
  const remove = event.target.closest('[data-imp-remove]');
  if (remove) {
    const list = imp.view.lists.find(l => l.id === remove.dataset.impRemove);
    if (!(await askConfirm(`删除${list?.name ?? "这个清单"}？`,
      "Soulcold 忘记了列表并停止获取丢失的歌曲。它制作的播放列表保留在 Navidrome 中，提取的歌曲保留在你的曲库中。", '移除', true))) return;
    const response = await impFetch(`/api/admin/imports/lists/${encodeURIComponent(remove.dataset.impRemove)}`, { method: 'DELETE' });
    const answer = await response.json().catch(() => ({}));
    toast(response.ok ? answer.message || 'Removed.' : impRefusal(answer, "无法删除该列表。稍后再试一次。"), response.ok ? 'ok' : 'error');
    if (imp.open === remove.dataset.impRemove) { imp.open = null; imp.detail = null; impEl('imp-detail').hidden = true; }
    await loadImports();
  }
});

// A list's switches each save on their own: the change is sent after a moment, the tick or the
// reason shows beside that switch, and the lists are read again once it saved.
impEl('imp-lists')?.addEventListener('change', event => {
  const kind = IMP_SWITCH_KINDS.find(name => event.target.closest(`[data-imp-${name}]`));
  if (!kind) return;
  const input = event.target.closest(`[data-imp-${kind}]`);
  const id = input.getAttribute(`data-imp-${kind}`);
  const cell = input.closest('.imp-switch-cell');
  // Update automatically says at once when the schedule will not act on it, not only after saving.
  const list = imp.view?.lists?.find(found => found.id === id) ?? {};
  const noteFor = on => { if (kind === 'auto-refresh') impSetAutoRefreshNote(cell, impAutoRefreshNote(list, on)); };
  noteFor(input.checked);
  saveInline(`import:${id}:${kind}`, {
    was: !input.checked,
    want: input.checked,
    save: async on => {
      const response = await impFetch(`/api/admin/imports/lists/${encodeURIComponent(id)}/${kind}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ on }),
      });
      if (!response.ok) throw await impFailure(response, "无法更改该列表。稍后再试一次。");
    },
    restore: on => { input.checked = on; noteFor(on); },
    row: cell,
    after: async () => {
      const mark = cell?.querySelector('.set-saved');
      await loadImports();
      const now = impSwitchCell(id, kind);
      if (mark && now && now !== cell) now.insertBefore(mark, now.querySelector('.switch') ?? now.lastElementChild);
    },
  });
});

impEl('imp-detail')?.addEventListener('change', event => {
  const pick = event.target.closest('[data-imp-pick]');
  if (!pick) return;
  if (pick.checked) imp.picked.add(pick.dataset.impPick); else imp.picked.delete(pick.dataset.impPick);
  renderImportDetail();
});

impEl('imp-detail')?.addEventListener('click', async event => {
  if (event.target.closest('#imp-detail-close')) {
    imp.open = null; imp.detail = null; impEl('imp-detail').hidden = true; renderImportLists();
    return;
  }
  if (event.target.closest('#imp-pick-all')) {
    for (const track of imp.detail.tracks) if (['missing', 'notFound', 'skipped'].includes(track.state)) imp.picked.add(track.key);
    renderImportDetail();
    return;
  }
  const get = event.target.closest('#imp-get');
  if (get && imp.picked.size) {
    const { ok, message } = await impPost(`/api/admin/imports/lists/${encodeURIComponent(imp.open)}/songs`, { keys: [...imp.picked] }, null);
    toast(message || 'Done.', ok ? 'ok' : 'error');
    imp.picked.clear();
    await loadImports();
  }
});

impEl('imp-pause')?.addEventListener('click', async event => {
  await impPost('/api/admin/imports/trickle/pause', { paused: imp.view?.trickle?.state !== 'paused' }, event.currentTarget);
  await loadImports();
});
impEl('imp-retry')?.addEventListener('click', async event => {
  await impPost('/api/admin/imports/trickle/retry', {}, event.currentTarget);
  await loadImports();
});
impEl('imp-clear')?.addEventListener('click', async event => {
  await impPost('/api/admin/imports/trickle/clear', {}, event.currentTarget);
  await loadImports();
});
impEl('imp-trickle-rows')?.addEventListener('click', async event => {
  const skip = event.target.closest('[data-imp-skip]');
  const retry = event.target.closest('[data-imp-retry]');
  if (!skip && !retry) return;
  const key = (skip ?? retry).dataset[skip ? 'impSkip' : 'impRetry'];
  await impPost(`/api/admin/imports/trickle/${skip ? 'skip' : 'retry'}`, { keys: [key] }, null);
  await loadImports();
});

// Saved import settings change what the page shows, so it reads itself again.
impEl('imports-form')?.addEventListener('submit', () => setTimeout(loadImports, 800));

// ────────────────────────────────────────────────────────────────
// Library health: the Octo app's checks and fixes, worked out on the server
// ────────────────────────────────────────────────────────────────
// GET /api/admin/health is the report; every fix is previewed first (POST .../preview), then
// run on the server one song at a time (POST .../apply, .../lookup) while this page follows
// GET .../run. A finished run says what it did beside an Undo. Only a Navidrome admin gets an
// answer. The fixes work with library actions on or off, and the copies they remove wait in
// Recently removed, at the foot of the page.
// How many sets of copies or split albums, and how many songs, a finding shows before Show more.
const HEALTH_PAGE = 50;
const HEALTH_GROUPS = 12;
const healthPage = check => (check === 'duplicates' || check === 'splitAlbums' ? HEALTH_GROUPS : HEALTH_PAGE);
let healthReport = null;
let healthShown = {};
let healthTimer = null;
let healthHandledRun = null;
let healthHandledRunKind = null;
let healthLoading = false;
// Which library Library health is viewing ('shared' or 'member:<user>'); kept across visits.
const HEALTH_SCOPE_KEY = 'octo.health.scope';
let healthScope = ambientStoreGet(HEALTH_SCOPE_KEY) || 'shared';
let healthLoadSeq = 0;
let healthScopeSeq = 0;
// The check the page shows, one at a time, picked from the menu beside it; kept for the next visit.
const HEALTH_PICKED_KEY = 'octo.health.picked';
let healthPicked = ambientStoreGet(HEALTH_PICKED_KEY);
// A lookup's review closed here is not opened again on the next visit.
const HEALTH_CLOSED_LOOKUP_KEY = 'octo.health.closedLookup';

function healthPaneOpen() {
  return document.querySelector('section[data-pane="health"]')?.classList.contains('active') ?? false;
}

async function healthCall(path, body = undefined) {
  const options = body === undefined ? { cache: 'no-store' } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  try {
    const r = await api(path, options);
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: NO_ANSWER } };
  }
}

const healthPlural = (n, one, many = `${one}s`) => `${(n ?? 0).toLocaleString()} ${n === 1 ? one : many}`;
const healthSong = id => healthReport?.songs?.[id] ?? { id, title: id };

function renderHealthScopeBar(report) {
  const bar = document.getElementById('health-scope-bar');
  const select = document.getElementById('health-library-select');
  const libs = Array.isArray(report?.libraries) ? report.libraries : [];
  const activeScope = report?.scope || healthScope || 'shared';
  if (report?.scope && report.scope !== healthScope) {
    healthScope = report.scope;
    ambientStoreSet(HEALTH_SCOPE_KEY, healthScope);
  }
  const tagNote = document.getElementById('health-tag-check-scope-note');
  if (tagNote) tagNote.hidden = activeScope === 'shared';
  if (!bar || !select) return;
  if (libs.length <= 1) {
    bar.hidden = true;
    return;
  }
  select.innerHTML = '';
  for (const lib of libs) {
    const opt = document.createElement('option');
    opt.value = lib.id;
    const count = (lib.songs ?? 0).toLocaleString();
    const unit = lib.songs === 1 ? 'song' : 'songs';
    opt.textContent = `${lib.label} (${count} ${unit})`;
    select.appendChild(opt);
  }
  select.value = libs.some(lib => lib.id === activeScope) ? activeScope : 'shared';
  bar.hidden = false;
}

function selectHealthScope(nextScope) {
  const target = nextScope || 'shared';
  if (target === healthScope) return;
  healthScope = target;
  ambientStoreSet(HEALTH_SCOPE_KEY, healthScope);
  healthScopeSeq += 1;
  for (const key of Object.keys(healthPreviews)) delete healthPreviews[key];
  healthShown = {};
  if (typeof versionPicked !== 'undefined') versionPicked.clear();
  const result = document.getElementById('health-result');
  if (result) result.hidden = true;
  if (healthHandledRunKind === 'lookup') {
    healthHandledRun = null;
    healthHandledRunKind = null;
  }
  healthReport = null;
  loadHealth();
}

async function loadHealth({ fresh = false } = {}) {
  if (typeof manageHidden === 'function' && manageHidden('health')) return;
  const body = document.getElementById('health-body');
  if (!body) return;
  const hasSeq = typeof healthLoadSeq !== 'undefined';
  if (!hasSeq && healthLoading) return;
  const seq = hasSeq ? ++healthLoadSeq : 0;
  healthLoading = true;
  const refresh = document.getElementById('health-refresh');
  if (refresh) refresh.disabled = true;
  if (!healthReport || fresh) body.innerHTML = stateBlock('loading', fresh ? "再次从 Navidrome 读取你的库......" : "检查你的曲库...");
  const scope = typeof healthScope !== 'undefined' ? (healthScope || 'shared') : 'shared';
  const buildUrl = target => {
    const params = [];
    if (fresh) params.push('fresh=1');
    if (target && target !== 'shared') params.push(`scope=${encodeURIComponent(target)}`);
    return `/api/admin/health${params.length ? `?${params.join('&')}` : ''}`;
  };
  let { ok, status, data } = await healthCall(buildUrl(scope));
  if (hasSeq && seq !== healthLoadSeq) return;
  if (!ok && status === 400 && scope !== 'shared') {
    if (typeof healthScope !== 'undefined') healthScope = 'shared';
    if (typeof ambientStoreSet === 'function' && typeof HEALTH_SCOPE_KEY !== 'undefined') {
      ambientStoreSet(HEALTH_SCOPE_KEY, 'shared');
    }
    ({ ok, status, data } = await healthCall(buildUrl('shared')));
    if (hasSeq && seq !== healthLoadSeq) return;
  }
  healthLoading = false;
  if (refresh) refresh.disabled = false;
  if (!ok) {
    healthReport = null;
    healthPendingSpot = null;
    body.innerHTML = stateBlock('error', serverWords(data, "无法加载库运行状况。尝试刷新。"));
    return;
  }
  healthReport = data;
  renderHealth();
  followHealthRun(data.run, data.undoCount);
}

function renderHealth() {
  const report = healthReport;
  const body = document.getElementById('health-body');
  if (!report || !body) return;
  // A deep link that arrived before the report scrolls once more, after this first render.
  const pendingSpot = healthPendingSpot;
  healthPendingSpot = null;
  if (pendingSpot) requestAnimationFrame(() => showSpot(pendingSpot));
  const read = report.readUtc ? ` 从 Navidrome ${relTime(report.readUtc)} 读取。` : '';
  document.getElementById('health-overview').textContent = report.overview + read;

  if (typeof renderHealthScopeBar === 'function') renderHealthScopeBar(report);

  const gate = document.getElementById('health-gate');
  gate.hidden = !report.can?.why;
  if (report.can?.why) {
    // The same rule as healthWords: a link to Library actions only when the words name that page.
    const why = String(report.can.why);
    gate.innerHTML = `<span>${esc(why)}</span>`
      + (why.includes('Library actions')
        ? " <button type=\"button\" class=\"link-button\" data-open-tab=\"libraryactions\">打开库操作</button>" : '');
  }

  if (report.clean) {
    const activeScope = report.scope || (typeof healthScope !== 'undefined' ? healthScope : 'shared');
    const otherHasSongs = activeScope === 'shared'
      && report.checked === 0
      && Array.isArray(report.libraries)
      && report.libraries.some(lib => lib.id !== 'shared' && (lib.songs ?? 0) > 0);
    const clearText = otherHasSongs
      ? `${report.allClear} 选择上面的另一个库来查看成员的歌曲。`
      : report.allClear;
    body.innerHTML = stateBlock('empty', clearText);
    return;
  }
  const shown = healthShownCheck();
  const menu = report.checks.map(check => {
    const lit = check.check === shown.check;
    return `<button type="button" class="health-nav-item${lit ? ' active' : ''}" role="tab" id="health-tab-${check.check}" aria-selected="${lit}" aria-controls="health-panel" tabindex="${lit ? 0 : -1}" data-health-pick="${check.check}">
      <span class="health-nav-name">${esc(check.title)}</span>
      <span class="health-nav-count">${(check.count ?? 0).toLocaleString()}</span>
    </button>`;
  }).join('');
  body.innerHTML = `<div class="health-layout">
    <nav class="health-nav" role="tablist" aria-label="检查结果" aria-orientation="vertical">${menu}</nav>
    <div class="health-main" id="health-panel" role="tabpanel" aria-labelledby="health-tab-${shown.check}">${healthSection(shown)}</div>
  </div>`;
  // A preview or a lookup's review open before stays open, on its own check's page.
  for (const [check, open] of Object.entries(healthPreviews)) {
    if (check !== shown.check) continue;
    if (open.lookupRun) renderHealthLookups(open.lookupRun);
    else if (open.data) renderHealthPreview(check);
  }
}

// The check picked from the menu, or the first with findings once it has none left.
function healthShownCheck() {
  const checks = healthReport.checks;
  return checks.find(check => check.check === healthPicked) ?? checks[0];
}

function pickHealthCheck(name, focus = false) {
  if (!healthReport?.checks.some(check => check.check === name)) return;
  healthPicked = name;
  ambientStoreSet(HEALTH_PICKED_KEY, name);
  renderHealth();
  if (focus) document.getElementById(`health-tab-${name}`)?.focus();
}

// What a check offers: its fix-all button, and a lookup for songs a fill cannot reach.
function healthFixes(check) {
  const can = healthReport.can || {};
  const busy = healthReport.run?.state === 'running';
  const songs = check.songs || [];
  const lookUp = can.lookUp && songs.length && ['noTrackNumber', 'noYear', 'noGenre', 'noAlbumArtist'].includes(check.check)
    ? (songs.length === 1 ? "查找 1 首歌曲" : `查找所有 ${healthPlural(songs.length, 'song')}`) : null;
  let all = null;
  if (check.check === 'duplicates' && can.remove) all = check.fixAllLabel;
  if (check.check === 'splitAlbums' && can.joinAlbums) all = check.fixAllLabel;
  if (check.check === 'noCover' && can.addCover) all = check.fixAllLabel;
  if (check.check === 'noLength' && can.upgrade) all = check.fixAllLabel;
  if (['noYear', 'noGenre', 'noAlbumArtist'].includes(check.check) && can.edit && check.fixAllLabel) all = check.fixAllLabel;
  if (check.check === 'tags' && can.edit && check.fixAllLabel) all = check.fixAllLabel;
  return { all, lookUp, busy };
}

// Who can fix a check, and why a fix is not offered here: the server's words, one line each.
function healthWhyNot(check, fixes) {
  const can = healthReport.can || {};
  if (fixes.all) return '';
  // The server says who can fix it, unless the banner above the findings already does.
  if (check.whoCanFix) return check.whoCanFix;
  if (can.why) return '';
  if (['noYear', 'noGenre', 'noAlbumArtist'].includes(check.check) && can.edit && !check.fixAllLabel)
    return "这里没有歌曲与之一致的专辑，所以只能查找。";
  if (check.check === 'tags' && can.edit && check.noneSure) return check.noneSure;
  return '';
}

// The words under a check's title: what the fix does (or the advice, where there is no hand
// line), who can fix it, and what to do by hand.
function healthWords(check, fixable, whyNot) {
  const lead = fixable ? check.fixMeaning : (check.handLine ? '' : check.advice);
  const open = whyNot.includes('Library actions')
    ? " <button type=\"button\" class=\"link-button\" data-open-tab=\"libraryactions\">打开库操作</button>" : '';
  return [
    lead ? `<div class="set-info-d">${esc(lead)}</div>` : '',
    whyNot ? `<div class="set-info-d hw-who">${esc(whyNot)}${open}</div>` : '',
    check.handLine && !fixable ? `<div class="set-info-d${lead || whyNot ? ' hw-hand' : ''}">${esc(check.handLine)}</div>` : '',
  ].join('');
}

function healthSection(check) {
  if (check.check === 'versions') return healthVersionSection(check);
  const fixes = healthFixes(check);
  const fixable = fixes.all || fixes.lookUp || (check.check === 'tags' && healthReport.can?.edit);
  const whyNot = healthWhyNot(check, fixes);
  const buttons = [
    fixes.lookUp ? `<button class="btn btn-ghost" type="button" data-health-lookup-all="${check.check}"${fixes.busy ? ' disabled' : ''}>${icon('i-magnifying-glass')}<span>${esc(fixes.lookUp)}</span></button>` : '',
    fixes.all ? `<button class="btn btn-primary" type="button" data-health-fix-all="${check.check}"${fixes.busy ? ' disabled' : ''}>${icon('i-check')}<span>${esc(fixes.all)}</span></button>` : '',
  ].join('');
  return `
    <div class="set-section health-check" data-check="${check.check}">
      <div class="set-head">
        <h3 class="set-title">${esc(check.title)}</h3>
        <p class="set-desc"><strong class="health-count">${esc(check.countLabel)}.</strong> ${esc(check.meaning)}</p>
      </div>
      <div class="set-card">
        <div class="set-row">
          <div class="set-info">
            <div class="set-info-t">${fixable ? "修复它们" : "该怎么办"}</div>
            ${healthWords(check, fixable, whyNot)}
            ${fixable ? "<div class=\"set-info-more\">下面的每个修复都会首先显示它更改的内容。每个项目上的按钮单独修复该项目。</div>" : ''}
            ${fixes.lookUp ? "<div class=\"set-info-more\">查找一首歌曲需要几秒钟并在服务器上运行，因此你可以离开此页面。它所发现的东西在这里等待着你去查看；在你说之前什么都不会写。</div>" : ''}
          </div>
          ${buttons ? `<div class="set-ctrl health-ctrl">${buttons}</div>` : ''}
        </div>
        ${check.check === 'tags' ? "<div class=\"set-row\"><div class=\"set-info-d\">更改每小时播放多少首歌曲Soulcold检查下面<a class=\"link-button\" href=\"#health/tag-check\">标签检查</a>。</div></div>" : ''}
        ${healthKeepRatedRow(check)}
        <div class="set-row stack health-preview" id="health-preview-${check.check}" hidden></div>
        ${fixable && check.handLine ? `<div class="set-row health-hand-row"><div class="set-info-d hw-hand">${esc(check.handLine)}</div></div>` : ''}
      </div>
      ${healthItems(check)}
    </div>`;
}

// The switch beside Fix on the duplicates page, saved as a setting the moment it changes. While a
// save of it runs, a redraw keeps the switch where the person left it.
function healthKeepRatedRow(check) {
  if (check.check !== 'duplicates' || !check.keepRatedLabel || !(healthReport.can || {}).remove) return '';
  const on = inlineBusy('keep-rated') ? !!document.getElementById('health-keep-rated')?.checked : !!check.keepRated;
  return `<div class="set-row" data-own-save>
          <div class="set-info">
            <div class="set-info-t" id="health-keep-rated-label">${esc(check.keepRatedLabel)}</div>
            <div class="set-info-d" id="health-keep-rated-meaning">${esc(check.keepRatedMeaning)}</div>
            <div class="set-info-more">${esc(check.keepRatedMore)}</div>
          </div>
          <span class="set-saved" role="status"></span>
          <label class="switch"><input type="checkbox" id="health-keep-rated" aria-labelledby="health-keep-rated-label" aria-describedby="health-keep-rated-meaning"${on ? ' checked' : ''} /><span class="sw-track"></span><span class="sw-thumb"></span></label>
        </div>`;
}

const healthKeepRated = () => !!healthReport?.checks.find(check => check.check === 'duplicates')?.keepRated;

function healthMore(check, total) {
  const shown = healthShown[check] ?? healthPage(check);
  if (total <= shown) return '';
  return `<div class="health-more"><button class="btn btn-ghost btn-sm" type="button" data-health-more="${check}">显示 ${Math.min(healthPage(check), total - shown).toLocaleString()} 更多 ${(total - shown).toLocaleString()}</button></div>`;
}

function healthItems(check) {
  const shown = healthShown[check.check] ?? healthPage(check.check);
  const can = healthReport.can || {};
  const busy = healthReport.run?.state === 'running';
  const off = busy ? ' disabled' : '';
  if (check.check === 'duplicates') {
    const cards = check.sets.slice(0, shown).map(set => {
      const copies = set.copies.map(id => {
        const song = healthSong(id);
        const kept = id === set.keep;
        const side = kept
          ? "<span class=\"dl-badge good\">保留</span>"
          : can.remove ? `<button class="btn btn-ghost btn-sm" type="button" data-health-keep="${esc(set.key)}" data-id="${esc(id)}"${off}>留着这个</button>` : '';
        return healthRow(song, `<div class="dl-sub">${esc(song.quality)}</div>`, side);
      }).join('');
      const fix = can.remove ? `<div class="health-actions"><button class="btn btn-sm" type="button" data-health-fix-set="${esc(set.key)}"${off}>修复这些副本</button></div>` : '';
      return `
<div class="health-group">
<div class="acq-head"><div class="dl-title">${esc(set.heading)}</div><span class="dl-badge state">${esc(set.basis)}</span></div>
 <div class="dl-sub">${esc(set.summary)}</div>
<div class="health-copies">${copies}</div>
 <div class="dl-sub">${esc(set.line)}${set.note ? ` ${esc(set.note)}` : ''}</div>
${fix}
</div>`;
    }).join('');
    return `<div class="health-groups">${cards}</div>${healthMore(check.check, check.sets.length)}`;
  }
  if (check.check === 'splitAlbums') {
    const cards = check.albums.slice(0, shown).map(album => {
      const parts = album.parts.map((part, index) => {
        const first = healthSong(part.songs[0]);
        const titles = part.songs.map(id => healthSong(id).title).join(', ');
        return `<div class="health-part">
 <div class="dl-by">${index === 0 && !album.crossLibrary ? "加入到： " : ''}${esc(healthPlural(part.songs.length, 'song'))}，专辑艺人 ${esc(first.albumArtist || 'none')}${first.year ? `, ${first.year}` : ''}</div>
 <div class="dl-sub">${esc(titles)}</div>
</div>`;
      }).join('');
      const join = healthJoinButton(album, can, off);
      return `
<div class="health-group">
<div class="acq-head"><div class="dl-title">${esc(album.heading)}</div></div>
 <div class="dl-sub">${esc(album.summary)}</div>
<div class="health-copies">${parts}</div>
${album.crossLibrary ? '' : `<div class="dl-sub">${esc(album.join.words)}</div>`}
 ${join}
</div>`;
    }).join('');
    return `<div class="health-groups">${cards}</div>${healthMore(check.check, check.albums.length)}`;
  }
  if (check.check === 'tags') return healthTagItems(check);
  const fills = new Map((check.fills || []).map(fill => [fill.id, fill]));
  const rows = check.songs.slice(0, shown).map(id => {
    const song = healthSong(id);
    const fill = fills.get(id);
    const buttons = [
      fill && can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-health-fill="${check.check}" data-id="${esc(id)}"${off}>填写</button>` : '',
      can.lookUp && check.check !== 'noLength' && check.check !== 'noCover' ? `<button class="btn btn-ghost btn-sm" type="button" data-health-lookup="${check.check}" data-id="${esc(id)}"${off}>向上看</button>` : '',
      check.check === 'noCover' && can.addCover ? `<button class="btn btn-ghost btn-sm" type="button" data-health-cover="${esc(id)}"${off}>找封面</button>` : '',
      check.check === 'noLength' && can.upgrade ? `<button class="btn btn-ghost btn-sm" type="button" data-health-upgrade="${esc(id)}"${off}>寻找更高品质</button>` : '',
    ].join('');
    const extra = fill ? `<div class="dl-sub">来自专辑：${esc(fill.words)}</div>` : '';
    return healthRow(song, extra, buttons ? `<div class="health-actions">${buttons}</div>` : '');
  }).join('');
  return `<div class="dl-list health-songs">${rows}</div>${healthMore(check.check, check.songs.length)}`;
}

// ── the version check ────────────────────────────────────────────
// Songs whose file is not the version its tags say, and imported songs pointing at another
// version. Filters with counts, a pick per row and Select all, and per row or for the picked
// ones: Retag as what it is, Replace with the right version, Keep. Nothing runs by itself.
let versionFilter = 'all';
const versionPicked = new Set();

function versionItemsShown(check) {
  if (versionFilter === 'imports') return [];
  return (check.items || []).filter(item => versionFilter === 'all' || item.problem === versionFilter);
}

function versionImportsShown(check) {
  return versionFilter === 'all' || versionFilter === 'imports' ? (check.imports || []) : [];
}

function healthVersionSection(check) {
  const can = healthReport.can || {};
  const off = healthReport.run?.state === 'running' ? ' disabled' : '';
  const items = versionItemsShown(check);
  const imports = versionImportsShown(check);
  for (const id of [...versionPicked]) if (!items.some(item => item.id === id)) versionPicked.delete(id);
  const filters = (check.filters || []).filter(f => f.id === 'all' || f.count > 0).map(f => {
    const on = f.id === versionFilter;
    return `<button class="btn btn-ghost btn-sm version-filter" type="button" data-version-filter="${esc(f.id)}" aria-pressed="${on}">${on ? icon('i-check') : ''}<span>${esc(f.label)}</span><span class="version-filter-count">${f.count.toLocaleString()}</span></button>`;
  }).join('');
  const picked = versionPicked.size;
  const allPicked = items.length > 0 && items.every(item => versionPicked.has(item.id));
  const anyRetag = items.some(item => versionPicked.has(item.id) && item.canRetag);
  const bar = items.length ? `<div class="version-bar" role="group" aria-label="已选歌曲">
 <label class="lossy-check"><input type="checkbox" id="version-pick-all"${allPicked ? ' checked' : ''} /><span>选择所有显示的（${items.length.toLocaleString()}）</span></label>
 <span class="version-picked" aria-live="polite">${picked ? `${healthPlural(picked, 'song')} 已选中` : "没有被选中"}</span>
<div class="health-actions">
${can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-version-bulk="retag"${picked && anyRetag ? '' : ' disabled'}${off}>${esc(check.retagLabel)}</button>` : ''}
${can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-version-bulk="replace"${picked ? '' : ' disabled'}${off}>${esc(check.replaceLabel)}</button>` : ''}
 <button class="btn btn-ghost btn-sm" type="button" data-version-bulk="keep"${picked ? '' : ' disabled'}>${esc(check.keepLabel)}</button>
</div>
</div>` : '';
  const shown = healthShown.versions ?? healthPage('versions');
  const rows = items.slice(0, shown).map(item => {
    const song = healthSong(item.id);
    const lines = [
      `<div class="dl-sub"><strong>${esc(item.problemLabel)}。</strong>${esc(item.words)}</div>`,
      item.is ? `<div class="dl-sub">是<strong>${esc(item.is)}</strong>。</div>` : '',
      item.cover ? "<div class=\"dl-sub\">替换封面由其艺人放置专辑自己的封面，或者在没有封面时使用Soulcold绘制的封面。撤消会将其恢复。</div>"
        : item.retag?.length ? `<div class="dl-sub">重新标记写入${esc(item.retag.map(change => change.words).join('; '))}。</div>` : "<div class=\"dl-sub\">没有什么说明它到底是什么，所以它可以被替换或保留。</div>",
    ].join('');
    const pick = `<label class="lossy-check version-pick-label"><input type="checkbox" class="pick version-pick" data-id="${esc(item.id)}"${versionPicked.has(item.id) ? ' checked' : ''} aria-label="挑选 ${esc(song.title)}" /><span>挑选</span></label>`;
    const badge = `<span class="dl-badge ${item.heard ? 'good' : 'warn'}">${esc(item.sureLabel)}</span>`;
    const buttons = item.cover ? [
      can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-version-cover="${esc(item.id)}"${off}>${esc(check.replaceCoverLabel)}</button>` : '',
      `<button class="btn btn-ghost btn-sm" type="button" data-version-keep-cover="${esc(item.id)}">${esc(check.keepLabel)}</button>`,
    ].join('') : [
      can.edit && item.canRetag ? `<button class="btn btn-ghost btn-sm" type="button" data-version-retag="${esc(item.id)}"${off}>${esc(check.retagLabel)}</button>` : '',
      can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-version-replace="${esc(item.id)}"${off}>${esc(check.replaceLabel)}</button>` : '',
      `<button class="btn btn-ghost btn-sm" type="button" data-version-keep="${esc(item.id)}">${esc(check.keepLabel)}</button>`,
      `<button class="btn btn-ghost btn-sm" type="button" data-version-check="${esc(item.id)}">${esc(check.checkNowLabel)}</button>`,
    ].join('');
    return healthRow(song, lines, `${badge}${pick}<div class="health-actions">${buttons}</div>`);
  }).join('');
  const importRows = imports.map(item => {
    const right = item.right
      ? `<div class="dl-sub">正确版本：<strong>${esc(item.right.title)}</strong>${item.right.album ? ` 在 ${esc(item.right.album)}` : ''}${item.right.where === 'removed' ? ", 在最近删除的" : "，在曲库"}.</div>`
      : "<div class=\"dl-sub\">该库没有该版本的文件，再次匹配会丢失；打开获取列表中缺少的歌曲以获取它。</div>";
    const buttons = [
      item.right?.where === 'removed' && can.edit ? `<button class="btn btn-ghost btn-sm" type="button" data-version-putback="${esc(item.right.id)}" data-owner="${esc(item.owner)}">${esc(check.putBackLabel)}</button>` : '',
      `<button class="btn btn-ghost btn-sm" type="button" data-version-rematch="${esc(item.owner)}">${esc(check.rematchLabel)}</button>`,
    ].join('');
    const by = [item.artist, item.album].filter(Boolean).map(esc).join(" <span class=\"dl-dash\">·</span> ");
    return `<div class="dl-item health-item">
<div class="dl-main">
<div class="dl-title">${esc(item.title)}</div>
${by ? `<div class="dl-by">${by}</div>` : ''}
 <div class="dl-sub">在${esc(item.listName)}${item.owner ? ` (${esc(item.owner)})` : ''}。 ${esc(item.words)}</div>
${right}
</div>
 <div class="dl-side"><div class="health-actions">${buttons}</div></div>
</div>`;
  }).join('');
  const importBlock = imports.length ? `<div class="version-imports">
<h4 class="set-info-t">${esc(check.importsTitle)}</h4>
<p class="set-info-d">${esc(check.importsMeaning)}</p>
 <div class="dl-list health-songs">${importRows}</div>
</div>` : '';
  return `
<div class="set-section health-check" data-check="versions">
<div class="set-head">
<h3 class="set-title">${esc(check.title)}</h3>
 <p class="set-desc"><strong class="health-count">${esc(check.countLabel)}.</strong>${esc(check.meaning)}</p>
</div>
<div class="set-card">
 <div class="set-row">
<div class="set-info">
<div class="set-info-t">做什么</div>
 <div class="set-info-d">${esc(check.advice)}</div>
<div class="set-info-more">Retag 与其他修复程序进行相同的不可撤消编辑。 Replace 通过下载检查找到标签名称的版本；旧文件在最近删除中等待。</div>
 </div>
 </div>
 ${healthVersionFindRow()}
 <div class="set-row stack health-preview" id="health-preview-versions" hidden></div>
</div>
<div class="version-filters" role="group" aria-label="显示">${filters}</div>
 ${bar}
${items.length ? `<div class="dl-list health-songs">${rows}</div>${healthMore('versions', items.length)}` : ''}
${importBlock}
</div>`;
}

// Check one song now: find it by its title or artist, then check it.
function healthVersionFindRow() {
  return `<div class="set-row stack version-find">
 <div class="set-info">
<div class="set-info-t" id="version-find-label">立即检查一首歌曲</div>
<div class="set-info-d">它的标签和版本，无论上面的节奏如何。需要几秒钟。</div>
 </div>
 <form class="version-find-form" data-version-find-form>
 <input type="search" id="version-find-q" aria-labelledby="version-find-label" placeholder="标题或艺人" autocomplete="off" />
 <button class="btn btn-ghost" type="submit">${icon('i-magnifying-glass')}<span>查找</span></button>
</form>
<div id="version-find-results" aria-live="polite"></div>
 </div>`;
}

async function versionPost(path, body, where) {
  const { ok, data } = await healthCall(path, body);
  if (!ok) {
    if (where) note(where, serverWords(data, "不能那样做。稍后再试一次。"), 'error');
    else showHealthResult(serverWords(data, "不能那样做。稍后再试一次。"), false);
  }
  return { ok, data };
}

async function versionFind(query) {
  const box = document.getElementById('version-find-results');
  if (!box) return;
  if (!query.trim()) { box.innerHTML = ''; return; }
  box.innerHTML = stateBlock('loading', "在你的曲库中查找...");
  const { ok, data } = await healthCall('/api/admin/health/versions/find', { id: query.trim() });
  if (!ok) { box.innerHTML = stateBlock('error', serverWords(data, "不能那样做。稍后再试一次。")); return; }
  if (!data.songs?.length) { box.innerHTML = "<p class=\"set-info-d\">库中没有匹配的歌曲。</p>"; return; }
  box.innerHTML = `<div class="dl-list">${data.songs.map(song => healthRow(song, '', `<div class="health-actions"><button class="btn btn-ghost btn-sm" type="button" data-version-check="${esc(song.id)}">立即查看</button></div>`)).join('')}</div>`;
}

async function versionCheckNow(id, button) {
  const label = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Checking…'; }
  const { ok, data } = await versionPost('/api/admin/health/versions/check', { id }, button?.closest('.dl-item'));
  if (!ok) { if (button) { button.disabled = false; button.textContent = label; } return; }
  showHealthResult(`${data.title}: ${data.words}`, false);
  loadHealth();
}

function versionReplaceAsk(ids) {
  const holder = healthPreviewHolder('versions');
  if (!holder) return;
  holder.hidden = false;
  holder.innerHTML = `<div class="set-info">
 <div class="set-info-t">将 ${esc(healthPlural(ids.length, 'song'))} 替换为标签名称的版本？</div>
 <div class="set-info-d">Soulcold 通过下载检查查找每一个并拒绝另一次拍摄。那里的文件现在转到最近删除，在那里放回撤消它。</div>
</div>
<div class="form-actions health-preview-actions">
 <button class="btn btn-ghost" type="button" data-health-cancel="versions">取消</button>
<button class="btn btn-primary" type="button" data-version-replace-go="${esc(ids.join(','))}">${icon('i-check')}<span>更换${esc(healthPlural(ids.length, 'song'))}</span></button>
</div>`;
  holder.scrollIntoView({ block: 'nearest' });
}

async function versionReplace(ids, button) {
  if (button) button.disabled = true;
  const { ok, data } = await versionPost('/api/admin/health/versions/replace', { ids }, button?.closest('.health-preview'));
  if (!ok) { if (button) button.disabled = false; return; }
  closeHealthPreview('versions');
  ids.forEach(id => versionPicked.delete(id));
  showHealthResult(data.words, false);
}

async function versionKeep(ids) {
  const check = healthReport?.checks.find(entry => entry.check === 'versions');
  const covers = new Set((check?.items || []).filter(item => item.cover).map(item => item.id));
  const coverIds = ids.filter(id => covers.has(id));
  const songIds = ids.filter(id => !covers.has(id));
  let kept = 0;
  if (coverIds.length) {
    const answer = await versionPost('/api/admin/health/versions/keepcover', { ids: coverIds });
    if (!answer.ok) return;
    kept += answer.data.kept;
  }
  const { ok, data } = songIds.length ? await versionPost('/api/admin/health/versions/keep', { ids: songIds }) : { ok: true, data: { kept: 0 } };
  if (!ok) return;
  data.kept += kept;
  ids.forEach(id => versionPicked.delete(id));
  showHealthResult(`将 ${healthPlural(data.kept, 'song')} 保留为 ${data.kept === 1 ? "是的" : "他们是"}。 ${data.kept === 1 ? "它是" : "他们是"} 仅当文件更改时才再次询问。`, false);
  loadHealth();
}

function versionHandle(target, d) {
  if (d.versionFilter) { versionFilter = d.versionFilter; healthShown.versions = undefined; renderHealth(); return true; }
  if (d.versionRetag) { openHealthPreview('versions', { keys: [d.versionRetag] }); return true; }
  if (d.versionReplace) { versionReplaceAsk([d.versionReplace]); return true; }
  if (d.versionReplaceGo) { versionReplace(d.versionReplaceGo.split(','), target); return true; }
  if (d.versionKeep) { versionKeep([d.versionKeep]); return true; }
  if (d.versionKeepCover) { versionKeep([d.versionKeepCover]); return true; }
  if (d.versionCover) {
    target.disabled = true;
    target.textContent = 'Replacing…';
    versionPost('/api/admin/health/versions/cover', { ids: [d.versionCover] }, target.closest('.dl-item'))
      .then(({ ok, data }) => { if (ok) { showHealthResult(data.words, false); loadHealth(); } else { target.disabled = false; target.textContent = "更换封面"; } });
    return true;
  }
  if (d.versionCheck) { versionCheckNow(d.versionCheck, target); return true; }
  if (d.versionBulk) {
    const ids = [...versionPicked];
    if (!ids.length) return true;
    const check = healthReport.checks.find(entry => entry.check === 'versions');
    const covers = new Set((check?.items || []).filter(item => item.cover).map(item => item.id));
    const songs = ids.filter(id => !covers.has(id));
    if (d.versionBulk === 'retag' && songs.length) openHealthPreview('versions', { keys: songs });
    if (d.versionBulk === 'replace' && songs.length) versionReplaceAsk(songs);
    if (d.versionBulk === 'keep') versionKeep(ids);
    return true;
  }
  if (d.versionPutback) {
    target.disabled = true;
    versionPost('/api/admin/health/versions/putback', { id: d.versionPutback, owner: d.owner || null }, target.closest('.dl-item'))
      .then(({ ok, data }) => { if (ok) { showHealthResult(data.words, false); loadHealth(); } else target.disabled = false; });
    return true;
  }
  if (d.versionRematch !== undefined) {
    target.disabled = true;
    versionPost('/api/admin/health/versions/rematch', { owner: d.versionRematch || null }, target.closest('.dl-item'))
      .then(({ ok, data }) => { if (ok) { showHealthResult(data.words, false); loadHealth(); } else target.disabled = false; });
    return true;
  }
  return false;
}

// Each song the tag check found: what its audio is, what disagrees, what the fix writes.
function healthTagItems(check) {
  const shown = healthShown[check.check] ?? healthPage(check.check);
  const can = healthReport.can || {};
  const off = healthReport.run?.state === 'running' ? ' disabled' : '';
  const rows = check.items.slice(0, shown).map(item => {
    const song = healthSong(item.id);
    const heard = item.heard ? `<div class="dl-sub">音频为${esc(item.heard)}。</div>` : '';
    const rules = item.rules.map(rule => `<div class="dl-sub"><strong>${esc(rule.label)}。</strong>${esc(rule.words)}</div>`).join('');
    const writes = item.changes.length
      ? `<div class="dl-sub">写入${esc(item.changes.map(change => change.words).join('; '))}。</div>`
      : "<div class=\"dl-sub\">音频没有说要写什么，所以这个等你。</div>";
    const badge = item.sure ? "<span class=\"dl-badge good\">当然</span>" : '';
    const use = can.edit && item.changes.length
      ? `<button class="btn btn-ghost btn-sm" type="button" data-health-tags-use="${esc(item.id)}"${off}>${esc(check.useLabel)}</button>` : '';
    return healthRow(song, heard + rules + writes, `${badge}${use ? `<div class="health-actions">${use}</div>` : ''}`);
  }).join('');
  return `<div class="dl-list health-songs">${rows}</div>${healthMore(check.check, check.items.length)}`;
}

// A song row, as Fetched songs draws one: its title, who and where, then what can be done.
function healthRow(song, extra, side) {
  const by = [song.artist, song.album].filter(Boolean).map(esc).join(" <span class=\"dl-dash\">·</span> ");
  const badge = song.quality ? `<span class="dl-badge ${song.lossless ? 'flac' : 'mp3'}">${esc(String(song.quality).split(',')[0])}</span>` : '';
  return `<div class="dl-item health-item">
<div class="dl-main">
<div class="dl-title">${esc(song.title)}</div>
${by ? `<div class="dl-by">${by}</div>` : ''}
 ${song.path ? `<div class="dl-path" title="${esc(song.path)}">${esc(song.path)}</div>` : ''}
${extra}
</div>
<div class="dl-side">${badge ? `<div class="dl-tags">${badge}</div>` : ''}${side}</div>
 </div>`;
}

// ── previews ─────────────────────────────────────────────────────
// Each preview opens in its finding's card and asks the server what the fix would do. Cancel
// closes it; the primary button runs exactly the steps shown.
let healthPreviews = {};

function healthPreviewHolder(check) {
  return document.getElementById(`health-preview-${check}`);
}

// Opens or closes a check's preview holder. The card's by-hand line is advice for the card at rest,
// so it is out of the way while a preview is open and comes back when the preview closes.
function setHealthPreviewOpen(holder, open) {
  holder.hidden = !open;
  const hand = holder.parentElement?.querySelector('.health-hand-row');
  if (hand) hand.hidden = open;
}

function closeHealthPreview(check) {
  const holder = healthPreviewHolder(check);
  if (holder) { setHealthPreviewOpen(holder, false); holder.innerHTML = ''; }
  delete healthPreviews[check];
}

async function openHealthPreview(check, request) {
  const holder = healthPreviewHolder(check);
  if (!holder) return;
  const scope = healthScope || 'shared';
  const scopeSeq = healthScopeSeq;
  if (check === 'duplicates' && request.keepRated === undefined) request = { ...request, keepRated: healthKeepRated() };
  setHealthPreviewOpen(holder, true);
  holder.innerHTML = stateBlock('loading', "弄清楚这会改变什么......");
  holder.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  const { ok, data } = await healthCall('/api/admin/health/preview', { check, scope, ...request });
  if (scopeSeq !== healthScopeSeq) return;
  if (!ok) {
    holder.innerHTML = `${stateBlock('error', serverWords(data, "不能那样做。稍后再试一次。"))}${healthPreviewButtons(check, null)}`;
    return;
  }
  healthPreviews[check] = { request, data };
  renderHealthPreview(check);
}

function healthPreviewButtons(check, go, enabled = true) {
  return `<div class="form-actions health-preview-actions">
 <button class="btn btn-ghost" type="button" data-health-cancel="${check}">取消</button>
 ${go ? `<button class="btn btn-primary" type="button" data-health-go="${check}"${enabled ? '' : ' disabled'}>${icon('i-check')}<span>${esc(go)}</span></button>` : ''}
</div>`;
}

function healthLines(lines, limit = 120) {
  const shown = lines.slice(0, limit).join('');
  return shown + (lines.length > limit ? `<p class="set-info-d">还有${(lines.length - limit).toLocaleString()}更多。</p>` : '');
}

// The split albums' join plans. The server's line about a library server that groups albums by
// folder goes under the words of the one album a Join previews, a step quieter, and once above
// the list of a Fix all.
function healthAlbumPlans(albums, request) {
  const one = !!(request && request.keys && request.keys.length);
  const plans = healthLines(albums.map(album => `<div class="health-plan">
<div class="set-info-t">${esc(album.heading)}</div>
<div class="set-info-d">${esc([...album.reasons, album.words].join(' '))}</div>
 ${one && album.sheetLine ? `<div class="set-info-d hw-hand">${esc(album.sheetLine)}</div>` : ''}
${album.diff.map(part => `<div class="config-table health-diff" style="--cols: 2">
<div class="config-row config-row-head"><span>${esc(healthPlural(part.songs, 'song'))}搬家</span><span>现在</span><span>之后</span></div>
 ${part.fields.map(field => `<div class="config-row${field.now !== field.after ? ' changes' : ''}"><span class="key">${esc(field.label)}</span><span class="value${field.now ? '' : ' empty'}">${esc(field.now ?? 'none')}</span><span class="value${field.after ? '' : ' empty'}">${esc(field.after ?? 'none')}</span></div>`).join('')}
</div>`).join('')}
</div>`));
  const line = one ? null : albums.map(album => album.sheetLine).find(Boolean);
  return (line ? `<div class="set-info-d hw-hand">${esc(line)}</div>` : '') + plans;
}

// A split album's Join button: none for an album whose songs are in different libraries, which
// no join can make one.
function healthJoinButton(album, can, off) {
  if (!can.joinAlbums || album.crossLibrary) return '';
  return `<div class="health-actions"><button class="btn btn-sm" type="button" data-health-join="${esc(album.key)}"${off}>加入此专辑</button></div>`;
}

function renderHealthPreview(check) {
  const holder = healthPreviewHolder(check);
  const preview = healthPreviews[check];
  if (!holder || !preview) return;
  // A redraw rebuilds the card with the holder closed; a preview that was open stays open.
  setHealthPreviewOpen(holder, true);
  const data = preview.data;
  let detail = '';
  let choices = '';
  if (data.sets) {
    const one = data.sets.length === 1;
    const skipped = data.skippedLine ? `<div class="set-info-d"><strong>${esc(data.skippedLine)}</strong></div>` : '';
    detail = skipped + healthLines(data.sets.map(set => `<div class="health-plan">
<div class="set-info-t">${esc(set.heading)}</div>
<div class="set-info-d">${esc(one ? set.why : set.line)}${set.note ? ` ${esc(set.note)}` : ''}</div>
 ${healthStaysAndGoes(set)}
${one && !set.skipped ? healthDuplicateDetail(set) : ''}
</div>`));
    if (one && !data.sets[0].skipped) choices = healthDuplicateChoices(data.sets[0], preview.request);
  } else if (data.albums) {
    detail = healthAlbumPlans(data.albums, preview.request);
  } else if (data.lines) {
    detail = `<div class="health-plan">${healthLines(data.lines.map(line => `<div class="set-info-d"><strong>${esc(line.title)}</strong>: ${esc(line.words)}</div>`))}</div>`;
  }
  const why = data.canFix === false && data.why ? `<div class="notice notice-warn">${esc(data.why)}</div>` : '';
  const steps = (data.steps || []).length;
  holder.innerHTML = `
<div class="set-info">
<div class="set-info-t">${esc(data.title)}</div>
${data.meaning ? `<div class="set-info-d">${esc(data.meaning)}</div>` : ''}
 </div>
${why}
${detail ? `<div class="health-plans">${detail}</div>` : ''}
${choices}
${healthPreviewButtons(check, data.canFix === false ? null : data.go, steps > 0 || !!data.upgrade)}`;
  const plans = holder.querySelector?.('.health-plans');
  if (plans) updateHealthPlansFade(plans);
  return true;
}

// Every copy of one set by name, in what stays and what goes to the trash, with who starred or
// rated it.
function healthStaysAndGoes(set) {
  if (!set.kept) return '';
  const line = copy => `<li><span>${esc(copy.name)}</span>${copy.album ? ` <span class="dl-dash">·</span> ${esc(copy.album)}` : ''}${copy.marks ? ` <span class="dl-badge good">${esc(copy.marks)}</span>` : ''}${copy.soundMovesIn ? " <span class=\"dl-badge state\">其声音移入保留的副本中</span>" : ''}</li>`;
  const list = (title, copies) => `<div class="health-fate"><div class="set-info-d"><strong>${title}</strong></div><ul>${copies.map(line).join('')}</ul></div>`;
  return list('Stays', set.kept) + (set.removed.length ? list("去垃圾桶", set.removed) : '');
}

// One set of copies: every tag of every copy side by side, and what the kept copy ends with.
function healthDuplicateDetail(set) {
  const diff = set.diff;
  if (!diff) return '';
  const cols = diff.copies.length + 1;
  const head = diff.copies.map(copy => `<span>${copy.kept ? "保留， " : ''}${esc(copy.quality)}</span>`).join('');
  const rows = diff.rows.map(row => `<div class="config-row${row.changes ? ' changes' : ''}">
    <span class="key">${esc(row.label)}</span>
    ${row.values.map(value => `<span class="value${value ? '' : ' empty'}">${esc(value ?? 'none')}</span>`).join('')}
    <span class="value${row.after ? '' : ' empty'}">${esc(row.after ?? 'none')}</span>
  </div>`).join('');
  return `<div class="config-table health-diff" style="--cols: ${cols}">
 <div class="config-row config-row-head"><span>标签</span>${head}<span>之后</span></div>
${rows}
 </div>`;
}

// The choices a set's preview carries: the blanks the kept copy can take from the others, and a
// pick where the copies disagree. They sit in the preview's footer, above its buttons, so a
// long list of tags never scrolls them out of sight.
function healthDuplicateChoices(set, request) {
  if (!set.diff) return '';
  const picked = request.fills ?? set.fills.map(fill => fill.tag);
  const fills = set.fills.length ? `<div class="health-picks">
 <div class="set-info-t">从其他副本中填写</div>
${set.fills.map(fill => `<label class="lossy-check"><input type="checkbox" class="pick" data-health-fill-tag="${esc(fill.tag)}" data-key="${esc(set.key)}"${picked.includes(fill.tag) ? ' checked' : ''} /><span>${esc(fill.words)}</span></label>`).join('')}
</div>` : '';
  const differs = set.differs.length ? `<div class="health-picks">
 <div class="set-info-t">副本不一致的情况</div>
 ${set.differs.map(choice => `<div class="health-choice" role="group" aria-label="${esc(choice.label)}">
      <span class="set-info-d">${esc(choice.label)}</span>
      ${[...new Set(choice.values.map(v => v.value))].map(value => `<button class="btn btn-ghost btn-sm" type="button" data-health-choose="${esc(choice.tag)}" data-key="${esc(set.key)}" data-value="${esc(value)}" aria-pressed="${choice.picked === value}">${esc(value)}</button>`).join('')}
    </div>`).join('')}
 </div>` : '';
  return fills || differs ? `<div class="health-choices">${fills}${differs}</div>` : '';
}

// A long list of plans scrolls inside its box; a soft fade at the edge with more to see says so.
function updateHealthPlansFade(plans) {
  const away = plans.scrollHeight - plans.clientHeight - plans.scrollTop;
  plans.classList.toggle('fade-bottom', away > 1);
  plans.classList.toggle('fade-top', plans.scrollTop > 1);
}

async function runHealthPreview(check) {
  const preview = healthPreviews[check];
  if (!preview) return;
  const data = preview.data;
  const holder = healthPreviewHolder(check);
  const go = holder?.querySelector('[data-health-go]');
  if (data.upgrade) {
    // Better quality's own queue takes these, with its own gates and progress.
    if (go) go.disabled = true;
    const { ok, data: answer } = await healthCall('/api/admin/upgrades', { songs: data.upgrade });
    closeHealthPreview(check);
    showHealthResult(ok
      ? `要求提供更高质量的 ${healthPlural(answer.queued, 'song')} 副本。更好的质量显示了每一件作品的表现。`
      : answer.error || "更好的质量并没有带走他们。", false);
    return;
  }
  await startHealthRun('/api/admin/health/apply', { label: data.label, check, scope: healthScope || 'shared', steps: data.steps }, check);
}

async function startHealthRun(path, body, check) {
  const holder = healthPreviewHolder(check);
  const go = holder?.querySelector('[data-health-go]');
  if (go) go.disabled = true;
  const { ok, data } = await healthCall(path, body);
  if (!ok) {
    if (holder && !holder.hidden) note(holder.querySelector('.health-preview-actions') || holder, serverWords(data, "不能那样做。稍后再试一次。"), 'error');
    else showHealthResult(serverWords(data, "不能那样做。稍后再试一次。"), false);
    if (go) go.disabled = false;
    return;
  }
  if (path.endsWith('/apply') || path.endsWith('/undo')) closeHealthPreview(check);
  document.getElementById('health-result').hidden = true;
  if (healthReport) healthReport.run = data.run;
  renderHealth();
  followHealthRun(data.run, 0);
}

// ── runs ─────────────────────────────────────────────────────────
function renderHealthRun(run) {
  const wrap = document.getElementById('health-run-wrap');
  const list = document.getElementById('health-run');
  if (!wrap || !list) return;
  const running = run?.state === 'running';
  wrap.hidden = !running;
  if (!running) { list.innerHTML = ''; return; }
  const pct = run.total ? Math.round((run.done / run.total) * 100) : 0;
  const lookup = run.kind === 'lookup';
  const unit = lookup ? 'songs' : 'changes';
  const found = lookup ? (run.lookups || []).filter(entry => entry.state === 'found' && entry.changes.length).length : 0;
  // One full-width row: what runs and how far on the left, Stop on the right, so the button
  // never stacks against the bar.
  const where = [
    run.current ? `现在：${esc(run.current)}` : '',
    lookup ? (found ? `到目前为止发现 ${esc(healthPlural(found, 'song'))} 的更改` : "尚未发现任何变化") : '',
  ].filter(Boolean).join(" <span class=\"dl-dash\">·</span> ");
  list.innerHTML = `<div class="acq-card health-run-card">
<div class="acq-art">${icon(lookup ? 'i-magnifying-glass' : 'i-wrench')}</div>
<div class="dl-main">
<div class="health-run-head">
 <div class="dl-title">${esc(run.label)}</div>
<span class="dl-badge state">${run.done.toLocaleString()}共${run.total.toLocaleString()}${unit}</span>
 </div>
<div class="acq-bar" role="progressbar" aria-label="${esc(run.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
${where ? `<div class="dl-sub">${where}</div>` : ''}
 </div>
<button class="btn btn-ghost health-run-stop" type="button" id="health-stop">${lookup ? "停下来回顾一下" : "听完这首歌就停下来"}</button>
</div>`;
}

function followHealthRun(run, undoCount) {
  clearTimeout(healthTimer);
  renderHealthRun(run);
  if (!run) return;
  if (run.state === 'running') {
    if (healthPaneOpen()) healthTimer = setTimeout(pollHealthRun, 1200);
    return;
  }
  if (healthHandledRun === run.id) return;
  const fresh = !healthHandledRun;
  const activeScope = typeof healthScope !== 'undefined' ? (healthScope || 'shared') : 'shared';
  // What a lookup found waits to be looked over, however long ago it ended, until written or closed.
  if (run.kind === 'lookup') {
    if (ambientStoreGet(HEALTH_CLOSED_LOOKUP_KEY) === run.id) {
      healthHandledRun = run.id;
      if (typeof healthHandledRunKind !== 'undefined') healthHandledRunKind = 'lookup';
      return;
    }
    if ((run.scope || 'shared') !== activeScope) return;
    if (renderHealthLookups(run) !== false) {
      healthHandledRun = run.id;
      if (typeof healthHandledRunKind !== 'undefined') healthHandledRunKind = 'lookup';
    }
    return;
  }
  healthHandledRun = run.id;
  if (typeof healthHandledRunKind !== 'undefined') healthHandledRunKind = run.kind || null;
  // A run that ended before this page was opened is not news; one that ended while it watched is.
  if (fresh && run.finishedUtc && Date.now() - Date.parse(run.finishedUtc) > 120000) return;
  // A fix or an undo moved files to the trash or back, so Recently removed reads again.
  loadTrash({ ask: false });
  const text = run.state === 'failed' ? `${run.label} stopped: ${run.error || "出问题了"}.` : run.summary;
  showHealthResult(text, run.kind === 'fix' && undoCount > 0);
}

async function pollHealthRun() {
  const { ok, data } = await healthCall('/api/admin/health/run');
  if (!ok) return;
  const was = healthReport?.run;
  if (healthReport) healthReport.run = data.run;
  if (data.run?.state === 'running') { followHealthRun(data.run, data.undoCount); return; }
  // Finished: the fixed songs leave their findings (the report is read again, which then says
  // how it went), and the buttons come back.
  if (was?.state === 'running' && data.run?.kind !== 'lookup') { loadHealth(); return; }
  renderHealth();
  followHealthRun(data.run, data.undoCount);
}

function showHealthResult(text, undo) {
  const box = document.getElementById('health-result');
  if (!box) return;
  document.getElementById('health-result-text').textContent = text;
  document.getElementById('health-undo').hidden = !undo;
  box.hidden = false;
}

// What a lookup found, each change picked when it fills a blank or the match is sure; nothing
// is written until the button below is pressed.
function renderHealthLookups(run) {
  const activeScope = typeof healthScope !== 'undefined' ? (healthScope || 'shared') : 'shared';
  if ((run.scope || 'shared') !== activeScope) return false;
  const check = run.check || 'noTrackNumber';
  // The review opens on its check's page, which is shown first when it is not.
  if (!healthPreviewHolder(check) && healthReport?.checks.some(entry => entry.check === check)) {
    healthPreviews[check] = { lookupRun: run };
    healthPicked = check;
    renderHealth();
    return true;
  }
  let holder = healthPreviewHolder(check);
  if (!holder) holder = healthPreviewHolder(healthShownCheck()?.check);
  if (!holder) return false;
  const found = run.lookups.filter(lookup => lookup.state === 'found');
  const misses = run.lookups.filter(lookup => lookup.state !== 'found');
  const changes = found.reduce((sum, lookup) => sum + lookup.changes.length, 0);
  const blocks = found.filter(lookup => lookup.changes.length).map(lookup => `<div class="health-plan">
<div class="set-info-t">${esc(lookup.title)}</div>
<div class="set-info-d">${esc(lookup.origin || '')}</div>
 <div class="health-picks">${lookup.changes.map(change => `<label class="lossy-check"><input type="checkbox" class="pick" data-health-lookup-pick data-id="${esc(lookup.id)}" data-title="${esc(lookup.title)}" data-tag="${esc(change.tag)}" data-value="${esc(change.value)}"${change.pick ? ' checked' : ''} /><span>${esc(change.words)}</span></label>`).join('')}</div>
</div>`).join('');
  const summary = !found.length
    ? (misses[0]?.detail || "什么也没找到。")
    : !changes ? "标签已经说明了发现的内容。没什么可改变的。"
      : `找到 ${healthPlural(found.length, 'song')}${run.state === 'stopped' ? `，在${run.total.toLocaleString()}的${healthPlural(run.done, 'song')}之后停止` : ''} 的标签。一定会选择匹配项和空白项；看看剩下的。`;
  const many = found.filter(lookup => lookup.changes.length).length > 1;
  setHealthPreviewOpen(holder, true);
  healthPreviews[holder.id.replace('health-preview-', '')] = { lookupRun: run };
  holder.innerHTML = `
<div class="set-info">
<div class="set-info-t">${esc(run.label)}</div>
 <div class="set-info-d">${esc(summary)}${misses.length && found.length ? ` ${esc(healthPlural(misses.length, 'song'))}什么也没找到。` : ''}</div>
</div>
${many ? `<div class="health-actions health-pick-all">
 <button class="btn btn-ghost btn-sm" type="button" data-health-pick-all="1">全选</button>
 <button class="btn btn-ghost btn-sm" type="button" data-health-pick-all="0">全选</button>
</div>` : ''}
 <div class="health-plans">${blocks}</div>
<div class="form-actions health-preview-actions">
<button class="btn btn-ghost" type="button" data-health-cancel="${holder.id.replace('health-preview-', '')}" data-run="${esc(run.id)}">关闭</button>
 ${changes ? `<button class="btn btn-primary" type="button" data-health-write="${esc(run.check || '')}">${icon('i-check')}<span>写入所选的更改</span></button>` : ''}
</div>`;
  const plans = holder.querySelector?.('.health-plans');
  if (plans) updateHealthPlansFade(plans);
  return true;
}

// A plan list's fades follow where it is scrolled; a scroll does not bubble, so it is caught on
// the way down, and a resize can add or remove the overflow.
document.getElementById('health-body')?.addEventListener('scroll', event => {
  if (event.target.classList?.contains('health-plans')) updateHealthPlansFade(event.target);
}, true);
window.addEventListener('resize', () => document.querySelectorAll('.health-plans').forEach(updateHealthPlansFade));

// A command wider than its box scrolls sideways; a soft fade marks the side with more to see.
function updateCommandFade(code) {
  code.classList.toggle('fade-end', code.scrollWidth - code.clientWidth - code.scrollLeft > 1);
  code.classList.toggle('fade-start', code.scrollLeft > 1);
}
const updateCommandCode = document.getElementById('update-command');
updateCommandCode?.addEventListener('scroll', () => updateCommandFade(updateCommandCode), { passive: true });
window.addEventListener('resize', () => {
  if (updateCommandCode?.classList.contains('is-script')) updateCommandFade(updateCommandCode);
});

function healthWriteLookups(check, holder) {
  const byId = new Map();
  holder.querySelectorAll('[data-health-lookup-pick]:checked').forEach(box => {
    const step = byId.get(box.dataset.id) || { action: 'retag', id: box.dataset.id, title: box.dataset.title, with: {} };
    step.with[box.dataset.tag] = box.dataset.value;
    byId.set(box.dataset.id, step);
  });
  const steps = [...byId.values()];
  if (!steps.length) { note(holder.querySelector('.health-preview-actions'), "没有任何东西被挑选。", 'info'); return; }
  startHealthRun('/api/admin/health/apply', { label: "书写标签", check: check || null, scope: healthScope || 'shared', steps }, holder.id.replace('health-preview-', ''));
}

// ── wiring ───────────────────────────────────────────────────────
document.getElementById('health-library-select')?.addEventListener('change', event => {
  selectHealthScope(event.target.value);
});
document.getElementById('health-refresh')?.addEventListener('click', () => loadHealth({ fresh: true }));
document.getElementById('health-result-close')?.addEventListener('click', () => { document.getElementById('health-result').hidden = true; });
document.getElementById('health-undo')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  const { ok, data } = await healthCall('/api/admin/health/undo', {});
  button.disabled = false;
  if (!ok) { showHealthResult(serverWords(data, "不能那样做。稍后再试一次。"), false); return; }
  document.getElementById('health-result').hidden = true;
  if (healthReport) healthReport.run = data.run;
  followHealthRun(data.run, 0);
});

document.querySelector('section[data-pane="health"]')?.addEventListener('click', event => {
  const target = event.target.closest('button, input');
  if (!target || !healthReport) return;
  const d = target.dataset;
  const checkOf = name => healthReport.checks.find(check => check.check === name);
  if (target.id === 'health-stop') { target.disabled = true; healthCall('/api/admin/health/stop', {}); return; }
  if (d.healthMore) { healthShown[d.healthMore] = (healthShown[d.healthMore] ?? healthPage(d.healthMore)) + healthPage(d.healthMore); renderHealth(); return; }
  if (d.healthPick) { pickHealthCheck(d.healthPick); return; }
  if (d.healthPickAll !== undefined) {
    target.closest('.health-preview')?.querySelectorAll('[data-health-lookup-pick]').forEach(box => { box.checked = d.healthPickAll === '1'; });
    return;
  }
  if (d.healthCancel) {
    if (d.run) ambientStoreSet(HEALTH_CLOSED_LOOKUP_KEY, d.run);
    closeHealthPreview(d.healthCancel);
    return;
  }
  if (d.healthGo) { runHealthPreview(d.healthGo); return; }
  if (d.healthWrite !== undefined) {
    const holder = target.closest('.health-preview');
    const run = healthPreviews[holder.id.replace('health-preview-', '')]?.lookupRun;
    if (run) ambientStoreSet(HEALTH_CLOSED_LOOKUP_KEY, run.id);
    healthWriteLookups(d.healthWrite, holder);
    return;
  }
  if (d.healthFixAll) { openHealthPreview(d.healthFixAll, {}); return; }
  if (d.healthLookupAll) {
    // No ids: the server looks up every song the check found.
    if (!checkOf(d.healthLookupAll)) return;
    startHealthRun('/api/admin/health/lookup', { ids: [], check: d.healthLookupAll, scope: healthScope || 'shared' }, d.healthLookupAll);
    return;
  }
  if (d.healthTagsUse) { openHealthPreview('tags', { keys: [d.healthTagsUse] }); return; }
  if (target.type !== 'checkbox' && versionHandle(target, d)) return;
  if (d.healthFixSet) { openHealthPreview('duplicates', { keys: [d.healthFixSet] }); return; }
  if (d.healthKeep) { openHealthPreview('duplicates', { keys: [d.healthKeep], keep: d.id }); return; }
  if (d.healthJoin) { openHealthPreview('splitAlbums', { keys: [d.healthJoin] }); return; }
  if (d.healthFill) { openHealthPreview(d.healthFill, { keys: [d.id] }); return; }
  if (d.healthCover) { openHealthPreview('noCover', { keys: [d.healthCover] }); return; }
  if (d.healthUpgrade) { openHealthPreview('noLength', { keys: [d.healthUpgrade] }); return; }
  if (d.healthLookup) { startHealthRun('/api/admin/health/lookup', { ids: [d.id], check: d.healthLookup, scope: healthScope || 'shared' }, d.healthLookup); return; }
  // A pick in one set's preview asks again, so the diff shows what the kept copy ends with.
  if (d.healthChoose || d.healthFillTag !== undefined) {
    const preview = healthPreviews.duplicates;
    if (!preview) return;
    const request = { ...preview.request, keys: [d.key] };
    if (d.healthChoose) request.choose = { ...(request.choose || {}), [d.healthChoose]: d.value };
    if (d.healthFillTag !== undefined) {
      request.fills = [...target.closest('.health-choices').querySelectorAll('[data-health-fill-tag]:checked')].map(box => box.dataset.healthFillTag);
    }
    openHealthPreview('duplicates', request);
  }
});

// A pick on the version check's songs, or Select all of the ones shown.
document.getElementById('health-body')?.addEventListener('change', event => {
  const box = event.target;
  if (!healthReport || !(box instanceof HTMLInputElement)) return;
  if (box.classList.contains('version-pick')) {
    if (box.checked) versionPicked.add(box.dataset.id); else versionPicked.delete(box.dataset.id);
    renderHealth();
    document.querySelector(`.version-pick[data-id="${CSS.escape(box.dataset.id)}"]`)?.focus();
    return;
  }
  if (box.id === 'version-pick-all') {
    const check = healthReport.checks.find(entry => entry.check === 'versions');
    const shown = check ? versionItemsShown(check) : [];
    shown.forEach(item => { if (box.checked) versionPicked.add(item.id); else versionPicked.delete(item.id); });
    renderHealth();
    document.getElementById('version-pick-all')?.focus();
  }
});
document.getElementById('health-body')?.addEventListener('submit', event => {
  const form = event.target.closest?.('[data-version-find-form]');
  if (!form) return;
  event.preventDefault();
  versionFind(document.getElementById('version-find-q')?.value || '');
});

// "Keep every rated copy" is saved as a setting as soon as it changes, one request at a time; an
// open preview of the duplicates is worked out again with what was saved.
document.getElementById('health-body')?.addEventListener('change', event => {
  const box = event.target.closest?.('#health-keep-rated');
  if (!box || !healthReport) return;
  const want = box.checked;
  saveInline('keep-rated', {
    was: !want,
    want,
    save: async state => {
      const response = await api('/api/admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ LibraryActions: { KeepRatedCopies: state } }),
      });
      if (!response.ok) throw await failure(response, "不能那样做。稍后再试一次。");
      const duplicates = healthReport?.checks.find(check => check.check === 'duplicates');
      if (duplicates) duplicates.keepRated = state;
      if (currentSettings?.LibraryActions) currentSettings.LibraryActions.KeepRatedCopies = state;
    },
    restore: state => {
      const live = document.getElementById('health-keep-rated');
      if (live) live.checked = state;
    },
    row: box.closest('.set-row') || box,
    after: () => {
      const open = healthPreviews.duplicates;
      if (open?.request) return openHealthPreview('duplicates', { ...open.request, keepRated: healthKeepRated() });
    },
  });
});

// The findings menu is one tab stop; the arrow keys, Home and End move along it.
document.getElementById('health-body')?.addEventListener('keydown', event => {
  const tab = event.target.closest?.('[data-health-pick]');
  if (!tab || !healthReport) return;
  const names = healthReport.checks.map(check => check.check);
  const at = names.indexOf(tab.dataset.healthPick);
  const to = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: names.length - 1 }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  pickHealthCheck(names[(to + names.length) % names.length], true);
});

// ────────────────────────────────────────────────────────────────
// Family: the page and its entry, hidden only on a server that has no Family
// ────────────────────────────────────────────────────────────────
// ── Family
// A server without Family (an older build serving these same files) answers that route with a
// 404, so the entry hides there and only there. The answer is asked for once per sign-in: "sign
// in first" (401) or no answer at all is asked again on the next status read. A refusal (403)
// keeps the entry, and the page shows the server's sentence.
let familySupport = null;
let familySupportFor;

function detectFamily() {
  if (familySupport) return familySupport;
  familySupport = fetch('/api/admin/family', { credentials: 'same-origin' })
    .then(r => {
      if (r.status === 401) familySupport = null;
      return r.status;
    })
    .catch(() => {
      familySupport = null;
      return 0;
    })
    .then(status => {
      updateFamilyEntry(status);
      return status;
    });
  return familySupport;
}

// A new sign-in may see what the last one could not.
function forgetFamilySupport(user) {
  if (familySupportFor === user) return;
  familySupportFor = user;
  familySupport = null;
}

function updateFamilyEntry(status) {
  const nav = document.getElementById('family-nav');
  const pane = document.getElementById('family-pane');
  if (nav) nav.hidden = status === 404;
  if (pane) pane.hidden = status === 404;
  if (typeof syncSidebarIndicator === 'function') syncSidebarIndicator(true);
}

function familyEl(tag, props, ...children) {
  const node = document.createElement(tag);
  Object.entries(props || {}).forEach(([key, value]) => {
    if (value === null || value === undefined || value === false) return;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  });
  children.flat().forEach(child => {
    if (child === null || child === undefined || child === false) return;
    node.append(typeof child === 'string' || typeof child === 'number' ? String(child) : child);
  });
  return node;
}

const familyRoles = { CoAdmin: 'Co-admin', Member: 'Member', Listener: 'Listener', Kid: 'Kid' };

const FAMILY_READ_FAILED = "无法读取家庭设置。重新加载页面以重试。";
const FAMILY_CHANGE_FAILED = "无法改变家庭。稍后再试一次。";

// Family on or off, kept where the Notifications rows read it. The settings answer lists `Family`
// only once it is in use, so it is made here when it is missing.
function setFamilyEnabled(on) {
  if (!currentSettings) return;
  currentSettings.Family = { ...(currentSettings.Family || {}), Enabled: on };
  syncFamilyAlertRows();
}

// The Family alert rows on Notifications show while Family is on. Their values stay either way.
function syncFamilyAlertRows() {
  const on = currentSettings?.Family?.Enabled === true;
  document.querySelectorAll('[data-family-alert]').forEach(row => { row.hidden = !on; });
}

async function loadFamily() {
  const box = document.getElementById('family-sections');
  if (!box) return;
  let data;
  try {
    const r = await api('/api/admin/family');
    if (!r.ok) throw await failure(r, FAMILY_READ_FAILED);
    data = await r.json();
  } catch (e) {
    box.replaceChildren(familyEl('p', { class: 'notice notice-error', role: 'alert' }, failureWords(e, FAMILY_READ_FAILED)));
    return;
  }
  setFamilyEnabled(data.enabled === true);
  const result = familyEl('p', { class: 'family-result set-info-d', id: 'family-result', 'aria-live': 'polite' });
  // Where members' music goes, chosen before Family is turned on (a server that does not say
  // keeps its members folder setting, shown as before).
  const place = data.membersPlace || null;
  let where = place && place.mode === 'Custom' ? 'Custom' : 'NextToMusic';
  const customPath = familyEl('input', {
    class: 'set-input', id: 'family-members-path', placeholder: '/members', autocomplete: 'off', spellcheck: 'false',
    value: place && place.mode === 'Custom' ? place.path : null,
  });
  const turn = async (on) => {
    if (!on) {
      const names = data.members.map(m => m.displayName);
      const who = names.length
        ? `在家庭功能再次开启之前，${names.join(', ')} 无法登录或收听。`
        : "家里还没有人。";
      if (!await askConfirm("关闭家庭功能？", who, "关闭家庭功能", true)) return;
    }
    const request = { enabled: on };
    if (on && place) {
      if (where === 'Custom') {
        const path = customPath.value.trim();
        if (!path.startsWith('/')) {
          result.className = 'notice notice-error';
          result.textContent = "键入文件夹的完整路径，以 / 开头。";
          customPath.focus();
          return;
        }
        request.membersPath = path;
      } else {
        request.membersPath = 'NextToMusic';
      }
    }
    let body;
    try {
      const r = await api('/api/admin/family/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (!r.ok) throw await failure(r, FAMILY_CHANGE_FAILED);
      body = await r.json().catch(() => ({}));
    } catch (e) {
      result.className = 'notice notice-error';
      result.textContent = failureWords(e, FAMILY_CHANGE_FAILED);
      return;
    }
    setFamilyEnabled(on);
    await loadFamily();
    const after = document.getElementById('family-result');
    if (after) {
      after.className = body.links === 'Copy' ? 'notice notice-warn' : 'family-result set-info-d';
      after.textContent = body.message;
    }
    refreshStatus();
  };

  // Open Family signs this dashboard's admin in there too, with a single-use token in the
  // address's fragment; without one it opens the page's own sign-in.
  const openFamily = async (event) => {
    event.preventDefault();
    const page = data.familyPage || '/family/';
    const tab = window.open('', '_blank');
    let url = page;
    try {
      const r = await api('/api/admin/family/open', { method: 'POST' });
      const body = await r.json().catch(() => ({}));
      if (r.ok && body.token) url = `${page}#handoff=${encodeURIComponent(body.token)}`;
    } catch { /* the page's own sign-in */ }
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      location.href = url;
    }
  };

  const openTabButton = (address, label) =>
    familyEl('button', { type: 'button', class: 'link-button', 'data-open-tab': address }, label);
  const line = (...parts) => familyEl('div', { class: 'set-row stack' },
    familyEl('div', { class: 'set-info' }, familyEl('div', { class: 'set-info-d' }, ...parts)));
  const section = (title, ...cards) => familyEl('div', { class: 'set-section' },
    familyEl('div', { class: 'set-head' }, familyEl('h3', { class: 'set-title' }, title)), ...cards);
  const stat = (number, label) => familyEl('div', { class: 'family-stat' },
    familyEl('span', { class: 'family-stat-n' }, number), familyEl('span', { class: 'family-stat-l' }, label));

  // Section 1: Family on or off.
  const rows = [familyEl('div', { class: 'set-row' },
    familyEl('div', { class: 'set-info' }, familyEl('div', { class: 'set-info-t' }, data.enabled ? "家庭已开启" : "家人都休息了")),
    familyEl('div', { class: 'family-head-actions' },
      data.enabled
        ? familyEl('a', { class: 'btn btn-primary', href: data.familyPage || '/family/', target: '_blank', rel: 'noopener', onclick: openFamily }, "开放家庭")
        : familyEl('button', { class: 'btn btn-primary', type: 'button', onclick: () => turn(true) }, "打开家庭"),
      data.enabled ? familyEl('button', { class: 'btn btn-ghost', type: 'button', onclick: () => turn(false) }, "关闭") : null))];
  const cards = [];
  if (data.enabled) {
    rows.push(familyEl('div', { class: 'set-row stack' }, familyEl('div', { class: 'family-stats' },
      stat(data.members.length, 'Members'), stat(data.devices, 'Devices'),
      stat(data.pendingRequests, "请求等待"), stat(data.liveStreams, "正在播放"))));
    rows.push(line(data.owner
      ? `所有者：${data.owner}。`
      : "楼主：还没有。管理员通过从此页面打开家庭即可成为所有者。"));
    if (place) {
      // Where members' music is, and whether each song is one copy (linked) or copied.
      const copies = (place.linkMode || data.links) === 'Copy';
      const fix = familyEl('p', { class: 'notice notice-warn', hidden: true }, place.message || data.linksMessage || '');
      rows.push(familyEl('div', { class: 'set-row stack' },
        familyEl('div', { class: 'set-info' }, familyEl('div', { class: 'set-info-d' },
          "会员音乐： ", familyEl('code', null, place.path),
          copies ? "。每首歌曲都会为每个成员复制，这会占用额外的空间。 " : "。每首歌一份。",
          copies ? familyEl('button', { type: 'button', class: 'link-button', onclick: () => { fix.hidden = !fix.hidden; } }, "如何修复") : null)),
        copies ? fix : null));
    } else if (data.linksMessage) {
      rows.push(familyEl('div', { class: 'notice notice-warn' }, data.linksMessage));
    }
    rows.push(line("成员、请求和设备在“家庭”页面上进行管理，该页面也可以在外出时使用。"));
  } else if (place) {
    const customRow = familyEl('div', { class: 'set-row stack', hidden: where !== 'Custom' },
      familyEl('label', { class: 'set-info', for: 'family-members-path' },
        familyEl('span', { class: 'set-info-t' }, "会员音乐文件夹"),
        familyEl('span', { class: 'set-info-d' }, "将此文件夹安装在 Soulcold 和 Navidrome 中的同一路径中。")),
      customPath);
    const option = (value, title, desc) => {
      const input = familyEl('input', { type: 'radio', name: 'family-place', value, checked: where === value });
      input.addEventListener('change', () => { where = value; customRow.hidden = value !== 'Custom'; });
      return familyEl('label', { class: 'set-row' },
        familyEl('span', { class: 'set-info' }, familyEl('span', { class: 'set-info-t' }, title), familyEl('span', { class: 'set-info-d' }, desc)),
        input);
    };
    const nextToMusic = place.mode === 'NextToMusic' ? place.path : "音乐文件夹中的 .octo-family 文件夹";
    rows.push(line("成员的音乐去往何处。每个成员都有自己的文件夹。"));
    cards.push(familyEl('div', { class: 'set-card', role: 'radiogroup', 'aria-label': "成员的音乐去向何方" },
      option('NextToMusic', "在你的音乐旁边（推荐）", familyEl('code', null, nextToMusic)),
      option('Custom', "其他地方", "你自己安装的文件夹。"),
      customRow));
    if (data.navidromeSkipsDotFolders === false) {
      rows.push(familyEl('div', { class: 'notice notice-warn' },
        "此 Navidrome 读取名称以点开头的文件夹，因此你旁边的成员的音乐可能会显示两次。选择其他地方，或更新 Navidrome。"));
    }
  } else {
    rows.push(line("打开家庭功能会为每个成员创建一个文件夹，地址为 ", familyEl('code', null, data.membersPath),
      "。 Soulcold 检查它是否可以先写入那里。 Navidrome 需要同一路径下的同一文件夹，你添加的第一个成员会检查该文件夹。"));
  }
  if (data.loadWarning) rows.push(familyEl('div', { class: 'notice notice-warn' }, data.loadWarning));
  rows.push(result);
  const sections = [section('Family', familyEl('div', { class: 'set-card' }, ...rows), ...cards)];

  // Section 2: the members, one row each.
  if (data.enabled && data.members.length) {
    sections.push(section('Members', familyEl('div', { class: 'set-card' }, ...data.members.map(m =>
      familyEl('div', { class: 'set-row' },
        familyEl('div', { class: 'set-info' },
          familyEl('div', { class: 'set-info-t' }, m.displayName, ' ', familyEl('span', { class: 'family-user' }, `(${m.username})`)),
          familyEl('div', { class: 'family-chips' },
            familyEl('span', { class: 'family-chip' }, familyRoles[m.role] || m.role),
            m.suspended ? familyEl('span', { class: 'family-chip warn' }, 'Paused') : null,
            m.joined ? null : familyEl('span', { class: 'family-chip warn' }, "还没有加入"))),
        familyEl('span', { class: 'family-devices' }, `${m.devices} ${m.devices === 1 ? 'device' : 'devices'}`))))));
  }

  // Section 3: the outside address, which invite links and device codes use away from home, and where the alerts are.
  if (data.enabled) {
    const away = [];
    if ('publicUrl' in data) {
      away.push(data.publicUrl
        ? line("邀请链接和设备代码可以在外出时使用 ", familyEl('code', null, data.publicUrl), '.')
        : familyEl('div', { class: 'notice notice-warn' },
          familyEl('strong', null, "设置你的外部地址。 "),
          "如果没有它，邀请链接和设备代码只能在你的家庭网络上使用。 ",
          openTabButton('subsonic/public-address', "在音乐服务器上设置"),
          data.suggestedPublicUrl ? [" （你的反向代理使用 ", familyEl('code', null, data.suggestedPublicUrl), ')'] : null,
          '.'));
    }
    away.push(line("家庭警报在通知中设置。 ", openTabButton('notifications/family-alerts', 'Notifications')));
    sections.push(section("离家和警报", familyEl('div', { class: 'set-card' }, ...away)));
  }
  box.replaceChildren(...sections);
}
// ── end Family

// ────────────────────────────────────────────────────────────────
// Boot
// ────────────────────────────────────────────────────────────────
ready.then(() => {
  window.OctoAdminQuickJump?.mount?.({
    document,
    openTab,
    getPlayerUrl: () => managePlayerUrl,
    onDismissSetupGuide: () => renderSetupChecklist(),
    closeMobileDrawer: () => {
      if (document.body.classList.contains('drawer-open')) setMobileDrawer(false);
    },
  });
  window.OctoAdminQuickJump?.onGateChange?.(false);
  if (location.hash) followHash();
  requestAnimationFrame(() => syncSidebarIndicator(true));
  document.fonts?.ready?.then?.(() => syncSidebarIndicator(true));
  loadSettings();
  loadAmbient();
  activityTick();
  loadSignedIn();
  loadUpdate();
  loadBackup();
  ensureMigrationController();
  ensureLibScan()?.resume();
  loadMusicGraph();
  setInterval(() => { if (document.visibilityState === 'visible') loadMusicGraph(); }, 30000);
  loadSonic();
  setInterval(() => { if (document.visibilityState === 'visible') loadSonic(); }, 30000);
  loadRadioOutcomes();
  setInterval(() => { if (document.visibilityState === 'visible') loadRadioOutcomes(); }, 30000);
  renderSlskdOpen();
});

let backupController = null;
function ensureBackupController() {
  if (backupController || !window.OctoBackup) return backupController;
  backupController = window.OctoBackup.mount({
    document,
    api,
    FormData,
    toast,
    confirm: askConfirm,
    triggerRestart: () => document.getElementById('restart-btn')?.click(),
    saveBlob: (blob, filename) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    reauthenticate: async () => {
      const creds = await askCredentials();
      if (!creds) return false;
      const r = await api('/api/admin/browse/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(creds),
      }).catch(() => null);
      if (!r?.ok) {
        const data = r ? await r.json().catch(() => ({})) : {};
        toast(serverWords(data, "无法确认你的登录。"), 'error');
        return false;
      }
      const data = await r.json().catch(() => ({}));
      if (data.user) showSignedIn(data.user, false);
      return true;
    },
  });
  return backupController;
}

async function loadBackup() {
  return ensureBackupController()?.refresh();
}

let usersController = null;
function ensureUsersController() {
  if (usersController || !window.OctoUsers) return usersController;
  usersController = window.OctoUsers.mount({
    document,
    api,
    toast,
    confirm: askConfirm,
    copyText: text => navigator.clipboard.writeText(text),
  });
  return usersController;
}

async function loadUsers() {
  return ensureUsersController()?.refresh();
}

let smartPlaylistsController = null;
function ensureSmartPlaylistsController() {
  if (smartPlaylistsController || !window.OctoSmartPlaylists) return smartPlaylistsController;
  smartPlaylistsController = window.OctoSmartPlaylists.mount({
    document,
    api,
    toast,
    confirm: askConfirm,
  });
  return smartPlaylistsController;
}

async function loadSmartPlaylists() {
  if (manageHidden('smartplaylists')) return undefined;
  return ensureSmartPlaylistsController()?.refresh();
}

// In Octo mode the player caps sit on the Users pane and load with it.
async function loadUsersCaps() {
  if (!manageHidden('smartplaylists')) return undefined;
  return ensureSmartPlaylistsController()?.refreshCaps();
}

function syncServerModeSettings() {
  const select = document.getElementById('f-server-mode');
  const mode = select?.value || currentSettings?.Server?.Mode || currentServerMode || 'Navidrome';
  window.OctoServerMode?.applyMusicServerPane(document, mode);
}
document.getElementById('f-server-mode')?.addEventListener('change', syncServerModeSettings);

// A move switched the saved mode on the server. The page's copy of the settings takes the new mode
// at once, then the settings and the status are read again, so the restart banner names the mode
// now rather than at the next status check.
async function refreshAfterModeSwitch(mode) {
  if (currentSettings) {
    if (!currentSettings.Server) currentSettings.Server = {};
    currentSettings.Server.Mode = mode;
  }
  renderRestartPending();
  try {
    const r = await api('/api/admin/settings', { cache: 'no-store' });
    if (r.ok) currentSettings = await r.json();
  } catch {
  }
  renderRestartPending();
  await refreshStatus();
}

let migrationController = null;
function ensureMigrationController() {
  if (migrationController || !window.OctoMigration) return migrationController;
  migrationController = window.OctoMigration.mount({
    document,
    api,
    toast,
    getPlayerUrl: () => managePlayerUrl || '/player/',
    onExitFocus: () => openTab(lastNonMigrationTab || 'status'),
    onFocusChange: (focused) => {
      if (!focused) requestAnimationFrame(() => syncSidebarIndicator(true));
    },
    onModeSwitched: (mode) => {
      const select = document.getElementById('f-server-mode');
      if (select) {
        select.value = mode;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      syncServerModeSettings();
      refreshAfterModeSwitch(mode);
      if (typeof showRestart === 'function') showRestart();
    },
    onSwitchRequested: () => ensureLibScan()?.beginSwitch({ fromMigration: true }),
    onRestartAndTrack: async (event) => {
      if (event?.phase === 'active') await adoptOctoMode();
      else if (event?.phase === 'scanning' && event.status) applyLiveLibraryStatus(event.status);
      else if (event?.phase === 'ready') await refreshStatus();
    },
  });
  return migrationController;
}

async function adoptOctoMode() {
  startupMode = 'octo';
  syncServerModeCopy('octo');
  window.OctoServerMode?.applyStatusMode?.(document, 'octo');
  window.OctoServerMode?.applyManagePanes?.(document, 'octo');
  await Promise.allSettled([loadSettings(), refreshStatus(), loadBackup()]);
  broadcastServerModeChange('octo');
  window.OctoServerMode?.applyStatusMode?.(document, 'octo');
  window.OctoServerMode?.applyManagePanes?.(document, 'octo');
  renderRestartPending();
  if (typeof activityKick === 'function') activityKick();
}

function applyLiveLibraryStatus(status) {
  lastStatus = status;
  statusCards(status).forEach(([k, v]) => setStatusCard(k, v));
  window.OctoLaunchpad?.apply(document, status, currentSettings, { onOpenTab: openTab, playerUrl: managePlayerUrl });
  updateStatusBadge(status, lastOwnLibraryStatus);
  window.OctoAdminQuickJump?.updateStatus?.(status, currentSettings);
  renderSetupChecklist();
}

let libScanController = null;
function ensureLibScan() {
  if (libScanController || !window.OctoLibScan) return libScanController;
  libScanController = window.OctoLibScan.mount({
    document,
    api,
    openTab,
    getPlayerUrl: () => managePlayerUrl || '/player/',
    onModeActive: async () => {
      await adoptOctoMode();
      migrationController?.markSwitched?.();
    },
    onProgress: applyLiveLibraryStatus,
    onReady: () => refreshStatus(),
    onBack: () => openTab(lastNonMigrationTab || 'status'),
    onConnectApps: () => { location.hash = '#status/point-at-octo'; },
    onFocusChange: (focused) => {
      if (!focused) requestAnimationFrame(() => syncSidebarIndicator(true));
    },
  });
  return libScanController;
}

function restartSwitchesToOcto() {
  const running = typeof lastStatus?.startupMode === 'string' ? lastStatus.startupMode.toLowerCase() : '';
  const saved = typeof currentSettings?.Server?.Mode === 'string' ? currentSettings.Server.Mode.toLowerCase() : '';
  return Boolean(running) && running !== 'octo' && saved === 'octo';
}

// ── Animated art: what is known, the library sweep, and hiding a cover ──────────────────────

let artPoll = null;
let artShown = 0;
const ART_PAGE = 60;

function artTile(album) {
  const name = `${album.album} 由 ${album.artist}`;
  const art = album.still ? `<img loading="lazy" alt="" src="${esc(album.still)}" onerror="this.remove()">` : '';
  // One badge: Hidden says the most, and a full-screen loop is worth knowing otherwise.
  const badges = album.hidden
    ? "<span class=\"cover-badge warn\">隐藏</span>"
    : album.tall ? "<span class=\"cover-badge\">全屏</span>" : '';
  return `<button type="button" class="cover-tile art-tile" role="switch" aria-checked="${!album.hidden}" data-art-key="${esc(album.key)}"
      aria-label="${esc(name)}" title="${esc(album.hidden ? "隐藏在每个应用程序中。选择再次显示。" : "显示在Octo应用程序中。选择隐藏它。")}">
    <span class="cover-art">${art}${badges}</span>
    <span class="cover-title">${esc(album.album)}</span>
    <span class="cover-artist">${esc(album.artist)}</span>
  </button>`;
}

async function loadAnimatedArt() {
  const card = document.getElementById('art-card');
  if (!card) return;
  const response = await api('/api/admin/animated-art').catch(() => null);
  if (!response?.ok) { card.hidden = true; return; }
  const summary = await response.json();
  card.hidden = summary.mode === 'off';
  if (card.hidden) return;
  const sweep = summary.sweep || {};
  const found = Number(summary.found || 0);
  document.getElementById('art-count').textContent = found === 1
    ? "1 张专辑有动画艺人"
    : `${found.toLocaleString()} 专辑有动画艺人`;
  let line;
  if (sweep.running) line = `查找你的曲库：${Number(sweep.checked).toLocaleString()} 专辑，共 ${Number(sweep.total).toLocaleString()} 个专辑。`;
  else if (sweep.finishedUtc) line = `曲库查找了${new Date(sweep.finishedUtc).toLocaleString()}。每天都会查找新专辑。`;
  else line = "Soulcold 启动后几分钟就会查找你的库，然后每天查找。";
  if (summary.hidden) line += ` ${Number(summary.hidden).toLocaleString()} hidden.`;
  document.getElementById('art-sweep').textContent = line;
  const progress = document.getElementById('art-progress');
  progress.hidden = !sweep.running;
  if (sweep.running && sweep.total) document.getElementById('art-progress-fill').style.width = `${Math.round(100 * sweep.checked / sweep.total)}%`;
  document.getElementById('art-look-up').disabled = !!sweep.running;
  await loadArtWall(true);
  if (sweep.running) {
    if (!artPoll) artPoll = setInterval(loadAnimatedArt, 4000);
  } else if (artPoll) {
    clearInterval(artPoll);
    artPoll = null;
  }
}

async function loadArtWall(fromStart) {
  const wall = document.getElementById('art-wall');
  const more = document.getElementById('art-more');
  const count = fromStart ? Math.max(artShown, ART_PAGE) : artShown + ART_PAGE;
  const response = await api(`/api/admin/animated-art/albums?offset=0&limit=${Math.min(count, 200)}`).catch(() => null);
  if (!response?.ok) return;
  const page = await response.json();
  artShown = page.albums.length;
  wall.innerHTML = page.albums.map(artTile).join('');
  document.getElementById('art-hint').hidden = artShown === 0;
  more.hidden = artShown >= page.total || artShown >= 200;
}

document.getElementById('art-look-up')?.addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  await api('/api/admin/animated-art/sweep', { method: 'POST' }).catch(() => null);
  setTimeout(loadAnimatedArt, 800);
});
document.getElementById('art-more')?.addEventListener('click', () => loadArtWall(false));
document.getElementById('art-wall')?.addEventListener('click', async event => {
  const tile = event.target.closest('.art-tile');
  if (!tile) return;
  const hidden = tile.getAttribute('aria-checked') === 'true';
  const response = await api('/api/admin/animated-art/hide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: tile.dataset.artKey, hidden }),
  }).catch(() => null);
  if (response?.ok) loadAnimatedArt();
});

;(function initOctoAdminQuickJump(root) {
  'use strict';

  const DISMISS_SETUP_GUIDE_KEY = 'octo.admin.dismissSetupGuide';

  const TAB_KEYWORDS = {
    status: "概览仪表板运行状况服务地址连接应用程序服务器状态设置",
    fetched: "下载的歌曲最近的历史队列失败的喜欢采集",
    listening: "历史 播放 统计 榜单 记录播放 活动",
    subsonic: "服务器模式 octo navidrome url 代理可信 opensubsonic 连接",
    migration: "navidrome plex jellyfin emby Spotify 苹果潮汐 qobuz pcloud 导入 移动 迁移 传输",
    library: "音乐文件夹下载路径扫描布局组织文件夹存储",
    users: "账户 密码 管理角色 API 密钥 亚音速权限",
    family: "成员家庭共享邀请请求设备",
    notifications: "ntfy Discord webhook 警报推送失败",
    downloads: "比特率质量流 flac 喜欢 预取 youtube 转码源",
    soulseek: "Soulseek P2P共享acoustid指纹下载",
    spotiflac: "Mornye Spotiflac Flac 检查通行证后备",
    lidarr: "专辑艺人根文件夹质量配置文件arr",
    imports: "播放列表 Spotify m3u csv 导入 同步",
    lastfm: "记录播放 电台 发现 相似艺人 电台 声音 音乐 榜单 目录",
    mixes: "每日混音播放列表 电台发现 个性化",
    listenbrainz: "scrobble 统计推荐发现",
    smartplaylists: "规则动态自动播放列表上限",
    health: "重复、损坏、分割专辑、缺少标签、审核检查",
    lossy: "升级 flac mp3 比特率质量替换更好的副本",
    tags: "流派映射 黑名单 明确整洁的元数据 musicbrainz 自己的语言脚本 中文 日语 韩语",
    covers: "艺人品专辑艺人动画画布升级图像",
    lyrics: "lrc lrclib 同步酷狗网易文字",
    libraryactions: "垃圾已删除评论重复删除保留清理",
    backup: "恢复快照导出密码存档灾难恢复",
    crashes: "日志 诊断 错误 报告 bug github",
    about: "版本更新 发行说明 变更日志 github",
    raw: "设置 json 配置文件编辑器手册",
    sources: "env 环境变量优先有效配置",
  };

  const ACTIVE_WORK_STATES = new Set(['running', 'active', 'scanning', 'downloading', 'checking']);
  const WARN_WORK_STATES = new Set(['waiting', 'warn', 'warning', 'failed', 'error', 'paused']);
  const DONE_WORK_STATES = new Set(['done', 'completed', 'finished', 'stopped']);

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    return num.toLocaleString('en-US');
  }

  function numOrNull(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function safePlayerHref(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '/player/';
    if (trimmed.startsWith('/') && !trimmed.startsWith('/\\') && trimmed.slice(0, 2) !== '/' + '/') {
      return trimmed;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch (_) {
      return '/player/';
    }
    return '/player/';
  }

  function isHiddenNode(el, stopAt) {
    let cur = el;
    while (cur) {
      if (cur.hidden === true) return true;
      if (typeof cur.hasAttribute === 'function') {
        if (cur.hasAttribute('hidden') || cur.hasAttribute('data-manage-hidden')) return true;
      }
      if (cur === stopAt) break;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function getAttr(el, name) {
    if (!el) return '';
    if (typeof el.getAttribute === 'function') {
      const v = el.getAttribute(name);
      if (v !== null && v !== undefined) return String(v);
    }
    if (name.startsWith('data-') && el.dataset) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (el.dataset[key] !== undefined) return String(el.dataset[key]);
    }
    return '';
  }

  function cleanText(node) {
    return String(node?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function extractNavLabel(btn) {
    const labelSpan = btn.querySelector?.('span:not(.sidebar-nav-badge):not(.nav-flag):not(.sidebar-nav-icon):not(.visually-hidden)');
    if (labelSpan) return cleanText(labelSpan);
    return cleanText(btn);
  }

  function extractNavGroup(btn) {
    const section = typeof btn.closest === 'function' ? btn.closest('.sidebar-nav-section') : btn.parentElement;
    const label = section?.querySelector?.('.sidebar-nav-label');
    return cleanText(label) || 'Pages';
  }

  function extractNavIcon(btn) {
    if (btn.querySelector?.('.octo-mode-icon')) return '__octo__';
    const useEl = btn.querySelector?.('use');
    const href = getAttr(useEl, 'href');
    if (href && /^#[ib]-[a-z0-9-]+$/i.test(href)) return href;
    return '#i-pulse';
  }

  function indexAdminSearchTargets(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const targets = [];
    const tabMeta = new Map();
    const hiddenTabs = new Set();
    const paneByTab = new Map();

    const allPanes = Array.from(doc.querySelectorAll('section[data-pane]') || []);
    for (const pane of allPanes) {
      const paneTab = getAttr(pane, 'data-pane');
      if (!paneTab) continue;
      paneByTab.set(paneTab, pane);
      if (isHiddenNode(pane, pane)) hiddenTabs.add(paneTab);
    }

    const navButtons = Array.from(doc.querySelectorAll('button.sidebar-nav-item[data-tab]') || []);
    for (const btn of navButtons) {
      const tab = getAttr(btn, 'data-tab');
      if (!tab) continue;
      if (isHiddenNode(btn, btn) || hiddenTabs.has(tab)) {
        hiddenTabs.add(tab);
        continue;
      }
      const title = extractNavLabel(btn) || tab;
      const group = extractNavGroup(btn);
      const iconHref = extractNavIcon(btn);
      const keywords = TAB_KEYWORDS[tab] || '';
      const meta = { tabLabel: title, group, iconHref, keywords };
      tabMeta.set(tab, meta);
      targets.push({
        id: `tab:${tab}`,
        kind: 'tab',
        tab,
        tabLabel: title,
        group,
        title,
        description: `${group} · ${title}`,
        keywords,
        iconHref,
        element: null,
      });
    }

    const seenKeys = new Set();

    for (const pane of allPanes) {
      const tab = getAttr(pane, 'data-pane');
      if (!tab || hiddenTabs.has(tab) || isHiddenNode(pane, pane)) continue;
      const meta = tabMeta.get(tab) || {
        tabLabel: tab,
        group: 'Pages',
        iconHref: '#i-sliders-horizontal',
        keywords: TAB_KEYWORDS[tab] || '',
      };

      const sectionTitles = Array.from(pane.querySelectorAll?.('.set-title') || []);
      let sectionIdx = 0;
      for (const titleEl of sectionTitles) {
        if (isHiddenNode(titleEl, pane)) continue;
        const headingText = cleanText(titleEl);
        if (!headingText) continue;
        const container = typeof titleEl.closest === 'function'
          ? (titleEl.closest('.set-section') || titleEl.closest('.set-head') || titleEl)
          : titleEl;
        const descEl = (typeof titleEl.closest === 'function' ? titleEl.closest('.set-head') : null)?.querySelector?.('.set-desc');
        const descText = cleanText(descEl);
        const dedupeKey = `section:${tab}:${headingText.toLowerCase()}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        targets.push({
          id: `section:${tab}:${sectionIdx++}`,
          kind: 'section',
          tab,
          tabLabel: meta.tabLabel,
          group: meta.group,
          title: headingText,
          description: descText || `${meta.tabLabel} 部分`,
          keywords: meta.keywords,
          iconHref: meta.iconHref,
          element: container,
        });
      }

      const rows = Array.from(pane.querySelectorAll?.('.set-row') || []);
      let rowIdx = 0;
      for (const rowEl of rows) {
        if (isHiddenNode(rowEl, pane)) continue;
        const titleNode = rowEl.querySelector?.('.set-info-t');
        const rowTitle = cleanText(titleNode);
        if (!rowTitle) continue;
        const descNode = rowEl.querySelector?.('.set-info-d');
        const rowDesc = cleanText(descNode);
        const dedupeKey = `setting:${tab}:${rowTitle.toLowerCase()}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        targets.push({
          id: `setting:${tab}:${rowIdx++}`,
          kind: 'setting',
          tab,
          tabLabel: meta.tabLabel,
          group: meta.group,
          title: rowTitle,
          description: rowDesc || meta.tabLabel,
          keywords: meta.keywords,
          iconHref: meta.iconHref,
          element: rowEl,
        });
      }
    }

    return targets;
  }

  function hasWordStart(text, token) {
    if (!text || !token) return false;
    const idx = text.indexOf(token);
    if (idx < 0) return false;
    if (idx === 0) return true;
    return /[\s.,:;/()_-]/.test(text[idx - 1]);
  }

  function filterAdminSearchTargets(targets, query, limit = 16) {
    const list = Array.isArray(targets) ? targets : [];
    const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 16;
    const normalized = String(query || '').trim().toLowerCase();
    if (!normalized) {
      const tabs = list.filter(t => t.kind === 'tab');
      return (tabs.length ? tabs : list).slice(0, cap);
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    const scored = [];

    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const titleL = String(item.title || '').toLowerCase();
      const tabL = String(item.tabLabel || item.tab || '').toLowerCase();
      const tabIdL = String(item.tab || '').toLowerCase();
      const groupL = String(item.group || '').toLowerCase();
      const descL = String(item.description || '').toLowerCase();
      const kwL = String(item.keywords || '').toLowerCase();
      const haystack = `${titleL} ${tabL} ${tabIdL} ${groupL} ${descL} ${kwL}`;

      let allMatch = true;
      for (const tok of tokens) {
        if (!haystack.includes(tok)) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;

      let score = 0;
      if (titleL === normalized) score += 140;
      else if (titleL.startsWith(normalized)) score += 95;
      else if (titleL.includes(normalized)) score += 65;

      if (tabL === normalized || tabIdL === normalized) score += 80;
      else if (tabL.startsWith(normalized)) score += 45;

      let directTitleHits = 0;
      let keywordHits = 0;
      for (const tok of tokens) {
        if (titleL.includes(tok)) {
          directTitleHits += 1;
          score += hasWordStart(titleL, tok) ? 28 : 16;
        }
        if (kwL.includes(tok)) {
          keywordHits += 1;
          score += hasWordStart(kwL, tok) ? 26 : 14;
        }
        if (tabL.includes(tok) || tabIdL.includes(tok)) {
          score += hasWordStart(tabL, tok) ? 18 : 10;
        }
        if (descL.includes(tok)) {
          score += 12;
        }
        if (groupL.includes(tok)) {
          score += 8;
        }
      }

      if (item.kind === 'tab' && (keywordHits > 0 || tabL.includes(normalized) || tabIdL.includes(normalized))) {
        score += 22;
      } else if (item.kind === 'setting' && directTitleHits === tokens.length) {
        score += 20;
      } else if (item.kind === 'section' && directTitleHits === tokens.length) {
        score += 12;
      }

      scored.push({ item, score, index: i });
    }

    scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    return scored.slice(0, cap).map(entry => entry.item);
  }

  function resolveActivityTab(item) {
    const page = String(item?.page || item?.tab || '').trim();
    if (page) return page;
    const kind = String(item?.kind || '').trim().toLowerCase();
    if (kind === 'scan') return 'status';
    if (kind === 'downloads' || kind === 'heart' || kind === 'prefetch') return 'downloads';
    if (kind === 'fetched') return 'fetched';
    if (kind === 'health' || kind === 'duplicates') return 'health';
    if (kind === 'lossy' || kind === 'upgrade') return 'lossy';
    if (kind === 'tags' || kind === 'genres' || kind === 'tidy') return 'tags';
    if (kind === 'covers') return 'covers';
    if (kind === 'lyrics') return 'lyrics';
    if (kind === 'migration' || kind === 'import') return 'migration';
    return 'status';
  }

  function formatActivityDetail(item) {
    const parts = [];
    const total = numOrNull(item?.total);
    const done = numOrNull(item?.done);
    const unit = String(item?.unit || '').trim();
    if (total !== null && total > 0 && done !== null) {
      parts.push(`${fmtNum(done)} / ${fmtNum(total)}${unit ? ` ${unit}` : ''}`);
    } else if (done !== null && unit) {
      parts.push(`${fmtNum(done)} ${unit}`);
    }
    const detail = String(item?.detail || item?.error || '').trim();
    if (detail) parts.push(detail);
    return parts.join(' · ') || "进行中";
  }

  function summarizeBackgroundWork(statusData, activityItems) {
    const lib = statusData?.library || {};
    const mb = statusData?.musicBackend || {};
    const isScanning = Boolean(lib.scanning || mb.scanning);
    const scanRead = numOrNull(lib.scanRead ?? mb.scanRead);
    const scanTotal = numOrNull(lib.scanTotal ?? mb.scanTotal);
    const scanListed = numOrNull(lib.scanListed ?? mb.scanListed);
    const songCount = numOrNull(lib.tracks ?? lib.songs ?? mb.tracks);
    const scanPhase = String(lib.scanPhase ?? mb.scanPhase ?? '').trim();

    const activeEntries = [];
    const warnEntries = [];
    const recentItems = [];

    let scanLabel = '';
    if (isScanning) {
      let scanDetail = '';
      if (scanTotal !== null && scanTotal > 0) {
        scanLabel = `扫描 · ${fmtNum(scanRead ?? 0)} / ${fmtNum(scanTotal)}`;
        scanDetail = scanPhase
          ? `${scanPhase} · ${fmtNum(scanRead ?? 0)} / ${fmtNum(scanTotal)}`
          : `${fmtNum(scanRead ?? 0)} 首歌曲，共 ${fmtNum(scanTotal)} 首`;
      } else if (scanListed !== null && scanListed > 0) {
        scanLabel = `扫描·${fmtNum(scanListed)}文件`;
        scanDetail = scanPhase || `找到 ${fmtNum(scanListed)} 文件`;
      } else if (songCount !== null && songCount > 0) {
        scanLabel = `扫描中·${fmtNum(songCount)}${songCount === 1 ? 'song' : 'songs'}`;
        scanDetail = scanPhase || `${fmtNum(songCount)} ${songCount === 1 ? 'song' : 'songs'} 已索引`;
      } else {
        scanLabel = "扫描库";
        scanDetail = scanPhase || "索引曲库";
      }
      const ownLibrary = String(statusData?.startupMode || '').toLowerCase() === 'octo';
      activeEntries.push({
        title: "曲库扫描",
        detail: scanDetail,
        tab: ownLibrary ? 'libscan' : 'status',
        state: 'active',
        pillLabel: scanLabel,
      });
    }

    const list = Array.isArray(activityItems) ? activityItems : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rawState = String(item.state || '').trim().toLowerCase();
      const kind = String(item.kind || '').trim().toLowerCase();
      const isScanItem = kind === 'scan' || item.id === 'octo-scan';
      if (isScanning && isScanItem && ACTIVE_WORK_STATES.has(rawState)) {
        if (item.page && activeEntries[0]) activeEntries[0].tab = resolveActivityTab(item);
        continue;
      }

      const title = String(item.title || item.kind || "后台任务").trim();
      const detail = formatActivityDetail(item);
      const tab = resolveActivityTab(item);

      if (ACTIVE_WORK_STATES.has(rawState)) {
        activeEntries.push({ title, detail, tab, state: 'active', pillLabel: title });
      } else if (WARN_WORK_STATES.has(rawState)) {
        warnEntries.push({ title, detail, tab, state: 'warn', pillLabel: title });
      } else if (DONE_WORK_STATES.has(rawState)) {
        recentItems.push({ title, detail, tab, state: 'done' });
      }
    }

    const combined = [...activeEntries, ...warnEntries];
    const items = combined.map(({ title, detail, tab, state }) => ({ title, detail, tab, state }));

    if (activeEntries.length > 0) {
      const label = warnEntries.length > 0
        ? `${activeEntries.length} 正在运行，${warnEntries.length} ${warnEntries.length === 1 ? "需要注意" : "需要注意"}`
        : activeEntries.length === 1
          ? (activeEntries[0].pillLabel || activeEntries[0].title)
          : `${activeEntries.length} 任务正在运行`;
      return {
        state: 'active',
        label,
        count: combined.length,
        items,
        recentItems: recentItems.slice(0, 4),
      };
    }

    if (warnEntries.length > 0) {
      const label = warnEntries.length === 1
        ? warnEntries[0].title
        : `${warnEntries.length}任务需要注意`;
      return {
        state: 'warn',
        label,
        count: warnEntries.length,
        items,
        recentItems: recentItems.slice(0, 4),
      };
    }

    return {
      state: 'idle',
      label: "一切安静",
      count: 0,
      items: [],
      recentItems: recentItems.slice(0, 4),
    };
  }

  function isDownloadProbeReady(probe) {
    return Boolean(probe && probe.ok === true && probe.configured !== false && !probe.warning);
  }

  function buildSetupGuideSteps(statusData, settingsData, opts = {}) {
    const rawMode = String(
      statusData?.startupMode ||
      statusData?.serverMode ||
      statusData?.musicBackend?.kind ||
      settingsData?.Server?.Mode ||
      'navidrome'
    ).trim().toLowerCase();
    const isOcto = rawMode === 'octo';
    const services = statusData?.services || {};
    const navProbe = services.navidrome;
    const mb = statusData?.musicBackend || {};
    const lib = statusData?.library || {};
    const dismissed = Boolean(opts?.dismissed);

    const navWarning = !isOcto && Boolean(navProbe?.warning === true || navProbe?.state === 'warn' || mb?.warning === true);
    const serverDone = Boolean(statusData) && (
      isOcto
        ? (navProbe ? navProbe.ok !== false : statusData?.octo?.ok !== false) && (mb.connected !== false)
        : !navWarning && (navProbe?.ok === true || (mb.connected === true && mb.warning !== true))
    );

    const tracksKnown = numOrNull(lib.tracks ?? lib.songs ?? mb.tracks);
    const scanning = Boolean(lib.scanning || mb.scanning);
    const scanRead = numOrNull(lib.scanRead ?? mb.scanRead);
    const scanTotal = numOrNull(lib.scanTotal ?? mb.scanTotal);

    const navLibraryReady = !isOcto && serverDone && (tracksKnown === null || tracksKnown > 0);
    const hasSongs = tracksKnown !== null && tracksKnown > 0;
    const libraryDone = hasSongs || navLibraryReady;
    const libraryState = scanning ? 'active' : libraryDone ? 'done' : 'todo';
    let libraryDetail = isOcto
      ? "选择你的音乐文件夹，以便 Soulcold 可以扫描并索引你的歌曲。"
      : serverDone
        ? "Navidrome 尚未索引歌曲。在 Navidrome 中添加音乐或检查你的库文件夹。"
        : "连接Navidrome读取其库，或切换到Soulcold模式扫描本地音乐文件夹。";
    if (scanning) {
      if (scanTotal !== null && scanTotal > 0) {
        libraryDetail = `扫描·${fmtNum(scanRead ?? 0)}/${fmtNum(scanTotal)}歌曲`;
      } else if (hasSongs) {
        libraryDetail = `正在扫描 · ${fmtNum(tracksKnown)} ${tracksKnown === 1 ? 'song' : 'songs'} 已索引`;
      } else {
        libraryDetail = "正在扫描你的曲库...";
      }
    } else if (hasSongs) {
      libraryDetail = isOcto
        ? `${fmtNum(tracksKnown)} ${tracksKnown === 1 ? 'song' : 'songs'} 已索引并准备就绪。`
        : `${fmtNum(tracksKnown)} ${tracksKnown === 1 ? 'song' : 'songs'} ready${navWarning ? '' : " 在Navidrome"}.`;
    } else if (navLibraryReady) {
      libraryDetail = "Navidrome 正在为你的曲库提供服务。如果你获取新歌曲，请设置你的下载文件夹。";
    }

    const playerDone = libraryDone || dismissed;
    const playerHref = safePlayerHref(opts?.playerUrl || statusData?.playerUrl);

    const readySources = [];
    if (isDownloadProbeReady(services.slskd)) readySources.push('Soulseek');
    if (services.lidarr && services.lidarr.ok === true && services.lidarr.configured !== false) readySources.push('Lidarr');
    if (isDownloadProbeReady(services.mornye)) readySources.push('Mornye');
    const downloadsDone = readySources.length > 0;

    const steps = [
      {
        id: 'server',
        title: navWarning ? "音乐服务器需要注意" : "音乐服务器准备就绪",
        detail: isOcto
          ? (serverDone ? "Soulcold 直接通过 OpenSubsonic 为你的曲库提供服务。" : (navProbe?.detail || "查看音乐服务器设置以完成设置。"))
          : (serverDone ? "Navidrome 已连接。随时切换至 Soulcold 模式。" : (navProbe?.detail || mb?.detail || "连接Navidrome或切换到内置Soulcold模式。")),
        state: serverDone ? 'done' : 'todo',
        optional: false,
        tab: !isOcto && serverDone ? 'migration' : 'subsonic',
        href: null,
        actionLabel: !isOcto && serverDone ? "移至Soulcold" : (serverDone ? "音乐服务器" : (navWarning ? 'Fix' : "设置服务器")),
      },
      {
        id: 'library',
        title: isOcto ? "曲库索引" : "曲库",
        detail: libraryDetail,
        state: libraryState,
        optional: false,
        tab: scanning && isOcto ? 'libscan' : 'library',
        href: null,
        actionLabel: scanning ? (isOcto ? "查看进度" : "查看文件夹") : (libraryDone ? "库文件夹" : (isOcto ? "设置文件夹" : "库文件夹")),
      },
      {
        id: 'player',
        title: "打开播放器或应用程序",
        detail: playerDone
          ? "立即打开网络播放器，或连接 Octo 桌面、Android 或任何 OpenSubsonic 应用程序。"
          : "歌曲出现后启动网络播放器或连接你的音乐应用程序。",
        state: playerDone ? 'done' : 'todo',
        optional: false,
        tab: null,
        href: playerHref,
        actionLabel: "打开播放器",
      },
      {
        id: 'downloads',
        title: "下载源（可选）",
        detail: downloadsDone
          ? `${readySources.join(', ')}已连接，可用于下载喜欢的歌曲。`
          : "连接 Soulseek、Lidarr 或 Mornye 下载动人心弦的歌曲。",
        state: downloadsDone ? 'done' : 'optional',
        optional: true,
        tab: 'soulseek',
        href: null,
        actionLabel: downloadsDone ? 'Manage' : "设置Soulseek",
      },
    ];

    const completedCount = steps.filter(s => s.state === 'done').length;
    const allCoreDone = steps.filter(s => !s.optional).every(s => s.state === 'done');
    const visible = Boolean(statusData) && !dismissed && (!allCoreDone || scanning);

    return {
      visible,
      allCoreDone,
      completedCount,
      totalCount: steps.length,
      steps,
    };
  }

  let mountedDoc = null;
  let openTabFn = null;
  let getPlayerUrlFn = () => '/player/';
  let onDismissSetupGuideFn = null;
  let closeMobileDrawerFn = null;
  let listenersBound = false;
  let gateOpen = false;
  let lastStatusData = null;
  let lastSettingsData = null;
  let lastActivityData = [];
  let cachedTargets = [];
  let currentMatches = [];
  let selectedIndex = 0;
  let lastFocusedEl = null;
  let pulseEl = null;
  let pulseTimer = null;

  function readDismissedGuide(storage) {
    try {
      const store = storage || root.localStorage;
      return Boolean(store && store.getItem(DISMISS_SETUP_GUIDE_KEY) === '1');
    } catch (_) {
      return false;
    }
  }

  function writeDismissedGuide(storage) {
    try {
      const store = storage || root.localStorage;
      store?.setItem?.(DISMISS_SETUP_GUIDE_KEY, '1');
    } catch (_) {
    }
  }

  function isSignInGateVisible(doc) {
    if (gateOpen) return true;
    const gate = doc?.getElementById?.('signin-gate');
    return Boolean(gate && gate.hidden === false);
  }

  function isModalBackdropVisible(doc) {
    return Boolean(doc?.querySelector?.('.modal-backdrop:not([hidden])'));
  }

  function syncActiveDescendant() {
    if (!mountedDoc) return;
    const input = mountedDoc.getElementById('admin-cmd-input');
    if (!input) return;
    if (!currentMatches.length) {
      input.removeAttribute?.('aria-activedescendant');
      return;
    }
    input.setAttribute?.('aria-activedescendant', `admin-cmd-opt-${selectedIndex}`);
  }

  function renderPaletteIcon(href) {
    if (href === '__octo__') {
      return "<img src=\"/Assets/octo_logo.png\" alt=\"\" class=\"icon brand octo-mode-icon\" />";
    }
    const safe = /^#[ib]-[a-z0-9-]+$/i.test(String(href || '')) ? href : '#i-sliders-horizontal';
    const cls = safe.startsWith('#b-') ? 'icon brand' : 'icon';
    return `<svg class="${cls}" aria-hidden="true"><use href="${escHtml(safe)}"/></svg>`;
  }

  function renderPaletteList() {
    if (!mountedDoc) return;
    const listEl = mountedDoc.getElementById('admin-cmd-list');
    if (!listEl) return;
    if (!currentMatches.length) {
      listEl.innerHTML = "<div class=\"admin-cmd-empty\">没有匹配的设置或页面。</div>";
      syncActiveDescendant();
      return;
    }
    if (selectedIndex < 0) selectedIndex = 0;
    if (selectedIndex >= currentMatches.length) selectedIndex = currentMatches.length - 1;
    listEl.innerHTML = currentMatches.map((item, idx) => {
      const active = idx === selectedIndex;
      const badge = item.kind === 'tab' ? item.group : item.tabLabel;
      return `<button type="button" class="admin-cmd-item" role="option" id="admin-cmd-opt-${idx}" data-cmd-idx="${idx}" aria-selected="${active ? 'true' : 'false'}">
        <span class="admin-cmd-icon" aria-hidden="true">${renderPaletteIcon(item.iconHref)}</span>
        <span class="admin-cmd-copy">
          <span class="admin-cmd-title">${escHtml(item.title)}</span>
          <span class="admin-cmd-desc">${escHtml(item.description)}</span>
        </span>
        <span class="admin-cmd-tag">${escHtml(badge)}</span>
      </button>`;
    }).join('');
    syncActiveDescendant();
    const activeBtn = listEl.querySelector?.(`[data-cmd-idx="${selectedIndex}"]`);
    activeBtn?.scrollIntoView?.({ block: 'nearest' });
  }

  function openPalette() {
    if (!mountedDoc || isSignInGateVisible(mountedDoc) || isModalBackdropVisible(mountedDoc)) return;
    const palette = mountedDoc.getElementById('admin-cmd-palette');
    const input = mountedDoc.getElementById('admin-cmd-input');
    if (!palette || !input) return;
    closeWorkPopover(false);
    if (typeof closeMobileDrawerFn === 'function') {
      closeMobileDrawerFn();
    } else if (mountedDoc.body?.classList?.contains?.('drawer-open')) {
      mountedDoc.body.classList.remove('drawer-open');
      mountedDoc.getElementById('mobile-nav-toggle')?.setAttribute?.('aria-expanded', 'false');
      const mobileBackdrop = mountedDoc.getElementById('mobile-drawer-backdrop');
      if (mobileBackdrop) mobileBackdrop.hidden = true;
    }
    lastFocusedEl = mountedDoc.activeElement || null;
    cachedTargets = indexAdminSearchTargets(mountedDoc);
    input.value = '';
    selectedIndex = 0;
    currentMatches = filterAdminSearchTargets(cachedTargets, '', 16);
    renderPaletteList();
    palette.hidden = false;
    input.focus();
  }

  function closePalette(restoreFocus = false) {
    if (!mountedDoc) return;
    const palette = mountedDoc.getElementById('admin-cmd-palette');
    if (!palette || palette.hidden) return;
    palette.hidden = true;
    mountedDoc.getElementById('admin-cmd-input')?.removeAttribute?.('aria-activedescendant');
    if (restoreFocus && lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
      lastFocusedEl.focus();
    }
    lastFocusedEl = null;
  }

  function highlightTargetElement(el) {
    if (!el) return;
    if (pulseEl) pulseEl.classList?.remove?.('search-hit-pulse');
    clearTimeout(pulseTimer);
    let ancestor = el.parentElement;
    while (ancestor) {
      if (ancestor.tagName === 'DETAILS' && !ancestor.open) {
        ancestor.open = true;
      }
      ancestor = ancestor.parentElement;
    }
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el.classList?.add?.('search-hit-pulse');
    pulseEl = el;
    pulseTimer = setTimeout(() => {
      if (pulseEl === el) {
        el.classList?.remove?.('search-hit-pulse');
        pulseEl = null;
      }
    }, 2200);
  }

  function executePaletteItem(idx) {
    const item = currentMatches[idx];
    if (!item) return;
    closePalette(false);
    if (typeof openTabFn === 'function') openTabFn(item.tab);
    if (item.element) {
      const reveal = () => highlightTargetElement(item.element);
      if (typeof root.requestAnimationFrame === 'function') {
        root.requestAnimationFrame(reveal);
      } else {
        reveal();
      }
    }
  }

  function movePaletteSelection(delta) {
    if (!currentMatches.length) return;
    selectedIndex = (selectedIndex + delta + currentMatches.length) % currentMatches.length;
    renderPaletteList();
  }

  function closeWorkPopover(restoreFocus = false) {
    if (!mountedDoc) return;
    const popover = mountedDoc.getElementById('admin-work-popover');
    const pill = mountedDoc.getElementById('admin-work-pill');
    if (popover && !popover.hidden) popover.hidden = true;
    if (pill) {
      pill.setAttribute('aria-expanded', 'false');
      if (restoreFocus && typeof pill.focus === 'function') pill.focus();
    }
  }

  function renderWorkPill() {
    if (!mountedDoc) return;
    const wrap = mountedDoc.getElementById('admin-work-pill-wrap');
    const pill = mountedDoc.getElementById('admin-work-pill');
    const labelEl = mountedDoc.getElementById('admin-work-label');
    const countEl = mountedDoc.getElementById('admin-work-count');
    const popMeta = mountedDoc.getElementById('admin-work-pop-meta');
    const popList = mountedDoc.getElementById('admin-work-pop-list');
    if (!wrap || !pill || !labelEl || !popList) return;

    const summary = summarizeBackgroundWork(lastStatusData, lastActivityData);
    pill.classList.toggle('is-active', summary.state === 'active');
    pill.classList.toggle('is-warn', summary.state === 'warn');
    pill.classList.toggle('is-idle', summary.state === 'idle');
    labelEl.textContent = summary.label;

    if (countEl) {
      countEl.hidden = summary.count <= 1;
      countEl.textContent = String(summary.count);
    }
    if (popMeta) {
      popMeta.textContent = summary.count > 0
        ? `${summary.count} ${summary.count === 1 ? 'task' : 'tasks'}`
        : "一切安静";
    }

    if (summary.items.length > 0) {
      popList.innerHTML = summary.items.map(item => `
        <button type="button" class="admin-work-item ${item.state === 'warn' ? 'is-warn' : 'is-active'}" data-work-tab="${escHtml(item.tab)}">
          <span class="admin-work-item-dot" aria-hidden="true"></span>
          <span class="admin-work-item-copy">
            <span class="admin-work-item-title">${escHtml(item.title)}</span>
            <span class="admin-work-item-detail">${escHtml(item.detail)}</span>
          </span>
          <svg class="icon" aria-hidden="true"><use href="#i-caret-right"/></svg>
        </button>`).join('');
    } else if (summary.recentItems.length > 0) {
      popList.innerHTML = summary.recentItems.map(item => `
        <button type="button" class="admin-work-item is-done" data-work-tab="${escHtml(item.tab)}">
          <span class="admin-work-item-dot" aria-hidden="true"></span>
          <span class="admin-work-item-copy">
            <span class="admin-work-item-title">${escHtml(item.title)}</span>
            <span class="admin-work-item-detail">${escHtml(item.detail)}</span>
          </span>
          <svg class="icon" aria-hidden="true"><use href="#i-caret-right"/></svg>
        </button>`).join('');
    } else {
      popList.innerHTML = `<div class="admin-work-empty">当前没有运行后台扫描或下载。</div>
 <div class="admin-work-shortcuts">
<button type="button" class="btn btn-ghost btn-sm" data-work-tab="status">状态</button>
<button type="button" class="btn btn-ghost btn-sm" data-work-tab="fetched">已获取歌曲</button>
 <button type="button" class="btn btn-ghost btn-sm" data-work-tab="health">曲库健康</button>
 </div>`;
    }
  }

  function renderSetupGuide(statusData, settingsData, opts = {}) {
    const doc = opts.document || mountedDoc || root.document || null;
    if (!doc) return false;
    const guideEl = doc.getElementById('status-setup-guide');
    const stepsEl = doc.getElementById('setup-guide-steps');
    const titleEl = doc.getElementById('setup-guide-title');
    const progressEl = doc.getElementById('setup-guide-progress');
    const barFill = doc.getElementById('setup-guide-bar-fill');
    if (!guideEl || !stepsEl) return false;

    const guide = buildSetupGuideSteps(statusData, settingsData, {
      dismissed: readDismissedGuide(opts.storage),
      playerUrl: opts.playerUrl || getPlayerUrlFn(),
    });

    guideEl.hidden = !guide.visible;
    guideEl.classList.toggle('is-core-done', guide.allCoreDone);
    if (!guide.visible) return false;

    const scanningStep = guide.steps.find(step => step.state === 'active');
    if (titleEl) {
      titleEl.textContent = scanningStep ? "为你的曲库建立索引" : "完成设置 Soulcold";
    }
    if (progressEl) {
      progressEl.textContent = `${guide.totalCount} 的 ${guide.completedCount} 已完成`;
    }
    if (barFill) {
      barFill.style.width = `${Math.round((100 * guide.completedCount) / Math.max(1, guide.totalCount))}%`;
    }

    let highlightedNext = false;
    const markup = guide.steps.map(step => {
      const isNextCore = !highlightedNext && !step.optional && step.state !== 'done';
      if (isNextCore) highlightedNext = true;
      const markIcon = step.state === 'done'
        ? "<svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-check\"/></svg>"
        : step.state === 'active'
          ? "<svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-circle-notch\"/></svg>"
          : '';
      const btnCls = isNextCore ? 'btn btn-primary btn-sm setup-guide-step-action' : 'btn btn-ghost btn-sm setup-guide-step-action';
      const actionHtml = step.href
        ? `<a class="${btnCls}" href="${escHtml(step.href)}" target="_blank" rel="noopener"><span>${escHtml(step.actionLabel)}</span><svg class="icon" aria-hidden="true"><use href="#i-arrow-square-out"/></svg></a>`
        : `<button type="button" class="${btnCls}" data-open-tab="${escHtml(step.tab)}"><span>${escHtml(step.actionLabel)}</span><svg class="icon" aria-hidden="true"><use href="#i-caret-right"/></svg></button>`;
      return `<li class="setup-guide-step is-${escHtml(step.state)}">
        <span class="setup-guide-mark" aria-hidden="true">${markIcon}</span>
        <span class="setup-guide-step-copy">
          <span class="setup-guide-step-title">${escHtml(step.title)}</span>
          <span class="setup-guide-step-detail">${escHtml(step.detail)}</span>
        </span>
        ${actionHtml}
      </li>`;
    }).join('');

    if (stepsEl.dataset.rendered !== markup) {
      stepsEl.innerHTML = markup;
      stepsEl.dataset.rendered = markup;
    }
    return true;
  }

  function syncPillVisibility() {
    if (!mountedDoc) return;
    const wrap = mountedDoc.getElementById('admin-work-pill-wrap');
    if (!wrap) return;
    const hide = isSignInGateVisible(mountedDoc);
    wrap.hidden = hide;
    if (hide) {
      closePalette(false);
      closeWorkPopover(false);
    }
  }

  function onGateChange(isOpen) {
    gateOpen = Boolean(isOpen);
    syncPillVisibility();
    if (!gateOpen) renderWorkPill();
  }

  function updateStatus(statusData, settingsData) {
    lastStatusData = statusData || null;
    if (settingsData !== undefined) lastSettingsData = settingsData;
    renderWorkPill();
  }

  function updateActivity(items) {
    lastActivityData = Array.isArray(items) ? items : [];
    renderWorkPill();
  }

  function mount(opts = {}) {
    mountedDoc = opts.document || root.document || null;
    if (typeof opts.openTab === 'function') openTabFn = opts.openTab;
    if (typeof opts.getPlayerUrl === 'function') getPlayerUrlFn = opts.getPlayerUrl;
    if (typeof opts.onDismissSetupGuide === 'function') onDismissSetupGuideFn = opts.onDismissSetupGuide;
    if (typeof opts.closeMobileDrawer === 'function') closeMobileDrawerFn = opts.closeMobileDrawer;
    if (!mountedDoc) return;

    if (!listenersBound) {
      listenersBound = true;

      const searchBtn = mountedDoc.getElementById('admin-quick-search-btn');
      searchBtn?.addEventListener('click', () => openPalette());

      const palette = mountedDoc.getElementById('admin-cmd-palette');
      const input = mountedDoc.getElementById('admin-cmd-input');
      const listEl = mountedDoc.getElementById('admin-cmd-list');
      const closeBtn = mountedDoc.getElementById('admin-cmd-close');

      palette?.addEventListener('click', (e) => {
        if (e.target === palette) closePalette(true);
      });
      closeBtn?.addEventListener('click', () => closePalette(true));

      input?.addEventListener('input', () => {
        selectedIndex = 0;
        currentMatches = filterAdminSearchTargets(cachedTargets, input.value, 16);
        renderPaletteList();
      });

      listEl?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-cmd-idx]');
        if (!btn) return;
        const idx = Number(btn.dataset?.cmdIdx ?? btn.getAttribute?.('data-cmd-idx'));
        if (Number.isInteger(idx)) executePaletteItem(idx);
      });

      listEl?.addEventListener('mousemove', (e) => {
        const btn = e.target?.closest?.('[data-cmd-idx]');
        if (!btn) return;
        const idx = Number(btn.dataset?.cmdIdx ?? btn.getAttribute?.('data-cmd-idx'));
        if (Number.isInteger(idx) && idx !== selectedIndex) {
          selectedIndex = idx;
          listEl.querySelectorAll?.('.admin-cmd-item').forEach((node, nodeIdx) => {
            node.setAttribute('aria-selected', nodeIdx === selectedIndex ? 'true' : 'false');
          });
          syncActiveDescendant();
        }
      });

      const pill = mountedDoc.getElementById('admin-work-pill');
      const popover = mountedDoc.getElementById('admin-work-popover');
      const popList = mountedDoc.getElementById('admin-work-pop-list');
      const pillWrap = mountedDoc.getElementById('admin-work-pill-wrap');

      pill?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!popover) return;
        const nextOpen = popover.hidden;
        if (nextOpen) renderWorkPill();
        popover.hidden = !nextOpen;
        pill.setAttribute('aria-expanded', String(nextOpen));
      });

      popList?.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-work-tab]');
        if (!btn) return;
        const tab = btn.dataset?.workTab || btn.getAttribute?.('data-work-tab');
        closeWorkPopover(false);
        if (tab && typeof openTabFn === 'function') openTabFn(tab);
      });

      const dismissBtn = mountedDoc.getElementById('setup-guide-dismiss');
      dismissBtn?.addEventListener('click', () => {
        writeDismissedGuide(opts.storage);
        renderSetupGuide(lastStatusData, lastSettingsData, { storage: opts.storage });
        onDismissSetupGuideFn?.();
      });

      mountedDoc.addEventListener('click', (e) => {
        if (popover && !popover.hidden && pillWrap && !pillWrap.contains?.(e.target)) {
          closeWorkPopover(false);
        }
      });

      mountedDoc.addEventListener('keydown', (e) => {
        const key = String(e.key || '');
        const lower = key.toLowerCase();
        if ((e.ctrlKey || e.metaKey) && !e.altKey && lower === 'k') {
          if (isSignInGateVisible(mountedDoc)) return;
          const isOpen = Boolean(palette && !palette.hidden);
          if (!isOpen && isModalBackdropVisible(mountedDoc)) return;
          e.preventDefault();
          if (isOpen) closePalette(true);
          else openPalette();
          return;
        }

        if (palette && !palette.hidden) {
          if (key === 'Escape') {
            e.preventDefault();
            e.stopImmediatePropagation?.();
            closePalette(true);
          } else if (key === 'ArrowDown') {
            e.preventDefault();
            movePaletteSelection(1);
          } else if (key === 'ArrowUp') {
            e.preventDefault();
            movePaletteSelection(-1);
          } else if (key === 'Enter') {
            if (e.target === closeBtn) return;
            e.preventDefault();
            executePaletteItem(selectedIndex);
          } else if (key === 'Tab') {
            e.preventDefault();
            if (input && closeBtn) {
              const active = mountedDoc.activeElement;
              if (e.shiftKey) {
                (active === closeBtn ? input : closeBtn).focus();
              } else {
                (active === input ? closeBtn : input).focus();
              }
            } else {
              input?.focus?.();
            }
          }
          return;
        }

        if (key === 'Escape' && popover && !popover.hidden) {
          if (isModalBackdropVisible(mountedDoc)) return;
          e.preventDefault();
          e.stopImmediatePropagation?.();
          closeWorkPopover(true);
        }
      });
    }

    syncPillVisibility();
    renderWorkPill();
    if (lastStatusData) {
      renderSetupGuide(lastStatusData, lastSettingsData);
    }
  }

  root.OctoAdminQuickJump = {
    DISMISS_SETUP_GUIDE_KEY,
    TAB_KEYWORDS,
    indexAdminSearchTargets,
    filterAdminSearchTargets,
    summarizeBackgroundWork,
    buildSetupGuideSteps,
    mount,
    openPalette,
    closePalette,
    updateStatus,
    updateActivity,
    renderSetupGuide,
    onGateChange,
  };
})(typeof window !== 'undefined' ? window : globalThis);
