let tabId;
let navigationId;
let defaults;
let settings;
let globalSnapshot;
let settingsOnly = new URLSearchParams(location.search).has('settings');
let busy = false;
let revision = 0;
let preferencesTask = Promise.resolve();
const $ = selector => document.querySelector(selector);
const surfaces = NotmeEnvironment.SURFACES;
const webglFields = NotmeEnvironment.WEBGL_FIELDS;
const visitSelectionKey = 'notme.visitSelection';
const native = { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language, userAgent: navigator.userAgent };
function selection() {
  return { ...Object.fromEntries(surfaces.map(({ key, choices }) => {
    const value = $(`input[name="${key}"]:checked`)?.value;
    return [key, choices ? value : value === 'spoof'];
  })),
    ...Object.fromEntries(webglFields.map(({ key }) => [key, $(`#${key}`).value.trim()])),
    customUserAgent: $('#customUserAgent').value.trim(),
    geoMode: $('input[name="enabled"]:checked')?.value || 'blocked' };
}
function setSelection(values) {
  for (const { key, choices } of surfaces) {
    const value = choices ? values[key]
      : key === 'enabled' ? values.geoMode || (values.enabled ? 'spoof' : 'native') : values[key] ? 'spoof' : 'native';
    $(`input[name="${key}"][value="${value}"]`).checked = true;
  }
  for (const { key } of webglFields) {
    if (typeof values[key] === 'string') $(`#${key}`).value = values[key];
  }
  if (typeof values.customUserAgent === 'string') $('#customUserAgent').value = values.customUserAgent;
}
function showMode() {
  const selected = selection();
  const allNative = surfaces.every(({ key, choices }) => choices ? selected[key] === 'native' : !selected[key])
    && selected.geoMode === 'native';
  const preset = NotmeEnvironment.sameSelection(selected, defaults);
  $('#preset-spoof').setAttribute('aria-pressed', preset);
  $('#preset-native').setAttribute('aria-pressed', allNative);
  $('#mode').textContent = allNative ? '系统默认' : preset ? 'notme 伪装' : '自定义组合';
}
function buildWebGLFields() {
  const fields = document.createElement('div');
  fields.className = 'webgl-settings'; fields.id = 'webgl-settings'; fields.hidden = true;
  for (const { key, label, maxLength } of webglFields) {
    const field = document.createElement('label');
    field.textContent = label;
    const input = document.createElement('input');
    input.id = key; input.type = 'text'; input.maxLength = maxLength; input.spellcheck = false;
    input.addEventListener('input', () => {
      $('#confirm').disabled = true;
      $('#saved').textContent = '';
    });
    input.addEventListener('change', check);
    field.append(input); fields.append(field);
  }
  const read = document.createElement('button');
  read.type = 'button'; read.className = 'secondary'; read.textContent = '填入当前值';
  read.onclick = () => {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    if (!debug) { $('#error').textContent = '当前浏览器没有提供 WebGL 厂商和渲染器。'; return; }
    $('#webglVendor').value = gl.getParameter(debug.UNMASKED_VENDOR_WEBGL);
    $('#webglRenderer').value = gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
    $('#saved').textContent = '';
    check();
  };
  fields.append(read);
  return fields;
}
function buildUserAgentField() {
  const field = document.createElement('div');
  field.className = 'user-agent-setting'; field.id = 'user-agent-setting';
  const label = document.createElement('label');
  label.textContent = 'User-Agent';
  const input = document.createElement('input');
  input.id = 'customUserAgent'; input.type = 'text'; input.spellcheck = false;
  input.maxLength = NotmeIdentity.USER_AGENT_MAX_LENGTH;
  input.placeholder = globalSnapshot.identityProfile.userAgent;
  input.setAttribute('aria-describedby', 'user-agent-hint');
  input.oninput = () => {
    $('#confirm').disabled = true;
    $('#saved').textContent = '';
  };
  input.onchange = check;
  label.append(input);
  const hint = document.createElement('small');
  hint.id = 'user-agent-hint';
  hint.textContent = '留空使用自动值。手动设置时可修改 Chrome 版本。';
  const fill = document.createElement('button');
  fill.type = 'button'; fill.className = 'secondary'; fill.textContent = '填入自动值';
  fill.onclick = () => {
    input.value = globalSnapshot.identityProfile.userAgent;
    $('#saved').textContent = '';
    input.focus();
    check();
  };
  field.append(label, hint, fill);
  return field;
}
function buildChoices() {
  $('#choices').replaceChildren(...surfaces.map(({ key, label, note, onLabel, choices, seeded }) => {
    const row = document.createElement('div'); row.className = 'choice';
    const text = document.createElement('div');
    const title = document.createElement('b'); title.textContent = label;
    const detail = document.createElement('p'); detail.id = `detail-${key}`;
    text.append(title, detail);
    if (key === 'tzEnabled') {
      const field = document.createElement('label'); field.className = 'timezone-setting'; field.id = 'timezone-setting';
      field.textContent = '伪装地区 / 时区';
      const select = document.createElement('select'); select.id = 'manualTz';
      select.add(new Option('自动：跟随出口 IP', ''));
      const regions = new Intl.DisplayNames('zh-CN', { type: 'region' });
      for (const zone of TZData.TZ_ORDER) {
        const name = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, timeZoneName: 'long' })
          .formatToParts().find(part => part.type === 'timeZoneName').value;
        select.add(new Option(`${regions.of(TZData.TZ_PROFILES[zone].cc)} · ${name} (${zone})`, zone));
      }
      if (settings.manualTz && !TZData.TZ_ORDER.includes(settings.manualTz)) select.add(new Option(settings.manualTz, settings.manualTz));
      select.value = settings.manualTz;
      select.onchange = () => updatePreference({ manualTz: select.value }, { refresh: true });
      field.append(select); text.append(field);
    }
    if (key === 'identityEnabled') text.append(buildUserAgentField());
    if (key === 'webglMetadata') text.append(buildWebGLFields());
    if (note) { const small = document.createElement('small'); small.textContent = note; text.append(small); }
    const group = document.createElement('div'); group.className = 'switch-options';
    const options = choices ?? (key === 'enabled' ? [['blocked', '不提供位置'], ['spoof', '伪装'], ['native', '系统默认']]
      : [['spoof', onLabel || '伪装'], ['native', onLabel ? '关闭' : '系统默认']]);
    for (const [value, caption] of options) {
      const option = document.createElement('label');
      const input = document.createElement('input'); input.type = 'radio'; input.name = key; input.value = value;
      input.setAttribute('aria-label', `${label}：${caption}`);
      input.onchange = () => {
        $('#saved').textContent = '';
        if (settingsOnly && seeded) updatePreference({}, { guardDefaultsPatch: { [key]: value === 'spoof' } });
        else check();
      };
      const span = document.createElement('span'); span.textContent = caption;
      option.append(input, span); group.append(option);
    }
    row.append(text, group); return row;
  }));
}
function showChoices(profile) {
  const selected = selection();
  const original = {
    enabled: '使用系统定位与浏览器位置权限', tzEnabled: native.timezone, langEnabled: native.language,
    identityEnabled: native.userAgent, fontEnabled: '使用系统字体',
    workerEnabled: '使用原生后台脚本环境', webrtcProtect: '使用浏览器默认策略',
    canvasNoise: '使用原始 Canvas 像素', webglNoise: '使用原始 WebGL 像素',
    rectNoise: '使用原始布局测量值', webglMetadata: '使用浏览器报告的厂商和渲染器',
    audioNoise: '使用原始离线音频样本', mediaDeviceIds: '使用浏览器原有的媒体设备 ID',
    speechVoices: '使用浏览器的完整语音列表',
  };
  const spoofed = {
    enabled: '使用伪装地区附近的位置',
    tzEnabled: profile?.timezone || settings.manualTz || '跟随出口 IP', langEnabled: profile?.locale || '跟随伪装地区',
    identityEnabled: '显示 Chrome，隐藏设备型号', fontEnabled: '隐藏可用于识别地区的中文字体',
    workerEnabled: '后台脚本也使用所选时区与语言', webrtcProtect: '禁用本站的 WebRTC 连接',
    canvasNoise: '对读回或导出的 Canvas 像素使用固定扰动', webglNoise: '对读回或导出的 WebGL 像素使用固定扰动',
    rectNoise: '微调网页读取的布局坐标和尺寸', webglMetadata: '填写厂商和渲染器，建议使用同一设备对应的一组值',
    audioNoise: '轻微扰动离线渲染返回的音频样本', mediaDeviceIds: '为网页可见的媒体设备 ID 生成稳定的替代值',
    speechVoices: '每种语言选取一个可用语音，保留浏览器默认语音',
  };
  const dnt = { on: '向网站发送不跟踪请求', off: '不发送不跟踪请求', native: '跟随浏览器的 Do Not Track 设置' };
  for (const { key } of surfaces) {
    $(`#detail-${key}`).textContent = key === 'dntMode' ? dnt[selected.dntMode] : selected[key] ? spoofed[key] : original[key];
  }
  if (selected.geoMode === 'blocked') $('#detail-enabled').textContent = '拒绝网站定位请求，不查询住宅坐标';
  $('#timezone-setting').hidden = !selected.tzEnabled;
  $('#user-agent-setting').hidden = !selected.identityEnabled;
  $('#webgl-settings').hidden = !selected.webglMetadata;
  showMode();
}
async function api(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (response.error) throw new Error(response.error);
  return response;
}
async function send(type, extra = {}) {
  return (await api({ type: 'NOTME_GUARD_' + type, tabId, ...extra })).value;
}
function showInfo(snapshot, exitSource) {
  const state = snapshot.state || {};
  const profile = snapshot.override || {};
  const source = { overpass: '附近住宅街道', jitter: '附近位置偏移', ipcenter: '出口位置' };
  const values = {
    '出口 IP': state.ip, '出口地区': [state.ipCity, state.ipRegion, state.ipCountry].filter(Boolean).join(' · '),
    '出口来源': exitSource || `第三方查 IP 服务（${state.provider || '地理查询服务'}）；不代表 Anthropic，可能因分流而不同`,
    '网络服务商': state.isp, '伪装地址': state.overrideAddress,
    '位置来源': source[state.overrideSource],
    '更新时间': state.lastUpdated && new Date(state.lastUpdated).toLocaleString('zh-CN'),
  };
  if (profile.lat != null) values['伪装坐标'] = `${profile.lat.toFixed(5)}, ${profile.lon.toFixed(5)}`;
  $('#environment-info').replaceChildren(...Object.entries(values).flatMap(([label, value]) => {
    const term = document.createElement('dt'); term.textContent = label;
    const detail = document.createElement('dd'); detail.textContent = value || '—';
    return [term, detail];
  }));
}
function countryName(code) {
  if (!code) return '地区未确认';
  code = code.toUpperCase();
  if (code === 'CN') return '中国大陆 · CN';
  if (code === 'HK') return '香港 · HK';
  return `${new Intl.DisplayNames('zh-CN', { type: 'region' }).of(code.toUpperCase())} · ${code.toUpperCase()}`;
}
function networkCard(id, title, source, status, badge, exits, fields = [], note = '', empty = '未取得出口 IP') {
  const card = document.createElement('article'); card.id = id; card.className = 'check network-card ' + status;
  const heading = document.createElement('div'); heading.className = 'card-heading';
  const label = document.createElement('b'); label.textContent = title;
  const state = document.createElement('span'); state.className = 'status-badge'; state.textContent = badge;
  heading.append(label, state);
  const origin = document.createElement('p'); origin.className = 'card-source'; origin.textContent = source;
  card.append(heading, origin);
  const unique = [...new Map(exits.map(exit => [`${exit.ip}/${exit.country}/${exit.protocol}`, exit])).values()];
  if (!unique.length) {
    const placeholder = document.createElement('p'); placeholder.className = 'exit-placeholder'; placeholder.textContent = empty; card.append(placeholder);
  }
  for (const exit of unique) {
    const row = document.createElement('div'); row.className = 'endpoint';
    const ip = document.createElement('strong'); ip.className = 'exit-ip'; ip.textContent = exit.ip;
    const region = document.createElement('span'); region.className = 'endpoint-meta'; region.textContent = countryName(exit.country);
    const protocol = document.createElement('span'); protocol.className = 'protocol'; protocol.textContent = exit.protocol?.toUpperCase() || '协议未知';
    row.append(ip, region, protocol); card.append(row);
  }
  if (fields.length) {
    const facts = document.createElement('dl'); facts.className = 'network-fields';
    for (const [name, value] of fields) {
      const field = document.createElement('div'); const term = document.createElement('dt'); term.textContent = name;
      const fact = document.createElement('dd'); fact.textContent = value; field.append(term, fact); facts.append(field);
    }
    card.append(facts);
  }
  if (note) { const detail = document.createElement('p'); detail.className = 'card-note'; detail.textContent = note; card.append(detail); }
  return card;
}
function renderNetwork(view) {
  const report = view.report || {};
  const changed = report.exitRecord?.changed;
  $('#exit-alert').hidden = !changed;
  if (changed) {
    $('#exit-alert-host').textContent = report.host;
    $('#exit-alert-before').textContent = report.exitRecord.previous.ip;
    $('#exit-alert-after').textContent = report.exitRecord.current.ip;
  }
  const probes = report.probes || [];
  const reachable = probes.filter(probe => probe.reachable);
  const average = reachable.length ? Math.round(reachable.reduce((sum, probe) => sum + probe.durationMs, 0) / reachable.length) : null;
  const connection = report.checks?.find(check => check.name === 'HTTP 连通性');
  const targetExits = probes.flatMap(probe => probe.trace ? [probe.trace] : []);
  const host = report.host || new URL(view.target).hostname;
  const targetStatus = report.traceSource ? 'info' : report.networkStatus === 'fail' ? 'fail' : connection?.status || 'info';
  const target = networkCard('target-network', report.traceSource ? '检测站连接' : '目标站出口', host, targetStatus,
    report.traceSource ? '待确认' : targetStatus === 'fail' ? '连接失败' : targetStatus === 'warn' ? '连接提示' : report.trace ? '已获取' : '未验证',
    targetExits, probes.length ? [['平均延迟', average === null ? '—' : average + ' ms'], ['响应', `${reachable.length}/${probes.length}`],
      ['HTTP 状态', [...new Set(reachable.map(probe => probe.status))].join(' / ') || '—']] : [],
    host !== new URL(view.target).hostname ? '检测 Claude 网络出口；确认后进入原检测站。' : connection?.blocking ? connection.detail : '',
    report.traceSource ? '确认后连接' : '未取得出口 IP');
  if (report.exitRecord) {
    const { previous, changed } = report.exitRecord;
    const record = document.createElement('p');
    record.className = changed ? 'exit-change' : 'card-note';
    record.textContent = previous
      ? (changed ? '出口 IP 已变化：' : '出口 IP 与上次相同：') + previous.ip
        + (changed ? ' → ' + report.exitRecord.current.ip : '')
        + '（上次：' + new Date(previous.checkedAt).toLocaleString() + '）'
      : '首次记录此域名的出口 IP。';
    target.append(record);
    const history = document.createElement('details'); history.className = 'exit-history';
    const heading = document.createElement('summary');
    heading.textContent = '最近 ' + report.exitRecord.history.length + ' 次记录'; history.append(heading);
    const list = document.createElement('ol');
    for (const item of report.exitRecord.history) {
      const row = document.createElement('li');
      const address = document.createElement('b'); address.textContent = item.ip;
      const time = document.createElement('time'); time.dateTime = new Date(item.checkedAt).toISOString();
      time.textContent = new Date(item.checkedAt).toLocaleString();
      row.append(address, time); list.append(row);
    }
    history.append(list); target.append(history);
  }
  const thirdParty = report.thirdPartyHTTP3 || {};
  const cloudflareTrace = thirdParty.trace;
  const cloudflareCheck = report.checks?.find(check => check.name === 'HTTP/3 / QUIC（第三方参考）');
  const matches = cloudflareTrace && report.trace && cloudflareTrace.ip === report.trace.ip && cloudflareTrace.country === report.trace.country;
  const comparison = cloudflareTrace && report.trace ? `与${report.traceSource ? '参考' : '目标站'}出口${matches ? '相同' : '不同'}` : '';
  const cloudflare = networkCard('cloudflare-network', '测试站出口', thirdParty.host, cloudflareCheck?.status || 'info',
    cloudflareTrace?.protocol === 'http/3' ? 'HTTP/3 已验证' : 'HTTP/3 未验证',
    cloudflareTrace ? [cloudflareTrace] : [], [], comparison || thirdParty.error || '');
  const udp = report.udp || {};
  const udpCheck = report.checks?.find(check => check.name === 'UDP / STUN');
  const protectedUDP = udp.state === 'restricted' && udp.policy === 'disable_non_proxied_udp';
  const udpExits = udp.state === 'available' ? (udp.ips || []).map(ip => ({ ip,
    country: udp.regions?.find(region => NotmeUDP.normalizeIP(region.ip) === NotmeUDP.normalizeIP(ip))?.countryCode, protocol: 'UDP' })) : [];
  const udpMatches = report.trace && udpExits.length && udpExits.every(exit => NotmeUDP.normalizeIP(exit.ip) === NotmeUDP.normalizeIP(report.trace.ip));
  const stun = networkCard('udp-network', 'UDP / STUN', 'stun.cloudflare.com:3478', udpCheck?.status || 'info',
    protectedUDP ? '已保护' : udpExits.length ? '收到响应' : '未验证', udpExits, [],
    protectedUDP ? '浏览器已限制非代理 UDP，未发送 STUN。' : udpExits.length && report.trace
      ? `与${report.traceSource ? '参考' : '目标站'}出口${udpMatches ? '相同' : '不同'}` : '未取得 STUN 响应。',
    protectedUDP ? 'WebRTC 防泄漏保护已生效' : 'UDP 出口未验证');
  const ipv6 = report.ipv6 || {};
  const ipv6Check = report.checks?.find(check => check.name === 'IPv6 出口（第三方参考）');
  const ipv6Card = networkCard('ipv6-network', 'IPv6 出口', ipv6.host || '第三方测试服务', ipv6Check?.status || 'info',
    ipv6Check?.status === 'ok' ? '通过' : '警告',
    ipv6.ip ? [{ ip: ipv6.ip, country: ipv6.countryCode, protocol: 'HTTPS' }] : [], [],
    (ipv6Check?.status === 'ok' ? '已检测到国外 IPv6 出口。' : '未检测到国外 IPv6 出口，仅作警告。')
      + '第三方参考：仅代表到测试站的 IPv6 出口，不代表 Anthropic，可能因分流而不同。'
      + (ipv6.ip ? '' : '请求失败不能确认 IPv6 是否可用。'),
    'IPv6 未验证' + (ipv6.error ? '：' + ipv6.error : ''));
  const policy = document.createElement('div'); policy.id = 'network-policy';
  const unknown = [...new Set((report.exits || []).filter(exit => !exit.country).map(exit => exit.ip))].length;
  const noExits = !report.exits?.length;
  policy.className = 'policy-status ' + (report.regionBlocked ? 'fail' : unknown || noExits ? 'info' : 'ok');
  const title = document.createElement('b'); title.textContent = report.regionBlocked ? '检测到中国大陆 / 香港出口，禁止访问'
    : noExits ? '尚未确认出口地区' : unknown ? '地区拦截检查：部分地区尚未确认' : '地区拦截检查通过';
  policy.append(title);
  if (report.regionBlocked) {
    const blocked = document.createElement('p'); blocked.textContent = report.checks?.find(check => check.name === '出口地区检查')?.detail;
    policy.append(blocked);
  }
  $('#checks').replaceChildren(target, cloudflare, stun, ipv6Card, policy);
  const failed = report.regionBlocked || report.networkStatus === 'fail';
  const warning = report.networkStatus === 'warn' || ipv6Check?.status === 'warn';
  $('#network-status').textContent = failed ? '未通过'
    : warning ? '连接有提示' : '检查完成';
  $('#network-status').className = 'status-badge ' + (failed ? 'fail' : warning ? 'warn' : 'ok');
}
function render(view) {
  navigationId = view.navigationId;
  $('#target').textContent = view.target;
  showChoices(view.override);
  const trace = view.report?.trace;
  showInfo({
    state: { ...(trace?.ip === globalSnapshot.state?.ip ? globalSnapshot.state : {}),
      ip: trace?.ip, ipCountry: trace?.country, lastUpdated: view.report?.checkedAt,
      overrideAddress: view.override?.enabled && view.override.lat === globalSnapshot.override?.lat
        ? globalSnapshot.state?.overrideAddress : null },
    override: view.override?.enabled ? view.override : null,
  }, view.report?.traceSource || `目标站 ${view.report?.host || new URL(view.target).hostname} 的 HTTPS 请求出口`);
  renderNetwork(view);
  $('#environment-errors').replaceChildren(...(view.report?.environmentChecks || []).filter(check => check.status === 'fail').map(check => {
    const error = document.createElement('p'); error.textContent = check.detail; return error;
  }));
  const ready = Boolean(view.report?.ready);
  const warnings = view.report?.checks.some(check => check.status === 'warn');
  $('#confirm').disabled = !ready;
  $('#summary').hidden = false;
  $('#summary').textContent = ready ? warnings
    ? '可以访问，网络有提示，请核对上方结果。' : '环境已就绪。确认并访问时会保存本次选择。'
    : '暂时无法访问，请核对网络结果和所选环境。';
  $('#diagnostics').open = true;
}
function renderSettings(snapshot) {
  showChoices(snapshot.override); showInfo(snapshot);
  $('#target').textContent = [snapshot.state?.ipCity, snapshot.override?.timezone, snapshot.override?.locale].filter(Boolean).join(' · ');
  $('#summary').hidden = false;
  const saveHint = '随机开关自动保存。其他环境选项可点击“保存为默认”。';
  $('#summary').textContent = ['ok', 'manual'].includes(snapshot.state?.status)
    ? saveHint : saveHint + '自动检测尚未成功，可以刷新环境或选择手动时区。';
}
let progressTimer;
let progressRun = 0;
function startProgress() {
  clearInterval(progressTimer);
  const run = ++progressRun, started = performance.now();
  const box = $('#check-progress'), track = $('#progress-track');
  box.hidden = false; box.dataset.running = 'true'; box.dataset.warning = 'false';
  track.removeAttribute('aria-valuenow');
  const elapsed = () => { $('#progress-time').textContent = ((performance.now() - started) / 1000).toFixed(1) + ' 秒'; };
  elapsed(); progressTimer = setInterval(elapsed, 100);
  const step = (index, label) => {
    if (run !== progressRun) return;
    $('#progress-label').textContent = label; track.setAttribute('aria-valuetext', label);
    $('#progress-fill').style.width = [12, 45, 78, 100][index] + '%';
    document.querySelectorAll('.progress-steps li').forEach((item, i) => { item.className = i < index ? 'done' : i === index ? 'active' : ''; });
  };
  step(0, '正在准备环境');
  return { step, finish(label, warning = false) {
    if (run !== progressRun) return;
    clearInterval(progressTimer); elapsed(); step(3, label);
    box.dataset.running = 'false'; box.dataset.warning = String(warning);
  } };
}
async function check() {
  const current = ++revision;
  $('#exit-alert').hidden = true;
  busy = true; $('#confirm').disabled = true; $('#retry').disabled = true; $('#error').textContent = '';
  showChoices(); $('#summary').hidden = true;
  if (!settingsOnly) {
    $('#network-status').textContent = '正在检查'; $('#network-status').className = 'status-badge info';
    $('#network-elapsed').textContent = '';
    $('#checks').replaceChildren(); $('#environment-errors').replaceChildren();
  }
  const started = performance.now();
  const progress = startProgress();
  const chosen = selection();
  if (!settingsOnly) sessionStorage.setItem(visitSelectionKey, JSON.stringify({ navigationId, selection: chosen }));
  try {
    await preferencesTask;
    if (current !== revision) return;
    if (settingsOnly) {
      const snapshot = await api({ type: 'GET_STATE' });
      if (current === revision) { renderSettings(snapshot); progress.finish('环境已读取'); }
      return;
    }
    const policy = await chrome.privacy.network.webRTCIPHandlingPolicy.get({});
    if (current !== revision) return;
    progress.step(1, '正在检测 HTTPS、IPv6、HTTP/3 与 UDP');
    const [view, udp] = await Promise.all([
      send('CHECK', { navigationId, selection: chosen }), NotmeUDP.probe({ policy: policy.value }),
    ]);
    if (current !== revision) return;
    if (view.superseded) {
      progress.finish('本次检查已被更新的检查替代');
      return;
    }
    progress.step(2, '正在核实出口地区');
    const updated = await send('UDP', { navigationId: view.navigationId, checkId: view.report.id, selection: chosen, udp });
    if (current === revision) {
      if (updated.superseded) {
        progress.finish('本次检查已被更新的检查替代');
        return;
      }
      render(updated);
      progress.finish(updated.report.ready ? '检查完成，可以确认访问' : '检查完成，请查看提示', !updated.report.ready);
      $('#network-elapsed').textContent = `用时 ${((performance.now() - started) / 1000).toFixed(1)} 秒`;
    }
  }
  catch (error) { if (current === revision) { $('#error').textContent = error.message; progress.finish('检查未完成，请重试', true); } }
  finally { if (current === revision) { busy = false; $('#retry').disabled = false; } }
}
async function updatePreference(patch, { refresh = false, guardDefaultsPatch } = {}) {
  clearInterval(progressTimer); ++progressRun; $('#check-progress').hidden = true;
  const current = ++revision;
  $('#confirm').disabled = true; $('#retry').disabled = true; $('#error').textContent = '';
  const write = api({ type: 'SET_SETTINGS', patch, guardDefaultsPatch });
  preferencesTask = Promise.all([preferencesTask.catch(() => {}), write]).then(async ([, snapshot]) => {
    settings = snapshot.settings; globalSnapshot = snapshot;
    showInfo(snapshot);
    if (refresh) { globalSnapshot = await api({ type: 'REFRESH' }); showInfo(globalSnapshot); }
  });
  try {
    await preferencesTask;
    if (current !== revision) return;
    $('#saved').textContent = '设置已保存。';
    await check();
  } catch (error) {
    if (current !== revision) return;
    $('#error').textContent = error.message; preferencesTask = Promise.resolve(); busy = false; $('#retry').disabled = false;
  }
}
function bindPreferences() {
  for (const key of ['accuracyM', 'refreshMinutes', 'networkWarnMs', 'ipToken']) {
    const input = $('#' + key); input.value = settings[key];
    input.onchange = () => {
      if (!input.reportValidity()) return;
      const value = input.type === 'number' ? Number(input.value) : input.value.trim();
      if (input.type === 'number' && (!input.value || !Number.isFinite(value))) { input.value = settings[key]; return; }
      updatePreference({ [key]: value });
    };
  }
}
$('#retry').onclick = () => settingsOnly ? updatePreference({}, { refresh: true }) : check();
$('#preset-spoof').onclick = () => { setSelection(defaults); $('#saved').textContent = ''; check(); };
$('#preset-native').onclick = () => {
  setSelection(Object.fromEntries(surfaces.map(({ key, choices }) => [key, choices ? 'native' : false])));
  $('#saved').textContent = '';
  check();
};
$('#save-defaults').onclick = async () => {
  const chosen = selection();
  if (chosen.identityEnabled && !NotmeIdentity.withUserAgent(globalSnapshot.identityProfile, chosen.customUserAgent)) {
    $('#error').textContent = NotmeIdentity.USER_AGENT_ERROR;
    $('#customUserAgent').focus();
    return;
  }
  if (!NotmeEnvironment.webglMetadataReady(chosen)) {
    $('#error').textContent = '请填写 WebGL 厂商和渲染器。';
    $(`#${webglFields.find(({ key }) => !chosen[key]).key}`).focus();
    return;
  }
  $('#save-defaults').disabled = true;
  await updatePreference({ guardDefaults: chosen });
  if (!$('#error').textContent) $('#saved').textContent = '已保存默认环境；之后打开网站会预选这套开关，仍需检查并确认。';
  $('#save-defaults').disabled = false;
};
$('#reset-fingerprint').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  $('#error').textContent = '';
  $('#saved').textContent = '';
  try {
    await send('RESET_FINGERPRINT');
    $('#saved').textContent = '已重置随机指纹。下次打开或刷新网页时生效。';
  } catch (error) {
    $('#error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
$('#confirm').onclick = async () => {
  if (busy || settingsOnly || $('#reset-fingerprint').disabled) return;
  $('#error').textContent = '';
  busy = true; $('#confirm').disabled = true; $('#confirm').textContent = '正在进入…';
  let progress;
  const controls = document.querySelectorAll('#choices input, #choices select, #choices button, #advanced input, .presets button, #save-defaults, #reset-fingerprint, #retry');
  for (const input of controls) input.disabled = true;
  try {
    const chosen = selection();
    let destination = await send('CONFIRM', { navigationId, selection: chosen });
    if (destination?.recheck) {
      $('#confirm').textContent = '正在复查…';
      progress = startProgress(); progress.step(1, '正在重新检测网络');
      const policy = await chrome.privacy.network.webRTCIPHandlingPolicy.get({});
      const [token, udp] = await Promise.all([
        send('PREPARE_CONFIRM', { navigationId, selection: chosen }),
        NotmeUDP.probe({ policy: policy.value }),
      ]);
      $('#confirm').textContent = '正在确认出口…';
      progress.step(2, '正在核实出口地区');
      destination = await send('CONFIRM', { navigationId, selection: chosen, udp, token });
    }
    progress?.finish('检查完成，正在进入');
    $('#loading-label').textContent = '正在应用已确认的环境…';
    document.body.classList.add('loading-environment');
    location.replace(destination);
  }
  catch (error) {
    const view = await send('STATE');
    if (view?.report) render(view);
    progress?.finish('暂时无法进入，请查看提示', true);
    $('#error').textContent = error.message; busy = false; $('#confirm').textContent = '确认并访问';
    for (const input of controls) input.disabled = false;
  }
};
$('#close').onclick = () => chrome.tabs.remove(tabId);
(async () => {
  if (location.hash.startsWith('#redirect=')) history.replaceState(null, '', '#target=' + encodeURIComponent(location.hash.slice('#redirect='.length)));
  tabId = (await chrome.tabs.getCurrent()).id;
  let view;
  if (!settingsOnly) {
    for (let i = 0; i < 20; i++) { view = await send('STATE', { target: new URLSearchParams(location.hash.slice(1)).get('target') }); if (view) break; await new Promise(resolve => setTimeout(resolve, 100)); }
    if (view?.target) history.replaceState(null, '', '#target=' + encodeURIComponent(view.target));
    if (!view) throw new Error('原访问地址未保存，无法恢复。请从浏览器历史记录重新打开原页面。');
    if (view.phase === 'checking') {
      const destination = await send('REUSE');
      if (destination) { $('#loading-label').textContent = '正在应用已确认的环境…'; location.replace(destination); return; }
    }
    settingsOnly = view.phase !== 'checking';
    navigationId = view.navigationId;
  }
  const snapshot = await api({ type: 'GET_STATE' }); settings = snapshot.settings; globalSnapshot = snapshot;
  defaults = NotmeEnvironment.defaultSelection({ ...settings, enabled: true, webrtcProtect: true, guardDefaults: null });
  buildChoices(); bindPreferences(); showInfo(snapshot);
  const draft = settingsOnly ? null : JSON.parse(sessionStorage.getItem(visitSelectionKey));
  setSelection(draft?.navigationId === navigationId && draft?.selection
    ? NotmeEnvironment.normalizeSelection(draft.selection, settings) : NotmeEnvironment.defaultSelection(settings));
  for (const button of document.querySelectorAll('.presets button, #save-defaults, #reset-fingerprint')) button.disabled = false;
  if (settingsOnly) {
    $('#heading').textContent = '设置默认环境。'; $('#eyebrow').textContent = '与访问前的环境选择使用同一页面';
    $('#confirm').hidden = true; $('#diagnostics').hidden = true; $('#retry').textContent = '刷新环境';
    $('#scope').textContent = '保存为默认只用于 Anthropic / Claude 和两个检测站下次访问的预选；每次访问都可重新选择并确认。';
  } else $('#target').textContent = view.target;
  document.body.classList.remove('loading-environment');
  await check();
})().catch(error => { document.body.classList.remove('loading-environment'); $('#error').textContent = error.message; });
