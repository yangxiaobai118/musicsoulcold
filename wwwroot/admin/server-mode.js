// Octo vs Navidrome mode UI helpers for the Status and Music server pages.
(function (root) {
  'use strict';

  function normalizeMode(value) {
    return String(value || '').trim().toLowerCase() === 'octo' ? 'octo' : 'navidrome';
  }

  const OCTO_ICON_HTML = "<img src=\"/Assets/octo_logo.png\" alt=\"\" class=\"icon brand octo-mode-icon\" />";
  const NAVIDROME_ICON_HTML = "<svg class=\"icon brand\" aria-hidden=\"true\"><use href=\"#b-navidrome\"/></svg>";

  function applyStatusMode(doc, modeValue) {
    if (!doc) return;
    const isOcto = normalizeMode(modeValue) === 'octo';
    const iconHtml = isOcto ? OCTO_ICON_HTML : NAVIDROME_ICON_HTML;

    const card = doc.querySelector?.('.status-card[data-svc="navidrome"]');
    if (card) {
      const mark = card.querySelector?.('.status-card-mark');
      const title = card.querySelector?.('.status-card-title');
      const foot = card.querySelector?.('.status-card-foot');
      if (mark) mark.innerHTML = iconHtml;
      if (title) title.textContent = isOcto ? "Soulcold 曲库" : 'Navidrome';
      if (foot) foot.textContent = isOcto ? "内置开放Subsonic服务器" : "你的曲库";
    }

    const navBtn = doc.querySelector?.('.sidebar-nav-item[data-tab="subsonic"]');
    const navIconSlot =
      doc.getElementById?.('nav-music-server-icon') ||
      navBtn?.querySelector?.('.sidebar-nav-icon') ||
      doc.querySelector?.('.sidebar-nav-item[data-tab="subsonic"] .sidebar-nav-icon');
    if (navIconSlot) {
      navIconSlot.innerHTML = iconHtml;
    } else {
      const existingIcon = navBtn?.querySelector?.('.icon');
      if (existingIcon && typeof existingIcon.outerHTML === 'string') {
        existingIcon.outerHTML = iconHtml;
      }
    }

    const pageIcon = doc.querySelector?.('section[data-pane="subsonic"] .page-header .page-icon');
    if (pageIcon) {
      pageIcon.innerHTML = iconHtml;
    }

    const lead = doc.getElementById?.('point-at-octo-lead');
    if (lead) {
      lead.innerHTML = isOcto
        ? "在你的音乐应用程序中，使用此地址作为服务器。任何 OpenSubsonic 应用程序都可以使用。"
        : "在你的音乐应用程序中，使用此地址作为服务器，而不是 Navidrome 的。";
    }
    const fine = doc.getElementById?.('point-at-octo-fine');
    if (fine) {
      fine.textContent = isOcto
        ? "使用用户页面中的 Soulcold 账户或 OpenSubsonic API 密钥登录。"
        : "使用你常用的 Navidrome 用户名和密码登录。直接指向 Navidrome 的应用程序会跳过 Soulcold：没有发现，并且喜欢不会下载任何内容。";
    }
  }

  function applyMusicServerPane(doc, modeValue) {
    const isOcto = normalizeMode(modeValue) === 'octo';

    const subtitle = doc.getElementById('music-server-subtitle');
    if (subtitle) {
      subtitle.textContent = isOcto
        ? "Soulcold 直接通过 OpenSubsonic 为你的曲库提供服务，无需外部音乐服务器。"
        : "Navidrome服务器Soulcold位于前面。 Soulcold 首先需要这个。";
    }

    const navSection = doc.getElementById('navidrome-connection-section');
    if (navSection) navSection.hidden = isOcto;

    const octoCard = doc.getElementById('octo-mode-server-section');
    if (octoCard) octoCard.hidden = !isOcto;

    const proxyDesc = doc.querySelector?.('#trusted-proxies-form .set-info-d');
    if (proxyDesc) {
      proxyDesc.textContent = isOcto
        ? "地址或网络，以逗号分隔。来自其中之一的请求可能会说出其背后的真实客户端地址。"
        : "地址或网络，以逗号分隔。其中一个请求可能会说出其背后的人的名字，并且 Soulcold 将该地址传递给 Navidrome。";
    }
  }

  // Parts of a pane that differ in Octo mode: `hide` ids get data-manage-hidden, `show` ids are
  // shown. Most are per-item lists that live in the web player and the cards that point there;
  // the Library folder page's are what Navidrome decides in the other mode, whose fields stay in
  // the page so a save sends their stored values back.
  const MANAGE_PANES = {
    library: {
      hide: ['library-pick-row', 'library-choice-row', 'library-folder-words', 'own-library-words', 'own-library-enabled-row'],
      show: ['library-folder-words-octo', 'own-library-words-octo'],
    },
    health: {
      hide: ['health-overview', 'health-refresh', 'health-gate', 'health-result', 'health-run-wrap', 'health-body', 'health-foot'],
      show: ['health-overview-octo', 'health-manage-card'],
    },
    lossy: {
      hide: ['lossy-overview', 'lossy-gate', 'lossy-filters', 'lossy-shown', 'lossy-list', 'lossy-count', 'lossy-hint', 'lossy-all', 'lossy-none', 'lossy-go', 'lossy-how'],
      show: ['lossy-overview-octo', 'lossy-manage-card'],
    },
    trash: {
      hide: ['trash-card'],
      show: ['trash-manage-card'],
    },
    smartplaylists: {
      hide: ['sp-add-btn', 'sp-refresh', 'sp-stats', 'sp-list-section'],
      show: ['sp-manage-card'],
    },
    libraryactions: {
      hide: ['library-actions-nd-note', 'library-actions-retention-row', 'library-actions-replaced-nd'],
      show: ['library-actions-octo-note', 'library-actions-retention-octo', 'library-actions-replaced-octo'],
    },
  };

  // Activity cards whose page moved to the web player in Octo mode, by the card's page.
  const ACTIVITY_ROUTES = {
    health: '#/attention',
    lossy: '#/attention/better-copy',
  };

  function manageHides(modeValue, section) {
    return normalizeMode(modeValue) === 'octo' && Object.hasOwn(MANAGE_PANES, section);
  }

  // Hides or shows those parts for the mode this server started in, and moves the player
  // caps to the Users pane in Octo mode (back to Smart playlists otherwise).
  function applyManagePanes(doc, modeValue) {
    if (!doc || typeof doc.getElementById !== 'function') return;
    const isOcto = normalizeMode(modeValue) === 'octo';
    for (const pane of Object.values(MANAGE_PANES)) {
      for (const id of pane.hide) {
        const el = doc.getElementById(id);
        if (!el) continue;
        if (isOcto) el.setAttribute?.('data-manage-hidden', '');
        else el.removeAttribute?.('data-manage-hidden');
      }
      for (const id of pane.show) {
        const el = doc.getElementById(id);
        if (el) el.hidden = !isOcto;
      }
    }
    // Octo always reads the folder set here, whichever folder was chosen in Navidrome mode, so its
    // row no longer waits for "A folder I choose".
    doc.getElementById('library-folder-row')?.setAttribute?.('data-depends-when', isOcto ? 'chosen|navidrome' : 'chosen');
    const caps = doc.getElementById('sp-caps-section');
    const target = doc.getElementById(isOcto ? 'users-caps-slot' : 'sp-caps-home');
    if (caps && target && caps.parentNode !== target && typeof target.appendChild === 'function') {
      target.appendChild(caps);
    }
  }

  function activityPlayerRoute(modeValue, page) {
    if (normalizeMode(modeValue) !== 'octo') return null;
    return Object.hasOwn(ACTIVITY_ROUTES, page) ? ACTIVITY_ROUTES[page] : null;
  }

  // The player address plus one of its routes. Anything but a `#/` route opens the player's start.
  function managePlayerHref(playerUrl, route) {
    let base = typeof playerUrl === 'string' && playerUrl.trim() ? playerUrl.trim() : '/player/';
    const hashAt = base.indexOf('#');
    if (hashAt >= 0) base = base.slice(0, hashAt);
    if (!base.endsWith('/')) base += '/';
    const tail = typeof route === 'string' && route.startsWith('#/') ? route : '#/';
    return `${base}${tail}`;
  }

  function applyManageLinks(doc, playerUrl) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    for (const link of doc.querySelectorAll('[data-manage-open]')) {
      const route = link.getAttribute?.('data-manage-open');
      if (route) link.setAttribute?.('href', managePlayerHref(playerUrl, route));
    }
  }

  root.OctoServerMode = {
    normalizeMode,
    applyStatusMode,
    applyMusicServerPane,
    MANAGE_PANES,
    manageHides,
    applyManagePanes,
    activityPlayerRoute,
    managePlayerHref,
    applyManageLinks,
  };
})(typeof window !== 'undefined' ? window : globalThis);
