const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const runtime = fs.readFileSync(path.join(__dirname, '../Services/GameRuntime.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('MPP choice cancel fix preserves disabled rows and permits synthetic cancel branches', () => {
    const server = fs.readFileSync(path.join(__dirname, '../Services/LocalGameServer.swift'), 'utf8');
    const condition = server.match(/let fixed = "(this\.isCancelEnabled\(\).*?)"/)[1];
    const check = new Function('index', 'type', 'return ' + condition);
    const window = {maxItems: () => 2, isCancelEnabled: () => true,
        isCommandEnabled(index) { return [{enabled: true}, {enabled: false}][index].enabled; }};
    assert.equal(check.call(window, -1, -2), false);
    assert.equal(check.call(window, 2, 3), false);
    assert.equal(check.call(window, 1, 3), true);
    assert.equal(check.call(window, 0, 3), false);
});

function environment({saves = {}, startupSaves = {}, namespace = 'game-a', gameTitle = '', journal = new Map(), fetch: fetchImpl} = {}) {
    const logs = [], requests = [], timers = new Map(), events = new Map();
    let sequence = 0;
    // Bootstrap 带元信息和有上限的小存档缓存，其他正文经 GET /save/<name> 按需拉取。
    const savesMeta = Object.fromEntries(
        Object.entries(saves).map(([name, text]) => [name, {size: text.length}]));
    const ctx = {
        __emuBootstrap: {savesMeta, startupSaves, namespace, gameTitle, session: 'session-a'},
        console: {log() {}, warn() {}, error() {}},
        webkit: {messageHandlers: {emuLog: {postMessage(message) { logs.push(message); }}}},
        AbortController,
        XMLHttpRequest: class {
            open(method, url, async) { this.url = url; this.method = method; this.async = async; }
            send() {
                assert.equal(this.async, false);
                requests.push({url: this.url, method: this.method, synchronous: true});
                const name = decodeURIComponent(this.url.slice(6));
                this.status = Object.prototype.hasOwnProperty.call(saves, name) ? 200 : 404;
                this.responseText = saves[name] || '';
            }
        },
        localStorage: {
            get length() { return journal.size; },
            key(i) { return [...journal.keys()][i]; },
            getItem(key) { return journal.get(key) ?? null; },
            setItem(key, value) { journal.set(key, value); },
            removeItem(key) { journal.delete(key); }
        },
        setTimeout(fn, delay) { timers.set(++sequence, {fn, delay}); return sequence; },
        clearTimeout(id) { timers.delete(id); },
        setInterval(fn, delay) { timers.set(++sequence, {fn, delay}); return sequence; },
        clearInterval(id) { timers.delete(id); },
        addEventListener(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); },
        document: {readyState: 'complete', addEventListener(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); }},
        fetch(url, options) {
            requests.push({url, ...options});
            if (fetchImpl) return fetchImpl(url, options);
            // 默认桩：GET /save/<name> 从 saves 表提供正文（带 text()），写/删一律成功。
            const path = String(url).split('?')[0];
            if (path.startsWith('/save/')) {
                // 写/删一律成功；只有 GET 读才按初始表返回（缺失则 404）。
                if (!options || !options.method || options.method === 'GET') {
                    const name = decodeURIComponent(path.slice(6));
                    if (Object.prototype.hasOwnProperty.call(saves, name)) {
                        return Promise.resolve({ok: true, status: 200, text: async () => saves[name]});
                    }
                    return Promise.resolve({ok: false, status: 404});
                }
                return Promise.resolve({ok: true, status: 200});
            }
            return Promise.resolve({ok: true, status: 200});
        },
        // Codec is intentionally stubbed: tests exercise storage contracts/ordering,
        // not LZString/pako's compression implementation.
        LZString: {compressToBase64: value => 'zip:' + value, decompressFromBase64: value => value.startsWith('zip:') ? value.slice(4) : null}
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(runtime, ctx);
    return {ctx, logs, requests, journal, events, timers,
        // No background preload; storage reads must work immediately.
        ready: Promise.resolve(),
        poll() { for (const [id, timer] of [...timers]) if (timer.delay === 100) { timers.delete(id); timer.fn(); } }, timeout() { for (const timer of [...timers.values()]) if (timer.delay === 15000) timer.fn(); }};
}
function mv(env) {
    env.ctx.StorageManager = {load() {}, save() {}, localFilePath() {}};
    env.ctx.__emuInstallRuntime();
    return env.ctx.StorageManager;
}

test('memory hooks attach to late engine classes and report bounded cache diagnostics', () => {
    const env = environment();
    env.ctx.SceneManager = {};
    env.ctx.__emuInstallRuntime();
    let transfers = 0;
    env.ctx.Game_Player = function () {};
    env.ctx.Game_Player.prototype = {isTransferring: () => true, _newMapId: 2,
        performTransfer() { transfers++; return 'transferred'; }};
    env.ctx.$gameMap = {mapId: () => 1};
    env.ctx.ImageCache = {limit: 100000000};
    const bitmap = {width: 1024, height: 1024, isReady: () => true};
    const items = {'img/tilesets/map.png': {bitmap}, 'img/pictures/kept.png': {bitmap, reservationId: 'scene'}};
    env.ctx.ImageManager = {_imageCache: {_items: items}};
    env.ctx.__emuInstallRuntime();
    const method = env.ctx.Game_Player.prototype.performTransfer;
    env.ctx.__emuInstallRuntime();
    assert.equal(env.ctx.Game_Player.prototype.performTransfer, method);
    assert.equal(env.ctx.ImageCache.limit, 12000000);
    const player = new env.ctx.Game_Player();
    assert.equal(player.performTransfer(), 'transferred');
    assert.equal(transfers, 1);
    assert.equal(items['img/tilesets/map.png'], undefined);
    assert.equal(items['img/pictures/kept.png'].bitmap, bitmap);
    const report = env.ctx.__emuMemoryDiag();
    assert.equal(report.cachedImages, 1);
    assert.equal(report.reserved, 1);
    assert.equal(report.pixelMiB, 4);
    assert.equal(report.topFolders[0].folder, 'img/pictures');
    assert.match(report.scope, /不代表进程总内存/);
});

test('memory purge evicts references without mutating readonly or shared Bitmap resources', () => {
    const env = environment();
    let destroyed = 0;
    const texture = {destroy() { destroyed++; }};
    const canvas = {width: 1024, height: 1024};
    const bitmap = Object.freeze({width: 1024, height: 1024,
        get _baseTexture() { return texture; }, get _canvas() { return canvas; },
        isReady: () => true, destroy() { destroyed++; }});
    const loading = {isReady: () => false};
    const items = {
        'img/pictures/active.png': {bitmap},
        'img/pictures/reserved.png': {bitmap, reservationId: 'scene'},
        'img/pictures/loading.png': {bitmap: loading},
        'img/system/Window.png': {bitmap}
    };
    const metadata = {};
    env.ctx.ImageManager = {_imageCache: {_items: items}, _cache: {'img/pictures/shared.png': bitmap, _inner: metadata}};
    env.ctx.__emuPurgeMemory(true);
    assert.equal(items['img/pictures/active.png'], undefined);
    assert.equal(env.ctx.ImageManager._cache['img/pictures/shared.png'], undefined);
    assert.equal(env.ctx.ImageManager._cache._inner, metadata);
    assert.equal(items['img/pictures/reserved.png'].bitmap, bitmap);
    assert.equal(items['img/pictures/loading.png'].bitmap, loading);
    assert.equal(items['img/system/Window.png'].bitmap, bitmap);
    assert.equal(destroyed, 0);
    assert.equal(bitmap._baseTexture, texture);
    assert.equal(canvas.width, 1024);
    assert.equal(canvas.height, 1024);
    assert.ok(env.logs.some(log => log.message.includes('实际释放由引擎回收')));
});

test('memory governor clamps WebContent limits, revokes async Decrypter blobs, and disposes owned canvases', () => {
    const env = environment();
    const revoked = [];
    let workerTerminated = 0;
    let disposedTextures = 0;
    env.ctx.URL = {revokeObjectURL: url => revoked.push(url)};
    env.ctx.stbvorbis = {terminateIdle: () => workerTerminated++};
    env.ctx.__emuIncreasedMemoryLimit = true;
    env.ctx.SceneManager = {};
    env.ctx.ImageCache = {limit: 100000000};
    env.ctx.PIXI = {settings: {GC_MAX_IDLE: 3600, GC_MAX_CHECK_COUNT: 600, RESOLUTION: 3}};
    env.ctx.Bitmap = function () {};
    env.ctx.Bitmap.prototype = {_onLoad() {}, _onError() {}};
    env.ctx.Window_Base = function () {};
    env.ctx.Window_Base.prototype = {createContents() { this.contents = {__canvas: {width: 512, height: 512}}; }};
    env.ctx.AudioManager = {
        _seBuffers: Array.from({length: 10}, (_, i) => ({
            isPlaying: () => i === 9,
            _buffer: {duration: 2, sampleRate: 44100, numberOfChannels: 2},
            _data: new ArrayBuffer(16),
            _loadListeners: [() => {}]
        })),
        playSe() {}
    };
    const bigBitmap = {width: 4096, height: 6144, isReady: () => true}; // 96 MiB
    env.ctx.ImageManager = {_imageCache: {_items: {'img/pictures/cg.png': {bitmap: bigBitmap}}, _truncateCache() {}}};
    env.ctx.__emuInstallRuntime();
    // WebContent limit must not double with host increased-memory-limit.
    assert.equal(env.ctx.ImageCache.limit, 12000000);
    assert.equal(env.ctx.PIXI.settings.RESOLUTION, 1);
    // Yellow tier triggers at 80 MiB (96 MiB image -> yellow, tightens to 8M pixels, terminates idle WASM worker).
    const status = env.ctx.__emuMemoryGovernor(true);
    assert.equal(status.tier, 'yellow');
    assert.equal(env.ctx.ImageCache.limit, 8000000);
    assert.equal(workerTerminated, 1);
    // Async Decrypter blob URL is revoked on Bitmap._onLoad.
    const decrypted = Object.create(env.ctx.Bitmap.prototype);
    decrypted._image = {src: 'blob:http://127.0.0.1/encrypted-1'};
    decrypted._onLoad();
    assert.deepEqual(revoked, ['blob:http://127.0.0.1/encrypted-1']);
    // Replaced Window_Base.contents collapses its owned canvas and disposes GPU texture.
    const oldCanvas = {width: 800, height: 600};
    const win = Object.create(env.ctx.Window_Base.prototype);
    win.contents = {__canvas: oldCanvas, __baseTexture: {dispose: () => disposedTextures++}};
    win.createContents();
    assert.equal(disposedTextures, 1);
    assert.equal(oldCanvas.width, 1);
    assert.equal(oldCanvas.height, 1);
    // AudioManager.playSe prunes finished SE buffers.
    env.ctx.AudioManager.playSe({name: 'Cursor'});
    assert.equal(env.ctx.AudioManager._seBuffers.length, 1);
});

