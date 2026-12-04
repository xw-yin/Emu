/* Injected at document start, after the native save snapshot. No engine globals
 * are declared/replaced before the game's own scripts have defined them. */
(function () {
    'use strict';
    const bootstrap = window.__emuBootstrap;
    if (!bootstrap) throw new Error('Emu save snapshot is missing');
    // Native startup cache is bounded; larger MV files stay on demand, MZ uses fetch.
    const meta = bootstrap.savesMeta || Object.create(null);
    const cache = Object.create(null);
    const cacheOrder = new Map();
    const revisions = new Map();
    const cacheLimit = 8 * 1024 * 1024; // Conservative UTF-16 string byte estimate.
    let cacheBytes = 0;
    const prefix = 'emu.pending.' + bootstrap.namespace + '.';
    const pending = Object.create(null);
    const queues = new Map();
    const journalAliases = new Map();
    let ready = false;
    let failed = false;

    function describe(value) {
        if (value && value.stack) {
            const summary = [value.name, value.message].filter(Boolean).join(': ');
            const stack = String(value.stack);
            return summary && !stack.includes(summary) ? summary + '\n' + stack : stack;
        }
        if (value && value.message) return String(value.message);
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value); } catch (_) { return String(value); }
    }
    function log(level, message) {
        if (level === 'error') failed = true;
        try { window.webkit?.messageHandlers?.emuLog?.postMessage({level, message: String(message)}); }
        catch (_) { /* The native handler can disappear during navigation teardown. */ }
    }
    let lastPluginCmdLog = '', lastPluginCmdAt = 0;
    for (const level of ['log', 'warn', 'error']) {
        const original = console[level];
        console[level] = function (...args) {
            const text = args.map(describe).join(' ');
            if (level === 'log' && text.startsWith('>')) {
                const now = Date.now();
                if (text === lastPluginCmdLog && now - lastPluginCmdAt < 10000) {
                    return original.apply(console, args);
                }
                lastPluginCmdLog = text;
                lastPluginCmdAt = now;
            }
            log(level === 'warn' ? 'warning' : level === 'error' ? 'error' : 'info', text);
            original.apply(console, args);
        };
    }
    window.addEventListener('error', event => {
        const target = event.target;
        log('error', event.message ? describe(event.error || event.message) :
            '资源加载失败: ' + (target?.src || target?.href || 'unknown'));
    }, true);
    const asyncSources = new WeakMap();
    window.addEventListener('unhandledrejection', event => log('error', '异步错误: ' + describe(event.reason) +
        '\n来源: ' + (asyncSources.get(event.promise) || '未知') +
        '，场景: ' + (window.SceneManager?._scene?.constructor?.name || '未创建') +
        '，页面: ' + (document.visibilityState || 'unknown')));

    function validName(name) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) {
            throw new Error('Invalid save name: ' + name);
        }
        return name;
    }
    const has = name => Object.prototype.hasOwnProperty.call(cache, name);
    const hasFile = name => Object.prototype.hasOwnProperty.call(meta, name);
    function forget(name) {
        if (has(name)) cacheBytes -= cache[name].length * 2;
        delete cache[name];
        cacheOrder.delete(name);
    }
    function trimCache() {
        for (const name of cacheOrder.keys()) {
            if (cacheBytes <= cacheLimit) break;
            if (!Object.prototype.hasOwnProperty.call(pending, name)) forget(name);
        }
    }
    function remember(name, text) {
        forget(name);
        cache[name] = text;
        cacheOrder.set(name, true);
        cacheBytes += text.length * 2;
        trimCache();
    }
    function cached(name) {
        cacheOrder.delete(name);
        cacheOrder.set(name, true);
        return cache[name];
    }
    function update(name, value) {
        revisions.set(name, (revisions.get(name) || 0) + 1);
        if (value === null) { forget(name); delete meta[name]; }
        else { meta[name] = {size: String(value).length}; remember(name, value); }
    }
    for (const [name, text] of Object.entries(bootstrap.startupSaves || {})) {
        if (hasFile(name) && typeof text === 'string') remember(name, text);
    }
    delete bootstrap.startupSaves;

    function readFileSync(name) {
        if (has(name)) return cached(name);
        if (!hasFile(name)) return null;
        // MV and its plugins require a synchronous return value. The loopback
        // server runs on a native background queue, independent of this JS thread.
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/save/' + encodeURIComponent(name), false);
        try { xhr.send(null); }
        catch (error) {
            throw new Error('同步存档读取失败: ' + name + ': ' + describe(error));
        }
        if (xhr.status !== 200) throw new Error('存档读取失败 HTTP ' + xhr.status + ': ' + name);
        const text = xhr.responseText;
        remember(name, text);
        return text;
    }
    async function request(name, value) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await fetch('/save/' + encodeURIComponent(name), {
                method: value === null ? 'DELETE' : 'PUT',
                headers: {'Content-Type': 'text/plain; charset=utf-8', 'X-Emu-Session': bootstrap.session},
                body: value === null ? undefined : value,
                signal: controller.signal
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);
        } catch (error) {
            if (controller.signal.aborted) throw new Error('存档写回超时（10秒）: ' + name);
            throw error;
        } finally { clearTimeout(timeout); }
    }
    function enqueue(name, operation) {
        const previous = queues.get(name) || Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        queues.set(name, next);
        const cleanup = () => { if (queues.get(name) === next) queues.delete(name); };
        next.then(cleanup, cleanup);
        return next;
    }
    async function prefetchOne(name) {
        const file = validName(name).toLowerCase();
        if (has(file)) return cached(file);
        if (!hasFile(file)) throw new Error('存档不存在: ' + file);
        const revision = revisions.get(file) || 0;
        const resp = await fetch('/save/' + encodeURIComponent(file));
        if (!resp.ok) throw new Error('存档读取失败 HTTP ' + resp.status + ': ' + file);
        const text = await resp.text();
        if ((revisions.get(file) || 0) !== revision) {
            if (!hasFile(file)) throw new Error('存档不存在: ' + file);
            return prefetchOne(file);
        }
        remember(file, text);
        return text;
    }
    window.__emuSaveCacheStats = () => ({bytes: cacheBytes, limit: cacheLimit, files: cacheOrder.size});
    window.__emuFlushSaves = () => Promise.allSettled([...queues.values()]);
    function flush(name, value) {
        return enqueue(name, async () => {
            await request(name, value);
            // An older completed write must not remove a newer pending write.
            if (pending[name] === value) {
                localStorage.removeItem(prefix + name);
                for (const key of journalAliases.get(name) || []) localStorage.removeItem(key);
                journalAliases.delete(name);
                delete pending[name];
                trimCache();
            }
        }).catch(error => {
            log('error', '存档未写回磁盘（已保留本地副本）: ' + name + ': ' + describe(error));
        });
    }
    function writeDirectSync(name, value) {
        const xhr = new XMLHttpRequest();
        xhr.open(value === null ? 'DELETE' : 'PUT', '/save/' + encodeURIComponent(name), false);
        if (typeof xhr.setRequestHeader === 'function') {
            xhr.setRequestHeader('X-Emu-Session', bootstrap.session);
            if (value !== null) xhr.setRequestHeader('Content-Type', 'text/plain; charset=utf-8');
        }
        xhr.send(value === null ? null : value);
        return xhr.status === 200 && xhr.responseText === 'OK';
    }
    function writeMV(name, value) {
        // MV's API is synchronous. Journal first, then acknowledge to the engine.
        // 若大存档触发 localStorage 5MB 配额限制，自动降级为同步直通写入原生磁盘，避免存盘失败。
        try {
            localStorage.setItem(prefix + name, JSON.stringify(value));
            pending[name] = value;
            update(name, value);
            flush(name, value);
            return;
        } catch (storageError) {
            let writtenDirectly = false;
            try { writtenDirectly = writeDirectSync(name, value); } catch (_) {}
            if (!writtenDirectly) throw storageError;
            try { localStorage.removeItem(prefix + name); } catch (_) {}
            for (const key of journalAliases.get(name) || []) {
                try { localStorage.removeItem(key); } catch (_) {}
            }
            journalAliases.delete(name);
            delete pending[name];
            update(name, value);
            log('info', '存档体积较大，已绕过 localStorage 配额直通写入磁盘: ' + name);
        }
    }
    function trimSaveCache(urgent = false) {
        for (const name of [...cacheOrder.keys()]) {
            if (Object.prototype.hasOwnProperty.call(pending, name)) continue;
            // 始终保留小体积高频核心索引，优先释放大体积存档槽位正文和 .bak 备份
            if (urgent ? (name !== 'config.rpgsave' && name !== 'global.rpgsave')
                       : (/^file\d+\.rpgsave(\.bak)?$/.test(name) || name.endsWith('.bak'))) {
                forget(name);
            }
        }
    }
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key.startsWith(prefix)) continue;
            try {
                const name = validName(key.slice(prefix.length)).toLowerCase();
                if (key !== prefix + name) {
                    if (!journalAliases.has(name)) journalAliases.set(name, new Set());
                    journalAliases.get(name).add(key);
                }
                const value = JSON.parse(localStorage.getItem(key));
                if (value !== null && typeof value !== 'string') throw new Error('Invalid pending save: ' + name);
                pending[name] = value;
                update(name, value);
            } catch (error) { log('error', '待写回记录损坏: ' + key + ': ' + describe(error)); }
        }
        for (const name of Object.keys(pending)) flush(name, pending[name]);
    } catch (error) { log('error', '无法恢复待写回存档: ' + describe(error)); }
    log('info', '存档元信息已就绪（游戏脚本执行前），文件数: ' + Object.keys(meta).length + '，正文按需加载');

    function mvName(id) {
        // 原版 MV 从不校验存档 id（'file%1.rpgsave'.format(id) 直接拼字符串），
        // 插件（如 XdRs_GlobalData）会用字符串 key 调 StorageManager.load/save。
        // 这里永不抛错：整数走原版命名，非常规 key 清洗成稳定的文件名。
        const n = typeof id === 'number' ? id : Number(id);
        if (Number.isInteger(n)) {
            return n < 0 ? 'config.rpgsave' : n === 0 ? 'global.rpgsave' : 'file' + n + '.rpgsave';
        }
        const key = String(id).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'custom';
        return ('plugin_' + key + '.rpgsave').toLowerCase();
    }
    function readRaw(name) {
        const raw = readFileSync(name);
        const trimmed = String(raw).trim();
        const json = /^[\[{]/.test(trimmed) ? trimmed : window.LZString.decompressFromBase64(raw);
        if (!json) throw new Error('存档解压失败: ' + name);
        // Validate here so corrupt config/global data gets a filename in the log.
        try { JSON.parse(json); } catch (_) { throw new Error('存档 JSON 无效: ' + name); }
        return json;
    }
    function readMV(id) {
        const name = mvName(id);
        if (!hasFile(name)) return null;
        return readRaw(name);
    }
    function migrateMV(sm) {
        // Old versions also saved to shared browser keys. Only import entries
        // whose title/globalId match this game, and never overwrite disk saves.
        const marker = 'emu.migrated.' + bootstrap.namespace;
        if (!bootstrap.gameTitle || !sm.webStorageKey || !window.DataManager) return;
        try {
            if (localStorage.getItem(marker)) return;
            const raw = localStorage.getItem(sm.webStorageKey(0));
            if (!raw) return;
            const legacy = JSON.parse(window.LZString.decompressFromBase64(raw));
            if (!Array.isArray(legacy)) return;
            const info = hasFile('global.rpgsave') ? JSON.parse(readMV(0)) : [];
            if (!Array.isArray(info)) throw new Error('global.rpgsave 必须是存档索引数组');
            let imported = false;
            for (let id = 1; id < legacy.length; id++) {
                if (legacy[id]?.title !== bootstrap.gameTitle || legacy[id]?.globalId !== window.DataManager._globalId) continue;
                const name = mvName(id);
                if (!hasFile(name) && pending[name] !== null) {
                    const content = localStorage.getItem(sm.webStorageKey(id));
                    if (!content) continue;
                    JSON.parse(window.LZString.decompressFromBase64(content));
                    writeMV(name, content);
                    imported = true;
                }
                if (!info[id]) {
                    info[id] = legacy[id];
                    imported = true;
                }
            }
            if (imported) {
                writeMV('global.rpgsave', window.LZString.compressToBase64(JSON.stringify(info)));
                // The per-game journal is already durable, even if disk flush fails.
                localStorage.setItem(marker, '1');
                log('info', '已恢复属于本游戏的旧浏览器存档');
            }
        } catch (error) { log('error', '旧浏览器存档恢复失败: ' + describe(error)); }
    }
    function installStorage() {
        const sm = window.StorageManager;
        if (!sm || sm.__emuStorage) return;
        const mv = window.Utils?.RPGMAKER_NAME !== 'MZ' && typeof sm.load === 'function' && typeof sm.save === 'function' && typeof sm.localFilePath === 'function';
        const mz = typeof sm.loadZip === 'function' && typeof sm.saveZip === 'function';
        if (!mv && !mz) return; // Wait until the managers script has finished.
        if (mv) {
            migrateMV(sm);
            sm.load = sm.loadFromLocalFile = readMV;
            sm.save = sm.saveToLocalFile = function (id, json) {
                // 轻量首尾校验替代全树 JSON.parse，避免大存档存盘瞬间额外分配几十 MB 临时对象
                if (typeof json !== 'string') throw new Error('无效的存档内容');
                const trimmed = json.trim();
                if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
                      (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
                    throw new Error('无效的存档 JSON 格式');
                }
                writeMV(mvName(id), window.LZString.compressToBase64(json));
            };
            sm.exists = sm.localFileExists = id => hasFile(mvName(id));
            sm.remove = sm.removeLocalFile = id => writeMV(mvName(id), null);
            sm.backup = id => {
                const name = mvName(id);
                if (hasFile(name)) writeMV(name + '.bak', readFileSync(name));
            };
            sm.backupExists = id => hasFile(mvName(id) + '.bak');
            sm.cleanBackup = id => writeMV(mvName(id) + '.bak', null);
            sm.restoreBackup = id => {
                const name = mvName(id);
                if (hasFile(name + '.bak')) {
                    writeMV(name, readFileSync(name + '.bak'));
                    writeMV(name + '.bak', null);
                }
            };
        } else {
            const nameFor = name => validName(name).toLowerCase() + '.rmmzsave';
            // Keep the engine's IndexedDB key initialization and codecs intact.
            // Its forage keys include the game's ID, unlike MV's legacy keys.
            sm.loadZip = sm.loadFromLocalFile = async name => {
                const file = nameFor(name);
                if (queues.has(file)) await queues.get(file);
                if (hasFile(file)) return prefetchOne(file);
                if (sm.loadFromForage) return sm.loadFromForage(name);
                throw new Error('存档不存在: ' + file);
            };
            sm.saveZip = sm.saveToLocalFile = (name, zip) => {
                const file = nameFor(name);
                return enqueue(file, async () => {
                    await request(file, zip);
                    update(file, zip);
                }).catch(error => {
                    log('error', '保存失败: ' + file + ': ' + describe(error));
                    throw error;
                });
            };
            // MZ exists/localFileExists are synchronous booleans, not Promises.
            sm.exists = sm.localFileExists = name => hasFile(nameFor(name)) || !!sm.forageExists?.(name);
            sm.remove = sm.removeLocalFile = name => {
                const file = nameFor(name);
                return enqueue(file, async () => {
                    await request(file, null);
                    if (sm.removeForage) await sm.removeForage(name);
                    update(file, null);
                });
            };
        }
        sm.__emuStorage = mv ? 'MV' : 'MZ';
        log('info', sm.__emuStorage + ' 磁盘存档接口已安装');
    }

    // 读档诊断：只读、不写盘、不泄露存档正文。标题画面就绪后自动跑一次，
    // 用户也可在控制台手动调用 window.__emuSaveDiag()。
    function saveDiag() {
        const report = {engine: window.Utils?.RPGMAKER_NAME || null, files: [], game: null, slots: []};
        try {
            for (const name of Object.keys(meta).sort()) {
                const entry = {name, size: (meta[name] && meta[name].size) ?? 0, stage: has(name) ? 'ok' : 'not-loaded'};
                try {
                    if (!has(name)) { report.files.push(entry); continue; }
                    const data = JSON.parse(readRaw(name));
                    if (name === 'global.rpgsave') {
                        entry.kind = 'global-index';
                        entry.isArray = Array.isArray(data);
                        if (Array.isArray(data)) {
                            entry.slots = data.map((s, i) => s ? {
                                id: i, title: s.title ?? null, globalId: s.globalId ?? null,
                                hasChars: Array.isArray(s.characters), playtime: s.playtime ?? null
                            } : null).filter(Boolean);
                        }
                    } else if (/^file\d+\.rpgsave$/.test(name)) {
                        entry.kind = 'savefile';
                        entry.topKeys = data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : null;
                    } else {
                        entry.kind = 'other';
                    }
                } catch (error) { entry.stage = 'error'; entry.error = describe(error).slice(0, 200); }
                report.files.push(entry);
            }
            const dm = window.DataManager, sm = window.StorageManager;
            const existsConsistent = !!sm && [0, 1, 5].every(id => {
                try { return !!sm.exists?.(id) === hasFile(mvName(id)); } catch (_) { return false; }
            });
            report.game = {
                title: window.$dataSystem?.gameTitle ?? null,
                globalId: dm?._globalId ?? null,
                storage: sm?.__emuStorage || null,
                // 插件可能在我们之后又替换掉 StorageManager 接口（如走 localStorage 的云存档插件）
                loadFn: !sm ? null : (sm.load === readMV ? 'emu' : String(sm.load?.name || typeof sm.load)),
                existsConsistent,
                saveFn: !sm ? null : String(sm.save?.name || typeof sm.save)
            };
            try {
                const webKeys = [];
                for (const k of ['RPG Global', 'RPG Config', 'RPG File1', 'RPG File2', 'RPG File3', 'RPG File4', 'RPG File5']) {
                    if (localStorage.getItem(k) !== null) webKeys.push(k);
                }
                report.webStorageKeys = webKeys;
            } catch (_) { report.webStorageKeys = 'unreadable'; }
            const max = typeof dm?.maxSavefiles === 'function' ? dm.maxSavefiles() : 20;
            for (let id = 1; id <= max; id++) {
                const slot = {id};
                try { slot.exists = !!sm?.exists?.(id); }
                catch (error) { slot.exists = 'error: ' + describe(error).slice(0, 120); }
                try {
                    const info = dm?.loadSavefileInfo?.(id);
                    slot.info = info ? {title: info.title ?? null, globalId: info.globalId ?? null} : null;
                } catch (error) { slot.info = 'error: ' + describe(error).slice(0, 120); }
                try { slot.thisGame = !!dm?.isThisGameFile?.(id); }
                catch (error) { slot.thisGame = 'error: ' + describe(error).slice(0, 120); }
                report.slots.push(slot);
            }
        } catch (error) { report.fatal = describe(error).slice(0, 200); }
        return report;
    }
    let diagDone = false;
    window.__emuSaveDiag = () => {
        const report = saveDiag();
        log('warning', '存档诊断: ' + JSON.stringify(report));
        return report;
    };

    function wrap(object, name, make) {
        const original = object?.[name];
        if (typeof original !== 'function' || original.__emuObserved) return;
        const wrapped = make(original);
        wrapped.__emuObserved = true;
        object[name] = wrapped;
    }

    // Include detached canvases without keeping them alive.
    const trackedCanvases = new Set();
    const seenCanvasObjects = new WeakSet();
    const tintCanvases = new WeakSet();
    // PIXI 4's stock WebGL extractor returns a fresh CanvasRenderTarget for each
    // readback. Custom extractors can return a pooled or shared surface.
    const snapshotExtractors = new WeakMap();
    window.__emuDrawWebGLSnapshot = (context, extract, texture) => {
        const method = extract.canvas;
        if (!snapshotExtractors.has(method)) {
            const source = Function.prototype.toString.call(method);
            snapshotExtractors.set(method, source.includes('var canvasBuffer = new core.CanvasRenderTarget(width, height);') &&
                /return canvasBuffer\.canvas;\s*\}$/.test(source));
        }
        const canvas = method.call(extract, texture);
        try { context.drawImage(canvas, 0, 0); }
        finally {
            if (snapshotExtractors.get(method)) canvas.width = canvas.height = 1;
        }
    };
    const particlePalettes = new WeakMap();
    // YEP's desktop optimization defaults all mobile devices to Canvas. Let
    // PIXI auto-detect only for the stock MV predicate. Honor plugin overrides.
    window.__emuPreferMVCanvas = manager => {
        const policy = manager.shouldUseCanvasRenderer;
        if (/^function\s*\(\s*\)\s*\{\s*return\s+Utils\.isMobileDevice\(\)\s*;?\s*\}$/.test(Function.prototype.toString.call(policy))) {
            return false;
        }
        return policy.call(manager);
    };

    function particleTint(texture, color) {
        let palette = particlePalettes.get(texture);
        if (!palette) {
            palette = [];
            particlePalettes.set(texture, palette);
        }
        // PIXI 4 caches a full frame for every distinct tint on each texture.
        // Reserve palette entries for visibly different colors during a gradient.
        const frame = texture._frame;
        const resolution = texture.baseTexture?.resolution || 1;
        const bytes = Math.max(1, frame.width * frame.height * resolution * resolution * 4);
        const limit = Math.max(1, Math.min(32, Math.floor(8 * 1048576 / bytes)));
        let nearest = color, distance = Infinity;
        for (const entry of palette) {
            const dr = (entry >> 16 & 255) - (color >> 16 & 255);
            const dg = (entry >> 8 & 255) - (color >> 8 & 255);
            const db = (entry & 255) - (color & 255);
            const delta = dr * dr + dg * dg + db * db;
            if (delta < distance) { distance = delta; nearest = entry; }
        }
        if (distance <= 24 * 24 || palette.length >= limit) return nearest;
        palette.push(color);
        return color;
    }

    function rendererName() {
        const renderer = window.Graphics?._renderer;
        if (!renderer) return '未初始化';
        if (renderer.gl || window.Graphics.isWebGL?.()) return 'WebGL';
        return renderer.context ? 'Canvas' : '未知';
    }
    const maxTrackedCanvases = 4096;
    function registerCanvas(el) {
        if (!el || typeof WeakRef !== 'function' || seenCanvasObjects.has(el)) return;
        seenCanvasObjects.add(el);
        if (trackedCanvases.size >= maxTrackedCanvases) trackedCanvases.delete(trackedCanvases.values().next().value);
        trackedCanvases.add(new WeakRef(el));
    }
    function enableInlineVideo(element) {
        if (element?.localName === 'video' && element.playsInline === false) {
            element.playsInline = true;
        }
    }
    // Parser-created autoplay videos can start without a JavaScript play() call.
    document.addEventListener('loadstart', event => enableInlineVideo(event.target), true);
    function hookElementCreation() {
        const proto = window.Document?.prototype;
        const target = proto && typeof proto.createElement === 'function' ? proto :
            (document && typeof document.createElement === 'function' ? document : null);
        if (!target) return;
        wrap(target, 'createElement', original => function (tagName, ...rest) {
            const el = original.call(this, tagName, ...rest);
            if (typeof tagName === 'string' && tagName.toLowerCase() === 'canvas') {
                registerCanvas(el);
            } else enableInlineVideo(el);
            return el;
        });
    }
    let viewportInstalled = false;
    let resizeTimer;
    let viewportSize = '';
    window.__emuRefreshViewport = () => {
        if (hostPaused || document.hidden) return;
        const graphics = window.Graphics;
        if (!graphics || !graphics._canvas || !window.innerWidth || !window.innerHeight) return;
        const size = window.innerWidth + 'x' + window.innerHeight;
        if (size === viewportSize) return;
        // Keep engine resolution and plugin resize hooks; only refresh its display
        // fit after WebKit has the final viewport dimensions.
        if (typeof graphics._onWindowResize === 'function') graphics._onWindowResize();
        viewportSize = size;
    };
    function scheduleViewportRefresh() {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(window.__emuRefreshViewport, 250);
    }
    function installViewport() {
        if (viewportInstalled || !window.Graphics || !document.head || !window.Utils?.RPGMAKER_NAME) return;
        let meta = document.querySelector('meta[name="viewport"]');
        if (!meta) {
            meta = document.createElement('meta');
            meta.name = 'viewport';
            document.head.appendChild(meta);
        }
        // A fixed-width layout viewport plus WebKit page zoom competes with the
        // RPG engine's own canvas scaling when the device rotates.
        meta.content = 'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
        viewportInstalled = true;
        window.addEventListener('resize', scheduleViewportRefresh);
        window.addEventListener('orientationchange', scheduleViewportRefresh);
        window.visualViewport?.addEventListener('resize', scheduleViewportRefresh);
        scheduleViewportRefresh();
    }
    const heldKeys = new Map();
    const titleFrames = new WeakMap();
    const actionFrames = new WeakMap();
    let performanceEnabled = false;
    let previousFrameTime = 0;
    let frameIntervals = [];
    window.__emuStopPerformance = () => {
        performanceEnabled = false;
        previousFrameTime = 0;
        frameIntervals = [];
    };
    window.__emuPerformance = () => {
        performanceEnabled = true;
        const samples = frameIntervals;
        frameIntervals = [];
        const mean = samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : 0;
        const sorted = samples.slice().sort((a, b) => a - b);
        let diag = null;
        try { diag = sampleMemory(); } catch (_) {}
        return {
            fps: mean ? Math.round(1000 / mean) : 0,
            frameMs: Math.round(mean * 10) / 10,
            p95Ms: Math.round((sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] || 0) * 10) / 10,
            slowFrames: samples.filter(ms => ms > 50).length,
            scene: window.SceneManager?._scene?.constructor?.name || '未创建',
            renderer: rendererName(),
            imageCount: diag?.cachedImages ?? 0, titleFrameCount: diag?.titleFrameCount ?? 0,
            pixelMiB: diag?.pixelMiB ?? 0,
            webkitEstMiB: diag?.webkitEstMiB ?? 0,
            gpuTextureCount: diag?.gpuTextureCount ?? 0,
            gpuTextureMiB: diag?.gpuTextureMiB ?? 0,
            filterFboCount: diag?.filterFboCount ?? 0,
            filterFboMiB: diag?.filterFboMiB ?? 0,
            canvasCount: diag?.canvasCount ?? 0,
            canvasMiB: diag?.canvasPixelMiB ?? 0,
            reservedCount: diag?.reserved ?? 0,
            emitterCount: diag?.emitterCount ?? 0,
            particleCount: diag?.particleCount ?? 0,
            loadedFonts: diag?.loadedFonts ?? 0,
            webglContexts: diag?.webglContexts ?? 0,
            heapMiB: window.performance?.memory ? Math.round(window.performance.memory.usedJSHeapSize / 1048576) : null,
            pendingWrites: queues.size, paused: hostPaused
        };
    };
    function trimReuseImagePool(max = 8) {
        const pool = window.Bitmap?._reuseImages;
        if (!Array.isArray(pool) || pool.length <= max) return;
        while (pool.length > max) {
            const img = pool.pop();
            if (img) {
                try {
                    if (img.src && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
                    img.src = '';
                } catch (_) {}
            }
        }
    }
    // 仅用于 100% 确认已独占/已从父容器替换下来的 Bitmap（绝不用于 ImageManager 共享缓存），
    // 同时释放 GPU 纹理、2D Canvas IOSurface 和 CPU 解码图像。
    function disposeOwnedBitmap(bitmap) {
        if (!bitmap) return;
        try { (bitmap.__baseTexture || bitmap._baseTexture)?.dispose?.(); } catch (_) {}
        try {
            const canvas = bitmap.__canvas;
            if (canvas && typeof canvas === 'object') {
                canvas.width = 1;
                canvas.height = 1;
            }
        } catch (_) {}
        try {
            if (bitmap._image) {
                if (bitmap.isReady?.() && typeof bitmap._clearImgInstance === 'function') {
                    bitmap._clearImgInstance();
                } else if (bitmap._image.src) {
                    if (bitmap._image.src.startsWith('blob:')) URL.revokeObjectURL(bitmap._image.src);
                    bitmap._image.src = '';
                }
                trimReuseImagePool(8);
            }
        } catch (_) {}
    }
    function releasePrivateBitmap(bitmap) {
        if (!bitmap?.__emuPrivate) return;
        disposeOwnedBitmap(bitmap);
    }
    window.__emuTitleFrame = (data, index) => {
        let frames = titleFrames.get(data);
        if (!frames) { frames = new Map(); titleFrames.set(data, frames); }
        const count = data.src_img.length;
        if (!count) throw new Error('标题动画未配置图片');
        const wanted = [index, (index + (data.back_run ? count - 1 : 1)) % count];
        for (const id of wanted) {
            if (!frames.has(id)) {
                const bitmap = window.Bitmap.load(data.src_img_file + data.src_img[id] + '.png');
                bitmap.__emuPrivate = true;
                bitmap.smooth = data.smooth;
                if (data.tint) bitmap.addLoadListener(() => bitmap.rotateHue(data.tint));
                frames.set(id, bitmap);
            }
        }
        // Avoid ImageManager's shared cache: the plugin previously pinned every
        // full-resolution bitmap both in Game_Temp and in its title sprite data.
        for (const [id, bitmap] of frames.entries()) {
            if (!wanted.includes(id)) {
                frames.delete(id);
                releasePrivateBitmap(bitmap);
            }
        }
        const current = frames.get(index);
        if (current.isError?.()) throw new Error('标题动画图片读取失败: ' + data.src_img[index]);
        return current;
    };
    window.__emuActionFrame = controller => {
        if (!controller) return null;
        const path = controller._drill_curBitmapPath || '';
        const name = controller._drill_curBitmapName || '';
        const tint = controller._drill_curBitmapTint || 0;
        const smooth = !!controller._drill_curBitmapSmooth;
        if (!name) {
            return window.ImageManager?.loadEmptyBitmap ? window.ImageManager.loadEmptyBitmap() :
                window.ImageManager?.loadBitmap?.(path, '', tint, smooth) || null;
        }
        let frames = actionFrames.get(controller);
        if (!frames) { frames = new Map(); actionFrames.set(controller, frames); }
        const makeKey = (p, n, t, s) => `${p}${n}:${t}:${s ? 1 : 0}`;
        const load = (p, n, t, s) => {
            if (window.Bitmap?.load) {
                const bitmap = window.Bitmap.load(p + encodeURIComponent(n) + '.png');
                bitmap.__emuPrivate = true;
                bitmap.smooth = s;
                if (t && typeof bitmap.addLoadListener === 'function') {
                    bitmap.addLoadListener(() => bitmap.rotateHue?.(t));
                }
                return bitmap;
            }
            return window.ImageManager?.loadBitmap?.(p, n, t, s) || null;
        };
        const currentKey = makeKey(path, name, tint, smooth);
        const wanted = [currentKey];
        const unit = controller.drill_controllerMain_Act_isPlayingAct?.() ?
            controller._drill_act_curController :
            controller.drill_controllerMain_Node_getCurState_Private?.();
        const unitData = unit?.drill_data?.();
        const list = Array.isArray(unitData?.gif_src) ? unitData.gif_src : null;
        if (list && list.length > 1) {
            const curIdx = (typeof unit._drill_curIndex === 'number' && list[unit._drill_curIndex] === name) ?
                unit._drill_curIndex : list.indexOf(name);
            if (curIdx >= 0) {
                const nextIdx = (curIdx + (unitData.gif_back_run ? list.length - 1 : 1)) % list.length;
                const nextName = list[nextIdx];
                if (nextName) {
                    const nextPath = unitData.gif_src_file || path;
                    const nextTint = unitData.tint ?? tint;
                    const nextSmooth = unitData.smooth !== undefined ? !!unitData.smooth : smooth;
                    const nextKey = makeKey(nextPath, nextName, nextTint, nextSmooth);
                    if (nextKey !== currentKey) wanted.push(nextKey);
                    if (!frames.has(nextKey)) frames.set(nextKey, load(nextPath, nextName, nextTint, nextSmooth));
                }
            }
        }
        if (!frames.has(currentKey)) frames.set(currentKey, load(path, name, tint, smooth));
        for (const [key, bitmap] of frames.entries()) {
            if (!wanted.includes(key)) {
                frames.delete(key);
                releasePrivateBitmap(bitmap);
            }
        }
        const current = frames.get(currentKey);
        if (current?.isError?.()) throw new Error('动作序列图片读取失败: ' + name);
        return current;
    };
    function keyNumber(key, code) {
        if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
        if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
        if (/^F([1-9]|1[0-2])$/.test(code)) return 111 + Number(code.slice(1));
        const codes = {Enter: 13, Escape: 27, Space: 32, Tab: 9, Backspace: 8,
            ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
            AltLeft: 18, AltRight: 18, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39,
            ArrowDown: 40, PageUp: 33, PageDown: 34, Home: 36, End: 35, Delete: 46,
            Quote: 222, Backslash: 220, Semicolon: 186, Comma: 188, Period: 190,
            Slash: 191, Backquote: 192, BracketLeft: 219, BracketRight: 221, Minus: 189, Equal: 187};
        return codes[code] || codes[key] || ({Shift: 16, Control: 17, Alt: 18, ' ': 32})[key] ||
            (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    }
    function dispatchKey(entry, down) {
        const modifier = prefix => [...heldKeys.keys()].some(code => code.startsWith(prefix));
        const event = new KeyboardEvent(down ? 'keydown' : 'keyup', {
            key: entry.key, code: entry.code, keyCode: entry.number, which: entry.number,
            bubbles: true, cancelable: true, shiftKey: modifier('Shift'),
            ctrlKey: modifier('Control'), altKey: modifier('Alt'), metaKey: modifier('Meta')
        });
        Object.defineProperty(event, 'keyCode', {get: () => entry.number});
        Object.defineProperty(event, 'which', {get: () => entry.number});
        // One bubbling event reaches element, document and window listeners once.
        (document.activeElement || document).dispatchEvent(event);
    }
    window.__emuKeyEvent = (key, code, down) => {
        let entry = heldKeys.get(code);
        if (down) {
            if (entry) { entry.release = false; return; }
            entry = {key, code, number: keyNumber(key, code), sampled: false, release: false};
            heldKeys.set(code, entry);
            for (const context of new Set([window.WebAudio?._context, window.AudioManager?._context])) {
                if (context?.state === 'suspended') context.resume().catch(error => log('warning', describe(error)));
            }
            dispatchKey(entry, true);
        } else if (entry) {
            // MV/MZ sample held state once per frame. A tap ending before that
            // sample otherwise disappears entirely, especially on slow maps.
            if (window.Input?.update && !entry.sampled) entry.release = true;
            else { heldKeys.delete(code); dispatchKey(entry, false); }
        }
    };
    window.__emuReleaseKeys = () => {
        const entries = [...heldKeys.values()];
        heldKeys.clear();
        for (const entry of entries) dispatchKey(entry, false);
    };
    window.addEventListener('blur', window.__emuReleaseKeys);
    window.addEventListener('pagehide', window.__emuReleaseKeys);
    let hostPaused = false;
    let monitor = null;
    let monitorStopped = false;
    let resumeScene = false;
    let pausedAudio = [];
    let pausedMedia = [];
    let pendingSceneFrame = null;
    let resumeStartedAt = null;
    window.__emuSetPaused = paused => {
        if (hostPaused === paused) return;
        hostPaused = paused;
        const manager = window.SceneManager;
        if (paused) {
            clearTimeout(monitor);
            window.__emuReleaseKeys();
            resumeScene = !!manager && !manager._stopped;
            if (resumeScene) manager.stop?.();
            pausedAudio = [...new Set([window.WebAudio?._context, window.AudioManager?._context])]
                .filter(context => context?.state === 'running');
            for (const context of pausedAudio) context.suspend().catch(error => log('warning', describe(error)));
            pausedMedia = [...(document.querySelectorAll?.('audio, video') || [])].filter(media => !media.paused);
            for (const media of pausedMedia) media.pause();
        } else {
            install();
            scheduleMonitor();
            scheduleViewportRefresh();
            if (resumeScene) {
                resumeStartedAt = Date.now();
                manager?.resume?.();
                // Plugins may replace updateMain without updating resume's clock.
                if (typeof manager?._currentTime === 'number') {
                    const clock = manager._getTimeInMs || manager._getTimeInMsWithoutMobileSafari;
                    if (typeof clock === 'function') manager._currentTime = clock.call(manager);
                }
                if (typeof manager?._accumulator === 'number') manager._accumulator = 0;
                previousFrameTime = 0;
            }
            resumeScene = false;
            for (const context of pausedAudio) context.resume().catch(error => log('warning', describe(error)));
            pausedAudio = [];
            for (const media of pausedMedia) media.play()?.catch(error => log('warning', describe(error)));
            pausedMedia = [];
        }
    };
    // MV's browser index assumes shared localStorage. Our files are already
    // isolated by game directory, like desktop MV. Repair only the in-memory
    // index view; never rewrite imported saves merely by opening the title.
    const inspectedSlots = new Map();
    function repairMVIndex(info, dm) {
        if (window.StorageManager?.__emuStorage !== 'MV' || !window.$dataSystem) return info;
        const result = Array.isArray(info) ? info.slice() : [];
        for (let id = 1; id <= dm.maxSavefiles(); id++) {
            const name = mvName(id);
            if (!hasFile(name)) continue;
            const previous = result[id];
            if (previous?.globalId === dm._globalId && previous?.title === window.$dataSystem.gameTitle) continue;
            let inspected = inspectedSlots.get(name);
            const revision = revisions.get(name) || 0;
            if (!inspected || inspected.revision !== revision) {
                inspected = {revision, valid: false};
                try {
                    const data = JSON.parse(readRaw(name));
                    // Do not enable Continue for arbitrary JSON/config/plugin files.
                    inspected.valid = ['system', 'screen', 'timer', 'switches', 'variables',
                        'selfSwitches', 'actors', 'party', 'map', 'player'].every(key =>
                        data?.[key] && typeof data[key] === 'object' && !Array.isArray(data[key]));
                    if (!inspected.valid) throw new Error('缺少 MV 游戏存档必要字段');
                    log('warning', '已恢复存档索引（仅内存）: ' + name +
                        (previous ? '，按当前游戏目录识别旧标题/标识' : '，原索引缺失'));
                } catch (error) { log('error', '无法恢复存档索引: ' + name + ': ' + describe(error)); }
                inspectedSlots.set(name, inspected);
            }
            if (inspected.valid) result[id] = Object.assign({characters: [], faces: [], playtime: '', timestamp: 0}, previous, {
                globalId: dm._globalId, title: window.$dataSystem.gameTitle
            });
        }
        return result;
    }

    // MARK: - 深度显存与内存优化引擎 (iOS WebKit VRAM & Memory Guard)
    let lastPurgeAt = 0;
    let lastExecutionPhase = '启动初始化';
    let lastSentPhase = '';
    let lastTelemetryAt = -Infinity;
    let lastPhaseAt = -Infinity;
    let memorySample = null;
    let memorySampleAt = -Infinity;
    const fireworksLaunching = new WeakSet();
    const knownMainRendererMaskUpdates = new WeakSet();

    function sampleMemory(fresh = false) {
        const now = Date.now();
        if (fresh || !memorySample || now - memorySampleAt >= 1000 || now < memorySampleAt) {
            memorySample = window.__emuMemoryDiag();
            memorySampleAt = now;
        }
        return memorySample;
    }

    function memoryRenderers() {
        return new Set([
            window.Graphics?._renderer,
            window.Drill_LIl_Renderer?._drill_LIl_renderer,
            window.Drill_CODM_Renderer?._drill_renderer
        ]);
    }

    window.__emuMemoryDiag = () => {
        const groups = new Map(), seen = new Set(), reservedBitmaps = new Set();
        // 图片缓存里的 Bitmap 背后那张 GPU 纹理：后面扫 PIXI 纹理缓存时
        // 见到同一张就跳过，只计插件自建、不在 ImageManager 里的那部分。
        const imageBaseTextures = new Set();
        let count = 0, pending = 0, reserved = 0, pixels = 0, imageOnlyPixels = 0;
        const add = (key, bitmap, reservation) => {
            if (bitmap && reservation && !reservedBitmaps.has(bitmap)) {
                reservedBitmaps.add(bitmap);
                reserved++;
            }
            if (!bitmap || seen.has(bitmap)) return;
            seen.add(bitmap);
            count++;
            if (bitmap.isReady && !bitmap.isReady()) pending++;
            const size = (bitmap.width || 0) * (bitmap.height || 0) * 4;
            pixels += size;
            // Some MV private properties are lazy getters that allocate on read.
            const canvas = bitmap.__canvas || Object.getOwnPropertyDescriptor(bitmap, '_canvas')?.value;
            if (canvas) registerCanvas(canvas);
            if (!canvas || bitmap._image) imageOnlyPixels += size;
            try {
                const base = bitmap.__baseTexture || Object.getOwnPropertyDescriptor(bitmap, '_baseTexture')?.value;
                if (base) imageBaseTextures.add(base);
            } catch (_) {}
            const folder = String(key).split('/').slice(0, -1).join('/') || '(其他)';
            const group = groups.get(folder) || {folder, count: 0, bytes: 0};
            group.count++; group.bytes += size;
            groups.set(folder, group);
        };
        for (const [key, item] of Object.entries(window.ImageManager?._imageCache?._items || {})) {
            add(key, item?.bitmap, item?.reservationId);
        }
        for (const [key, bitmap] of Object.entries(window.ImageManager?._cache || {})) {
            if (typeof bitmap?.isReady === 'function') add(key, bitmap, false);
        }
        let titleFrameCount = 0;
        for (const data of window.SceneManager?._scene?._drill_TTG_dataTank || []) {
            for (const bitmap of titleFrames.get(data)?.values() || []) {
                add(data.src_img_file || 'img/titles1/', bitmap, false);
                titleFrameCount++;
            }
        }
        // 全量画布账本（包含 DOM 画布 + WeakRef 捕获的离屏 2D 画布，跳过已折叠为 1x1 的释放态画布）
        let canvasCount = 0, canvasPixels = 0, tintCanvasBytes = 0, tintCanvasCount = 0;
        const canvasSizes = new Map();
        try {
            const seenCanvases = new Set();
            const collectCanvas = (c, fromDom) => {
                if (!c || seenCanvases.has(c)) return;
                seenCanvases.add(c);
                const w = Number(c.width) || 0, h = Number(c.height) || 0;
                if (fromDom || w > 1 || h > 1) {
                    canvasCount++;
                    const bytes = w * h * 4;
                    canvasPixels += bytes;
                    const size = w + '×' + h;
                    const group = canvasSizes.get(size) || {size, count: 0, bytes: 0};
                    group.count++;
                    group.bytes += bytes;
                    canvasSizes.set(size, group);
                    if (tintCanvases.has(c)) { tintCanvasCount++; tintCanvasBytes += bytes; }
                }
            };
            if (typeof document?.querySelectorAll === 'function') {
                for (const c of document.querySelectorAll('canvas') || []) collectCanvas(c, true);
            }
            for (const ref of trackedCanvases) {
                const c = ref.deref();
                if (!c) { trackedCanvases.delete(ref); continue; }
                collectCanvas(c, false);
            }
        } catch (_) {}
        // 扫描全部 PIXI WebGL 渲染器的真实 GPU 托管纹理（textureManager._managedTextures）与滤镜 FBO 池（filterManager.pool）
        let webglContexts = 0, gpuTextureCount = 0, gpuTexturePixels = 0, filterFboCount = 0, filterFboPixels = 0;
        const seenManagedTex = new Set(), seenFbo = new Set();
        try {
            for (const r of memoryRenderers()) {
                if (!r) continue;
                if (r.gl && (typeof r.gl.isContextLost !== 'function' || !r.gl.isContextLost())) webglContexts++;
                const managed = r.textureManager?._managedTextures || r.textureGC?._managedTextures;
                if (Array.isArray(managed)) {
                    for (const tex of new Set(managed)) {
                        if (!tex) continue;
                        seenManagedTex.add(tex);
                        gpuTextureCount++;
                        const tw = Number(tex.realWidth || tex.width) || 0;
                        const th = Number(tex.realHeight || tex.height) || 0;
                        gpuTexturePixels += tw * th * 4;
                    }
                }
                const fm = r.filterManager;
                if (fm) {
                    const addRenderTarget = (rt) => {
                        if (!rt || rt === r.rootRenderTarget || seenFbo.has(rt)) return;
                        seenFbo.add(rt);
                        filterFboCount++;
                        const res = Number(rt.resolution) || 1;
                        const rw = (Number(rt.size?.width || rt.width) || 0) * res;
                        const rh = (Number(rt.size?.height || rt.height) || 0) * res;
                        filterFboPixels += rw * rh * 4;
                    };
                    for (const bucket of Object.values(fm.pool || {})) {
                        if (Array.isArray(bucket)) for (const rt of bucket) addRenderTarget(rt);
                    }
                    if (Array.isArray(fm.filterData?.stack)) {
                        for (let i = 1; i <= fm.filterData.index; i++) addRenderTarget(fm.filterData.stack[i]?.renderTarget);
                    }
                }
            }
        } catch (_) {}
        const mainManaged = window.Graphics?._renderer?.textureManager?._managedTextures;
        const managedTextures = Array.isArray(mainManaged) ? mainManaged.length :
            (window.Graphics?._renderer?.textureGC?._managedTextures?.length ?? null);
        // 盲区 1：<video> 解码帧
        let videoCount = 0, videoPlaying = 0, videoPixels = 0;
        const videos = [];
        try {
            for (const v of document.querySelectorAll?.('video') || []) {
                videoCount++;
                if (!v.paused) videoPlaying++;
                const w = Number(v.videoWidth) || 0, h = Number(v.videoHeight) || 0;
                videoPixels += w * h * 4;
                videos.push({paused: !!v.paused, w, h});
            }
        } catch (_) {}
        // 盲区 2：插件自建的 GPU 纹理（含 PIXI 缓存与不在 ImageManager 里的托管 WebGL 纹理/RenderTexture）
        let gpuExtraCount = 0, gpuExtraPixels = 0;
        try {
            const pixiUtils = window.PIXI?.utils;
            const bases = [...seenManagedTex];
            for (const tex of Object.values(pixiUtils?.TextureCache || {})) {
                if (tex?.baseTexture) bases.push(tex.baseTexture);
            }
            for (const base of Object.values(pixiUtils?.BaseTextureCache || {})) {
                if (base) bases.push(base);
            }
            const seenBase = new Set();
            for (const base of bases) {
                if (!base || seenBase.has(base) || imageBaseTextures.has(base)) continue;
                seenBase.add(base);
                gpuExtraCount++;
                gpuExtraPixels += (Number(base.realWidth || base.width) || 0) * (Number(base.realHeight || base.height) || 0) * 4;
            }
        } catch (_) {}
        // 粒子系统与 Web 字体计数
        let emitterCount = 0, particleCount = 0, loadedFonts = 0;
        try {
            const scene = window.SceneManager?._scene;
            const ps = scene?._particleSystem || scene?._spriteset?._particleSystem;
            if (ps && Array.isArray(ps._keys)) {
                emitterCount = ps._keys.length;
                for (const k of ps._keys) {
                    const em = ps._emitters?.[k];
                    if (!em) continue;
                    const count = typeof em.particleCount === 'function' ? em.particleCount() :
                        em.particleCount ?? (typeof em._emitter?.particleTotalCount === 'function' ?
                            em._emitter.particleTotalCount() : em._emitter?.particleCount);
                    if (Number.isFinite(count)) particleCount += count;
                }
            }
            loadedFonts = Number(document?.fonts?.size) || 0;
        } catch (_) {}
        const audio = audioMiB();
        const videoMiB = Math.round(videoPixels / 1048576);
        const gpuExtraMiB = Math.round(gpuExtraPixels / 1048576);
        const gpuTextureMiB = Math.round(gpuTexturePixels / 1048576);
        const filterFboMiB = Math.round(filterFboPixels / 1048576);
        const webkitEstMiB = Math.round((imageOnlyPixels + canvasPixels + gpuTexturePixels + filterFboPixels + videoPixels) / 1048576 + audio);
        return {scene: window.SceneManager?._scene?.constructor?.name || '未知',
            cachedImages: count, pending, reserved, titleFrameCount, pixelMiB: Math.round(pixels / 1048576),
            audioMiB: Math.round(audio),
            managedTextures,
            webglContexts,
            gpuTextureCount, gpuTextureMiB,
            filterFboCount, filterFboMiB,
            canvasCount,
            canvasPixelMiB: Math.round(canvasPixels / 1048576),
            tintCanvasCount, tintCanvasMiB: Math.round(tintCanvasBytes / 1048576),
            commonCanvasSizes: [...canvasSizes.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 3)
                .map(g => g.size + ' ' + g.count + '张/' + (g.bytes / 1048576).toFixed(1) + 'MiB').join('、'),
            videoCount, videoPlaying, videoMiB, videos,
            gpuExtraTextures: gpuExtraCount, gpuExtraMiB,
            emitterCount, particleCount, loadedFonts,
            webkitEstMiB,
            totalProxyMiB: Math.round((pixels + videoPixels + gpuExtraPixels + filterFboPixels) / 1048576),
            scope: '图片缓存 + 离屏画布 + GPU 托管纹理 + 滤镜 FBO + 视频帧；仍不含 JS 对象堆与字体解码表，不代表进程总内存',
            topFolders: [...groups.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count)
                .slice(0, 8).map(g => ({folder: g.folder, count: g.count, pixelMiB: Math.round(g.bytes / 1048576)}))};
    };

    function reportTelemetry(phase) {
        if (phase) lastExecutionPhase = String(phase).slice(0, 140);
        const handler = window.webkit?.messageHandlers?.emuTelemetry;
        if (!handler) return;
        const now = Date.now();
        try {
            if (now - lastTelemetryAt >= 1000) {
                const d = sampleMemory();
                const mapId = window.$gameMap?._mapId || 0;
                const summary = [
                    rendererName(), `估算 ~${d.webkitEstMiB} MiB`,
                    `GPU纹理 ${d.gpuTextureCount}张(~${d.gpuTextureMiB} MiB)`,
                    `FBO ${d.filterFboCount}个(~${d.filterFboMiB} MiB)`,
                    `画布 ${d.canvasCount}个(~${d.canvasPixelMiB} MiB)，其中染色 ${d.tintCanvasCount}张(~${d.tintCanvasMiB} MiB)，占用最高的尺寸 ${d.commonCanvasSizes || '无'}`,
                    `贴图缓存 ${d.cachedImages}张(~${d.pixelMiB} MiB, 锁${d.reserved})`,
                    `粒子 ${d.emitterCount}/${d.particleCount}`, `字体 ${d.loadedFonts}`, `${d.scene}(Map:${mapId})`
                ].join(' | ');
                if (lastExecutionPhase !== lastSentPhase) {
                    handler.postMessage({summary, phase: lastExecutionPhase});
                    lastPhaseAt = now;
                    lastSentPhase = lastExecutionPhase;
                } else {
                    handler.postMessage({summary});
                }
                lastTelemetryAt = now;
            } else if (lastExecutionPhase !== lastSentPhase && now - lastPhaseAt >= 100) {
                handler.postMessage({phase: lastExecutionPhase});
                lastPhaseAt = now;
                lastSentPhase = lastExecutionPhase;
            }
        } catch (_) {}
    }

    function emptyFilterPools() {
        for (const r of memoryRenderers()) {
            try {
                if (r?.filterManager && !r.filterManager.filterData && typeof r.filterManager.emptyPool === 'function') {
                    r.filterManager.emptyPool();
                }
            } catch (_) {}
        }
    }

    // Cache eviction releases only our references; Bitmap internals may be
    // getter-only and textures can still be shared with live sprites.
    function purgeTransientImages(urgent = false) {
        const now = Date.now();
        if (!urgent && now - lastPurgeAt < 500) return;
        lastPurgeAt = now;

        let purgedCount = 0;
        let freedPixelEst = 0;

        // 识别可以安全换出的临时场景素材 (严格保留核心系统 Window/Icon 等 UI，新增清理巨型地图光影层 img/layers 与菜单/地图特效目录)
        const isTransientKey = (key) => {
            if (!key || typeof key !== 'string') return false;
            const lower = key.toLowerCase();
            if (lower.includes('/system/') || lower.startsWith('system/') || lower.startsWith('img/system/')) return false;
            if (urgent) return true;
            return lower.includes('/tilesets/') || lower.startsWith('tilesets/') ||
                   lower.includes('/parallaxes/') || lower.startsWith('parallaxes/') ||
                   lower.includes('/layers/') || lower.startsWith('layers/') ||
                   lower.includes('/battlebacks1/') || lower.startsWith('battlebacks1/') ||
                   lower.includes('/battlebacks2/') || lower.startsWith('battlebacks2/') ||
                   lower.includes('/animations/') || lower.startsWith('animations/') ||
                   lower.includes('/titles1/') || lower.startsWith('titles1/') ||
                   lower.includes('/titles2/') || lower.startsWith('titles2/') ||
                   lower.includes('/pictures/') || lower.startsWith('pictures/') ||
                   lower.includes('special__actionseq') ||
                   lower.includes('special__dialogpic') ||
                   lower.includes('special__boss') ||
                   lower.includes('map__layer') ||
                   lower.includes('map__illumination') ||
                   lower.includes('menu__layer') ||
                   lower.includes('menu__self') ||
                   lower.includes('battle__ui');
        };

        // 1. MV 缓存: ImageManager._imageCache._items
        const imageCacheItems = window.ImageManager?._imageCache?._items;
        if (imageCacheItems && typeof imageCacheItems === 'object') {
            for (const key of Object.keys(imageCacheItems)) {
                if (isTransientKey(key)) {
                    const item = imageCacheItems[key];
                    const bitmap = item?.bitmap;
                    if (item?.reservationId || (bitmap?.isReady && !bitmap.isReady())) continue;
                    if (bitmap) {
                        freedPixelEst += (bitmap.width || 0) * (bitmap.height || 0);
                        purgedCount++;
                        try { bitmap.__baseTexture?.dispose?.(); } catch (_) {}
                    }
                    delete imageCacheItems[key];
                }
            }
        }

        // 2. MZ / 简易版 MV 缓存: ImageManager._cache
        const directCache = window.ImageManager?._cache;
        if (directCache && typeof directCache === 'object') {
            for (const key of Object.keys(directCache)) {
                if (isTransientKey(key)) {
                    const bitmap = directCache[key];
                    // Older MV uses a CacheMap here, not a Bitmap dictionary.
                    // Do not remove its bookkeeping fields during urgent purge.
                    if (typeof bitmap?.isReady !== 'function' || !bitmap.isReady()) continue;
                    if (bitmap) {
                        freedPixelEst += (bitmap.width || 0) * (bitmap.height || 0);
                        purgedCount++;
                        try { bitmap.__baseTexture?.dispose?.(); } catch (_) {}
                    }
                    delete directCache[key];
                }
            }
        }

        // 3. 收紧 MV 静态 Image 复用池、清空闲置滤镜 FBO 池、清理大存档内存正文并触发 PIXI 纹理垃圾收集 (Texture GC)
        trimReuseImagePool(urgent ? 0 : 8);
        emptyFilterPools();
        trimSaveCache(urgent);
        const renderer = window.Graphics?._renderer;
        if (renderer?.textureGC && typeof renderer.textureGC.run === 'function') {
            try { renderer.textureGC.run(); } catch (_) {}
        }

        if (purgedCount > 0) {
            const freedMB = Math.round(freedPixelEst * 4 / 1048576);
            log('info', `[显存管理] 已移除 ${purgedCount} 个缓存引用 (像素估算 ~${freedMB}MB；仍被场景引用的资源保留，实际释放由引擎回收)`);
        }
    }

    window.__emuPurgeMemory = (urgent = false) => {
        log('warning', '[内存诊断] 清理前: ' + JSON.stringify(sampleMemory(true)));
        releaseIdleAudioBuffers();
        try { window.stbvorbis?.terminateIdle?.(); } catch (_) {}
        purgeTransientImages(urgent);
        log('info', '[内存诊断] 清理后: ' + JSON.stringify(sampleMemory(true)));
    };

    // MARK: - 动态内存管家：按代理占用分档调节加载与清理
    // WebKit 里没有 performance.memory，JS 读不到 WebContent 进程的真实占用，
    // 这里用代理指标：图片像素估算（__emuMemoryDiag）+ 音频 PCM 估算 +
    // 原生侧定期报告的宿主进程剩余配额（window.__emuFreeMemoryMB）。
    // 代理值不是真值，阈值按它定，实测后再调。
    let governorLastRun = 0;
    let governorBackoffUntil = 0;

    function audioMiB() {
        // WebAudio 解码后按 32-bit float 存：时长 × 采样率 × 声道 × 4 字节。
        // 只做估算：字段不存在时按 0 计，绝不阻塞游戏。
        let bytes = 0;
        try {
            const am = window.AudioManager;
            if (!am) return 0;
            const buffers = [];
            for (const prop of ['_bgmBuffer', '_bgsBuffer', '_meBuffer']) {
                const wa = am[prop];
                if (wa?._buffer) buffers.push(wa._buffer);
            }
            if (Array.isArray(am._seBuffers)) {
                for (const wa of am._seBuffers) if (wa?._buffer) buffers.push(wa._buffer);
            }
            for (const buf of buffers) {
                const seconds = Number(buf.duration) || 0;
                const rate = Number(buf.sampleRate) || 0;
                const channels = Number(buf.numberOfChannels) || 0;
                bytes += seconds * rate * channels * 4;
            }
        } catch (_) {}
        return bytes / 1048576;
    }

    function releaseIdleAudioBuffers() {
        // 只放当前没在播的 buffer；在播的 BGM/BGS/ME/SE 一律不动。
        // 解码完成到开始播放是同步衔接，误伤窗口可忽略。
        let released = 0;
        try {
            const am = window.AudioManager;
            if (!am) return 0;
            const release = (wa) => {
                if (!wa || typeof wa.isPlaying !== 'function' || wa.isPlaying()) return false;
                if (wa._buffer || wa._data) {
                    wa._buffer = null;
                    wa._data = null;
                    if (Array.isArray(wa._loadListeners)) wa._loadListeners.length = 0;
                    released++;
                    return true;
                }
                return true;
            };
            for (const prop of ['_bgmBuffer', '_bgsBuffer', '_meBuffer']) release(am[prop]);
            if (Array.isArray(am._seBuffers)) {
                am._seBuffers = am._seBuffers.filter(wa => !release(wa));
            }
        } catch (_) {}
        return released;
    }

    function memoryGovernor(force = false) {
        // 总开关：控制台跑 window.__emuGovernorEnabled = false 可随时停用（A/B 对照用）。
        if (window.__emuGovernorEnabled === false) return null;
        if (!window.SceneManager || document.hidden || hostPaused) return null;
        const now = Date.now();
        if (!force && now - governorLastRun < 2000) return null;
        if (!force && now < governorBackoffUntil) return null;
        governorLastRun = now;
        let diag = null;
        try { diag = sampleMemory(force); } catch (_) { return null; }
        if (!diag) return null;
        // 代理占用 = 图片缓存 + 视频帧 + 插件自建 GPU 纹理 + 音频 PCM。
        // 之前只算了图片 + 音频，烟花若是视频或插件粒子，管家全程绿档
        // 也看不见它——这就是 12 月 1 日复盘的那个盲区。
        const imageMiB = diag.pixelMiB || 0;
        const videoMiB = diag.videoMiB || 0;
        const gpuMiB = (diag.gpuExtraMiB || 0) + (diag.filterFboMiB || 0);
        const audio = diag.audioMiB || 0;
        const total = Math.max(diag.webkitEstMiB || 0, imageMiB + videoMiB + gpuMiB + audio);
        // 注意：com.apple.developer.kernel.increased-memory-limit 仅对主 App 进程生效，
        // iOS WebKit WebContent 子进程仍有独立 Jetsam 上限，因此不可按主进程权限盲目翻倍阈值。
        // ImageCache.limit 单位为像素数（每像素 RGBA 4 字节，含 GPU 副本约 8 字节）。
        const defaultPixels = 12 * 1000 * 1000;
        const yellowAt = 80;
        const redAt = 140;
        const freeMiB = typeof window.__emuFreeMemoryMB === 'number' ? window.__emuFreeMemoryMB : null;
        const freeLow = freeMiB !== null && freeMiB < 300;
        const tightenCache = (megaPixels) => {
            try {
                if (window.ImageCache && typeof window.ImageCache.limit === 'number') {
                    window.ImageCache.limit = Math.min(window.ImageCache.limit, megaPixels * 1000 * 1000);
                }
                window.ImageManager?._imageCache?._truncateCache?.();
                trimReuseImagePool(8);
                emptyFilterPools();
            } catch (_) {}
        };
        const usage = '估算 ~' + Math.round(total) + 'MiB（图片 ~' + imageMiB + '，画布 ~' + (diag.canvasPixelMiB || 0) +
            '，视频 ~' + videoMiB + '，GPU 纹理 ~' + (diag.gpuTextureMiB || 0) + '，滤镜 ~' + (diag.filterFboMiB || 0) + '，音频 ~' + audio +
            (freeMiB !== null ? '，宿主可用 ' + Math.round(freeMiB) + 'MB' : '') + '）';
        if (total < yellowAt && !freeLow) {
            // 回到绿档就把缓存上限恢复到安全档位（12M 像素 ≈ 48MB CPU）：
            // 收紧是临时的，不能让 4M/8M 像素钉死一整局导致反复重新解码。
            try {
                if (window.ImageCache && typeof window.ImageCache.limit === 'number' &&
                    window.ImageCache.limit < defaultPixels) {
                    window.ImageCache.limit = defaultPixels;
                }
            } catch (_) {}
            return {tier: 'green', imageMiB: Math.round(imageMiB), videoMiB: Math.round(videoMiB), gpuMiB: Math.round(gpuMiB), audioMiB: Math.round(audio), freeMiB};
        }
        if (total < redAt && !freeLow) {
            // 注意：这里不调 purgeTransientImages——避免中途清掉当前地图正在用的 tileset/parallax。
            // 收紧像素上限至 8M 像素让 MV LRU 淘汰最久未用的资源，同时回收空闲 WASM 音频 Worker。
            tightenCache(8);
            try { window.stbvorbis?.terminateIdle?.(); } catch (_) {}
            log('warning', '[内存管家] 黄档：' + usage + '，已收紧缓存上限');
            return {tier: 'yellow', imageMiB: Math.round(imageMiB), videoMiB: Math.round(videoMiB), gpuMiB: Math.round(gpuMiB), audioMiB: Math.round(audio), freeMiB};
        }
        // 红档：释放闲置音频 + 回收空闲 WASM Worker + 收紧至 4M 像素 + 触发 PIXI Texture GC。
        const releasedAudio = releaseIdleAudioBuffers();
        try { window.stbvorbis?.terminateIdle?.(); } catch (_) {}
        tightenCache(4);
        try { window.Graphics?._renderer?.textureGC?.run?.(); } catch (_) {}
        let after = null;
        try { after = sampleMemory(true); } catch (_) {}
        const afterTotal = after ? Math.max(after.webkitEstMiB || 0, (after.totalProxyMiB || 0) + (after.audioMiB || 0)) : null;
        if (afterTotal !== null && afterTotal >= redAt) {
            // 钉住了（场景/插件强引用），10 秒内不再动作，只记日志写明大头。
            governorBackoffUntil = now + 10000;
            const pinned = (after.topFolders || []).slice(0, 3)
                .map(f => f.folder + ' ~' + f.pixelMiB + 'MB').join('、');
            const pinnedExtra = '视频 ~' + (after.videoMiB || 0) + 'MB（' + (after.videoPlaying || 0) + ' 个在播）' +
                '、插件 GPU 纹理 ~' + (after.gpuExtraMiB || 0) + 'MB（' + (after.gpuExtraTextures || 0) + ' 张）';
            log('warning', '[内存管家] 红档：清理后估算 ~' + Math.round(afterTotal) + 'MiB，画布 ~' + after.canvasPixelMiB +
                'MiB（含染色 ~' + after.tintCanvasMiB + 'MiB），10 秒后再清理；贴图缓存目录：' + (pinned || '无') + '；' + pinnedExtra);
        } else {
            log('warning', '[内存管家] 红档：' + usage + '，已放掉 ' + releasedAudio + ' 个闲置音频 buffer 并收紧缓存上限');
        }
        return {tier: 'red', imageMiB: Math.round(imageMiB), videoMiB: Math.round(videoMiB), gpuMiB: Math.round(gpuMiB), audioMiB: Math.round(audio), freeMiB};
    }
    window.__emuMemoryGovernor = (force = false) => memoryGovernor(force);

    function installMemoryOptimizer() {
        // Engine classes and plugin replacements arrive at different times.
        // Each wrap is idempotent; retry missing hooks instead of marking the
        // whole optimizer complete as soon as SceneManager exists.
        if (!window.SceneManager) return;

        wrap(window.PIXI?.CanvasTinter, 'getTintedTexture', original => function (sprite, color, ...rest) {
            const Particle = window.PIXI.particles?.Particle;
            const texture = sprite?._texture;
            if (typeof Particle === 'function' && sprite instanceof Particle && texture?._frame) {
                color = particleTint(texture, color);
            }
            const surface = original.call(this, sprite, color, ...rest);
            if (typeof surface?.getContext === 'function') {
                tintCanvases.add(surface);
                registerCanvas(surface);
            }
            return surface;
        });

        // 1. 场景结束切换边界 (例如从地图切到战斗、或进出菜单)
        wrap(window.SceneManager, 'onSceneTerminate', original => function (...args) {
            const result = original.apply(this, args);
            purgeTransientImages(false);
            releaseIdleAudioBuffers();
            try { window.stbvorbis?.terminateIdle?.(); } catch (_) {}
            return result;
        });

        // 2. 玩家在同一地图场景下传送进入新地图 (地图间转移)
        wrap(window.Game_Player?.prototype, 'performTransfer', original => function (...args) {
            if (this.isTransferring() && this._newMapId !== window.$gameMap?.mapId()) {
                purgeTransientImages(false);
                releaseIdleAudioBuffers();
                try { window.stbvorbis?.terminateIdle?.(); } catch (_) {}
            }
            return original.apply(this, args);
        });

        // Keep the engine's LRU and reservation rules. Never destroy a bitmap
        // merely because its cache entry was evicted: live sprites may own it.
        // WebContent 有独立 Jetsam 上限，统一钳位在 12M 像素（~48MB CPU），不随宿主权限翻倍。
        if (window.ImageCache && typeof window.ImageCache.limit === 'number') {
            window.ImageCache.limit = Math.min(window.ImageCache.limit, 12 * 1000 * 1000);
        }
        if (window.ImageCache?.prototype) {
            wrap(window.ImageCache.prototype, '_truncateCache', original => function (...args) {
                const items = this?._items;
                const before = items && typeof items === 'object' ? Object.entries(items) : null;
                const result = original.apply(this, args);
                if (before && items) {
                    for (const [key, entry] of before) {
                        if (!Object.prototype.hasOwnProperty.call(items, key)) {
                            try { entry?.bitmap?.__baseTexture?.dispose?.(); } catch (_) {}
                        }
                    }
                }
                trimReuseImagePool(8);
                return result;
            });
        }

        // 3a. 禁用 Game_Interpreter.requestImages 跨公共事件全分支预加载:
        // 本地回环 (127.0.0.1) 按需加载延迟 <2ms，而递归扫描公共事件所有未执行 if/else 分支会把大量未触发的立绘塞入解码队列。
        if (window.Game_Interpreter && typeof window.Game_Interpreter.requestImages === 'function') {
            wrap(window.Game_Interpreter, 'requestImages', () => function () {});
        }
        if (window.ImageManager?._requestQueue && typeof window.ImageManager._requestQueue.clear === 'function') {
            try { window.ImageManager._requestQueue.clear(); } catch (_) {}
        }

        // 3b. 收紧 PIXI 纹理回收周期并限制 DPR 放大 (防止 3x 屏幕按 9 倍显存分配 Framebuffer)
        if (window.PIXI?.settings) {
            if (typeof window.PIXI.settings.GC_MAX_IDLE === 'number') {
                window.PIXI.settings.GC_MAX_IDLE = Math.min(window.PIXI.settings.GC_MAX_IDLE, 600);
            }
            if (typeof window.PIXI.settings.GC_MAX_CHECK_COUNT === 'number') {
                window.PIXI.settings.GC_MAX_CHECK_COUNT = Math.min(window.PIXI.settings.GC_MAX_CHECK_COUNT, 180);
            }
            if (typeof window.PIXI.settings.RESOLUTION === 'number' && window.PIXI.settings.RESOLUTION > 1) {
                window.PIXI.settings.RESOLUTION = 1;
            }
        }
        const textureGC = window.Graphics?._renderer?.textureGC;
        if (textureGC) {
            if (typeof textureGC.maxIdle === 'number') textureGC.maxIdle = Math.min(textureGC.maxIdle, 600);
            if (typeof textureGC.checkCountMax === 'number') textureGC.checkCountMax = Math.min(textureGC.checkCountMax, 180);
        }

        // 3c. 消除 Bitmap.blt 引起的 CPU 2D Canvas + GPU BaseTexture 双倍内存膨胀:
        // MV 原版 blt 无条件读取 source._canvas，迫使未修改的只读图片创建整张 2D <canvas> 并复制像素、重建纹理。
        if (window.Bitmap?.prototype) {
            wrap(window.Bitmap.prototype, 'blt', original => function (source, sx, sy, sw, sh, dx, dy, dw, dh) {
                if (source && !source.__canvas && source._image && typeof this.bltImage === 'function') {
                    return this.bltImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
                }
                return original.call(this, source, sx, sy, sw, sh, dx, dy, dw, dh);
            });
            wrap(window.Bitmap.prototype, '_createCanvas', original => function (...args) {
                const prevTexture = this.__baseTexture;
                const result = original.apply(this, args);
                if (prevTexture && this.__baseTexture && prevTexture !== this.__baseTexture) {
                    try { prevTexture.dispose?.(); } catch (_) {}
                }
                return result;
            });
            wrap(window.Bitmap.prototype, 'decode', original => function (...args) {
                const wasReady = typeof this.isReady === 'function' ? this.isReady() : false;
                const result = original.apply(this, args);
                if (!wasReady && typeof this.isReady === 'function' && this.isReady()) {
                    try { window.ImageManager?._imageCache?._truncateCache?.(); } catch (_) {}
                }
                return result;
            });
            // 防止光影/大图插件申请超过 4096px 的超大离屏 <canvas> 直接击穿 iOS WebKit IOSurface 硬限制
            wrap(window.Bitmap.prototype, 'resize', original => function (width, height) {
                const maxSide = 4096;
                let w = width, h = height;
                if (typeof w === 'number' && typeof h === 'number' && (w > maxSide || h > maxSide)) {
                    const ratio = Math.min(maxSide / w, maxSide / h);
                    w = Math.max(1, Math.floor(w * ratio));
                    h = Math.max(1, Math.floor(h * ratio));
                    log('warning', `[显存保护] 拦截超大离屏画布 (${width}x${height} -> ${w}x${h})，防止击穿 iOS Canvas 上限`);
                }
                return original.call(this, w, h);
            });
            // 4. 修复 Decrypter 异步解密后的 ObjectURL 泄露:
            // decryptImg 内部是异步 XHR，在 onload 时才生成 blob: URL；
            // 直接在 Bitmap._onLoad / _onError 中释放，确保同步/异步解密 100% 回收。
            const revokeBitmapBlob = (bm) => {
                const src = bm?._image?.src;
                if (typeof src === 'string' && src.startsWith('blob:')) {
                    try { URL.revokeObjectURL(src); } catch (_) {}
                }
            };
            wrap(window.Bitmap.prototype, '_onLoad', original => function (...args) {
                const result = original.apply(this, args);
                revokeBitmapBlob(this);
                return result;
            });
            wrap(window.Bitmap.prototype, '_onError', original => function (...args) {
                const failedUrl = this?._url || this?.url || this?._image?.src || '';
                revokeBitmapBlob(this);
                const result = original.apply(this, args);
                recoverMissingBitmap(this, failedUrl);
                return result;
            });
        }

        // 3d. 窗口重绘或菜单背景截图替换独占旧 Bitmap 时，同时释放 GPU 纹理与 2D Canvas IOSurface
        wrap(window.Window_Base?.prototype, 'createContents', original => function (...args) {
            const prev = this.contents;
            const result = original.apply(this, args);
            if (prev && prev !== this.contents) {
                disposeOwnedBitmap(prev);
            }
            return result;
        });
        wrap(window.SceneManager, 'snapForBackground', original => function (...args) {
            const prev = this._backgroundBitmap;
            const result = original.apply(this, args);
            if (prev && prev !== this._backgroundBitmap) {
                disposeOwnedBitmap(prev);
            }
            return result;
        });

        // 5. 监听 WebGL 丢失与恢复，防止渲染器崩溃
        const canvas = window.Graphics?._canvas || (typeof document?.querySelector === 'function' ? document.querySelector('canvas') : null);
        if (canvas && typeof canvas.addEventListener === 'function' && !canvas.__emuContextListenerAdded) {
            canvas.__emuContextListenerAdded = true;
            canvas.addEventListener('webglcontextlost', (e) => {
                e.preventDefault();
                log('warning', '[显存管理] WebGL 上下文发生显存降级保护，正在启动恢复...');
                purgeTransientImages(true);
            }, false);
            canvas.addEventListener('webglcontextrestored', () => {
                log('info', '[显存管理] WebGL 上下文已成功恢复');
            }, false);
        }

        // 6. 释放已停止/切换的 BGM/BGS/ME/SE 解码后 PCM AudioBuffer 引用 (单首可达 60~90MB)
        if (window.AudioManager) {
            for (const [method, prop] of [['stopBgm', '_bgmBuffer'], ['stopBgs', '_bgsBuffer'], ['stopBgs2', '_bgs2Buffer'], ['stopBgs3', '_bgs3Buffer'], ['stopMe', '_meBuffer']]) {
                wrap(window.AudioManager, method, original => function (...args) {
                    const prev = this?.[prop];
                    const result = original.apply(this, args);
                    if (prev && this?.[prop] !== prev) {
                        try {
                            if (prev.__emuAudioId) {
                                prev.destroy?.();
                            }
                            prev._buffer = null;
                            prev._data = null;
                            if (Array.isArray(prev._loadListeners)) prev._loadListeners.length = 0;
                        } catch (_) {}
                    }
                    return result;
                });
            }
            wrap(window.AudioManager, 'playSe', original => function (...args) {
                // 清理已播完的旧 SE buffer（包括原生 SE 句柄），防止高频音效堆积
                if (Array.isArray(this._seBuffers) && this._seBuffers.length > 0) {
                    const staticSet = new Set(Array.isArray(this._staticBuffers) ? this._staticBuffers : []);
                    this._seBuffers = this._seBuffers.filter(wa => {
                        if (wa && typeof wa.isPlaying === 'function' && !wa.isPlaying() && (wa.isReady?.() !== false)) {
                            if (!staticSet.has(wa)) {
                                try {
                                    if (wa.__emuAudioId) wa.destroy?.();
                                    wa._buffer = null;
                                    wa._data = null;
                                    if (Array.isArray(wa._loadListeners)) wa._loadListeners.length = 0;
                                } catch (_) {}
                            }
                            return false;
                        }
                        return true;
                    });
                }
                return original.apply(this, args);
            });
        }

        installMapEffectLimits();
    }

    function installMapEffectLimits() {
        const MAX_GLOBAL_PARTICLES = 240;
        const MAX_EMITTER_PARTICLES = 60;
        const MAX_SUB_EMITTER_PARTICLES = 80;
        const MAX_CONCURRENT_EMITTERS = 12;
        const clampParticleLimit = (gp) => {
            if (!gp || typeof gp !== 'object') return;
            if (!gp.maxParticles || gp.maxParticles <= 0 || gp.maxParticles > MAX_GLOBAL_PARTICLES) {
                gp.maxParticles = MAX_GLOBAL_PARTICLES;
            }
        };
        if (window.Game_Particle?.prototype) {
            wrap(window.Game_Particle.prototype, 'initialize', original => function (...args) {
                const res = original.apply(this, args);
                clampParticleLimit(this);
                return res;
            });
            wrap(window.Game_Particle.prototype, 'resetMaxParticles', original => function (...args) {
                const res = original.apply(this, args);
                clampParticleLimit(this);
                return res;
            });
            clampParticleLimit(window.$gameScreen?._particle);
        }
        if (window.DataManager) {
            wrap(window.DataManager, 'extractSaveContents', original => function (...args) {
                const res = original.apply(this, args);
                clampParticleLimit(window.$gameScreen?._particle);
                return res;
            });
        }
        if (window.ParticleSystem?.prototype) {
            // 注意：ParticleSystem.prototype.update(scene) 的参数是 scene，真正的 Game_Particle 在 $gameScreen._particle
            wrap(window.ParticleSystem.prototype, 'update', original => function (scene, ...rest) {
                clampParticleLimit(window.$gameScreen?._particle);
                return original.call(this, scene, ...rest);
            });
            wrap(window.ParticleSystem.prototype, 'createParticleEmitter', original => function (key, data, scene) {
                if (Array.isArray(this._keys) && this._keys.length >= MAX_CONCURRENT_EMITTERS) {
                    const oldestKey = this._keys[0];
                    const oldest = this._emitters?.[oldestKey];
                    if (oldest) {
                        try { oldest.destroy?.(true); } catch (_) {}
                        delete this._emitters[oldestKey];
                    }
                    this._keys.shift();
                }
                return original.call(this, key, data, scene);
            });
        }
        if (window.ParticleEmitter?.prototype) {
            wrap(window.ParticleEmitter.prototype, 'start', original => function (...args) {
                const config = this._config;
                if (config && (!config.maxParticles || config.maxParticles > MAX_EMITTER_PARTICLES || config.particlesPerWave > 6)) {
                    // TRP shares database presets across emitters. Apply the budget to this instance.
                    this._config = {...config, maxParticles: Math.min(config.maxParticles || MAX_EMITTER_PARTICLES, MAX_EMITTER_PARTICLES)};
                    if (config.particlesPerWave > 6) this._config.particlesPerWave = 6;
                }
                return original.apply(this, args);
            });
        }
        const TrpEmitterProto = window.ParticleEmitter?.TRP_Emitter?.prototype;
        const EmitterExProto = window.ParticleEmitter?.TRP_EmitterEx?.prototype;
        // SubEmitter overrides this method; the inherited wrapper alone misses its 0/0 path.
        for (const proto of [TrpEmitterProto, EmitterExProto]) {
            wrap(proto, 'applyCapacityLimit', original => function (...args) {
                const target = Number(this._capacityTarget);
                const hasTarget = Number.isFinite(target) && target >= 0;
                const natural = typeof this.naturalCapacity === 'function' ?
                    Number(this.naturalCapacity(this._originalFrequency, this._originalParticlesPerWave)) : null;
                const badRatio = natural !== null && (!(natural > 0) || !Number.isFinite(natural));
                const result = badRatio ? undefined : original.apply(this, args);
                const cap = MAX_EMITTER_PARTICLES;
                const limit = Number(this.maxParticles);
                const fallback = hasTarget ? target : Number(this._originalMaxParticles);
                const count = !badRatio && Number.isFinite(limit) && limit >= 0 ? limit : fallback;
                this.maxParticles = Number.isFinite(count) && count >= 0 ? Math.min(cap, Math.ceil(count)) : cap;
                if (!(this._frequency > 0) || !Number.isFinite(this._frequency)) {
                    const originalFrequency = Number(this._originalFrequency);
                    this.frequency = Number.isFinite(originalFrequency) && originalFrequency > 0 ?
                        Math.max(0.016, originalFrequency) : 0.1;
                }
                return result;
            });
        }
        if (EmitterExProto) {
            wrap(EmitterExProto, 'setSubEmitter', original => function (container, textures, config, ...rest) {
                let safeConfig = config;
                if (config && typeof config === 'object' && (!config.maxParticles || config.maxParticles > MAX_SUB_EMITTER_PARTICLES)) {
                    safeConfig = Object.assign({}, config, {maxParticles: MAX_SUB_EMITTER_PARTICLES});
                }
                const result = original.call(this, container, textures, safeConfig, ...rest);
                if (Array.isArray(this._subEmitters)) {
                    for (const sub of this._subEmitters) {
                        if (sub && (!sub._originalMaxParticles || sub._originalMaxParticles > MAX_SUB_EMITTER_PARTICLES)) {
                            sub._originalMaxParticles = MAX_SUB_EMITTER_PARTICLES;
                        }
                        if (sub && (!sub.maxParticles || sub.maxParticles > MAX_SUB_EMITTER_PARTICLES)) {
                            sub.maxParticles = MAX_SUB_EMITTER_PARTICLES;
                        }
                    }
                }
                return result;
            });
        }
        if (window.Game_Fireworks?.prototype) {
            // opening1 默认单帧 9 发齐射并同时引爆 9 组 512x512 flare 叠加粒子，均匀抽稀至最多 5 发齐射，既保留全屏齐射观感又消除瞬时尖峰
            wrap(window.Game_Fireworks.prototype, 'modeData', original => function (...args) {
                const mode = original.apply(this, args);
                if (!fireworksLaunching.has(this) || !mode?.launchAtSame ||
                    !Array.isArray(mode.positions) || mode.positions.length <= 5) return mode;
                const positions = Array.from({length: 5}, (_, i) =>
                    mode.positions[Math.round(i * (mode.positions.length - 1) / 4)]);
                return {...mode, positions};
            });
            wrap(window.Game_Fireworks.prototype, 'launch', original => function (...args) {
                reportTelemetry('烟花发射: ' + (this._mode || 'auto'));
                const alreadyLaunching = fireworksLaunching.has(this);
                fireworksLaunching.add(this);
                try { return original.apply(this, args); }
                finally { if (!alreadyLaunching) fireworksLaunching.delete(this); }
            });
            wrap(window.Game_Fireworks.prototype, 'burst', original => function (data, ...rest) {
                reportTelemetry('烟花绽放: ' + (data?.name || 'fw'));
                return original.call(this, data, ...rest);
            });
        }

        // The known Drill stage draws through Graphics. Older versions use
        // the private renderer, so defer its creation only for the known path.
        const maskStage = window.Drill_CODM_MaskStage?.prototype;
        const maskUpdate = maskStage?.drill_stage_updateRenderTexture;
        if (typeof maskUpdate === 'function' && !maskUpdate.__emuObserved &&
            /Graphics\._renderer\.render\(\s*this\._drill_CODM_layer\s*,\s*this\._drill_CODM_texture\s*\)/.test(
                Function.prototype.toString.call(maskUpdate).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
            )) {
            wrap(maskStage, 'drill_stage_updateRenderTexture', original => function (...args) {
                const renderer = window.Graphics?._renderer;
                if (!renderer) return original.apply(this, args);
                const target = renderer._activeRenderTarget;
                const last = renderer._lastObjectRendered;
                const renderingToScreen = renderer.renderingToScreen;
                const filters = renderer.filterManager;
                const filterData = filters?.filterData;
                try {
                    return original.apply(this, args);
                } finally {
                    renderer._lastObjectRendered = last;
                    if (typeof renderingToScreen === 'boolean') renderer.renderingToScreen = renderingToScreen;
                    if (target && target !== renderer._activeRenderTarget) {
                        renderer.bindRenderTarget?.(target);
                    }
                    if (filters) filters.filterData = filterData;
                }
            });
            knownMainRendererMaskUpdates.add(maskStage.drill_stage_updateRenderTexture);
        }
        const maskRenderer = window.Drill_CODM_Renderer;
        if (knownMainRendererMaskUpdates.has(maskStage?.drill_stage_updateRenderTexture) &&
            typeof maskRenderer?.initialize === 'function' && typeof maskRenderer.drill_CODM_doRender === 'function') {
            const initialize = maskRenderer.initialize;
            wrap(maskRenderer, 'drill_CODM_doRender', original => function (sprite, ...args) {
                if (sprite && !this._drill_renderer) initialize.call(this);
                return original.call(this, sprite, ...args);
            });
            wrap(maskRenderer, 'initialize', original => function (...args) {
                if (this._drill_renderer) return original.apply(this, args);
            });
            wrap(maskRenderer, 'update', original => function (...args) {
                if (this._drill_renderer) return original.apply(this, args);
            });
        }
        const maskMgr = window.Graphics?._renderer?.maskManager;
        const maskMgrProto = window.PIXI?.MaskManager?.prototype || (maskMgr ? Object.getPrototypeOf(maskMgr) : null);
        if (maskMgrProto && typeof maskMgrProto.pushSpriteMask === 'function' && typeof maskMgrProto.popSpriteMask === 'function') {
            wrap(maskMgrProto, 'pushSpriteMask', original => function (target, maskData) {
                if (!Array.isArray(this.__emuFilterAreaStack)) this.__emuFilterAreaStack = [];
                const saved = {target, filterArea: target?.filterArea};
                this.__emuFilterAreaStack.push(saved);
                try { return original.call(this, target, maskData); }
                catch (error) {
                    this.__emuFilterAreaStack.pop();
                    if (target) target.filterArea = saved.filterArea;
                    throw error;
                }
            });
            wrap(maskMgrProto, 'popSpriteMask', original => function (...args) {
                const saved = Array.isArray(this.__emuFilterAreaStack) ? this.__emuFilterAreaStack.pop() : null;
                try { return original.apply(this, args); }
                finally { if (saved?.target) saved.target.filterArea = saved.filterArea; }
            });
        }

        // 9. 钳制 PIXI BlurFilter 极端模糊半径、padding 与 pass 数（Drill_CoreOfFilter 在每帧写完 blur 后还会覆写浮点 quality）
        const BlurFilterProto = window.PIXI?.filters?.BlurFilter?.prototype;
        if (BlurFilterProto) {
            const blurDesc = Object.getOwnPropertyDescriptor(BlurFilterProto, 'blur');
            if (blurDesc?.configurable && typeof blurDesc.set === 'function' && !blurDesc.set.__emuClamped) {
                const setter = function (v) {
                    const clamped = Math.max(-16, Math.min(Number(v) || 0, 16));
                    blurDesc.set.call(this, clamped);
                    if (typeof this.padding === 'number' && this.padding > 16) this.padding = 16;
                    if (typeof this.quality === 'number' && this.quality > 2) this.quality = 2;
                };
                setter.__emuClamped = true;
                Object.defineProperty(BlurFilterProto, 'blur', {
                    configurable: true,
                    get: blurDesc.get,
                    set: setter
                });
            }
            const qualDesc = Object.getOwnPropertyDescriptor(BlurFilterProto, 'quality');
            if (qualDesc?.configurable && typeof qualDesc.set === 'function' && !qualDesc.set.__emuClamped) {
                const qSetter = function (v) {
                    const q = Math.max(1, Math.min(2, Math.floor(Number(v) || 1)));
                    qualDesc.set.call(this, q);
                };
                qSetter.__emuClamped = true;
                Object.defineProperty(BlurFilterProto, 'quality', {
                    configurable: true,
                    get: qualDesc.get,
                    set: qSetter
                });
            }
        }
    }

    // MARK: - 原生流式音频代理（将 BGM / BGS / ME / Voice 彻底移出 WebKit，WebContent 音频内存归零）
    let nativeAudioSeq = 0;
    const nativeAudioMap = new Map();
    const restoringWebAudio = new WeakSet();
    function postNativeAudio(msg) {
        try { window.webkit?.messageHandlers?.emuAudio?.postMessage(msg); } catch (_) {}
    }
    function isSEAudioUrl(url) {
        if (typeof url !== 'string' || !url) return false;
        const lower = url.toLowerCase();
        return lower.includes('/se/') || lower.startsWith('audio/se/');
    }
    function shouldUseNativeAudio(url) {
        if (window.__emuNativeAudioEnabled === false) return false;
        if (!window.webkit?.messageHandlers?.emuAudio) return false;
        if (typeof url !== 'string' || !url) return false;
        const lower = url.toLowerCase();
        return lower.includes('/bgm/') || lower.startsWith('audio/bgm/') ||
               lower.includes('/bgs/') || lower.startsWith('audio/bgs/') ||
               lower.includes('/me/') || lower.startsWith('audio/me/') ||
               lower.includes('/se/') || lower.startsWith('audio/se/') ||
               lower.includes('/voice/') || lower.startsWith('audio/voice/');
    }
    let nativeAudioLogged = false;
    function fireNativeLoadListeners(wa) {
        try {
            if (typeof wa._callLoadListeners === 'function') {
                wa._callLoadListeners();
            } else if (typeof wa._onLoad === 'function') {
                wa._onLoad();
            } else if (Array.isArray(wa._loadListeners)) {
                while (wa._loadListeners.length > 0) {
                    const fn = wa._loadListeners.shift();
                    try { fn?.(wa); } catch (_) {}
                }
            }
        } catch (_) {}
    }
    window.__emuNativeAudioEvent = (id, event, payload = {}) => {
        const wa = nativeAudioMap.get(id);
        if (!wa) return;
        if (event === 'ready') {
            wa._emuReady = true;
            wa._emuError = false;
            wa._emuDuration = Number(payload.duration) || 0;
            wa._totalTime = wa._emuDuration;
            wa._loopStart = Number(payload.loopStart) || 0;
            wa._loopLength = Number(payload.loopLength) || 0;
            wa._sampleRate = Number(payload.sampleRate) || 44100;
            if (wa._emuPendingPlay) {
                const req = wa._emuPendingPlay;
                wa._emuPendingPlay = null;
                wa._emuStartTime = Date.now();
                wa._emuStartOffset = req.offset;
                wa._emuLoop = req.loop;
                wa._emuPlaying = true;
                postNativeAudio({
                    action: 'play', id, loop: req.loop, offset: req.offset,
                    volume: typeof wa._volume === 'number' ? wa._volume : 1,
                    pitch: typeof wa._pitch === 'number' ? wa._pitch : 1,
                    pan: typeof wa._pan === 'number' ? wa._pan : 0
                });
                if (wa._emuPendingFadeTo) {
                    const fadeTo = wa._emuPendingFadeTo;
                    wa._emuPendingFadeTo = null;
                    wa._emuPendingFadeIn = null;
                    wa._volume = fadeTo.target;
                    postNativeAudio({action: 'fadeTo', id, target: fadeTo.target, duration: fadeTo.duration});
                } else if (typeof wa._emuPendingFadeIn === 'number') {
                    const dur = wa._emuPendingFadeIn;
                    wa._emuPendingFadeIn = null;
                    postNativeAudio({action: 'fadeIn', id, duration: dur});
                }
            }
            fireNativeLoadListeners(wa);
        } else if (event === 'ended') {
            wa._emuPlaying = false;
            if (Array.isArray(wa._stopListeners)) {
                while (wa._stopListeners.length > 0) {
                    const fn = wa._stopListeners.shift();
                    try { fn?.(); } catch (_) {}
                }
            }
        } else if (event === 'error') {
            const msg = String(payload.message || '');
            const isMissingFile = /无法找到|not found|no such file|404/i.test(msg);
            if (isMissingFile) {
                const url = wa._url || wa.url || '(未知音频)';
                nativeAudioMap.delete(id);
                postNativeAudio({action: 'destroy', id});
                delete wa.__emuAudioId;
                wa._emuPendingPlay = null;
                wa._emuPendingFadeIn = null;
                wa._emuPendingFadeTo = null;
                wa._emuPlaying = false;
                wa._emuError = false;
                recoverMissingAudio(wa, url);
                return;
            }
            log('warning', '[原生音频] ' + (msg || ('加载失败: ' + wa._url)) + '，正在自动回退至 WebAudio');
            // A graph/start error can arrive after ready consumed the queued play.
            const offset = Number.isFinite(payload.offset) ? payload.offset : wa._emuStartOffset;
            const pendingPlay = wa._emuPendingPlay || (wa._emuPlaying ? {loop: wa._emuLoop, offset} : null);
            const pendingFade = wa._emuPendingFadeIn;
            const pendingFadeTo = wa._emuPendingFadeTo;
            const origInit = wa.__emuOrigInit;
            const url = wa._url;
            const vol = wa._volume;
            const pitch = wa._pitch;
            const pan = wa._pan;
            const listeners = Array.isArray(wa._loadListeners) ? wa._loadListeners.slice() : [];
            const stopListeners = wa._stopListeners || [];
            nativeAudioMap.delete(id);
            postNativeAudio({action: 'destroy', id});
            delete wa.__emuAudioId;
            wa._emuPendingPlay = null;
            wa._emuPendingFadeIn = null;
            wa._emuPendingFadeTo = null;
            wa._emuPlaying = false;
            if (typeof origInit === 'function' && url) {
                restoringWebAudio.add(wa);
                try {
                    // MV's initialize -> clear -> stop would otherwise signal the end
                    // of this sound to the game while changing playback backends.
                    wa._stopListeners = [];
                    origInit.call(wa, url);
                    wa.volume = vol;
                    wa.pitch = pitch;
                    wa.pan = pan;
                    for (const fn of listeners) wa.addLoadListener?.(fn);
                    for (const fn of stopListeners) wa.addStopListener?.(fn);
                    if (pendingPlay) {
                        wa.play(pendingPlay.loop, pendingPlay.offset);
                        if (pendingFadeTo && typeof wa.fadeTo_OC === 'function') {
                            wa.fadeTo_OC(pendingFadeTo.duration, pendingFadeTo.target * 100);
                        } else if (typeof pendingFade === 'number') {
                            wa.fadeIn?.(pendingFade);
                        }
                    }
                    return;
                } catch (error) {
                    log('warning', '[原生音频] WebAudio 回退失败 ' + url + '：' + String(error));
                } finally {
                    restoringWebAudio.delete(wa);
                }
            }
            wa._emuError = false;
            recoverMissingAudio(wa, url || '(未知音频)');
        }
    };

    function installNativeAudio() {
        const proto = window.WebAudio?.prototype;
        if (!proto || !window.webkit?.messageHandlers?.emuAudio) return;

        // 幂等重挂：像 YEP_X_CoreUpdatesOpt 等插件会在加载阶段覆写 WebAudio.prototype.initialize/volume/fadeOut，
        // 不能用一次性 boolean 锁死，每次 install() 均需对被覆写的方法重新套壳。
        wrap(proto, 'initialize', original => function (url) {
            if (restoringWebAudio.has(this) || !shouldUseNativeAudio(url)) {
                return original.call(this, url);
            }
            this.clear?.();
            this._url = url;
            this._volume = 1;
            this._pitch = 1;
            this._pan = 0;
            this._loadListeners = [];
            this._stopListeners = [];
            this._hasError = false;
            this._autoPlay = false;
            this._emuReady = false;
            this._emuPlaying = false;
            this._emuError = false;
            this._emuDuration = 0;
            this._emuStartTime = 0;
            this._emuStartOffset = 0;
            this._emuLoop = false;
            this._emuPendingPlay = null;
            this._emuPendingFadeIn = null;
            this._emuPendingFadeTo = null;
            this.__emuOrigInit = original;
            const id = ++nativeAudioSeq;
            this.__emuAudioId = id;
            nativeAudioMap.set(id, this);
            postNativeAudio({action: 'load', id, url, isSE: isSEAudioUrl(url)});
        });

        wrap(proto, 'isReady', original => function () {
            if (this.__emuAudioId) return !!this._emuReady;
            return original.call(this);
        });
        wrap(proto, 'isError', original => function () {
            if (this.__emuAudioId) return !!this._emuError;
            return original.call(this);
        });
        wrap(proto, 'isPlaying', original => function () {
            if (this.__emuAudioId) return !!this._emuPlaying;
            return original.call(this);
        });
        wrap(proto, 'play', original => function (loop, offset) {
            if (!this.__emuAudioId) return original.call(this, loop, offset);
            const pos = Number(offset) || 0;
            const shouldLoop = !!loop;
            this._emuLoop = shouldLoop;
            this._emuStartOffset = pos;
            this._emuPlaying = true;
            if (!this._emuReady) {
                this._emuPendingPlay = {loop: shouldLoop, offset: pos};
                return;
            }
            this._emuPendingPlay = null;
            this._emuStartTime = Date.now();
            postNativeAudio({
                action: 'play', id: this.__emuAudioId, loop: shouldLoop, offset: pos,
                volume: typeof this._volume === 'number' ? this._volume : 1,
                pitch: typeof this._pitch === 'number' ? this._pitch : 1,
                pan: typeof this._pan === 'number' ? this._pan : 0
            });
        });
        wrap(proto, 'stop', original => function () {
            if (!this.__emuAudioId) return original.call(this);
            this._emuPendingPlay = null;
            this._emuPendingFadeIn = null;
            this._emuPendingFadeTo = null;
            this._emuPlaying = false;
            postNativeAudio({action: 'stop', id: this.__emuAudioId});
            if (Array.isArray(this._stopListeners)) {
                while (this._stopListeners.length > 0) {
                    const fn = this._stopListeners.shift();
                    try { fn?.(); } catch (_) {}
                }
            }
        });
        wrap(proto, 'destroy', original => function () {
            if (!this.__emuAudioId) return original ? original.call(this) : undefined;
            const id = this.__emuAudioId;
            this._emuPendingPlay = null;
            this._emuPendingFadeIn = null;
            this._emuPendingFadeTo = null;
            this._emuPlaying = false;
            nativeAudioMap.delete(id);
            postNativeAudio({action: 'destroy', id});
        });
        if (typeof proto.destroy !== 'function') {
            proto.destroy = function () {
                if (!this.__emuAudioId) return;
                const id = this.__emuAudioId;
                this._emuPendingPlay = null;
                this._emuPendingFadeIn = null;
                this._emuPendingFadeTo = null;
                this._emuPlaying = false;
                nativeAudioMap.delete(id);
                postNativeAudio({action: 'destroy', id});
            };
            proto.destroy.__emuObserved = true;
        }
        wrap(proto, 'fadeIn', original => function (duration) {
            if (!this.__emuAudioId) return original.call(this, duration);
            const dur = Number(duration) || 0;
            if (!this._emuReady) {
                this._emuPendingFadeIn = dur;
                return;
            }
            postNativeAudio({action: 'fadeIn', id: this.__emuAudioId, duration: dur});
        });
        wrap(proto, 'fadeOut', original => function (duration) {
            if (!this.__emuAudioId) return original.call(this, duration);
            this._emuPendingFadeIn = null;
            this._emuPendingFadeTo = null;
            postNativeAudio({action: 'fadeOut', id: this.__emuAudioId, duration: Number(duration) || 0});
        });
        // 兼容 OcRam_Audio_EX 插件：playBgm 会先把 bgm.volume 置 0 再调 fadeTo_OC(duration, targetVol0to100)
        // 原版 fadeTo_OC 直接访问 _gainNode 并在缺失时递归调用 _startPlaying，会导致原生音频永远停在 0 音量。
        wrap(proto, 'fadeTo_OC', original => function (duration, tv) {
            if (!this.__emuAudioId) return original.call(this, duration, tv);
            let target = Number(tv);
            if (!Number.isFinite(target)) target = 0;
            target = Math.min(1, Math.max(0, Math.abs(target) / 100));
            const dur = Math.max(0, Number(duration) || 0);
            this._fading = true;
            if (this._timerHandle) clearTimeout(this._timerHandle);
            this._timerHandle = setTimeout(() => { this._fading = false; }, dur * 1000);
            if (!this._emuReady) {
                this._emuPendingFadeTo = {target, duration: dur};
                this._emuPendingFadeIn = null;
                return;
            }
            this._volume = target;
            postNativeAudio({action: 'fadeTo', id: this.__emuAudioId, target, duration: dur});
        });
        wrap(proto, 'seek', original => function () {
            if (!this.__emuAudioId) return original.call(this);
            if (!this._emuPlaying || !this._emuStartTime) return this._emuStartOffset || 0;
            const elapsed = ((Date.now() - this._emuStartTime) / 1000) * (this._pitch || 1);
            let pos = (this._emuStartOffset || 0) + elapsed;
            const loopStart = this._loopStart || 0;
            const loopLength = this._loopLength || 0;
            if (this._emuLoop && loopLength > 0 && pos >= loopStart + loopLength) {
                pos = loopStart + ((pos - loopStart) % loopLength);
            } else if (this._emuLoop && this._emuDuration > 0 && pos >= this._emuDuration) {
                pos = pos % this._emuDuration;
            }
            return pos;
        });

        wrap(window.WebAudio, 'setMasterVolume', original => function (value) {
            const result = original.call(this, value);
            const v = Number(value);
            if (Number.isFinite(v)) postNativeAudio({action: 'masterVolume', id: 0, value: v});
            return result;
        });

        // 代理 volume / pitch / pan 属性 setter，实时同步给原生流式引擎（支持插件覆写后重新代理）
        for (const [prop, field] of [['volume', '_volume'], ['pitch', '_pitch'], ['pan', '_pan']]) {
            const desc = Object.getOwnPropertyDescriptor(proto, prop);
            if (desc && desc.configurable && !desc.set?.__emuNativeAudio) {
                const setter = function (value) {
                    if (this.__emuAudioId) {
                        this[field] = Number(value);
                        postNativeAudio({action: prop, id: this.__emuAudioId, value: Number(value)});
                        return;
                    }
                    if (desc.set) desc.set.call(this, value);
                    else this[field] = value;
                };
                setter.__emuNativeAudio = true;
                Object.defineProperty(proto, prop, {
                    configurable: true,
                    get: desc.get || function () { return this[field]; },
                    set: setter
                });
            }
        }
        if (!nativeAudioLogged) {
            nativeAudioLogged = true;
            log('info', '[原生音频] 已接管 BGM/BGS/ME/SE 原生播放（WebKit 音频零拷贝模式）');
        }
    }

    // MARK: - 丢失资源容错（跳过缺失的图片/音频/视频，避免 RPG Maker 弹窗中断游戏）
    const missingResourceLogged = new Set();
    function formatMissingUrl(url) {
        const raw = String(url || '').trim();
        if (!raw) return '(未知资源)';
        const stripped = raw.replace(/^https?:\/\/[^/]+\//i, '');
        try { return decodeURIComponent(stripped); } catch (_) { return stripped; }
    }
    function logMissingResource(kind, url) {
        const display = formatMissingUrl(url);
        const key = kind + ':' + display;
        if (missingResourceLogged.has(key)) return;
        if (missingResourceLogged.size >= 500) missingResourceLogged.clear();
        missingResourceLogged.add(key);
        log('warning', '[资源容错] 跳过丢失的' + kind + '资源: ' + display);
    }
    function isSkippableMediaUrl(url) {
        if (typeof url !== 'string' || !url) return false;
        const clean = url.replace(/^https?:\/\/[^/]+\//i, '');
        return /^(?:img|audio|movies|fonts)\//i.test(clean) ||
            /\.(?:png|jpe?g|webp|gif|bmp|rpgmvp|png_|ogg|m4a|wav|mp3|rpgmvo|rpgmvm|ogg_|m4a_|mp4|webm|ogv|ttf|otf|woff2?)(?:$|[?#])/i.test(clean);
    }
    function recoverMissingBitmap(bitmap, fallbackUrl) {
        if (!bitmap || typeof bitmap !== 'object') return;
        const url = fallbackUrl || bitmap._url || bitmap.url || bitmap._image?.src || '(未知图片)';
        logMissingResource('图片', url);
        bitmap._hasError = false;
        bitmap._isLoading = false;
        if ('_loadingState' in bitmap || bitmap._loadingState !== undefined) {
            bitmap._loadingState = 'loaded';
        }
        bitmap._image = null;
        bitmap.__emuMissing = true;
        if (!bitmap._canvas && !bitmap.__canvas) {
            if (typeof bitmap._createCanvas === 'function') {
                try { bitmap._createCanvas(1, 1); } catch (_) {}
            } else if (typeof document?.createElement === 'function') {
                try {
                    const c = document.createElement('canvas');
                    c.width = 1;
                    c.height = 1;
                    bitmap.__canvas = c;
                    bitmap._canvas = c;
                } catch (_) {}
            }
        }
        try { (bitmap.__baseTexture || bitmap._baseTexture)?.update?.(); } catch (_) {}
        if (typeof bitmap._callLoadListeners === 'function') {
            try { bitmap._callLoadListeners(); } catch (_) {}
        } else if (Array.isArray(bitmap._loadListeners)) {
            while (bitmap._loadListeners.length > 0) {
                const fn = bitmap._loadListeners.shift();
                try { fn?.(bitmap); } catch (_) {}
            }
        }
    }
    function recoverMissingAudio(audio, fallbackUrl) {
        if (!audio || typeof audio !== 'object') return;
        const url = fallbackUrl || audio._url || audio.url || '(未知音频)';
        logMissingResource('音频', url);
        audio._hasError = false;
        if (audio._state === 'error') audio._state = 'none';
        audio.__emuMissing = true;
        if (Array.isArray(audio._loadListeners)) audio._loadListeners.length = 0;
    }
    function installMissingResourceGuard() {
        // 1. 图片容错（MZ Bitmap.checkError / ImageManager.throwLoadError）
        if (window.Bitmap?.prototype) {
            wrap(window.Bitmap.prototype, 'checkError', original => function (...args) {
                if (typeof this.isError === 'function' && this.isError()) {
                    recoverMissingBitmap(this);
                    return;
                }
                return original.apply(this, args);
            });
        }
        if (window.ImageManager) {
            wrap(window.ImageManager, 'throwLoadError', () => function (bitmap) {
                recoverMissingBitmap(bitmap);
            });
        }

        // 2. 音频容错（WebAudio / AudioManager / Html5Audio）
        if (window.WebAudio?.prototype) {
            for (const method of ['_onError', '_onXhrError']) {
                wrap(window.WebAudio.prototype, method, original => function (...args) {
                    const result = original.apply(this, args);
                    recoverMissingAudio(this);
                    return result;
                });
            }
        }
        if (window.AudioManager) {
            wrap(window.AudioManager, 'checkWebAudioError', () => function (webAudio) {
                if (webAudio && typeof webAudio.isError === 'function' && webAudio.isError()) {
                    recoverMissingAudio(webAudio);
                }
            });
            wrap(window.AudioManager, 'throwLoadError', () => function (webAudio) {
                recoverMissingAudio(webAudio);
            });
            wrap(window.AudioManager, 'checkErrors', original => function (...args) {
                try {
                    return original.apply(this, args);
                } catch (error) {
                    const msg = Array.isArray(error) ? String(error[1] || error[0] || '') : String(error?.message || error || '');
                    if (Array.isArray(error) || /Failed to load|LoadError/i.test(msg)) {
                        logMissingResource('音频', msg.replace(/^Failed to load:\s*/i, ''));
                        return;
                    }
                    throw error;
                }
            });
        }
        if (window.Html5Audio) {
            wrap(window.Html5Audio, '_onError', original => function (...args) {
                const result = original.apply(this, args);
                recoverMissingAudio(this);
                return result;
            });
        }

        // 3. 视频容错（MV Graphics._onVideoError / MZ Video._onError）
        if (window.Graphics) {
            wrap(window.Graphics, '_onVideoError', original => function (...args) {
                logMissingResource('视频', this._video?.currentSrc || this._video?.src || '(未知视频)');
                this._videoLoading = false;
                try { original.apply(this, args); } catch (_) {}
                try { this._updateVisibility?.(false); } catch (_) {}
            });
        }
        if (window.Video) {
            wrap(window.Video, '_onError', original => function (...args) {
                logMissingResource('视频', this._element?.currentSrc || this._element?.src || '(未知视频)');
                this._loading = false;
                try { original.apply(this, args); } catch (_) {}
                try { this._updateVisibility?.(false); } catch (_) {}
            });
        }

        // 4. 兜底拦截 MV 1.5+ / MZ SceneManager.catchLoadError 中的媒体加载错误（保留核心 JSON 数据库错误）
        if (window.SceneManager) {
            wrap(window.SceneManager, 'catchLoadError', original => function (e) {
                const url = Array.isArray(e) ? e[1] : (e?.url || '');
                if (isSkippableMediaUrl(url)) {
                    logMissingResource('媒体', url);
                    return;
                }
                return original.call(this, e);
            });
        }
    }

    function install() {
        hookElementCreation();
        wrap(window.Game_Event?.prototype, 'drill_EMS_setupMutiSwitch', original => function (...args) {
            // Legacy Drill EMS initializes only in the constructor, which JsonEx
            // does not rerun when restoring events from older saves.
            if (this._drill_EMS == null) this._drill_EMS = {};
            if (this._drill_EMS.keys == null) this._drill_EMS.keys = {};
            if (this._drill_EMS.locks == null) {
                this._drill_EMS.locks = {};
                // Locks persist across pages: restore their first-page comments
                // before the plugin reads the currently active page.
                this._drill_EMS_isFirstBirth = true;
                log('warning', '已补齐旧存档计数开关数据，地图: ' + this._mapId + '，事件: ' + this._eventId);
            }
            return original.apply(this, args);
        });
        installStorage();
        installViewport();
        installMemoryOptimizer();
        installNativeAudio();
        installMissingResourceGuard();
        const manager = window.SceneManager;
        // MV's stock scheduler does not retain its RAF handle. A hidden WKWebView
        // can retain the old callback, then resume() adds a second endless loop.
        // Only replace that known scheduler; custom/plugin schedulers stay intact.
        if (manager && /requestAnimationFrame\(this\.update\.bind\(this\)\)/.test(String(manager.requestUpdate))) {
            wrap(manager, 'requestUpdate', () => function () {
                // Boot can finish after the host hid the page. Preserve the
                // intent to start the loop when the user returns.
                if (hostPaused && !this._stopped) {
                    resumeScene = true;
                    this.stop?.();
                }
                if (hostPaused || this._stopped || pendingSceneFrame !== null) return;
                const frame = window.requestAnimationFrame(() => {
                    if (pendingSceneFrame !== frame) return;
                    pendingSceneFrame = null;
                    if (!hostPaused && !this._stopped) this.update();
                });
                pendingSceneFrame = frame;
            });
        }
        wrap(manager, 'stop', original => function (...args) {
            if (pendingSceneFrame !== null) {
                window.cancelAnimationFrame(pendingSceneFrame);
                pendingSceneFrame = null;
            }
            return original.apply(this, args);
        });
        wrap(window.SceneManager, 'updateMain', original => function (...args) {
            if (hostPaused) return;
            if (resumeStartedAt !== null) {
                log('info', '游戏恢复首帧: ' + (Date.now() - resumeStartedAt) + 'ms，场景: ' + (this._scene?.constructor?.name || '未知'));
                resumeStartedAt = null;
            }
            if (performanceEnabled && !hostPaused) {
                const now = window.performance.now();
                if (previousFrameTime && frameIntervals.length < 240) frameIntervals.push(now - previousFrameTime);
                previousFrameTime = now;
            }
            return original.apply(this, args);
        });
        wrap(window.HTMLMediaElement?.prototype, 'play', original => function (...args) {
            const media = this;
            enableInlineVideo(media);
            const source = this.currentSrc || this.src || '';
            const caller = new Error('媒体播放调用位置').stack;
            const result = original.apply(this, args);
            if (result && typeof result.then === 'function') {
                asyncSources.set(result, '媒体播放: ' + (source || '未设置地址'));
                // Observe the original promise without converting rejection into
                // success for callers that explicitly await/catch play().
                result.then(undefined, error => {
                    const cancelled = error?.name === 'AbortError' &&
                        (media.paused || !source || (media.currentSrc || media.src || '') !== source);
                    log(cancelled ? 'warning' : 'error',
                        (cancelled ? '媒体播放已取消（暂停/换源/空地址）: ' : '媒体播放失败: ') +
                        (source || '未设置地址') + '\n' + describe(error) + '\n' + caller);
                });
            }
            return result;
        });
        wrap(window.Game_Interpreter?.prototype, 'command122', original => function (...args) {
            const params = this._params;
            if (params?.[0] !== 80 || params[1] !== 80 || params[2] !== 0 ||
                params[3] !== 4 || params[4] !== '""睡觉""') return original.apply(this, args);
            this._params = params.slice();
            this._params[4] = '"睡觉"';
            try { return original.apply(this, args); }
            finally { this._params = params; }
        });
        // MV + PIXI 4 Canvas keeps a pattern from the previous tiling bitmap.
        // Animated title frames change bitmaps but MV only resets tilingTexture.
        wrap(window.TilingSprite?.prototype, '_onBitmapLoad', original => function (...args) {
            this._canvasPattern = null;
            return original.apply(this, args);
        });
        // Drill global files bypass MV's ordinary load/save methods. Install
        // immediately after its core plugin, before title plugins read visibility.
        const sm = window.StorageManager;
        const drillName = settings => {
            if (settings?.url_type !== '当前游戏根目录' || !/^save\/?$/.test(settings.url_path) ||
                settings.suffix !== 'rpgsave') return null;
            return validName(settings.name + '.rpgsave').toLowerCase();
        };
        wrap(sm, 'drill_COGS_loadFromWebStorage', original => function (settings) {
            const name = drillName(settings);
            if (!name) return original.call(this, settings);
            // Do not read shared browser keys from another game's Drill plugins.
            return hasFile(name) ? readRaw(name) : '';
        });
        wrap(sm, 'drill_COGS_saveToWebStorage', original => function (settings, json) {
            const name = drillName(settings);
            if (!name) return original.call(this, settings, json);
            JSON.parse(json);
            writeMV(name, window.LZString.compressToBase64(json));
        });
        wrap(window.Input, 'update', original => function (...args) {
            const result = original.apply(this, args);
            for (const [code, entry] of heldKeys) {
                entry.sampled = true;
                if (entry.release) { heldKeys.delete(code); dispatchKey(entry, false); }
            }
            return result;
        });
        wrap(window.DataManager, 'loadGlobalInfo', original => function (...args) {
            const info = original.apply(this, args);
            return repairMVIndex(info, this);
        });
        wrap(window.DataManager, 'loadGame', original => function (id, ...args) {
            log('info', '开始读取存档: ' + id);
            const failure = error => log('error', '读取存档失败: ' + id + ': ' +
                (error ? describe(error) : '引擎返回失败，请检查存档索引、插件及上方异常日志'));
            try {
                const result = original.call(this, id, ...args);
                if (result && typeof result.then === 'function') return result.then(value => {
                    if (value === false) failure();
                    return value;
                }, error => { failure(error); throw error; });
                if (result === false) failure();
                return result;
            } catch (error) { failure(error); throw error; }
        });
        wrap(window.Window_TitleCommand?.prototype, 'processOk', original => function (...args) {
            if (this.currentSymbol?.() === 'continue' && this.isCurrentItemEnabled?.() === false) {
                log('error', '继续游戏不可用: ' + JSON.stringify(saveDiag()));
            }
            return original.apply(this, args);
        });
        // Observe the engine; preserve plugin implementations and readiness checks.
        wrap(window.SceneManager, 'run', original => function (...args) {
            installStorage();
            installMemoryOptimizer();
            installNativeAudio();
            installMissingResourceGuard();
            log('info', '引擎开始启动: ' + (args[0]?.name || 'unknown'));
            return original.apply(this, args);
        });
        wrap(window.SceneManager, 'catchException', original => function (error) {
            resumeScene = false;
            log('error', '引擎停止: ' + describe(error));
            return original.call(this, error);
        });
        wrap(window.DataManager, 'loadDatabase', original => function (...args) {
            log('info', '开始加载数据库');
            return original.apply(this, args);
        });
        wrap(window.DataManager, 'loadMapData', original => function (id) {
            purgeTransientImages(false);
            log('info', '开始加载地图: ' + id);
            reportTelemetry('加载地图 ' + id);
            return original.call(this, id);
        });
        // 崩溃前执行轨迹：插件指令 / 显示图片 / 公共事件
        wrap(window.Game_Interpreter?.prototype, 'command356', original => function (...args) {
            reportTelemetry('插件指令: ' + String(this._params?.[0] ?? ''));
            return original.apply(this, args);
        });
        wrap(window.Game_Interpreter?.prototype, 'command231', original => function (...args) {
            reportTelemetry('显示图片[' + this._params?.[0] + ']: ' + String(this._params?.[1] ?? ''));
            return original.apply(this, args);
        });
        wrap(window.Game_Interpreter?.prototype, 'command117', original => function (...args) {
            reportTelemetry('公共事件 ' + this._params?.[0]);
            return original.apply(this, args);
        });
    }
    // The server calls this immediately after the core managers script executes,
    // before plugins/main.js can perform their first configuration/save read.
    window.__emuInstallRuntime = install;
    document.addEventListener('DOMContentLoaded', install);
    window.addEventListener('load', install, true);
    install();
    function scheduleMonitor() {
        clearTimeout(monitor);
        if (!monitorStopped && !hostPaused && !document.hidden) {
            monitor = setTimeout(runMonitor, ready ? 1000 : 100);
        }
    }
    function runMonitor() {
        if (monitorStopped || hostPaused || document.hidden) return;
        install();
        memoryGovernor();
        reportTelemetry(null);
        const manager = window.SceneManager;
        const scene = manager?._scene;
        const started = manager && (manager._sceneStarted === true ||
            (typeof scene?.isStarted === 'function' && scene.isStarted() === true));
        const name = scene?.constructor?.name;
        if (!ready && started && name && name !== 'Scene_Boot' && name !== 'Scene_Splash' && !manager._stopped) {
            ready = true;
            log('ready', name);
            if (!diagDone && window.DataManager && window.StorageManager) {
                diagDone = true;
                try { window.__emuSaveDiag(); } catch (_) { /* diagnostic only, never block the game */ }
            }
        }
        scheduleMonitor();
    }
    scheduleMonitor();
    document.addEventListener('visibilitychange', () => {
        clearTimeout(monitor);
        if (!document.hidden && !hostPaused && !monitorStopped) {
            install();
            scheduleMonitor();
        }
    });
    // A diagnostic timeout reports state; it never forces an unready scene ahead.
    const watchdog = setTimeout(() => {
        if (ready) return;
        const dm = window.DataManager;
        const missing = (dm?._databaseFiles || []).filter(file => !window[file.name]).map(file => file.src);
        const imageCache = window.ImageManager?._imageCache?._items || window.ImageManager?._cache || {};
        const images = Object.keys(imageCache).filter(key => {
            const bitmap = imageCache[key]?.bitmap || imageCache[key];
            return bitmap?._loadingState && bitmap._loadingState !== 'loaded' && bitmap._loadingState !== 'none';
        }).slice(0, 12);
        log('warning', '启动尚未完成: ' + JSON.stringify({
            document: document.readyState,
            engine: window.Utils?.RPGMAKER_NAME || 'HTML5/unknown',
            scene: window.SceneManager?._scene?.constructor?.name || '未创建',
            stopped: window.SceneManager?._stopped,
            storage: window.StorageManager?.__emuStorage || '未安装',
            missingDatabase: missing,
            mapLoaded: !!window.$dataMap,
            pendingImages: images,
            fonts: window.FontManager?._states || null,
            errorUrl: dm?._errorUrl || null
        }));
    }, 15000);
    window.addEventListener('pagehide', () => { monitorStopped = true; clearTimeout(monitor); clearTimeout(watchdog); });
    // For non-RPG HTML5 pages, report page readiness without claiming engine readiness.
    window.addEventListener('load', () => setTimeout(() => {
        if (!window.SceneManager && !window.Utils?.RPGMAKER_NAME && !failed) {
            ready = true;
            try {
                const scripts = Array.from(document.scripts || []).map(s =>
                    s.src ? s.src.split('/').slice(-2).join('/') : '(inline)');
                log('warning', '页面诊断: ' + JSON.stringify({
                    scripts: scripts.slice(0, 20),
                    scriptCount: scripts.length,
                    sceneManager: !!window.SceneManager,
                    rpgMaker: window.Utils?.RPGMAKER_NAME || null,
                    dataSystem: !!window.$dataSystem,
                    canvasCount: document.querySelectorAll('canvas').length,
                    page: location.pathname.split('/').pop()
                }));
            } catch (_) { /* diagnostic only, never block pageReady */ }
            log('pageReady', 'HTML5 页面已加载');
        }
    }, 1000));
})();
