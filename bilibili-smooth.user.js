// ==UserScript==
// @name         B站流畅播放
// @namespace    https://github.com/not502/bilibili-smooth
// @version      2.0.4
// @description  把 B 站 playurl 下发的 P2P/PCDN 流换回正规 CDN 源，缓解播放卡顿；不改画质、编码、弹幕等任何播放设置。
// @author       renji
// @match        https://www.bilibili.com/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// @noframes
// @license      MIT
// ==/UserScript==

// 只做一件事：playurl 主地址为 P2P/PCDN 节点时，换用响应内 B 站自签名的正规 CDN 备用地址；
// 同时清除备用列表（backup_url/backupUrl）里的 P2P/PCDN 地址，避免播放器失败/慢速换线时又切回 PCDN。
// 对改后的 upos 镜像主地址，用响应内其他 upos 镜像主机补充备线（路径/签名参数保持一致），让播放器只在 CDN 间换线。
// 任何异常一律回退原始响应。

(function () {
  'use strict';

  if (window.__biliSmoothInstalled__) return; // 防重复安装
  window.__biliSmoothInstalled__ = true;

  const VERSION = '2.0.4';
  const log = (...a) => { try { console.log('[BiliSmooth]', ...a); } catch (e) { /* 忽略 */ } };
  const warn = (...a) => { try { console.warn('[BiliSmooth]', ...a); } catch (e) { /* 忽略 */ } };

  // 屏蔽 B 站 P2P/NC SDK：播放器高码率下会通过 nc-loader 创建 bpNC_<iid>，以 NCLoader 走 P2P/NC 通道取流，
  // 绕开直连 CDN 并可能参与做种，导致 buffer 掉底卡顿。屏蔽 BPP2PSDK（并禁用已存在的 bpNC 对象）后，
  // 播放器回退到标准 HTTPLoader 直取 CDN。只改 playurl URL 无法阻止这条通道。
  function disablePcdnSdk() {
    try {
      for (const k of Object.keys(window)) {
        if (!/^bpNC(?:_[A-Za-z0-9]+)?$/.test(k)) continue;
        try {
          const sdk = window[k];
          if (!sdk || typeof sdk !== 'object') continue;
          sdk.allowDPGetDataByNC = () => false;
          sdk.allowDPSaveDataByNC = () => false;
          sdk.getData = () => Promise.reject(new Error('BiliSmooth: NC disabled'));
          sdk.saveData = () => {};
        } catch (e) { /* 忽略单个对象异常 */ }
      }
    } catch (e) { /* 忽略 */ }
    try {
      Object.defineProperty(window, 'BPP2PSDK', {
        configurable: false,
        enumerable: false,
        get() { return undefined; },
        set() { /* 忽略 nc-loader 的 UMD 赋值 */ }
      });
    } catch (e) {
      try {
        window.BPP2PSDK = undefined;
        for (const k of Object.keys(window)) {
          if (/^__BPP2PSDK_/.test(k)) { try { delete window[k]; } catch (e2) { /* 忽略 */ } }
        }
      } catch (e2) { /* 忽略 */ }
    }
  }
  disablePcdnSdk();

  // playurl 类接口：UGC /x/player[/wbi]/playurl、番剧 /pgc/player/web[/wbi][/v2]/playurl、课程 /pugv/player/web/playurl
  const PLAYURL_RE = /\/(?:x|pgc|pugv)\/player\/(?:wbi\/|web\/(?:v2\/)?)?playurl(?![\w.-])/i;

  const NO_CHANGE = { changed: false };

  // 定位流数据层级：UGC data.dash；番剧 result.dash / result.video_info.dash / data.video_info.dash（pgc v2）；渐进式为 data.durl
  function findStreamHolder(root) {
    const cands = [];
    if (root.data && typeof root.data === 'object') {
      cands.push(root.data);
      if (root.data.video_info && typeof root.data.video_info === 'object') cands.push(root.data.video_info);
    }
    if (root.result && typeof root.result === 'object') {
      cands.push(root.result);
      if (root.result.video_info && typeof root.result.video_info === 'object') cands.push(root.result.video_info);
    }
    for (const c of cands) {
      const d = c.dash;
      if (d && typeof d === 'object' && Array.isArray(d.video) && d.video.length > 0) return c;
      if (Array.isArray(c.durl) && c.durl.length > 0) return c;
    }
    return null;
  }

  // 解析取流 URL 的主机/端口/路径/查询（不依赖全局 URL，异常输入返回 null）
  function parseStreamUrl(u) {
    const m = /^(?:https?:)?\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?/i.exec(u);
    if (!m) return null;
    let authority = m[1];
    const at = authority.lastIndexOf('@');
    if (at >= 0) authority = authority.slice(at + 1);
    let host = authority, port = '';
    if (host.charAt(0) === '[') {
      const end = host.indexOf(']');
      if (end < 0) return null;
      const rest = host.slice(end + 1);
      if (rest && rest.charAt(0) !== ':') return null;
      port = rest.slice(1);
      host = host.slice(0, end + 1);
    } else {
      const colon = host.indexOf(':');
      if (colon >= 0) { port = host.slice(colon + 1); host = host.slice(0, colon); }
    }
    if (!host || (port && !/^\d{1,5}$/.test(port))) return null;
    return { host: host.toLowerCase().replace(/\.$/, ''), port, path: m[2] || '/', query: m[3] || '' };
  }

  // 已知 PCDN 域名族（社区研究：Bilibili-Evolved / MBGTEB / rewrite.js / CdnService）：
  // *.mcdn.bilivideo.(cn|com|net)、*.pcdn.bilivideo.(cn|com|net)、*p2p.bilivideo.(cn|com|net)
  // （含 upos-sz-p2p / upos-hz-p2p）、*.szbdyd.com、*.mountaintoys.cn、*.nexusedgeio.com、
  // *.ahdohpiechei.com，以及 302 到住宅 P2P 节点的 upos-*302* 与 mirror14b
  const P2P_HOST_RE = /(?:^|\.)(?:mcdn|pcdn)\.bilivideo\.(?:cn|com|net)$|p2p\.bilivideo\.(?:cn|com|net)$/i;
  const P2P_SUFFIXES = ['.szbdyd.com', '.mountaintoys.cn', '.nexusedgeio.com', '.ahdohpiechei.com'];
  const P2P_HOSTS = ['upos-sz-mirror14b.bilivideo.com'];
  const BILI_CDN_HOST_RE = /(?:^|\.)(?:bilivideo\.(?:cn|com|net)|akamai(?:zed|hd|edge)\.net)$/i;
  const BILI_STREAM_PATH_RE = /^\/(?:v1\/resource\/|upgcxcode\/)/i;

  function isKnownP2PHost(host) {
    if (P2P_HOST_RE.test(host)) return true;
    if (P2P_HOSTS.indexOf(host) >= 0) return true;
    if (host.indexOf('upos-') === 0 && host.split('.')[0].indexOf('302') >= 0) return true;
    for (const s of P2P_SUFFIXES) {
      if (host === s.slice(1) || (host.length > s.length && host.slice(-s.length) === s)) return true;
    }
    return false;
  }

  // query 中 os=mcdn（伪装成第三方边缘域名的 PCDN 靠它识别）
  function hasMcdnQuery(query) {
    if (!query) return false;
    for (const kv of query.split('&')) {
      const eq = kv.indexOf('=');
      if (eq <= 0) continue;
      if (kv.slice(0, eq).toLowerCase() === 'os' && /^mcdn/i.test(kv.slice(eq + 1))) return true;
    }
    return false;
  }

  // P2P/PCDN 判定：不再只看取流路径，任意路径均可识别——
  //  1) 已知 PCDN 域名族（见上）；
  //  2) 行为特征：非默认端口（80/443 以外，如 :4483/:8082）或 query 带 os=mcdn；
  //  3) 带 B 站取流路径（/upgcxcode/、/v1/resource/）的非 bilivideo/akamai 第三方主机。
  // 正常 upos 镜像、*.akamaized.net / *.akamaihd.net / *.akamaiedge.net 与默认端口（含显式 :443）的 bilivideo 主机不判为 PCDN。
  function isP2PUrl(u) {
    if (typeof u !== 'string' || u.length < 20) return false;
    try {
      const p = parseStreamUrl(u);
      if (!p) return false;
      if (isKnownP2PHost(p.host)) return true;
      const port = p.port ? parseInt(p.port, 10) : 0;
      if (port && port !== 80 && port !== 443) return true;
      if (hasMcdnQuery(p.query)) return true;
      if (!BILI_CDN_HOST_RE.test(p.host) && BILI_STREAM_PATH_RE.test(p.path)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  // upos 镜像主机族（同一路径/签名参数可跨镜像主机使用；用于补充 CDN 备线）
  const UPOS_MIRROR_HOST_RE = /^upos-[a-z0-9-]+\.bilivideo\.com$/i;
  const MAX_ALT_MIRRORS = 4;

  function hostOfUrl(u) {
    const p = parseStreamUrl(u);
    return p ? (p.port ? `${p.host}:${p.port}` : p.host) : 'unknown';
  }

  function isUposMirrorUrl(u) {
    if (typeof u !== 'string' || isP2PUrl(u)) return false;
    const p = parseStreamUrl(u);
    return !!p && UPOS_MIRROR_HOST_RE.test(p.host);
  }

  // 换 host 但保留 path/query（B 站 playurl 签名参数在 upos 镜像间通用）
  function swapHost(u, host) {
    return u.replace(/^(?:https?:)?\/\/[^/]+/i, `https://${host}`);
  }

  // 收集响应内出现过的正规 upos 镜像主机，作为换源后的 CDN 备线池
  function collectMirrorHosts(e, stats) {
    try {
      if (!e || typeof e !== 'object') return;
      const add = (u) => {
        if (!isUposMirrorUrl(u)) return;
        const p = parseStreamUrl(u);
        if (p && stats.mirrorHosts.indexOf(p.host) < 0) stats.mirrorHosts.push(p.host);
      };
      for (const k of ['base_url', 'baseUrl', 'url']) add(e[k]);
      for (const k of ['backup_url', 'backupUrl']) {
        if (Array.isArray(e[k])) for (const u of e[k]) add(u);
      }
    } catch (err) { /* 单条失败不影响其余 */ }
  }

  // 换源一个流条目（dash.video/audio 或 durl 元素）
  function fixStreamEntry(e, stats) {
    try {
      if (!e || typeof e !== 'object') return;
      const baseKeys = ['base_url', 'baseUrl', 'url'].filter(k => typeof e[k] === 'string' && e[k]);
      const bkKeys = ['backup_url', 'backupUrl'].filter(k => Array.isArray(e[k]));
      if (baseKeys.length === 0 || bkKeys.length === 0) return;
      const base = e[baseKeys[0]];
      const baseIsP2P = isP2PUrl(base);

      // 合并两套备用字段（两者独立存在时内容可能不同）
      const allBackups = [];
      for (const k of bkKeys) {
        for (const u of e[k]) {
          if (typeof u === 'string' && u && allBackups.indexOf(u) < 0) allBackups.push(u);
        }
      }

      let fixed = null;
      if (baseIsP2P) {
        for (const u of allBackups) {
          if (!isP2PUrl(u)) { fixed = u; break; }
        }
        if (!fixed) return; // 备用也全是 P2P：宁可不改
      }

      // 备用列表一律清除 P2P/PCDN（避免播放器失败/慢速轮询时又切回 PCDN）
      const cleanBackups = [];
      for (const u of allBackups) {
        if (u === fixed || isP2PUrl(u)) continue;
        if (cleanBackups.indexOf(u) < 0) cleanBackups.push(u);
      }

      if (baseIsP2P) {
        for (const k of baseKeys) e[k] = fixed; // base_url / baseUrl 同步
        // 对 upos 镜像主地址，用响应内其他 upos 镜像补充备线，让慢速/超时换线只在 CDN 间进行
        const fp = parseStreamUrl(fixed);
        if (fp && UPOS_MIRROR_HOST_RE.test(fp.host) && !isKnownP2PHost(fp.host)) {
          const usedHosts = [];
          for (const u of [fixed, ...cleanBackups]) {
            const p = parseStreamUrl(u);
            if (p) usedHosts.push(p.host);
          }
          let added = 0;
          for (const h of stats.mirrorHosts) {
            if (added >= MAX_ALT_MIRRORS) break;
            if (h === fp.host || usedHosts.indexOf(h) >= 0) continue;
            const alt = swapHost(fixed, h);
            if (cleanBackups.indexOf(alt) < 0) {
              cleanBackups.push(alt);
              usedHosts.push(h);
              added++;
            }
          }
        }
        stats.count++;
        stats.hosts.push(hostOfUrl(base));
        stats.targets.push(hostOfUrl(fixed));
      } else {
        // 主地址已是正规 CDN 时也清理备用里的 PCDN；仅当原始备份字段确实变化才计改动
        let changed = false;
        for (const k of bkKeys) {
          if (e[k].length !== cleanBackups.length) { changed = true; break; }
          for (let i = 0; i < e[k].length; i++) {
            if (e[k][i] !== cleanBackups[i]) { changed = true; break; }
          }
          if (changed) break;
        }
        if (!changed) return;
        stats.cleaned++;
      }

      // 同步 backup_url / backupUrl（用独立副本，避免同一数组对象被播放器二次 shift）
      for (const k of bkKeys) e[k] = cleanBackups.slice();
    } catch (err) { /* 单条失败不影响其余 */ }
  }

  function fixStreamHolder(holder, stats) {
    const lists = [];
    if (holder.dash && typeof holder.dash === 'object') {
      if (Array.isArray(holder.dash.video)) lists.push(holder.dash.video);
      if (Array.isArray(holder.dash.audio)) lists.push(holder.dash.audio);
      if (holder.dash.dolby && Array.isArray(holder.dash.dolby.audio)) lists.push(holder.dash.dolby.audio);
      if (holder.dash.flac && holder.dash.flac.audio) lists.push([holder.dash.flac.audio]);
    }
    if (Array.isArray(holder.durl)) lists.push(holder.durl);
    for (const list of lists) for (const e of list) collectMirrorHosts(e, stats);
    for (const list of lists) for (const e of list) fixStreamEntry(e, stats);
  }

  // 处理一个 playurl 响应体（原地修改）：只做 P2P/PCDN 换源与备用清理
  function processPlayinfoBody(root) {
    try {
      if (!root || typeof root !== 'object') return NO_CHANGE;
      if (root.code != null && +root.code !== 0) return NO_CHANGE; // 接口错误体不动
      const holder = findStreamHolder(root);
      if (!holder) return NO_CHANGE;
      const stats = { count: 0, cleaned: 0, hosts: [], targets: [], mirrorHosts: [] };
      fixStreamHolder(holder, stats);
      if (stats.count === 0 && stats.cleaned === 0) return NO_CHANGE;
      return {
        changed: true,
        pcdn: stats.count,
        cleaned: stats.cleaned,
        hosts: stats.hosts.slice(0, 4),
        targets: stats.targets.slice(0, 4),
      };
    } catch (e) {
      warn('playinfo 处理异常，保持原响应：', e && e.message);
      return NO_CHANGE;
    }
  }

  // 首次换源成功时右上角短暂提示（每次页面加载至多一次）
  let toastShown = false;
  function showToast(text) {
    if (toastShown) return;
    toastShown = true;
    const render = () => {
      try {
        const el = document.createElement('div');
        el.textContent = text;
        el.setAttribute('style', 'position:fixed;top:14px;right:14px;z-index:2147483647;pointer-events:none;'
          + 'background:rgba(15,18,25,.9);color:#fff;font:13px/1.5 "PingFang SC","Microsoft YaHei",sans-serif;'
          + 'padding:8px 14px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.3);');
        (document.body || document.documentElement).appendChild(el);
        setTimeout(() => { try { el.remove(); } catch (e) { /* 忽略 */ } }, 4000);
      } catch (e) { warn('toast 展示失败：', e && e.message); }
    };
    if (document.body || document.documentElement) render();
    else document.addEventListener('DOMContentLoaded', render, { once: true });
  }

  function reportRewrite(res) {
    try {
      if (res.pcdn > 0) {
        const hosts = res.hosts && res.hosts.length ? `（${res.hosts.join('、')} 等）` : '';
        const targets = res.targets && res.targets.length ? ` → ${res.targets.join('、')}` : '';
        log(`playurl 已换源：P2P/PCDN → 正规CDN，共 ${res.pcdn} 条${hosts}${targets}`);
        showToast(`B站流畅播放：已将 ${res.pcdn} 条 P2P/PCDN 流切换为正规 CDN`);
      }
      if (res.cleaned > 0) log(`playurl 已清理备用列表中的 PCDN 地址，共 ${res.cleaned} 条`);
    } catch (e) { /* 忽略 */ }
  }

  function installPlayinfoHook() {
    // 注入晚于页面内联脚本时 SSR 数据已存在，先就地处理一次
    let current;
    try { current = window.__playinfo__; } catch (e) { /* 忽略 */ }
    if (current && typeof current === 'object') {
      try {
        const res = processPlayinfoBody(current);
        if (res.changed) reportRewrite(res);
      } catch (e) { /* 忽略 */ }
    }
    try {
      Object.defineProperty(window, '__playinfo__', {
        configurable: true,
        get() { return current; },
        set(v) {
          current = v;
          try {
            if (v && typeof v === 'object') {
              const res = processPlayinfoBody(v);
              if (res.changed) reportRewrite(res);
            }
          } catch (e) { warn('__playinfo__ 处理失败（保持原值）：', e && e.message); }
        }
      });
    } catch (e) { warn('__playinfo__ 拦截安装失败：', e && e.message); }
  }

  function installFetchHook() {
    if (typeof window.fetch !== 'function') return;
    const origFetch = window.fetch;
    const hookedFetch = function fetch(input, init) {
      let url = '';
      try {
        if (typeof input === 'string') url = input;
        else if (input && typeof input.url === 'string') url = input.url;
      } catch (e) { /* 忽略 */ }
      let hit = false;
      try { hit = PLAYURL_RE.test(url); } catch (e) { /* 忽略 */ }
      if (!hit) return origFetch.apply(this, arguments);
      let promise;
      try {
        promise = origFetch.apply(this, arguments);
      } catch (e) {
        throw e; // 原始请求同步抛错时按原样抛出
      }
      return promise.then(resp => {
        try {
          if (!resp) return resp;
          return resp.clone().json().then(body => {
            const res = processPlayinfoBody(body);
            if (!res.changed) return resp;
            reportRewrite(res);
            const headers = new Headers(resp.headers);
            try { headers.delete('content-length'); headers.delete('content-encoding'); } catch (e) { /* 忽略 */ }
            return new Response(JSON.stringify(body), { status: resp.status, statusText: resp.statusText, headers });
          }).catch(() => resp); // 非 JSON / 克隆失败：原样返回
        } catch (e) {
          warn('fetch 响应处理异常，保持原响应：', e && e.message);
          return resp;
        }
      });
      // 原始请求 reject 时按原样向上抛出
    };
    try { window.fetch = hookedFetch; } catch (e) { warn('fetch hook 安装失败：', e && e.message); }
  }

  function installXhrHook() {
    if (typeof XMLHttpRequest === 'undefined') return;
    const proto = XMLHttpRequest.prototype;
    const respDesc = Object.getOwnPropertyDescriptor(proto, 'response');
    const textDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
    if (typeof proto.open !== 'function' || !respDesc || !respDesc.get) return;
    const origOpen = proto.open;

    proto.open = function (method, url) {
      try {
        if (!this.__bsHooked && typeof url === 'string' && PLAYURL_RE.test(url)) {
          this.__bsHooked = true;
          shadowXhrResponse(this, respDesc, textDesc);
        }
      } catch (e) { /* hook 失败不影响原请求 */ }
      return origOpen.apply(this, arguments);
    };
  }

  // 实例级 getter 覆盖 response/responseText：readyState=4 后首次读取时处理一次，失败回退原生值
  function shadowXhrResponse(xhr, respDesc, textDesc) {
    if (xhr.__bsShadowed) return;
    xhr.__bsShadowed = true;
    let settled = false;
    let newText = null; // text 模式改写后的 JSON 字符串
    let newObj;         // json 模式改写后的对象（undefined = 未改写）
    const tryFilter = () => {
      if (settled) return;
      settled = true; // 无论成败都不重试，绝不因脚本导致拿不到响应
      try {
        const rt = xhr.responseType;
        if (rt === '' || rt === 'text') {
          const text = textDesc && textDesc.get ? textDesc.get.call(xhr) : respDesc.get.call(xhr);
          if (typeof text === 'string' && text) {
            const body = JSON.parse(text);
            const res = processPlayinfoBody(body);
            if (res.changed) { newText = JSON.stringify(body); reportRewrite(res); }
          }
        } else if (rt === 'json') {
          const obj = respDesc.get.call(xhr);
          if (obj && typeof obj === 'object') {
            const res = processPlayinfoBody(obj);
            if (res.changed) { newObj = obj; reportRewrite(res); }
          }
        }
      } catch (e) { warn('xhr 响应处理失败，保持原响应：', e && e.message); }
    };
    try {
      Object.defineProperty(xhr, 'response', {
        configurable: true,
        get() {
          try { if (xhr.readyState === 4) tryFilter(); } catch (e) { /* 忽略 */ }
          if (newText !== null && (xhr.responseType === '' || xhr.responseType === 'text')) return newText;
          if (newObj !== undefined && xhr.responseType === 'json') return newObj;
          return respDesc.get.call(xhr);
        }
      });
      if (textDesc && textDesc.get) {
        Object.defineProperty(xhr, 'responseText', {
          configurable: true,
          get() {
            const rt = xhr.responseType;
            if (rt === '' || rt === 'text') {
              try { if (xhr.readyState === 4) tryFilter(); } catch (e) { /* 忽略 */ }
              if (newText !== null) return newText;
            }
            return textDesc.get.call(xhr); // 非 text 模式保持原生行为
          }
        });
      }
    } catch (e) { warn('xhr 响应拦截安装失败（不影响原请求）：', e && e.message); }
  }

  installPlayinfoHook();
  installFetchHook();
  installXhrHook();

  log(`v${VERSION} 已安装：P2P/PCDN 流自动换回正规 CDN，不改任何播放设置。`);
})();