test('native audio proxy offloads BGM/BGS/ME/SE to native engine with isSE flag', () => {
    const env = environment();
    const audioMessages = [];
    env.ctx.webkit.messageHandlers.emuAudio = {postMessage: msg => audioMessages.push(msg)};
    let webAudioLoads = 0;
    function WebAudio(url) { this.initialize(url); }
    WebAudio.prototype = {
        initialize(url) { this._url = url; this._volume = 1; this._pitch = 1; this._pan = 0; this._loadListeners = []; this._stopListeners = []; this._load(url); },
        _load() { webAudioLoads++; },
        _callLoadListeners() { while (this._loadListeners.length) this._loadListeners.shift()(); },
        clear() {},
        isReady() { return true; },
        isError() { return false; },
        isPlaying() { return false; },
        play() {},
        stop() {},
        fadeIn() {},
        fadeOut() {},
        seek() { return 0; },
        get volume() { return this._volume; },
        set volume(v) { this._volume = v; },
        get pitch() { return this._pitch; },
        set pitch(v) { this._pitch = v; },
        get pan() { return this._pan; },
        set pan(v) { this._pan = v; }
    };
    env.ctx.WebAudio = WebAudio;
    env.ctx.__emuInstallRuntime();

    // BGM -> routed to native engine, zero WebAudio _load
    const bgm = new env.ctx.WebAudio('audio/bgm/Theme1.ogg');
    assert.equal(webAudioLoads, 0);
    assert.equal(bgm.isReady(), false);
    assert.equal(audioMessages[0].action, 'load');
    assert.equal(audioMessages[0].url, 'audio/bgm/Theme1.ogg');
    assert.equal(audioMessages[0].isSE, false);
    let loadFired = 0;
    bgm._loadListeners.push(() => loadFired++);
    bgm.play(true, 1.5);
    assert.equal(bgm.isPlaying(), true);
    // Native ready triggers load listener and pending play
    env.ctx.__emuNativeAudioEvent(audioMessages[0].id, 'ready', {duration: 180, sampleRate: 44100, loopStart: 10, loopLength: 160});
    assert.equal(bgm.isReady(), true);
    assert.equal(loadFired, 1);
    assert.equal(audioMessages[1].action, 'play');
    assert.equal(audioMessages[1].loop, true);
    assert.equal(audioMessages[1].offset, 1.5);
    bgm.volume = 0.6;
    assert.equal(audioMessages[2].action, 'volume');
    assert.equal(audioMessages[2].value, 0.6);
    bgm.fadeOut(2);
    assert.equal(audioMessages[3].action, 'fadeOut');
    assert.equal(audioMessages[3].duration, 2);
    bgm.destroy();
    assert.equal(audioMessages[4].action, 'destroy');

    // SE -> routed to native SE pool (isSE: true), zero WebAudio _load
    const se = new env.ctx.WebAudio('audio/se/Cursor1.ogg');
    assert.equal(webAudioLoads, 0);
    assert.ok(se.__emuAudioId);
    const seLoad = audioMessages.find(m => m.id === se.__emuAudioId && m.action === 'load');
    assert.equal(seLoad.isSE, true);

    // Custom/non-standard URL stays in WebAudio
    const custom = new env.ctx.WebAudio('custom/synth.wav');
    assert.equal(webAudioLoads, 1);
    assert.equal(custom.__emuAudioId, undefined);
});

test('native graph rejection hands play and listeners back to WebAudio across plugin aliases', () => {
    const {ctx} = environment();
    const messages = [];
    ctx.webkit.messageHandlers.emuAudio = {postMessage: m => messages.push(m)};
    class WebAudio {
        constructor(url) { this.initialize(url); }
        initialize(url) { this.stop(); this._url = url; this.webLoads = (this.webLoads || 0) + 1; this._stopListeners = []; }
        stop() { while (this._stopListeners?.length) this._stopListeners.shift()(); }
        play(loop, offset) { this.webPlay = [loop, offset]; }
        addStopListener(fn) { this._stopListeners.push(fn); }
    }
    ctx.WebAudio = WebAudio;
    ctx.__emuInstallRuntime();
    const aliased = WebAudio.prototype.initialize;
    WebAudio.prototype.initialize = function (url) { aliased.call(this, url); };
    ctx.__emuInstallRuntime();
    for (const stage of ['loading', 'playing', 'resuming', 'stopped']) {
        const wa = new WebAudio('audio/bgs/mono.ogg');
        const id = wa.__emuAudioId;
        wa.play(true, 2.5);
        if (stage !== 'loading') ctx.__emuNativeAudioEvent(id, 'ready', {duration: 10});
        if (stage === 'stopped') wa.stop();
        let stops = 0;
        wa.addStopListener(() => stops++);
        ctx.__emuNativeAudioEvent(id, 'error', {message: 'format rejected', offset: stage === 'resuming' ? 7 : undefined});
        ctx.__emuNativeAudioEvent(id, 'error', {message: 'late callback'});
        assert.equal(wa.webLoads, 1);
        assert.equal(wa.__emuAudioId, undefined);
        assert.deepEqual(wa.webPlay, stage === 'stopped' ? undefined : [true, stage === 'resuming' ? 7 : 2.5]);
        assert.equal(stops, 0);
        wa.stop();
        assert.equal(stops, 1);
        assert.equal(messages.filter(m => m.id === id && m.action === 'destroy').length, 1);
    }
    assert.equal(messages.filter(m => m.action === 'load').length, 4);
});

test('legacy Drill EMS restores missing save fields and first-page locks without resetting existing state', () => {
    const env = environment();
    env.ctx.Game_Event = function () {};
    env.ctx.Game_Event.prototype.drill_EMS_setupMutiSwitch = function () {
        if (!this._erased && this._drill_EMS_isFirstBirth) {
            this._drill_EMS_isFirstBirth = false;
            this._drill_EMS.locks.firstPage = {num: 4};
        }
        this._drill_EMS.keys = {};
        if (!this._erased) this._drill_EMS.keys.currentPage = true;
        return 'original result';
    };
    const event = Object.create(env.ctx.Game_Event.prototype);
    event._eventId = 3;
    event._mapId = 7;
    assert.throws(() => event.drill_EMS_setupMutiSwitch(), TypeError);
    env.ctx.__emuInstallRuntime();
    assert.equal(event.drill_EMS_setupMutiSwitch(), 'original result');
    assert.equal(event._drill_EMS.locks.firstPage.num, 4);
    assert.equal(event._drill_EMS.keys.currentPage, true);
    event._drill_EMS.locks.firstPage.num = 9;
    const state = event._drill_EMS;
    event.drill_EMS_setupMutiSwitch();
    assert.equal(event._drill_EMS, state);
    assert.equal(state.locks.firstPage.num, 9);
    assert.equal(env.logs.filter(log => log.message.includes('计数开关')).length, 1);
    const erased = Object.create(env.ctx.Game_Event.prototype);
    erased._erased = true;
    erased.drill_EMS_setupMutiSwitch();
    assert.equal(Object.keys(erased._drill_EMS.keys).length, 0);
    assert.equal(Object.keys(erased._drill_EMS.locks).length, 0);
    assert.equal(env.requests.length, 0);
    env.ctx.Game_Event.prototype.drill_EMS_setupMutiSwitch = () => { throw new Error('unrelated plugin failure'); };
    env.ctx.__emuInstallRuntime();
    assert.throws(() => event.drill_EMS_setupMutiSwitch(), /unrelated plugin failure/);
});
function mz(env) {
    env.ctx.StorageManager = {loadZip() {}, saveZip() {}, loadObject(name) { return this.loadZip(name).then(JSON.parse); }, saveObject(name, object) { return this.saveZip(name, JSON.stringify(object)); }};
    env.ctx.__emuInstallRuntime();
    return env.ctx.StorageManager;
}

test('known malformed sleep expression is repaired without mutating event data or masking other errors', () => {
    const env = environment();
    env.ctx.Game_Interpreter = function () {};
    env.ctx.Game_Interpreter.prototype.command122 = function () { return eval(this._params[4]); };
    env.ctx.__emuInstallRuntime();
    const interpreter = new env.ctx.Game_Interpreter();
    const params = [80, 80, 0, 4, '""睡觉""'];
    interpreter._params = params;
    assert.equal(interpreter.command122(), '睡觉');
    assert.equal(interpreter._params, params);
    assert.equal(params[4], '""睡觉""');
    interpreter._params = [81, 81, 0, 4, '""睡觉""'];
    assert.throws(() => interpreter.command122(), SyntaxError);
    interpreter._params = [80, 80, 0, 4, '40 + 2'];
    assert.equal(interpreter.command122(), 42);
    env.ctx.Game_Interpreter.prototype.command122 = function () { throw new Error('real failure'); };
    env.ctx.__emuInstallRuntime();
    interpreter._params = params;
    assert.throws(() => interpreter.command122(), /real failure/);
    assert.equal(interpreter._params, params);
});

test('game and plugin videos stay inline before load, autoplay and direct play', () => {
    const env = environment();
    const result = Promise.resolve();
    class Media {
        constructor(tag) { this.localName = tag.toLowerCase(); }
        play() {
            if (this.localName === 'video') assert.equal(this.playsInline, true);
            return result;
        }
    }
    class Video extends Media {
        constructor() { super('video'); this.playsInline = false; }
    }
    env.ctx.HTMLMediaElement = Media;
    env.ctx.document.createElement = tag => tag.toLowerCase() === 'video' ? new Video() : new Media(tag);
    env.ctx.__emuInstallRuntime();
    const video = env.ctx.document.createElement('VIDEO');
    assert.equal(video.playsInline, true);
    video.playsInline = false;
    assert.equal(video.play(), result);
    const markupVideo = new Video();
    for (const listener of env.events.get('loadstart')) listener({target: markupVideo});
    assert.equal(markupVideo.playsInline, true);
    const audio = env.ctx.document.createElement('audio');
    assert.equal(audio.play(), result);
    assert.equal('playsInline' in audio, false);
});

