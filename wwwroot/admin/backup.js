// Backup & restore pane for Octo's admin UI.
// Talks to /api/admin/backup/*, renders status banners, encrypted backup download,
// two-step restore preview + staging, and the automatic on-box snapshot list.
(function (root) {
  'use strict';

  const API = '/api/admin/backup';
  const MIN_PASSPHRASE_LEN = 8;
  const NO_ANSWER = "Soulcold没有回答。稍后再试一次。";

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = n;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    const digits = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(digits)} ${units[idx]}`;
  }

  function formatUtc(iso) {
    if (!iso) return "未知时间";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    try {
      return date.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return date.toISOString();
    }
  }

  function plural(count, singular, pluralWord = `${singular}s`) {
    return `${count} ${count === 1 ? singular : pluralWord}`;
  }

  function reasonLabel(reason) {
    switch (reason) {
      case 'manual': return 'Manual';
      case 'pre-migration': return "迁移前";
      case 'post-migration': return "更新后";
      case 'scheduled':
      default:
        return 'Scheduled';
    }
  }

  function parseDownloadFilename(headerValue) {
    if (!headerValue) return 'octo-backup.octobkp';
    const match = /filename="([^"]+)"/i.exec(String(headerValue))
      || /filename=([^\s;]+)/i.exec(String(headerValue));
    const raw = match?.[1]?.trim();
    if (!raw || raw.includes('/') || raw.includes('\\')) return 'octo-backup.octobkp';
    return raw;
  }

  function validatePassphrasePair(pass, confirm) {
    const p = String(pass ?? '');
    const c = String(confirm ?? '');
    if (!p) return { ok: false, state: 'idle', message: `至少使用 ${MIN_PASSPHRASE_LEN} 个字符。` };
    if (p.length < MIN_PASSPHRASE_LEN) {
      const left = MIN_PASSPHRASE_LEN - p.length;
      return {
        ok: false,
        state: 'warn',
        message: `需要 ${left} 更多 ${left === 1 ? 'character' : 'characters'}（最少 ${MIN_PASSPHRASE_LEN}）。`,
      };
    }
    if (!c) return { ok: false, state: 'idle', message: "确认你的密码以继续。" };
    if (p !== c) return { ok: false, state: 'warn', message: "密码不匹配。" };
    return { ok: true, state: 'ok', message: "密码看起来不错。" };
  }

  function envKeysHtml(keys, lead) {
    if (!Array.isArray(keys) || !keys.length) return '';
    const chips = keys.map(k => `<code class="backup-code-chip">${esc(k)}</code>`).join('');
    return `<div class="backup-env-note"><strong>环境变量优先：</strong> ${esc(lead)}`
      + `<div class="backup-env-keys">${chips}</div></div>`;
  }

  function renderBanners(status) {
    if (!status) return '';
    const parts = [];

    const result = status.lastRestoreResult;
    if (result) {
      if (result.ok) {
        const beforeNote = result.beforeRestoreDir
          ? ` 你之前的数据保存在 <code>${esc(result.beforeRestoreDir)}</code> 中。`
          : '';
        const envBlock = envKeysHtml(
          result.envOverriddenKeys,
          "这些设置来自你的环境并在恢复后保持有效："
        );
        parts.push(
          "<div class=\"backup-banner ok\" role=\"status\" data-banner=\"restore-result\">"
          + "<div class=\"backup-banner-head\">"
          + "<span class=\"backup-banner-title\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-check-circle-fill\"/></svg><span>备份已恢复</span></span>"
          + `<span class="backup-banner-time">${esc(formatUtc(result.appliedUtc))}</span>`
          + '</div>'
          + `<p class="backup-banner-text">恢复${esc(plural(result.restoredDatabases ?? 0, 'database'))}和${esc(plural(result.restoredFiles ?? 0, 'file'))}。${beforeNote}</p>`
          + envBlock
          + "<div class=\"backup-banner-actions\">"
          + "<button type=\"button\" class=\"btn btn-ghost btn-sm\" data-backup-action=\"dismiss-notice\">解雇</button>"
          + '</div>'
          + '</div>'
        );
      } else {
        parts.push(
          "<div class=\"backup-banner bad\" role=\"alert\" data-banner=\"restore-result\">"
          + "<div class=\"backup-banner-head\">"
          + "<span class=\"backup-banner-title\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-warning-circle-fill\"/></svg><span>恢复回滚</span></span>"
          + `<span class="backup-banner-time">${esc(formatUtc(result.appliedUtc))}</span>`
          + '</div>'
          + `<p class="backup-banner-text">${esc(result.error || "无法应用暂存的恢复。 Soulcold 将之前的文件原封不动地放回去。")}</p>`
          + "<div class=\"backup-banner-actions\">"
          + "<button type=\"button\" class=\"btn btn-ghost btn-sm\" data-backup-action=\"dismiss-notice\">解雇</button>"
          + '</div>'
          + '</div>'
        );
      }
    }

    const staged = status.stagedRestore;
    if (staged) {
      parts.push(
        "<div class=\"backup-banner warn\" role=\"status\" data-banner=\"staged-restore\">"
        + "<div class=\"backup-banner-head\">"
        + "<span class=\"backup-banner-title\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-clock\"/></svg><span>为下次重新启动而进行的恢复</span></span>"
        + `<span class="backup-banner-time">已上演${esc(formatUtc(staged.stagedUtc))}</span>`
        + '</div>'
        + `<p class="backup-banner-text">从创建的备份 ${esc(formatUtc(staged.backupCreatedUtc))} (Soulcold ${esc(staged.octoVersion || 'unknown')}): `
        + `${esc(plural(staged.databaseCount ?? 0, 'database'))}, ${esc(plural(staged.fileCount ?? 0, 'file'))} (${esc(formatBytes(staged.totalBytes))}). `
        + "Soulcold 将在启动时打开任何数据库之前应用它，并将当前配置保存在恢复前文件夹中。</p>"
        + "<div class=\"backup-banner-actions\">"
        + "<button type=\"button\" class=\"btn btn-primary btn-sm\" data-backup-action=\"restart-to-apply\">重启 Soulcold 以应用</button>"
        + "<button type=\"button\" class=\"btn btn-ghost btn-sm\" data-backup-action=\"cancel-staged\">取消暂存的恢复</button>"
        + '</div>'
        + '</div>'
      );
    }

    if (status.lastError) {
      parts.push(
        "<div class=\"backup-banner bad\" role=\"alert\" data-banner=\"last-error\">"
        + "<div class=\"backup-banner-head\">"
        + "<span class=\"backup-banner-title\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-warning\"/></svg><span>上次备份或快照失败</span></span>"
        + '</div>'
        + `<p class="backup-banner-text">${esc(status.lastError)}</p>`
        + '</div>'
      );
    }

    return parts.join('');
  }

  function renderGlobalBanner(status) {
    if (!status) return '';
    if (status.stagedRestore) {
      return "<span><strong>备份恢复已暂存。</strong>重启 Soulcold 以应用它，或在备份&amp;恢复页面上取消它。</span>"
        + "<span class=\"update-banner-actions\">"
        + "<button type=\"button\" class=\"btn btn-ghost\" data-open-tab=\"backup\">备份&amp;恢复</button>"
        + "<button type=\"button\" class=\"btn btn-primary\" data-backup-global=\"restart\">立即重新启动</button>"
        + '</span>';
    }
    const result = status.lastRestoreResult;
    if (result) {
      if (result.ok) {
        const before = result.beforeRestoreDir ? ` 之前的数据保存在<code>${esc(result.beforeRestoreDir)}</code>中。` : '';
        return `<span><strong>备份已恢复</strong>（${esc(plural(result.restoredDatabases ?? 0, 'database'))}，${esc(plural(result.restoredFiles ?? 0, 'file'))}）。${before}</span>`
          + "<span class=\"update-banner-actions\">"
          + "<button type=\"button\" class=\"btn btn-ghost\" data-open-tab=\"backup\">详情</button>"
          + "<button type=\"button\" class=\"btn btn-ghost\" data-backup-global=\"dismiss\">解雇</button>"
          + '</span>';
      }
      return `<span><strong>备份恢复已回滚：</strong> ${esc(result.error || "以前的数据保持完整。")}</span>`
        + "<span class=\"update-banner-actions\">"
        + "<button type=\"button\" class=\"btn btn-ghost\" data-open-tab=\"backup\">详情</button>"
        + "<button type=\"button\" class=\"btn btn-ghost\" data-backup-global=\"dismiss\">解雇</button>"
        + '</span>';
    }
    return '';
  }

  function renderPreview(preview, options = {}) {
    if (!preview) return '';
    const databases = Array.isArray(preview.databases) ? preview.databases : [];
    const files = Array.isArray(preview.files) ? preview.files : [];
    const envKeys = Array.isArray(preview.currentEnvOverriddenKeys)
      ? preview.currentEnvOverriddenKeys
      : [];
    const staging = Boolean(options.staging);
    const hasStaged = Boolean(options.hasStaged);

    const dbList = databases.length
      ? `<ul class="backup-item-list">${databases.map(db => (
        `<li><span class="backup-item-path">${esc(db.filename || db.name)}</span>`
        + `<span class="backup-item-meta">${esc(formatBytes(db.sizeBytes))} · 架构 v${esc(db.schemaVersion ?? '?')}</span></li>`
      )).join('')}</ul>`
      : "<p class=\"backup-stage-note\">此备份中没有 SQLite 数据库。</p>";

    const fileList = files.length
      ? `<ul class="backup-item-list">${files.map(f => `<li><span class="backup-item-path">${esc(f)}</span></li>`).join('')}</ul>`
      : "<p class=\"backup-stage-note\">此备份中没有配置文件。</p>";

    const envNotice = envKeysHtml(
      envKeys,
      "这些设置是通过该服务器上的环境变量设置的，并且在恢复后将继续覆盖 settings.json："
    );

    return "<div class=\"backup-preview-head\">"
      + "<span class=\"backup-verified-pill\"><svg class=\"icon\" aria-hidden=\"true\"><use href=\"#i-check-circle-fill\"/></svg><span>已验证的备份</span></span>"
      + `<span class="backup-preview-ver">格式 v${esc(preview.formatVersion ?? 1)} · Soulcold ${esc(preview.octoVersion || 'unknown')}</span>`
      + '</div>'
      + "<dl class=\"backup-facts\">"
      + `<div class="backup-fact"><dt>已创建</dt><dd>${esc(formatUtc(preview.createdUtc))}</dd></div>`
      + `<div class="backup-fact"><dt>数据库</dt><dd>${esc(plural(preview.databaseCount ?? databases.length, 'database'))}</dd></div>`
      + `<div class="backup-fact"><dt>配置文件</dt><dd>${esc(plural(preview.fileCount ?? files.length, 'file'))}</dd></div>`
      + `<div class="backup-fact"><dt>未压缩大小</dt><dd>${esc(formatBytes(preview.totalBytes))}</dd></div>`
      + `<div class="backup-fact"><dt>家庭密钥</dt><dd>${preview.hasFamilyKey ? 'Included' : "不包括在内"}</dd></div>`
      + '</dl>'
      + (preview.olderAndPartial
        ? "<div class=\"backup-env-note\"><strong>由较旧的 Soulcold 制作。</strong> 它的备份遗漏了导入的列表、挑选的歌词和歌曲版本、电台学习的内容以及 AcoustID 链接。如果该服务器有其中任何一个，它们将保持原样。</div>"
        : '')
      + envNotice
      + "<details class=\"backup-disclosure\">"
      + `<summary>显示包含的项目 (${esc((databases.length) + (files.length))})</summary>`
      + "<div class=\"backup-disclosure-body\">"
      + `<div><div class="backup-item-group-title">数据库</div>${dbList}</div>`
      + `<div><div class="backup-item-group-title">文件</div>${fileList}</div>`
      + '</div>'
      + '</details>'
      + "<p class=\"backup-stage-note\">暂存会在 <code>pending-restore/</code> 中解压并验证此备份，而无需接触你的实时服务器。在重新启动 Soulcold 之前，不会发生任何变化，并且当前文件将保留在 <code>before-restore</code> 文件夹中。</p>"
      + "<div class=\"backup-actions-row\">"
      + `<button type="button" class="btn btn-primary" data-backup-action="stage-restore"${staging ? ' disabled' : ''}>${staging ? "正在暂存恢复…" : (hasStaged ? "替换已暂存的恢复" : "暂存恢复")}</button>`
      + "<button type=\"button\" class=\"btn btn-ghost\" data-backup-action=\"clear-preview\">关闭预览</button>"
      + '</div>';
  }

  function renderSnapshots(status) {
    const snapshots = Array.isArray(status?.snapshots) ? status.snapshots : [];
    if (!snapshots.length) {
      return "<div class=\"backup-snapshots-empty\">尚未保存快照。单击<strong>立即拍摄快照</strong>将一致的副本写入<code>backup/</code>，或让计划自动运行。</div>";
    }
    const items = snapshots.map(snap => {
      const reason = String(snap.reason || 'scheduled');
      const dbText = snap.databaseCount === 0
        ? "0 个数据库（空）"
        : plural(snap.databaseCount ?? 0, 'database');
      return "<li class=\"backup-snapshot-row\">"
        + "<div class=\"backup-snapshot-main\">"
        + "<div class=\"backup-snapshot-when\">"
        + `<span class="backup-snapshot-date">${esc(formatUtc(snap.createdUtc))}</span>`
        + `<span class="backup-reason-pill ${esc(reason)}">${esc(reasonLabel(reason))}</span>`
        + '</div>'
        + `<span class="backup-snapshot-id">${esc(snap.id)}</span>`
        + '</div>'
        + "<div class=\"backup-snapshot-stats\">"
        + `<span>${esc(dbText)}</span>`
        + `<span class="backup-snapshot-size">${esc(formatBytes(snap.totalBytes))}</span>`
        + '</div>'
        + '</li>';
    }).join('');
    return `<ul class="backup-snapshot-list">${items}</ul>`;
  }

  function badgeText(status) {
    if (!status) return '';
    if (status.stagedRestore) return '1';
    if (status.lastRestoreResult && !status.lastRestoreResult.ok) return '!';
    if (status.lastError) return '!';
    return '';
  }

  function ensureNumericOption(select, value, labelFor) {
    const n = Number(value);
    if (!select || !Number.isInteger(n) || n <= 0) return;
    if (![...select.options].some(opt => Number(opt.value) === n)) {
      const opt = select.ownerDocument.createElement('option');
      opt.value = String(n);
      opt.textContent = labelFor(n);
      const after = [...select.options].find(o => Number(o.value) > n);
      select.insertBefore(opt, after || null);
    }
  }

  function mount(deps) {
    const doc = deps.document;
    let status = null;
    let preview = null;
    let selectedFile = null;
    let busyDownload = false;
    let busyPreview = false;
    let busyStage = false;
    let busySnapshot = false;

    const byId = id => doc.getElementById(id);

    function setInlineMessage(id, text, kind = '') {
      const el = byId(id);
      if (!el) return;
      el.textContent = text || '';
      el.className = `backup-inline-msg${kind ? ` ${kind}` : ''}`;
      el.hidden = !text;
    }

    function updateBadgeAndGlobal() {
      const badge = doc.querySelector('[data-backup-badge]');
      if (badge) badge.textContent = badgeText(status);

      const globalBanner = byId('backup-global-banner');
      if (globalBanner) {
        const onBackupPane = Boolean(doc.querySelector('section[data-pane="backup"]')?.classList?.contains?.('active'));
        const html = onBackupPane ? '' : renderGlobalBanner(status);
        globalBanner.innerHTML = html;
        globalBanner.hidden = !html;
        if (status?.stagedRestore) {
          globalBanner.className = 'notice notice-warn app-banner';
        } else if (status?.lastRestoreResult && !status.lastRestoreResult.ok) {
          globalBanner.className = 'notice notice-error app-banner';
        } else {
          globalBanner.className = 'notice notice-ok app-banner';
        }
      }
    }

    function drawStatus() {
      const banners = byId('backup-banners');
      if (banners) {
        const html = renderBanners(status);
        banners.innerHTML = html;
        banners.hidden = !html;
      }
      const list = byId('backup-snapshots-list');
      if (list) list.innerHTML = renderSnapshots(status);

      const snapBtn = byId('backup-snapshot-now');
      if (snapBtn) {
        snapBtn.disabled = busySnapshot || Boolean(status?.busy);
        snapBtn.textContent = busySnapshot ? "拍摄快照..." : "立即拍摄快照";
      }

      if (status) {
        ensureNumericOption(
          byId('f-backup-snapshot-interval'),
          status.snapshotIntervalHours,
          n => (n === 1 ? "每小时" : `每 ${n} 小时`)
        );
        ensureNumericOption(
          byId('f-backup-keep-snapshots'),
          status.keepSnapshots,
          n => plural(n, 'snapshot')
        );
      }

      drawPreview();
      updateBadgeAndGlobal();
    }

    function drawPreview() {
      const holder = byId('backup-restore-preview');
      if (!holder) return;
      if (!preview) {
        holder.hidden = true;
        holder.innerHTML = '';
        return;
      }
      holder.hidden = false;
      holder.innerHTML = renderPreview(preview, {
        staging: busyStage,
        hasStaged: Boolean(status?.stagedRestore),
      });
    }

    function syncDownloadState() {
      const pass = byId('backup-dl-pass')?.value ?? '';
      const confirm = byId('backup-dl-confirm')?.value ?? '';
      const check = validatePassphrasePair(pass, confirm);
      const hint = byId('backup-dl-hint');
      if (hint) {
        hint.textContent = check.message;
        hint.className = `backup-hint${check.state === 'ok' ? ' ok' : check.state === 'warn' ? ' warn' : ''}`;
      }
      const btn = byId('backup-dl-submit');
      if (btn) {
        btn.disabled = busyDownload || !check.ok;
        btn.textContent = busyDownload ? "加密备份..." : "下载加密备份";
      }
    }

    function syncRestorePickerState() {
      const zone = byId('backup-file-zone');
      const nameEl = byId('backup-file-name');
      const subEl = byId('backup-file-sub');
      const clearBtn = byId('backup-file-clear');
      if (selectedFile) {
        zone?.classList.add('has-file');
        if (nameEl) nameEl.textContent = selectedFile.name;
        if (subEl) subEl.textContent = `${formatBytes(selectedFile.size)} · 准备检查`;
        if (clearBtn) clearBtn.hidden = false;
      } else {
        zone?.classList.remove('has-file');
        if (nameEl) nameEl.textContent = "选择 .octobkp 备份文件";
        if (subEl) subEl.textContent = "拖放到此处，或单击浏览";
        if (clearBtn) clearBtn.hidden = true;
      }
      const pass = byId('backup-restore-pass')?.value ?? '';
      const btn = byId('backup-restore-inspect');
      if (btn) {
        btn.disabled = busyPreview || !selectedFile || !pass;
        btn.textContent = busyPreview ? 'Inspecting…' : "检查备份";
      }
    }

    async function maybeReauth(response, body) {
      if (response?.status !== 403 || body?.code !== 'reauth_required') return false;
      if (typeof deps.reauthenticate !== 'function') return false;
      return Boolean(await deps.reauthenticate());
    }

    async function requestWithReauth(doRequest) {
      let response = await doRequest();
      if (!response) return { response: null, body: null };
      if (response.status === 403) {
        const body = await response.clone().json().catch(() => ({}));
        if (await maybeReauth(response, body)) {
          response = await doRequest();
          if (!response) return { response: null, body: null };
        } else {
          return { response, body };
        }
      }
      return { response, body: null };
    }

    async function refresh() {
      try {
        const r = await deps.api(`${API}/status`, { cache: 'no-store' });
        if (!r?.ok) return status;
        status = await r.json();
        drawStatus();
        return status;
      } catch {
        return status;
      }
    }

    async function handleDownload(event) {
      event?.preventDefault();
      const passEl = byId('backup-dl-pass');
      const confirmEl = byId('backup-dl-confirm');
      const check = validatePassphrasePair(passEl?.value, confirmEl?.value);
      if (!check.ok || busyDownload) return;

      const passphrase = passEl.value;
      busyDownload = true;
      setInlineMessage('backup-dl-msg', '');
      syncDownloadState();

      try {
        const { response, body: preBody } = await requestWithReauth(() => deps.api(`${API}/download`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passphrase }),
        }));
        if (!response) {
          setInlineMessage('backup-dl-msg', NO_ANSWER, 'error');
          return;
        }
        if (!response.ok) {
          const data = preBody || await response.json().catch(() => ({}));
          setInlineMessage('backup-dl-msg', data.error || `HTTP ${response.status}`, 'error');
          return;
        }
        const blob = await response.blob();
        const filename = parseDownloadFilename(response.headers?.get('Content-Disposition'));
        deps.saveBlob(blob, filename);
        if (passEl) passEl.value = '';
        if (confirmEl) confirmEl.value = '';
        setInlineMessage('backup-dl-msg', `已下载 ${filename} (${formatBytes(blob.size)})。`, 'ok');
        deps.toast?.(`已下载 ${filename}`, 'ok');
      } catch {
        setInlineMessage('backup-dl-msg', NO_ANSWER, 'error');
      } finally {
        busyDownload = false;
        syncDownloadState();
      }
    }

    function buildRestoreForm(file, passphrase) {
      const form = new deps.FormData();
      form.append('file', file, file.name);
      form.append('passphrase', passphrase);
      return form;
    }

    async function handleInspect(event) {
      event?.preventDefault();
      const passEl = byId('backup-restore-pass');
      const passphrase = passEl?.value ?? '';
      if (!selectedFile || !passphrase || busyPreview) return;

      busyPreview = true;
      preview = null;
      drawPreview();
      setInlineMessage('backup-restore-msg', '');
      syncRestorePickerState();

      try {
        const { response, body: preBody } = await requestWithReauth(() => deps.api(`${API}/restore/preview`, {
          method: 'POST',
          body: buildRestoreForm(selectedFile, passphrase),
        }));
        if (!response) {
          setInlineMessage('backup-restore-msg', NO_ANSWER, 'error');
          return;
        }
        const data = preBody || await response.json().catch(() => ({}));
        if (!response.ok) {
          setInlineMessage('backup-restore-msg', data.error || `HTTP ${response.status}`, 'error');
          return;
        }
        preview = data;
        drawPreview();
      } catch {
        setInlineMessage('backup-restore-msg', NO_ANSWER, 'error');
      } finally {
        busyPreview = false;
        syncRestorePickerState();
      }
    }

    async function handleStage() {
      const passEl = byId('backup-restore-pass');
      const passphrase = passEl?.value ?? '';
      if (!selectedFile || !passphrase || busyStage) return;

      if (status?.stagedRestore && typeof deps.confirm === 'function') {
        const ok = await deps.confirm(
          "替换已暂存的恢复？",
          "另一个备份已准备好用于下次重新启动。换成这个？",
          "替换已暂存的恢复",
          false
        );
        if (!ok) return;
      }

      busyStage = true;
      setInlineMessage('backup-restore-msg', '');
      drawPreview();

      try {
        const { response, body: preBody } = await requestWithReauth(() => deps.api(`${API}/restore/stage`, {
          method: 'POST',
          body: buildRestoreForm(selectedFile, passphrase),
        }));
        if (!response) {
          setInlineMessage('backup-restore-msg', NO_ANSWER, 'error');
          return;
        }
        const data = preBody || await response.json().catch(() => ({}));
        if (!response.ok) {
          setInlineMessage('backup-restore-msg', data.error || `HTTP ${response.status}`, 'error');
          return;
        }
        preview = null;
        if (passEl) passEl.value = '';
        setInlineMessage('backup-restore-msg', "恢复上演。当你准备好应用它时，重新启动 Soulcold。", 'ok');
        deps.toast?.("恢复已暂存，将在下次重启后应用。", 'ok');
        await refresh();
      } catch {
        setInlineMessage('backup-restore-msg', NO_ANSWER, 'error');
      } finally {
        busyStage = false;
        syncRestorePickerState();
        drawPreview();
      }
    }

    async function handleCancelStaged() {
      try {
        const r = await deps.api(`${API}/restore/cancel`, { method: 'POST' });
        const data = r ? await r.json().catch(() => ({})) : {};
        if (!r?.ok) {
          deps.toast?.(data.error || NO_ANSWER, 'error');
          return;
        }
        deps.toast?.("暂存的恢复已取消。", 'ok');
        await refresh();
      } catch {
        deps.toast?.(NO_ANSWER, 'error');
      }
    }

    async function handleDismissNotice() {
      try {
        const r = await deps.api(`${API}/dismiss-notice`, { method: 'POST' });
        if (!r?.ok) {
          deps.toast?.(NO_ANSWER, 'error');
          return;
        }
        await refresh();
      } catch {
        deps.toast?.(NO_ANSWER, 'error');
      }
    }

    async function handleTakeSnapshot() {
      if (busySnapshot) return;
      busySnapshot = true;
      setInlineMessage('backup-snapshot-msg', '');
      drawStatus();
      try {
        const r = await deps.api(`${API}/snapshot`, { method: 'POST' });
        const data = r ? await r.json().catch(() => ({})) : {};
        if (!r?.ok) {
          setInlineMessage('backup-snapshot-msg', data.error || NO_ANSWER, 'error');
          return;
        }
        const snap = data.snapshot;
        setInlineMessage(
          'backup-snapshot-msg',
          snap ? `已保存快照 ${snap.id} (${formatBytes(snap.totalBytes)})。` : "快照已保存。",
          'ok'
        );
        deps.toast?.("已保存数据库快照。", 'ok');
        await refresh();
      } catch {
        setInlineMessage('backup-snapshot-msg', NO_ANSWER, 'error');
      } finally {
        busySnapshot = false;
        drawStatus();
      }
    }

    function wireSecretToggle(toggleId, inputId) {
      const btn = byId(toggleId);
      const input = byId(inputId);
      if (!btn || !input) return;
      btn.addEventListener('click', () => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        btn.textContent = showing ? '显示' : '隐藏';
        btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
      });
    }

    function setFile(file) {
      selectedFile = file || null;
      preview = null;
      setInlineMessage('backup-restore-msg', '');
      syncRestorePickerState();
      drawPreview();
    }

    // Wire events once.
    wireSecretToggle('backup-dl-pass-toggle', 'backup-dl-pass');
    wireSecretToggle('backup-dl-confirm-toggle', 'backup-dl-confirm');
    wireSecretToggle('backup-restore-pass-toggle', 'backup-restore-pass');

    byId('backup-dl-pass')?.addEventListener('input', () => {
      setInlineMessage('backup-dl-msg', '');
      syncDownloadState();
    });
    byId('backup-dl-confirm')?.addEventListener('input', () => {
      setInlineMessage('backup-dl-msg', '');
      syncDownloadState();
    });
    byId('backup-download-form')?.addEventListener('submit', handleDownload);

    const fileInput = byId('backup-file-input');
    const fileZone = byId('backup-file-zone');
    fileInput?.addEventListener('change', () => setFile(fileInput.files?.[0] || null));
    fileZone?.addEventListener('dragover', e => {
      e.preventDefault();
      fileZone.classList.add('is-dragover');
    });
    fileZone?.addEventListener('dragleave', () => fileZone.classList.remove('is-dragover'));
    fileZone?.addEventListener('drop', e => {
      e.preventDefault();
      fileZone.classList.remove('is-dragover');
      const dropped = e.dataTransfer?.files?.[0];
      if (dropped) setFile(dropped);
    });
    byId('backup-file-clear')?.addEventListener('click', () => {
      if (fileInput) fileInput.value = '';
      setFile(null);
    });
    byId('backup-restore-pass')?.addEventListener('input', () => {
      setInlineMessage('backup-restore-msg', '');
      syncRestorePickerState();
    });
    byId('backup-restore-form')?.addEventListener('submit', handleInspect);

    byId('backup-snapshot-now')?.addEventListener('click', handleTakeSnapshot);
    byId('backup-refresh')?.addEventListener('click', () => refresh());

    const pane = doc.querySelector('section[data-pane="backup"]');
    pane?.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-backup-action]');
      if (!btn) return;
      const action = btn.dataset.backupAction;
      if (action === 'stage-restore') handleStage();
      else if (action === 'clear-preview') { preview = null; drawPreview(); }
      else if (action === 'cancel-staged') handleCancelStaged();
      else if (action === 'dismiss-notice') handleDismissNotice();
      else if (action === 'restart-to-apply') deps.triggerRestart?.();
    });

    const globalBanner = byId('backup-global-banner');
    globalBanner?.addEventListener('click', event => {
      const btn = event.target.closest?.('[data-backup-global]');
      if (!btn) return;
      if (btn.dataset.backupGlobal === 'restart') deps.triggerRestart?.();
      else if (btn.dataset.backupGlobal === 'dismiss') handleDismissNotice();
    });

    syncDownloadState();
    syncRestorePickerState();

    return {
      refresh,
      syncGlobalBanner: updateBadgeAndGlobal,
      handleDownload,
      handleInspect,
      handleStage,
      handleCancelStaged,
      handleDismissNotice,
      handleTakeSnapshot,
      setFile,
      getState: () => ({ status, preview, selectedFile }),
    };
  }

  root.OctoBackup = {
    esc,
    formatBytes,
    formatUtc,
    reasonLabel,
    parseDownloadFilename,
    validatePassphrasePair,
    renderBanners,
    renderGlobalBanner,
    renderPreview,
    renderSnapshots,
    badgeText,
    mount,
  };
})(typeof window !== 'undefined' ? window : globalThis);
