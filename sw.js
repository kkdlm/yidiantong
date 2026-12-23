/* 法硕一点通 · 自动更新与离线 Service Worker
   目的：让「更新」彻底不用手动 —— 不必删图标、不必清缓存、不必点更新。

   策略：
   1) 页面本身（/ 、index.html、shell.html）：网络优先，最多等 3.5 秒。
      并且用 cache:'no-cache' 绕过浏览器 600 秒强缓存，所以每次打开拿到的都是最新壳。
      网络不通时才回退到上次缓存的壳，保证不白屏。
   2) 单科大包（packs/*.html，法制史 6.7MB）：缓存优先 + 后台静默更新。
      打开秒进，不再每次重下 6.7MB；带 ?r= 的地址（用户点重新加载）强制走网络。
   3) version.json：不经过缓存。
   4) 其它静态（图标 / manifest）：缓存优先。

   页面侧配合：controllerchange 时自动重载一次；refreshApp 时发 purge-packs 让大包也更新。
*/

var SHELL = 'ydt-shell-v3';
var PACKS = 'ydt-packs-v3';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    var keep = [SHELL, PACKS];
    var ks = await caches.keys();
    await Promise.all(ks.map(function (k) {
      return keep.indexOf(k) < 0 ? caches.delete(k) : null;
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.type === 'purge-packs') {
    e.waitUntil(caches.delete(PACKS).then(function () { return caches.open(PACKS); }));
  }
  /* 页面发现新版本时可命令新脚本立刻接管，不必等所有标签关闭 */
  if (d.type === 'SKIP_WAITING') { try { self.skipWaiting(); } catch (err) {} }
  if (d.type === 'CLIENTS_CLAIM') { e.waitUntil(self.clients.claim()); }
});

function basePath() {
  try { return new URL(self.registration.scope).pathname; } catch (e) { return '/'; }
}

/* 把 ?v= / ?r= 这类参数去掉，同一个文件只存一份缓存 */
function cleanKey(url) {
  var u = new URL(url);
  return new Request(u.origin + u.pathname, { method: 'GET' });
}

async function networkFirst(req, cacheName, timeout, minSize) {
  var c = await caches.open(cacheName);
  var key = cleanKey(req.url);
  try {
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, timeout || 3500);
    var resp = await fetch(req, { signal: ctrl.signal, cache: 'no-cache' });
    clearTimeout(t);
    /* 只把「像样的」响应存起来：代理抽风会返回 91 字节的错误页，
       要是把它当页面存进缓存，用户就会一直白屏。宁可这次不用缓存也别污染。 */
    if (resp && resp.ok) {
      var n = sizeOf(resp);
      if (n === null || n >= (minSize || 2000)) c.put(key, resp.clone());
    }
    return resp;
  } catch (err) {
    var hit = await c.match(key);
    if (hit) return hit;
    throw err;
  }
}

function sizeOf(resp) {
  try {
    var h = resp.headers.get('content-length');
    return h === null ? null : parseInt(h, 10);
  } catch (e) { return null; }
}

async function cacheFirst(req, cacheName) {
  var c = await caches.open(cacheName);
  var key = cleanKey(req.url);
  var hit = await c.match(key);
  if (hit) {
    /* 后台悄悄取新版，下次打开生效 */
    fetch(req, { cache: 'no-cache' }).then(function (r) {
      if (r && r.ok) c.put(key, r.clone());
    }).catch(function () {});
    return hit;
  }
  var resp = await fetch(req, { cache: 'no-cache' });
  if (resp && resp.ok) c.put(key, resp.clone());
  return resp;
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  var u;
  try { u = new URL(req.url); } catch (err) { return; }
  if (u.origin !== self.location.origin) return;

  var base = basePath();
  var p = u.pathname;

  /* 一切页面导航（含主屏图标 start_url、带 ?v= 的刷新）都网络优先：
     这是已安装 PWA 每次启动取新壳的主通道，不能被旧缓存挡住 */
  if (req.mode === 'navigate') {
    e.respondWith(networkFirst(req, SHELL, 3500, 5000).catch(function () {
      return caches.open(SHELL).then(function (c) { return c.match(cleanKey(req.url)); })
        .then(function (r) { return r || c.match(cleanKey(base + 'shell.html')); })
        .then(function (r) { return r || new Response('', { status: 504, statusText: 'offline' }); });
    }));
    return;
  }

  /* 页面骨架：永远先问网络，拿到就是最新 */
  var isHtml = (p === base || p === base + 'index.html' || p === base + 'shell.html' || p === base + 'admin/' || p === base + 'admin/index.html');
  if (isHtml) {
    e.respondWith(networkFirst(req, SHELL, 3500, 5000).catch(function () {
      return caches.open(SHELL).then(function (c) { return c.match(cleanKey(req.url)); })
        .then(function (r) { return r || new Response('', { status: 504, statusText: 'offline' }); });
    }));
    return;
  }

  /* 版本号只走网络 */
  if (p === base + 'version.json') return;

  /* 单科大包：缓存优先；带 ?r= 说明是手动重试，强制网络 */
  if (p.indexOf(base + 'packs/') === 0) {
    if (/[?&]r=/.test(u.search)) {
      e.respondWith(networkFirst(req, PACKS, 60000, 1000).catch(function () { return fetch(req); }));
    } else {
      e.respondWith(cacheFirst(req, PACKS).catch(function () { return fetch(req); }));
    }
    return;
  }

  /* 图标、manifest 之类 */
  if (/\.(png|jpg|jpeg|svg|webp|ico|webmanifest|json)$/.test(p) || p.indexOf(base + 'icons/') === 0) {
    e.respondWith(cacheFirst(req, SHELL).catch(function () { return fetch(req); }));
  }
});