test('media observer classifies cancellations and preserves rejected play promises for callers', async () => {
    const env = environment();
    env.ctx.HTMLMediaElement = function () {};
    let result;
    env.ctx.HTMLMediaElement.prototype.play = () => result;
    env.ctx.__emuInstallRuntime();
    const media = new env.ctx.HTMLMediaElement();
    for (const scenario of [
        {name: 'AbortError', src: '', paused: false, level: 'warning'},
        {name: 'AbortError', src: 'title.webm', paused: true, level: 'warning'},
        {name: 'AbortError', src: 'title.webm', paused: false, level: 'error'},
        {name: 'NotSupportedError', src: 'title.webm', paused: false, level: 'error'}
    ]) {
        Object.assign(media, scenario);
        const error = Object.assign(new Error('play failed'), {name: scenario.name});
        result = Promise.reject(error);
        assert.equal(media.play(), result);
        await assert.rejects(result, value => value === error);
        await tick();
        assert.equal(env.logs.at(-1).level, scenario.level);
        assert.match(env.logs.at(-1).message, /媒体播放调用位置/);
    }
});
test('performance sampling is opt-in, bounded, and labels pixel estimates separately from heap', () => {
    const env = environment();
    let now = 100;
    env.ctx.performance = {now: () => now};
    env.ctx.SceneManager = {updateMain() {}};
    env.ctx.ImageManager = {_imageCache: {_items: {a: {bitmap: {width: 1024, height: 1024}}}}};
    env.ctx.__emuInstallRuntime();
    env.ctx.SceneManager.updateMain();
    assert.equal(env.ctx.__emuPerformance().fps, 0);
    for (let i = 0; i < 61; i++) { now += 1000 / 60; env.ctx.SceneManager.updateMain(); }
    const result = env.ctx.__emuPerformance();
    assert.equal(result.fps, 60);
    assert.equal(result.pixelMiB, 4);
    assert.equal(result.heapMiB, null);
    assert.equal(result.pendingWrites, 0);
    env.ctx.__emuStopPerformance();
    now += 1000;
    env.ctx.SceneManager.updateMain();
    assert.equal(env.ctx.__emuPerformance().fps, 0);
});
test('title frame loader prefetches only a neighbour and does not preload the full animation', () => {
    const env = environment();
    const urls = [];
    env.ctx.Bitmap = {load(url) { urls.push(url); return {isReady: () => true}; }};
    const data = {src_img: Array.from({length: 102}, (_, i) => 'frame' + i), src_img_file: 'img/titles1/', smooth: false};
    const first = env.ctx.__emuTitleFrame(data, 0);
    assert.equal(urls.length, 2);
    assert.equal(env.ctx.__emuTitleFrame(data, 0), first);
    env.ctx.__emuTitleFrame(data, 1);
    assert.equal(urls.length, 3);
    for (let i = 2; i < 102; i++) env.ctx.__emuTitleFrame(data, i);
    assert.equal(urls.length, 103, 'only current and next frames loaded during traversal');
    assert.notEqual(env.ctx.__emuTitleFrame(data, 0), first, 'old frame was evicted rather than pinned');
});
test('action sequence frame loader keeps a 2-frame sliding window and releases CPU/GPU buffers', () => {
    const env = environment();
    const urls = [];
    let disposed = 0, clearedImg = 0, bltImageCalls = 0, bltCanvasCalls = 0;
    function FakeBitmap() {}
    FakeBitmap. _reuseImages = [];
    FakeBitmap.load = url => {
        urls.push(url);
        return {
            __emuPrivate: false,
            _image: {src: url},
            __baseTexture: {dispose() { disposed++; }},
            isReady: () => true,
            _clearImgInstance() { clearedImg++; this._image = null; }
        };
    };
    FakeBitmap.prototype = {
        blt(source) { void source._canvas; bltCanvasCalls++; },
        bltImage() { bltImageCalls++; },
        _createCanvas() { this.__baseTexture = {dispose() {}}; }
    };
    env.ctx.Bitmap = FakeBitmap;
    env.ctx.PIXI = {settings: {GC_MAX_IDLE: 3600, GC_MAX_CHECK_COUNT: 600}};
    let bgDisposed = 0, winDisposed = 0;
    env.ctx.SceneManager = {
        _backgroundBitmap: {__baseTexture: {dispose() { bgDisposed++; }}},
        onSceneTerminate() {},
        snapForBackground() { this._backgroundBitmap = {__baseTexture: {}}; }
    };
    env.ctx.Window_Base = function () {};
    env.ctx.Window_Base.prototype = {
        createContents() { this.contents = {__baseTexture: {}}; }
    };
    const oldBgm = {_buffer: {length: 44100 * 180}, _data: new Uint8Array(1024), _loadListeners: [() => {}]};
    env.ctx.AudioManager = {
        _bgmBuffer: oldBgm,
        stopBgm() { this._bgmBuffer = null; }
    };
    env.ctx.__emuInstallRuntime();
    assert.equal(env.ctx.PIXI.settings.GC_MAX_IDLE, 600);
    assert.equal(env.ctx.PIXI.settings.GC_MAX_CHECK_COUNT, 180);

    // Unmodified image-backed Bitmap uses bltImage without triggering lazy _canvas creation.
    const dest = new FakeBitmap();
    let sourceCanvasCreated = 0;
    const unmodifiedSource = {_image: {}, __canvas: null, get _canvas() { sourceCanvasCreated++; return {}; }};
    dest.blt(unmodifiedSource, 0, 0, 10, 10, 0, 0);
    assert.equal(bltImageCalls, 1);
    assert.equal(sourceCanvasCreated, 0, 'must not allocate 2D canvas on unmodified source bitmap');
    const modifiedSource = {_image: {}, __canvas: {}, get _canvas() { return this.__canvas; }};
    dest.blt(modifiedSource, 0, 0, 10, 10, 0, 0);
    assert.equal(bltCanvasCalls, 1);

    let prevTexDisposed = 0;
    dest.__baseTexture = {dispose() { prevTexDisposed++; }};
    dest._createCanvas();
    assert.equal(prevTexDisposed, 1, 'disposes old image BaseTexture when upgrading to 2D canvas');

    const win = new env.ctx.Window_Base();
    win.contents = {__baseTexture: {dispose() { winDisposed++; }}};
    win.createContents();
    assert.equal(winDisposed, 1);
    env.ctx.SceneManager.snapForBackground();
    assert.equal(bgDisposed, 1);

    const stateData = {gif_src: Array.from({length: 50}, (_, i) => 'cg_' + i), gif_src_file: 'img/Special__actionSeq/', tint: 0, smooth: false};
    const stateUnit = {_drill_curIndex: 0, drill_data: () => stateData};
    const controller = {
        _drill_curBitmapPath: 'img/Special__actionSeq/',
        _drill_curBitmapName: 'cg_0',
        _drill_curBitmapTint: 0,
        _drill_curBitmapSmooth: false,
        drill_controllerMain_Act_isPlayingAct: () => false,
        drill_controllerMain_Node_getCurState_Private: () => stateUnit
    };
    const first = env.ctx.__emuActionFrame(controller);
    assert.equal(urls.length, 2, 'loads current frame and prefetches next frame');
    assert.equal(env.ctx.__emuActionFrame(controller), first, 'reuses current frame while active');
    for (let i = 1; i < 50; i++) {
        stateUnit._drill_curIndex = i;
        controller._drill_curBitmapName = 'cg_' + i;
        env.ctx.__emuActionFrame(controller);
    }
    assert.equal(urls.length, 51);
    assert.ok(disposed >= 49, 'disposes GPU BaseTexture immediately when frames leave the 2-frame window');
    assert.ok(clearedImg >= 49, 'clears HTMLImageElement buffer immediately when frames leave the 2-frame window');
    stateUnit._drill_curIndex = 0;
    controller._drill_curBitmapName = 'cg_0';
    assert.notEqual(env.ctx.__emuActionFrame(controller), first, 'evicts past frames from sliding window');
    env.ctx.AudioManager.stopBgm();
    assert.equal(oldBgm._buffer, null, 'releases decoded AudioBuffer on stopBgm');
    assert.equal(oldBgm._data, null);
    assert.equal(oldBgm._loadListeners.length, 0);

    // Same-map decode triggers ImageCache._truncateCache, which disposes evicted BaseTextures.
    let cacheEvictDisposed = 0, requestImagesCalled = 0, queueCleared = 0;
    function FakeImageCache() {
        this._items = {
            oldPic: {bitmap: {__baseTexture: {dispose() { cacheEvictDisposed++; }}}},
            newPic: {bitmap: {__baseTexture: {dispose() { cacheEvictDisposed++; }}}}
        };
    }
    FakeImageCache.prototype = {
        _truncateCache() { delete this._items.oldPic; }
    };
    env.ctx.ImageCache = FakeImageCache;
    const cacheInstance = new FakeImageCache();
    env.ctx.ImageManager = {_imageCache: cacheInstance, _requestQueue: {clear() { queueCleared++; }}};
    env.ctx.Game_Interpreter = {requestImages() { requestImagesCalled++; }};
    FakeBitmap.prototype.isReady = function () { return !!this._ready; };
    FakeBitmap.prototype.decode = function () { this._ready = true; };
    env.ctx.__emuInstallRuntime();
    assert.equal(queueCleared, 1);
    env.ctx.Game_Interpreter.requestImages([{code: 231, parameters: [1, 'unused']}]);
    assert.equal(requestImagesCalled, 0, 'disables speculative event branch image preloading');
    const decodingBitmap = new FakeBitmap();
    decodingBitmap.decode();
    assert.equal(cacheEvictDisposed, 1, 'disposes GPU BaseTexture when ImageCache._truncateCache evicts on decode');

    // Repetitive >-prefixed plugin command console.log spam is throttled.
    const beforeLogCount = env.logs.length;
    env.ctx.console.log('>行走图额外位置偏移 : 偏移量[0,-12]');
    env.ctx.console.log('>行走图额外位置偏移 : 偏移量[0,-12]');
    env.ctx.console.log('>行走图额外位置偏移 : 偏移量[0,-12]');
    assert.equal(env.logs.length - beforeLogCount, 1, 'throttles identical consecutive Drill plugin command logs');
});
test('MV repeated library round trips cancel hidden frames and keep exactly one update loop', () => {
    const env = environment();
    const frames = new Map();
    let next = 0, updates = 0, now = 1000;
    env.ctx.requestAnimationFrame = fn => { frames.set(++next, fn); return next; };
    env.ctx.cancelAnimationFrame = id => frames.delete(id);
    env.ctx.SceneManager = {
        _stopped: false, _currentTime: 0, _accumulator: 1,
        _getTimeInMs: () => now,
        stop() { this._stopped = true; },
        resume() { this._stopped = false; this.requestUpdate(); },
        update() { this.updateMain(); },
        updateMain() { updates++; this.requestUpdate(); }
    };
    vm.runInContext('SceneManager.requestUpdate = function() { if (!this._stopped) requestAnimationFrame(this.update.bind(this)); };', env.ctx);
    env.ctx.__emuInstallRuntime();
    const manager = env.ctx.SceneManager;
    manager.requestUpdate();
    for (let i = 0; i < 10; i++) {
        assert.equal(frames.size, 1);
        const stale = [...frames.values()][0];
        env.ctx.__emuSetPaused(true);
        assert.equal(frames.size, 0);
        // A callback already dispatched by WebKit must not advance a hidden game.
        stale();
        assert.equal(updates, i);
        now += 60000;
        env.ctx.__emuSetPaused(false);
        stale();
        assert.equal(updates, i);
        assert.equal(manager._currentTime, now);
        assert.equal(manager._accumulator, 0);
        manager.requestUpdate();
        env.ctx.__emuInstallRuntime();
        assert.equal(frames.size, 1);
        const [id, callback] = [...frames.entries()][0];
        frames.delete(id);
        callback();
        assert.equal(updates, i + 1);
        assert.equal(frames.size, 1);
    }
    manager.stop();
    assert.equal(frames.size, 0);
    assert.equal(env.logs.filter(item => item.message.includes('游戏恢复首帧')).length, 10);
});

test('returning to library pauses and resumes the same scene without reviving a stopped engine', () => {
    const env = environment();
    const scene = {progress: 42};
    let stops = 0, resumes = 0;
    env.ctx.SceneManager = {_scene: scene, _stopped: false,
        stop() { this._stopped = true; stops++; },
        resume() { this._stopped = false; resumes++; }};
    env.ctx.__emuSetPaused(true);
    env.ctx.__emuSetPaused(true);
    assert.equal(stops, 1);
    env.ctx.__emuSetPaused(false);
    assert.equal(resumes, 1);
    assert.equal(env.ctx.SceneManager._scene, scene);
    env.ctx.SceneManager._stopped = true;
    env.ctx.__emuSetPaused(true);
    env.ctx.__emuSetPaused(false);
    assert.equal(resumes, 1);
});

