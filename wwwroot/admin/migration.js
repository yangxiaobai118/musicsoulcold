// Move from Navidrome wizard inside the Music server pane.
// Calls POST /api/admin/migration/inspect (strictly read-only) and POST /api/admin/migration/run.
(function (root) {
  'use strict';

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function countOf(n, one, many) {
    return `${fmtNum(n)} ${Number(n || 0) === 1 ? one : many}`;
  }

  const MIN_NEW_PASSWORD = 8;

  function joinNames(names) {
    const list = (names || []).map(String);
    if (list.length <= 1) return list.join('');
    return `${list.slice(0, -1).join(', ')} 和 ${list[list.length - 1]}`;
  }

  function groupPasswordOutcomes(outcomes) {
    const list = Array.isArray(outcomes) ? outcomes.filter((o) => o && o.username) : [];
    return {
      all: list,
      carried: list.filter((o) => o.status === 'carried'),
      notCarried: list.filter((o) => o.status === 'notCarried'),
      keepsOcto: list.filter((o) => o.status === 'keepsOctoPassword'),
      replaces: list.filter((o) => o.status === 'carried' && o.replacesOctoPassword),
      short: list.filter((o) => o.status === 'carried' && o.underOctoMinimum),
    };
  }

  function passwordRowsFor(outcomes) {
    const groups = groupPasswordOutcomes(outcomes);
    const rows = [];
    groups.all.forEach((o, i) => {
      if (o.status === 'notCarried') {
        rows.push({ username: o.username, kind: 'needed', reason: o.reason || '', inputId: `mig-pw-set-${i}`, keepId: '' });
      } else if (o.status === 'keepsOctoPassword') {
        rows.push({ username: o.username, kind: 'keeps', reason: o.reason || '', inputId: `mig-pw-set-${i}`, keepId: '' });
      } else if (o.status === 'carried' && o.replacesOctoPassword) {
        rows.push({ username: o.username, kind: 'replaces', reason: '', inputId: '', keepId: `mig-pw-keep-${i}` });
      }
    });
    return rows;
  }

  function passwordLead(groups) {
    const others = groups.carried.length > 0;
    if (groups.notCarried.length === 0) {
      if (groups.carried.length === groups.all.length) {
        return "每个人都保留他们的 Navidrome 密码：他们使用现在使用的相同名称和密码登录 Soulcold。";
      }
      if (!others) {
        return "Soulcold 无法携带这些 Navidrome 密码，因此每个人都保留其 Soulcold 账户已有的密码。";
      }
      return "其他人都保留他们的 Navidrome 密码：他们使用现在使用的相同名称和密码登录 Soulcold。";
    }
    const names = joinNames(groups.notCarried.map((o) => o.username));
    const tail = others
      ? " 其他人都保留他们的 Navidrome 密码，并使用他们现在使用的相同名称和密码登录 Soulcold。"
      : " 或者在上面输入Navidrome的密码键并再次检查。";
    const setOne = groups.notCarried.length === 1 ? "为他们设置一个" : "为每人设置一个";
    return `Soulcold 不能携带 ${names} 的 Navidrome 密码。 ${setOne} 在切换之前，所以没有人被锁定。${tail}`;
  }

  function renderPasswordFieldMarkup(row, label, placeholder) {
    return `<div class="mig-field">
 <label class="mig-label" for="${esc(row.inputId)}">${esc(label)}</label>
 <div class="mig-secret-wrap">
<input class="set-input" id="${esc(row.inputId)}" type="password" autocomplete="new-password" spellcheck="false" data-username="${esc(row.username)}" placeholder="${esc(placeholder)}" />
 <button type="button" class="mig-secret-toggle" data-target="${esc(row.inputId)}" aria-pressed="false">显示</button>
</div>
</div>`;
  }

  function renderPasswordRowMarkup(row) {
    const name = esc(row.username);
    if (row.kind === 'needed') {
      return `<li class="mig-pw-row is-needed">
 <div class="mig-pw-who"><span class="mig-pw-name">${name}</span><span class="mig-badge warn">需要密码</span></div>
 <p class="mig-pw-why">${esc(row.reason)}</p>
${renderPasswordFieldMarkup(row, `为${row.username}设置密码`, `至少${MIN_NEW_PASSWORD}个字符`)}
</li>`;
    }
    if (row.kind === 'keeps') {
      return `<li class="mig-pw-row">
 <div class="mig-pw-who"><span class="mig-pw-name">${name}</span><span class="mig-badge">保留其 Soulcold 密码</span></div>
 <p class="mig-pw-why">${esc(row.reason)}</p>
${renderPasswordFieldMarkup(row, `${row.username}的新密码（可选）`, "留空以保留其Soulcold密码")}
</li>`;
    }
    return `<li class="mig-pw-row">
 <div class="mig-pw-who"><span class="mig-pw-name">${name}</span><span class="mig-badge">Soulcold密码更改</span></div>
 <p class="mig-pw-why">${name}已有Soulcold密码。这一举动将其更改为他们的 Navidrome 密码，因此他们现在使用 Navidrome 中使用的密码登录。</p>
 <label class="mig-pw-keep" for="${esc(row.keepId)}">
 <input type="checkbox" id="${esc(row.keepId)}" data-username="${name}" />
 <span>保留Soulcold密码</span>
</label>
</li>`;
  }

  function renderPasswordOutcomesMarkup(outcomes) {
    const groups = groupPasswordOutcomes(outcomes);
    if (groups.all.length === 0) return '';
    const rows = passwordRowsFor(outcomes);
    const shortNote = groups.short.length
      ? `<p class="mig-pw-note">完全按照 Navidrome 中的选择，即使它比 ${MIN_NEW_PASSWORD} 字符短 Soulcold 要求新密码：${esc(joinNames(groups.short.map((o) => o.username)))}.</p>`
      : '';
    const list = rows.length ? `<ul class="mig-pw-list">${rows.map(renderPasswordRowMarkup).join('')}</ul>` : '';
    return `<div class="mig-pw-head">
 <div class="mig-pw-title">密码</div>
<p class="mig-pw-lead">${esc(passwordLead(groups))}</p>
 </div>
${shortNote}
${list}`;
  }

  function findPasswordGaps(outcomes, passwords, switching) {
    const typed = passwords || {};
    const groups = groupPasswordOutcomes(outcomes);
    const missing = switching
      ? groups.notCarried.filter((o) => !typed[o.username]).map((o) => o.username)
      : [];
    const tooShort = Object.keys(typed).filter((name) => [...String(typed[name])].length < MIN_NEW_PASSWORD);
    return { missing, tooShort };
  }

  function buildPayload(fields) {
    const payload = {
      dbPath: String(fields.dbPath || '').trim(),
      switchToOctoMode: !!fields.switchToOctoMode,
    };
    const key = String(fields.passwordKey || '').trim();
    if (key) payload.passwordKey = key;
    const adminUser = String(fields.adminUsername || '').trim();
    if (adminUser) payload.adminUsername = adminUser;
    const adminPass = String(fields.adminPassword || '').trim();
    if (adminPass) payload.adminPassword = adminPass;
    const lfmKey = String(fields.lastFmApiKey || '').trim();
    if (lfmKey) payload.lastFmApiKey = lfmKey;
    const lfmSecret = String(fields.lastFmSecret || '').trim();
    if (lfmSecret) payload.lastFmSecret = lfmSecret;
    const prefixFrom = String(fields.pathPrefixFrom || '').trim();
    if (prefixFrom) {
      payload.pathPrefixFrom = prefixFrom;
      payload.pathPrefixTo = String(fields.pathPrefixTo || '').trim();
    }
    return payload;
  }

  function summarizePreviewKpis(preview) {
    const c = preview?.counts || {};
    const totalPlaylists = Number(c.playlists || 0) + Number(c.smartPlaylists || 0);
    const queuesAndShares = Number(c.playQueues || 0) + Number(c.bookmarks || 0) + Number(c.shares || 0);
    const radioAndCaps = Number(c.internetRadios || 0) + Number(c.playerCaps || 0);
    const scrobblers = Number(c.listenBrainzTokens || 0) + Number(c.lastFmSessions || 0);
    return [
      {
        label: 'Accounts',
        value: fmtNum(c.users),
        sub: `${countOf(c.libraries, 'library', 'libraries')} · ${countOf(c.userLibraryGrants, 'per-user library grant', 'per-user library grants')}`,
      },
      {
        label: "收藏与播放",
        value: fmtNum(c.annotations),
        sub: `跨越 ${countOf(c.songs, 'song', 'songs')} · ${countOf(c.albums, 'album', 'albums')}`,
      },
      {
        label: 'Playlists',
        value: fmtNum(totalPlaylists),
        sub: `${fmtNum(c.playlists)}手动·${fmtNum(c.smartPlaylists)}智能`,
      },
      {
        label: "队列和共享",
        value: fmtNum(queuesAndShares),
        sub: `${countOf(c.playQueues, "播放队列", "播放队列")} · ${countOf(c.bookmarks, 'bookmark', 'bookmarks')} · ${countOf(c.shares, 'share', 'shares')}`,
      },
      {
        label: "电台和帽子",
        value: fmtNum(radioAndCaps),
        sub: `${countOf(c.internetRadios, "电台", "电台")} · ${countOf(c.playerCaps, "播放器比特率上限", "播放器比特率上限")}`,
      },
      {
        label: 'Scrobblers',
        value: fmtNum(scrobblers),
        sub: `${countOf(c.listenBrainzTokens, "ListenBrainz代币", "ListenBrainz 代币")} · ${countOf(c.lastFmSessions, "Last.fm 场次", "Last.fm 场次")}`,
      },
    ];
  }

  function summarizeReportKpis(report) {
    const r = report || {};
    const totalAccounts = Number(r.usersCreated || 0) + Number(r.usersUpdated || 0);
    const totalPlaylists = Number(r.playlistsImported || 0) + Number(r.smartPlaylistsImported || 0);
    const totalExtras =
      Number(r.playQueuesImported || 0) +
      Number(r.bookmarksImported || 0) +
      Number(r.sharesImported || 0);
    const totalRadioCaps =
      Number(r.internetRadiosImported || 0) + Number(r.playerCapsImported || 0);
    const totalScrobblers =
      Number(r.listenBrainzTokensImported || 0) + Number(r.lastFmSessionsImported || 0);
    return [
      {
        label: 'Accounts',
        value: fmtNum(totalAccounts),
        sub: `${fmtNum(r.usersCreated)} 已创建 · ${fmtNum(r.usersUpdated)} 已更新`,
      },
      {
        label: "曲库和 ID",
        value: fmtNum(r.librariesImported),
        sub: `${countOf(r.aliasesRecorded, "Navidrome ID 保留为别名", "Navidrome ID 保留为别名")}，所以旧链接解析`,
      },
      {
        label: "收藏与播放",
        value: fmtNum(r.annotationsImported),
        sub:
          Number(r.songsDated || 0) > 0
            ? `评分、喜欢数量和播放次数 · ${countOf(r.songsDated, "歌曲保留了你添加的日期", "歌曲保留了你添加它们的日期")}`
            : "评分、喜欢数量和播放次数",
      },
      {
        label: 'Playlists',
        value: fmtNum(totalPlaylists),
        sub: `${fmtNum(r.playlistsImported)}手动·${fmtNum(r.smartPlaylistsImported)}智能`,
      },
      {
        label: "队列和共享",
        value: fmtNum(totalExtras),
        sub: `${countOf(r.playQueuesImported, "播放队列", "播放队列")} · ${countOf(r.bookmarksImported, 'bookmark', 'bookmarks')} · ${countOf(r.sharesImported, 'share', 'shares')}`,
      },
      {
        label: "斯克罗布斯和帽子",
        value: fmtNum(totalScrobblers + totalRadioCaps),
        sub: `${fmtNum(r.listenBrainzTokensImported)} ListenBrainz · ${fmtNum(r.lastFmSessionsImported)} Last.fm · ${countOf(r.internetRadiosImported, "电台", "电台")}`,
      },
    ];
  }

  function renderKpiTiles(items) {
    return items
      .map((item) => {
        const isZero = String(item.value ?? '').trim() === '0';
        return `<div class="mig-kpi${isZero ? ' is-zero' : ''}">
          <div class="mig-kpi-label">${esc(item.label)}</div>
          <div class="mig-kpi-val">${esc(item.value)}</div>
          <div class="mig-kpi-sub">${esc(item.sub)}</div>
        </div>`;
      })
      .join('');
  }

  function defaultPeopleChoices(people, accounts, fallbackAccount) {
    const choices = {};
    const taken = new Set();
    for (const person of people || []) {
      const same = accounts.find((name) => name === person.targetUsername) || '';
      choices[person.name] = same;
      if (same) taken.add(same);
    }
    const first = (people || []).find((person) => !choices[person.name]);
    const spare = accounts.includes(fallbackAccount) ? fallbackAccount : accounts[0];
    if (first && spare && !taken.has(spare)) choices[first.name] = spare;
    return choices;
  }

  function peopleChoiceNote(people, choices, sourceName) {
    const chosen = (people || []).filter((person) => choices[person.name]);
    if (chosen.length === 0) {
      return { warn: true, text: "还没有人被选中。为至少一个人选择一个 Soulcold 账户。" };
    }
    const byAccount = new Map();
    for (const person of chosen) {
      const account = choices[person.name];
      byAccount.set(account, [...(byAccount.get(account) || []), person.name]);
    }
    const shared = [...byAccount]
      .filter(([, names]) => names.length > 1)
      .map(([account, names]) => `${joinNames(names)} ${names.length === 2 ? 'both' : 'all'} 转到 ${account}，所以他们的音乐在那里加入。`);
    const left = people.filter((person) => !choices[person.name]);
    const rest = left.length === 1 ? left[0].name : "其余的";
    const count = left.length === 0
      ? `${people.length === 2 ? 'Both' : `All ${fmtNum(people.length)}`}人过来了。`
      : `${fmtNum(chosen.length)} ${fmtNum(people.length)} 人 ${chosen.length === 1 ? 'comes' : 'come'} 结束。 ${rest} ${left.length === 1 ? 'stays' : 'stay'} 仅在 ${sourceName} 中。`;
    return { warn: false, text: [count, ...shared].join(' ') };
  }

  function needsMoreAccounts(people, choices, accounts) {
    const used = new Set(Object.values(choices));
    const staying = people.filter((person) => !choices[person.name]).length;
    return staying > accounts.filter((name) => !used.has(name)).length;
  }

  function renderPeoplePickerMarkup({ people, accounts, choices, sourceName, iconId }) {
    const rows = people
      .map((person, at) => {
        const chosen = choices[person.name] || '';
        const counts = [
          countOf(person.playlists, 'playlist', 'playlists'),
          countOf(person.favorites, 'favorite', 'favorites'),
          `${countOf(person.played, 'song', 'songs')} 已播放`,
        ].join(', ');
        return `<li class="mig-person${chosen ? '' : ' is-off'}" data-umig-person-row="${esc(person.name)}">
<div class="mig-person-who">
<span class="mig-person-name" id="umig-person-${at}">${esc(person.name)}</span>
 <span class="mig-person-counts">${esc(counts)}</span>
</div>
<svg class="icon mig-person-arrow" aria-hidden="true"><use href="#i-caret-right"/></svg>
 <span class="mig-person-to" aria-hidden="true">Soulcold账号</span>
<select class="set-input mig-person-account" data-umig-person="${esc(person.name)}" aria-label="奥克托账户 ${esc(person.name)}" aria-describedby="umig-people-note">
<option value="">不要带过来</option>
 ${accounts.map((name) => `<option value="${esc(name)}"${name === chosen ? ' selected' : ''}>${esc(name)}</option>`).join('')}
</select>
</li>`;
      })
      .join('');
    const note = peopleChoiceNote(people, choices, sourceName);
    return `<div class="mig-group mig-people" id="umig-people">
 <div class="mig-group-title">谁得到谁的音乐</div>
<div class="mig-people-card">
<div class="mig-people-sides" aria-hidden="true">
 <span><svg class="mig-people-logo"><use href="#${esc(iconId)}"/></svg>${esc(sourceName)}</span>
<span>Soulcold帐号</span>
 </div>
<ul class="mig-people-list">${rows}</ul>
</div>
 <p class="mig-people-note${note.warn ? ' is-warn' : ''}" id="umig-people-note" role="status">${esc(note.text)}</p>
 <p class="mig-people-note" id="umig-people-more"${needsMoreAccounts(people, choices, accounts) ? '' : ' hidden'}>有人还没有Soulcold账户吗？ <button type="button" class="link-button" data-open-tab="users">在用户页面添加一个</button>，然后回到这里。</p>
</div>`;
  }

  function reportFollowUps(report) {
    const named = (list) => (Array.isArray(list) ? list.filter(Boolean) : []);
    const notes = [];
    const kept = named(report?.playlistsKept);
    if (kept.length > 0) {
      notes.push(
        `自上次导入以来，${countOf(kept.length, "播放列表是", "播放列表是")} 在 Soulcold 中发生更改或删除，因此 ${kept.length === 1 ? "它留下来" : "他们留下来"} 在 Soulcold 中变为 ${kept.length === 1 ? "是的" : "他们是"}：${kept.join(', ')}。`
      );
    }
    const admins = named(report?.adminsToCheck);
    if (admins.length > 0) {
      notes.push(
        `${joinNames(admins)} ${admins.length === 1 ? "是管理员" : "是管理员"} 在 Navidrome 中，但不在 Soulcold 中。如果需要，请在“用户”页面上进行更改。`
      );
    }
    return notes.concat(named(report?.notCarried));
  }

  function renderUnmatchedMarkup(unmatched) {
    const count = Number(unmatched?.songCount || 0);
    if (count <= 0) return '';
    const one = count === 1;
    const wanted = Number(unmatched.wantedCount || 0);
    const missing = Number(unmatched.missingThereCount || 0);
    const lines = [];
    if (missing >= count) {
      lines.push(one ? "Navidrome 也丢失了文件。" : "Navidrome 也丢失了他们的文件。");
    } else if (missing > 0) {
      lines.push(`Navidrome也丢失了其中${fmtNum(missing)}的文件。`);
    }
    lines.push(
      `当 ${one ? 'It' : "每一个"} 的文件出现在库文件夹中时，它会加入你的库及其星级和播放列表。`
    );
    if (wanted > 0) {
      lines.push(
        one
          ? "有人对它进行了加注星标、评级或播放，或者将其添加到了播放列表中。"
          : `${fmtNum(wanted)} ${wanted === 1 ? 'is' : 'are'} 已加星标、评级、播放或在播放列表中。`
      );
    }
    const songs = Array.isArray(unmatched.songs) ? unmatched.songs : [];
    const rows = songs
      .map((song) => {
        const name = [song.artist, song.title].filter(Boolean).join(' - ') || song.path;
        return `<li>${esc(name)}${song.path && song.path !== name ? `<br><span class="mig-status-note">${esc(song.path)}</span>` : ''}</li>`;
      })
      .join('');
    const more = count - songs.length;
    return `<div class="mig-warn-head">
 <svg class="icon" aria-hidden="true"><use href="#i-info-fill"/></svg>
 <span>${fmtNum(count)} Navidrome ${one ? "歌曲有" : "歌曲有"} 中没有匹配项Soulcold</span>
 <a class="btn btn-ghost btn-sm mig-warn-head-action" href="/api/admin/migration/unmatched.csv" download>下载列表</a>
</div>
 <p class="mig-done-text">${esc(lines.join(' '))}</p>
 <details class="mig-disclosure">
 <summary>显示${one ? "这首歌" : "歌曲"}</summary>
 <div class="mig-disclosure-body"><ul class="mig-bullet-list">${rows}${more > 0 ? `<li>${fmtNum(more)} 列表中还有更多内容可供下载。</li>` : ''}</ul></div>
</details>`;
  }

  function placeUnmatched(doc, beside, unmatched) {
    if (!beside?.parentNode || typeof doc.createElement !== 'function') return;
    let box = beside.parentNode.querySelector?.(':scope > .mig-unmatched');
    if (!box) {
      box = doc.createElement('div');
      box.className = 'mig-warn-box is-calm mig-unmatched';
      beside.parentNode.insertBefore(box, beside);
    }
    const markup = renderUnmatchedMarkup(unmatched);
    box.hidden = markup === '';
    box.innerHTML = markup;
  }

  const WAL_WARNING_RE = /active\s+(?:wal|journal|-wal)|-wal\b/i;

  const SERVICE_SLUGS = {
    navidrome: 'navidrome',
    plex: 'plex',
    jellyfin: 'jellyfin',
    emby: 'emby',
  };

  function classifyMigrationWarnings(warnings) {
    const list = Array.isArray(warnings) ? warnings : [];
    const walWarnings = [];
    const otherWarnings = [];
    for (const item of list) {
      const text = String(item ?? '');
      if (WAL_WARNING_RE.test(text)) {
        walWarnings.push(text);
      } else if (text.trim()) {
        otherWarnings.push(text);
      }
    }
    return { walWarnings, otherWarnings };
  }

  function renderPauseServerHelpMarkup(sourceName, serviceSlug) {
    const name = esc(sourceName || "你的服务器");
    const slug = esc(serviceSlug || 'server');
    const dockerStop = `docker compose 停止 ${slug}`;
    const systemdStop = `sudo systemctl stop ${slug}`;
    return `
 <details class="mig-disclosure mig-wal-help">
 <summary>如何暂停${name}（可选）</summary>
<div class="mig-disclosure-body mig-wal-help-body">
 <div class="mig-wal-option">
<div class="mig-wal-option-title">Docker 组合</div>
<div class="mig-cmd-row">
<code class="mig-cmd">${dockerStop}</code>
 <button type="button" class="btn btn-ghost btn-sm mig-copy-btn" data-mig-copy="${dockerStop}">复制</button>
</div>
<div class="mig-wal-option-hint">稍后再用<code>docker compose start ${slug}</code>.</div>
重新开始</div>
 <div class="mig-wal-option">
 <div class="mig-wal-option-title">Portainer、Unraid、Docker Desktop、Synology 或 CasaOS</div>
 <div class="mig-wal-option-desc">打开容器列表，找到${slug}，然后点击停止。</div>
 </div>
 <div class="mig-wal-option">
 <div class="mig-wal-option-title">Linux服务（系统）</div>
<div class="mig-cmd-row">
<code class="mig-cmd">${systemdStop}</code>
<button type="button" class="btn btn-ghost btn-sm mig-copy-btn" data-mig-copy="${systemdStop}">复制</button>
 </div>
</div>
</div>
</details>`;
  }

  function renderMusicFilesPreflightMarkup(musicFiles, opts) {
    if (!musicFiles || !musicFiles.status || musicFiles.status === 'not_applicable') {
      return '';
    }
    const o = opts || {};
    const status = String(musicFiles.status);
    const hasDanger = Boolean(musicFiles.doNotDeleteSourceWarning);
    const sampledCount = Number(musicFiles.sampledCount || 0);
    const foundCount = Number(musicFiles.foundCount || 0);
    const foundViaRemapCount = Number(musicFiles.foundViaRemapCount || 0);
    const octoFolder = String(musicFiles.octoMusicFolder || '').trim();
    const readOnly = Boolean(musicFiles.octoFolderReadOnly);
    const summary = String(musicFiles.summary || '').trim();
    const recheckBtnId = String(o.recheckBtnId || '').trim();
    const applyRemapBtnId = String(o.applyRemapBtnId || '').trim();

    let modClass = 'is-warn';
    let iconId = 'i-warning';
    let title = "音乐文件夹检查";
    let counterBadgeClass = 'warn';
    if (status === 'verified') {
      modClass = 'is-verified';
      iconId = 'i-check-circle';
      title = "音乐文件已到位验证";
      counterBadgeClass = 'ok';
    } else if (status === 'remap_suggested') {
      modClass = 'is-remap';
      iconId = 'i-folder';
      title = "在不同文件夹路径下找到的音乐文件";
      counterBadgeClass = 'info';
    } else if (status === 'partial') {
      modClass = 'is-warn';
      iconId = 'i-warning';
      title = "某些曲库对 Soulcold 尚不可见";
      counterBadgeClass = 'warn';
    } else if (status === 'not_visible') {
      modClass = hasDanger ? 'is-alert is-danger' : 'is-alert';
      iconId = 'i-warning';
      title = "Soulcold 还无法看到你的音乐文件";
      counterBadgeClass = hasDanger ? 'bad' : 'warn';
    } else if (status === 'folder_missing') {
      modClass = hasDanger ? 'is-alert is-danger' : 'is-alert';
      iconId = 'i-warning';
      title = "Soulcold的音乐文件夹未安装";
      counterBadgeClass = hasDanger ? 'bad' : 'warn';
    }

    const metaPills = [];
    if (sampledCount > 0) {
      let counterText = `找到 ${fmtNum(foundCount)} / ${fmtNum(sampledCount)}`;
      if (status === 'verified') {
        counterText = `${fmtNum(foundCount)} / ${fmtNum(sampledCount)} 已验证`;
      } else if (status === 'remap_suggested' && foundViaRemapCount > 0) {
        counterText = `${fmtNum(foundViaRemapCount)} / ${fmtNum(sampledCount)} 通过重映射匹配`;
      }
      metaPills.push(`<span class="mig-badge ${counterBadgeClass} mig-files-counter">${esc(counterText)}</span>`);
    }
    if (octoFolder) {
      metaPills.push(`<span class="mig-badge mig-files-folder-pill"><code>${esc(octoFolder)}</code></span>`);
    }
    if (readOnly) {
      metaPills.push("<span class=\"mig-badge mig-files-ro-badge\">只读挂载</span>");
    }

    const recheckBtnHtml = `<button type="button" class="btn btn-ghost btn-sm mig-files-recheck"${recheckBtnId ? ` id="${esc(recheckBtnId)}"` : ''}>重新检查文件夹</button>`;

    const safetyHtml = hasDanger
      ? `<div class="mig-files-safety-note" role="alert">
 <svg class="icon" aria-hidden="true"><use href="#i-warning"/></svg>
 <span><strong>请勿删除旧服务器或容器。</strong> 迁移会导入你的数据库（播放列表、收藏、历史记录和账户），而不是你的音频文件.</span>
</div>`
      : '';

    const suggestedFrom = String(musicFiles.suggestedPrefixFrom || '').trim();
    const suggestedTo = String(musicFiles.suggestedPrefixTo || '').trim();
    const suggestedToDisplay = suggestedTo || octoFolder;
    const showRemapStrip = Boolean(suggestedFrom) && (status === 'remap_suggested' || Boolean(applyRemapBtnId));
    const remapHtml = showRemapStrip
      ? `<div class="mig-files-remap-bar">
<span class="mig-files-remap-paths">
<code>${esc(suggestedFrom)}</code> -> <code>${esc(suggestedToDisplay)}</code>
 </span>
${applyRemapBtnId ? `<button type="button" class="btn btn-primary btn-sm" id="${esc(applyRemapBtnId)}" data-prefix-from="${esc(suggestedFrom)}" data-prefix-to="${esc(suggestedTo)}">应用路径映射&amp;重新检查</button>` : ''}
</div>`
      : '';

    const libs = Array.isArray(musicFiles.libraries) ? musicFiles.libraries : [];
    const showLibs = libs.length > 1 || libs.some((lib) => lib && (lib.status === 'not_visible' || lib.status === 'partial'));
    const libsHtml = showLibs
      ? `<div class="mig-files-libs">
${libs.map((lib) => {
            const libStatus = String(lib?.status || 'not_visible');
            const libFound = Number(lib?.found || 0);
            const libSampled = Number(lib?.sampled || 0);
            let badgeCls = 'bad';
            let badgeText = `${fmtNum(libFound)} / ${fmtNum(libSampled)} 不可见`;
            if (libStatus === 'verified') {
              badgeCls = 'ok';
              badgeText = `${fmtNum(libFound)} / ${fmtNum(libSampled)} 已验证`;
            } else if (libStatus === 'partial') {
              badgeCls = 'warn';
              badgeText = `${fmtNum(libFound)} / ${fmtNum(libSampled)} 部分`;
            } else if (libStatus === 'remap_suggested') {
              badgeCls = 'info';
              badgeText = `${fmtNum(libFound)} / ${fmtNum(libSampled)} 通过重映射`;
            } else if (libStatus === 'folder_missing') {
              badgeCls = 'bad';
              badgeText = libSampled > 0 ? `${fmtNum(libFound)} / ${fmtNum(libSampled)} 文件夹丢失` : "文件夹丢失";
            } else if (libStatus === 'not_applicable' && libSampled === 0) {
              badgeCls = '';
              badgeText = "没有采样曲目";
            }
            const libPath = String(lib?.sourcePath || '').trim();
            return `<div class="mig-files-lib-row" data-lib-status="${esc(libStatus)}">
              <div class="mig-files-lib-info">
                <span class="mig-files-lib-name">${esc(lib?.name || "曲库")}</span>
                ${libPath ? `<code class="mig-files-lib-path">${esc(libPath)}</code>` : ''}
              </div>
              <span class="mig-badge${badgeCls ? ` ${badgeCls}` : ''} mig-files-lib-badge">${esc(badgeText)}</span>
            </div>`;
          }).join('')}
</div>`
      : '';

    const guidance = Array.isArray(musicFiles.guidance)
      ? musicFiles.guidance.map((g) => String(g ?? '').trim()).filter(Boolean)
      : [];
    const openGuide = status === 'not_visible' || status === 'folder_missing';
    const guideSummary = status === 'verified' ? "储存注意事项" : "如何使你的音乐文件对 Soulcold 可见";
    const guideHtml = guidance.length > 0
      ? `<details class="mig-files-guide"${openGuide ? ' open' : ''}>
          <summary>${esc(guideSummary)}</summary>
          <ul class="mig-bullet-list mig-files-guide-list">
            ${guidance.map((line) => `<li>${esc(line)}</li>`).join('')}
          </ul>
        </details>`
      : '';

    return `<div class="mig-files-card ${modClass}" data-music-files-status="${esc(status)}">
      <div class="mig-files-head">
        <div class="mig-files-head-main">
          <div class="mig-files-title-row">
            <svg class="icon mig-files-icon" aria-hidden="true"><use href="#${iconId}"/></svg>
            <span class="mig-files-title">${esc(title)}</span>
          </div>
          ${metaPills.length ? `<div class="mig-files-meta">${metaPills.join('')}</div>` : ''}
        </div>
        ${recheckBtnHtml}
      </div>
      ${summary ? `<p class="mig-files-summary">${esc(summary)}</p>` : ''}
      ${safetyHtml}
      ${remapHtml}
      ${libsHtml}
      ${guideHtml}
    </div>`;
  }

  function shouldAnimateSteps() {
    if (typeof root.matchMedia !== 'function') return false;
    try {
      return !root.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (_) {
      return false;
    }
  }

  function readScanProgress(statusData) {
    const lib = statusData?.library || null;
    const mb = statusData?.musicBackend || null;
    const scanning = Boolean(lib?.scanning || mb?.scanning);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const songs = num(lib?.songs ?? mb?.tracks);
    const scanPhaseRaw = lib?.scanPhase ?? mb?.scanPhase;
    const scanPhase = typeof scanPhaseRaw === 'string' && scanPhaseRaw.trim() ? scanPhaseRaw.trim().toLowerCase() : null;
    const scanListed = num(lib?.scanListed ?? mb?.scanListed);
    const scanRead = num(lib?.scanRead ?? mb?.scanRead);
    const scanTotal = num(lib?.scanTotal ?? mb?.scanTotal);
    return { scanning, songs, scanPhase, scanListed, scanRead, scanTotal };
  }

  function summarizeImportProgressDetail(report, isUniversal) {
    const r = report || {};
    if (!isUniversal) {
      const accounts = Number(r.usersCreated || 0) + Number(r.usersUpdated || 0);
      const annotations = Number(r.annotationsImported || 0);
      const playlists = Number(r.playlistsImported || 0) + Number(r.smartPlaylistsImported || 0);
      return `${fmtNum(accounts)} ${accounts === 1 ? 'account' : 'accounts'}、${fmtNum(annotations)} 星级和播放次数、${fmtNum(playlists)} ${playlists === 1 ? 'playlist' : 'playlists'}`;
    }
    const parts = [];
    const playable = Number(r.ownedMatched || 0) + Number(r.streamingHybridTracks || 0);
    if (playable > 0) parts.push(`${fmtNum(playable)} ${playable === 1 ? 'track' : 'tracks'}`);
    const playlists = Number(r.playlistsImported || 0) + Number(r.playlistsMerged || 0) + Number(r.smartPlaylistsImported || 0);
    if (playlists > 0) parts.push(`${fmtNum(playlists)} ${playlists === 1 ? 'playlist' : 'playlists'}`);
    const favs = Number(r.annotationsImported || 0) + Number(r.pendingFavoritesSaved || 0);
    if (favs > 0) parts.push(`${fmtNum(favs)} 星级和喜欢`);
    const plays = Number(r.playEventsImported || 0);
    if (plays > 0) parts.push(`${fmtNum(plays)} 听`);
    return parts.length ? parts.join(', ') : "迁移数据已保存";
  }

  function buildMigrationMilestones(includeModeSwitch) {
    const stages = [
      {
        id: 'snapshot',
        label: "拍摄迁移前安全备份快照",
        detail: "在写入之前保存回滚快照...",
        state: 'active',
      },
      {
        id: 'import',
        label: "导入账户、播放列表、收藏和收听历史记录",
        detail: 'Waiting...',
        state: 'pending',
      },
    ];
    if (includeModeSwitch) {
      stages.push({
        id: 'mode',
        label: "保存Soulcold内置服务器模式",
        detail: 'Waiting...',
        state: 'pending',
      });
    }
    return stages;
  }

  function stageIconSymbol(stageState) {
    if (stageState === 'done') return 'i-check';
    if (stageState === 'active') return 'i-circle-notch';
    if (stageState === 'warn') return 'i-warning';
    return 'i-circle-dashed';
  }

  function renderStageListHtml(stages) {
    return `<ol class="mig-stage-list">${stages.map((st) => {
      const cls = `mig-stage-item is-${esc(st.state || 'pending')}`;
      const spinCls = st.state === 'active' ? ' is-spin' : '';
      return `<li class="${cls}" data-stage-id="${esc(st.id || '')}" data-stage-state="${esc(st.state || 'pending')}">
        <span class="mig-stage-icon" aria-hidden="true">
          <svg class="icon${spinCls}" aria-hidden="true"><use href="#${stageIconSymbol(st.state)}"/></svg>
        </span>
        <div class="mig-stage-copy">
          <div class="mig-stage-label">${esc(st.label)}</div>
          ${st.detail ? `<div class="mig-stage-detail">${esc(st.detail)}</div>` : ''}
        </div>
      </li>`;
    }).join('')}</ol>`;
  }

  function renderLiveProgressMarkup(title, stages, pct, indeterminate) {
    const fillStyle = indeterminate ? '' : ` style="width:${Math.max(0, Math.min(100, Number(pct || 0)))}%"`;
    const isDone = !indeterminate && Number(pct || 0) >= 100;
    return `
      <div class="mig-handoff-head">
        <span class="mig-handoff-title">${esc(title)}</span>
        <span class="mig-handoff-pct">${indeterminate ? 'Working...' : `${Math.round(Number(pct || 0))}%`}</span>
      </div>
      <div class="mig-progress-track${indeterminate ? ' is-indeterminate' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100"${indeterminate ? '' : ` aria-valuenow="${Math.round(Number(pct || 0))}"`}>
        <div class="mig-progress-fill${isDone ? ' is-done' : ''}"${fillStyle}></div>
      </div>
      ${renderStageListHtml(stages)}`;
  }

  function renderHandoffMarkup(view) {
    const toneCls = view.complete ? ' is-complete' : view.warn ? ' is-warn' : '';
    const indeterminate = view.pct === null || view.pct === undefined;
    const fillStyle = indeterminate ? '' : ` style="width:${Math.max(0, Math.min(100, Number(view.pct)))}%"`;
    const badgeText = view.badge || (indeterminate ? "进行中" : `${Math.round(Number(view.pct))}%`);
    let footHtml = '';
    if (view.earlyPlayerHref && view.earlySongs > 0) {
      footHtml = `<div class="mig-handoff-foot">
 <span class="mig-hint">你可以在文件夹的其余部分完成扫描时开始浏览。</span>
<a class="btn btn-ghost btn-sm" href="${esc(view.earlyPlayerHref)}" target="_blank" rel="noopener">打开网络播放器（${fmtNum(view.earlySongs)}准备就绪）</a>
 </div>`;
    } else if (view.showRetry) {
      footHtml = `<div class="mig-handoff-foot">
 <span class="mig-hint">${esc(view.retryNote || "Soulcold还没有回答。服务器完成重新启动后，你可以再次检查。")}</span>
 <button type="button" class="btn btn-ghost btn-sm" id="${esc(view.retryBtnId)}">重试检查</button>
</div>`;
    }
    return `
      <div class="mig-handoff-card${toneCls}" data-handoff-phase="${esc(view.phase || 'restarting')}">
        <div class="mig-handoff-head">
          <span class="mig-handoff-title">${esc(view.title)}</span>
          <span class="mig-handoff-pct">${esc(badgeText)}</span>
        </div>
        <div class="mig-progress-track${indeterminate ? ' is-indeterminate' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100"${indeterminate ? '' : ` aria-valuenow="${Math.round(Number(view.pct))}"`}>
          <div class="mig-progress-fill${view.complete ? ' is-done' : ''}"${fillStyle}></div>
        </div>
        ${renderStageListHtml(view.stages)}
        ${footHtml}
      </div>`;
  }

  const SWITCH_STEPS = ['导入', '重启', "索引你的音乐", '播放'];
  const SWITCH_ROW_DESC = "Soulcold 然后通过 OpenSubsonic 为你的库、账户和播放列表提供服务，无需其他音乐服务器。导入后：重新启动一次（5 到 10 秒）即可应用它，然后 Soulcold 在其自己的页面上索引每首歌曲的实时进度。将 Server.Mode = \"Octo\" 保存到 settings.json。";
  const SWITCH_HEADLINE = "导入完成，还剩一步";
  const SWITCH_BADGE = "重启切换到Soulcold";

  function switchSummaryTail() {
    return "现在重新启动 Soulcold 以切换到它自己的库。它会在 5 到 10 秒内返回，然后在自己的页面上索引你的音乐和进度。";
  }

  function renderSwitchNextStepHtml(btnId, moreHtml) {
    const track = SWITCH_STEPS.map((label, i) => {
      const cls = i === 0 ? 'is-done' : i === 1 ? 'is-next' : '';
      const mark = i === 0
        ? "<svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-check\"/></svg>"
        : String(i + 1);
      return `<li class="${cls}"${i === 1 ? ' aria-current="step"' : ''}><span class="mig-next-num">${mark}</span><span>${esc(label)}</span></li>`;
    }).join('');
    return `<div class="mig-next-step">
 <ol class="mig-next-track" aria-label="正在迁移到内置服务器">${track}</ol>
 <div class="mig-next-row">
<button type="button" class="btn btn-primary mig-next-cta" id="${esc(btnId)}">
 <svg class="icon" aria-hidden="true"><use href="#i-arrows-clockwise"/></svg>
<span>立即重启Soulcold</span>
</button>
 <span class="mig-next-note">切换到Soulcold自己的库。索引位于其自己的页面上。</span>
 </div>
 ${moreHtml ? `<div class="mig-next-more">${moreHtml}</div>` : ''}
 </div>`;
  }

  async function readErrorMessage(response, fallback) {
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error.trim()) {
        return data.error.trim();
      }
      if (data && typeof data.message === 'string' && data.message.trim()) {
        return data.message.trim();
      }
    } catch (_) {
    }
    return fallback;
  }

  function mount(opts) {
    const doc = opts.document;
    const api = opts.api;
    const toast = opts.toast || (() => {});
    const onModeSwitched = opts.onModeSwitched || (() => {});
    const onExitFocus = opts.onExitFocus || (() => {});
    const onFocusChange = opts.onFocusChange || (() => {});
    const onRestartAndTrack = typeof opts.onRestartAndTrack === 'function' ? opts.onRestartAndTrack : null;
    const onSwitchRequested = typeof opts.onSwitchRequested === 'function' ? opts.onSwitchRequested : null;
    const getPlayerUrl = typeof opts.getPlayerUrl === 'function' ? opts.getPlayerUrl : null;
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const restartPollMs = typeof opts.restartPollMs === 'number' ? opts.restartPollMs : 1500;
    const restartGraceMs = typeof opts.restartGraceMs === 'number' ? opts.restartGraceMs : 1500;
    const scanPollMs = typeof opts.scanPollMs === 'number' ? opts.scanPollMs : 2000;
    const restartTimeoutMs = typeof opts.restartTimeoutMs === 'number' ? opts.restartTimeoutMs : 60_000;

    const rootEl = doc.getElementById('navidrome-migration-section');
    if (!rootEl) return null;

    const navCardEl = doc.getElementById('mig-navidrome-card');
    const focusBarEl = doc.getElementById('mig-focus-bar');
    const focusCrumbEl = doc.getElementById('mig-focus-crumb');
    const exitFocusBtn = doc.getElementById('mig-exit-focus-btn');
    const focusAllSourcesBtn = doc.getElementById('mig-focus-all-sources-btn');
    let hub = null;

    const stepPills = [
      doc.getElementById('mig-pill-1'),
      doc.getElementById('mig-pill-2'),
      doc.getElementById('mig-pill-3'),
    ];
    const panelInspect = doc.getElementById('mig-step-inspect');
    const panelReview = doc.getElementById('mig-step-review');
    const panelDone = doc.getElementById('mig-step-done');

    const errorEl = doc.getElementById('mig-error');
    const dbPathInput = doc.getElementById('mig-db-path');
    const passwordKeyInput = doc.getElementById('mig-password-key');
    const adminUserInput = doc.getElementById('mig-admin-user');
    const adminPassInput = doc.getElementById('mig-admin-pass');
    const inspectForm = panelInspect;
    const inspectBtn = doc.getElementById('mig-inspect-btn');
    const inspectStatus = doc.getElementById('mig-inspect-status');

    const reviewPathEl = doc.getElementById('mig-review-path');
    const reviewBadgesEl = doc.getElementById('mig-review-badges');
    const reviewKpisEl = doc.getElementById('mig-review-kpis');
    const reviewFilesEl = doc.getElementById('mig-review-files');
    const reviewWarnBox = doc.getElementById('mig-review-warn');
    const reviewWarnTitle = doc.getElementById('mig-review-warn-title');
    const reviewWarnIcon = doc.getElementById('mig-review-warn-icon');
    const reviewWarnList = doc.getElementById('mig-review-warn-list');
    const reviewWalHelp = doc.getElementById('mig-review-wal-help');
    const reviewKeyWrap = doc.getElementById('mig-review-key-wrap');
    const reviewKeyInput = doc.getElementById('mig-review-password-key');
    const reviewKeyRecheckBtn = doc.getElementById('mig-recheck-key-btn');
    const reviewLfmWrap = doc.getElementById('mig-review-lastfm-wrap');
    const reviewLfmKeyInput = doc.getElementById('mig-lastfm-key');
    const reviewLfmSecretInput = doc.getElementById('mig-lastfm-secret');
    const rollbackListEl = doc.getElementById('mig-rollback-list');
    const switchModeInput = doc.getElementById('mig-switch-mode');
    const changeFileBtn = doc.getElementById('mig-change-file-btn');
    const backBtn = doc.getElementById('mig-back-btn');
    const runBtn = doc.getElementById('mig-run-btn');
    const runStatus = doc.getElementById('mig-run-status');
    const runProgressEl = doc.getElementById('mig-run-progress');

    const doneBannerEl = doc.getElementById('mig-done-banner');
    const doneHeadlineEl = doc.getElementById('mig-done-headline');
    const doneBadgesEl = doc.getElementById('mig-done-badges');
    const doneSummaryEl = doc.getElementById('mig-done-summary');
    const doneCtaRowEl = doc.getElementById('mig-done-cta-row');
    const doneHandoffEl = doc.getElementById('mig-done-handoff');
    const doneKpisEl = doc.getElementById('mig-done-kpis');
    const doneNotesBox = doc.getElementById('mig-done-notes');
    const doneNotesList = doc.getElementById('mig-done-notes-list');
    const doneResetBtn = doc.getElementById('mig-done-reset-btn');

    let activeHandoff = null;
    let activeProgress = null;
    let activeUnmatched = null;

    function resolvePlayerUrl(statusData) {
      const fromStatus = typeof statusData?.playerUrl === 'string' && statusData.playerUrl.trim()
        ? statusData.playerUrl.trim()
        : '';
      if (fromStatus) return fromStatus;
      const fromGetter = getPlayerUrl ? String(getPlayerUrl() || '').trim() : '';
      return fromGetter || '/player/';
    }

    function makeCancelableSession() {
      return { cancelled: false, timers: new Set() };
    }

    function cancelSession(session) {
      if (!session) return;
      session.cancelled = true;
      for (const entry of session.timers) {
        clearTimeout(entry.id);
        entry.resolve(false);
      }
      session.timers.clear();
    }

    function waitForSession(session, ms) {
      if (!session || session.cancelled) return Promise.resolve(false);
      return new Promise((resolve) => {
        const entry = {
          id: null,
          resolve,
        };
        entry.id = setTimeout(() => {
          session.timers.delete(entry);
          resolve(!session.cancelled);
        }, Math.max(0, ms));
        session.timers.add(entry);
      });
    }

    function cancelHandoff() {
      cancelSession(activeHandoff);
      activeHandoff = null;
      cancelSession(activeUnmatched);
      activeUnmatched = null;
    }

    function cancelProgress() {
      cancelSession(activeProgress);
      activeProgress = null;
    }

    function beginLiveMigrationProgress(containerEl, includeModeSwitch) {
      cancelProgress();
      const session = makeCancelableSession();
      activeProgress = session;
      const stages = buildMigrationMilestones(includeModeSwitch);
      if (containerEl) {
        containerEl.hidden = false;
        containerEl.innerHTML = renderLiveProgressMarkup("导入到 Soulcold", stages, 0, true);
      }
      return {
        session,
        stages,
        async finish(report, isUniversal) {
          if (!containerEl || session.cancelled) return;
          const animate = shouldAnimateSteps();
          const total = stages.length;
          const details = {
            snapshot: report?.preSnapshotTaken ? "已保存安全快照" : "快照已跳过",
            import: summarizeImportProgressDetail(report, isUniversal),
            mode: report?.switchedToOctoMode ? "Soulcold 模式已保存（准备重新启动）" : "服务器模式不变",
          };
          for (let i = 0; i < total; i += 1) {
            if (session.cancelled) return;
            stages[i].state = 'done';
            stages[i].detail = details[stages[i].id] || 'Complete';
            if (i + 1 < total) {
              stages[i + 1].state = 'active';
              stages[i + 1].detail = 'Finishing...';
            }
            const pct = Math.round(((i + 1) / total) * 100);
            containerEl.innerHTML = renderLiveProgressMarkup(
              i + 1 === total ? "迁移已保存" : "导入到 Soulcold",
              stages,
              pct,
              false,
            );
            if (animate) {
              const ok = await waitForSession(session, 180);
              if (!ok) return;
            }
          }
          if (activeProgress === session) {
            activeProgress = null;
          }
        },
        hide() {
          if (containerEl) {
            containerEl.hidden = true;
            containerEl.innerHTML = '';
          }
          if (activeProgress === session) {
            cancelProgress();
          }
        },
      };
    }

    let state = {
      step: 1,
      busy: false,
      preview: null,
      report: null,
      hadWalWarning: false,
      lastMusicFilesStatus: null,
      lastDbPath: '',
      pathPrefixFrom: '',
      pathPrefixTo: '',
      passwordRows: [],
    };

    function passwordsSlot() {
      const existing = doc.getElementById('mig-review-passwords');
      if (existing || !panelReview || typeof doc.createElement !== 'function') return existing;
      const slot = doc.createElement('div');
      slot.id = 'mig-review-passwords';
      slot.className = 'mig-passwords';
      slot.hidden = true;
      const anchor = panelReview.querySelector?.('.mig-switch-row');
      if (anchor?.parentNode) anchor.parentNode.insertBefore(slot, anchor);
      else panelReview.appendChild?.(slot);
      return slot;
    }

    function readPasswordDrafts() {
      const drafts = {};
      for (const row of state.passwordRows) {
        const input = row.inputId ? doc.getElementById(row.inputId) : null;
        const keep = row.keepId ? doc.getElementById(row.keepId) : null;
        drafts[row.username] = { value: input ? String(input.value || '') : '', keep: Boolean(keep?.checked) };
      }
      return drafts;
    }

    function renderPasswords(outcomes) {
      const slot = passwordsSlot();
      const drafts = readPasswordDrafts();
      state.passwordRows = passwordRowsFor(outcomes);
      if (!slot) return;
      const html = renderPasswordOutcomesMarkup(outcomes);
      slot.innerHTML = html;
      slot.hidden = !html;
      for (const row of state.passwordRows) {
        const draft = drafts[row.username];
        if (!draft) continue;
        const input = row.inputId ? doc.getElementById(row.inputId) : null;
        if (input && draft.value) input.value = draft.value;
        const keep = row.keepId ? doc.getElementById(row.keepId) : null;
        if (keep && draft.keep) keep.checked = true;
      }
    }

    function collectPasswordChoices() {
      const passwords = {};
      const keepOctoPasswords = [];
      for (const [username, draft] of Object.entries(readPasswordDrafts())) {
        if (draft.value) passwords[username] = draft.value;
        if (draft.keep) keepOctoPasswords.push(username);
      }
      return { passwords, keepOctoPasswords };
    }

    function isMigrationPaneActive() {
      const pane = rootEl.closest?.('section[data-pane="migration"]')
        || doc.querySelector?.('section[data-pane="migration"]');
      if (!pane) return true;
      return Boolean(pane.classList?.contains?.('active'));
    }

    function syncFocusMode() {
      const paneActive = isMigrationPaneActive();
      if (!paneActive) {
        cancelHandoff();
        cancelProgress();
      }
      const hubState = hub?.getHubState?.() || { step: 1, selectedSource: null };
      const navVisible = Boolean(navCardEl && !navCardEl.hidden);
      const hubActive = hubState.step > 1;
      const focused = paneActive && (navVisible || hubActive);
      doc.body?.classList?.toggle?.('mig-focused', focused);
      if (focusBarEl) focusBarEl.hidden = !focused;
      if (focusCrumbEl) {
        if (navVisible) {
          focusCrumbEl.textContent = "从 Navidrome 移动";
        } else if (hubActive && hubState.selectedSource?.name) {
          focusCrumbEl.textContent = `从 ${hubState.selectedSource.name} 移动`;
        } else {
          focusCrumbEl.textContent = "移至Soulcold";
        }
      }
      onFocusChange(focused);
      return focused;
    }

    function fallbackCopy(text, onDone, onFail) {
      let copied = false;
      let ta = null;
      try {
        if (typeof doc.createElement === 'function' && doc.body?.appendChild && typeof doc.execCommand === 'function') {
          ta = doc.createElement('textarea');
          ta.value = text;
          ta.setAttribute?.('readonly', '');
          if (ta.style) {
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            ta.style.pointerEvents = 'none';
          }
          doc.body.appendChild(ta);
          ta.select?.();
          copied = doc.execCommand('copy') === true;
        }
      } catch (_) {
        copied = false;
      } finally {
        ta?.remove?.();
      }
      if (copied) {
        onDone();
        return;
      }
      if (typeof onFail === 'function') onFail();
      toast("复制失败。手动选择并复制命令。");
    }

    function copyCommandText(text, btn) {
      const setLabel = (label) => {
        if (!btn) return;
        const prev = btn.dataset?.migCopyLabel || btn.textContent || '复制';
        if (btn.dataset) btn.dataset.migCopyLabel = prev;
        btn.textContent = label;
        clearTimeout(btn._migCopyTimer);
        btn._migCopyTimer = setTimeout(() => {
          btn.textContent = prev;
        }, 1600);
      };
      const done = () => setLabel('Copied');
      const fail = () => setLabel("复制失败");
      const nav = root.navigator || (typeof navigator !== 'undefined' ? navigator : null);
      if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
        Promise.resolve(nav.clipboard.writeText(text)).then(done).catch(() => {
          fallbackCopy(text, done, fail);
        });
        return;
      }
      fallbackCopy(text, done, fail);
    }

    function setError(message) {
      if (!errorEl) return;
      if (message) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      } else {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    }

    function setStep(step) {
      state.step = step;
      if (panelInspect) panelInspect.hidden = step !== 1;
      if (panelReview) panelReview.hidden = step !== 2;
      if (panelDone) panelDone.hidden = step !== 3;
      stepPills.forEach((pill, idx) => {
        if (!pill) return;
        const n = idx + 1;
        pill.classList.toggle('is-active', n === step);
        pill.classList.toggle('is-done', n < step);
      });
    }

    function setBusy(busy, message) {
      state.busy = busy;
      if (inspectBtn) inspectBtn.disabled = busy;
      if (runBtn) runBtn.disabled = busy;
      if (reviewKeyRecheckBtn) reviewKeyRecheckBtn.disabled = busy;
      const walReinspectBtn = doc.getElementById('mig-wal-reinspect-btn');
      if (walReinspectBtn) walReinspectBtn.disabled = busy;
      const filesRecheckBtn = doc.getElementById('mig-files-recheck-btn');
      if (filesRecheckBtn) filesRecheckBtn.disabled = busy;
      const filesRemapBtn = doc.getElementById('mig-files-apply-remap-btn');
      if (filesRemapBtn) filesRemapBtn.disabled = busy;
      if (inspectStatus) inspectStatus.textContent = busy && state.step === 1 ? message || '' : '';
      if (runStatus) runStatus.textContent = busy && state.step === 2 ? message || '' : '';
    }

    function collectFields() {
      const keyVal =
        (state.step === 2 && reviewKeyInput && reviewKeyInput.value.trim()) ||
        (passwordKeyInput ? passwordKeyInput.value : '');
      return {
        dbPath: dbPathInput ? dbPathInput.value : '',
        passwordKey: keyVal,
        adminUsername: adminUserInput ? adminUserInput.value : '',
        adminPassword: adminPassInput ? adminPassInput.value : '',
        lastFmApiKey: reviewLfmKeyInput ? reviewLfmKeyInput.value : '',
        lastFmSecret: reviewLfmSecretInput ? reviewLfmSecretInput.value : '',
        pathPrefixFrom: state.pathPrefixFrom,
        pathPrefixTo: state.pathPrefixTo,
        switchToOctoMode: switchModeInput ? !!switchModeInput.checked : true,
      };
    }

    function renderPreview(preview) {
      state.preview = preview;
      const { walWarnings, otherWarnings } = classifyMigrationWarnings(preview.warnings);
      const hasWal = walWarnings.length > 0;
      const walResolved = state.hadWalWarning && !hasWal;
      state.hadWalWarning = hasWal;

      const mfStatus = preview.musicFiles?.status || null;
      const filesJustVerified =
        Boolean(state.lastMusicFilesStatus) &&
        state.lastMusicFilesStatus !== 'verified' &&
        state.lastMusicFilesStatus !== 'not_applicable' &&
        mfStatus === 'verified';
      state.lastMusicFilesStatus = mfStatus;

      if (reviewPathEl) reviewPathEl.textContent = preview.dbPath || '';
      if (reviewBadgesEl) {
        const badges = [
          `<span class="mig-badge ok">navidrome.db 架构 ${esc(preview.schemaVersion)}</span>`,
        ];
        if (preview.customPasswordKeyRequired) {
          badges.push("<span class=\"mig-badge warn\">需要密码密钥</span>");
        } else if (preview.passwordKeyVerified) {
          badges.push("<span class=\"mig-badge ok\">密码已验证</span>");
        }
        if (mfStatus === 'verified') {
          badges.push("<span class=\"mig-badge ok\">找到示例文件</span>");
        } else if (preview.musicFiles?.doNotDeleteSourceWarning) {
          badges.push("<span class=\"mig-badge warn\">音乐文件夹检查</span>");
        }
        if (walResolved) {
          badges.push("<span class=\"mig-badge ok\">已冲洗并准备就绪</span>");
        }
        reviewBadgesEl.innerHTML = badges.join('');
      }
      if (walResolved) {
        toast("Navidrome 暂停并刷新。准备干净导入。", 'ok');
      }
      if (filesJustVerified) {
        toast("音乐文件已到位验证。准备导入。", 'ok');
      }
      if (reviewKpisEl) {
        reviewKpisEl.innerHTML = renderKpiTiles(summarizePreviewKpis(preview));
      }
      if (reviewFilesEl) {
        const filesHtml = renderMusicFilesPreflightMarkup(preview.musicFiles, {
          sourceName: 'Navidrome',
          isServer: true,
          recheckBtnId: 'mig-files-recheck-btn',
          applyRemapBtnId: 'mig-files-apply-remap-btn',
        });
        reviewFilesEl.innerHTML = filesHtml;
        reviewFilesEl.hidden = !filesHtml;
      }

      const needKey = !!preview.customPasswordKeyRequired;
      const needLfm = !!preview.needsLastFmKeys;
      const isCalmOnly = hasWal && !needKey && !needLfm && otherWarnings.length === 0;
      const showWarnBox = needKey || needLfm || hasWal || otherWarnings.length > 0;
      if (reviewWarnBox) {
        reviewWarnBox.hidden = !showWarnBox;
        reviewWarnBox.classList?.toggle?.('is-calm', isCalmOnly);
      }
      const warnIconEl = reviewWarnIcon || reviewWarnBox?.querySelector?.('.mig-warn-head use');
      if (isCalmOnly) {
        if (reviewWarnTitle) reviewWarnTitle.textContent = "Navidrome 仍在运行（可以安全继续）";
        if (warnIconEl) warnIconEl.setAttribute?.('href', '#i-info-fill');
        if (reviewWarnList) {
          reviewWarnList.innerHTML = '';
          reviewWarnList.hidden = true;
        }
      } else {
        if (reviewWarnTitle) reviewWarnTitle.textContent = "导入前建议采取的措施";
        if (warnIconEl) warnIconEl.setAttribute?.('href', '#i-warning');
        if (reviewWarnList) {
          reviewWarnList.innerHTML = otherWarnings.map((w) => `<li>${esc(w)}</li>`).join('');
          reviewWarnList.hidden = otherWarnings.length === 0;
        }
      }
      const reviewWalReinspectBtn = doc.getElementById('mig-wal-reinspect-btn');
      if (reviewWalReinspectBtn) reviewWalReinspectBtn.hidden = !hasWal;
      if (reviewWalHelp) {
        if (hasWal) {
          reviewWalHelp.hidden = false;
          reviewWalHelp.innerHTML = `
 <p class="mig-wal-note">你的实时数据库是安全的。 Soulcold 已经读取了一份私人副本，包括其活动的 <code>-wal</code> 日志，并且从未修改 Navidrome 的文件夹。首先暂停 Navidrome 是可选的，并且仅刷新最后一分钟的播放或星级。如果现在没有人在听，你可以按原样安全导入。</p>
 ${renderPauseServerHelpMarkup('Navidrome', 'navidrome')}`;
        } else {
          reviewWalHelp.hidden = true;
          reviewWalHelp.innerHTML = '';
        }
      }
      if (reviewKeyWrap) {
        reviewKeyWrap.hidden = !needKey;
        if (needKey && reviewKeyInput && passwordKeyInput && !reviewKeyInput.value && passwordKeyInput.value) {
          reviewKeyInput.value = passwordKeyInput.value;
        }
      }
      if (reviewLfmWrap) reviewLfmWrap.hidden = !needLfm;
      renderPasswords(preview.passwordOutcomes);

      const rollback = Array.isArray(preview.rollbackNotes) ? preview.rollbackNotes : [];
      if (rollbackListEl) {
        rollbackListEl.innerHTML = rollback.map((line) => `<li>${esc(line)}</li>`).join('');
      }
    }

    function renderNavDoneCta(switchedToOcto, playerHref) {
      if (!doneCtaRowEl) return;
      doneCtaRowEl.hidden = false;
      if (switchedToOcto) {
        doneCtaRowEl.innerHTML = renderSwitchNextStepHtml(
          'mig-restart-now-btn',
          "<button type=\"button\" class=\"btn btn-ghost btn-sm\" data-open-tab=\"users\">开放用户</button>"
        );
      } else {
        doneCtaRowEl.innerHTML = `<div class="mig-actions-group">
 <a class="btn btn-primary" href="${esc(playerHref || resolvePlayerUrl())}" target="_blank" rel="noopener">打开网络播放器</a>
 <button type="button" class="btn btn-ghost" data-open-tab="users">打开用户</button>
</div>`;
      }
    }

    function renderReport(report) {
      cancelHandoff();
      state.report = report;
      if (doneHeadlineEl) {
        doneHeadlineEl.textContent = report.switchedToOctoMode ? SWITCH_HEADLINE : "迁移完成";
      }
      doneBannerEl?.classList?.toggle?.('is-next', Boolean(report.switchedToOctoMode));
      doneBannerEl?.querySelector?.('.mig-done-medallion use')
        ?.setAttribute?.('href', report.switchedToOctoMode ? '#i-arrows-clockwise' : '#i-check-circle');
      if (doneBadgesEl) {
        const badges = [];
        if (report.preSnapshotTaken) {
          badges.push("<span class=\"mig-badge ok\">已保存安全快照</span>");
        }
        if (report.switchedToOctoMode) {
          badges.push(`<span class="mig-badge is-next">${SWITCH_BADGE}</span>`);
        } else {
          badges.push("<span class=\"mig-badge\">服务器模式不变</span>");
        }
        doneBadgesEl.innerHTML = badges.join('');
      }
      if (doneSummaryEl) {
        if (report.switchedToOctoMode) {
          const importedLine = summarizeImportProgressDetail(report, false);
          const snapLine = report.preSnapshotTaken ? "首先保存了安全快照。" : '';
          doneSummaryEl.textContent = `将 ${importedLine} 导入到 Soulcold.${snapLine} ${switchSummaryTail()}`;
        } else {
          doneSummaryEl.textContent = "你的 Navidrome 账户、星级、播放列表、队列和共享已导入到 Soulcold 中。准备好后，将库后端切换到上面的Soulcold（内置）。";
        }
      }
      renderNavDoneCta(Boolean(report.switchedToOctoMode), resolvePlayerUrl());
      if (doneHandoffEl) {
        doneHandoffEl.hidden = true;
        doneHandoffEl.innerHTML = '';
      }
      if (doneKpisEl) {
        doneKpisEl.innerHTML = renderKpiTiles(summarizeReportKpis(report));
      }

      const notes = [];
      if (Array.isArray(report.usersNeedingPasswordReset) && report.usersNeedingPasswordReset.length > 0) {
        notes.push(
          `Soulcold 还没有密码 ${joinNames(report.usersNeedingPasswordReset)} 会知道，因为他们的 Navidrome 密码无法携带。在切换到 Soulcold 之前，在“用户”页面上为每个用户设置一个。`
        );
      }
      const setHere = (Array.isArray(report.passwordOutcomes) ? report.passwordOutcomes : [])
        .filter((o) => o?.status === 'setHere')
        .map((o) => o.username);
      if (setHere.length > 0) {
        notes.push(`告诉${joinNames(setHere)}你设置的新密码，因为它与他们在Navidrome中使用的密码不同。`);
      }
      if (Array.isArray(report.lastFmUsersToRelink) && report.lastFmUsersToRelink.length > 0) {
        notes.push(
          `Last.fm 链接仅在使用 Last.fm 键 Navidrome 时有效，因此 ${joinNames(report.lastFmUsersToRelink)} 可以在 Last.fm 页面上再次链接。`
        );
      }
      if (Array.isArray(report.smartPlaylistsAsManual) && report.smartPlaylistsAsManual.length > 0) {
        notes.push(
          `这些智能播放列表使用 Soulcold 无法读取的规则，因此它们作为歌曲 Navidrome 的常规播放列表出现：${report.smartPlaylistsAsManual.join(', ')}。`
        );
      }
      if (Array.isArray(report.smartPlaylistsCapped) && report.smartPlaylistsCapped.length > 0) {
        notes.push(`智能播放列表可播放多达 2,000 首歌曲。 ${report.smartPlaylistsCapped.join(' ')}`);
      }
      notes.push(...reportFollowUps(report));
      if (doneNotesBox && doneNotesList) {
        doneNotesBox.hidden = notes.length === 0;
        doneNotesList.innerHTML = notes.map((n) => `<li>${esc(n)}</li>`).join('');
      }
    }

    async function showUnmatched(beside) {
      if (!beside?.parentNode) return;
      cancelSession(activeUnmatched);
      const session = makeCancelableSession();
      activeUnmatched = session;
      try {
        do {
          const res = await api('/api/admin/migration/progress');
          const unmatched = res?.ok ? (await res.json())?.unmatched : null;
          if (session.cancelled) return;
          placeUnmatched(doc, beside, unmatched);
          if (!unmatched?.looking) return;
        } while (await waitForSession(session, scanPollMs));
      } catch (_) {
        toast("无法检查哪些 Navidrome 歌曲不匹配。再次打开“移至 Soulcold”即可查看它们。");
      }
    }

    async function notifyRestartHook(event) {
      if (onRestartAndTrack) {
        try {
          await onRestartAndTrack(event);
        } catch (_) {
        }
        return;
      }
      if (event?.phase === 'active') {
        root.OctoServerMode?.applyStatusMode?.(doc, 'octo');
        root.OctoServerMode?.applyManagePanes?.(doc, 'octo');
      }
    }

    function applyHandoffRender(flow, view, options = {}) {
      const ready = Boolean(options.ready);
      const activeMode = Boolean(options.activeMode);
      const playerHref = options.playerHref || resolvePlayerUrl(options.status);
      const readySummary = options.readySummary || '';
      if (flow === 'universal') {
        hub?.applyHandoffState?.(view, { ready, activeMode, playerHref, readySummary });
        return;
      }
      if (doneHandoffEl) {
        doneHandoffEl.hidden = false;
        doneHandoffEl.innerHTML = renderHandoffMarkup(view);
      }
      if (activeMode && doneBadgesEl && state.report) {
        const badges = [];
        if (state.report.preSnapshotTaken) {
          badges.push("<span class=\"mig-badge ok\">已保存安全快照</span>");
        }
        badges.push("<span class=\"mig-badge ok\">Soulcold模式激活</span>");
        doneBadgesEl.innerHTML = badges.join('');
      }
      if (ready) {
        doneBannerEl?.classList?.remove?.('is-next');
        doneBannerEl?.querySelector?.('.mig-done-medallion use')?.setAttribute?.('href', '#i-check-circle');
        if (doneHeadlineEl) doneHeadlineEl.textContent = "Soulcold 正在直播";
        if (doneSummaryEl && readySummary) doneSummaryEl.textContent = readySummary;
        renderNavDoneCta(false, playerHref);
        showUnmatched(doneNotesBox);
      } else if (doneCtaRowEl) {
        doneCtaRowEl.hidden = true;
      }
    }

    async function startRestartHandoff(flow, handoffOpts = {}) {
      cancelHandoff();
      const session = makeCancelableSession();
      activeHandoff = session;
      const skipRestartPost = Boolean(handoffOpts.skipRestartPost);
      const retryBtnId = flow === 'universal' ? 'umig-handoff-retry-btn' : 'mig-handoff-retry-btn';
      const stages = [
        {
          id: 'restart',
          label: "正在重新启动 Soulcold 服务器",
          detail: skipRestartPost ? "正在检查 Soulcold 是否重新上线..." : "正在发送重启请求...",
          state: 'active',
        },
        { id: 'active', label: "Soulcold 内置服务器处于活动状态", detail: "等待服务器重启...", state: 'pending' },
        { id: 'scan', label: "扫描你的曲库", detail: "Soulcold回来后自动开始", state: 'pending' },
      ];

      applyHandoffRender(flow, {
        phase: 'restarting',
        title: "切换到Soulcold内置服务器",
        badge: "第 1 步（共 3 步）",
        pct: null,
        stages,
      });

      let sawDisconnect = skipRestartPost;
      const startedAt = nowFn();
      const deadline = startedAt + restartTimeoutMs;

      if (!skipRestartPost) {
        try {
          await api('/api/admin/restart', { method: 'POST' });
        } catch (_) {
          sawDisconnect = true;
        }
        if (session.cancelled) return null;

        stages[0].detail = "等待 Soulcold 重新上线（通常需要 5 到 10 秒）...";
        applyHandoffRender(flow, {
          phase: 'restarting',
          title: "切换到Soulcold内置服务器",
          badge: 'Restarting...',
          pct: null,
          stages,
        });
      }

      let initialStatus = null;
      while (!session.cancelled && nowFn() < deadline) {
        const ok = await waitForSession(session, restartPollMs);
        if (!ok || session.cancelled) return null;
        const elapsed = nowFn() - startedAt;
        try {
          const res = await api('/api/admin/status', { cache: 'no-store' });
          if (!res || !res.ok) {
            sawDisconnect = true;
            continue;
          }
          const data = await res.json();
          const runningMode = typeof data?.startupMode === 'string' ? data.startupMode.trim().toLowerCase() : '';
          const isOctoRunning = runningMode === 'octo';
          const returnedAfterDrop = !runningMode && sawDisconnect && elapsed >= restartGraceMs;
          if (isOctoRunning || returnedAfterDrop) {
            initialStatus = data;
            break;
          }
        } catch (_) {
          sawDisconnect = true;
        }
      }

      if (session.cancelled) return null;

      if (!initialStatus) {
        stages[0].state = 'warn';
        stages[0].detail = "Soulcold 60 秒内没有回复。";
        applyHandoffRender(flow, {
          phase: 'timeout',
          title: "仍在等待Soulcold重新启动",
          badge: "超时",
          pct: 0,
          warn: true,
          showRetry: true,
          retryBtnId,
          retryNote: "检查你的容器或服务状态，然后重试检查。",
          stages,
        });
        toast("Soulcold 60 秒内没有回复。", 'error');
        if (activeHandoff === session) activeHandoff = null;
        return null;
      }

      stages[0].state = 'done';
      stages[0].detail = "Soulcold服务器已重新启动";
      stages[1].state = 'active';
      stages[1].detail = "正在将管理 UI 刷新为 Soulcold 模式...";
      applyHandoffRender(flow, {
        phase: 'active',
        title: "激活Soulcold内置服务器",
        badge: "第 2 步（共 3 步）",
        pct: 38,
        stages,
      }, { activeMode: true, status: initialStatus });

      await notifyRestartHook({ phase: 'active', status: initialStatus });
      if (session.cancelled) return null;

      stages[1].state = 'done';
      stages[1].detail = "运行内置 OpenSubsonic 服务器";

      let latestStatus = initialStatus;
      let sawScanning = false;
      let zeroGracePolls = 0;

      while (!session.cancelled) {
        const prog = readScanProgress(latestStatus);
        const playerHref = resolvePlayerUrl(latestStatus);

        if (prog.scanning) {
          sawScanning = true;
          let scanDetail = "正在查找音乐文件...";
          let pct = null;
          let badge = 'Scanning...';
          if (prog.scanTotal !== null && prog.scanTotal > 0) {
            const readCount = prog.scanRead ?? 0;
            const rawPct = Math.round((readCount / prog.scanTotal) * 100);
            pct = Math.max(4, Math.min(99, rawPct));
            badge = `${pct}%`;
            scanDetail = `正在索引 ${fmtNum(prog.scanTotal)} 歌曲的 ${fmtNum(readCount)}...`;
          } else if (prog.scanListed !== null && prog.scanListed > 0) {
            scanDetail = `正在查找音乐文件（已找到${fmtNum(prog.scanListed)}）...`;
          } else if (prog.songs !== null && prog.songs > 0) {
            scanDetail = `扫描库（${fmtNum(prog.songs)} ${prog.songs === 1 ? 'song' : 'songs'} 已索引）...`;
          }
          stages[2].state = 'active';
          stages[2].detail = scanDetail;
          applyHandoffRender(flow, {
            phase: 'scanning',
            title: "扫描你的曲库",
            badge,
            pct,
            earlyPlayerHref: prog.songs && prog.songs > 0 ? playerHref : '',
            earlySongs: prog.songs || 0,
            stages,
          }, { activeMode: true, status: latestStatus, playerHref });
          await notifyRestartHook({ phase: 'scanning', status: latestStatus, progress: prog });
        } else if (!sawScanning && (prog.songs === null || prog.songs === 0) && zeroGracePolls < 1) {
          zeroGracePolls += 1;
          stages[2].state = 'active';
          stages[2].detail = "正在检查初始库扫描...";
          applyHandoffRender(flow, {
            phase: 'scanning',
            title: "检查你的曲库",
            badge: "第 3 步（共 3 步）",
            pct: null,
            stages,
          }, { activeMode: true, status: latestStatus, playerHref });
        } else {
          const songCount = prog.songs ?? 0;
          const readyDetail = songCount > 0
            ? `${fmtNum(songCount)}${songCount === 1 ? 'song' : 'songs'}在Soulcold准备好！`
            : "曲库准备好了。随时在库文件夹页面添加音乐。";
          stages[2].state = 'done';
          stages[2].detail = readyDetail;
          const readySummary = songCount > 0
            ? `${readyDetail} 你迁移的账户、播放列表和收听历史记录已在网络播放器中准备就绪。`
            : "Soulcold内置服务器已上线。将你的库文件夹指向你的音乐，然后在准备好时打开网络播放器。";
          applyHandoffRender(flow, {
            phase: 'ready',
            title: "Soulcold 已上线并准备就绪",
            badge: 'Ready',
            pct: 100,
            complete: true,
            stages,
          }, { ready: true, activeMode: true, status: latestStatus, playerHref, readySummary });
          await notifyRestartHook({ phase: 'ready', status: latestStatus, progress: prog });
          toast("Soulcold 内置服务器已上线并准备就绪。", 'ok');
          if (activeHandoff === session) activeHandoff = null;
          return latestStatus;
        }

        const ok = await waitForSession(session, scanPollMs);
        if (!ok || session.cancelled) return null;
        try {
          const res = await api('/api/admin/status', { cache: 'no-store' });
          if (res?.ok) {
            latestStatus = await res.json();
          }
        } catch (_) {
        }
      }
      return null;
    }

    async function runInspect() {
      const nextDbPath = String(dbPathInput ? dbPathInput.value : '').trim();
      if (state.lastDbPath && nextDbPath && nextDbPath !== state.lastDbPath) {
        state.pathPrefixFrom = '';
        state.pathPrefixTo = '';
        state.lastMusicFilesStatus = null;
      }
      const payload = buildPayload(collectFields());
      if (!payload.dbPath) {
        setError("首先输入 navidrome.db 文件的路径。");
        dbPathInput?.focus();
        return null;
      }
      state.lastDbPath = payload.dbPath;
      setError('');
      setBusy(true, "正在检查 navidrome.db 只读...");
      try {
        const res = await api('/api/admin/migration/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const msg = await readErrorMessage(res, `检查失败（${res.status}）。`);
          setError(msg);
          return null;
        }
        const preview = await res.json();
        renderPreview(preview);
        setStep(2);
        return preview;
      } catch (err) {
        setError(err?.message || "无法到达 Soulcold 来检查数据库。");
        return null;
      } finally {
        setBusy(false, '');
      }
    }

    async function runImport() {
      const payload = buildPayload(collectFields());
      if (!payload.dbPath) {
        setError("数据库路径丢失。");
        return null;
      }
      const unusable = Array.isArray(state.preview?.unusableUsernames) ? state.preview.unusableUsernames : [];
      if (unusable.length) {
        setError(
          `Soulcold 无法为 ${joinNames(unusable.map((u) => `"${u.username}"`))} 创建账户。在 Navidrome 的用户页面上重命名它们，然后再次检查。原因已在上面列出。`
        );
        return null;
      }
      const choices = collectPasswordChoices();
      const gaps = findPasswordGaps(state.preview?.passwordOutcomes, choices.passwords, payload.switchToOctoMode);
      if (gaps.tooShort.length) {
        setError(`新密码至少需要 ${MIN_NEW_PASSWORD} 个字符。检查${joinNames(gaps.tooShort)}。`);
        return null;
      }
      if (gaps.missing.length) {
        setError(
          `切换前为${joinNames(gaps.missing)}设置密码。 Soulcold 无法携带他们的 Navidrome 密码，如果没有密码进行切换会将他们锁定。要立即导入并稍后设置密码，请关闭下面的开关。`
        );
        return null;
      }
      if (Object.keys(choices.passwords).length) payload.passwords = choices.passwords;
      if (choices.keepOctoPasswords.length) payload.keepOctoPasswords = choices.keepOctoPasswords;
      cancelHandoff();
      setError('');
      setBusy(true, "拍摄安全快照并导入...");
      const progress = beginLiveMigrationProgress(runProgressEl, Boolean(payload.switchToOctoMode));
      try {
        const res = await api('/api/admin/migration/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          progress.hide();
          const msg = await readErrorMessage(res, `迁移失败 (${res.status})。`);
          setError(msg);
          return null;
        }
        const report = await res.json();
        await progress.finish(report, false);
        progress.hide();
        renderReport(report);
        setStep(3);
        if (report.switchedToOctoMode) {
          onModeSwitched('Octo');
        }
        toast("Navidrome 数据导入到 Soulcold。", { source: 'navidrome', iconSymbol: 'b-navidrome' });
        return report;
      } catch (err) {
        progress.hide();
        setError(err?.message || "无法到达 Soulcold 来运行迁移。");
        return null;
      } finally {
        setBusy(false, '');
      }
    }

    function wireSecretToggles() {
      rootEl.querySelectorAll('.mig-secret-toggle[data-target]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = doc.getElementById(btn.getAttribute('data-target'));
          if (!target) return;
          const showing = target.type === 'text';
          target.type = showing ? 'password' : 'text';
          btn.textContent = showing ? '显示' : '隐藏';
          btn.setAttribute('aria-pressed', String(!showing));
        });
      });
    }

    wireSecretToggles();

    inspectForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      runInspect();
    });

    reviewKeyRecheckBtn?.addEventListener('click', () => {
      if (passwordKeyInput && reviewKeyInput) {
        passwordKeyInput.value = reviewKeyInput.value;
      }
      runInspect();
    });

    function resetNavPreflightState() {
      state.hadWalWarning = false;
      state.lastMusicFilesStatus = null;
      state.lastDbPath = '';
      state.pathPrefixFrom = '';
      state.pathPrefixTo = '';
    }

    dbPathInput?.addEventListener('input', () => {
      const nextDbPath = String(dbPathInput.value || '').trim();
      if (nextDbPath !== state.lastDbPath) {
        state.pathPrefixFrom = '';
        state.pathPrefixTo = '';
        state.lastMusicFilesStatus = null;
      }
    });

    changeFileBtn?.addEventListener('click', () => {
      cancelHandoff();
      cancelProgress();
      setError('');
      resetNavPreflightState();
      setStep(1);
    });

    backBtn?.addEventListener('click', () => {
      cancelHandoff();
      cancelProgress();
      setError('');
      resetNavPreflightState();
      setStep(1);
    });

    runBtn?.addEventListener('click', () => {
      runImport();
    });

    doneResetBtn?.addEventListener('click', () => {
      cancelHandoff();
      cancelProgress();
      setError('');
      state.preview = null;
      state.report = null;
      resetNavPreflightState();
      setStep(1);
    });

    doc.getElementById('mig-back-to-hub-btn')?.addEventListener('click', () => {
      resetNavPreflightState();
    });

    rootEl.addEventListener('click', (ev) => {
      const pwToggle = ev.target?.closest?.('.mig-pw-list .mig-secret-toggle[data-target]');
      if (pwToggle) {
        const target = doc.getElementById(pwToggle.getAttribute('data-target'));
        if (!target) return;
        const showing = target.type === 'text';
        target.type = showing ? 'password' : 'text';
        pwToggle.textContent = showing ? '显示' : '隐藏';
        pwToggle.setAttribute('aria-pressed', String(!showing));
        return;
      }
      const copyBtn = ev.target?.closest?.('[data-mig-copy]');
      if (copyBtn) {
        const cmd = copyBtn.getAttribute('data-mig-copy');
        if (cmd) copyCommandText(cmd, copyBtn);
        return;
      }
      if (ev.target?.closest?.('#mig-wal-reinspect-btn')) {
        runInspect();
        return;
      }
      if (ev.target?.closest?.('#mig-files-recheck-btn')) {
        runInspect();
        return;
      }
      const applyRemapBtn = ev.target?.closest?.('#mig-files-apply-remap-btn');
      if (applyRemapBtn) {
        if (state.busy) return;
        state.pathPrefixFrom = applyRemapBtn.getAttribute?.('data-prefix-from') ?? applyRemapBtn.dataset?.prefixFrom ?? '';
        state.pathPrefixTo = applyRemapBtn.getAttribute?.('data-prefix-to') ?? applyRemapBtn.dataset?.prefixTo ?? '';
        applyRemapBtn.disabled = true;
        runInspect().finally(() => {
          applyRemapBtn.disabled = false;
        });
        return;
      }
      if (ev.target?.closest?.('#mig-restart-now-btn')) {
        if (onSwitchRequested) onSwitchRequested({ flow: 'navidrome' });
        else startRestartHandoff('navidrome');
        return;
      }
      if (ev.target?.closest?.('#mig-handoff-retry-btn')) {
        startRestartHandoff('navidrome', { skipRestartPost: true });
      }
    });

    function returnToAllSources() {
      cancelHandoff();
      cancelProgress();
      setError('');
      resetNavPreflightState();
      if (navCardEl) navCardEl.hidden = true;
      if (hub) {
        hub.returnToSourcePicker();
      } else {
        syncFocusMode();
      }
    }

    focusAllSourcesBtn?.addEventListener('click', () => {
      returnToAllSources();
    });

    exitFocusBtn?.addEventListener('click', () => {
      cancelHandoff();
      cancelProgress();
      doc.body?.classList?.remove?.('mig-focused');
      if (focusBarEl) focusBarEl.hidden = true;
      onFocusChange(false);
      onExitFocus();
    });

    setStep(1);

    hub = mountUniversalHub({
      doc,
      api,
      toast,
      onModeSwitched,
      onStateChange: syncFocusMode,
      navCardEl,
      dbPathInput,
      beginLiveMigrationProgress,
      startRestartHandoff,
      onSwitchRequested,
      cancelHandoff,
      cancelProgress,
      resolvePlayerUrl,
    });

    syncFocusMode();

    function markSwitched() {
      cancelHandoff();
      const liveSummary = "Soulcold 现在为你的曲库本身提供服务。你的账户、播放列表和收听历史记录都在网络播放器中。";
      if (state.report?.switchedToOctoMode) {
        applyHandoffRender('navidrome', { phase: 'ready', title: '', stages: [] }, { ready: true, activeMode: true, readySummary: liveSummary });
        if (doneHandoffEl) {
          doneHandoffEl.hidden = true;
          doneHandoffEl.innerHTML = '';
        }
      }
      hub?.markSwitched?.(liveSummary);
    }

    return {
      getState: () => ({ ...state }),
      runInspect,
      runImport,
      renderPreview,
      renderReport,
      setStep,
      syncFocusMode,
      startRestartHandoff,
      cancelHandoff,
      markSwitched,
      hub,
    };
  }

  // ── Universal "Move to Octo" 13-Source Migration Hub ───────────────────────

  const DEFAULT_SOURCES = [
    { kind: 'navidrome', id: 'navidrome', name: 'Navidrome', group: 'servers', iconId: 'b-navidrome', brandAccent: '#3B9EFF', pills: ['Users', 'Playlists', "评分和播放量"], inputModes: ['db'], isServer: true, supportsHybridStreaming: false },
    { kind: 'plex', id: 'plex', name: "Plex", group: 'servers', iconId: 'b-mig-plex', brandAccent: '#F5B72F', pills: ["每个人", 'Playlists', "评分和播放量"], inputModes: ['api', 'db'], isServer: true, supportsHybridStreaming: false },
    { kind: 'jellyfin', id: 'jellyfin', name: 'Jellyfin', group: 'servers', iconId: 'b-mig-jellyfin', brandAccent: '#38BDF8', pills: ["每个人", 'Playlists', "喜欢和剧目"], inputModes: ['api', 'db'], isServer: true, supportsHybridStreaming: false },
    { kind: 'emby', id: 'emby', name: 'Emby', group: 'servers', iconId: 'b-mig-emby', brandAccent: '#6AD063', pills: ["每个人", 'Playlists', "喜欢和剧目"], inputModes: ['api', 'db'], isServer: true, supportsHybridStreaming: false },
    { kind: 'open-subsonic', id: 'open-subsonic', name: 'OpenSubsonic', group: 'servers', iconId: 'b-mig-opensubsonic', brandAccent: '#FFD147', pills: ['Playlists', 'Favorites', 'Radios'], inputModes: ['api'], isServer: true, supportsHybridStreaming: false },
    { kind: 'youtube-music', id: 'youtube-music', name: "YouTube Music", group: 'streaming', iconId: 'b-svc-youtube-music', brandAccent: '#FF4444', pills: ["播放列表 URL", 'Takeout', "零等待流"], inputModes: ['url', 'file'], isServer: false, supportsHybridStreaming: true },
    { kind: 'apple-music', id: 'apple-music', name: "Apple Music / iTunes", group: 'streaming', iconId: 'b-svc-apple-music', brandAccent: '#FF4D63', pills: ['Library.xml', "评分和播放量", 'TuneMyMusic'], inputModes: ['file'], isServer: false, supportsHybridStreaming: true },
    { kind: 'spotify', id: 'spotify', name: 'Spotify', group: 'streaming', iconId: 'b-svc-spotify', brandAccent: '#2EE66E', pills: ["隐私邮编", "CSV / URL", "零等待流"], inputModes: ['url', 'file'], isServer: false, supportsHybridStreaming: true },
    { kind: 'tidal', id: 'tidal', name: 'TIDAL', group: 'streaming', iconId: 'b-svc-tidal', brandAccent: '#E2E8F0', pills: ["TuneMyMusic CSV", "ISRC 匹配", "零等待流"], inputModes: ['file'], isServer: false, supportsHybridStreaming: true },
    { kind: 'qobuz', id: 'qobuz', name: 'Qobuz', group: 'streaming', iconId: 'b-svc-qobuz', brandAccent: '#E2E8F0', pills: ["TuneMyMusic CSV", "ISRC 匹配", "零等待流"], inputModes: ['file'], isServer: false, supportsHybridStreaming: true },
    { kind: 'last-fm', id: 'last-fm', name: 'Last.fm', group: 'history', iconId: 'b-lastfm', brandAccent: '#F03A31', pills: ["播放历史", "喜欢的曲目", "离线 CSV / JSON"], inputModes: ['file'], isServer: false, supportsHybridStreaming: false },
    { kind: 'listen-brainz', id: 'listen-brainz', name: 'ListenBrainz', group: 'history', iconId: 'b-listenbrainz', brandAccent: '#F58F5B', pills: ["播放历史", "喜欢的曲目", "无需密钥的 API"], inputModes: ['api', 'file'], isServer: false, supportsHybridStreaming: false },
    { kind: 'playlist-files', id: 'playlist-files', name: "播放列表文件", group: 'history', iconId: 'b-mig-playlist-files', brandAccent: '#5DE4DB', pills: ['M3U / M3U8', "PLS/XSPF", "CSV / TXT"], inputModes: ['file'], isServer: false, supportsHybridStreaming: true },
  ];

  const SOURCE_GUIDES = {
    plex: [
      "API 模式：输入你的 Plex URL（例如端口 32400 上的 LAN IP）和 X-Plex-Token。",
      "Plex 仅告诉地址和令牌属于该账户的内容。对于 Plex Home 中的每个人，切换到读取数据库文件并指向 com.plexapp.plugins.library.db（只读）。",
      "与常规播放列表一样，智能播放列表仅通过地址进行传送。",
      "10 点 Plex 评级自动转换为 Soulcold 1-5 星。",
    ],
    jellyfin: [
      "在 Jellyfin Dashboard > API 密钥中，为 Soulcold 创建密钥并粘贴你的服务器 URL + 密钥。",
      "Soulcold 读取每个人的播放列表、收藏、评分和播放，并且不会改变 Jellyfin 中的任何内容。",
      "已经关闭 Jellyfin 了吗？切换到读取数据库文件并指向 jellyfin.db（10.11 或更高版本）或library.db（早期版本，旁边有 jellyfin.db）。",
    ],
    emby: [
      "在 Emby 设置 > API 密钥中，创建一个读取密钥并在左侧输入你的服务器 URL。",
      "Soulcold 清晰地导入所有用户的播放列表、收藏和播放计数。",
      "已经关闭 Emby 了吗？切换到“读取数据库文件”并指向“library.db”，其旁边是“users.db”。",
    ],
    'open-subsonic': [
      "适用于 Subsonic、Airsonic-Advanced、Gonic、Ampache 和 LMS。",
      "输入你的服务器 URL、用户名和密码以提取播放列表、加星标的音乐和电台。",
      "Soulcold 使用标准加盐 Subsonic 令牌身份验证，并且不会更改远程服务器上的任何内容。",
    ],
    'youtube-music': [
      "最快：将任何公开或未列出的 YouTube 或 YouTube Music 播放列表 URL 粘贴到左侧。",
      "私人播放列表或喜欢：使用下面的 TuneMyMusic 导出或拖放 Google Takeout ZIP / music-library-songs.csv。",
      "丢失的曲目立即通过 YouTube 进行流式传输，并且可以选择在后台升级到拥有的 FLAC。",
    ],
    'apple-music': [
      "在 Apple Music 或 iTunes 桌面中，选择“文件”>“资源库”>“导出资源库...”以保存 Library.xml。",
      "将 Library.xml 放在左侧以保留播放列表、5 星级评分、喜欢的曲目和播放次数。",
      "仅通过电话？单击下面的“通过 TuneMyMusic 导出”或拖放你的 Apple 数据和隐私 ZIP。",
    ],
    spotify: [
      "一个公共播放列表：粘贴其 Spotify 链接。 Soulcold 无需登录即可读取其中的每首歌曲。",
      "私人播放列表和喜欢的歌曲：单击下面的“通过 TuneMyMusic 导出”，然后将下载的 CSV 拖放到此处。",
      "完整账户存档：删除你的 Spotify 隐私导出 ZIP（YourLibrary.json、Playlist1.json、StreamingHistory）。",
    ],
    tidal: [
      "单击下面的“通过 TuneMyMusic 导出”（或从 Soundiiz 导出），将你的播放列表和收藏保存为 CSV。",
      "拖放左侧的CSV或JSON文件； ISRC 标签立即匹配你本地的 FLAC。",
      "不在磁盘上的曲目仍可通过 YouTube 播放，并且可以一键排队进行无损采集。",
    ],
    qobuz: [
      "单击下面的“通过 TuneMyMusic 导出”（或从 Soundiiz 导出），将你的 Qobuz 播放列表保存为 CSV。",
      "拖放左侧的CSV或JSON文件； ISRC 标签与你的本地 FLAC 匹配，精度接近 100%。",
      "丢失的歌曲可立即保持流式传输，播放列表空洞为零。",
    ],
    'last-fm': [
      "删除离线 Last.fm CSV 或 JSON 导出（例如来自 lastfmstats 或 scrobble-export）。",
      "Soulcold 自动删除重复的时间戳，因此重新运行导入不会重复计数。",
      "匹配的收听会干净地更新你的 Soulcold 播放历史记录和喜欢的曲目。",
    ],
    'listen-brainz': [
      "在左侧输入你的 ListenBrainz 用户名即可提取你最近收听的歌曲和喜欢的曲目，无需 API 密钥。",
      "拥有超过 100,000 次历史收听次数？删除你的 ListenBrainz 导出 ZIP/JSONL 以进行即时离线导入。",
      "MusicBrainz 录制 ID 直接与你的本地 Soulcold 库匹配。",
    ],
    'playlist-files': [
      "一次删除一个或多个 M3U、M3U8、PLS、XSPF、CSV 或 TXT 播放列表文件。",
      "Soulcold 首先匹配文件路径（甚至跨 Windows/Linux 文件夹），然后回退到标题和艺人。",
      "不匹配的条目可以立即流式传输或排队等待后台下载。",
    ],
  };

  function fmtBytes(n) {
    const b = Number(n || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} 知识库`;
    return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function summarizeUniversalPreviewKpis(preview, opts) {
    const ms = preview?.matchSummary || {};
    const plCount = (preview?.playlists || []).length;
    const preScanVerified = Boolean(opts?.preScanVerified);
    return [
      preScanVerified
        ? { label: "准备绑定", value: fmtNum(ms.total), sub: "在磁盘上验证，首次扫描后绑定" }
        : { label: "库中匹配", value: fmtNum(ms.matchedTotal), sub: `${Number(ms.matchPct || 0).toFixed(1)}%（共 ${fmtNum(ms.total)} 首曲目）` },
      preScanVerified
        ? { label: "尚未存入磁盘", value: '0', sub: "在 Soulcold 音乐文件夹中验证" }
        : { label: "尚未存入磁盘", value: fmtNum(ms.unmatched), sub: ms.unmatched > 0 ? "可通过 YouTube 立即播放" : "每条已拥有的曲目" },
      { label: "近似匹配", value: fmtNum(ms.ambiguous), sub: ms.ambiguous > 0 ? "标记为快速审查" : "零歧义曲目" },
      { label: 'Playlists', value: fmtNum(plCount), sub: plCount === 1 ? "1 个播放列表已准备就绪" : `${fmtNum(plCount)} 播放列表已准备好` },
      { label: "收藏和评分", value: fmtNum(preview?.annotationsCount), sub: "喜欢、星级和播放都很重要" },
      { label: "播放历史", value: fmtNum(preview?.playEventsCount), sub: `${fmtNum(preview?.radiosCount)} 电台` },
    ];
  }

  function summarizeUniversalReportKpis(report) {
    const r = report || {};
    const totalPl = Number(r.playlistsImported || 0) + Number(r.playlistsMerged || 0) + Number(r.smartPlaylistsImported || 0);
    return [
      { label: "拥有匹配的", value: fmtNum(r.ownedMatched), sub: "直接绑定到本地文件" },
      { label: "正在播放", value: fmtNum(r.streamingHybridTracks), sub: "今天即可播放，没有空缺" },
      { label: "排队等待获取", value: fmtNum(r.queuedToAcquire), sub: "就地升级到本地 FLAC" },
      { label: 'Playlists', value: fmtNum(totalPl), sub: `${fmtNum(r.playlistsImported)} 已创建 · ${fmtNum(r.playlistsMerged)} 已合并` },
      { label: "收藏和评分", value: fmtNum(Number(r.annotationsImported || 0) + Number(r.pendingFavoritesSaved || 0)), sub: `${fmtNum(r.pendingFavoritesSaved)} 持久待处理的心` },
      { label: "历史与电台", value: fmtNum(Number(r.playEventsImported || 0) + Number(r.radiosImported || 0)), sub: `${fmtNum(r.playEventsImported)} 收听 · ${fmtNum(r.radiosImported)} 电台` },
    ];
  }

  function alsoCameAcross(report) {
    const parts = [
      [report?.bookmarksImported, 'bookmark', 'bookmarks'],
      [report?.playQueuesImported, "播放队列", "播放队列"],
    ]
      .filter(([count]) => Number(count || 0) > 0)
      .map(([count, one, many]) => countOf(count, one, many));
    const dated = [
      [report?.songsDated, 'song', 'songs'],
      [report?.albumsDated, 'album', 'albums'],
    ]
      .filter(([count]) => Number(count || 0) > 0)
      .map(([count, one, many]) => countOf(count, one, many));
    if (dated.length) parts.push(`你添加的日期 ${joinNames(dated)}`);
    return parts.length ? `还遇到了：${joinNames(parts)}。` : '';
  }

  function mountUniversalHub({
    doc,
    api,
    toast,
    onModeSwitched,
    onStateChange,
    navCardEl,
    dbPathInput,
    beginLiveMigrationProgress,
    startRestartHandoff,
    onSwitchRequested,
    cancelHandoff,
    cancelProgress,
    resolvePlayerUrl,
  }) {
    const hubEl = doc.getElementById('move-to-octo-hub');
    if (!hubEl) return null;

    const pills = [
      doc.getElementById('umig-pill-1'),
      doc.getElementById('umig-pill-2'),
      doc.getElementById('umig-pill-3'),
      doc.getElementById('umig-pill-4'),
    ];
    const step1El = doc.getElementById('umig-step-1');
    const step2El = doc.getElementById('umig-step-2');
    const step3El = doc.getElementById('umig-step-3');
    const step4El = doc.getElementById('umig-step-4');
    const groupsEl = doc.getElementById('umig-source-groups');
    const errorEl = doc.getElementById('umig-error');
    const hybridStripEl = doc.getElementById('umig-hybrid-strip');
    const hybridMetaEl = doc.getElementById('umig-hybrid-meta');
    const hybridOwnedBar = doc.getElementById('umig-hybrid-owned-bar');
    const hybridStreamBar = doc.getElementById('umig-hybrid-stream-bar');
    const reconcileBtn = doc.getElementById('umig-reconcile-btn');
    const backToHubBtn = doc.getElementById('mig-back-to-hub-btn');

    const hState = {
      step: 1,
      sources: DEFAULT_SOURCES.slice(),
      detectedPaths: [],
      users: [],
      targetUser: '',
      ownServerMode: true,
      librarySongCount: 0,
      tricklePerHour: 12,
      selectedSource: null,
      inputMode: 'api',
      uploadedFiles: [], // [{ name, size, contentBase64 }]
      preview: null,
      report: null,
      hybridData: null,
      acquireMissing: false,
      hybridStream: true,
      hadWalWarning: false,
      pathPrefixFrom: '',
      pathPrefixTo: '',
      lastMusicFilesStatus: null,
      handoffView: null,
      handoffActiveMode: false,
      handoffReady: false,
      handoffPlayerHref: '/player/',
      handoffReadySummary: '',
    };

    function setHubError(msg) {
      if (!errorEl) return;
      errorEl.textContent = msg || '';
      errorEl.hidden = !msg;
    }

    function syncHybridStripVisibility() {
      if (!hybridStripEl) return;
      const owned = Number(hState.hybridData?.ownedCount || 0);
      const streaming = Number(hState.hybridData?.streamingCount || 0);
      const total = owned + streaming;
      // Hide the upgrade progress strip while Step 4 celebration is shown so the hero + Open Web Player CTA stay above the fold.
      hybridStripEl.hidden = total <= 0 || hState.step === 4;
    }

    function setHubStep(n) {
      hState.step = n;
      if (n === 1 && navCardEl) navCardEl.hidden = true;
      if (step1El) step1El.hidden = n !== 1;
      if (step2El) step2El.hidden = n !== 2;
      if (step3El) step3El.hidden = n !== 3;
      if (step4El) step4El.hidden = n !== 4;
      pills.forEach((p, idx) => {
        if (!p) return;
        const stepNum = idx + 1;
        p.classList.toggle('is-active', stepNum === n);
        p.classList.toggle('is-done', stepNum < n);
      });
      syncHybridStripVisibility();
      onStateChange?.();
      const isNarrow = typeof root.innerWidth === 'number' && root.innerWidth <= 760;
      if (n === 3 && isNarrow && step3El && typeof step3El.scrollIntoView === 'function') {
        step3El.scrollIntoView({ block: 'start', behavior: 'auto' });
      } else if (n > 1 && typeof hubEl.getBoundingClientRect === 'function' && typeof hubEl.scrollIntoView === 'function') {
        const rect = hubEl.getBoundingClientRect();
        if (rect && rect.top < 120) {
          hubEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
      }
    }

    function renderHybridStrip(hybrid) {
      hState.hybridData = hybrid || null;
      if (!hybridStripEl) return;
      const owned = Number(hybrid?.ownedCount || 0);
      const streaming = Number(hybrid?.streamingCount || 0);
      const total = owned + streaming;
      if (total <= 0) {
        hybridStripEl.hidden = true;
        return;
      }
      syncHybridStripVisibility();
      const ownedPct = Math.round((owned / total) * 100);
      if (hybridMetaEl) {
        hybridMetaEl.textContent = `${fmtNum(total)} 串流的 ${fmtNum(owned)} 已升级为本地文件 · ${fmtNum(streaming)} 仍在串流`;
      }
      if (hybridOwnedBar) hybridOwnedBar.style.width = `${ownedPct}%`;
      if (hybridStreamBar) hybridStreamBar.style.width = `${100 - ownedPct}%`;
    }

    function renderSourcePicker() {
      if (!groupsEl) return;
      const groups = [
        { key: 'servers', title: "自托管音乐服务器" },
        { key: 'streaming', title: "流媒体平台" },
        { key: 'history', title: "收听历史记录和播放列表文件" },
      ];
      groupsEl.innerHTML = groups.map((g) => {
        const groupSources = hState.sources.filter((s) => s.group === g.key);
        const cards = groupSources
          .map((s) => `
            <button type="button" class="mig-source-card" data-pick-source="${esc(s.kind)}" style="--brand-accent:${esc(s.brandAccent || 'var(--accent)')}">
              <div class="mig-source-top">
                <span class="mig-source-logo"><svg aria-hidden="true"><use href="#${esc(s.iconId)}"/></svg></span>
                <span class="mig-source-name">${esc(s.name)}</span>
              </div>
              <div class="mig-source-pills">
                ${(s.pills || []).map((pill) => `<span class="mig-source-pill">${esc(pill)}</span>`).join('')}
              </div>
            </button>`)
          .join('');
        return `<div class="mig-group"><h4 class="mig-group-title">${esc(g.title)}</h4><div class="mig-source-grid" data-count="${groupSources.length}">${cards}</div></div>`;
      }).join('');
    }

    function openSourceStep2(source) {
      hState.selectedSource = source;
      hState.peopleChoices = null;
      hState.uploadedFiles = [];
      hState.hadWalWarning = false;
      hState.pathPrefixFrom = '';
      hState.pathPrefixTo = '';
      hState.lastMusicFilesStatus = null;
      setHubError('');

      if (source.kind === 'navidrome') {
        hubEl.hidden = true;
        if (navCardEl) navCardEl.hidden = false;
        const detected = hState.detectedPaths.find((d) => d.kind === 'navidrome');
        if (detected && dbPathInput && !dbPathInput.value.trim()) {
          dbPathInput.value = detected.path;
        }
        onStateChange?.();
        return;
      }

      if (navCardEl) navCardEl.hidden = true;
      hubEl.hidden = false;
      hState.inputMode = (source.inputModes || ['file'])[0];
      renderStep2();
      setHubStep(2);
    }

    function renderStep2() {
      const s = hState.selectedSource;
      if (!s || !step2El) return;
      const detected = hState.detectedPaths.filter((d) => d.kind === s.kind);
      const hasDual = s.inputModes.includes('api') && s.inputModes.includes('db');
      const showApi = s.inputModes.includes('api') && (!hasDual || hState.inputMode === 'api');
      const showDb = s.inputModes.includes('db') && (!hasDual || hState.inputMode === 'db');
      const showUrl = s.inputModes.includes('url');
      const showFile = s.inputModes.includes('file');
      const guideSteps = SOURCE_GUIDES[s.kind] || [];

      step2El.innerHTML = `
<div class="mig-review-head">
<div style="display:flex;align-items:center;gap:12px">
 <span class="mig-source-logo"><svg aria-hidden="true"><use href="#${esc(s.iconId)}"/></svg></span>
<div>
<div style="font-size:15px;font-weight:650;color:var(--ink)">移自${esc(s.name)}</div>
 <div style="font-size:12px;color:var(--ink-2)">${esc(s.name)}只读 · 保存前自动安全快照</div>
 </div>
 </div>
<button type="button" class="btn btn-ghost btn-sm" id="umig-back-1">所有来源</button>
</div>

 <div class="mig-connect-grid">
<div class="mig-connect-main">
${hasDual ? `
 <div class="mig-mode-seg" role="tablist">
 <button type="button" class="mig-mode-btn${hState.inputMode === 'api' ? ' is-active' : ''}" data-umig-mode="api">连接服务器</button>
 <button type="button" class="mig-mode-btn${hState.inputMode === 'db' ? ' is-active' : ''}" data-umig-mode="db">读取数据库文件</button>
</div>` : ''}

 ${showDb ? `
 ${detected.length ? `
                <div class="mig-detected-chips">
                  ${detected.map((d) => `<button type="button" class="mig-detected-chip" data-fill-db="${esc(d.path)}">检测到：${esc(d.label)}（使用）</button>`).join('')}
                </div>` : ''}
 <div class="mig-field">
 <label class="mig-label" for="umig-db-path">${esc(s.name)}数据库路径</label>
 <input class="set-input" id="umig-db-path" type="text" autocomplete="off" spellcheck="false" placeholder="${s.kind === 'plex' ? "/plex/插件支持/Databases/com.plexapp.plugins.library.db" : '/jellyfin/data/jellyfin.db'}" />
</div>` : ''}

${showApi ? `
 ${s.kind !== 'listen-brainz' ? `
 <div class="mig-field">
 <label class="mig-label" for="umig-server-url">服务器 URL</label>
 <input class="set-input" id="umig-server-url" type="text" autocomplete="off" placeholder="${s.kind === 'plex' ? 'http://192.168.1.10:32400' : 'http://192.168.1.10:8096'}" />
</div>` : ''}
 ${s.kind === 'plex' || s.kind === 'jellyfin' || s.kind === 'emby' ? `
<div class="mig-field">
<label class="mig-label" for="umig-api-token">${s.kind === 'plex' ? 'X-Plex-Token' : "API密钥"}</label>
<div class="mig-secret-wrap">
 <input class="set-input" id="umig-api-token" type="password" autocomplete="off" placeholder="粘贴令牌或 API 密钥" />
 <button type="button" class="mig-secret-toggle" data-target="umig-api-token" aria-pressed="false">演出</button>
</div>
</div>` : ''}
 ${s.kind === 'open-subsonic' || s.kind === 'listen-brainz' ? `
 <div class="mig-field-grid">
 <div class="mig-field">
 <label class="mig-label" for="umig-username">用户名</label>
 <input class="set-input" id="umig-username" type="text" autocomplete="off" placeholder="你的 ${esc(s.name)} 用户名" />
</div>
${s.kind === 'open-subsonic' ? `
 <div class="mig-field">
 <label class="mig-label" for="umig-password">密码</label>
 <div class="mig-secret-wrap">
<input class="set-input" id="umig-password" type="password" autocomplete="off" placeholder="密码" />
 <button type="button" class="mig-secret-toggle" data-target="umig-password" aria-pressed="false">演出</button>
</div>
</div>` : ''}
</div>` : ''}
 <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
<button type="button" class="btn btn-ghost btn-sm" id="umig-test-conn">测试连接</button>
<div id="umig-probe-result" hidden></div>
</div>` : ''}

 ${showUrl ? `
 <div class="mig-field">
 <label class="mig-label" for="umig-playlist-url">粘贴公开或不公开的播放列表链接</label>
 <input class="set-input" id="umig-playlist-url" type="text" autocomplete="off" placeholder="${s.kind === 'youtube-music' ? 'Paste YouTube or YouTube Music playlist URL (?list=...)' : "粘贴公开 Spotify 播放列表链接"}" />
 </div>` : ''}

${showFile ? `
 <label class="mig-dropzone" id="umig-dropzone">
 <input type="file" id="umig-file-input" multiple hidden accept=".zip,.xml,.plist,.json,.jsonl,.csv,.m3u,.m3u8,.pls,.xspf,.txt" />
 <span class="mig-dropzone-icon" aria-hidden="true">
 <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
</span>
<div class="mig-dropzone-title">将导出的文件拖放到此处或单击浏览</div>
<div class="mig-dropzone-sub">支持ZIP、Library.xml、TuneMyMusic/SoundiizCSV、JSON、M3U8、PLS、XSPF和TXT（最多64个） MB)</div>
</label>
<div class="mig-file-chips" id="umig-file-chips"></div>` : ''}

 ${s.kind === 'plex' ? `
 <div class="mig-switch-row">
 <div class="mig-switch-text">
 <div class="mig-switch-title">将 4.5-5 星 Plex 评分视为喜欢</div>
 <div class="mig-switch-desc">将 Plexamp 最高评级直接映射到 Soulcold 心以及 5 星级评级。</div>
 </div>
 <label class="switch"><input type="checkbox" id="umig-plex-love" checked /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>` : ''}

${hState.users.length > 1 ? `
 <div class="mig-field">
 <label class="mig-label" for="umig-step2-target-user">导入Soulcold账户</label>
<select class="set-input" id="umig-step2-target-user">
 ${hState.users.map((u) => `<option value="${esc(u)}"${u === hState.targetUser ? ' selected' : ''}>${esc(u)}</option>`).join('')}
</select>
</div>` : ''}
</div>

 <aside class="mig-guide-card">
<h4>哪里可以买到？</h4>
<ol class="mig-guide-list">
${guideSteps.map((line) => `<li>${esc(line)}</li>`).join('')}
 </ol>
${s.tunemymusicUrl ? `
 <div style="padding-top:6px;border-top:1px solid var(--hairline)">
 <a class="btn btn-ghost btn-sm" href="${esc(s.tunemymusicUrl)}" target="_blank" rel="noopener">通过TuneMyMusic</a>
 </div>导出${esc(s.name)}` : ''}
</aside>
 </div>

<div class="mig-actions">
<span class="mig-status-note" id="umig-step2-status" aria-live="polite"></span>
 <div class="mig-actions-group">
<button type="button" class="btn btn-ghost" id="umig-cancel-2">返回</button>
<button type="button" class="btn btn-primary" id="umig-scan-btn">扫描&amp;预览</button>
 </div>
</div>`;

      renderFileChips();
    }

    function renderFileChips() {
      const box = doc.getElementById('umig-file-chips');
      if (!box) return;
      box.innerHTML = hState.uploadedFiles
        .map((f, i) => `<span class="mig-file-chip"><span class="mig-file-dot" aria-hidden="true"></span><span>${esc(f.name)} (${esc(fmtBytes(f.size))})</span><button type="button" data-rm-file="${i}" aria-label="移除文件">&times;</button></span>`)
        .join('');
    }

    const MAX_CLIENT_UPLOAD_BYTES = 64 * 1024 * 1024;

    async function addBrowserFiles(fileList) {
      const arr = Array.from(fileList || []);
      if (arr.length > 0) {
        hState.pathPrefixFrom = '';
        hState.pathPrefixTo = '';
        hState.lastMusicFilesStatus = null;
      }
      let totalSize = hState.uploadedFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);
      for (const file of arr) {
        if (totalSize + Number(file.size || 0) > MAX_CLIENT_UPLOAD_BYTES) {
          setHubError(`“${file.name}”使上传超过 64 MB 安全限制。分成较小的出口。`);
          continue;
        }
        try {
          const buf = await file.arrayBuffer();
          totalSize += Number(file.size || 0);
          hState.uploadedFiles.push({
            name: file.name,
            size: file.size,
            contentBase64: arrayBufferToBase64(buf),
          });
        } catch (_) {
          toast(`无法读取 ${file.name}。`);
        }
      }
      renderFileChips();
    }

    function peopleToPlace() {
      const people = Array.isArray(hState.preview?.people) ? hState.preview.people : [];
      return people.length > 1 ? people : [];
    }

    function peopleSourceName() {
      return String(hState.selectedSource?.name || "旧服务器").split(' / ')[0];
    }

    function octoAccounts() {
      return hState.users.length || !hState.targetUser ? hState.users : [hState.targetUser];
    }

    function playlistComesOver(owner) {
      const named = owner && peopleToPlace().some((person) => person.name === owner);
      return !named || Boolean(hState.peopleChoices?.[owner]);
    }

    function choosePerson(name, account) {
      hState.peopleChoices = { ...hState.peopleChoices, [name]: account };
      for (const row of Array.from(step3El.querySelectorAll('[data-umig-person-row]'))) {
        row.classList.toggle('is-off', !hState.peopleChoices[row.dataset.umigPersonRow]);
      }
      const rows = Array.from(step3El.querySelectorAll('[data-umig-pl-owner]'));
      for (const row of rows) row.hidden = !playlistComesOver(row.dataset.umigPlOwner);
      const coming = rows.filter((row) => !row.hidden).length;
      const title = doc.getElementById('umig-pl-title');
      if (title) title.textContent = `要导入的播放列表 (${coming})`;
      const group = doc.getElementById('umig-pl-group');
      if (group) group.hidden = coming === 0;
      showPeopleNote();
    }

    function showPeopleNote() {
      const noteEl = doc.getElementById('umig-people-note');
      const note = peopleChoiceNote(peopleToPlace(), hState.peopleChoices || {}, peopleSourceName());
      if (noteEl) {
        noteEl.textContent = note.text;
        noteEl.classList.toggle('is-warn', note.warn);
      }
      const moreEl = doc.getElementById('umig-people-more');
      if (moreEl) moreEl.hidden = !needsMoreAccounts(peopleToPlace(), hState.peopleChoices || {}, octoAccounts());
      return note;
    }

    function offerNewAccounts(before) {
      const pickerEl = doc.getElementById('umig-people');
      const added = hState.users.filter((name) => !before.includes(name));
      if (!added.length || !pickerEl || hState.step !== 3) return;
      const people = peopleToPlace();
      const choices = { ...hState.peopleChoices };
      for (const { name } of people) {
        if (!choices[name]) choices[name] = added.find((account) => account.toLowerCase() === name.toLowerCase()) || '';
      }
      pickerEl.outerHTML = renderPeoplePickerMarkup({
        people,
        accounts: octoAccounts(),
        choices,
        sourceName: peopleSourceName(),
        iconId: hState.selectedSource?.iconId,
      });
      for (const { name } of people) choosePerson(name, choices[name]);
    }

    function renderStep3() {
      const p = hState.preview;
      const s = hState.selectedSource;
      if (!p || !s || !step3El) return;

      const ms = p.matchSummary || {};
      const total = Math.max(1, Number(ms.total || 0));
      const matchedPct = Math.round(((ms.matchedTotal || 0) / total) * 100);
      const ambigPct = Math.round(((ms.ambiguous || 0) / total) * 100);
      const unmPct = Math.max(0, 100 - matchedPct - ambigPct);
      const notOwnedCount = Number(ms.unmatched || 0) + Number(ms.ambiguous || 0);
      const hasNotOwned = notOwnedCount > 0;
      const estHours = Math.max(1, Math.ceil(notOwnedCount / Math.max(1, p.tricklePerHour || 12)));
      const ambigSamples = Array.isArray(p.ambiguousSamples) ? p.ambiguousSamples : [];
      const isPreScanVerified = Boolean(
        s.isServer &&
        Number(p.librarySongCount) === 0 &&
        p.musicFiles?.status === 'verified',
      );

      const mfStatus = p.musicFiles?.status || null;
      const filesJustVerified =
        Boolean(hState.lastMusicFilesStatus) &&
        hState.lastMusicFilesStatus !== 'verified' &&
        hState.lastMusicFilesStatus !== 'not_applicable' &&
        mfStatus === 'verified';
      hState.lastMusicFilesStatus = mfStatus;
      if (filesJustVerified) {
        toast("音乐文件已到位验证。准备导入。", 'ok');
      }

      const musicFilesHtml = renderMusicFilesPreflightMarkup(p.musicFiles, {
        sourceName: s.name,
        isServer: Boolean(s.isServer),
        recheckBtnId: 'umig-files-recheck-btn',
        applyRemapBtnId: 'umig-files-apply-remap-btn',
      });

      hState.hybridStream = !isPreScanVerified;
      hState.acquireMissing = !isPreScanVerified && p.onboardingMode === 'collector_diff' && hasNotOwned;

      const onboardingHtml = isPreScanVerified
        ? `
 <div class="mig-reassurance is-verified-prescan">
 <svg class="icon" aria-hidden="true"><use href="#i-check-circle"/></svg>
 <span id="umig-reassure-text">你的音乐文件已在磁盘上验证，并且在 Soulcold 完成第一次扫描后将自动绑定重新启动。</span>
</div>`
        : !hasNotOwned
          ? ''
          : p.onboardingMode === 'streaming_zero_local'
          ? `
 <div class="mig-group">
 <div class="mig-group-title">零等待入职（需要 0 个本地文件）</div>
 <div class="mig-onboard-grid">
 <button type="button" class="mig-onboard-card${!hState.acquireMissing ? ' is-selected' : ''}" data-onboard-choice="stream">
<span class="mig-onboard-radio" aria-hidden="true"></span>
<div class="mig-onboard-head">
<div class="mig-onboard-title">流立即</div>
<span class="mig-onboard-tag">即时·0盘</span>
</div>
<div class="mig-onboard-desc">每个播放列表和喜欢的歌曲立即播放Soulcold的YouTube流层。在你喜欢曲目之前，不会下载任何内容。</div>
 </button>
 <button type="button" class="mig-onboard-card${hState.acquireMissing ? ' is-selected' : ''}" data-onboard-choice="hybrid-acquire">
 <span class="mig-onboard-radio" aria-hidden="true"></span>
 <div class="mig-onboard-head">
<div class="mig-onboard-title">立即直播+逐步建立自己的曲库</div>
<span class="mig-onboard-tag">推荐</span>
 </div>
<div class="mig-onboard-desc" id="umig-onboard-acquire-desc">通过YouTube播放今天的所有内容，而Soulcold轻轻地获取所有${fmtNum(notOwnedCount)}曲目（〜${estHours}小时在${p.tricklePerHour}/小时）并将每个条目升级到本地FLAC地点.</div>
</button>
</div>
</div>`
          : `
 <div class="mig-reassurance">
 <svg class="icon" aria-hidden="true"><use href="#i-check-circle"/></svg>
 <span id="umig-reassure-text">所有${fmtNum(ms.matchedTotal)}本地歌曲直接绑定到你拥有的文件。剩余的 ${fmtNum(notOwnedCount)} 曲目仍可通过 YouTube 播放，因此你的播放列表的空洞为零。</span>
 </div>
 <div class="mig-switch-row">
 <div class="mig-switch-text">
 <div class="mig-switch-title" id="umig-acquire-title">策展人 &amp; 获取缺失的差异（${fmtNum(notOwnedCount)} 首曲目）</div>
 <div class="mig-switch-desc"> 通过 Soulseek / Lidarr 管道仅将缺失的曲目加入队列（~${estHours}小时，${p.tricklePerHour}/小时）并在文件下载完成时自动将每个播放列表条目升级为本地 FLAC。</div>
</div>
 <label class="switch"><input type="checkbox" id="umig-acquire-toggle"${hState.acquireMissing ? ' checked' : ''} /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>
 <div class="mig-switch-row">
 <div class="mig-switch-text">
 <div class="mig-switch-title">通过 YouTube 保持丢失的曲目可流式传输，直至下载</div>
 <div class="mig-switch-desc">保留每个导入的播放列表100%立即播放，零死角。</div>
</div>
 <label class="switch"><input type="checkbox" id="umig-hybrid-toggle" checked /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>`;

      const ambigReviewHtml = ambigSamples.length
        ? `
 <details class="mig-review-disclosure">
 <summary>查看 ${fmtNum(ambigSamples.length)} 近似匹配（可选）</summary>
 <div class="mig-ambig-list">
 ${ambigSamples.map((row) => `
 <div class="mig-ambig-row">
 <div class="mig-ambig-src">
 <div class="mig-ambig-title">${esc(row.importedTitle)}</div>
 <div class="mig-ambig-artist">${esc(row.importedArtist)}</div>
 </div>
 <select class="set-input mig-ambig-select" data-umig-override="${esc(row.trackIdx)}">
<option value="">保持不匹配（通过流YouTube)</option>
${(row.candidates || []).map((c) => `
                      <option value="${esc(c.songId)}">${esc(c.artist)} - ${esc(c.title)} (${esc((c.suffix || '').toUpperCase())}, ${Math.round((c.score || 0) * 100)}%)</option>`).join('')}
</select>
</div>`).join('')}
</div>
</details>`
        : '';

      const people = peopleToPlace();
      const accounts = octoAccounts();
      if (people.length) {
        const kept = hState.peopleChoices;
        const defaults = defaultPeopleChoices(people, accounts, hState.targetUser);
        hState.peopleChoices = Object.fromEntries(
          people.map(({ name }) => [name, kept && name in kept ? kept[name] : defaults[name]])
        );
      }
      const peopleHtml = people.length
        ? renderPeoplePickerMarkup({
            people,
            accounts,
            choices: hState.peopleChoices,
            sourceName: peopleSourceName(),
            iconId: s.iconId,
          })
        : '';

      const switchModeHtml = !hState.ownServerMode && s.isServer
        ? `
 <div class="mig-switch-row">
 <div class="mig-switch-text">
 <div class="mig-switch-title">导入后将Soulcold切换到自己的音乐服务器</div>
 <div class="mig-switch-desc">${esc(SWITCH_ROW_DESC)}</div>
</div>
 <label class="switch"><input type="checkbox" id="umig-switch-octo" checked /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>`
        : '';

      const matchedCount = Number(ms.matchedTotal || 0);
      const matchedBadgeHtml = isPreScanVerified
        ? `<span class="mig-badge ok" id="umig-matched-badge">磁盘上验证的文件·${fmtNum(ms.total)}磁道</span>`
        : p.onboardingMode === 'streaming_zero_local' && matchedCount === 0
          ? `<span class="mig-badge" id="umig-matched-badge">零等待就绪·${fmtNum(ms.total)}曲目</span>`
          : `<span class="mig-badge${matchedCount > 0 ? ' ok' : ''}" id="umig-matched-badge">在${fmtNum(ms.elapsedMs)}毫秒</span>内匹配了${fmtNum(matchedCount)} / ${fmtNum(ms.total)}`;

      const filesHeaderBadgeHtml = isPreScanVerified
        ? "<span class=\"mig-badge\">首次扫描时绑定</span>"
        : mfStatus === 'verified'
          ? "<span class=\"mig-badge ok\">文件已验证</span>"
          : p.musicFiles?.doNotDeleteSourceWarning
            ? "<span class=\"mig-badge warn\">音乐文件夹检查</span>"
            : '';

      const { walWarnings, otherWarnings } = classifyMigrationWarnings(p.warnings);
      const hasWal = walWarnings.length > 0;
      const walResolved = hState.hadWalWarning && !hasWal;
      hState.hadWalWarning = hasWal;
      if (walResolved) {
        toast(`${s.name} 暂停并刷新。准备干净导入。`, 'ok');
      }
      const isCalmWalOnly = hasWal && otherWarnings.length === 0;
      const serviceSlug = SERVICE_SLUGS[s.kind] || s.kind;
      const walHelpHtml = hasWal
        ? `
 <p class="mig-wal-note">你的实时数据库是安全的。 Soulcold 已经读取了一份私人副本，包括其活动的 <code>-wal</code> 日志，并且从未修改 ${esc(s.name)} 的文件夹。首先暂停 ${esc(s.name)} 是可选的，并且仅刷新最后一分钟的播放或星级。如果现在没有人在听，你可以按原样安全导入。</p>
 ${renderPauseServerHelpMarkup(s.name, serviceSlug)}`
        : '';
      const warningsHtml = hasWal || otherWarnings.length
        ? `
          <div class="mig-warn-box${isCalmWalOnly ? ' is-calm' : ''}">
            <div class="mig-warn-head">
              <svg class="icon" aria-hidden="true"><use href="#${isCalmWalOnly ? 'i-info-fill' : 'i-warning'}"/></svg>
              <span>${isCalmWalOnly ? `${esc(s.name)} 仍在运行（可以安全继续）` : "导入前注意事项"}</span>
              ${hasWal ? "<button type=\"button\" class=\"btn btn-ghost btn-sm mig-warn-head-action\" id=\"umig-wal-reinspect-btn\">立即重新检查</button>" : ''}
            </div>
            ${otherWarnings.length ? `<ul class="mig-bullet-list">${otherWarnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
            ${walHelpHtml}
          </div>`
        : '';

      step3El.innerHTML = `
<div class="mig-review-head">
<div style="display:flex;align-items:center;gap:12px">
 <span class="mig-source-logo"><svg aria-hidden="true"><use href="#${esc(s.iconId)}"/></svg></span>
<div>
 <div style="font-size:15px;font-weight:650;color:var(--ink)">${esc(p.sourceLabel)}</div>
<div class="mig-review-badges" style="margin-top:4px">
${matchedBadgeHtml}
${!isPreScanVerified && notOwnedCount > 0 ? `<span class="mig-badge" id="umig-not-owned-badge">${fmtNum(notOwnedCount)} 正在播放/缺失</span>` : ''}
 ${filesHeaderBadgeHtml}
${walResolved ? "<span class=\"mig-badge ok\">冲水并准备好</span>" : ''}
</div>
</div>
 </div>
<button type="button" class="btn btn-ghost btn-sm" id="umig-change-input">更改输入</button>
</div>

 <div class="mig-hybrid-bar-card">
${isPreScanVerified ? `
 <div class="mig-hybrid-head">
 <span class="mig-hybrid-title">曲库准备好首次扫描</span>
<span class="mig-hybrid-meta">磁盘上验证的文件 · 之后自动绑定重启</span>
</div>
<div class="mig-seg-bar">
<div class="mig-seg-good" style="width:100%"></div>
</div>` : `
 <div class="mig-hybrid-head">
 <span class="mig-hybrid-title">库匹配准确率</span>
 <span class="mig-hybrid-meta">${matchedPct}% 已拥有 · ${ambigPct}% 已关闭 · ${unmPct}% 未开启磁盘</span>
</div>
<div class="mig-seg-bar">
<div class="mig-seg-good" style="width:${matchedPct}%"></div>
 <div class="mig-seg-warn" style="width:${ambigPct}%"></div>
<div class="mig-seg-accent" style="width:${unmPct}%"></div>
</div>`}
</div>

${musicFilesHtml}
 ${onboardingHtml}
${ambigReviewHtml}

 <div class="mig-kpi-grid">${renderKpiTiles(summarizeUniversalPreviewKpis(p, { preScanVerified: isPreScanVerified }))}</div>

${warningsHtml}

 ${peopleHtml}

${(p.playlists || []).length ? `
 <div class="mig-group" id="umig-pl-group"${p.playlists.some((pl) => playlistComesOver(pl.owner)) ? '' : ' hidden'}>
 <div class="mig-group-title" id="umig-pl-title">要导入的播放列表 (${p.playlists.filter((pl) => playlistComesOver(pl.owner)).length})</div>
 <div class="mig-pl-list">
 ${p.playlists.map((pl) => `
                <label class="mig-pl-row" data-umig-pl-owner="${esc(pl.owner || '')}"${playlistComesOver(pl.owner) ? '' : ' hidden'}>
                  <span class="mig-pl-left">
                    <input type="checkbox" data-umig-pl="${esc(pl.id)}" checked />
                    <span class="mig-pl-name">${esc(pl.name)}${pl.owner ? ` <span class="mig-pl-owner">(${esc(pl.owner)})</span>` : ''}</span>
                  </span>
                  <span class="mig-pl-counts">${isPreScanVerified ? `${fmtNum(pl.trackCount)} ${Number(pl.trackCount) === 1 ? 'track' : 'tracks'} · 扫描时绑定` : `${fmtNum(pl.matchedCount)} / ${fmtNum(pl.trackCount)} 拥有`}</span>
                </label>`).join('')}
</div>
</div>` : ''}

 ${hState.users.length > 1 && !people.length ? `
 <div class="mig-field">
 <label class="mig-label" for="umig-target-user">导入Soulcold账户</label>
<select class="set-input" id="umig-target-user">
 ${hState.users.map((u) => `<option value="${esc(u)}"${u === hState.targetUser ? ' selected' : ''}>${esc(u)}</option>`).join('')}
</select>
</div>` : ''}

 <details class="mig-disclosure">
 <summary>合并&amp;安全选项（默认：合并播放列表，保持最高播放)</summary>
<div class="mig-disclosure-body">
<div class="mig-switch-row">
<div class="mig-switch-text">
<div class="mig-switch-title">合并到现有播放列表</div>
 <div class="mig-switch-desc">将新匹配的曲目附加到同名播放列表，而不是创建重复项。</div>
</div>
 <label class="switch"><input type="checkbox" id="umig-merge-pl" checked /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>
 <div class="mig-switch-row">
<div class="mig-switch-text">
<div class="mig-switch-title">保持最高播放次数&amp;保留现有评分</div>
 <div class="mig-switch-desc">安全合并收听历史记录，而不会覆盖你在Soulcold中设置的评分。</div>
</div>
 <label class="switch"><input type="checkbox" id="umig-keep-best" checked /><span class="sw-track"></span><span class="sw-thumb"></span></label>
</div>
 </div>
</details>
${switchModeHtml}

 <div class="mig-live-progress" id="umig-run-progress" hidden aria-live="polite"></div>

<div class="mig-actions">
<span class="mig-status-note" id="umig-step3-status" aria-live="polite">自动安全快照保存写作。</span>
<div class="mig-actions-group">
<button type="button" class="btn btn-ghost" id="umig-back-2">返回</button>
<button type="button" class="btn btn-primary" id="umig-run-btn">开始迁移</button>
</div>
</div>`;
    }

    function buildUniversalDoneBadgesHtml(r, activeMode) {
      const modeBadge = r.switchedToOctoMode
        ? (activeMode
          ? "<span class=\"mig-badge ok\">Soulcold模式激活</span>"
          : `<span class="mig-badge is-next">${SWITCH_BADGE}</span>`)
        : '';
      return `
        ${r.preSnapshotTaken ? "<span class=\"mig-badge ok\">已保存安全快照</span>" : ''}
        ${modeBadge}
        ${r.streamingHybridTracks > 0 ? `<span class="mig-badge ok">${fmtNum(r.ownedMatched + r.streamingHybridTracks)} 现在可以播放</span>` : ''}
        ${r.queuedToAcquire > 0 ? `<span class="mig-badge">${fmtNum(r.queuedToAcquire)} 排队等待获取</span>` : ''}`;
    }

    function buildUniversalDoneCtaHtml(r, needsRestart, playerHref) {
      const csvBtn = r.unmatchedCount > 0
        ? `<button type="button" class="btn btn-ghost btn-sm" id="umig-download-csv" data-umig-csv-job="${esc(r.jobId)}">下载不匹配.csv</button>`
        : '';
      if (needsRestart) {
        return renderSwitchNextStepHtml('umig-restart-now-btn', `
 <button type="button" class="btn btn-ghost btn-sm" data-open-tab="users">开放用户</button>
 <button type="button" class="btn btn-ghost btn-sm" id="umig-import-another">导入另一个源</button>
${csvBtn}`);
      }
      return `<div class="mig-actions-group">
 <a class="btn btn-primary" href="${esc(playerHref || resolvePlayerUrl())}" target="_blank" rel="noopener">打开网络播放器</a>
 ${r.switchedToOctoMode ? "<button type=\"button\" class=\"btn btn-ghost btn-sm\" data-open-tab=\"users\">开放用户</button>" : ''}
 <button type="button" class="btn btn-ghost btn-sm" id="umig-import-another">导入另一个源</button>
 ${csvBtn}
</div>`;
    }

    function renderStep4() {
      const r = hState.report;
      const s = hState.selectedSource;
      if (!r || !s || !step4El) return;
      const hasErrors = r.status === 'completed_with_errors' || (r.itemErrors || []).length > 0;
      const needsRestart = Boolean(r.switchedToOctoMode) && !hState.handoffReady;
      const handoffRunning = Boolean(hState.handoffView) && !hState.handoffReady;
      const headline = hState.handoffReady
        ? "Soulcold 正在直播"
        : hasErrors
          ? `迁移已完成，已跳过 ${(r.itemErrors || []).length || 'some'} 项目`
          : needsRestart
            ? SWITCH_HEADLINE
            : `一切就绪！你的 ${s.name} 音乐现在位于 Soulcold 中。`;
      const also = alsoCameAcross(r);
      const notes = r.notes || [];
      const forWhom = `${String(r.targetUsername || '').includes(',') ? 'accounts' : 'account'} <strong>${esc(r.targetUsername)}</strong>`;
      let summaryHtml = `为 ${forWhom}.${also ? ` ${esc(also)}` : ''} 导入`;
      if (hState.handoffReady && hState.handoffReadySummary) {
        summaryHtml = esc(hState.handoffReadySummary);
      } else if (needsRestart) {
        const detailText = summarizeImportProgressDetail(r, true);
        const snapText = r.preSnapshotTaken ? "首先保存了安全快照。" : '';
        summaryHtml = `已导入 ${forWhom} 的 ${esc(detailText)}。${also ? ` ${esc(also)}` : ''}${snapText} ${esc(switchSummaryTail())}`;
      }
      const handoffHtml = hState.handoffView ? renderHandoffMarkup(hState.handoffView) : '';

      step4El.innerHTML = `
        <div class="mig-done-banner${hasErrors ? ' is-warn' : needsRestart ? ' is-next' : ''}">
          <div class="mig-done-head">
            <div class="mig-done-title">
              <span class="mig-done-medallion" aria-hidden="true">
                <svg class="icon" aria-hidden="true"><use href="#${hasErrors ? 'i-warning' : needsRestart ? 'i-arrows-clockwise' : 'i-check-circle'}"/></svg>
              </span>
              <span id="umig-done-headline">${esc(headline)}</span>
            </div>
            <div class="mig-review-badges" id="umig-done-badges">
              ${buildUniversalDoneBadgesHtml(r, hState.handoffActiveMode)}
            </div>
          </div>
          <p class="mig-done-text" id="umig-done-summary">${summaryHtml}</p>
          <div class="mig-done-cta-row" id="umig-done-cta-row"${handoffRunning ? ' hidden' : ''}>
            ${buildUniversalDoneCtaHtml(r, needsRestart, hState.handoffPlayerHref)}
          </div>
          <div class="mig-handoff-slot" id="umig-done-handoff"${hState.handoffView ? '' : ' hidden'}>${handoffHtml}</div>
        </div>

        <div class="mig-kpi-grid">${renderKpiTiles(summarizeUniversalReportKpis(r))}</div>

        ${notes.length ? `
 <div class="mig-warn-box is-calm" id="umig-done-notes">
 <div class="mig-warn-head"><svg class="icon" aria-hidden="true"><use href="#i-info-fill"/></svg><span>后续笔记</span></div>
 <ul class="mig-bullet-list">${notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>
</div>` : ''}

        ${hasErrors ? `
 <div class="mig-warn-box">
 <div class="mig-warn-head"><svg class="icon" aria-hidden="true"><use href="#i-warning"/></svg><span>跳过的项目</span></div>
 <ul class="mig-bullet-list">${(r.itemErrors || []).map((e) => `<li><strong>${esc(e.itemLabel)}</strong> (${esc(e.phase)}): ${esc(e.errorMessage)}</li>`).join('')}</ul>
</div>` : ''}`;
    }

    function applyHandoffState(view, options = {}) {
      hState.handoffView = view;
      if (options.activeMode) hState.handoffActiveMode = true;
      if (options.ready) hState.handoffReady = true;
      if (options.playerHref) hState.handoffPlayerHref = options.playerHref;
      if (options.readySummary) hState.handoffReadySummary = options.readySummary;

      const slot = doc.getElementById('umig-done-handoff');
      if (slot) {
        slot.hidden = false;
        slot.innerHTML = renderHandoffMarkup(view);
        const badgesEl = doc.getElementById('umig-done-badges');
        if (badgesEl && hState.report && hState.handoffActiveMode) {
          badgesEl.innerHTML = buildUniversalDoneBadgesHtml(hState.report, true);
        }
        const ctaEl = doc.getElementById('umig-done-cta-row');
        if (options.ready) {
          const headlineEl = doc.getElementById('umig-done-headline');
          if (headlineEl) headlineEl.textContent = "Soulcold 正在直播";
          const summaryEl = doc.getElementById('umig-done-summary');
          if (summaryEl && hState.handoffReadySummary) summaryEl.textContent = hState.handoffReadySummary;
          if (ctaEl && hState.report) {
            ctaEl.hidden = false;
            ctaEl.innerHTML = buildUniversalDoneCtaHtml(hState.report, false, hState.handoffPlayerHref);
          }
        } else if (ctaEl) {
          ctaEl.hidden = true;
        }
        return;
      }
      renderStep4();
    }

    async function loadSourcesAndProgress() {
      try {
        const [srcRes, progRes] = await Promise.all([
          api('/api/admin/migration/sources'),
          api('/api/admin/migration/progress'),
        ]);
        if (srcRes?.ok) {
          const data = await srcRes.json();
          if (Array.isArray(data.sources) && data.sources.length) hState.sources = data.sources;
          hState.detectedPaths = data.detectedPaths || [];
          const before = hState.users;
          hState.users = data.users || [];
          if (!hState.targetUser && hState.users.length) {
            hState.targetUser = hState.users[0];
          }
          hState.ownServerMode = Boolean(data.ownServerMode);
          hState.librarySongCount = Number(data.librarySongCount || 0);
          hState.tricklePerHour = Number(data.tricklePerHour || 12);
          renderSourcePicker();
          offerNewAccounts(before);
        }
        if (progRes?.ok) {
          const pdata = await progRes.json();
          renderHybridStrip(pdata.hybrid);
          placeUnmatched(doc, hybridStripEl, pdata.unmatched);
        }
      } catch (_) {
        // Fallback DEFAULT_SOURCES already rendered.
      }
    }

    async function runUniversalTestConnection() {
      const s = hState.selectedSource;
      if (!s) return;
      const out = doc.getElementById('umig-probe-result');
      if (out) { out.hidden = false; out.className = 'mig-probe-pill'; out.textContent = "正在检查连接..."; }
      try {
        const res = await api('/api/admin/migration/test-connection', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceKind: s.kind,
            dbPath: doc.getElementById('umig-db-path')?.value || '',
            serverUrl: doc.getElementById('umig-server-url')?.value || '',
            apiToken: doc.getElementById('umig-api-token')?.value || '',
            username: doc.getElementById('umig-username')?.value || '',
            password: doc.getElementById('umig-password')?.value || '',
          }),
        });
        if (!res.ok) {
          const msg = await readErrorMessage(res, "连接测试失败。");
          if (out) { out.className = 'mig-probe-pill err'; out.textContent = msg; }
          return;
        }
        const data = await res.json();
        if (out) {
          out.className = `mig-probe-pill ${data.ok ? 'ok' : 'err'}`;
          out.textContent = data.summary || (data.ok ? 'Connected.' : "连接失败。");
        }
      } catch (err) {
        if (out) { out.className = 'mig-probe-pill err'; out.textContent = err?.message || "连接测试失败。"; }
      }
    }

    async function runUniversalInspect() {
      const s = hState.selectedSource;
      if (!s) return null;
      setHubError('');
      const fromStep3 = hState.step === 3;
      const statusEl = doc.getElementById('umig-step2-status');
      const step3StatusEl = fromStep3 ? doc.getElementById('umig-step3-status') : null;
      const prevStep3Status = step3StatusEl ? step3StatusEl.textContent : '';
      const btn = doc.getElementById('umig-scan-btn');
      const walReinspectBtn = doc.getElementById('umig-wal-reinspect-btn');
      const filesRecheckBtn = doc.getElementById('umig-files-recheck-btn');
      const filesRemapBtn = doc.getElementById('umig-files-apply-remap-btn');
      const runBtn = doc.getElementById('umig-run-btn');
      if (btn) btn.disabled = true;
      if (walReinspectBtn) walReinspectBtn.disabled = true;
      if (filesRecheckBtn) filesRecheckBtn.disabled = true;
      if (filesRemapBtn) filesRemapBtn.disabled = true;
      if (runBtn) runBtn.disabled = true;
      if (statusEl) statusEl.textContent = `正在扫描 ${s.name} 并与你的曲库进行匹配...`;
      if (step3StatusEl) step3StatusEl.textContent = `重新检查 ${s.name}...`;
      try {
        const targetUsername =
          (fromStep3 ? doc.getElementById('umig-target-user')?.value : null)
          || doc.getElementById('umig-step2-target-user')?.value
          || hState.targetUser
          || null;
        if (targetUsername) hState.targetUser = targetUsername;
        const payload = {
          sourceKind: s.kind,
          dbPath: doc.getElementById('umig-db-path')?.value?.trim() || null,
          serverUrl: doc.getElementById('umig-server-url')?.value?.trim() || null,
          apiToken: doc.getElementById('umig-api-token')?.value?.trim() || null,
          username: doc.getElementById('umig-username')?.value?.trim() || null,
          password: doc.getElementById('umig-password')?.value || null,
          playlistUrl: doc.getElementById('umig-playlist-url')?.value?.trim() || null,
          targetUsername,
          treatHighRatingsAsLoved: Boolean(doc.getElementById('umig-plex-love')?.checked),
          files: hState.uploadedFiles.map((f) => ({ name: f.name, contentBase64: f.contentBase64 })),
        };
        if (hState.pathPrefixFrom) {
          payload.pathPrefixFrom = hState.pathPrefixFrom;
          payload.pathPrefixTo = hState.pathPrefixTo || '';
        }
        const res = await api('/api/admin/migration/universal/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          setHubError(await readErrorMessage(res, `无法检查 ${s.name}。`));
          return null;
        }
        hState.preview = await res.json();
        renderStep3();
        setHubStep(3);
        return hState.preview;
      } catch (err) {
        setHubError(err?.message || "无法到达 Soulcold。");
        return null;
      } finally {
        if (btn) btn.disabled = false;
        if (walReinspectBtn) walReinspectBtn.disabled = false;
        if (filesRecheckBtn) filesRecheckBtn.disabled = false;
        if (filesRemapBtn) filesRemapBtn.disabled = false;
        if (runBtn) runBtn.disabled = false;
        if (statusEl) statusEl.textContent = '';
        if (step3StatusEl) step3StatusEl.textContent = prevStep3Status;
      }
    }

    async function runUniversalCommit() {
      if (!hState.preview) return null;
      const people = peopleToPlace()
        .map(({ name }) => ({ sourceUsername: name, targetUsername: hState.peopleChoices?.[name] || '' }))
        .filter((person) => person.targetUsername);
      if (peopleToPlace().length && !people.length) {
        showPeopleNote();
        const first = step3El.querySelector('[data-umig-person]');
        first?.scrollIntoView?.({ block: 'center' });
        first?.focus?.();
        return null;
      }
      cancelHandoff();
      setHubError('');
      const btn = doc.getElementById('umig-run-btn');
      const statusEl = doc.getElementById('umig-step3-status');
      const progressEl = doc.getElementById('umig-run-progress');
      if (btn) btn.disabled = true;
      if (statusEl) statusEl.textContent = "正在保存安全快照并导入到 Soulcold…";
      let progress = null;
      try {
        const plBoxes = Array.from(step3El.querySelectorAll('[data-umig-pl]'));
        const selectedPlaylistIds = plBoxes.length
          ? plBoxes.filter((cb) => cb.checked && !cb.closest?.('[data-umig-pl-owner]')?.hidden).map((cb) => cb.dataset.umigPl)
          : null;
        const trackOverrides = {};
        for (const sel of Array.from(step3El.querySelectorAll('[data-umig-override]'))) {
          const songId = (sel.value || '').trim();
          if (songId) trackOverrides[Number(sel.dataset.umigOverride)] = songId;
        }
        const keepBest = doc.getElementById('umig-keep-best')?.checked !== false;
        const acquireEl = doc.getElementById('umig-acquire-toggle');
        const hybridEl = doc.getElementById('umig-hybrid-toggle');
        const switchEl = doc.getElementById('umig-switch-octo');
        const payload = {
          sessionId: hState.preview.sessionId,
          targetUsername: doc.getElementById('umig-target-user')?.value || people[0]?.targetUsername || null,
          sourceUsername: null,
          people,
          selectedPlaylistIds,
          mergePlaylists: doc.getElementById('umig-merge-pl')?.checked !== false,
          keepHighestPlayCount: keepBest,
          keepExistingRatings: keepBest,
          hybridStreamUnmatched: hybridEl ? hybridEl.checked : hState.hybridStream,
          acquireMissing: acquireEl ? acquireEl.checked : hState.acquireMissing,
          trackOverrides,
          switchToOctoMode: Boolean(switchEl?.checked),
        };
        progress = beginLiveMigrationProgress(progressEl, Boolean(payload.switchToOctoMode));
        const res = await api('/api/admin/migration/universal/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          progress.hide();
          setHubError(await readErrorMessage(res, "迁移无法完成。"));
          return null;
        }
        hState.report = await res.json();
        hState.handoffView = null;
        hState.handoffActiveMode = false;
        hState.handoffReady = false;
        hState.handoffReadySummary = '';
        await progress.finish(hState.report, true);
        progress.hide();
        renderStep4();
        setHubStep(4);
        if (hState.report.status === 'completed_with_errors') {
          toast(`从 ${hState.selectedSource?.name || 'source'} 导入，并跳过一些项目。`, {
            source: hState.selectedSource?.kind,
            iconSymbol: hState.selectedSource?.iconId,
          });
        } else {
          toast(`从 ${hState.selectedSource?.name || 'source'} 导入。`, {
            source: hState.selectedSource?.kind,
            iconSymbol: hState.selectedSource?.iconId,
          });
        }
        loadSourcesAndProgress();
        if (hState.report.switchedToOctoMode) onModeSwitched('Octo');
        return hState.report;
      } catch (err) {
        progress?.hide();
        setHubError(err?.message || "无法到达 Soulcold。");
        return null;
      } finally {
        if (btn) btn.disabled = false;
        if (statusEl) statusEl.textContent = '';
      }
    }

    hubEl.addEventListener('click', (ev) => {
      const secretToggle = ev.target.closest('.mig-secret-toggle[data-target]');
      if (secretToggle) {
        const target = doc.getElementById(secretToggle.getAttribute('data-target'));
        if (target) {
          const showing = target.type === 'text';
          target.type = showing ? 'password' : 'text';
          secretToggle.textContent = showing ? '显示' : '隐藏';
          secretToggle.setAttribute('aria-pressed', String(!showing));
        }
        return;
      }
      const pick = ev.target.closest('[data-pick-source]');
      if (pick) {
        const src = hState.sources.find((s) => s.kind === pick.dataset.pickSource);
        if (src) openSourceStep2(src);
        return;
      }
      const modeBtn = ev.target.closest('[data-umig-mode]');
      if (modeBtn) {
        hState.inputMode = modeBtn.dataset.umigMode;
        hState.pathPrefixFrom = '';
        hState.pathPrefixTo = '';
        hState.lastMusicFilesStatus = null;
        renderStep2();
        return;
      }
      const fillDb = ev.target.closest('[data-fill-db]');
      if (fillDb) {
        hState.pathPrefixFrom = '';
        hState.pathPrefixTo = '';
        hState.lastMusicFilesStatus = null;
        const inp = doc.getElementById('umig-db-path');
        if (inp) inp.value = fillDb.dataset.fillDb;
        return;
      }
      const rmFile = ev.target.closest('[data-rm-file]');
      if (rmFile) {
        hState.uploadedFiles.splice(Number(rmFile.dataset.rmFile), 1);
        hState.pathPrefixFrom = '';
        hState.pathPrefixTo = '';
        hState.lastMusicFilesStatus = null;
        renderFileChips();
        return;
      }
      const onboardBtn = ev.target.closest('[data-onboard-choice]');
      if (onboardBtn) {
        hState.acquireMissing = onboardBtn.dataset.onboardChoice === 'hybrid-acquire';
        hState.hybridStream = true;
        step3El.querySelectorAll('[data-onboard-choice]').forEach((b) => {
          b.classList.toggle('is-selected', b === onboardBtn);
        });
        return;
      }
      if (ev.target.closest('#umig-back-1') || ev.target.closest('#umig-cancel-2') || ev.target.closest('#umig-import-another')) {
        returnToSourcePicker();
        return;
      }
      if (ev.target.closest('#umig-change-input') || ev.target.closest('#umig-back-2')) {
        setHubError('');
        hState.preview = null;
        hState.hadWalWarning = false;
        hState.pathPrefixFrom = '';
        hState.pathPrefixTo = '';
        hState.lastMusicFilesStatus = null;
        setHubStep(2);
        return;
      }
      if (ev.target.closest('#umig-wal-reinspect-btn')) {
        runUniversalInspect();
        return;
      }
      if (ev.target.closest('#umig-files-recheck-btn')) {
        runUniversalInspect();
        return;
      }
      const applyRemapBtn = ev.target.closest('#umig-files-apply-remap-btn');
      if (applyRemapBtn) {
        hState.pathPrefixFrom = applyRemapBtn.getAttribute?.('data-prefix-from') ?? applyRemapBtn.dataset?.prefixFrom ?? '';
        hState.pathPrefixTo = applyRemapBtn.getAttribute?.('data-prefix-to') ?? applyRemapBtn.dataset?.prefixTo ?? '';
        runUniversalInspect();
        return;
      }
      const csvBtn = ev.target.closest('[data-umig-csv-job]');
      if (csvBtn) {
        downloadUnmatchedCsv(csvBtn.dataset.umigCsvJob, csvBtn);
        return;
      }
      if (ev.target.closest('#umig-test-conn')) {
        runUniversalTestConnection();
        return;
      }
      if (ev.target.closest('#umig-scan-btn')) {
        runUniversalInspect();
        return;
      }
      if (ev.target.closest('#umig-run-btn')) {
        runUniversalCommit();
        return;
      }
      if (ev.target.closest('#umig-restart-now-btn')) {
        if (onSwitchRequested) onSwitchRequested({ flow: 'universal' });
        else startRestartHandoff('universal');
        return;
      }
      if (ev.target.closest('#umig-handoff-retry-btn')) {
        startRestartHandoff('universal', { skipRestartPost: true });
      }
    });

    async function downloadUnmatchedCsv(jobId, btn) {
      if (!jobId) return;
      if (btn) btn.disabled = true;
      try {
        const res = await api(`/api/admin/migration/jobs/${encodeURIComponent(jobId)}/unmatched.csv`);
        if (!res.ok) {
          toast(await readErrorMessage(res, "不匹配的 CSV 已过期或未找到。"));
          return;
        }
        const csvText = await res.text();
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && URL.createObjectURL) {
          const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = doc.createElement('a');
          a.href = url;
          a.download = 'octo-unmatched-tracks.csv';
          doc.body?.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        }
      } catch (err) {
        toast(err?.message || "无法下载unmatched.csv。");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function updateMatchReviewCounts() {
      const p = hState.preview;
      if (!p || !step3El) return;
      if (hState.selectedSource?.isServer && Number(p.librarySongCount) === 0 && p.musicFiles?.status === 'verified') {
        return;
      }
      const ms = p.matchSummary || {};
      const resolvedOverrides = Array.from(step3El.querySelectorAll('[data-umig-override]'))
        .filter((sel) => (sel.value || '').trim().length > 0).length;
      const baseNotOwned = Number(ms.unmatched || 0) + Number(ms.ambiguous || 0);
      const remaining = Math.max(0, baseNotOwned - resolvedOverrides);
      const matched = Number(ms.matchedTotal || 0) + resolvedOverrides;
      const estHours = Math.max(1, Math.ceil(remaining / Math.max(1, p.tricklePerHour || 12)));

      const matchedBadge = doc.getElementById('umig-matched-badge');
      if (matchedBadge) {
        matchedBadge.classList?.toggle?.('ok', matched > 0);
        matchedBadge.textContent = p.onboardingMode === 'streaming_zero_local' && matched === 0
          ? `零等待就绪 · ${fmtNum(ms.total)} 曲目`
          : `在 ${fmtNum(ms.elapsedMs)} 毫秒内匹配 ${fmtNum(matched)} / ${fmtNum(ms.total)}`;
      }
      const notOwnedBadge = doc.getElementById('umig-not-owned-badge');
      if (notOwnedBadge) {
        notOwnedBadge.hidden = remaining === 0;
        notOwnedBadge.textContent = `${fmtNum(remaining)} 流媒体/缺失`;
      }
      const acquireTitle = doc.getElementById('umig-acquire-title');
      if (acquireTitle) {
        acquireTitle.textContent = `策划并获取缺失的差异（${fmtNum(remaining)} 曲目）`;
      }
      const reassureText = doc.getElementById('umig-reassure-text');
      if (reassureText) {
        reassureText.textContent = remaining === 0
          ? `所有 ${fmtNum(matched)} 曲目现在直接绑定到你拥有的文件。`
          : `所有 ${fmtNum(matched)} 本地歌曲直接绑定到你拥有的文件。其余的 ${fmtNum(remaining)} 曲目仍可通过 YouTube 播放，因此你的播放列表的空洞为零。`;
      }
      const onboardDesc = doc.getElementById('umig-onboard-acquire-desc');
      if (onboardDesc) {
        onboardDesc.textContent = `通过 YouTube 播放今天的所有内容，同时 Soulcold 轻轻地获取所有 ${fmtNum(remaining)} 曲目（~${estHours}h 在 ${p.tricklePerHour}/小时）并将每个条目升级到本地 FLAC 到位。`;
      }
    }

    hubEl.addEventListener('change', (ev) => {
      if (ev.target?.id === 'umig-file-input') {
        addBrowserFiles(ev.target.files);
        ev.target.value = '';
        return;
      }
      if (ev.target?.id === 'umig-step2-target-user' || ev.target?.id === 'umig-target-user') {
        hState.targetUser = ev.target.value || '';
        return;
      }
      if (ev.target?.dataset?.umigPerson !== undefined) {
        choosePerson(ev.target.dataset.umigPerson, ev.target.value || '');
        return;
      }
      if (ev.target?.matches?.('[data-umig-override]') || ev.target?.dataset?.umigOverride !== undefined) {
        updateMatchReviewCounts();
      }
    });

    hubEl.addEventListener('dragover', (ev) => {
      const dz = ev.target.closest?.('#umig-dropzone');
      if (dz) {
        ev.preventDefault();
        dz.classList.add('is-dragover');
      }
    });
    hubEl.addEventListener('dragleave', (ev) => {
      const dz = ev.target.closest?.('#umig-dropzone');
      if (dz) dz.classList.remove('is-dragover');
    });
    hubEl.addEventListener('drop', (ev) => {
      const dz = ev.target.closest?.('#umig-dropzone');
      if (dz) {
        ev.preventDefault();
        dz.classList.remove('is-dragover');
        addBrowserFiles(ev.dataTransfer?.files);
      }
    });

    function returnToSourcePicker() {
      cancelHandoff();
      cancelProgress();
      setHubError('');
      hState.preview = null;
      hState.report = null;
      hState.uploadedFiles = [];
      hState.selectedSource = null;
      hState.hadWalWarning = false;
      hState.pathPrefixFrom = '';
      hState.pathPrefixTo = '';
      hState.lastMusicFilesStatus = null;
      hState.handoffView = null;
      hState.handoffActiveMode = false;
      hState.handoffReady = false;
      hState.handoffReadySummary = '';
      if (navCardEl) navCardEl.hidden = true;
      hubEl.hidden = false;
      setHubStep(1);
    }

    backToHubBtn?.addEventListener('click', () => {
      returnToSourcePicker();
    });

    reconcileBtn?.addEventListener('click', async () => {
      reconcileBtn.disabled = true;
      try {
        const res = await api('/api/admin/migration/reconcile', { method: 'POST' });
        if (!res.ok) {
          toast(await readErrorMessage(res, "无法检查库中的升级文件。"));
          return;
        }
        const data = await res.json();
        renderHybridStrip(data.hybrid);
        const upgraded = Number(data.upgraded || 0);
        const aliasesBound = Number(data.aliasesBound || 0);
        let msg = "检查库：所有已下载的文件都已是最新。";
        if (upgraded > 0 && aliasesBound > 0) {
          msg = `将 ${fmtNum(upgraded)} 流式传输 ${upgraded === 1 ? 'track' : 'tracks'} 升级到拥有的本地文件并绑定 ${fmtNum(aliasesBound)} 迁移的库 ${aliasesBound === 1 ? 'item' : 'items'}。`;
        } else if (upgraded > 0) {
          msg = `将 ${fmtNum(upgraded)} 流 ${upgraded === 1 ? 'track' : 'tracks'} 升级到拥有的本地文件。`;
        } else if (aliasesBound > 0) {
          msg = `绑定 ${fmtNum(aliasesBound)} 将库 ${aliasesBound === 1 ? 'item' : 'items'} 迁移到本地文件。`;
        }
        toast(msg, { source: 'octo' });
      } catch (err) {
        toast(err?.message || "无法到达 Soulcold 来检查库。");
      } finally {
        reconcileBtn.disabled = false;
      }
    });

    renderSourcePicker();
    setHubStep(1);
    loadSourcesAndProgress();

    return {
      getHubState: () => ({ ...hState }),
      openSourceStep2,
      returnToSourcePicker,
      runUniversalInspect,
      runUniversalCommit,
      updateMatchReviewCounts,
      refresh: loadSourcesAndProgress,
      setHubStep,
      applyHandoffState,
      startRestartHandoff: () => startRestartHandoff('universal'),
      markSwitched: (summary) => {
        if (!hState.report?.switchedToOctoMode) return;
        hState.handoffView = null;
        hState.handoffActiveMode = true;
        hState.handoffReady = true;
        hState.handoffReadySummary = summary;
        renderStep4();
      },
    };
  }

  root.OctoMigration = {
    DEFAULT_SOURCES,
    buildPayload,
    classifyMigrationWarnings,
    findPasswordGaps,
    groupPasswordOutcomes,
    renderPasswordOutcomesMarkup,
    readScanProgress,
    renderMusicFilesPreflightMarkup,
    renderPauseServerHelpMarkup,
    renderPeoplePickerMarkup,
    defaultPeopleChoices,
    peopleChoiceNote,
    needsMoreAccounts,
    alsoCameAcross,
    renderUnmatchedMarkup,
    reportFollowUps,
    summarizePreviewKpis,
    summarizeReportKpis,
    summarizeUniversalPreviewKpis,
    summarizeUniversalReportKpis,
    mount,
  };
})(typeof window !== 'undefined' ? window : globalThis);
