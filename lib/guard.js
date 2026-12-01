/* notme — per-navigation admission, with no browser-session main-page allowlist. */
(function () {
  'use strict';
  const root = typeof self !== 'undefined' ? self : globalThis;
  const Network = root.NotmeNetwork;
  const PREFIX = 'NOTME_GUARD_';
  const PROBE_ID = 20000;
  const ENTRY_PRIORITY = 2000;
  const RESOURCE_PRIORITY = 2000;
  const PROFILE_PRIORITY = 3000;
  const ALLOW_AGE_MS = 60000;
  const QUICK_CONFIRM_MS = 15000;
  const VISIT_AGE_MS = 24 * 60 * 60 * 1000;
  const SUPERSEDED = { superseded: true };
  let data;
  let queue = Promise.resolve();
  const running = new Map();
  const confirmations = new Map();

  const initialized = chrome.storage.session.get('guard').then(async saved => {
    data = saved.guard || { tabs: {}, nextId: 20100 };
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    // Pending admission rules must never survive a worker restart.
    for (const tab of Object.values(data.tabs)) {
      tab.entryId = null;
      if (tab.phase === 'admitting') tab.phase = 'checking';
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: rules.filter(rule => rule.id >= PROBE_ID).map(rule => rule.id),
      addRules: [{
        id: PROBE_ID, priority: ENTRY_PRIORITY,
        action: { type: 'allow' },
        condition: { initiatorDomains: [chrome.runtime.id], requestDomains: Network.ROOT_DOMAINS,
          regexFilter: '^https://[^/]+/cdn-cgi/trace(?:\\?.*)?$', resourceTypes: ['xmlhttprequest'], requestMethods: ['get'] },
      }, ...Object.values(data.blockNotices || {}).flatMap(notice => notice.rules || []), ...Object.entries(data.tabs).flatMap(([id, tab]) => tab.phase === 'active' ? resourceRules(Number(id), tab) : [])],
    });
  });

  function enqueue(task) {
    const work = queue.then(() => initialized).then(task);
    queue = work.catch(error => console.error('notme gate:', error));
    return work;
  }

  function update(task) {
    return enqueue(async () => {
      const value = await task();
      await chrome.storage.session.set({ guard: data });
      return value;
    });
  }

  chrome.declarativeNetRequest.onRuleMatchedDebug?.addListener(info => {
    if (info.rule.rulesetId !== 'navigation_guard' || ![1, 3].includes(info.rule.ruleId) || info.request.tabId < 0) return;
    void update(async () => {
      const tabId = info.request.tabId;
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url?.startsWith('http') || Network.protectedHost(tab.url)) return;
      data.blockNotices ||= {};
      const source = new URL(tab.url).hostname;
      const destination = new URL(info.request.url).hostname;
      const prior = data.blockNotices[tabId];
      const notice = prior && typeof prior === 'object' ? prior :
        { id: crypto.randomUUID(), url: tab.url, source, destinations: [], rules: [] };
      data.blockNotices[tabId] = notice;
      if (notice.destinations.includes(destination)) return;
      notice.destinations.push(destination);
      const message = source + ' 向 ' + destination + ' 的请求已被 notme 拦截，检测结果可能显示不可访问。点击通知或扩展图标审核，可临时允许本页请求；之后请回原页面重试。';
      await chrome.action.setBadgeText({ tabId, text: '!' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b45309' });
      await chrome.action.setTitle({ tabId, title: message });
      await chrome.notifications.create('notme-block-' + tabId, { type: 'basic', iconUrl: 'icons/icon128.png',
        title: 'notme 已拦截网站请求', message }).catch(() => {});
    }).catch(() => {});
  });

  async function openReview(tabId) {
    await initialized; await queue;
    if (!data.blockNotices?.[tabId]?.destinations?.length) return false;
    await chrome.tabs.create({ url: chrome.runtime.getURL('review.html') + '?tab=' + tabId });
    return true;
  }
  chrome.notifications.onClicked.addListener(id => {
    if (id.startsWith('notme-block-')) void openReview(Number(id.slice('notme-block-'.length)));
  });
  async function clearReview(tabId) {
    const notice = data.blockNotices?.[tabId];
    if (notice?.rules?.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: notice.rules.map(rule => rule.id) });
    if (data.blockNotices) delete data.blockNotices[tabId];
  }

  function profileRequestHeaders(profile) {
    const headers = [
      ...(profile.langEnabled ? [{ header: 'accept-language', operation: 'set', value: profile.acceptLanguage }] : []),
      ...(profile.identityEnabled ? NotmeIdentity.requestHeaders(profile.identityProfile ?? root.notmeGuardIdentity()) : []),
    ];
    if (profile.dntMode === 'on') headers.push({ header: 'dnt', operation: 'set', value: '1' });
    if (profile.dntMode === 'off') headers.push({ header: 'dnt', operation: 'remove' });
    return headers;
  }

  function resourceRules(tabId, tab, requestHeaders) {
    if (!tab.resourceId || !tab.override) return [];
    const headers = requestHeaders ?? profileRequestHeaders(tab.override);
    return [{
      id: tab.resourceId, priority: RESOURCE_PRIORITY, action: { type: 'allow' },
      condition: { tabIds: [tabId], excludedResourceTypes: ['main_frame'] },
    }, ...(headers.length ? [{
      id: tab.headerId, priority: PROFILE_PRIORITY,
      action: { type: 'modifyHeaders', requestHeaders: headers },
      condition: { tabIds: [tabId], ...(Network.verificationHost(tab.target)
        ? { regexFilter: Network.hostFilter(Network.verificationHost(tab.target)) }
        : { requestDomains: Network.ROOT_DOMAINS }), resourceTypes: [
        'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest',
        'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other',
      ] },
    }] : [])];
  }

  function ruleIds(tab) { return [tab?.entryId, tab?.resourceId, tab?.headerId].filter(Boolean); }

  function snapshot(tab) {
    return tab ? { target: tab.target, host: Network.protectedHost(tab.target), report: tab.report || null,
      phase: tab.phase, navigationId: tab.navigationId, selection: tab.selection || null, override: tab.override || null } : null;
  }

  chrome.webNavigation.onBeforeNavigate.addListener(details => {
    if (details.frameId !== 0) return;
    const host = Network.protectedHost(details.url);
    void update(async () => {
      await clearReview(details.tabId);
      await chrome.action.setBadgeText({ tabId: details.tabId, text: '' });
      await chrome.action.setTitle({ tabId: details.tabId, title: 'notme' });
      confirmations.delete(details.tabId);
      const old = data.tabs[details.tabId];
      if (host && old?.phase === 'admitting' && host === Network.protectedHost(old.target)) return;
      if (old && ruleIds(old).length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds(old) });
      if (!host) {
        if (!details.url.startsWith(chrome.runtime.getURL('gate.html'))) delete data.tabs[details.tabId];
        else if (old) { old.phase = 'checking'; old.entryId = old.resourceId = old.headerId = null; }
        return;
      }
      const reusable = old?.phase === 'active' && host === Network.protectedHost(old.target)
        && Date.now() - old.confirmedAt < VISIT_AGE_MS;
      data.tabs[details.tabId] = { ...(reusable ? { report: old.report, override: old.override, selection: old.selection,
        settingsFingerprint: old.settingsFingerprint, reuseFingerprint: old.reuseFingerprint, confirmedAt: old.confirmedAt } : {}),
        target: details.url, phase: 'checking', navigationId: crypto.randomUUID() };
      await chrome.browsingData.remove({ origins: [new URL(details.url).origin] }, { serviceWorkers: true, cacheStorage: true });
    });
  });

  chrome.webNavigation.onCommitted.addListener(details => {
    if (details.frameId !== 0 || !Network.protectedHost(details.url)) return;
    void update(async () => {
      const tab = data.tabs[details.tabId];
      if (tab?.phase === 'admitting' && tab.entryId) {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tab.entryId] });
        tab.entryId = null;
        tab.phase = 'active';
      } else if (tab?.phase === 'checking') {
        await chrome.tabs.update(details.tabId, { url: chrome.runtime.getURL('gate.html') + '#target=' + encodeURIComponent(tab.target) });
      }
    });
  });

  chrome.webNavigation.onErrorOccurred.addListener(details => {
    if (details.frameId !== 0 || !Network.protectedHost(details.url)) return;
    void update(async () => {
      const tab = data.tabs[details.tabId];
      if (tab?.phase === 'checking' && tab.target === details.url) {
        await chrome.tabs.update(details.tabId, { url: chrome.runtime.getURL('gate.html') + '#target=' + encodeURIComponent(tab.target) });
      }
    });
  });

  chrome.tabs.onRemoved.addListener(tabId => { void update(async () => {
    const tab = data.tabs[tabId];
    if (ruleIds(tab).length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds(tab) });
    confirmations.delete(tabId);
    delete data.tabs[tabId];
    await clearReview(tabId);
  }); });

  async function inspectNetwork(target, settings, selection) {
    const observations = [];
    const ipv6Observations = [];
    const observe = source => location => {
      const ip = Network.normalizeIP(location.ip);
      if (ip) observations.push({ ip, countryCode: location.countryCode,
        source: `${source}（${location.provider || '地理查询服务'}）` });
    };
    const networkSettings = { ...Network.DEFAULT_SETTINGS,
      latencyWarnMs: settings.networkWarnMs || Network.DEFAULT_SETTINGS.latencyWarnMs };
    const verification = Network.verificationHost(target);
    const host = Network.protectedHost(target);
    const locationTask = root.IPLoc.getIPLocation(settings.ipToken, observe('第三方查 IP 服务'));
    const targetTask = Network.probeHost(verification ? 'claude.ai' : host, networkSettings);
    const ipv6Task = Network.probeIPv6(networkSettings).then(async result => {
      if (result.ip) {
        const location = await root.IPLoc.getCountryForIP(result.ip, settings.ipToken, item => ipv6Observations.push(item));
        result.countryCode = location?.countryCode || null;
      }
      return result;
    });
    const preparedTask = targetTask.then(network => root.notmePrepareEnvironment(network, settings, selection,
      observe('目标 IP 地区查询，第三方参考')));
    const [reference, thirdPartyHTTP3, , prepared, ipv6] = await Promise.all([
      targetTask, Network.probeThirdPartyHTTP3(networkSettings), locationTask, preparedTask, ipv6Task,
    ]);
    let network = Network.withThirdPartyHTTP3(reference, thirdPartyHTTP3);
    network = Network.applyExitPolicy(network, observations);
    network = Network.withIPv6(network, ipv6, ipv6Observations);
    return { override: prepared.override,
      report: { ...network, id: crypto.randomUUID(), diagnosticsComplete: false, profileReady: Boolean(prepared.override), ready: false,
        checks: [...network.checks, ...prepared.checks], environmentChecks: prepared.checks,
        checkedAt: Date.now() } };
  }

  async function inspectUDP(report, udp, settings) {
    if (!udp) throw new Error('请完成 UDP 出口检查');
    const observations = [];
    const ips = [...new Set((udp.ips || []).map(root.NotmeUDP.normalizeIP).filter(Boolean))];
    const regions = await Promise.all(ips.map(async ip => {
      const location = await root.IPLoc.getCountryForIP(ip, settings.ipToken, item => observations.push({
        ip: item.ip, countryCode: item.countryCode, source: `第三方 STUN 出口地区查询（${item.provider}）` }));
      observations.push({ ip, countryCode: location?.countryCode, source: '第三方 Cloudflare UDP / STUN 出口' });
      return { ip, countryCode: location?.countryCode || null };
    }));
    const checked = Network.applyExitPolicy({ ...report, udp: { ...udp, regions },
      checks: [...report.checks.filter(item => item.name !== 'UDP / STUN'), root.NotmeUDP.assess({ ...udp, regions }, report.trace?.ip)] }, observations);
    return { ...checked, diagnosticsComplete: true,
      ready: checked.status === 'ok' && checked.profileReady, checkedAt: Date.now() };
  }

  async function recordExit(tab, report) {
    const ip = Network.normalizeIP(report.trace?.ip);
    if (!ip) return;
    const host = report.host;
    const { targetExitRecords = {} } = await chrome.storage.local.get('targetExitRecords');
    const saved = targetExitRecords[host];
    const history = Array.isArray(saved) ? saved : saved ? [saved] : [];
    if (!Object.hasOwn(tab, 'previousExit')) tab.previousExit = history[0] || null;
    const current = { ip, checkedAt: report.checkedAt, visitId: tab.navigationId };
    report.exitRecord = { previous: tab.previousExit, current,
      changed: Boolean(tab.previousExit && tab.previousExit.ip !== ip) };
    targetExitRecords[host] = [current, ...history.filter(item => item.visitId !== tab.navigationId)].slice(0, 10);
    report.exitRecord.history = targetExitRecords[host].map(({ ip, checkedAt }) => ({ ip, checkedAt }));
    await chrome.storage.local.set({ targetExitRecords });
  }

  function isCurrentCheck(tabId, job) {
    return data.tabs[tabId] === job.tab && job.tab.phase === 'checking' && running.get(tabId) === job;
  }

  async function finishCheck(tabId, job) {
    const { tab, settings, selection } = job;
    try {
      if (!isCurrentCheck(tabId, job)) return SUPERSEDED;
      const prepared = await inspectNetwork(tab.target, settings, selection);
      return await update(async () => {
        if (!isCurrentCheck(tabId, job)) return SUPERSEDED;
        await recordExit(tab, prepared.report);
        tab.report = prepared.report;
        tab.override = prepared.override;
        tab.selection = selection;
        tab.settingsFingerprint = root.NotmeEnvironment.settingsFingerprint(settings);
        return snapshot(tab);
      });
    } catch (error) {
      if (!isCurrentCheck(tabId, job)) return SUPERSEDED;
      throw error;
    } finally {
      if (running.get(tabId) === job) running.delete(tabId);
    }
  }

  async function check(tabId, navigationId, requestedSelection) {
    const job = await update(async () => {
      const tab = data.tabs[tabId];
      if (tab?.phase !== 'checking' || tab.navigationId !== navigationId) return null;
      const settings = await root.notmeGuardSettings();
      const selection = root.NotmeEnvironment.normalizeSelection(requestedSelection, settings);
      const key = JSON.stringify(selection) + root.NotmeEnvironment.settingsFingerprint(settings);
      const previous = running.get(tabId);
      if (previous?.tab === tab && previous.key === key) return previous;
      confirmations.delete(tabId);
      delete tab.confirmedAt;
      tab.report = null;
      tab.override = null;
      const current = { tab, key, settings, selection };
      running.set(tabId, current);
      return current;
    });
    if (!job) return SUPERSEDED;
    job.work ??= finishCheck(tabId, job);
    return job.work;
  }

  async function prepareConfirmation(tabId, navigationId, selection) {
    const tab = data.tabs[tabId];
    const settings = await root.notmeGuardSettings();
    if (tab && tab.settingsFingerprint !== root.NotmeEnvironment.settingsFingerprint(settings)) throw new Error('notme 设置已变化，请重新检查并确认');
    if (!tab?.report?.ready || tab.phase !== 'checking' || tab.navigationId !== navigationId
      || tab.settingsFingerprint !== root.NotmeEnvironment.settingsFingerprint(settings)
      || !root.NotmeEnvironment.sameSelection(root.NotmeEnvironment.normalizeSelection(selection, settings), tab.selection)) {
      throw new Error('环境检查已失效，请重新检查');
    }
    const reportId = tab.report.id;
    const token = crypto.randomUUID();
    confirmations.set(tabId, { token });
    const fresh = await inspectNetwork(tab.target, settings, tab.selection);
    return update(() => {
      if (confirmations.get(tabId)?.token !== token || data.tabs[tabId]?.navigationId !== navigationId
        || tab.report?.id !== reportId || tab.phase !== 'checking') throw new Error('这次复查已失效，请重新检查');
      confirmations.set(tabId, { token, navigationId, reportId, fresh, createdAt: Date.now() });
      return token;
    });
  }

  async function confirm(tabId, navigationId, requestedSelection, udp, token) {
    await initialized;
    await queue;
    const tab = data.tabs[tabId];
    if (!tab || tab.navigationId !== navigationId || tab.phase !== 'checking') throw new Error('这次检查已失效，请重新检查');
    if (!tab.report?.ready || !tab.report.diagnosticsComplete || !tab.override) throw new Error('环境检查未通过，不能访问正式页面');
    const reportId = tab.report.id;
    if (!root.NotmeEnvironment.sameSelection(root.NotmeEnvironment.normalizeSelection(requestedSelection, await root.notmeGuardSettings()), tab.selection)) {
      throw new Error('环境选择已改变，请重新检查并确认');
    }
    async function verifyEnvironment() {
      const settings = await root.notmeGuardSettings();
      if (root.NotmeEnvironment.settingsFingerprint(settings) !== tab.settingsFingerprint) {
        await update(() => { tab.report.ready = false; });
        throw new Error('notme 设置已变化，请重新检查并确认');
      }
      return settings;
    }
    const settings = await verifyEnvironment();
    let fresh = { report: tab.report, override: tab.override };
    if (token) {
      const pending = confirmations.get(tabId);
      confirmations.delete(tabId);
      if (!pending?.fresh || pending.token !== token || pending.navigationId !== navigationId
        || pending.reportId !== reportId || Date.now() - pending.createdAt > ALLOW_AGE_MS) {
        throw new Error('这次复查已失效，请重新检查');
      }
      fresh = pending.fresh;
      fresh.report = await inspectUDP(fresh.report, udp, settings);
      await update(async () => {
        if (data.tabs[tabId]?.navigationId !== navigationId || tab.report?.id !== reportId || tab.phase !== 'checking') {
          throw new Error('这次检查已失效，请重新检查');
        }
        await recordExit(tab, fresh.report);
        tab.report = fresh.report; tab.override = fresh.override;
      });
      if (!fresh.report.ready) throw new Error(fresh.report.regionBlocked
        ? '检测到中国大陆 / 香港出口，禁止访问；请重新检查' : '网络或所选环境检查未通过，请重新检查');
    } else if (Date.now() - tab.report.checkedAt > QUICK_CONFIRM_MS) {
      return { recheck: true };
    }
    await verifyEnvironment();
    return admit(tabId, tab, fresh.report.id, false);
  }
  function reuseFingerprint(settings) {
    return root.NotmeEnvironment.settingsFingerprint(settings) + JSON.stringify(root.NotmeEnvironment.defaultSelection(settings));
  }
  async function refreshFingerprintSeed() {
    const fingerprintSeed = crypto.randomUUID();
    await chrome.storage.local.set({ fingerprintSeed });
    return fingerprintSeed;
  }
  async function fingerprintSeedFor(host) {
    const saved = await chrome.storage.local.get('fingerprintSeed');
    const seed = saved.fingerprintSeed ?? await refreshFingerprintSeed();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${seed} ${host}`));
    return new DataView(digest).getUint32(0);
  }
  async function admit(tabId, tab, reportId, reuse) {
    const profile = await update(async () => {
      if (data.tabs[tabId] !== tab || tab.report?.id !== reportId || tab.phase !== 'checking') throw new Error('这次检查已失效，请重新检查');
      const host = Network.protectedHost(tab.target);
      const override = tab.override;
      const profile = root.NotmeEnvironment.usesFingerprintSeed(override)
        ? { ...override, fingerprintSeed: await fingerprintSeedFor(host) } : override;
      const requestHeaders = profileRequestHeaders(profile);
      const ids = {
        entryId: data.nextId++,
        resourceId: data.nextId++,
        headerId: requestHeaders.length ? data.nextId++ : null,
      };
      const entry = {
        id: ids.entryId, priority: ENTRY_PRIORITY, action: { type: 'allow' },
        condition: { tabIds: [tabId], initiatorDomains: [chrome.runtime.id],
          regexFilter: Network.hostFilter(host), resourceTypes: ['main_frame'], requestMethods: ['get'] },
      };
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: [entry, ...resourceRules(tabId, { ...tab, ...ids }, requestHeaders)] });
      if (!reuse) {
        try {
          const saved = await root.notmeSaveGuardDefaults(tab.selection);
          tab.confirmedAt = Date.now();
          tab.reuseFingerprint = reuseFingerprint(saved);
        } catch (error) {
          await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds(ids) });
          throw error;
        }
      }
      Object.assign(tab, ids);
      tab.override = profile;
      tab.phase = 'admitting';
      return profile;
    });
    const destination = new URL(tab.target);
    const payload = { hash: destination.hash, profile, identity: profile.identityProfile ?? root.notmeGuardIdentity() };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    destination.hash = '__notme_entry=' + btoa(String.fromCharCode(...bytes));
    return destination.href;
  }

  function handles(message) { return Boolean(message?.type?.startsWith(PREFIX)); }
  async function message(request, sender) {
    await initialized;
    await queue;
    if (sender.id !== chrome.runtime.id) throw new Error('消息来源无效');
    if (request.type === PREFIX + 'PROFILE') return data.tabs[sender.tab?.id]?.override || null;
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('操作只能从 notme 检查页执行');
    const tabId = request.tabId;
    switch (request.type) {
      case PREFIX + 'RESET_FINGERPRINT':
        await enqueue(refreshFingerprintSeed);
        return true;
      case PREFIX + 'REUSE': {
        const tab = data.tabs[tabId];
        const settings = await root.notmeGuardSettings();
        if (!tab || tab.phase !== 'checking' || !tab.report?.ready || !tab.override
          || !tab.confirmedAt || Date.now() - tab.confirmedAt >= VISIT_AGE_MS
          || tab.reuseFingerprint !== reuseFingerprint(settings)) return null;
        return admit(tabId, tab, tab.report.id, true);
      }
      case PREFIX + 'REVIEW': {
        const notice = data.blockNotices?.[tabId];
        return notice?.destinations ? { id: notice.id, source: notice.source, origin: new URL(notice.url).origin + '/*', destinations: notice.destinations } : null;
      }
      case PREFIX + 'CHECK_REQUESTS': {
        const notice = data.blockNotices?.[tabId];
        const current = await chrome.tabs.get(tabId);
        if (!notice || notice.id !== request.reviewId || current.url !== notice.url) throw new Error('原页面已变化，请重新打开审核页');
        const destinations = request.destinations;
        if (!Array.isArray(destinations) || !destinations.length || destinations.some(host => !notice.destinations.includes(host))) throw new Error('待审核目标无效');
        const selection = { enabled: false, geoMode: 'blocked', tzEnabled: false, langEnabled: request.langEnabled !== false,
          identityEnabled: request.identityEnabled !== false, fontEnabled: false, workerEnabled: false, webrtcProtect: false };
        const settings = await root.notmeGuardSettings();
        const token = crypto.randomUUID();
        await update(async () => {
          const filters = destinations.map(host => Network.hostFilter(host));
          const removed = notice.rules.filter(rule => filters.includes(rule.condition.regexFilter));
          if (removed.length) await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: removed.map(rule => rule.id)});
          notice.rules = notice.rules.filter(rule => !filters.includes(rule.condition.regexFilter));
          notice.checked = { token };
        });
        const profiles = await Promise.all(destinations.map(async host => {
          const prepared = await inspectNetwork('https://' + host + '/', settings, selection);
          const report = await inspectUDP(prepared.report, request.udp, settings);
          return { host, override: prepared.override, report };
        }));
        return update(async () => {
          if (data.blockNotices?.[tabId] !== notice || notice.checked?.token !== token) throw new Error('页面或审核选择已变化，请重新检查');
          if (reuseFingerprint(await root.notmeGuardSettings()) !== reuseFingerprint(settings)) throw new Error('设置已变化，请重新检查');
          const ready = profiles.every(item => item.report.ready && item.report.environmentChecks.every(check => check.status === 'ok'));
          notice.checked = { token, profiles, ready, settingsFingerprint: reuseFingerprint(settings), checkedAt: Date.now() };
          return { token, ready, results: profiles.map(({host, report, override}) => ({host, ip: report.trace?.ip,
            language: selection.langEnabled ? override?.acceptLanguage : '系统默认', identity: selection.identityEnabled ? 'Chrome 标识' : '系统默认',
            errors: report.checks.filter(check => check.status === 'fail').map(check => check.detail) })) };
        });
      }
      case PREFIX + 'ALLOW_REQUESTS': return update(async () => {
        const notice = data.blockNotices?.[tabId];
        const current = await chrome.tabs.get(tabId);
        if (!notice || notice.id !== request.reviewId || current.url !== notice.url) throw new Error('原页面已变化，请回到原页面重新发起请求');
        const checked = notice.checked;
        if (!checked?.ready || checked.token !== request.token || Date.now() - checked.checkedAt > QUICK_CONFIRM_MS
          || checked.settingsFingerprint !== reuseFingerprint(await root.notmeGuardSettings())) throw new Error('检查已失效，请点击重新检查');
        if (checked.profiles.some(item => item.override.langEnabled || item.override.identityEnabled)
          && !await chrome.permissions.contains({origins: [new URL(notice.url).origin + '/*']})) throw new Error('请允许来源网站权限，才能修改请求头');
        const added = checked.profiles.flatMap(({host, override}) => {
          const condition = { tabIds: [tabId], initiatorDomains: [notice.source], regexFilter: Network.hostFilter(host), excludedResourceTypes: ['main_frame'] };
          const headers = [
            ...(override.langEnabled ? [{header: 'accept-language', operation: 'set', value: override.acceptLanguage}] : []),
            ...(override.identityEnabled ? NotmeIdentity.requestHeaders(root.notmeGuardIdentity()) : []),
          ];
          return [{id: data.nextId++, priority: RESOURCE_PRIORITY, action: {type: 'allow'}, condition},
            ...(headers.length ? [{id: data.nextId++, priority: PROFILE_PRIORITY, action: {type: 'modifyHeaders', requestHeaders: headers}, condition}] : [])];
        });
        const hosts = new Set(checked.profiles.map(item => Network.hostFilter(item.host)));
        const removed = notice.rules.filter(rule => hosts.has(rule.condition.regexFilter));
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: removed.map(rule => rule.id), addRules: added });
        notice.rules = [...notice.rules.filter(rule => !hosts.has(rule.condition.regexFilter)), ...added];
        delete notice.checked;
        await chrome.action.setBadgeText({ tabId, text: '' });
        await chrome.action.setTitle({ tabId, title: 'notme · 已按审核选择临时放行请求，刷新或离开此页后失效' });
        return true;
      });
      case PREFIX + 'STATE': {
        if (request.target && (!data.tabs[tabId] || data.tabs[tabId].target.split('#')[0] !== request.target.split('#')[0])) {
          const current = await chrome.tabs.get(tabId);
          const gate = new URL(current.url);
          const target = new URLSearchParams(gate.hash.slice(1)).get('target');
          if (gate.origin !== new URL(chrome.runtime.getURL('')).origin || gate.pathname !== '/gate.html'
            || target !== request.target || !Network.protectedHost(target)
            || !['http:', 'https:'].includes(new URL(target).protocol)) throw new Error('恢复网址无效');
          await update(async () => {
            const old = data.tabs[tabId];
            if (ruleIds(old).length) await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: ruleIds(old)});
            confirmations.delete(tabId);
            data.tabs[tabId] = { target, phase: 'checking', navigationId: crypto.randomUUID() };
          });
        }
        const view = snapshot(data.tabs[tabId]);
        return view ? { ...view, defaults: root.NotmeEnvironment.defaultSelection(await root.notmeGuardSettings()) } : null;
      }
      case PREFIX + 'CHECK': return check(tabId, request.navigationId, request.selection);
      case PREFIX + 'UDP': {
        const tab = data.tabs[tabId];
        if (tab?.phase !== 'checking' || !tab.report || tab.report.id !== request.checkId
          || tab.navigationId !== request.navigationId || !root.NotmeEnvironment.sameSelection(tab.selection, request.selection)) return SUPERSEDED;
        const checked = await inspectUDP(tab.report, request.udp, await root.notmeGuardSettings());
        return update(() => {
          if (data.tabs[tabId]?.report?.id !== request.checkId || tab.navigationId !== request.navigationId
            || tab.phase !== 'checking') return SUPERSEDED;
          tab.report = checked;
          return snapshot(tab);
        });
      }
      case PREFIX + 'PREPARE_CONFIRM': return prepareConfirmation(tabId, request.navigationId, request.selection);
      case PREFIX + 'CONFIRM': return confirm(tabId, request.navigationId, request.selection, request.udp, request.token);
      default: throw new Error('未知操作');
    }
  }
  async function recheck(tab) {
    if (!Network.protectedHost(tab.url)) return false;
    await update(async () => {
      const old = data.tabs[tab.id];
      if (ruleIds(old).length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds(old) });
      data.tabs[tab.id] = { target: tab.url, phase: 'checking', navigationId: crypto.randomUUID() };
    });
    await chrome.tabs.update(tab.id, {url: chrome.runtime.getURL('gate.html') + '#target=' + encodeURIComponent(tab.url)});
    return true;
  }
  root.NotmeGuard = { handles, message, openReview, recheck };
})();