test('Drill title globals read directory snapshot and persist through MV journal', async () => {
    const env = environment({saves: {'drill_global.rpgsave': '{"TTG":{"global_visibleTank":[false,true]}}'}});
    const sm = mv(env);
    await env.ready;
    sm.drill_COGS_loadFromWebStorage = () => 'shared browser data';
    sm.drill_COGS_saveToWebStorage = () => { throw new Error('must not use shared keys'); };
    env.ctx.__emuInstallRuntime();
    const settings = {url_type: '当前游戏根目录', url_path: 'save/', name: 'drill_global', suffix: 'rpgsave'};
    assert.deepEqual(JSON.parse(sm.drill_COGS_loadFromWebStorage(settings)).TTG.global_visibleTank, [false, true]);
    sm.drill_COGS_saveToWebStorage(settings, '{"TTG":{"global_visibleTank":[true,false]}}');
    await tick();
    assert.equal(env.requests[0].url, '/save/drill_global.rpgsave');
    assert.deepEqual(JSON.parse(sm.drill_COGS_loadFromWebStorage(settings)).TTG.global_visibleTank, [true, false]);
});
test('MV animated tiling bitmap invalidates PIXI canvas pattern and retains original refresh', () => {
    const env = environment();
    env.ctx.TilingSprite = function () { this._canvasPattern = 'frame 1'; };
    env.ctx.TilingSprite.prototype._onBitmapLoad = function () { this.refreshed = true; };
    env.ctx.__emuInstallRuntime();
    const sprite = new env.ctx.TilingSprite();
    sprite._onBitmapLoad();
    assert.equal(sprite._canvasPattern, null);
    assert.equal(sprite.refreshed, true);
});

test('RPG viewport replaces fixed page width and refreshes engine after settled rotation', () => {
    const env = environment();
    const meta = {content: 'width=816'};
    let resized = 0;
    env.ctx.document.head = {};
    env.ctx.document.querySelector = () => meta;
    env.ctx.Utils = {RPGMAKER_NAME: 'MV'};
    env.ctx.innerWidth = 390; env.ctx.innerHeight = 844;
    env.ctx.Graphics = {_canvas: {}, width: 816, height: 624, _onWindowResize() { resized++; }};
    env.ctx.__emuInstallRuntime();
    assert.match(meta.content, /width=device-width/);
    assert.match(meta.content, /initial-scale=1/);
    env.ctx.innerWidth = 844; env.ctx.innerHeight = 390;
    env.ctx.__emuRefreshViewport();
    assert.equal(resized, 1);
    assert.equal(env.ctx.Graphics.width, 816);
    assert.equal(env.ctx.Graphics.height, 624);
    env.ctx.__emuInstallRuntime();
    assert.equal(env.events.get('orientationchange').length, 1);
    env.ctx.innerWidth = 0;
    env.ctx.__emuRefreshViewport();
    assert.equal(resized, 1, 'ignore transient zero bounds');
    env.ctx.__emuSetPaused(true);
    env.ctx.innerWidth = 390; env.ctx.innerHeight = 844;
    env.ctx.__emuRefreshViewport();
    assert.equal(resized, 1, 'do not clear the paused canvas during rotation');
    env.ctx.__emuSetPaused(false);
    env.ctx.__emuRefreshViewport();
    assert.equal(resized, 2, 'apply deferred dimensions after resuming');
    env.ctx.__emuRefreshViewport();
    assert.equal(resized, 2, 'native and browser resize callbacks must not reset the same canvas twice');
});

test('MV boot completing while hidden starts one loop when returning to the game', () => {
    const env = environment();
    let frames = 0;
    env.ctx.requestAnimationFrame = () => ++frames;
    env.ctx.cancelAnimationFrame = () => {};
    env.ctx.__emuSetPaused(true);
    vm.runInContext(`SceneManager = {
        _stopped: false, update() {}, stop() { this._stopped = true; },
        resume() { this._stopped = false; this.requestUpdate(); },
        requestUpdate() { if (!this._stopped) requestAnimationFrame(this.update.bind(this)); }
    };`, env.ctx);
    env.ctx.__emuInstallRuntime();
    env.ctx.SceneManager.requestUpdate();
    assert.equal(frames, 0);
    env.ctx.__emuSetPaused(false);
    assert.equal(env.ctx.SceneManager._stopped, false);
    assert.equal(frames, 1);
    env.ctx.__emuSetPaused(false);
    assert.equal(frames, 1);
});

function keyboardEnvironment() {
    const env = environment();
    const events = [];
    env.ctx.KeyboardEvent = class { constructor(type, values) { this.type = type; Object.assign(this, values); } };
    const input = {keyMapper: {13: 'ok', 37: 'left', 16: 'shift'}, _currentState: {},
        update() { this.sample = {...this._currentState}; }};
    env.ctx.Input = input;
    env.ctx.document.dispatchEvent = event => {
        events.push(event);
        input._currentState[input.keyMapper[event.keyCode]] = event.type === 'keydown';
    };
    env.ctx.__emuInstallRuntime();
    return {env, input, events, send: env.ctx.__emuKeyEvent};
}
test('virtual quick tap survives until engine samples it, then releases exactly once', () => {
    const {env, input, events, send} = keyboardEnvironment();
    send('Enter', 'Enter', true);
    send('Enter', 'Enter', false);
    assert.equal(events.length, 1);
    input.update();
    assert.equal(input.sample.ok, true);
    assert.equal(input._currentState.ok, false);
    assert.deepEqual(events.map(e => e.type), ['keydown', 'keyup']);
    input.update();
    assert.equal(input.sample.ok, false);
    env.ctx.__emuReleaseKeys();
    assert.equal(events.length, 2);
});
test('virtual hold, modifiers, custom quotes and forced cancellation preserve key identity', () => {
    const {env, input, events, send} = keyboardEnvironment();
    send('Shift', 'ShiftLeft', true);
    send('ArrowLeft', 'ArrowLeft', true);
    send('ArrowLeft', 'ArrowLeft', true);
    input.update(); input.update();
    assert.equal(input.sample.left, true);
    assert.equal(events.length, 2);
    assert.equal(events[1].shiftKey, true);
    send("'", 'Quote', true);
    assert.equal(events.at(-1).keyCode, 222);
    assert.equal(events.at(-1).key, "'");
    env.ctx.__emuReleaseKeys();
    assert.equal(input._currentState.left, false);
    assert.equal(input._currentState.shift, false);
    assert.equal(events.filter(e => e.type === 'keyup').length, 3);
});
test('virtual keyboard maps all letter, digit, function and default controller keys', () => {
    const {env, events, send} = keyboardEnvironment();
    const cases = [
        ...Array.from({length: 26}, (_, i) => [String.fromCharCode(97 + i), 'Key' + String.fromCharCode(65 + i), 65 + i]),
        ...Array.from({length: 10}, (_, i) => [String(i), 'Digit' + i, 48 + i]),
        ...Array.from({length: 12}, (_, i) => ['F' + (i + 1), 'F' + (i + 1), 112 + i]),
        ['Enter', 'Enter', 13], ['Escape', 'Escape', 27], [' ', 'Space', 32],
        ['Tab', 'Tab', 9], ['ArrowUp', 'ArrowUp', 38], ['ArrowDown', 'ArrowDown', 40]
    ];
    for (const [key, code, number] of cases) {
        send(key, code, true);
        assert.equal(events.at(-1).keyCode, number, code);
        env.ctx.__emuReleaseKeys();
    }
});

test('MV config/global/file are readable immediately, and cached reads never refetch', async () => {
    const env = environment({saves: {'config.rpgsave': '{"alwaysDash":true}', 'global.rpgsave': '[null,{"title":"test"}]', 'file1.rpgsave': 'zip:{"system":{}}'}});
    const sm = mv(env);
    await env.ready;
    const warmed = env.requests.length;
    assert.equal(warmed, 0, 'startup must not preload saves');
    assert.equal(JSON.parse(sm.load(-1)).alwaysDash, true);
    assert.equal(JSON.parse(sm.load(0))[1].title, 'test');
    assert.equal(sm.exists(1), true);
    assert.equal(sm.load(2), null);
    assert.equal(sm.load(1), '{"system":{}}');
    const readCount = env.requests.length;
    sm.load(-1); sm.load(0); sm.load(1);
    assert.equal(env.requests.length, readCount, 'repeated reads must be served from cache');
});
test('MV writes synchronously journal data, and serializes writes to the same file', async () => {
    const complete = [];
    const env = environment({fetch: () => new Promise(resolve => complete.push(resolve))});
    const sm = mv(env);
    sm.save(1, '{"version":1}');
    sm.save(1, '{"version":2}');
    assert.equal(sm.load(1), '{"version":2}');
    assert.equal(env.journal.size, 1);
    await tick();
    assert.equal(env.requests.length, 1);
    assert.equal(env.requests[0].headers['X-Emu-Session'], 'session-a');
    complete[0]({ok: true});
    await tick();
    assert.equal(env.requests.length, 2);
    assert.equal(env.journal.size, 1, 'older write must not clear newer journal');
    complete[1]({ok: true});
    await tick();
    assert.equal(env.journal.size, 0);
});
test('MV failed writes survive restart and never cross game namespaces', async () => {
    const journal = new Map();
    const env = environment({journal, fetch: async () => ({ok: false, status: 500})});
    mv(env).save(1, '{"newer":true}');
    await tick();
    assert.equal(journal.size, 1);
    assert.match(env.logs.find(item => item.level === 'error').message, /HTTP 500/);
    const other = environment({journal, namespace: 'game-b'});
    assert.equal(mv(other).exists(1), false);
    const reopened = environment({journal, saves: {'file1.rpgsave': '{"old":true}'}});
    assert.equal(mv(reopened).load(1), '{"newer":true}');
    await tick();
    assert.equal(journal.size, 0);
});
test('MV deletion tombstone wins over stale disk snapshot', async () => {
    const journal = new Map();
    const env = environment({journal, saves: {'file1.rpgsave': '{}'}, fetch: async () => ({ok: false, status: 403})});
    const sm = mv(env);
    sm.remove(1);
    assert.equal(sm.exists(1), false);
    await tick();
    const reopened = environment({journal, saves: {'file1.rpgsave': '{}'}});
    assert.equal(mv(reopened).exists(1), false);
    await tick();
});
test('MV quota errors cannot report a successful save or alter the cached file', async () => {
    const env = environment({saves: {'file1.rpgsave': '{"old":true}'}});
    const sm = mv(env);
    await env.ready;
    env.ctx.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    assert.throws(() => sm.save(1, '{"new":true}'), /QuotaExceededError/);
    assert.equal(sm.load(1), '{"old":true}');
});
test('MV oversized save bypasses localStorage quota via synchronous native PUT and purges slot cache on memory pressure', async () => {
    const env = environment({saves: {'config.rpgsave': '{"cfg":1}', 'file1.rpgsave': '{"old":true}'}});
    const putCalls = [];
    const OrigXHR = env.ctx.XMLHttpRequest;
    env.ctx.XMLHttpRequest = class extends OrigXHR {
        open(method, url, async) { this._method = method; this._url = url; super.open(method, url, async); }
        setRequestHeader() {}
        send(body) {
            if (this._method === 'PUT') {
                putCalls.push({url: this._url, body});
                this.status = 200;
                this.responseText = 'OK';
                return;
            }
            return super.send(body);
        }
    };
    const sm = mv(env);
    await env.ready;
    assert.equal(sm.load(-1), '{"cfg":1}');
    env.ctx.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    sm.save(1, '{"oversized":true}');
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].url, '/save/file1.rpgsave');
    assert.equal(sm.load(1), '{"oversized":true}');
    // Memory purge clears non-pending slot cache while keeping config.rpgsave
    env.ctx.__emuPurgeMemory(false);
    const stats = env.ctx.__emuSaveCacheStats();
    assert.equal(stats.files, 1);
});
test('MV backup/restore preserves compressed bytes and removes backup', async () => {
    const env = environment({saves: {'file1.rpgsave': 'zip:{"old":true}'}});
    const sm = mv(env);
    await env.ready;
    sm.backup(1);
    sm.save(1, '{"new":true}');
    assert.equal(sm.backupExists(1), true);
    sm.restoreBackup(1);
    assert.equal(sm.load(1), '{"old":true}');
    assert.equal(sm.backupExists(1), false);
    await tick();
});
test('corrupt MV saves fail with the filename rather than returning compressed garbage', async () => {
    const env = environment({saves: {'config.rpgsave': 'broken', 'file1.rpgsave': '{bad json'}});
    await env.ready;
    const sm = mv(env);
    assert.throws(() => sm.load(-1), /config.rpgsave/);
    assert.throws(() => sm.load(1), /file1.rpgsave/);
});
test('MZ keeps boolean exists, Promise load/save, and original object codecs', async () => {
    const env = environment({saves: {'config.rmmzsave': '{"volume":50}'}});
    const sm = mz(env);
    assert.equal(sm.exists('config'), true);
    assert.equal(sm.exists('missing'), false);
    assert.equal((await sm.loadObject('config')).volume, 50);
    await sm.saveObject('file1', {value: 7});
    assert.equal(sm.exists('file1'), true);
    assert.equal((await sm.loadObject('file1')).value, 7);
    await sm.remove('file1');
    assert.equal(sm.exists('file1'), false);
});
test('MZ disk failure rejects save and leaves previous data intact', async () => {
    const env = environment({saves: {'file1.rmmzsave': '{"old":true}'},
        fetch: async (url, options) => options?.method === 'PUT'
            ? {ok: false, status: 500}
            : {ok: true, status: 200, text: async () => '{"old":true}'}});
    const sm = mz(env);
    await env.ready;
    await assert.rejects(sm.saveZip('file1', 'new'), /HTTP 500/);
    assert.equal(await sm.loadZip('file1'), '{"old":true}');
});
test('MZ keeps existing IndexedDB-only saves readable and deletes both copies', async () => {
    const env = environment();
    const legacy = new Map([['file1', 'old']]);
    const sm = mz(env);
    sm.forageExists = name => legacy.has(name);
    sm.loadFromForage = async name => legacy.get(name);
    sm.removeForage = async name => legacy.delete(name);
    assert.equal(sm.exists('file1'), true);
    assert.equal(await sm.loadZip('file1'), 'old');
    await sm.saveZip('file1', 'new');
    assert.equal(await sm.loadZip('file1'), 'new');
    await sm.remove('file1');
    assert.equal(sm.exists('file1'), false);
});
test('MV migrates only matching legacy saves without replacing disk data or resurrecting deletes', async () => {
    const journal = new Map([
        ['RPG Global', 'zip:[null,{"title":"this game","globalId":"RPGMV"},{"title":"other game","globalId":"RPGMV"}]'],
        ['RPG File1', 'zip:{"legacy":true}'], ['RPG File2', 'zip:{"other":true}']
    ]);
    const env = environment({journal, gameTitle: 'this game'});
    env.ctx.DataManager = {_globalId: 'RPGMV'};
    env.ctx.StorageManager = {load() {}, save() {}, localFilePath() {}, webStorageKey: id => id === 0 ? 'RPG Global' : 'RPG File' + id};
    env.ctx.__emuInstallRuntime();
    await env.ready;
    assert.equal(env.ctx.StorageManager.load(1), '{"legacy":true}');
    assert.equal(env.ctx.StorageManager.exists(2), false);
    await tick();
    env.ctx.StorageManager.remove(1);
    await tick();
    const reopened = environment({journal, gameTitle: 'this game'});
    reopened.ctx.DataManager = {_globalId: 'RPGMV'};
    reopened.ctx.StorageManager = {load() {}, save() {}, localFilePath() {}, webStorageKey: env.ctx.StorageManager.webStorageKey};
    reopened.ctx.__emuInstallRuntime();
    assert.equal(reopened.ctx.StorageManager.exists(1), false);
});
test('MV migration preserves an existing disk file while recovering its missing index', async () => {
    const journal = new Map([
        ['RPG Global', 'zip:[null,{"title":"this game","globalId":"RPGMV"}]'],
        ['RPG File1', 'zip:{"legacy":true}']
    ]);
    const env = environment({journal, gameTitle: 'this game', saves: {'file1.rpgsave': '{"disk":true}'}});
    env.ctx.DataManager = {_globalId: 'RPGMV'};
    env.ctx.StorageManager = {load() {}, save() {}, localFilePath() {}, webStorageKey: id => id === 0 ? 'RPG Global' : 'RPG File' + id};
    env.ctx.__emuInstallRuntime();
    await env.ready;
    assert.equal(env.ctx.StorageManager.load(1), '{"disk":true}');
    assert.equal(JSON.parse(env.ctx.StorageManager.load(0))[1].title, 'this game');
    await tick();
});
test('installation is idempotent and preserves engine/plugin map implementations', () => {
    const env = environment();
    env.ctx.Game_Map = function () {};
    env.ctx.Game_Map.prototype.width = () => 123;
    const width = env.ctx.Game_Map.prototype.width;
    const sm = mv(env), load = sm.load;
    for (let i = 0; i < 5; i++) env.poll();
    assert.equal(sm.load, load);
    assert.equal(env.ctx.Game_Map.prototype.width, width);
    assert.equal(env.ctx.DataManager, undefined);
});
test('late/replaced scene start cannot lose ready signal; boot is not game ready', () => {
    const env = environment();
    env.ctx.SceneManager = {_scene: {constructor: {name: 'Scene_Boot'}}, _sceneStarted: true};
    env.poll();
    assert.equal(env.logs.some(item => item.level === 'ready'), false);
    env.ctx.SceneManager._scene = {constructor: {name: 'CustomTitleScene'}};
    env.poll(); env.poll();
    assert.equal(env.logs.filter(item => item.level === 'ready').length, 1);
});
test('captured engine exceptions retain stack and call the original exception handler', () => {
    const env = environment(); let caught;
    env.ctx.SceneManager = {catchException(error) { caught = error; }};
    env.ctx.__emuInstallRuntime();
    const error = new Error('plugin failed');
    env.ctx.SceneManager.catchException(error);
    assert.equal(caught, error);
    assert.match(env.logs.at(-1).message, /Error: plugin failed/);
    env.events.get('unhandledrejection')[0]({reason: error});
    assert.match(env.logs.at(-1).message, /plugin failed/);
    const safariError = {name: 'TypeError', message: 'undefined is not an object', stack: '@http://localhost/rpg_windows.js:1352:29'};
    env.ctx.SceneManager.catchException(safariError);
    assert.match(env.logs.at(-1).message, /TypeError: undefined is not an object/);
    assert.match(env.logs.at(-1).message, /rpg_windows.js:1352:29/);
});
test('watchdog reports missing database/scene without forcing startup', () => {
    const env = environment();
    env.ctx.DataManager = {_databaseFiles: [{name: '$dataSystem', src: 'System.json'}]};
    env.timeout();
    assert.match(env.logs.at(-1).message, /System.json/);
    assert.equal(env.logs.some(item => item.level === 'ready'), false);
});

const completeMVSave = () => JSON.stringify(Object.fromEntries(
    ['system', 'screen', 'timer', 'switches', 'variables', 'selfSwitches', 'actors', 'party', 'map', 'player']
        .map(key => [key, {'@': 'Game_' + key, marker: 'original progress'}])));

function titleEnvironment(saves) {
    const env = environment({saves});
    env.ctx.$dataSystem = {gameTitle: 'Current title'};
    env.ctx.DataManager = {
        _globalId: 'RPGMV', maxSavefiles: () => 20,
        loadGlobalInfo() { return this._globalInfo ||= JSON.parse(env.ctx.StorageManager.load(0) || '[]'); },
        isThisGameFile(id) {
            const info = this.loadGlobalInfo()[id];
            return !!info && info.globalId === this._globalId && info.title === env.ctx.$dataSystem.gameTitle;
        },
        isAnySavefileExists() { return this.loadGlobalInfo().some((info, id) => id > 0 && this.isThisGameFile(id)); }
    };
    mv(env);
    return env;
}
test('MV missing global index enables Continue only for complete game saves, without disk writes', async () => {
    const save = completeMVSave();
    const env = titleEnvironment({'file1.rpgsave': save, 'file2.rpgsave': '{"system":{}}', 'file3.rpgsave': 'broken'});
    await env.ready;
    const warmed = env.requests.length;
    assert.equal(env.ctx.DataManager.isAnySavefileExists(), true);
    assert.equal(env.ctx.DataManager.isThisGameFile(1), true);
    assert.equal(env.ctx.DataManager.isThisGameFile(2), false);
    assert.equal(env.ctx.DataManager.isThisGameFile(3), false);
    assert.equal(env.ctx.StorageManager.load(1), save);
    assert.equal(env.ctx.StorageManager.load(0), null);
    assert.equal(env.requests.length, 3, 'inspect each orphan only once');
    assert.ok(env.requests.every(request => request.method === 'GET'), 'index inspection never writes');
    assert.equal(env.journal.size, 0);
    assert.match(env.logs.find(log => log.message.includes('file3')).message, /解压失败/);
});
test('MV directory-scoped old title index is repaired as a view and refreshed after deletion', async () => {
    const global = '[null,{"title":"Old title","globalId":"old","playtime":"12:34","custom":42}]';
    const env = titleEnvironment({'file1.rpgsave': completeMVSave(), 'global.rpgsave': global});
    await env.ready;
    assert.equal(env.ctx.DataManager.isAnySavefileExists(), true);
    const info = env.ctx.DataManager.loadGlobalInfo()[1];
    assert.equal(info.playtime, '12:34');
    assert.equal(info.custom, 42);
    assert.equal(env.ctx.DataManager._globalInfo[1].title, 'Old title');
    assert.equal(env.ctx.StorageManager.load(0), global);
    env.ctx.StorageManager.remove(1);
    assert.equal(env.ctx.DataManager.isAnySavefileExists(), false);
});
test('Continue rejection and synchronous/asynchronous load failures produce errors without changing results', async () => {
    const env = titleEnvironment({});
    let buzzed = 0;
    env.ctx.Window_TitleCommand = function () {};
    env.ctx.Window_TitleCommand.prototype = {
        currentSymbol: () => 'continue', isCurrentItemEnabled: () => false,
        processOk() { buzzed++; }
    };
    env.ctx.DataManager.loadGame = () => false;
    env.ctx.__emuInstallRuntime();
    new env.ctx.Window_TitleCommand().processOk();
    assert.equal(buzzed, 1);
    assert.ok(env.logs.some(log => log.level === 'error' && log.message.includes('继续游戏不可用')));
    assert.equal(env.ctx.DataManager.loadGame(1), false);
    assert.ok(env.logs.some(log => log.level === 'error' && log.message.includes('读取存档失败: 1')));
    env.ctx.DataManager.loadGame = async () => { throw new Error('plugin extract failed'); };
    env.ctx.__emuInstallRuntime();
    await assert.rejects(env.ctx.DataManager.loadGame(2), /plugin extract failed/);
});

// Optional integration against an unmodified MV corescript checkout. The small
// contract tests above remain fully offline and run on every build.
test('official MV managers read PC saves/config and preserve save availability',
    {skip: !process.env.EMU_MV_SOURCE_DIR}, async () => {
        const source = process.env.EMU_MV_SOURCE_DIR;
        const env = environment();
        for (const name of ['lz-string', 'StorageManager', 'DataManager', 'ConfigManager']) {
            vm.runInContext(fs.readFileSync(path.join(source, name + '.js'), 'utf8'), env.ctx);
        }
        env.ctx.Utils = {isNwjs: () => false};
        env.ctx.AudioManager = {};
        vm.runInContext('Number.prototype.clamp = function(min, max) { return Math.min(max, Math.max(min, this)); };', env.ctx);
        // Use a fresh document: the native snapshot precedes the runtime/engine.
        const codec = env.ctx.LZString;
        const next = environment({saves: {
            'config.rpgsave': codec.compressToBase64('{"alwaysDash":true}'),
            'global.rpgsave': codec.compressToBase64('[null,{"globalId":"RPGMV","title":"测试游戏"}]'),
            'file1.rpgsave': codec.compressToBase64('{"system":{"name":"存档一"}}')
        }});
        for (const name of ['lz-string', 'StorageManager', 'DataManager', 'ConfigManager']) {
            vm.runInContext(fs.readFileSync(path.join(source, name + '.js'), 'utf8'), next.ctx);
        }
        next.ctx.Utils = {isNwjs: () => false};
        next.ctx.AudioManager = {};
        next.ctx.$dataSystem = {gameTitle: '测试游戏'};
        vm.runInContext('Number.prototype.clamp = function(min, max) { return Math.min(max, Math.max(min, this)); };', next.ctx);
        next.ctx.__emuInstallRuntime();
        await next.ready;
        next.ctx.ConfigManager.load();
        assert.equal(next.ctx.ConfigManager.alwaysDash, true);
        assert.equal(next.ctx.DataManager.isAnySavefileExists(), true);
        assert.equal(next.ctx.DataManager.isThisGameFile(1), true);
        assert.equal(JSON.parse(next.ctx.StorageManager.load(1)).system.name, '存档一');
    });

test('official MV reproduces disabled Continue and loads repaired orphan/renamed-title saves',
    {skip: !process.env.EMU_MV_SOURCE_DIR}, async () => {
        for (const global of [null, '[null,{"title":"Old title","globalId":"RPGMV"}]']) {
            const env = environment({saves: {'file1.rpgsave': completeMVSave(),
                ...(global ? {'global.rpgsave': global} : {})}});
            for (const name of ['lz-string', 'StorageManager', 'DataManager']) {
                vm.runInContext(fs.readFileSync(path.join(process.env.EMU_MV_SOURCE_DIR, name + '.js'), 'utf8'), env.ctx);
            }
            env.ctx.Utils = {isNwjs: () => false};
            env.ctx.$dataSystem = {gameTitle: 'Current title'};
            // Reproduce the existing failure using the untouched MV index logic.
            env.ctx.StorageManager.load = id => id === 0 ? global : completeMVSave();
            env.ctx.StorageManager.exists = id => id === 1;
            assert.equal(env.ctx.DataManager.isAnySavefileExists(), false);
            env.ctx.__emuInstallRuntime();
            await env.ready;
            assert.equal(env.ctx.DataManager.isAnySavefileExists(), true);
            const warmed = env.requests.length;
            // This test exercises MV's real load/extract flow; object construction
            // and JsonEx class revival belong to device/game-specific checks.
            env.ctx.DataManager.createGameObjects = () => {};
            env.ctx.JsonEx = {parse: JSON.parse};
            assert.equal(env.ctx.DataManager.loadGame(1), true);
            assert.equal(env.ctx.$gameSystem.marker, 'original progress');
            assert.equal(env.ctx.$gamePlayer.marker, 'original progress');
            assert.equal(env.ctx.Utils.isNwjs(), false);
            assert.equal(env.requests.length, warmed, 'reads must be served from cache');
        }
    });


test('MV startup plugin can synchronously read an existing save before any fetch settles', () => {
    const env = environment({saves: {'file1.rpgsave': 'zip:{"system":{"ready":true}}'},
        fetch: () => new Promise(() => {})});
    const sm = mv(env);
    assert.equal(env.requests.length, 0);
    assert.equal(sm.exists(1), true);
    assert.equal(JSON.parse(sm.load(1)).system.ready, true);
    assert.equal(env.requests.length, 1);
    assert.equal(env.requests[0].synchronous, true);
});
test('MV cache stays bounded and evicted saves and backups remain readable', () => {
    const payload = JSON.stringify({value: 'x'.repeat(2 * 1024 * 1024)});
    const saves = Object.fromEntries([1, 2, 3, 4].map(id => ['file' + id + '.rpgsave', payload]));
    saves['file4.rpgsave.bak'] = 'zip:{"backup":true}';
    const env = environment({saves});
    const sm = mv(env);
    assert.equal(env.requests.length, 0);
    for (let id = 1; id <= 4; id++) assert.equal(sm.load(id), payload);
    const stats = env.ctx.__emuSaveCacheStats();
    assert.ok(stats.bytes <= stats.limit);
    assert.ok(stats.files < 4);
    const before = env.requests.length;
    assert.equal(sm.load(1), payload);
    assert.equal(env.requests.length, before + 1, 'evicted save is read again');
    assert.equal(sm.backupExists(4), true);
    sm.restoreBackup(4);
    assert.equal(sm.load(4), '{"backup":true}');
});
test('MZ does not preload unrelated saves or hide disk read errors behind IndexedDB', async () => {
    const env = environment({saves: {'file1.rmmzsave': '{}', 'file2.rmmzsave': '{}'},
        fetch: async () => ({ok: false, status: 500})});
    const sm = mz(env);
    sm.loadFromForage = async () => 'stale';
    assert.equal(env.requests.length, 0);
    await assert.rejects(sm.loadZip('file1'), /HTTP 500/);
    assert.equal(env.requests.length, 1);
});
test('MZ in-flight read cannot resurrect a deleted save', async () => {
    let release;
    const env = environment({saves: {'file1.rmmzsave': 'old'}, fetch: (url, options) => {
        if (options?.method === 'DELETE') return Promise.resolve({ok: true});
        return new Promise(resolve => { release = resolve; });
    }});
    const sm = mz(env);
    const reading = sm.loadZip('file1');
    await sm.remove('file1');
    release({ok: true, text: async () => 'old'});
    await assert.rejects(reading, /存档不存在/);
    assert.equal(sm.exists('file1'), false);
});

test('oversized pending MV writes survive eviction pressure and release after disk flush', async () => {
    let release;
    const huge = JSON.stringify({value: 'x'.repeat(5 * 1024 * 1024)});
    const env = environment({saves: {'file2.rpgsave': '{}'},
        fetch: () => new Promise(resolve => { release = resolve; })});
    const sm = mv(env);
    sm.save(1, huge);
    await tick();
    sm.load(2);
    assert.equal(sm.load(1), huge);
    assert.equal(env.journal.size, 1);
    release({ok: true});
    await env.ctx.__emuFlushSaves();
    const stats = env.ctx.__emuSaveCacheStats();
    assert.equal(env.journal.size, 0);
    assert.ok(stats.bytes <= stats.limit);
});
test('MV disk read failure throws instead of returning a nonexistent save', () => {
    const env = environment({saves: {'file1.rpgsave': '{}'}});
    const sm = mv(env);
    env.ctx.XMLHttpRequest.prototype.send = function () { this.status = 500; };
    assert.equal(sm.exists(1), true);
    assert.throws(() => sm.load(1), /HTTP 500.*file1/);
});

test('compatibility monitor slows after readiness, stops while paused/hidden, and reinstalls late plugins', () => {
    const env = environment();
    const bootTimers = () => [...env.timers.values()].filter(timer => timer.delay === 100);
    const readyTimers = () => [...env.timers.values()].filter(timer => timer.delay === 1000);
    env.ctx.SceneManager = {_scene: {constructor: {name: 'Scene_Title'}}, _sceneStarted: true, _stopped: false};
    assert.equal(bootTimers().length, 1);
    env.poll();
    assert.equal(bootTimers().length, 0);
    assert.equal(readyTimers().length, 1);
    env.ctx.__emuSetPaused(true);
    assert.equal(readyTimers().length, 0);
    env.ctx.__emuSetPaused(false);
    assert.equal(readyTimers().length, 1);
    const original = () => 'late plugin';
    env.ctx.DataManager = {loadDatabase: original};
    readyTimers()[0].fn();
    assert.notEqual(env.ctx.DataManager.loadDatabase, original);
    assert.equal(env.ctx.DataManager.loadDatabase(), 'late plugin');
    env.ctx.document.hidden = true;
    env.events.get('visibilitychange').forEach(fn => fn());
    assert.equal(readyTimers().length, 0);
    env.ctx.document.hidden = false;
    env.events.get('visibilitychange').forEach(fn => fn());
    assert.equal(readyTimers().length, 1);
    env.events.get('pagehide').forEach(fn => fn());
    env.events.get('visibilitychange').forEach(fn => fn());
    assert.equal(readyTimers().length, 0);
});

test('native small-save snapshot lets startup plugins read synchronously even when HTTP is unavailable', () => {
    const text = '{"globalSwitches":[true]}';
    const env = environment({saves: {'plugin_globaldata.rpgsave': text}, startupSaves: {'plugin_globaldata.rpgsave': text}});
    env.ctx.XMLHttpRequest = class { open() {} send() { throw new Error('Timed out'); } };
    const sm = mv(env);
    assert.deepEqual(JSON.parse(sm.load('globalData')), {globalSwitches: [true]});
    assert.equal(env.requests.length, 0);
    assert.equal(env.ctx.__emuBootstrap.startupSaves, undefined);
});

test('legacy mixed-case plugin journals remain readable and are cleared only after durable flush', async () => {
    const text = '{"progress":42}';
    const oldKey = 'emu.pending.game-a.plugin_GlobalData.rpgsave';
    const journal = new Map([[oldKey, JSON.stringify(text)]]);
    const env = environment({journal});
    const sm = mv(env);
    assert.equal(sm.load('GlobalData'), text);
    assert.equal(journal.has(oldKey), true);
    await tick();
    assert.equal(journal.size, 0);
    assert.equal(env.requests[0].url, '/save/plugin_globaldata.rpgsave');
});

test('native audio survives YEP_X_CoreUpdatesOpt overrides, proxies OcRam_Audio_EX fadeTo_OC, and fires MV _onLoad', () => {
    const env = environment();
    const audioMsgs = [];
    env.ctx.webkit.messageHandlers.emuAudio = {postMessage(msg) { audioMsgs.push(msg); }};
    function FakeWebAudio(url) { this.initialize(url); }
    FakeWebAudio.setMasterVolume = function (v) { this._masterVolume = v; };
    FakeWebAudio.prototype = {
        initialize(url) { this._url = url; this._origCalled = true; },
        clear() {},
        isReady() { return false; },
        isError() { return false; },
        isPlaying() { return false; },
        play() {},
        stop() {},
        fadeIn() {},
        fadeOut() {},
        seek() { return 0; },
        _onLoad() {
            while (this._loadListeners.length > 0) this._loadListeners.shift()();
        },
        addLoadListener(fn) {
            if (this.isReady()) fn();
            else this._loadListeners.push(fn);
        }
    };
    Object.defineProperty(FakeWebAudio.prototype, 'volume', {
        configurable: true,
        get() { return this._volume; },
        set(v) { this._volume = v; }
    });
    env.ctx.WebAudio = FakeWebAudio;
    env.ctx.SceneManager = {run() {}};
    // 1. Initial install after rpg_managers.js
    env.ctx.__emuInstallRuntime();

    // 2. Simulate YEP_X_CoreUpdatesOpt overwriting initialize/volume/fadeOut
    FakeWebAudio.prototype.initialize = function (url) { this._url = url; this._yepInit = true; };
    Object.defineProperty(FakeWebAudio.prototype, 'volume', {
        configurable: true,
        get() { return this._volume; },
        set(v) { this._volume = v; this._yepVol = true; }
    });
    FakeWebAudio.prototype.fadeOut = function () { this._yepFadeOut = true; };
    // 3. Simulate OcRam_Audio_EX adding fadeTo_OC that assumes _gainNode exists
    FakeWebAudio.prototype.fadeTo_OC = function () { throw new Error('must not touch missing _gainNode'); };

    // 4. SceneManager.run() reinstalls native audio hooks cleanly
    env.ctx.SceneManager.run();

    // 5. Simulate OcRam_Audio_EX.playBgm: volume=0 -> play -> fadeTo_OC(2, 25)
    const bgm = new FakeWebAudio('audio/bgm/Theme6.m4a');
    assert.ok(bgm.__emuAudioId, 'native audio intercepts BGM even after YEP_X_CoreUpdatesOpt overwrite');
    assert.equal(bgm._yepInit, undefined);
    let mvLoadListenerFired = 0;
    bgm.addLoadListener(() => { mvLoadListenerFired++; });
    bgm.volume = 0;
    assert.equal(bgm._yepVol, undefined);
    bgm.play(true, 0);
    bgm.fadeTo_OC(2, 25);

    // 6. Native side emits ready -> play (volume 0) then fadeTo (target 0.25, duration 2), plus MV _onLoad
    env.ctx.__emuNativeAudioEvent(bgm.__emuAudioId, 'ready', {duration: 120, sampleRate: 44100});
    assert.equal(mvLoadListenerFired, 1, 'fires MV WebAudio._onLoad listeners');
    const playMsg = audioMsgs.find(m => m.action === 'play');
    const fadeToMsg = audioMsgs.find(m => m.action === 'fadeTo');
    assert.ok(playMsg);
    assert.equal(playMsg.volume, 0);
    assert.ok(fadeToMsg);
    assert.equal(fadeToMsg.target, 0.25);
    assert.equal(fadeToMsg.duration, 2);
    assert.equal(bgm._volume, 0.25);

    // 7. Master volume forwards to native engine
    FakeWebAudio.setMasterVolume(0.6);
    assert.ok(audioMsgs.some(m => m.action === 'masterVolume' && m.value === 0.6));
});

test('TRP_Particle maxParticles is clamped across saves, ParticleSystem.update(scene), sub-emitters, and emitter cap', () => {
    const env = environment();
    env.ctx.SceneManager = {run() {}};
    env.ctx.DataManager = {extractSaveContents() { env.ctx.$gameScreen = {_particle: {maxParticles: 100000}}; }};
    function Game_Particle() { this.initialize(); }
    Game_Particle.prototype.initialize = function () { this.maxParticles = 100000; };
    Game_Particle.prototype.resetMaxParticles = function () { this.maxParticles = 0; };
    const sharedPreset = Object.freeze({maxParticles: 10000, particlesPerWave: 20});
    function ParticleEmitter() { this._config = sharedPreset; }
    ParticleEmitter.prototype.start = function () { return this._config.maxParticles; };
    function TRP_EmitterEx() { this._subEmitters = []; }
    TRP_EmitterEx.prototype.setSubEmitter = function (container, textures, config) {
        this._subEmitters.push({maxParticles: config.maxParticles, _originalMaxParticles: config.maxParticles});
    };
    ParticleEmitter.TRP_EmitterEx = TRP_EmitterEx;
    function ParticleSystem() { this._keys = []; this._emitters = {}; }
    ParticleSystem.prototype.update = function () { return env.ctx.$gameScreen._particle.maxParticles; };
    ParticleSystem.prototype.createParticleEmitter = function (key) {
        this._keys.push(key);
        this._emitters[key] = {destroyed: false, destroy() { this.destroyed = true; }};
    };
    env.ctx.Game_Particle = Game_Particle;
    env.ctx.ParticleEmitter = ParticleEmitter;
    env.ctx.ParticleSystem = ParticleSystem;
    env.ctx.$gameScreen = {_particle: {maxParticles: 100000}};

    env.ctx.__emuInstallRuntime();
    assert.equal(env.ctx.$gameScreen._particle.maxParticles, 240);
    // Simulate loading a save file with saved maxParticles=100000
    env.ctx.DataManager.extractSaveContents();
    assert.equal(env.ctx.$gameScreen._particle.maxParticles, 240);
    // ParticleSystem.update receives scene (not particle), and must still clamp $gameScreen._particle
    env.ctx.$gameScreen._particle.maxParticles = 100000;
    const ps = new env.ctx.ParticleSystem();
    assert.equal(ps.update({name: 'Scene_Map'}), 240);
    for (let i = 0; i < 20; i++) ps.createParticleEmitter('fw_' + i);
    assert.equal(ps._keys.length, 12, 'caps concurrent particle emitters to 12');
    const em = new env.ctx.ParticleEmitter();
    assert.equal(em.start(), 60);
    assert.equal(em._config.particlesPerWave, 6);
    assert.equal(new env.ctx.ParticleEmitter()._config, sharedPreset);
    const smallPreset = Object.freeze({maxParticles: 8, particlesPerWave: 2});
    em._config = smallPreset;
    assert.equal(em.start(), 8);
    assert.equal(em._config, smallPreset);
    // Sub-emitters (fw_kikus / fw_kiku flame1g + particle8 trails) are clamped to 80
    const ex = new TRP_EmitterEx();
    ex.setSubEmitter({}, [], {maxParticles: 10000});
    assert.equal(ex._subEmitters[0].maxParticles, 80);
    assert.equal(ex._subEmitters[0]._originalMaxParticles, 80);
});

test('TRP extended emitters enforce their budget across capacity changes and expired effects', () => {
    const {ctx} = environment();
    ctx.SceneManager = {};
    class BaseEmitter {}
    class ExtendedEmitter extends BaseEmitter {
        naturalCapacity() { return this.capacity; }
        applyCapacityLimit() {
            this.calls++;
            this.maxParticles = this.capacity * this.rate;
            this.frequency = this._originalFrequency / (this.maxParticles / this.capacity);
            return 'applied';
        }
        set frequency(value) { this._frequency = value; }
    }
    ctx.ParticleEmitter = {TRP_Emitter: BaseEmitter, TRP_EmitterEx: ExtendedEmitter};
    ctx.__emuInstallRuntime();
    const em = new ExtendedEmitter();
    Object.assign(em, {calls: 0, capacity: 1000, rate: 0.5, _originalFrequency: 0.1});
    assert.equal(em.applyCapacityLimit(), 'applied');
    assert.equal(em.maxParticles, 60);
    assert.equal(em._frequency, 0.2);
    em._capacityTarget = em.capacity = 0;
    em.applyCapacityLimit();
    assert.equal(em.calls, 1, 'skip the plugin division by zero');
    assert.equal(em.maxParticles, 0);
    assert.ok(Number.isFinite(em._frequency));
});

test('YEP mobile heuristic permits automatic rendering while custom canvas policies retain their receiver', () => {
    const {ctx} = environment();
    ctx.Utils = {isMobileDevice: () => true};
    const stock = vm.runInContext('(function() { return Utils.isMobileDevice(); })', ctx);
    assert.equal(ctx.__emuPreferMVCanvas({shouldUseCanvasRenderer: stock}), false);
    const manager = {forceCanvas: true, shouldUseCanvasRenderer() { return this.forceCanvas; }};
    assert.equal(ctx.__emuPreferMVCanvas(manager), true);
    manager.forceCanvas = false;
    assert.equal(ctx.__emuPreferMVCanvas(manager), false);
});

test('snapshot copies full-sized pixels before releasing the stock extraction surface and preserves custom surfaces', () => {
    const {ctx} = environment();
    const width = 800, height = 600;
    const core = {CanvasRenderTarget: class {
        constructor(width, height) { this.canvas = {width, height}; }
    }};
    const extract = {canvas() {
        var canvasBuffer = new core.CanvasRenderTarget(width, height);
        return canvasBuffer.canvas;
    }};
    let copied;
    const destination = {drawImage(source, x, y) {
        assert.deepEqual([source.width, source.height, x, y], [800, 600, 0, 0]);
        copied = source;
    }};
    ctx.__emuDrawWebGLSnapshot(destination, extract, {});
    assert.deepEqual(copied, {width: 1, height: 1});
    const shared = {width, height};
    ctx.__emuDrawWebGLSnapshot(destination, {canvas: () => shared}, {});
    assert.equal(copied, shared);
    assert.deepEqual(shared, {width, height});
});

test('canvas breakdown ranks aggregate bytes including repeated surfaces', () => {
    const {ctx} = environment();
    ctx.SceneManager = {};
    ctx.document.createElement = () => ({width: 128, height: 64});
    ctx.__emuInstallRuntime();
    const canvases = Array.from({length: 12}, () => ctx.document.createElement('canvas'));
    Object.assign(canvases[0], {width: 1024, height: 1024});
    Object.assign(canvases[1], {width: 768, height: 1024});
    Object.assign(canvases[2], {width: 768, height: 1024});
    assert.equal(ctx.__emuMemoryDiag().commonCanvasSizes, '768×1024 2张/6.0MiB、1024×1024 1张/4.0MiB、128×64 9张/0.3MiB');
});

test('Canvas particle gradients have bounded tint variants and the ledger counts shared surfaces once', () => {
    const {ctx} = environment();
    class Particle {}
    const tinter = {getTintedTexture(sprite, color) {
        const cache = sprite._texture.tintCache;
        if (!cache.has(color)) cache.set(color, ctx.document.createElement('canvas'));
        return cache.get(color);
    }};
    ctx.PIXI = {CanvasTinter: tinter, particles: {Particle}};
    ctx.SceneManager = {};
    ctx.document.createElement = () => ({width: 512, height: 512, getContext() {}});
    ctx.__emuInstallRuntime();
    const p = new Particle();
    p._texture = {_frame: {width: 512, height: 512}, tintCache: new Map()};
    for (let green = 0; green < 256; green++) tinter.getTintedTexture(p, green << 8);
    const n = p._texture.tintCache.size;
    assert.ok(n > 1 && n <= 8);
    const d = ctx.__emuMemoryDiag();
    assert.equal(d.canvasCount, n);
    assert.equal(d.tintCanvasCount, n);
    assert.equal(d.tintCanvasMiB, n);
    assert.match(d.commonCanvasSizes, /512×512/);
    const normal = {_texture: {_frame: p._texture._frame, tintCache: new Map()}};
    for (let green = 0; green < 256; green++) tinter.getTintedTexture(normal, green << 8);
    assert.equal(normal._texture.tintCache.size, 256);
});

test('WebKit ledger counts GPU textures, filter FBOs and offscreen canvases, and streams telemetry breadcrumbs', () => {
    const env = environment();
    const telemetry = [];
    env.ctx.webkit.messageHandlers.emuTelemetry = {postMessage: msg => telemetry.push(msg)};
    env.ctx.SceneManager = {_scene: {constructor: {name: 'Scene_Map'}, _particleSystem: {
        _keys: ['a'], _emitters: {a: {particleCount: () => 42}}}}};
    env.ctx.__now = 10000;
    vm.runInContext('Date.now = () => __now;', env.ctx);
    env.ctx.document.createElement = () => ({width: 2048, height: 2048});
    env.ctx.__emuInstallRuntime();
    const offscreen = env.ctx.document.createElement('canvas');
    const fbo = {size: {width: 1024, height: 1024}, resolution: 1};
    env.ctx.Graphics = {_renderer: {
        textureManager: {_managedTextures: [{realWidth: 512, realHeight: 512}, {realWidth: 2048, realHeight: 1024}]},
        filterManager: {pool: {k: [fbo]}, filterData: null, emptyPool() { this.pool = {}; }}
    }};
    env.ctx.$gameMap = {_mapId: 433};
    const d = env.ctx.__emuMemoryDiag();
    assert.equal(d.gpuTextureCount, 2);
    assert.equal(d.gpuTextureMiB, 9);
    assert.equal(d.filterFboCount, 1);
    assert.equal(d.filterFboMiB, 4);
    assert.equal(d.canvasCount, 1);
    assert.equal(d.canvasPixelMiB, 16);
    assert.equal(d.particleCount, 42);
    assert.ok(d.webkitEstMiB >= 13);
    // Interpreter breadcrumbs reach native before a possible WebContent termination.
    env.ctx.Game_Interpreter = function () {};
    env.ctx.Game_Interpreter.prototype = {command356() { return true; }, command231() { return true; }, command117() { return true; }};
    env.ctx.__emuInstallRuntime();
    const interp = new env.ctx.Game_Interpreter();
    interp._params = ['花火 start opening1'];
    interp.command356();
    assert.ok(telemetry.some(m => m.summary && /GPU纹理 2张/.test(m.summary) && /Map:433/.test(m.summary)));
    assert.ok(telemetry.some(m => m.phase === '插件指令: 花火 start opening1'));
    for (let i = 0; i < 60; i++) {
        interp._params = ['next ' + i];
        interp.command356();
    }
    assert.equal(telemetry.length, 1, 'a burst cannot flood the native bridge or resample memory');
    env.ctx.__now += 100;
    interp.command356();
    assert.equal(telemetry.at(-1).phase, '插件指令: next 59');
    // Idle filter FBO pools are emptied on purge.
    env.ctx.__emuPurgeMemory(true);
    assert.deepEqual(Object.keys(env.ctx.Graphics._renderer.filterManager.pool), []);
    offscreen.width = 4096;
    offscreen.height = 6144;
    assert.equal(env.ctx.__emuMemoryGovernor(true).tier, 'yellow', 'offscreen backing stores contribute to the governor');
});

test('map effects defer the unused Drill renderer, restore render state, and bound blur and fireworks', () => {
    const env = environment();
    env.ctx.SceneManager = {run() {}};
    let initialized = 0;
    env.ctx.Drill_CODM_Renderer = {
        initialize() { initialized++; this._drill_renderer = {render: () => 'private'}; },
        update() {},
        drill_CODM_doRender(sprite, texture) { return this._drill_renderer.render(sprite, texture); }
    };
    const previousTarget = {};
    const previousFilters = {};
    const renderer = {
        _lastObjectRendered: 'stage', _activeRenderTarget: previousTarget, rootRenderTarget: {},
        renderingToScreen: true, filterManager: {filterData: previousFilters},
        bindRenderTarget(target) { this._activeRenderTarget = target; },
        render() {
            this._lastObjectRendered = 'maskLayer';
            this._activeRenderTarget = {};
            this.renderingToScreen = false;
            this.filterManager.filterData = {};
        }
    };
    env.ctx.Graphics = {_renderer: renderer};
    function Drill_CODM_MaskStage() {}
    Drill_CODM_MaskStage.prototype.drill_stage_updateRenderTexture = function () {
        env.ctx.Graphics._renderer.render(this._drill_CODM_layer, this._drill_CODM_texture);
    };
    env.ctx.Drill_CODM_MaskStage = Drill_CODM_MaskStage;
    function BlurFilter() { this._b = 0; this._q = 4; this.padding = 0; }
    Object.defineProperty(BlurFilter.prototype, 'blur', {configurable: true,
        get() { return this._b; }, set(v) { this._b = v; this.padding = v * 2; }});
    Object.defineProperty(BlurFilter.prototype, 'quality', {configurable: true,
        get() { return this._q; }, set(v) { this._q = v; }});
    env.ctx.PIXI = {filters: {BlurFilter}, settings: {}};
    function Game_Fireworks() { this._mode = 'opening1'; }
    const mode = {launchAtSame: true, positions: ['1', '2', '3', '4', '5', '6', '7', '8', '9']};
    Game_Fireworks.prototype.modeData = () => mode;
    Game_Fireworks.prototype.launch = function () { return this.modeData().positions.length; };
    Game_Fireworks.prototype.burst = function () {};
    env.ctx.Game_Fireworks = Game_Fireworks;
    function TRP_Emitter() {}
    TRP_Emitter.prototype.naturalCapacity = () => 0;
    TRP_Emitter.prototype.applyCapacityLimit = function () { this.maxParticles = NaN; };
    Object.defineProperty(TRP_Emitter.prototype, 'frequency', {configurable: true,
        get() { return this._frequency; }, set(v) { this._frequency = v; }});
    env.ctx.ParticleEmitter = function () {};
    env.ctx.ParticleEmitter.TRP_Emitter = TRP_Emitter;
    env.ctx.__emuInstallRuntime();
    env.ctx.Drill_CODM_Renderer.initialize();
    assert.equal(initialized, 0);
    new Drill_CODM_MaskStage().drill_stage_updateRenderTexture();
    assert.equal(renderer._lastObjectRendered, 'stage');
    assert.equal(renderer._activeRenderTarget, previousTarget);
    assert.equal(renderer.renderingToScreen, true);
    assert.equal(renderer.filterManager.filterData, previousFilters);
    assert.equal(env.ctx.Drill_CODM_Renderer.drill_CODM_doRender({}), 'private');
    assert.equal(initialized, 1, 'explicit private rendering still initializes its context');
    const legacy = environment();
    legacy.ctx.SceneManager = {};
    legacy.ctx.Drill_CODM_MaskStage = function () {};
    legacy.ctx.Drill_CODM_MaskStage.prototype.drill_stage_updateRenderTexture = function () {
        /* Graphics._renderer.render(this._drill_CODM_layer, this._drill_CODM_texture); */
        return 'legacy';
    };
    legacy.ctx.Drill_CODM_Renderer = {initialize: () => 'legacy init', drill_CODM_doRender() {}};
    legacy.ctx.__emuInstallRuntime();
    assert.equal(legacy.ctx.Drill_CODM_Renderer.initialize(), 'legacy init');
    const blur = new BlurFilter();
    blur.blur = 65;
    blur.quality = 1.25;
    assert.equal(blur.blur, 16);
    assert.ok(blur.padding <= 16);
    assert.equal(blur.quality, 1);
    assert.equal(new Game_Fireworks().launch(), 5, 'opening1 9-shot salvo is thinned to 5');
    assert.equal(mode.positions.length, 9, 'do not modify shared fireworks configuration');
    const em = new TRP_Emitter();
    em._capacityTarget = 10; em._originalFrequency = 0.05;
    em.applyCapacityLimit();
    assert.ok(Number.isFinite(em.maxParticles) && em.maxParticles >= 1);
    assert.ok(em._frequency > 0);
});

test('missing media resources are skipped with warning logs without interrupting the game', () => {
    const env = environment();
    const revoked = [];
    let loadErrorPassed = null;
    let videoVisible = true;
    env.ctx.URL = {revokeObjectURL: url => revoked.push(url)};
    env.ctx.Bitmap = function () {};
    env.ctx.Bitmap.prototype = {
        _createCanvas(w, h) { this.__canvas = {width: w, height: h}; },
        _onLoad() {},
        _onError() { this._loadingState = 'error'; this._hasError = true; },
        isError() { return this._loadingState === 'error' || !!this._hasError; },
        isReady() { return this._loadingState === 'loaded'; },
        _callLoadListeners() {
            while (this._loadListeners.length > 0) this._loadListeners.shift()(this);
        }
    };
    env.ctx.WebAudio = function () {};
    env.ctx.WebAudio.prototype = {
        _onError() { this._hasError = true; this._state = 'error'; },
        isError() { return !!this._hasError || this._state === 'error'; }
    };
    env.ctx.AudioManager = {
        checkWebAudioError(wa) {
            if (wa && wa.isError()) throw new Error('Failed to load: ' + wa._url);
        },
        checkErrors() {
            throw new Error('Failed to load: audio/se/Missing.ogg');
        }
    };
    env.ctx.Graphics = {
        _video: {currentSrc: 'http://127.0.0.1:8080/movies/intro.mp4'},
        _videoLoading: true,
        _onVideoError() {},
        _updateVisibility(v) { videoVisible = v; }
    };
    env.ctx.SceneManager = {
        catchLoadError(e) { loadErrorPassed = e; }
    };
    env.ctx.__emuInstallRuntime();

    // 1. Missing image recovers as 1x1 ready bitmap, fires listeners, revokes blob, and deduplicates log.
    const bm = Object.create(env.ctx.Bitmap.prototype);
    bm._url = 'img/pictures/%E7%BC%BA%E5%A4%B1.png';
    bm._image = {src: 'blob:http://127.0.0.1/missing-1'};
    let listenerCalled = 0;
    bm._loadListeners = [() => listenerCalled++];
    bm._onError();
    assert.equal(bm.isError(), false);
    assert.equal(bm.isReady(), true);
    assert.equal(bm.__canvas.width, 1);
    assert.equal(bm.__canvas.height, 1);
    assert.equal(listenerCalled, 1);
    assert.deepEqual(revoked, ['blob:http://127.0.0.1/missing-1']);
    // Repeat error for same URL should not duplicate log.
    bm._onError();
    const imgLogs = env.logs.filter(l => l.level === 'warning' && l.message.includes('跳过丢失的图片资源: img/pictures/缺失.png'));
    assert.equal(imgLogs.length, 1);

    // 2. Missing audio clears error and does not throw in AudioManager.
    const wa = Object.create(env.ctx.WebAudio.prototype);
    wa._url = 'audio/bgm/MissingBgm.ogg';
    wa._loadListeners = [() => {}];
    wa._onError();
    assert.equal(wa.isError(), false);
    assert.equal(wa._loadListeners.length, 0);
    wa._hasError = true;
    assert.doesNotThrow(() => env.ctx.AudioManager.checkWebAudioError(wa));
    assert.equal(wa._hasError, false);
    assert.doesNotThrow(() => env.ctx.AudioManager.checkErrors());
    assert.ok(env.logs.some(l => l.level === 'warning' && l.message.includes('跳过丢失的音频资源: audio/bgm/MissingBgm.ogg')));

    // 3. Missing video clears loading state and hides video overlay.
    env.ctx.Graphics._onVideoError();
    assert.equal(env.ctx.Graphics._videoLoading, false);
    assert.equal(videoVisible, false);
    assert.ok(env.logs.some(l => l.level === 'warning' && l.message.includes('跳过丢失的视频资源: movies/intro.mp4')));

    // 4. SceneManager.catchLoadError skips media URLs but preserves core database errors.
    env.ctx.SceneManager.catchLoadError(['LoadError', 'img/faces/Actor1.png', () => {}]);
    assert.equal(loadErrorPassed, null);
    const dbErr = ['LoadError', 'data/System.json', () => {}];
    env.ctx.SceneManager.catchLoadError(dbErr);
    assert.equal(loadErrorPassed, dbErr);
});
