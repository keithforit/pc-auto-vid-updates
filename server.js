const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { spawn, execSync, exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const mp3Duration = require('mp3-duration');
const { refreshCaptionCues } = require('./caption-cues');
const { refreshVoiceLevels } = require('./voice-levels');
const whisperLocal = require('./whisper-local');

// ── Single-instance guard ─────────────────────────────────────────────────────
// Kill ALL stale server instances so re-running the script always binds to 3000
// and never opens extra browser tabs.
const PID_FILE = path.join(__dirname, '.server.pid');

// Find PIDs listening on the given TCP ports, cross-platform (excluding our own process).
// macOS/Linux use lsof; Windows uses netstat — lsof is absent on Windows, where this step
// previously threw and silently did nothing, letting a stale old server keep port 3000 while
// the freshly-started one quietly moved to 3001 (so the browser at :3000 talked to old code).
function listenerPidsOnPorts(ports) {
    const pids = new Set();
    try {
        if (process.platform === 'win32') {
            const out = execSync('netstat -ano -p tcp', { encoding: 'utf8', windowsHide: true });
            for (const line of out.split('\n')) {
                const parts = line.trim().split(/\s+/);
                // Columns: Proto  Local-Address  Foreign-Address  State  PID
                if (parts.length >= 5 && parts[3] === 'LISTENING' && ports.some(p => parts[1].endsWith(':' + p))) {
                    const pid = parseInt(parts[4], 10);
                    if (pid) pids.add(pid);
                }
            }
        } else {
            for (const p of ports) {
                const out = execSync(`lsof -ti tcp:${p} 2>/dev/null || true`, { encoding: 'utf8' }).trim();
                for (const s of out.split('\n')) { const pid = parseInt(s, 10); if (pid) pids.add(pid); }
            }
        }
    } catch (_) {}
    pids.delete(process.pid);
    return pids;
}
(function singleInstance() {
    // 1. Kill the known previous instance via PID file
    if (fs.existsSync(PID_FILE)) {
        const prev = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
        if (prev && !isNaN(prev) && prev !== process.pid) {
            try { process.kill(prev, 'SIGTERM'); console.log(`🛑 Stopped previous instance (PID ${prev})`); }
            catch (_) {}
        }
        try { fs.unlinkSync(PID_FILE); } catch (_) {}
    }
    // 2. Also clear any stale processes on ports 3000-3004 (covers instances that predate the PID
    //    file) plus our target PORT if set elsewhere — so an in-app re-launch reclaims the SAME port
    //    the browser is polling, not the next free one.
    const portsToClear = [3000, 3001, 3002, 3003, 3004];
    const envPort = parseInt(process.env.PORT, 10);
    if (envPort && !portsToClear.includes(envPort)) portsToClear.push(envPort);
    let killed = false;
    for (const pid of listenerPidsOnPorts(portsToClear)) {
        try { process.kill(pid, 'SIGTERM'); console.log(`🛑 Cleared stale process (PID ${pid})`); killed = true; }
        catch (_) {}
    }
    // 3. Brief pause so the OS can release the ports before we try to bind. Synchronous and
    //    shell-free (Atomics.wait) — the old `sleep 0.4` was a shell command with no Windows equivalent.
    if (killed) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); } catch (_) {} }
    // 4. Write our own PID
    fs.writeFileSync(PID_FILE, String(process.pid));
    // Only remove the PID file if it's still ours — a successor instance (e.g. after an in-app
    // re-launch) may have already claimed it, and we mustn't delete its entry on the way out.
    const cleanup = () => { try { if (parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10) === process.pid) fs.unlinkSync(PID_FILE); } catch (_) {} };
    process.on('exit', cleanup);
    process.on('SIGINT',  () => { cleanup(); process.exit(0); });
    process.on('SIGTERM', () => { cleanup(); process.exit(0); });
})();
// ─────────────────────────────────────────────────────────────────────────────

// Load .env file if present
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const match = line.match(/^([^#=]+)=(.*)$/);
        if (match) process.env[match[1].trim()] = match[2].trim().replace(/^["']|["']$/g, '');
    });
}

// Uploaded files land in public/backgrounds/, public/overlays/, public/voiceovers/, public/sfx/, or public/brand/ depending on route
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dest = req.path === '/upload-overlay'
            ? './public/overlays/'
            : req.path === '/upload-scene-audio'
                ? './public/voiceovers/'
                : req.path === '/upload-scene-sfx'
                    ? './public/sfx/'
                    : req.path === '/upload-custom-music'
                        ? './public/music/'
                        : req.path === '/upload-brand-image'
                            ? './public/brand/'
                            : req.path === '/upload-overlay-video'
                                ? './public/overlay-videos/'
                                : './public/backgrounds/';
        if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
        cb(null, dest);
    },
    filename: (req, file, cb) => {
        const fallbackExt = (req.path === '/upload-scene-audio' || req.path === '/upload-scene-sfx' || req.path === '/upload-custom-music') ? '.mp3' : '.mp4';
        const ext = path.extname(file.originalname) || fallbackExt;
        cb(null, `upload-${Date.now()}${ext}`);
    }
});
const upload = multer({ storage });
const CONTENT_PATH = './src/Content.json';
const SETTINGS_PATH = './src/VideoSettings.json';
const PROJECT_DRAFT_PATH = './src/ProjectDraft.json';
const SCENE_DRAFTS_PATH = './src/SceneDrafts.json';
const SCENE_DRAFT_LIBRARY_PATH = './src/SceneDraftLibrary.json';
const MEDIA_LIBRARY_PATH = './src/MediaLibrary.json';

function readJsonFile(filePath, fallback) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJsonFile(filePath, value) {
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

// ── First-run user config (name + API keys, written by the setup wizard) ──
const USER_CONFIG_PATH = './UserConfig.json';
function readUserConfig() {
    return readJsonFile(USER_CONFIG_PATH, {});
}
// Wizard-entered keys win; environment variables remain as a fallback for dev setups
function getUserApiKey(field, envName) {
    const cfg = readUserConfig();
    return String(cfg[field] || '').trim() || process.env[envName] || '';
}

function mapSceneDraftIndices(mapper) {
    const current = readJsonFile(SCENE_DRAFTS_PATH, {});
    const next = {};
    Object.entries(current || {}).forEach(([key, value]) => {
        const mapped = mapper(Number(key), value);
        if (Number.isInteger(mapped) && mapped >= 0) {
            next[String(mapped)] = value;
        }
    });
    writeJsonFile(SCENE_DRAFTS_PATH, next);
}

function reorderSceneDraftIndices(fromIndex, toIndex) {
    const current = readJsonFile(SCENE_DRAFTS_PATH, {});
    const ordered = Object.keys(current)
        .map((key) => ({ index: Number(key), value: current[key] }))
        .filter((entry) => Number.isInteger(entry.index))
        .sort((a, b) => a.index - b.index);
    const fromPos = ordered.findIndex((entry) => entry.index === fromIndex);
    const toPos = ordered.findIndex((entry) => entry.index === toIndex);
    if (fromPos === -1 && toPos === -1) return;
    if (fromPos === -1 || toPos === -1) {
        mapSceneDraftIndices((index) => {
            if (fromIndex < toIndex) {
                if (index === fromIndex) return toIndex;
                if (index > fromIndex && index <= toIndex) return index - 1;
            } else if (fromIndex > toIndex) {
                if (index === fromIndex) return toIndex;
                if (index >= toIndex && index < fromIndex) return index + 1;
            }
            return index;
        });
        return;
    }
    const [moved] = ordered.splice(fromPos, 1);
    ordered.splice(toPos, 0, moved);
    const next = {};
    ordered.forEach((entry, idx) => {
        next[String(idx)] = entry.value;
    });
    writeJsonFile(SCENE_DRAFTS_PATH, next);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Disable timeouts for large file uploads (videos can be several GB)
server.headersTimeout = 0;
server.requestTimeout = 0;
server.timeout = 0;

app.use(express.json());
app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

function normalizeSceneMedia(scene = {}) {
    if (!scene || typeof scene !== 'object') return scene;
    const nextScene = { ...scene };
    const sfxFile = nextScene.soundEffect?.file;
    if (sfxFile) {
        const sfxPath = path.join(__dirname, 'public', 'sfx', sfxFile);
        if (!fs.existsSync(sfxPath)) delete nextScene.soundEffect;
    }
    nextScene.backgroundMusicEnabled = nextScene.backgroundMusicEnabled !== false;
    if ('backgroundMusicVolume' in nextScene) {
        const bgmVolume = Number(nextScene.backgroundMusicVolume);
        nextScene.backgroundMusicVolume = Number.isFinite(bgmVolume)
            ? Math.max(0, Math.min(100, bgmVolume))
            : 100;
    } else {
        nextScene.backgroundMusicVolume = 100;
    }
    return nextScene;
}

// Log message translations used throughout the production pipeline.
const LOG = {
    en: {
        cancelled:        '⏹ Production cancelled.',
        script_info:      (n, jp, ct) => `📋 Script ${n}: ${jp ? '🇯🇵 Japanese mode' : '🇺🇸 English mode'} • Mode: ${ct === 'captions' ? '🎨 Captions Only' : '🎬 Stock Backgrounds'}`,
        parsing:          (captions) => `🔍 Parsing script${captions ? ' (captions only — skipping stock video fetch)' : ''}...`,
        parsed:           '✅ Script parsed into segments',
        applying_colors:  '🎨 Applying background colours...',
        assigned_colors:  (brand, n) => `✅ Assigned ${brand ? 'brand' : 'random'} colours to ${n} scene(s)`,
        gen_voice:        '🎙️ Generating voiceovers...',
        voice_ready:      '✅ Voiceovers ready',
        rendering:        '🎬 Rendering video (this takes a few minutes)...',
        done_status:      (f) => `✅ Done: renders/${f}`,
        saved:            (f) => `✅ Saved to renders/${f}`,
        error:            (msg) => `❌ Error: ${msg}`,
        batch_complete:   '🏁 Batch complete!',
        regen_voice:      '🎙️ Re-generating voiceovers...',
        rendering_only:   '🎬 Rendering...',
        saved_only:       (f) => `✅ Saved: renders/${f}`,
        warn_sfx:         (n, f) => `Scene ${n}: SFX file "${f}" not found — removed from render`,
        warn_voice:       (n, f) => `Scene ${n}: Voiceover file "${f}" not found — removed from render`,
        warn_bg:          (n, f) => `Scene ${n}: Background video "${f}" not found — scene will render on a black background`,
        cleanup_bg:       (n) => `🧹 Cleaned up ${n} unused background video${n === 1 ? '' : 's'}`,
        cleanup_kept:     (n) => `📌 Kept ${n} recently downloaded background video${n === 1 ? '' : 's'} not used by any scene yet`,
        captions_timed:   (n, count, exact) => `💬 Scene ${n}: ${count} caption${count === 1 ? '' : 's'} timed to the voice${exact ? ' (VOICEVOX)' : ''}`,
        captions_failed:  (n, msg) => `Scene ${n}: couldn't time captions (${msg}) — the scene renders without them`,
        levels_failed:    (n, msg) => `Scene ${n}: couldn't measure the voice level (${msg}) — its volume is left as recorded`,
    },
    ja: {
        cancelled:        '⏹ 制作がキャンセルされました。',
        script_info:      (n, jp, ct) => `📋 スクリプト ${n}: ${jp ? '🇯🇵 日本語モード' : '🇺🇸 英語モード'} • モード: ${ct === 'captions' ? '🎨 キャプションのみ' : '🎬 ストック背景'}`,
        parsing:          (captions) => `🔍 スクリプトを解析中${captions ? '（キャプションのみ — ストック動画取得をスキップ）' : ''}...`,
        parsed:           '✅ スクリプトをセグメントに分割しました',
        applying_colors:  '🎨 背景色を適用中...',
        assigned_colors:  (brand, n) => `✅ ${brand ? 'ブランドカラー' : 'ランダムカラー'}を${n}シーンに割り当てました`,
        gen_voice:        '🎙️ 音声を生成中...',
        voice_ready:      '✅ 音声の準備が完了しました',
        rendering:        '🎬 動画をレンダリング中（数分かかります）...',
        done_status:      (f) => `✅ 完了: renders/${f}`,
        saved:            (f) => `✅ renders/${f} に保存しました`,
        error:            (msg) => `❌ エラー: ${msg}`,
        batch_complete:   '🏁 バッチ処理が完了しました！',
        regen_voice:      '🎙️ 音声を再生成中...',
        rendering_only:   '🎬 レンダリング中...',
        saved_only:       (f) => `✅ 保存しました: renders/${f}`,
        warn_sfx:         (n, f) => `シーン${n}: 効果音ファイル「${f}」が見つかりません — レンダリングから除外します`,
        warn_voice:       (n, f) => `シーン${n}: 音声ファイル「${f}」が見つかりません — レンダリングから除外します`,
        warn_bg:          (n, f) => `シーン${n}: 背景動画「${f}」が見つかりません — 黒背景でレンダリングします`,
        cleanup_bg:       (n) => `🧹 使用していない背景動画を${n}件削除しました`,
        cleanup_kept:     (n) => `📌 まだどのシーンでも使用していない最近ダウンロードした背景動画${n}件を保持しました`,
        captions_timed:   (n, count, exact) => `💬 シーン${n}: 字幕${count}件を音声に合わせました${exact ? '（VOICEVOX）' : ''}`,
        captions_failed:  (n, msg) => `シーン${n}: 字幕のタイミングを取得できませんでした（${msg}）— 字幕なしでレンダリングします`,
        levels_failed:    (n, msg) => `シーン${n}: 音声の音量を測定できませんでした（${msg}）— 録音時の音量のままにします`,
    },
};

// A freshly downloaded background often sits unassigned while the user picks which scene to
// put it on, which made it indistinguishable from an abandoned file to the sweep below — and
// deletion here has no undo. Anything downloaded inside this window is kept regardless.
const BACKGROUND_GRACE_MS = 24 * 60 * 60 * 1000;   // 24 hours

// Delete background videos no longer referenced in any draft or content file,
// except recent downloads still inside BACKGROUND_GRACE_MS.
function cleanupUnusedBackgrounds(logFn, lang = 'en') {
    const bgDir = path.join(__dirname, 'public', 'backgrounds');
    if (!fs.existsSync(bgDir)) return;

    const draftFiles = [
        './src/Content.json',
        './src/SceneDraftLibrary.json',
        './src/SceneDrafts.json',
        './src/ProjectDraft.json',
    ];

    const referenced = new Set();
    for (const f of draftFiles) {
        try {
            const text = fs.readFileSync(f, 'utf8');
            const matches = text.match(/"[^"]*\.mp4"/g) || [];
            matches.forEach(m => referenced.add(m.replace(/"/g, '').replace(/^.*\//, '')));
        } catch { /* file missing — skip */ }
    }

    const files = fs.readdirSync(bgDir).filter(f => f.endsWith('.mp4'));
    const now = Date.now();
    const L = LOG[lang] || LOG.en;
    let deleted = 0;
    let kept = 0;
    for (const file of files) {
        if (referenced.has(file)) continue;
        const full = path.join(bgDir, file);
        let age;
        try {
            age = now - fs.statSync(full).mtimeMs;
        } catch { continue; }              // can't stat it — leave it alone rather than guess
        if (age < BACKGROUND_GRACE_MS) { kept++; continue; }
        try {
            fs.unlinkSync(full);
            deleted++;
        } catch { /* skip if locked */ }
    }
    if (deleted > 0) logFn(L.cleanup_bg(deleted));
    if (kept > 0) logFn(L.cleanup_kept(kept));
}

// Pre-render validation: strip any asset references whose files are missing from disk.
// Returns a list of warning strings (empty = all good).
// Measure voice loudness/speech (for voice levelling and music ducking) and time voice captions against
// the current voice files. Both are cached per scene and only redone when the narration or audio changed.
async function prepareVoiceForRender(logFn, lang = 'en') {
    const L = LOG[lang] || LOG.en;
    try {
        await refreshVoiceLevels({
            contentPath: CONTENT_PATH,
            voiceDir: path.join(__dirname, 'public', 'voiceovers'),
            log: (i, err) => logFn(L.levels_failed(i + 1, err?.message || 'unknown')),
        });
    } catch (e) {
        logFn(L.levels_failed('?', e.message));
    }
    try {
        await refreshCaptionCues({
            contentPath: CONTENT_PATH,
            settings: readSettings(),
            voiceDir: path.join(__dirname, 'public', 'voiceovers'),
            log: (i, cues, source, err) => logFn(cues ? L.captions_timed(i + 1, cues.length, source === 'voicevox') : L.captions_failed(i + 1, err?.message || source)),
        });
    } catch (e) {
        logFn(L.captions_failed('?', e.message));
    }
}

function validateContentForRender(logFn, lang = 'en') {
    try {
        const segs = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        let changed = false;
        const warnings = [];
        segs.forEach((seg, idx) => {
            // SFX
            if (seg.soundEffect?.file) {
                const p = path.join(__dirname, 'public', 'sfx', seg.soundEffect.file);
                if (!fs.existsSync(p)) {
                    warnings.push((LOG[lang]||LOG.en).warn_sfx(idx + 1, seg.soundEffect.file));
                    delete seg.soundEffect;
                    changed = true;
                }
            }
            // Custom voiceover
            if (seg.voiceover_audio) {
                const p = path.join(__dirname, 'public', 'voiceovers', seg.voiceover_audio);
                if (!fs.existsSync(p)) {
                    warnings.push((LOG[lang]||LOG.en).warn_voice(idx + 1, seg.voiceover_audio));
                    delete seg.voiceover_audio;
                    changed = true;
                }
            }
            // Background media. A missing file used to surface only mid-render, as a raw 404 from the
            // Remotion bundle after minutes of bundling — clear it here so the scene falls back to the
            // black background Background.tsx already renders for an empty src.
            const bg = seg.background_url;
            if (bg && typeof bg === 'string' && !/^https?:\/\//i.test(bg)
                && seg.backgroundType !== 'color' && seg.backgroundType !== 'gradient') {
                const pub = path.join(__dirname, 'public');
                // Check every form the src could resolve to, so a working background is never stripped.
                const candidates = [
                    path.join(pub, 'backgrounds', path.basename(bg)),
                    path.join(pub, bg),
                    path.join(pub, bg.replace(/^\/?public\//, '')),
                ];
                if (!candidates.some(c => fs.existsSync(c))) {
                    warnings.push((LOG[lang]||LOG.en).warn_bg(idx + 1, bg));
                    seg.background_url = '';
                    changed = true;
                }
            }
        });
        if (changed) {
            writeJsonFile('./src/Content.json', segs);
            warnings.forEach(w => logFn && logFn('⚠️ ' + w));
        }
        return warnings;
    } catch (e) {
        return [];
    }
}

// Return current segments so the dashboard can show them
app.get('/segments', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    try {
        const rawSegments = readJsonFile(CONTENT_PATH, []);
        const segments = Array.isArray(rawSegments) ? rawSegments.map(normalizeSceneMedia) : [];
        res.json(segments);
    } catch { res.json([]); }
});

app.get('/draft-status', (req, res) => {
    const projectDraft = readJsonFile(PROJECT_DRAFT_PATH, null);
    const library = readJsonFile(SCENE_DRAFT_LIBRARY_PATH, {});
    const libraryList = Object.values(library)
        .map(d => ({ name: d.name, savedAt: d.savedAt }))
        .sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
    res.json({
        project: projectDraft ? { savedAt: projectDraft.savedAt || null } : null,
        library: libraryList,
    });
});

app.post('/save-project-draft', (req, res) => {
    try {
        const payload = {
            savedAt: new Date().toISOString(),
            settings: readSettings(),
            segments: readJsonFile(CONTENT_PATH, []),
        };
        writeJsonFile(PROJECT_DRAFT_PATH, payload);
        res.json({ ok: true, savedAt: payload.savedAt, sceneCount: payload.segments.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/load-project-draft', (req, res) => {
    try {
        const payload = readJsonFile(PROJECT_DRAFT_PATH, null);
        if (!payload) return res.status(404).json({ error: 'No project draft found.' });
        writeJsonFile(CONTENT_PATH, Array.isArray(payload.segments) ? payload.segments : []);
        if (payload.settings && typeof payload.settings === 'object') {
            writeJsonFile(SETTINGS_PATH, payload.settings);
        }
        res.json({ ok: true, savedAt: payload.savedAt || null, sceneCount: Array.isArray(payload.segments) ? payload.segments.length : 0 });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Save a named scene draft to the persistent library (index-independent)
app.post('/save-scene-draft', (req, res) => {
    try {
        const { index, name } = req.body;
        const segments = readJsonFile(CONTENT_PATH, []);
        if (!Number.isInteger(index) || index < 0 || index >= segments.length) {
            return res.status(400).json({ error: 'Invalid scene index.' });
        }
        const draftName = (typeof name === 'string' && name.trim()) ? name.trim() : null;
        if (!draftName) return res.status(400).json({ error: 'A name is required to save a scene draft.' });
        const savedAt = new Date().toISOString();
        const library = readJsonFile(SCENE_DRAFT_LIBRARY_PATH, {});
        library[draftName] = { name: draftName, savedAt, scene: segments[index] };
        writeJsonFile(SCENE_DRAFT_LIBRARY_PATH, library);
        res.json({ ok: true, savedAt, name: draftName });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Load a named draft from the library into a scene slot
app.post('/load-scene-draft', (req, res) => {
    try {
        const { index, name } = req.body;
        if (!name) return res.status(400).json({ error: 'Draft name is required.' });
        const library = readJsonFile(SCENE_DRAFT_LIBRARY_PATH, {});
        const saved = library[name];
        if (!saved?.scene) return res.status(404).json({ error: `No draft named "${name}" found.` });
        const segments = readJsonFile(CONTENT_PATH, []);
        if (!Number.isInteger(index) || index < 0 || index >= segments.length) {
            return res.status(400).json({ error: 'Invalid scene index.' });
        }
        segments[index] = saved.scene;
        writeJsonFile(CONTENT_PATH, segments);
        res.json({ ok: true, savedAt: saved.savedAt || null, name: saved.name });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Delete a named draft from the library
app.post('/delete-scene-draft', (req, res) => {
    try {
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Draft name is required.' });
        const library = readJsonFile(SCENE_DRAFT_LIBRARY_PATH, {});
        if (!library[name]) return res.status(404).json({ error: `No draft named "${name}" found.` });
        delete library[name];
        writeJsonFile(SCENE_DRAFT_LIBRARY_PATH, library);
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// List all named drafts in the library (metadata only, no scene data)
app.get('/scene-draft-library', (req, res) => {
    try {
        const library = readJsonFile(SCENE_DRAFT_LIBRARY_PATH, {});
        const list = Object.values(library).map(d => ({ name: d.name, savedAt: d.savedAt }));
        list.sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
        res.json(list);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Download a remote video to public/backgrounds/ and return the local filename
// Probe a local video file for its duration using ffprobe.
// Returns the duration in seconds (rounded to 2 dp), or null if ffprobe fails / is unavailable.
// A trim belongs to one video — a new background must not inherit the old clip range.
function clearClipTrim(seg) { delete seg.clipStart; delete seg.clipEnd; }

async function getVideoDuration(filepath) {
    const { execFile } = require('child_process');
    return new Promise((resolve) => {
        execFile('ffprobe', [
            '-v', 'quiet',
            '-print_format', 'json',
            '-show_format',
            filepath,
        ], (err, stdout) => {
            if (err) { resolve(null); return; }
            try {
                const data = JSON.parse(stdout);
                const dur = parseFloat(data.format?.duration);
                resolve(Number.isFinite(dur) && dur > 0 ? Math.round(dur * 100) / 100 : null);
            } catch { resolve(null); }
        });
    });
}

// Probe a local video file for its display aspect ratio.
// Returns a number (width/height rounded to 3 dp) or null if unavailable.
async function getVideoAspectRatio(filepath) {
    const { execFile } = require('child_process');
    return new Promise((resolve) => {
        execFile('ffprobe', [
            '-v', 'quiet',
            '-print_format', 'json',
            '-show_streams',
            '-select_streams', 'v:0',
            filepath,
        ], (err, stdout) => {
            if (err) { resolve(null); return; }
            try {
                const data = JSON.parse(stdout);
                const stream = data.streams?.[0];
                if (!stream || !stream.width || !stream.height) { resolve(null); return; }
                resolve(Math.round((stream.width / stream.height) * 1000) / 1000);
            } catch { resolve(null); }
        });
    });
}

// Pexels lists every rendition of a clip, up to 4K. We render at 1080x1920, so a 4K
// file is ~10x the bytes for no visible gain — and on a normal connection it takes long
// enough that the download used to be killed mid-stream. Take the best rendition that is
// no bigger than 2K on its longest side; if a clip only exists in 4K, take its smallest.
const MAX_SOURCE_DIM = 2200;
function pickPexelsVideoFile(files) {
    const byArea = [...files].sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
    const fits = byArea.find(f => Math.max(f.width || 0, f.height || 0) <= MAX_SOURCE_DIM);
    return fits || byArea[byArea.length - 1];
}

// Some Pexels links serve a smaller rendition than their label says (a "1080x1920" link that
// is really 720x1280). The listed size gives it away: the real file is far smaller. When that
// happens step up to the next larger rendition, so the clip never ends up below 1080p needlessly.
async function pickPexelsUrl(files) {
    const axios = require('axios');
    const area = f => (f.width || 0) * (f.height || 0);
    const preferred = pickPexelsVideoFile(files);
    const larger = files.filter(f => area(f) > area(preferred)).sort((a, b) => area(a) - area(b));
    for (const f of [preferred, ...larger]) {
        if (!f.size) return f.link;
        try {
            const head = await axios.head(f.link, { timeout: 15000 });
            const actual = Number(head.headers['content-length']) || 0;
            if (!actual || actual >= f.size * 0.7) return f.link;
        } catch { break; }  // can't check: use the preferred one
    }
    return preferred.link;
}

// Download to ./public/backgrounds. The timeout is a STALL timeout: it is reset every time
// bytes arrive, so a large-but-progressing download is never cut off. A separate absolute
// cap stops a pathologically slow transfer from hanging the request forever. On any failure
// the partial file is removed, so a truncated mp4 can never be handed to the renderer.
async function downloadVideo(url, onProgress) {
    if (!fs.existsSync('./public/backgrounds')) fs.mkdirSync('./public/backgrounds', { recursive: true });
    const axios = require('axios');
    const filename = `pexels-${Date.now()}.mp4`;
    const dest = `./public/backgrounds/${filename}`;
    const STALL_MS = 30000;   // no bytes at all for this long -> give up
    const HARD_CAP_MS = 300000; // absolute ceiling on one download
    const report = typeof onProgress === 'function' ? onProgress : () => {};
    report({ phase: 'connecting' });
    const response = await axios.get(url, { responseType: 'stream', timeout: 30000 });
    // Pexels and Pixabay both send Content-Length, so the bar is normally determinate.
    // If it is ever missing we still report bytes received and the client shows a
    // moving-but-unmeasured bar rather than a fake percentage.
    const total = Number(response.headers['content-length']) || 0;
    let received = 0, lastEmit = 0;
    report({ phase: 'downloading', received: 0, total });
    try {
        await new Promise((resolve, reject) => {
            const writer = fs.createWriteStream(dest);
            let stall;
            const fail = (err) => { clearTimeout(stall); clearTimeout(hard); response.data.destroy(); writer.destroy(); reject(err); };
            const armStall = () => {
                clearTimeout(stall);
                stall = setTimeout(() => fail(new Error('Video download stalled (no data for 30s)')), STALL_MS);
            };
            const hard = setTimeout(() => fail(new Error('Video download timed out')), HARD_CAP_MS);
            response.data.on('error', fail);
            writer.on('error', fail);
            writer.on('finish', () => { clearTimeout(stall); clearTimeout(hard); resolve(); });
            // Pipe first: attaching a 'data' listener is what puts the stream into flowing
            // mode, so the destination must already be wired up before we add ours.
            response.data.pipe(writer);
            response.data.on('data', (chunk) => {
                armStall();
                received += chunk.length;
                // Throttle: a 40MB file arrives in ~2500 chunks and the bar only needs ~6fps.
                const now = Date.now();
                if (now - lastEmit >= 150) { lastEmit = now; report({ phase: 'downloading', received, total }); }
            });
            armStall();
        });
    } catch (e) {
        try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
        throw e;
    }
    report({ phase: 'downloading', received: total || received, total });
    return filename;
}

// One progress channel for every stock-video fetch. The scene index is echoed back so the
// client can put the bar on the right card.
function bgFetchReporter(index) {
    return (p) => { try { io.emit('bg-fetch', { index, ...p }); } catch (_) {} };
}

// Replace the video for one segment by searching Pexels with a new query
app.post('/replace-video', async (req, res) => {
    const { index, query } = req.body;
    const PEXELS_API_KEY = getUserApiKey('pexelsApiKey', 'PEXELS_API_KEY');
    try {
        const axios = require('axios');
        const result = await axios.get(
            `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=5&orientation=portrait`,
            { headers: { Authorization: PEXELS_API_KEY }, timeout: 15000 }
        );
        if (!result.data.videos?.length) return res.status(404).json({ error: 'No videos found' });
        const idx = result.data.videos.length > 1 ? 1 : 0;
        const chosen = result.data.videos[idx];
        const remoteUrl = await pickPexelsUrl(chosen.video_files);

        const report = bgFetchReporter(index);
        const filename = await downloadVideo(remoteUrl, report);
        report({ phase: 'probing' });
        const videoDuration = await getVideoDuration(`./public/backgrounds/${filename}`);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_url  = filename;
        clearClipTrim(segments[index]);
        segments[index].video_duration  = videoDuration;
        segments[index].background_type = 'video';
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ url: `/public/backgrounds/${filename}`, local: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Replace the background for one segment by fetching a specific Pexels video OR photo page URL
app.post('/replace-video-by-url', async (req, res) => {
    const { index, url } = req.body;
    const PEXELS_API_KEY = getUserApiKey('pexelsApiKey', 'PEXELS_API_KEY');
    try {
        const axios = require('axios');
        const videoMatch = url.match(/pexels\.com(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/video\/(?:[^/]*-)?(\d+)\/?(?:[?#].*)?$/i);
        const photoMatch = url.match(/pexels\.com(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/photo\/(?:[^/]*-)?(\d+)\/?(?:[?#].*)?$/i);

        if (videoMatch) {
            // ── Video URL ──────────────────────────────────────────────────────
            const videoId = videoMatch[1];
            const result = await axios.get(
                `https://api.pexels.com/videos/videos/${videoId}`,
                { headers: { Authorization: PEXELS_API_KEY }, timeout: 15000 }
            );
            const video = result.data;
            if (!video || !video.video_files || !video.video_files.length) {
                return res.status(404).json({ error: 'No video files found for this Pexels video.' });
            }
            const remoteUrl = await pickPexelsUrl(video.video_files);
            const report = bgFetchReporter(index);
            const filename = await downloadVideo(remoteUrl, report);
            report({ phase: 'probing' });
            const videoDuration = await getVideoDuration(`./public/backgrounds/${filename}`);
            const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
            segments[index].background_url  = filename;
            clearClipTrim(segments[index]);
            segments[index].video_duration  = videoDuration;
            segments[index].background_type = 'video';
            fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
            return res.json({ url: `/public/backgrounds/${filename}`, local: true, backgroundType: 'video' });

        } else if (photoMatch) {
            // ── Photo URL ─────────────────────────────────────────────────────
            const photoId = photoMatch[1];
            const result = await axios.get(
                `https://api.pexels.com/v1/photos/${photoId}`,
                { headers: { Authorization: PEXELS_API_KEY }, timeout: 15000 }
            );
            const photo = result.data;
            // Prefer portrait crop for 9:16, fall back to large/original
            const photoUrl = photo.src?.portrait || photo.src?.large2x || photo.src?.large || photo.src?.original;
            if (!photoUrl) return res.status(404).json({ error: 'No image found for this Pexels photo.' });

            const bgDir = './public/backgrounds';
            if (!fs.existsSync(bgDir)) fs.mkdirSync(bgDir, { recursive: true });
            const filename = `pexels-photo-${Date.now()}.jpg`;
            const dest = `${bgDir}/${filename}`;
            const imgResponse = await axios.get(photoUrl, { responseType: 'stream', timeout: 30000 });
            await new Promise((resolve, reject) => {
                const writer = fs.createWriteStream(dest);
                imgResponse.data.pipe(writer);
                writer.on('finish', resolve);
                writer.on('error', reject);
            });
            const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
            segments[index].background_url  = filename;
            clearClipTrim(segments[index]);
            segments[index].background_type = 'image';
            delete segments[index].video_duration;
            fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
            return res.json({ url: `/public/backgrounds/${filename}`, local: true, backgroundType: 'image' });

        } else {
            return res.status(400).json({ error: 'Could not extract an ID from the URL. Paste a Pexels video URL (pexels.com/video/…) or photo URL (pexels.com/photo/…).' });
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Search Pixabay for a video and download it
app.post('/replace-video-pixabay', async (req, res) => {
    const { index, query } = req.body;
    const PIXABAY_API_KEY = getUserApiKey('pixabayApiKey', 'PIXABAY_API_KEY');
    try {
        const axios = require('axios');
        const result = await axios.get(
            `https://pixabay.com/api/videos/?key=${PIXABAY_API_KEY}&q=${encodeURIComponent(query)}&per_page=5&video_type=film&order=popular`,
            { timeout: 15000 }
        );
        if (!result.data.hits?.length) return res.status(404).json({ error: 'No Pixabay videos found for that query' });
        const chosen = result.data.hits[0];
        // Prefer large (4K) → medium (1080p) → small → tiny
        const vids = chosen.videos;
        const remoteUrl = (vids.large?.url && vids.large.size > 0 ? vids.large.url :
                           vids.medium?.url ? vids.medium.url :
                           vids.small?.url  ? vids.small.url  : vids.tiny.url);
        const report = bgFetchReporter(index);
        const filename = await downloadVideo(remoteUrl, report);
        report({ phase: 'probing' });
        const videoDuration = await getVideoDuration(`./public/backgrounds/${filename}`);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_url  = filename;
        clearClipTrim(segments[index]);
        segments[index].video_duration  = videoDuration;
        segments[index].background_type = 'video';
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ url: `/public/backgrounds/${filename}`, local: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Fetch a specific Pixabay video by page URL and download it
// Supports URLs like: https://pixabay.com/videos/radio-tower-night-view-211067/
app.post('/replace-video-pixabay-url', async (req, res) => {
    const { index, url } = req.body;
    const PIXABAY_API_KEY = getUserApiKey('pixabayApiKey', 'PIXABAY_API_KEY');
    try {
        const axios = require('axios');
        // Extract the numeric ID from the end of the URL slug, e.g. "211067"
        const pageMatch = url.match(/pixabay\.com\/videos\/[^/]*?-(\d+)\/?$/);
        if (!pageMatch) {
            return res.status(400).json({ error: 'Could not extract a video ID from the URL. Make sure it is a Pixabay video page URL (e.g. https://pixabay.com/videos/radio-tower-night-view-211067/)' });
        }
        const videoId = pageMatch[1];
        const result = await axios.get(
            `https://pixabay.com/api/videos/?key=${PIXABAY_API_KEY}&id=${videoId}`,
            { timeout: 15000 }
        );
        if (!result.data.hits?.length) return res.status(404).json({ error: 'No Pixabay video found for that ID' });
        const chosen = result.data.hits[0];
        const vids = chosen.videos;
        const remoteUrl = (vids.large?.url && vids.large.size > 0 ? vids.large.url :
                           vids.medium?.url ? vids.medium.url :
                           vids.small?.url  ? vids.small.url  : vids.tiny.url);
        const report = bgFetchReporter(index);
        const filename = await downloadVideo(remoteUrl, report);
        report({ phase: 'probing' });
        const videoDuration = await getVideoDuration(`./public/backgrounds/${filename}`);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_url  = filename;
        clearClipTrim(segments[index]);
        segments[index].video_duration  = videoDuration;
        segments[index].background_type = 'video';
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ url: `/public/backgrounds/${filename}`, local: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Upload an overlay image with editable placement, crop, and fade settings
app.post('/upload-overlay', upload.single('image'), (req, res) => {
    try {
        const index = parseInt(req.body.index);
        const filename = req.file.filename;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        const existingList = Array.isArray(segments[index].overlayImages) && segments[index].overlayImages.length
            ? segments[index].overlayImages
            : (segments[index].overlayImage?.src ? [segments[index].overlayImage] : []);
        const existing = existingList[existingList.length - 1] || segments[index].overlayImage || {};
        const fallbackX = existing.x ?? ({ left: 18, center: 50, right: 82 }[existing.hPos || 'center'] ?? 50);
        const fallbackY = existing.y ?? ({ top: 18, center: 50, bottom: 82 }[existing.vPos || 'center'] ?? 50);
        const overlay = {
            src: `overlays/${filename}`,
            x: fallbackX,
            y: fallbackY,
            size: existing.size || 55,
            zOrder: existing.zOrder || 15,
            cropEnabled: !!existing.cropEnabled,
            cropScale: existing.cropScale || 1,
            cropX: existing.cropX || 50,
            cropY: existing.cropY || 50,
            rotation: existing.rotation || 0,
            aspectRatio: existing.aspectRatio || 1,
            animation: ['static', 'fade-in', 'fade-out', 'fade-both', 'fade', 'fader'].includes(existing.animation) ? (existing.animation === 'fade' ? 'fade-both' : existing.animation) : 'fade-both',
            fadeInDuration: existing.fadeInDuration || 1.5,
            fadeOutDuration: existing.fadeOutDuration || 1.5,
            faderDuration: Math.max(0.5, Math.min(10, Number(existing.faderDuration) || 1)),
            startAt: existing.startAt || 0,
            endAt: existing.endAt ?? null,
        };
        segments[index].overlayImages = [...existingList, overlay];
        segments[index].overlayImage = segments[index].overlayImages[0] || overlay;
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ src: overlay.src, overlay, previewUrl: `/public/overlays/${filename}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Upload a background image and assign it to a segment (with Ken Burns in Remotion)
app.post('/upload-image', upload.single('image'), (req, res) => {
    try {
        const index = parseInt(req.body.index);
        const filename = req.file.filename;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_url  = filename;
        clearClipTrim(segments[index]);
        segments[index].background_type = 'image';
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ filename, previewUrl: `/public/backgrounds/${filename}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Upload a local video file and assign it to a segment
app.post('/upload-video', upload.single('video'), async (req, res) => {
    try {
        const index = parseInt(req.body.index);
        const filename = req.file.filename; // e.g. "upload-1234567890.mp4"
        const videoDuration = await getVideoDuration(req.file.path);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        const isFirstVideo = !segments[index].background_url;
        segments[index].background_url  = filename; // stored as filename, Background.tsx picks it up from backgrounds/
        clearClipTrim(segments[index]);
        segments[index].video_duration  = videoDuration;
        segments[index].background_type = 'video';
        // Auto-set scene duration to video length on first upload to a new scene
        let durationUpdated = false;
        if (isFirstVideo && videoDuration) {
            segments[index].duration = videoDuration;
            durationUpdated = true;
        }
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ filename, previewUrl: `/public/backgrounds/${filename}`, videoDuration, durationUpdated });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Upload a video file as a positioned overlay for a scene
app.post('/upload-overlay-video', upload.single('video'), async (req, res) => {
    try {
        const index = parseInt(req.body.index);
        if (!req.file) return res.status(400).json({ error: 'No video file uploaded.' });
        const filename = req.file.filename;
        const [videoDurationInSeconds, aspectRatio] = await Promise.all([
            getVideoDuration(req.file.path),
            getVideoAspectRatio(req.file.path),
        ]);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        const existing = Array.isArray(segments[index].overlayVideos) ? segments[index].overlayVideos : [];
        const newOv = {
            src: filename,
            x: 50,
            y: 50,
            size: 80,
            aspectRatio: aspectRatio ?? (16 / 9),
            rotation: 0,
            borderRadius: 0,
            zOrder: 20,
            volume: 0,
            playbackRate: 1,
            videoDurationInSeconds: videoDurationInSeconds ?? null,
            useAsBlurredBg: false,
        };
        segments[index].overlayVideos = [...existing, newOv];
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({
            filename,
            previewUrl: `/public/overlay-videos/${filename}`,
            videoDurationInSeconds,
            aspectRatio,
            overlayIndex: existing.length,
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/upload-scene-audio', upload.single('audio'), async (req, res) => {
    try {
        const index = parseInt(req.body.index);
        if (!req.file) return res.status(400).json({ error: 'No MP3 file uploaded.' });
        if (path.extname(req.file.filename).toLowerCase() != '.mp3') {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Please upload an MP3 file for scene audio.' });
        }
        const duration = await mp3Duration(req.file.path);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].customAudioFile = req.file.filename;
        segments[index].audioFile = req.file.filename;
        segments[index].audioDuration = duration;
        segments[index].duration = duration;
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ filename: req.file.filename, previewUrl: `/public/voiceovers/${req.file.filename}`, duration });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/clear-scene-audio', (req, res) => {
    try {
        const index = parseInt(req.body.index);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        delete segments[index].customAudioFile;
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/upload-scene-sfx', upload.single('audio'), (req, res) => {
    try {
        const index = parseInt(req.body.index);
        if (!req.file) return res.status(400).json({ error: 'No sound effect file uploaded.' });
        const ext = path.extname(req.file.filename).toLowerCase();
        const allowed = ['.mp3', '.wav', '.m4a', '.aac', '.ogg'];
        if (!allowed.includes(ext)) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Upload an audio file such as MP3, WAV, M4A, AAC, or OGG.' });
        }
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        const existing = segments[index].soundEffect || {};
        segments[index].soundEffect = {
            file: req.file.filename,
            startAt: existing.startAt ?? 0,
            volume: existing.volume ?? 1,
        };
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ filename: req.file.filename, previewUrl: `/public/sfx/${req.file.filename}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/clear-scene-sfx', (req, res) => {
    try {
        const index = parseInt(req.body.index);
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        delete segments[index].soundEffect;
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// List videos available in public/stockvideo/
app.get('/stock-videos', (req, res) => {
    try {
        const dir = './public/stockvideo';
        if (!fs.existsSync(dir)) return res.json([]);
        const files = fs.readdirSync(dir).filter(f => /\.(mp4|mov|webm)$/i.test(f));
        res.json(files);
    } catch { res.json([]); }
});

app.get('/music-files', (req, res) => {
    try {
        const dir = './public/music';
        if (!fs.existsSync(dir)) return res.json([]);
        const files = fs.readdirSync(dir)
            .filter(f => /\.(mp3|wav|m4a|aac|ogg)$/i.test(f))
            .sort((a, b) => a.localeCompare(b));
        res.json(files);
    } catch {
        res.json([]);
    }
});

app.post('/upload-custom-music', upload.single('audio'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No MP3 file uploaded.' });
        if (path.extname(req.file.filename).toLowerCase() !== '.mp3') {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Please upload an MP3 file for background music.' });
        }
        const settings = readSettings();
        const updated = {
            ...settings,
            backgroundMusicCustomFile: req.file.filename,
            backgroundMusicUseCustom: true,
            backgroundMusicRandom: false,
        };
        fs.writeFileSync('./src/VideoSettings.json', JSON.stringify(updated, null, 2));
        res.json({ filename: req.file.filename, previewUrl: `/public/music/${req.file.filename}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Assign a stock video to a segment
app.post('/use-stock-video', (req, res) => {
    try {
        const { index, filename } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_url = `stockvideo/${filename}`; // Background.tsx resolves via staticFile()
        clearClipTrim(segments[index]);
        segments[index].background_type = 'video';
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Read/write VideoSettings.json
function readSettings() {
    try { return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')); }
    catch {
        return {
            voice: 'gtts',
            voicevoxSpeaker: 'ずんだもん',
            textStyle: 'box',
            glowColor: '#00ffff',
            glowSize: 1,
            font: 'noto',
            blockColor: '#ffdd00',
            textColor: '#000000',
            textStrokeColor: '#000000',
            textStrokeSize: 0,
            boxBorderRadius: 20,
            blockBorderRadius: 10,
            videoSizePreset: '16:9',
            outputWidth: 1920,
            outputHeight: 1080,
            backgroundMusicRandom: true,
            backgroundMusicFile: '',
            backgroundMusicUseCustom: false,
            backgroundMusicCustomFile: '',
        };
    }
}
function applyStylesToContent(settings) {
    try {
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments.forEach(seg => {
            seg.textStyle  = settings.textStyle  || 'box';
            seg.glowColor  = settings.glowColor  || '#00ffff';
            seg.glowSize   = settings.glowSize   ?? 1;
            seg.font       = settings.font       || 'noto';
            seg.blockColor = settings.blockColor || '#ffdd00';
            seg.textColor  = settings.textColor  || '#000000';
            seg.textStrokeColor = settings.textStrokeColor || '#000000';
            seg.textStrokeSize  = settings.textStrokeSize  ?? 0;
            seg.boxBorderRadius = settings.boxBorderRadius ?? 20;
            seg.blockBorderRadius = settings.blockBorderRadius ?? 10;
            delete seg.textStrokeColorOverride;
            delete seg.textStrokeSizeOverride;
            if (!seg.textAnimation) seg.textAnimation = 'pop';
        });
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
    } catch(e) { console.log('Could not apply styles to Content.json:', e.message); }
}

app.get('/settings', (req, res) => res.json(readSettings()));

// ── Social connections: connect TikTok / Instagram, then post a render directly ────────────────
// App credentials + OAuth tokens live in a gitignored file (SocialConnections.json) — never committed.
const SOCIAL_PATH = './SocialConnections.json';
const readSocial  = () => readJsonFile(SOCIAL_PATH, {});
const writeSocial = (v) => writeJsonFile(SOCIAL_PATH, v);
const randomState = () => require('crypto').randomBytes(16).toString('hex');
// Embedded TikTok app — the Client Key is public and safe to ship. We use PKCE (Login Kit, Desktop),
// so the Client Secret is NEVER needed in this distributed app and is intentionally not stored here.
// (Sandbox key; rotate / move server-side before going to production.)
const TIKTOK_CLIENT_KEY = 'sbawsa2u55ul375e4y';
// Client Secret is NEVER committed (repo is public). It's optional and supplied out-of-band for local
// testing — via the TIKTOK_CLIENT_SECRET env var or a gitignored ./tiktok-secret.local.json. Sent in the
// token exchange only if present (TikTok's token endpoint may require it even alongside PKCE).
const TIKTOK_CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET || (readJsonFile('./tiktok-secret.local.json', {}).clientSecret) || '';
// PKCE pair. NOTE: TikTok expects the code_challenge as the HEX SHA-256 of the verifier (not base64url).
function tiktokPkce() {
    const crypto = require('crypto');
    const verifier = crypto.randomBytes(48).toString('base64url');           // 64 chars, valid PKCE charset
    const challenge = crypto.createHash('sha256').update(verifier).digest('hex');
    return { verifier, challenge };
}
// The OAuth redirect URI must EXACTLY match what the user registered in their dev app. Derive it from
// the incoming request so it stays correct whatever port the app ended up on.
const oauthRedirect = (req, platform) => `${req.protocol}://${req.get('host')}/oauth/${platform}/callback`;
// Tiny page the OAuth popup shows on return: notify the opener, then close.
function oauthDonePage(ok, platform, message) {
    const safe = String(message || '').replace(/</g, '&lt;');
    return `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;background:#0a0a0a;color:#e5e7eb;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center">
      <div><div style="font-size:42px">${ok ? '✅' : '⚠️'}</div><p style="max-width:340px;line-height:1.5">${ok ? `${platform} connected. You can close this window.` : `Couldn't connect ${platform}: ${safe}`}</p></div>
      <script>try{window.opener&&window.opener.postMessage({type:'social-${ok ? 'connected' : 'error'}',platform:${JSON.stringify(platform)}},'*')}catch(e){};setTimeout(()=>{try{window.close()}catch(e){}},${ok ? 900 : 5000});</script></body>`;
}

// Connection status for the Settings UI + the result-screen share buttons (never returns secrets).
app.get('/social/status', (req, res) => {
    const s = readSocial();
    res.json({
        tiktok: {
            configured: true,                                   // app Client Key is embedded — no per-user keys (PKCE)
            connected:  !!(s.tiktok && s.tiktok.accessToken),
            displayName: (s.tiktok && s.tiktok.displayName) || ''
        },
        instagram: {
            configured: !!(s.instagram && s.instagram.appId && s.instagram.appSecret),
            connected:  !!(s.instagram && s.instagram.accessToken && s.instagram.igUserId),
            username:   (s.instagram && s.instagram.username) || '',
            publicBaseUrl: (s.instagram && s.instagram.publicBaseUrl) || ''
        },
        redirectUris: { tiktok: oauthRedirect(req, 'tiktok'), instagram: oauthRedirect(req, 'instagram') }
    });
});

// Save developer-app credentials (kept locally, never committed).
app.post('/social/config', (req, res) => {
    const s = readSocial();
    const { platform } = req.body || {};
    if (platform === 'tiktok') {
        s.tiktok = { ...(s.tiktok || {}), clientKey: String(req.body.clientKey || '').trim(), clientSecret: String(req.body.clientSecret || '').trim() };
    } else if (platform === 'instagram') {
        s.instagram = { ...(s.instagram || {}), appId: String(req.body.appId || '').trim(), appSecret: String(req.body.appSecret || '').trim(), publicBaseUrl: String(req.body.publicBaseUrl || '').trim().replace(/\/+$/, '') };
    } else return res.status(400).json({ error: 'Unknown platform' });
    writeSocial(s);
    res.json({ ok: true });
});

// Drop the user tokens but keep the app credentials, so reconnecting is one click.
app.post('/social/disconnect', (req, res) => {
    const s = readSocial();
    const { platform } = req.body || {};
    if (s[platform]) {
        const keep = platform === 'tiktok' ? [] : ['appId', 'appSecret', 'publicBaseUrl'];
        const next = {}; keep.forEach(k => { if (s[platform][k]) next[k] = s[platform][k]; });
        s[platform] = next; writeSocial(s);
    }
    res.json({ ok: true });
});

// ── TikTok OAuth (Login Kit) ──
app.get('/oauth/tiktok/start', (req, res) => {
    const s = readSocial();
    s.tiktok = s.tiktok || {};
    const state = randomState();
    const { verifier, challenge } = tiktokPkce();
    s.tiktok.state = state; s.tiktok.codeVerifier = verifier; writeSocial(s);
    const params = new URLSearchParams({
        client_key: TIKTOK_CLIENT_KEY, response_type: 'code',
        scope: 'user.info.basic,video.publish',   // direct-post only needs video.publish; user.info.basic = display name
        redirect_uri: oauthRedirect(req, 'tiktok'), state,
        code_challenge: challenge, code_challenge_method: 'S256'
    });
    res.redirect(`https://www.tiktok.com/v2/auth/authorize/?${params}`);
});

app.get('/oauth/tiktok/callback', async (req, res) => {
    const axios = require('axios');
    const s = readSocial();
    try {
        const { code, state } = req.query;
        if (!code) throw new Error('No authorization code returned');
        if (!s.tiktok || state !== s.tiktok.state) throw new Error('State mismatch — please retry from Settings');
        const tokenParams = {
            client_key: TIKTOK_CLIENT_KEY,
            code, grant_type: 'authorization_code', redirect_uri: oauthRedirect(req, 'tiktok'),
            code_verifier: s.tiktok.codeVerifier || ''
        };
        if (TIKTOK_CLIENT_SECRET) tokenParams.client_secret = TIKTOK_CLIENT_SECRET;
        const body = new URLSearchParams(tokenParams);
        const tok = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', body.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        const d = tok.data;
        if (d.error) throw new Error(d.error_description || d.error);
        Object.assign(s.tiktok, {
            accessToken: d.access_token, refreshToken: d.refresh_token,
            expiresAt: Date.now() + (d.expires_in || 0) * 1000, openId: d.open_id
        });
        delete s.tiktok.state; delete s.tiktok.codeVerifier;
        try {
            const info = await axios.get('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', { headers: { Authorization: `Bearer ${d.access_token}` } });
            s.tiktok.displayName = info.data?.data?.user?.display_name || '';
        } catch (_) {}
        writeSocial(s);
        res.send(oauthDonePage(true, 'tiktok'));
    } catch (e) {
        const td = e.response?.data || {};
        console.error('TikTok token exchange failed:', JSON.stringify(td) || e.message);
        const detail = [td.error, td.error_description || td.error?.message, td.log_id && ('log_id ' + td.log_id)].filter(Boolean).join(' · ') || e.message;
        res.send(oauthDonePage(false, 'tiktok', detail));
    }
});

// Refresh the TikTok access token when it's near expiry.
async function tiktokAccessToken(s) {
    const axios = require('axios');
    if (!s.tiktok || !s.tiktok.accessToken) throw new Error('TikTok is not connected');
    if (s.tiktok.expiresAt && Date.now() > s.tiktok.expiresAt - 60000 && s.tiktok.refreshToken) {
        const refreshParams = { client_key: TIKTOK_CLIENT_KEY, grant_type: 'refresh_token', refresh_token: s.tiktok.refreshToken };
        if (TIKTOK_CLIENT_SECRET) refreshParams.client_secret = TIKTOK_CLIENT_SECRET;
        const body = new URLSearchParams(refreshParams);
        const r = await axios.post('https://open.tiktokapis.com/v2/oauth/token/', body.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        s.tiktok.accessToken = r.data.access_token;
        s.tiktok.refreshToken = r.data.refresh_token || s.tiktok.refreshToken;
        s.tiktok.expiresAt = Date.now() + (r.data.expires_in || 0) * 1000;
        writeSocial(s);
    }
    return s.tiktok.accessToken;
}

// ── Instagram OAuth (via Facebook Login → Instagram Graph API) ──
app.get('/oauth/instagram/start', (req, res) => {
    const s = readSocial();
    if (!s.instagram || !s.instagram.appId) return res.status(400).send('Enter your Meta app ID/secret in Settings first.');
    const state = randomState(); s.instagram.state = state; writeSocial(s);
    const params = new URLSearchParams({
        client_id: s.instagram.appId, redirect_uri: oauthRedirect(req, 'instagram'),
        scope: 'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement,business_management',
        response_type: 'code', state
    });
    res.redirect(`https://www.facebook.com/v21.0/dialog/oauth?${params}`);
});

app.get('/oauth/instagram/callback', async (req, res) => {
    const axios = require('axios');
    const s = readSocial();
    try {
        const { code, state } = req.query;
        if (!code) throw new Error('No authorization code returned');
        if (!s.instagram || state !== s.instagram.state) throw new Error('State mismatch — please retry from Settings');
        const redirect = oauthRedirect(req, 'instagram');
        const tok = await axios.get('https://graph.facebook.com/v21.0/oauth/access_token', { params: { client_id: s.instagram.appId, client_secret: s.instagram.appSecret, redirect_uri: redirect, code } });
        let token = tok.data.access_token;
        try {  // exchange for a long-lived token
            const ll = await axios.get('https://graph.facebook.com/v21.0/oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: s.instagram.appId, client_secret: s.instagram.appSecret, fb_exchange_token: token } });
            token = ll.data.access_token || token;
        } catch (_) {}
        // Find the Instagram Business/Creator account linked to one of the user's Pages.
        const pages = await axios.get('https://graph.facebook.com/v21.0/me/accounts', { params: { fields: 'name,access_token,instagram_business_account', access_token: token } });
        const page = (pages.data.data || []).find(p => p.instagram_business_account);
        if (!page) throw new Error('No Instagram Business/Creator account is linked to your Facebook Pages');
        const igUserId = page.instagram_business_account.id;
        const pageToken = page.access_token || token;   // a Page token is what publishing needs
        let username = '';
        try { const ig = await axios.get(`https://graph.facebook.com/v21.0/${igUserId}`, { params: { fields: 'username', access_token: pageToken } }); username = ig.data.username || ''; } catch (_) {}
        Object.assign(s.instagram, { accessToken: pageToken, igUserId, username });
        delete s.instagram.state;
        writeSocial(s);
        res.send(oauthDonePage(true, 'instagram'));
    } catch (e) {
        res.send(oauthDonePage(false, 'instagram', e.response?.data?.error?.message || e.message));
    }
});

// Post a finished render straight to the connected platform.
app.post('/social/post', async (req, res) => {
    const axios = require('axios');
    const { platform, file, caption } = req.body || {};
    const name = String(file || '').replace(/^.*[\/\\]/, '');     // basename only
    const localPath = path.join(__dirname, 'renders', name);
    if (!name || !fs.existsSync(localPath)) return res.status(400).json({ error: 'Render not found on disk' });
    const s = readSocial();
    try {
        if (platform === 'tiktok') {
            const token = await tiktokAccessToken(s);
            const size = fs.statSync(localPath).size;
            const init = await axios.post('https://open.tiktokapis.com/v2/post/publish/video/init/', {
                // Unaudited apps may only post privately (SELF_ONLY); the user finishes/sets public in the app.
                post_info: { title: String(caption || '').slice(0, 2200), privacy_level: 'SELF_ONLY', disable_comment: false },
                source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: size, total_chunk_count: 1 }
            }, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' } });
            if (init.data.error && init.data.error.code !== 'ok') throw new Error(init.data.error.message || 'TikTok init failed');
            const { publish_id, upload_url } = init.data.data || {};
            if (!upload_url) throw new Error('TikTok did not return an upload URL');
            await axios.put(upload_url, fs.readFileSync(localPath), {
                headers: { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Content-Range': `bytes 0-${size - 1}/${size}` },
                maxBodyLength: Infinity, maxContentLength: Infinity
            });
            return res.json({ ok: true, platform, publishId: publish_id, note: 'Uploaded to TikTok. Until your app is audited it posts as private (SELF_ONLY) — open TikTok to review/publish.' });
        }
        if (platform === 'instagram') {
            if (!s.instagram || !s.instagram.accessToken || !s.instagram.igUserId) throw new Error('Instagram is not connected');
            const base = s.instagram.publicBaseUrl;
            if (!base) throw new Error('Set a public video URL base for Instagram in Settings — Instagram fetches the file from a public URL, so a localhost-only path will not work.');
            const videoUrl = `${base}/renders/${encodeURIComponent(name)}`;
            const create = await axios.post(`https://graph.facebook.com/v21.0/${s.instagram.igUserId}/media`, null, {
                params: { media_type: 'REELS', video_url: videoUrl, caption: String(caption || ''), access_token: s.instagram.accessToken }
            });
            const creationId = create.data.id;
            let status = 'IN_PROGRESS';
            for (let i = 0; i < 40 && status !== 'FINISHED'; i++) {     // IG needs time to fetch + transcode
                await new Promise(r => setTimeout(r, 3000));
                const st = await axios.get(`https://graph.facebook.com/v21.0/${creationId}`, { params: { fields: 'status_code', access_token: s.instagram.accessToken } });
                status = st.data.status_code;
                if (status === 'ERROR') throw new Error('Instagram could not process the video (is the public URL reachable?)');
            }
            if (status !== 'FINISHED') throw new Error('Instagram processing timed out');
            const pub = await axios.post(`https://graph.facebook.com/v21.0/${s.instagram.igUserId}/media_publish`, null, { params: { creation_id: creationId, access_token: s.instagram.accessToken } });
            return res.json({ ok: true, platform, mediaId: pub.data.id });
        }
        return res.status(400).json({ error: 'Unknown platform' });
    } catch (e) {
        res.status(500).json({ error: e.response?.data?.error?.message || e.response?.data?.error_description || e.message });
    }
});
// ───────────────────────────────────────────────────────────────────────────────────────────────

app.post('/settings', (req, res) => {
    try {
        const updated = { ...readSettings(), ...req.body };
        writeJsonFile(SETTINGS_PATH, updated);
        applyStylesToContent(updated);
        res.json({ ok: true });
    } catch(e) { res.status(500).json({ error: e.message }); }
});

// Proxy to VOICEVOX speakers list
app.get('/voicevox-speakers', async (req, res) => {
    try {
        const axios = require('axios');
        const { data } = await axios.get('http://localhost:50021/speakers');
        // Return flat list: [{ name, styleName, id }]
        const flat = data.flatMap(s => s.styles.map(style => ({
            speaker: s.name, style: style.name, id: style.id
        })));
        res.json(flat);
    } catch(e) {
        res.status(503).json({ error: 'VOICEVOX not running at localhost:50021' });
    }
});

// Fast health check the UI uses to warn before a batch when VOICEVOX is the chosen voice but not up.
app.get('/voicevox-status', async (req, res) => {
    try {
        const axios = require('axios');
        await axios.get('http://localhost:50021/version', { timeout: 2500 });
        res.json({ running: true });
    } catch {
        res.json({ running: false });
    }
});

function normalizePreviewText(text = '') {
    return String(text).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function shouldUseVoicevox(settings = {}, voiceSettings = {}) {
    return settings.voice === 'voicevox' || !!String(voiceSettings.voicevoxSpeaker || '').trim();
}

function contentUsesVoicevox(segments = [], settings = {}) {
    return settings.voice === 'voicevox' || segments.some(seg => String(seg.voicevoxSpeaker || '').trim());
}

function buildShortPreviewText(text = '') {
    const normalized = normalizePreviewText(text);
    const firstLine = normalized.split('\n').map(line => line.trim()).find(Boolean) || normalized;
    if (!firstLine) return '';
    return firstLine.length > 60 ? `${firstLine.slice(0, 60).trim()}…` : firstLine;
}

async function getVoicevoxPreviewSpeakerId(speakerName) {
    const axios = require('axios');
    const { data: speakers } = await axios.get('http://localhost:50021/speakers');
    for (const speaker of speakers) {
        if (speaker.name === speakerName) return speaker.styles[0].id;
    }
    for (const speaker of speakers) {
        if (speaker.name.includes(speakerName) || speakerName.includes(speaker.name)) return speaker.styles[0].id;
    }
    throw new Error(`VOICEVOX speaker not found: ${speakerName}`);
}

async function synthesizeVoicePreview(text, settings, voiceSettings, outputPath) {
    if (shouldUseVoicevox(settings, voiceSettings)) {
        const axios = require('axios');
        const speakerName = voiceSettings.voicevoxSpeaker || settings.voicevoxSpeaker || 'ずんだもん';
        const speakerId = await getVoicevoxPreviewSpeakerId(speakerName);
        const { data: query } = await axios.post(
            `http://localhost:50021/audio_query?text=${encodeURIComponent(text)}&speaker=${speakerId}`,
            {},
            { headers: { 'Content-Type': 'application/json' } }
        );
        if (voiceSettings.voiceSpeed != null) query.speedScale = Number(voiceSettings.voiceSpeed);
        if (voiceSettings.voicePitch != null) query.pitchScale = Number(voiceSettings.voicePitch);
        if (voiceSettings.voiceVolume != null) query.volumeScale = Number(voiceSettings.voiceVolume);
        const { data: audio } = await axios.post(
            `http://localhost:50021/synthesis?speaker=${speakerId}`,
            query,
            { headers: { 'Content-Type': 'application/json' }, responseType: 'arraybuffer' }
        );
        fs.writeFileSync(outputPath, Buffer.from(audio));
        return { approximate: false };
    }

    const gTTS = require('gtts');
    const lang = /[\u3040-\u30FF\u4E00-\u9FFF]/.test(text) ? 'ja' : 'en';
    await new Promise((resolve, reject) => {
        const gtts = new gTTS(text, lang);
        gtts.save(outputPath, (err) => err ? reject(err) : resolve());
    });
    return { approximate: true };
}

app.post('/preview-voice', async (req, res) => {
    try {
        const { text, mode, voiceSpeed, voicePitch, voiceVolume, voicevoxSpeaker } = req.body;
        const fullText = normalizePreviewText(text);
        const previewText = mode === 'short' ? buildShortPreviewText(fullText) : fullText;
        if (!previewText) return res.status(400).json({ error: 'Add some voice text first.' });

        const previewDir = path.join(__dirname, 'public', 'voice-previews');
        if (!fs.existsSync(previewDir)) fs.mkdirSync(previewDir, { recursive: true });

        const settings = readSettings();
        const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const useVoicevox = shouldUseVoicevox(settings, { voicevoxSpeaker });
        const ext = useVoicevox ? 'wav' : 'mp3';
        const filename = `preview-${stamp}.${ext}`;
        const outputPath = path.join(previewDir, filename);

        const result = await synthesizeVoicePreview(previewText, settings, {
            voiceSpeed,
            voicePitch,
            voiceVolume,
            voicevoxSpeaker,
        }, outputPath);

        res.json({ ok: true, url: `/public/voice-previews/${filename}`, approximate: result.approximate });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Add a new blank scene (optionally at a specific position)
app.post('/add-scene', (req, res) => {
    try {
        const { afterIndex, text, voiceover_text, resetAll, backgroundMusicEnabled } = req.body;
        const settings = readSettings();
        const segments = resetAll ? [] : JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        const newScene = {
            text: text !== undefined ? text : 'New Scene',
            voiceover_text: voiceover_text !== undefined ? voiceover_text : '',
            background_url: '',
            background_type: 'video',
            duration: 5,
            textStyle: settings.textStyle || 'box',
            textAnimation: 'pop',
            textFadeInDuration: 1.5,
            textFadeOutDuration: 1.5,
            glowColor:  settings.glowColor  || '#00ffff',
            glowSize:   settings.glowSize   ?? 1,
            font:       settings.font       || 'noto',
            blockColor: settings.blockColor || '#ffdd00',
            textColor:  settings.textColor  || '#000000',
            textStrokeColor: settings.textStrokeColor || '#000000',
            textStrokeSize:  settings.textStrokeSize  ?? 0,
            boxBorderRadius: settings.boxBorderRadius ?? 20,
            blockBorderRadius: settings.blockBorderRadius ?? 10,
            sceneFadeInDuration: 1.5,
            sceneFadeOutDuration: 1.5,
            textNoWrap: true,
            backgroundMusicEnabled: backgroundMusicEnabled === true,
        };
        const insertAt = (afterIndex !== undefined && afterIndex >= 0) ? afterIndex + 1 : segments.length;
        segments.splice(insertAt, 0, newScene);
        mapSceneDraftIndices((index) => index >= insertAt ? index + 1 : index);
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true, index: insertAt });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Duplicate a scene (deep copy inserted immediately after the original)
app.post('/duplicate-scene', (req, res) => {
    try {
        const { index } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (!Number.isInteger(index) || index < 0 || index >= segments.length) {
            return res.status(400).json({ error: 'Invalid scene index.' });
        }
        const copy = JSON.parse(JSON.stringify(segments[index]));
        const insertAt = index + 1;
        segments.splice(insertAt, 0, copy);
        mapSceneDraftIndices((idx) => idx >= insertAt ? idx + 1 : idx);
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true, index: insertAt });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete a scene by index
app.post('/delete-scene', (req, res) => {
    try {
        const { index } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (index < 0 || index >= segments.length) return res.status(400).json({ error: 'Invalid index' });
        segments.splice(index, 1);
        mapSceneDraftIndices((draftIndex) => {
            if (draftIndex === index) return null;
            return draftIndex > index ? draftIndex - 1 : draftIndex;
        });
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Atomically remove every scene. Used by the "Delete all" button so a bulk clear
// is one write instead of N racey per-index deletes (which could leave stragglers).
app.post('/clear-scenes', (req, res) => {
    try {
        fs.writeFileSync('./src/Content.json', JSON.stringify([], null, 2));
        mapSceneDraftIndices(() => null); // drop every scene→draft association
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/move-scene', (req, res) => {
    try {
        const { index, direction } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (!Number.isInteger(index) || index < 0 || index >= segments.length) {
            return res.status(400).json({ error: 'Invalid scene index.' });
        }
        const targetIndex = direction === 'up' ? index - 1 : direction === 'down' ? index + 1 : index;
        if (targetIndex < 0 || targetIndex >= segments.length) {
            return res.status(400).json({ error: `This scene cannot move ${direction}.` });
        }
        const [scene] = segments.splice(index, 1);
        segments.splice(targetIndex, 0, scene);
        reorderSceneDraftIndices(index, targetIndex);
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true, index: targetIndex });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Reorder a scene from one index to another (drag-and-drop)
app.post('/reorder-scene', (req, res) => {
    try {
        const { fromIndex, toIndex } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= segments.length) {
            return res.status(400).json({ error: 'Invalid fromIndex.' });
        }
        if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= segments.length) {
            return res.status(400).json({ error: 'Invalid toIndex.' });
        }
        if (fromIndex === toIndex) return res.json({ ok: true });
        const [scene] = segments.splice(fromIndex, 1);
        segments.splice(toIndex, 0, scene);
        reorderSceneDraftIndices(fromIndex, toIndex);
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Update text position, style override, extra text layers, shapes, and color overrides for a segment
app.post('/update-scene-texts', (req, res) => {
    try {
        const {
            index, text, textPosition, textHPosition, textAlign, textAnimation, textFadeInDuration, textFadeOutDuration, extraTexts, mainTextStyleOverride,
            overlayImage, overlayImages, overlayShapes, overlayVideos, voiceover_text, voiceoverRichText, voiceEmphasis, voicevoxSpeaker,
            mainTextStartAt, mainTextEndAt, font, autoFit,
            sceneAnimation, soundEffect, sceneFadeInDuration, sceneFadeOutDuration,
            backgroundMusicEnabled, backgroundMusicVolume, textNoWrap, textBoxWidth, textPadding,
        } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (text                  !== undefined) segments[index].text                  = text;
        if (font                  !== undefined) segments[index].font                  = font;
        if (textPosition          !== undefined) segments[index].textPosition          = textPosition;
        if (textHPosition         !== undefined) segments[index].textHPosition         = textHPosition;
        if (textAlign             !== undefined) segments[index].textAlign             = textAlign;
        if (textAnimation         !== undefined) segments[index].textAnimation         = textAnimation;
        if (textFadeInDuration    !== undefined) segments[index].textFadeInDuration    = textFadeInDuration;
        if (textFadeOutDuration   !== undefined) segments[index].textFadeOutDuration   = textFadeOutDuration;
        if (extraTexts            !== undefined) segments[index].extraTexts            = extraTexts;
        if (mainTextStyleOverride !== undefined) segments[index].mainTextStyleOverride = mainTextStyleOverride;
        if (overlayImages         !== undefined) {
            segments[index].overlayImages = Array.isArray(overlayImages) ? overlayImages : [];
            segments[index].overlayImage = overlayImage !== undefined ? overlayImage : (segments[index].overlayImages[0] || null);
        } else if (overlayImage   !== undefined) {
            segments[index].overlayImage = overlayImage;
            segments[index].overlayImages = overlayImage?.src ? [overlayImage] : [];
        }
        if (overlayShapes         !== undefined) segments[index].overlayShapes         = overlayShapes;
        if (overlayVideos         !== undefined) segments[index].overlayVideos         = Array.isArray(overlayVideos) ? overlayVideos : [];
        if (sceneAnimation        !== undefined) segments[index].sceneAnimation        = sceneAnimation;
        if (sceneFadeInDuration   !== undefined) segments[index].sceneFadeInDuration   = sceneFadeInDuration;
        if (sceneFadeOutDuration  !== undefined) segments[index].sceneFadeOutDuration  = sceneFadeOutDuration;
        if (backgroundMusicEnabled !== undefined) segments[index].backgroundMusicEnabled = backgroundMusicEnabled !== false;
        if (backgroundMusicVolume  !== undefined) {
            const bgmVolume = Number(backgroundMusicVolume);
            segments[index].backgroundMusicVolume = Number.isFinite(bgmVolume)
                ? Math.max(0, Math.min(100, bgmVolume))
                : 100;
        }
        if (soundEffect           !== undefined) {
            if (soundEffect && soundEffect.file) segments[index].soundEffect = soundEffect;
            else delete segments[index].soundEffect;
        }
        if (textNoWrap             !== undefined) segments[index].textNoWrap             = textNoWrap === true;
        if (autoFit                !== undefined) segments[index].autoFit                = autoFit !== false;
        if (textPadding !== undefined) {
            const p = Number(textPadding);
            if (textPadding === null) delete segments[index].textPadding;
            else if (Number.isFinite(p) && p >= 0 && p <= 200) segments[index].textPadding = p;
        }
        if (textBoxWidth            !== undefined) {
            const w = Number(textBoxWidth);
            if (textBoxWidth === null) delete segments[index].textBoxWidth;
            else if (Number.isFinite(w) && w > 0 && w <= 200) segments[index].textBoxWidth = w;
        }
        if (voiceover_text        !== undefined) segments[index].voiceover_text        = voiceover_text;
        if (voiceoverRichText     !== undefined) segments[index].voiceoverRichText     = voiceoverRichText;
        if (voiceEmphasis         !== undefined) segments[index].voiceEmphasis         = voiceEmphasis;
        if (voicevoxSpeaker       !== undefined) segments[index].voicevoxSpeaker       = voicevoxSpeaker;
        // Nullable fields: null = delete (revert to default), number/string = set
        const nullableFields = [
             'textX', 'textY', 'backgroundBlur', 'backgroundBrightness', 'backgroundContrast',
            'rotation', 'fontSize',
            'blockColorOverride', 'textColorOverride', 'textStrokeColorOverride', 'textStrokeSizeOverride', 'glowColorOverride', 'glowTextColorOverride', 'glowSizeOverride',
            'boxBorderRadius', 'blockBorderRadius',
            'mainTextStartAt', 'mainTextEndAt',
            'voiceSpeed', 'voicePitch', 'voiceVolume',
            'backgroundScale', 'backgroundX', 'backgroundY', 'kenBurns',
            'videoSpeed', 'overlayType', 'overlayOpacity', 'spotlightRadius', 'spotlightSoftness', 'videoAudioVolume', 'videoFit',
            'clipStart', 'clipEnd',
            'voiceCaptions',
        ];
        nullableFields.forEach(f => {
            if (f in req.body) {
                if (req.body[f] === null) delete segments[index][f];
                else segments[index][f] = req.body[f];
            }
        });
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Time voice captions for every scene that has them on, and return each scene's cues for the editor
app.post('/caption-cues', async (req, res) => {
    try {
        const errors = [];
        await refreshCaptionCues({
            contentPath: CONTENT_PATH,
            settings: readSettings(),
            voiceDir: path.join(__dirname, 'public', 'voiceovers'),
            log: (i, cues, source, err) => { if (!cues) errors.push({ scene: i, error: err?.message || source }); },
        });
        const segments = readJsonFile(CONTENT_PATH, []);
        res.json({ cues: segments.map(s => s.captionCues || null), errors });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Update only the duration of a scene (used by global timeline drag-resize)
app.post('/update-scene-duration', (req, res) => {
    try {
        const { index, duration } = req.body;
        const d = parseFloat(duration);
        if (!Number.isFinite(d) || d < 0.1) return res.status(400).json({ error: 'Invalid duration' });
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        if (!segments[index]) return res.status(404).json({ error: 'Scene not found' });
        segments[index].duration = Math.round(d * 10) / 10;
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// List rendered videos (newest first) for the download/share popovers
app.get('/renders-list', (req, res) => {
    try {
        const dir = path.join(__dirname, 'renders');
        if (!fs.existsSync(dir)) return res.json([]);
        const files = fs.readdirSync(dir)
            .filter(f => f.toLowerCase().endsWith('.mp4'))
            .map(f => {
                const st = fs.statSync(path.join(dir, f));
                return {
                    name: f,
                    mtime: st.mtimeMs,
                    sizeMB: (st.size / 1048576).toFixed(1),
                    date: new Date(st.mtimeMs).toISOString().slice(0, 10),
                };
            })
            .sort((a, b) => b.mtime - a.mtime);
        res.json(files);
    } catch (e) { res.json([]); }
});

// ── First-run setup wizard ──
app.get('/setup-status', (req, res) => {
    const cfg = readUserConfig();
    const envKeys = !!(process.env.PEXELS_API_KEY && process.env.PIXABAY_API_KEY);
    res.json({
        needsSetup: !cfg.setupCompletedAt && !envKeys,
        userName: cfg.userName || '',
    });
});

// Test the entered keys against the real APIs so the wizard only accepts working ones
app.post('/setup-validate-keys', async (req, res) => {
    const axios = require('axios');
    const pexelsKey = String(req.body.pexelsKey || '').trim();
    const pixabayKey = String(req.body.pixabayKey || '').trim();
    const result = { pexels: false, pixabay: false };
    // Unique query each time: Pexels sits behind a CDN that serves cached 200s for repeated
    // URLs regardless of the Authorization header — only a cache miss reaches the auth check.
    const bust = Date.now();
    if (pexelsKey) {
        try {
            const r = await axios.get(`https://api.pexels.com/videos/search?query=nature%20${bust}&per_page=1`, {
                headers: { Authorization: pexelsKey }, timeout: 12000, validateStatus: () => true,
            });
            result.pexels = r.status === 200;
        } catch {}
    }
    if (pixabayKey) {
        try {
            const r = await axios.get(`https://pixabay.com/api/?key=${encodeURIComponent(pixabayKey)}&q=nature%20${bust}&per_page=3`, {
                timeout: 12000, validateStatus: () => true,
            });
            result.pixabay = r.status === 200;
        } catch {}
    }
    res.json(result);
});

app.post('/setup-complete', (req, res) => {
    try {
        const cfg = readUserConfig();
        const name = String(req.body.userName || '').trim().slice(0, 60);
        const px = String(req.body.pexelsKey || '').trim();
        const pb = String(req.body.pixabayKey || '').trim();
        if (name) cfg.userName = name;
        // Only overwrite a key when a value is supplied, so fixing just one provider
        // never wipes the other provider's still-working key.
        if (px) cfg.pexelsApiKey = px;
        if (pb) cfg.pixabayApiKey = pb;
        cfg.setupCompletedAt = new Date().toISOString();
        writeJsonFile(USER_CONFIG_PATH, cfg);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Live health of the stock-video providers, using the keys the user has saved.
// Distinguishes a *bad key* (needs updating) from a *service outage* (provider down),
// so the dashboard can show the right message and pick a working provider for generation.
//   reason: 'ok' | 'auth' (key rejected) | 'down' (unreachable / 5xx) | 'missing' (no key saved)
app.get('/provider-health', async (req, res) => {
    const axios = require('axios');
    const cfg = readUserConfig();
    const pexelsKey  = getUserApiKey('pexelsApiKey', 'PEXELS_API_KEY');
    const pixabayKey = getUserApiKey('pixabayApiKey', 'PIXABAY_API_KEY');
    // Unique query each call — Pexels' CDN serves cached 200s for repeated URLs and would
    // mask a rejected key; a cache miss forces the request through to the real auth check.
    const bust = Date.now();

    const checkPexels = async () => {
        if (!pexelsKey) return { ok: false, reason: 'missing' };
        try {
            const r = await axios.get(`https://api.pexels.com/videos/search?query=nature%20${bust}&per_page=1`, {
                headers: { Authorization: pexelsKey }, timeout: 12000, validateStatus: () => true,
            });
            if (r.status === 200) return { ok: true, reason: 'ok' };
            if (r.status === 401 || r.status === 403 || r.status === 429) return { ok: false, reason: 'auth' };
            return { ok: false, reason: 'down' };
        } catch { return { ok: false, reason: 'down' }; }
    };
    const checkPixabay = async () => {
        if (!pixabayKey) return { ok: false, reason: 'missing' };
        try {
            const r = await axios.get(`https://pixabay.com/api/?key=${encodeURIComponent(pixabayKey)}&q=nature%20${bust}&per_page=3`, {
                timeout: 12000, validateStatus: () => true,
            });
            if (r.status === 200) return { ok: true, reason: 'ok' };
            // Pixabay returns 400 "[ERROR] Invalid API key" for a bad key
            if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 429) return { ok: false, reason: 'auth' };
            return { ok: false, reason: 'down' };
        } catch { return { ok: false, reason: 'down' }; }
    };

    const [pexels, pixabay] = await Promise.all([checkPexels(), checkPixabay()]);
    res.json({ userName: cfg.userName || '', pexels, pixabay });
});

// Set a static colour or gradient background on a segment
app.post('/set-background-style', (req, res) => {
    try {
        const { index, type, color, gradientStart, gradientEnd, gradientDirection } = req.body;
        const segments = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
        segments[index].background_type = type; // 'color' | 'gradient' | 'video'
        if (type === 'color') {
            segments[index].background_color = color;
            segments[index].background_url = '';
            clearClipTrim(segments[index]);
        } else if (type === 'gradient') {
            segments[index].gradient_start     = gradientStart;
            segments[index].gradient_end       = gradientEnd;
            segments[index].gradient_direction = gradientDirection || 'to bottom';
            segments[index].background_url = '';
            clearClipTrim(segments[index]);
        }
        // type === 'video' or 'image': leave background_url untouched
        fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Detect Japanese text (hiragana, katakana, kanji)
function isJapanese(text) {
    return /[\u3040-\u30FF\u4E00-\u9FFF]/.test(text);
}

// Stop a spawned child AND its descendants. Safe ONLY for children spawned with { detached: true } \u2014
// each becomes its own process-group leader, so signalling the negative PID hits the whole tree
// (sh \u2192 npx \u2192 node \u2192 remotion \u2192 Chrome workers), not the server's own group. A plain .kill('SIGTERM')
// only reaches the shell, leaving the real renderer running \u2014 which made "Stop" not actually stop.
function killTree(proc) {
    if (!proc || proc.killed || !proc.pid) return;
    const pid = proc.pid;
    const sig = (s) => { try { process.kill(-pid, s); } catch (_) { try { proc.kill(s); } catch (__) {} } };
    sig('SIGTERM');
    // Escalate to SIGKILL if the tree is still alive after a grace period (remotion/Chrome can ignore TERM).
    setTimeout(() => { try { process.kill(-pid, 0); sig('SIGKILL'); } catch (_) {} }, 4000);
}

// The one production batch currently running (server-wide), or null.
let currentBatch = null;

io.on('connection', (socket) => {
    // Tell a (re)connecting page whether a production batch is still running, and re-attach the
    // batch's log/status output to this connection so a dropped socket doesn't orphan the run.
    socket.on('batch-state', () => {
        if (currentBatch && !currentBatch.cancelled) currentBatch.socket = socket;
        socket.emit('batch-state', { running: !!(currentBatch && !currentBatch.cancelled) });
    });

    // Stop works from ANY connection (the batch is server-wide, not tied to the socket that started
    // it). With nothing running we still acknowledge, so the page's button can never get stuck on STOP.
    socket.on('cancel-batch', () => {
        if (currentBatch && !currentBatch.cancelled) currentBatch.cancel(socket);
        else socket.emit('batch-cancelled');
    });

    socket.on('start-batch', async (data) => {
        const scripts = data.scripts.filter(s => s.trim() !== "").slice(0, 2);
        const contentType = data.contentType || 'stock'; // 'stock' | 'captions'
        const lang = data.lang || 'en';
        const L = LOG[lang] || LOG.en;

        // A previous run may still be alive (e.g. Remotion's browser crashed and is stuck retrying,
        // or its page disconnected). Kill it and wait for it to unwind before starting fresh.
        if (currentBatch) {
            const prev = currentBatch;
            if (!prev.cancelled) prev.cancel(null, true);   // silent: don't reset the page's button for the new run
            await Promise.race([prev.done, new Promise(r => setTimeout(r, 8000))]);
        }

        // ── Cancellation support ──────────────────────────────────────────
        let activeProc = null;
        let finish;
        const batch = {
            socket,
            cancelled: false,
            done: null,
            cancel(requester, silent = false) {
                if (batch.cancelled) return;
                batch.cancelled = true;
                if (activeProc) { killTree(activeProc); activeProc = null; }   // kill the render tree, not just the shell
                if (silent) return;
                bOut.emit('log', L.cancelled);
                bOut.emit('batch-cancelled');
                if (requester && requester !== batch.socket) requester.emit('batch-cancelled');
            },
        };
        batch.done = new Promise(r => { finish = r; });
        const bOut = { emit: (...a) => { try { batch.socket.emit(...a); } catch (_) {} } };
        currentBatch = batch;

        // Helper: spawn a process, stream its output, reject on non-zero exit
        const runProc = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
            if (batch.cancelled) return reject(new Error('cancelled'));
            const proc = spawn(cmd, args, { ...opts, detached: true });
            activeProc = proc;
            const fwd = d => d.toString().split('\n').filter(l => l.trim()).forEach(l => bOut.emit('log', l));
            proc.stdout?.on('data', fwd);
            proc.stderr?.on('data', fwd);
            proc.on('close', code => {
                activeProc = null;
                if (batch.cancelled) return reject(new Error('cancelled'));
                code === 0 ? resolve() : reject(new Error(`Process exited with code ${code}`));
            });
        });
        // ─────────────────────────────────────────────────────────────────

        // Palette of visually distinct dark/rich colours for captions-only random mode
        const RANDOM_PALETTE = [
            '#0f172a','#1e1b4b','#1a0533','#0c1a2e','#0f2027','#1a1a2e',
            '#0d0d0d','#1e3a5f','#2d1b69','#0a2342','#1a0a2e','#0f3460',
            '#16213e','#1b1b2f','#2c003e','#0d1b2a','#1a2744','#0a1628'
        ];

        for (let i = 0; i < scripts.length; i++) {
            if (batch.cancelled) break;
            try {
                const script = scripts[i];
                const japanese = isJapanese(script);

                bOut.emit('log', L.script_info(i + 1, japanese, contentType));

                fs.writeFileSync('temp_input.txt', script);

                // Step 1: Parse script → Content.json
                const parserScript = contentType === 'captions' ? 'parser-captions.js' : 'parser.js';
                bOut.emit('log', L.parsing(contentType === 'captions'));
                // Hand the parser the resolved keys (wizard users keep them in UserConfig, not
                // the environment) plus the provider order — so it can fall back Pexels↔Pixabay
                // if the preferred stock provider is down.
                const order = (Array.isArray(data.providerOrder) && data.providerOrder.length)
                    ? data.providerOrder.filter(p => p === 'pexels' || p === 'pixabay')
                    : ['pexels', 'pixabay'];
                const parserEnv = {
                    ...process.env,
                    PEXELS_API_KEY:  getUserApiKey('pexelsApiKey', 'PEXELS_API_KEY'),
                    PIXABAY_API_KEY: getUserApiKey('pixabayApiKey', 'PIXABAY_API_KEY'),
                    STOCK_PROVIDER_ORDER: (order.length ? order : ['pexels', 'pixabay']).join(','),
                };
                await runProc('node', [parserScript], { env: parserEnv });
                if (batch.cancelled) break;
                bOut.emit('log', L.parsed);

                // For captions-only: assign brand or random colours to each scene
                if (contentType === 'captions') {
                    bOut.emit('log', L.applying_colors);
                    const segments = readJsonFile(CONTENT_PATH, []);
                    const mediaLib = readMediaLibrary();
                    const brandColors = (mediaLib.brandColors || []).map(c => c.color).filter(Boolean);
                    const palette = brandColors.length > 0 ? brandColors : RANDOM_PALETTE;
                    let paletteIndex = Math.floor(Math.random() * palette.length);
                    segments.forEach((seg) => {
                        const color = palette[paletteIndex % palette.length];
                        paletteIndex++;
                        seg.background_url = '';
                        seg.background_type = 'color';
                        seg.background_color = color;
                    });
                    writeJsonFile(CONTENT_PATH, segments);
                    bOut.emit('log', L.assigned_colors(brandColors.length > 0, segments.length));
                }

                // Step 1b: Apply current style settings to all parsed segments
                applyStylesToContent(readSettings());

                // Step 2: Generate voiceovers
                bOut.emit('log', L.gen_voice);
                const voiceSettings = readSettings();
                const segmentsForVoice = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
                const audioScriptName = contentUsesVoicevox(segmentsForVoice, voiceSettings)
                    ? 'generate-audio-voicevox.js'
                    : japanese ? 'generate-audio-ja.js' : 'generate-audio.js';
                await runProc('node', [audioScriptName]);
                if (batch.cancelled) break;
                bOut.emit('log', L.voice_ready);

                // Step 3: Render video
                const title = fs.readFileSync('temp_title.txt', 'utf8').trim();
                const finalName = `${title}_${Date.now()}.mp4`;

                await prepareVoiceForRender(msg => bOut.emit('log', msg), lang);
                validateContentForRender(msg => bOut.emit('log', msg), lang);
                bOut.emit('log', L.rendering);
                await runProc('npx', ['remotion', 'render', 'src/index.ts', '1', '--force', '--concurrency=1'], { shell: true });
                if (batch.cancelled) break;

                if (!fs.existsSync('renders')) fs.mkdirSync('renders');
                fs.renameSync('out/1.mp4', `renders/${finalName}`);
                cleanupUnusedBackgrounds(msg => bOut.emit('log', msg), lang);
                bOut.emit('status', { msg: L.done_status(finalName), progress: ((i + 1) / scripts.length) * 100 });
                bOut.emit('log', L.saved(finalName));

            } catch (err) {
                if (err.message === 'cancelled') break;
                bOut.emit('log', L.error(err.message));
            }
        }

        if (!batch.cancelled) {
            bOut.emit('status', { msg: L.batch_complete, progress: 100 });
        }
        if (currentBatch === batch) currentBatch = null;
        finish();
    });

    // ── Render-only cancellation support ─────────────────────────
    let _renderOnlyAudioProc = null;
    let _renderOnlyVideoProc = null;
    let _renderOnlyCancelled = false;

    socket.on('cancel-render', () => {
        _renderOnlyCancelled = true;
        // Kill the whole render tree, not just the shell — otherwise remotion keeps rendering in the
        // background and pops "video ready" after the user stopped.
        if (_renderOnlyAudioProc) { killTree(_renderOnlyAudioProc); _renderOnlyAudioProc = null; }
        if (_renderOnlyVideoProc) { killTree(_renderOnlyVideoProc); _renderOnlyVideoProc = null; }
        socket.emit('render-cancelled');
        socket.emit('log', '⏹ Render cancelled.');
    });

    // Re-render only (after manually replacing videos)
    socket.on('render-only', async (data) => {
        const lang = (data && data.lang) || 'en';
        const L = LOG[lang] || LOG.en;
        _renderOnlyCancelled = false;
        try {
            const japanese = (() => {
                try {
                    const segs = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
                    return segs.some(s => /[\u3040-\u30FF\u4E00-\u9FFF]/.test(s.voiceover_text));
                } catch { return false; }
            })();
            const voiceSettings2 = readSettings();
            const segmentsForVoice2 = JSON.parse(fs.readFileSync('./src/Content.json', 'utf8'));
            const audioCmd2 = contentUsesVoicevox(segmentsForVoice2, voiceSettings2)
                ? 'node generate-audio-voicevox.js'
                : japanese ? 'node generate-audio-ja.js' : 'node generate-audio.js';

            socket.emit('log', L.regen_voice);
            // Use spawn (not execSync) so the event loop stays free and logs stream live
            const audioScript = audioCmd2.replace(/^node\s+/, '');
            const audioProc = spawn('node', [audioScript], { shell: false, detached: true });
            _renderOnlyAudioProc = audioProc;
            audioProc.stdout.on('data', d => d.toString().split('\n').filter(Boolean).forEach(line => socket.emit('log', line)));
            audioProc.stderr.on('data', d => d.toString().split('\n').filter(Boolean).forEach(line => socket.emit('log', line)));
            const audioCode = await new Promise(res => audioProc.on('close', c => { _renderOnlyAudioProc = null; res(c); }));
            if (_renderOnlyCancelled) { _renderOnlyCancelled = false; return; }   // stopped during voice gen
            if (audioCode !== 0) throw new Error(`Audio generation failed (exit ${audioCode})`);
            socket.emit('log', L.voice_ready);

            await prepareVoiceForRender(msg => socket.emit('log', msg), lang);
            validateContentForRender(msg => socket.emit('log', msg), lang);
            socket.emit('log', L.rendering_only);
            const render = spawn('npx', ['remotion', 'render', 'src/index.ts', '1', '--force', '--concurrency=1'], { shell: true, detached: true });
            _renderOnlyVideoProc = render;
            render.stdout.on('data', d => socket.emit('log', d.toString().trim()));
            render.stderr.on('data', d => socket.emit('log', d.toString().trim()));
            await new Promise(res => render.on('close', c => { _renderOnlyVideoProc = null; res(c); }));
            if (_renderOnlyCancelled) { _renderOnlyCancelled = false; return; }   // stopped during render → don't publish

            const finalName = `render_${Date.now()}.mp4`;
            if (!fs.existsSync('renders')) fs.mkdirSync('renders');
            fs.renameSync('out/1.mp4', `renders/${finalName}`);
            cleanupUnusedBackgrounds(msg => socket.emit('log', msg), lang);
            socket.emit('render-done', { file: `renders/${finalName}` });
            socket.emit('log', L.saved_only(finalName));
        } catch (err) {
            if (_renderOnlyCancelled) { _renderOnlyCancelled = false; return; }
            socket.emit('log', L.error(err.message));
        }
    });
});

// ─────────────────────────────────────────
// LONG VIDEO ROUTES
// ─────────────────────────────────────────

const uploadLongVideo = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            const dir = './public/long-video-input';
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            cb(null, dir);
        },
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname) || '.mp4';
            cb(null, `lv-source-${Date.now()}${ext}`);
        },
    }),
    limits: { fileSize: 8 * 1024 * 1024 * 1024 }, // 8 GB
});

app.post('/upload-long-video', (req, res) => {
    uploadLongVideo.single('video')(req, res, (err) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
        res.json({ filename: req.file.filename, size: req.file.size });
    });
});

// Socket handlers for the Long Video pipeline
io.on('connection', (socket) => {

    // ── Split a large source video into scene-sized chunks ──
    socket.on('split-long-video', async ({ filename, chunkDuration = 5, transcriptText = '' }) => {
        const { execFile } = require('child_process');
        const srcPath = path.join(__dirname, 'public', 'long-video-input', filename);
        if (!fs.existsSync(srcPath)) {
            return socket.emit('lv-split-error', { message: 'Source file not found.' });
        }

        const ts = Date.now();
        const bgDir = path.join(__dirname, 'public', 'backgrounds');
        if (!fs.existsSync(bgDir)) fs.mkdirSync(bgDir, { recursive: true });
        const outPattern = path.join(bgDir, `lv-${ts}-%04d.mp4`);

        socket.emit('lv-split-log', `📐 Splitting into ${chunkDuration}s chunks…`);

        // Get total duration for progress
        let totalDuration = null;
        try {
            const probe = JSON.parse(await new Promise((res, rej) => {
                execFile('ffprobe', ['-v','quiet','-print_format','json','-show_format', srcPath],
                    (e, out) => e ? rej(e) : res(out));
            }));
            totalDuration = parseFloat(probe.format?.duration) || null;
        } catch (_) {}

        // Run ffmpeg split
        await new Promise((resolve) => {
            const args = [
                '-i', srcPath,
                '-c', 'copy',
                '-f', 'segment',
                '-segment_time', String(chunkDuration),
                '-reset_timestamps', '1',
                '-avoid_negative_ts', 'make_zero',
                outPattern,
            ];
            const proc = execFile('ffmpeg', args);
            let lastPct = 0;
            proc.stderr?.on('data', (d) => {
                const txt = d.toString();
                const m = txt.match(/time=(\d+):(\d+):([\d.]+)/);
                if (m && totalDuration) {
                    const secs = parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]);
                    const pct = Math.min(99, Math.round(secs / totalDuration * 100));
                    if (pct !== lastPct) { lastPct = pct; socket.emit('lv-split-progress', { pct }); }
                }
            });
            proc.on('close', resolve);
        });

        // Collect created chunks
        const chunks = fs.readdirSync(bgDir)
            .filter(f => f.startsWith(`lv-${ts}-`) && f.endsWith('.mp4'))
            .sort();

        if (!chunks.length) {
            return socket.emit('lv-split-error', { message: 'ffmpeg produced no output chunks.' });
        }

        socket.emit('lv-split-log', `✅ ${chunks.length} chunks created`);

        // Distribute transcript lines evenly across scenes
        const transcriptLines = transcriptText
            ? transcriptText.split('\n').map(l => l.trim()).filter(Boolean)
            : [];

        // Build Content.json scenes
        const settings = readSettings();
        const scenes = await Promise.all(chunks.map(async (file, i) => {
            const fp = path.join(bgDir, file);
            let dur = null;
            try {
                const probe = JSON.parse(await new Promise((res, rej) => {
                    execFile('ffprobe', ['-v','quiet','-print_format','json','-show_format', fp],
                        (e, out) => e ? rej(e) : res(out));
                }));
                dur = parseFloat(probe.format?.duration) || chunkDuration;
            } catch (_) { dur = chunkDuration; }

            const text = transcriptLines.length
                ? (transcriptLines[Math.floor(i / chunks.length * transcriptLines.length)] || '')
                : '';

            return {
                text,
                voiceover_text: '',
                background_url: file,
                background_type: 'video',
                video_duration: Math.round(dur * 100) / 100,
                duration: Math.round(dur * 100) / 100,
                videoAudioVolume: 100,
                backgroundMusicEnabled: false,
                textStyle: settings.textStyle || 'box',
                textAnimation: 'pop',
                textFadeInDuration: 1.5,
                textFadeOutDuration: 1.5,
                glowColor: settings.glowColor || '#00ffff',
                glowSize: settings.glowSize ?? 1,
                font: settings.font || 'noto',
                blockColor: settings.blockColor || '#ffdd00',
                textColor: settings.textColor || '#000000',
                textStrokeColor: settings.textStrokeColor || '#000000',
                textStrokeSize: settings.textStrokeSize ?? 0,
                boxBorderRadius: settings.boxBorderRadius ?? 20,
                blockBorderRadius: settings.blockBorderRadius ?? 10,
                sceneFadeInDuration: 1.5,
                sceneFadeOutDuration: 1.5,
                textNoWrap: true,
            };
        }));

        writeJsonFile(CONTENT_PATH, scenes);
        socket.emit('lv-split-progress', { pct: 100 });
        socket.emit('lv-split-done', { chunkCount: chunks.length });
    });

    // ── Batch render the split scenes into a single final MP4 ──
    let _lvRenderStop = false;
    socket.on('lv-render-stop', () => { _lvRenderStop = true; });

    socket.on('long-video-render', async ({ batchSize = 20 }) => {
        _lvRenderStop = false;
        const segments = readJsonFile(CONTENT_PATH, []);
        if (!segments.length) {
            return socket.emit('lv-render-error', { message: 'No scenes loaded. Split a video first.' });
        }

        const savedContent = JSON.stringify(segments);
        const ts = Date.now();
        const rendersDir = path.join(__dirname, 'renders');
        if (!fs.existsSync(rendersDir)) fs.mkdirSync(rendersDir, { recursive: true });
        const batchFiles = [];

        const totalBatches = Math.ceil(segments.length / batchSize);
        socket.emit('lv-log', `🎬 Rendering ${segments.length} scenes in ${totalBatches} batch(es) of ${batchSize}…`);

        try {
            for (let b = 0; b < totalBatches; b++) {
                if (_lvRenderStop) throw new Error('Cancelled by user.');
                const batch = segments.slice(b * batchSize, (b + 1) * batchSize);
                writeJsonFile(CONTENT_PATH, batch);

                const pct = Math.round((b / totalBatches) * 80);
                socket.emit('lv-render-progress', { batch: b + 1, total: totalBatches, phase: 'render', pct });
                socket.emit('lv-log', `🎬 Batch ${b + 1}/${totalBatches}…`);

                await new Promise((resolve, reject) => {
                    const proc = spawn('npx', ['remotion', 'render', 'src/index.ts', '1', '--force', '--concurrency=1'], { shell: true });
                    proc.stdout?.on('data', d => socket.emit('lv-log', d.toString().trim()));
                    proc.stderr?.on('data', d => socket.emit('lv-log', d.toString().trim()));
                    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`Render exited ${code}`)));
                });

                const batchFile = `renders/lv-batch-${ts}-${b}.mp4`;
                fs.renameSync('out/1.mp4', batchFile);
                batchFiles.push(batchFile);
                socket.emit('lv-log', `✅ Batch ${b + 1} done`);
            }

            // Concat all batch files
            socket.emit('lv-render-progress', { phase: 'concat', pct: 85 });
            socket.emit('lv-log', '🔗 Concatenating batches…');

            const listPath = `renders/lv-list-${ts}.txt`;
            fs.writeFileSync(listPath, batchFiles.map(f => `file '${path.resolve(f)}'`).join('\n'));

            const finalFile = `renders/lv-final-${ts}.mp4`;
            await new Promise((resolve, reject) => {
                const proc = spawn('ffmpeg', [
                    '-f', 'concat', '-safe', '0',
                    '-i', listPath,
                    '-c', 'copy',
                    finalFile,
                ]);
                proc.on('close', code => code === 0 ? resolve() : reject(new Error(`Concat exited ${code}`)));
            });

            fs.unlinkSync(listPath);
            batchFiles.forEach(f => { try { fs.unlinkSync(f); } catch (_) {} });

            writeJsonFile(CONTENT_PATH, JSON.parse(savedContent));
            socket.emit('lv-render-progress', { phase: 'done', pct: 100 });
            socket.emit('lv-done', { file: finalFile });
            socket.emit('lv-log', `✅ Done: ${finalFile}`);

        } catch (err) {
            try { writeJsonFile(CONTENT_PATH, JSON.parse(savedContent)); } catch (_) {}
            socket.emit('lv-render-error', { message: err.message });
        }
    });

    // ── Auto-detect scene cuts + silences with live progress ──
    // Video to Scenes: cut the uploaded video at the chosen times, one clip per scene. Re-encodes
    // with a keyframe forced at every cut, so each scene starts exactly where it was marked — a
    // stream copy can only split at the source's own keyframes, often seconds apart on a download.
    // The long side is capped at 1920px so a 4K source doesn't bloat the project.
    // `framing[i]` is the client's face-based pan for scene i ({ x, y } in the -100..100 range of
    // the framing sliders), or null when no face was found — the scene then keeps the centre crop.
    // `subtitles[i]` is an optional list of caption cues for scene i ({ text, start, end } in
    // seconds from the scene start), taken from a subtitle file or the video's own YouTube track.
    socket.on('lv-cut', async ({ filename, timestamps = [], framing = [], subtitles = [] }) => {
        const srcPath = path.join(__dirname, 'public', 'long-video-input', path.basename(String(filename || '')));
        if (!filename || !fs.existsSync(srcPath)) return socket.emit('lv-cut-error', { message: 'Source file not found.' });
        const cuts = [...new Set((timestamps || []).map(Number).filter(t => Number.isFinite(t) && t > 0))].sort((a, b) => a - b);
        const total = (await getVideoDuration(srcPath)) || 0;
        const ts = Date.now();
        const bgDir = path.join(__dirname, 'public', 'backgrounds');
        fs.mkdirSync(bgDir, { recursive: true });
        const args = ['-hide_banner', '-y', '-i', srcPath,
            '-vf', "scale=w='min(1920,iw)':h=-2",
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k',
            '-f', 'segment', '-reset_timestamps', '1', '-avoid_negative_ts', 'make_zero'];
        if (cuts.length) {
            const list = cuts.map(t => t.toFixed(3)).join(',');
            args.push('-force_key_frames', list, '-segment_times', list);
        }
        args.push(path.join(bgDir, `lv-${ts}-%04d.mp4`));
        socket.emit('lv-cut-progress', { pct: 0 });
        const code = await new Promise((resolve) => {
            const proc = spawn('ffmpeg', args);
            proc.stderr.on('data', chunk => {
                const m = String(chunk).match(/time=(\d+):(\d+):(\d+\.?\d*)/);
                if (m && total > 0) {
                    const done = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
                    socket.emit('lv-cut-progress', { pct: Math.min(99, Math.round(done / total * 100)) });
                }
            });
            proc.on('error', () => resolve(-1));
            proc.on('close', resolve);
        });
        const chunks = fs.readdirSync(bgDir).filter(f => f.startsWith(`lv-${ts}-`) && f.endsWith('.mp4')).sort();
        if (code !== 0 || !chunks.length) return socket.emit('lv-cut-error', { message: `ffmpeg exited with code ${code}` });
        const scenes = [];
        for (const [i, file] of chunks.entries()) {
            const dur = Math.round(((await getVideoDuration(path.join(bgDir, file))) || 5) * 100) / 100;
            const fr = Array.isArray(framing) ? framing[i] : null;
            const pan = {};
            if (fr && Number.isFinite(Number(fr.x))) pan.backgroundX = Math.max(-100, Math.min(100, Math.round(Number(fr.x))));
            if (fr && Number.isFinite(Number(fr.y))) pan.backgroundY = Math.max(-100, Math.min(100, Math.round(Number(fr.y))));
            const cues = Array.isArray(subtitles) && Array.isArray(subtitles[i])
                ? subtitles[i]
                    .map(c => ({ text: String(c?.text || '').trim(), start: Math.round(Number(c?.start) * 100) / 100, end: c?.end == null ? null : Math.round(Number(c.end) * 100) / 100 }))
                    .filter(c => c.text && Number.isFinite(c.start) && c.start >= 0 && c.start < dur)
                : [];
            const caps = cues.length
                ? { captionCues: cues, captionCuesSource: 'subtitles', captionCuesKey: 'subtitles', voiceCaptions: true }
                : {};
            scenes.push({
                ...pan,
                ...caps,
                text: '',
                voiceover_text: '',
                background_url: file,
                background_type: 'video',
                videoFit: 'cover',
                video_duration: dur,
                duration: dur,
                videoAudioVolume: 100,        // the clip's own sound is the narration
                backgroundMusicEnabled: false,
                textAnimation: 'pop',
                textNoWrap: true,
            });
        }
        writeJsonFile(CONTENT_PATH, scenes);
        applyStylesToContent(readSettings());
        socket.emit('lv-cut-progress', { pct: 100 });
        socket.emit('lv-cut-done', { chunkCount: scenes.length });
    });

    // Video to Scenes: caption the uploaded video's own speech with whisper.cpp, locally.
    socket.on('whisper-transcribe', async ({ filename, language = 'auto', model = 'small' } = {}) => {
        const inputPath = path.join(__dirname, 'public', 'long-video-input', path.basename(String(filename || '')));
        if (!filename || !fs.existsSync(inputPath)) return socket.emit('whisper-error', { message: 'Source file not found.' });
        try {
            const result = await whisperLocal.transcribeFile({
                inputPath,
                language: String(language || 'auto').slice(0, 8),
                model: ['base', 'small'].includes(model) ? model : 'small',
                onProgress: (p) => socket.emit('whisper-progress', p),
            });
            socket.emit('whisper-done', result);
        } catch (e) {
            socket.emit('whisper-error', { message: e.message, code: e.code || null, hint: e.hint || null });
        }
    });

    socket.on('lv-detect-scenes', async ({ filename, threshold = 0.3 }) => {
        const { spawn } = require('child_process');
        const srcPath = path.join(__dirname, 'public', 'long-video-input', filename);
        if (!fs.existsSync(srcPath)) {
            return socket.emit('lv-detect-error', { message: 'Source file not found.' });
        }
        const thresh = Math.min(0.9, Math.max(0.1, parseFloat(threshold) || 0.3));

        function parseTimeStr(str) {
            if (!str) return null;
            const p = str.split(':');
            if (p.length !== 3) return null;
            return parseInt(p[0]) * 3600 + parseInt(p[1]) * 60 + parseFloat(p[2]);
        }

        // Get total duration for progress %
        let totalDuration = 0;
        try {
            const probe = JSON.parse(await new Promise((res, rej) => {
                const { execFile } = require('child_process');
                execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', srcPath],
                    (e, out) => e ? rej(e) : res(out));
            }));
            totalDuration = parseFloat(probe.format?.duration) || 0;
        } catch (_) {}

        // Phase 1: scene cut detection
        socket.emit('lv-detect-progress', { phase: 1, pct: 0, label: 'Phase 1/2 — scene cuts…' });
        const sceneTimestamps = [];
        await new Promise((resolve) => {
            const proc = spawn('ffmpeg', [
                '-i', srcPath,
                '-vf', `select=gt(scene\\,${thresh}),showinfo`,
                '-vsync', 'vfr', '-an', '-f', 'null', '-'
            ]);
            proc.stderr.on('data', (chunk) => {
                const s = chunk.toString();
                const reScene = /pts_time:([\d.]+)/g;
                let m;
                while ((m = reScene.exec(s)) !== null) {
                    const t = parseFloat(m[1]);
                    if (!isNaN(t)) sceneTimestamps.push(t);
                }
                const tm = s.match(/time=(\d{2}:\d{2}:\d{2}\.\d+)/);
                if (tm && totalDuration > 0) {
                    const cur = parseTimeStr(tm[1]);
                    if (cur !== null) {
                        const pct = Math.min(99, Math.round(cur / totalDuration * 100));
                        socket.emit('lv-detect-progress', { phase: 1, pct, label: 'Phase 1/2 — scene cuts…' });
                    }
                }
            });
            proc.on('close', resolve);
        });

        // Phase 2: silence detection
        socket.emit('lv-detect-progress', { phase: 2, pct: 0, label: 'Phase 2/2 — silences…' });
        const silenceTimestamps = [];
        await new Promise((resolve) => {
            const proc = spawn('ffmpeg', [
                '-i', srcPath,
                '-af', 'silencedetect=noise=-30dB:duration=0.8',
                '-f', 'null', '-'
            ]);
            proc.stderr.on('data', (chunk) => {
                const s = chunk.toString();
                const reSil = /silence_end:\s*([\d.]+)/g;
                let m;
                while ((m = reSil.exec(s)) !== null) {
                    const t = parseFloat(m[1]);
                    if (!isNaN(t)) silenceTimestamps.push(t);
                }
                const tm = s.match(/time=(\d{2}:\d{2}:\d{2}\.\d+)/);
                if (tm && totalDuration > 0) {
                    const cur = parseTimeStr(tm[1]);
                    if (cur !== null) {
                        const pct = Math.min(99, Math.round(cur / totalDuration * 100));
                        socket.emit('lv-detect-progress', { phase: 2, pct, label: 'Phase 2/2 — silences…' });
                    }
                }
            });
            proc.on('close', resolve);
        });

        // Merge + deduplicate
        const all = [...sceneTimestamps, ...silenceTimestamps].sort((a, b) => a - b);
        const merged = [];
        for (const t of all) {
            if (t < 2) continue;
            if (totalDuration > 0 && t > totalDuration - 2) continue;
            if (merged.length === 0 || t - merged[merged.length - 1] >= 1.5) {
                merged.push(Math.round(t * 10) / 10);
            }
        }
        socket.emit('lv-detect-done', { timestamps: merged, totalDuration });
    });
});

// ─────────────────────────────────────────
// MEDIA LIBRARY ROUTES
// ─────────────────────────────────────────

function readMediaLibrary() {
    const defaults = { brandColors: [], brandImages: [] };
    try {
        const data = readJsonFile(MEDIA_LIBRARY_PATH, defaults);
        if (!Array.isArray(data.brandColors)) data.brandColors = [];
        if (!Array.isArray(data.brandImages)) data.brandImages = [];
        return data;
    } catch { return defaults; }
}

function writeMediaLibrary(data) {
    writeJsonFile(MEDIA_LIBRARY_PATH, data);
}

// GET full media library
app.get('/media-library', (req, res) => {
    res.json(readMediaLibrary());
});

// POST add or update a brand colour
app.post('/media-library/add-color', (req, res) => {
    try {
        const { color, name } = req.body;
        if (!color || !/^#[0-9a-f]{3,8}$/i.test(color)) {
            return res.status(400).json({ error: 'Invalid colour value.' });
        }
        const lib = readMediaLibrary();
        // Avoid exact duplicates by hex value
        if (!lib.brandColors.find(c => c.color.toLowerCase() === color.toLowerCase())) {
            lib.brandColors.push({ color: color.toLowerCase(), name: name || '', addedAt: new Date().toISOString() });
            writeMediaLibrary(lib);
        }
        res.json({ ok: true, brandColors: lib.brandColors });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST remove a brand colour by hex value
app.post('/media-library/remove-color', (req, res) => {
    try {
        const { color } = req.body;
        const lib = readMediaLibrary();
        lib.brandColors = lib.brandColors.filter(c => c.color.toLowerCase() !== (color || '').toLowerCase());
        writeMediaLibrary(lib);
        res.json({ ok: true, brandColors: lib.brandColors });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST update brand colour name
app.post('/media-library/update-color-name', (req, res) => {
    try {
        const { color, name } = req.body;
        const lib = readMediaLibrary();
        const entry = lib.brandColors.find(c => c.color.toLowerCase() === (color || '').toLowerCase());
        if (entry) entry.name = name || '';
        writeMediaLibrary(lib);
        res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST upload a brand image
app.post('/upload-brand-image', upload.single('image'), (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No image uploaded.' });
        const lib = readMediaLibrary();
        const entry = {
            filename: req.file.filename,
            originalName: req.file.originalname,
            addedAt: new Date().toISOString(),
            url: `/public/brand/${req.file.filename}`,
        };
        lib.brandImages.push(entry);
        writeMediaLibrary(lib);
        res.json({ ok: true, image: entry, brandImages: lib.brandImages });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST delete a brand image
app.post('/media-library/delete-image', (req, res) => {
    try {
        const { filename } = req.body;
        if (!filename) return res.status(400).json({ error: 'Filename required.' });
        const lib = readMediaLibrary();
        lib.brandImages = lib.brandImages.filter(img => img.filename !== filename);
        writeMediaLibrary(lib);
        // Also delete the actual file
        const filePath = path.join(__dirname, 'public', 'brand', filename);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        res.json({ ok: true, brandImages: lib.brandImages });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────
// LONG VIDEO EDITOR ROUTES
// ─────────────────────────────────────────

// ── Subtitles for Video to Scenes ────────────────────────────────────────────
// Lists the subtitle tracks a YouTube/TikTok link offers (via yt-dlp's JSON dump, no video
// download) and fetches one of them. Only caption files from the platforms' own hosts are
// fetched, so this can't be pointed at arbitrary URLs.
const SUB_PAGE_HOSTS = ['youtube.com', 'youtu.be', 'tiktok.com'];
const SUB_FILE_HOSTS = ['youtube.com', 'googlevideo.com', 'tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com'];
const hostAllowed = (u, list) => {
    try { const h = new URL(u).hostname.toLowerCase(); return list.some(d => h === d || h.endsWith('.' + d)); }
    catch { return false; }
};

app.post('/yt-subs-list', (req, res) => {
    const { execFile } = require('child_process');
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\//i.test(url) || !hostAllowed(url, SUB_PAGE_HOSTS)) return res.status(400).json({ error: 'bad-url' });
    execFile('yt-dlp', ['--no-update', '--no-warnings', '-J', '--skip-download', url], { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
        if (err && err.code === 'ENOENT') return res.json({ error: 'yt-dlp-missing' });
        let info = null;
        try { info = JSON.parse(stdout); } catch { }
        if (!info) return res.status(500).json({ error: 'lookup-failed', detail: String(err?.message || '').slice(0, 300) });
        const pick = (entries) => (entries || []).find(f => f.ext === 'vtt' && f.url) || (entries || []).find(f => f.ext === 'srt' && f.url) || null;
        const options = [];
        for (const [auto, map] of [[false, info.subtitles], [true, info.automatic_captions]]) {
            for (const [key, entries] of Object.entries(map || {})) {
                const f = pick(entries);
                if (f && hostAllowed(f.url, SUB_FILE_HOSTS)) options.push({ key, name: f.name || key, auto, url: f.url, ext: f.ext });
            }
        }
        // creator-uploaded tracks first, then Japanese/English before the rest
        const rank = o => (o.auto ? 100 : 0) + (/^ja(-|$)/.test(o.key) ? 0 : /^en(-|$)/.test(o.key) ? 1 : 10);
        options.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
        res.json({ title: info.title || '', duration: info.duration || 0, options });
    });
});

// What the local recogniser needs before its first run (so the UI can say what will download)
app.get('/whisper-status', (req, res) => {
    try { res.json(whisperLocal.whisperStatus()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/yt-subs-fetch', (req, res) => {
    const https = require('https');
    const url = String(req.body?.url || '');
    if (!/^https:\/\//i.test(url) || !hostAllowed(url, SUB_FILE_HOSTS)) return res.status(400).json({ error: 'bad-url' });
    https.get(url, r => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => res.json({ text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', e => res.status(502).json({ error: e.message }));
});

// GET /lv-video-info?filename=X  →  { duration }
app.get('/lv-video-info', (req, res) => {
    const { execFile } = require('child_process');
    const filename = req.query.filename;
    if (!filename) return res.status(400).json({ error: 'filename required' });
    const srcPath = path.join(__dirname, 'public', 'long-video-input', filename);
    if (!fs.existsSync(srcPath)) return res.status(404).json({ error: 'File not found' });
    execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', srcPath], (err, stdout) => {
        if (err) return res.status(500).json({ error: err.message });
        try {
            const probe = JSON.parse(stdout);
            const duration = parseFloat(probe.format?.duration) || 0;
            res.json({ duration });
        } catch (e) { res.status(500).json({ error: 'ffprobe parse error' }); }
    });
});

// POST /lv-detect-scenes  →  { timestamps: [number, ...] }
app.post('/lv-detect-scenes', async (req, res) => {
    const { execFile } = require('child_process');
    const { filename, threshold = 0.3 } = req.body;
    if (!filename) return res.status(400).json({ error: 'filename required' });
    const srcPath = path.join(__dirname, 'public', 'long-video-input', filename);
    if (!fs.existsSync(srcPath)) return res.status(404).json({ error: 'File not found' });

    const thresh = Math.min(0.9, Math.max(0.1, parseFloat(threshold) || 0.3));

    // Get duration first
    let totalDuration = 0;
    try {
        const probe = JSON.parse(await new Promise((resolve, reject) => {
            execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', srcPath],
                (e, out) => e ? reject(e) : resolve(out));
        }));
        totalDuration = parseFloat(probe.format?.duration) || 0;
    } catch (_) {}

    // Scene detection
    const sceneTimestamps = [];
    try {
        await new Promise((resolve) => {
            execFile('ffmpeg', [
                '-i', srcPath,
                '-vf', `select=gt(scene\\,${thresh}),showinfo`,
                '-vsync', 'vfr',
                '-an', '-f', 'null', '-'
            ], { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
                const combined = (stdout || '') + (stderr || '');
                const re = /pts_time:([\d.]+)/g;
                let m;
                while ((m = re.exec(combined)) !== null) {
                    const t = parseFloat(m[1]);
                    if (!isNaN(t)) sceneTimestamps.push(t);
                }
                resolve();
            });
        });
    } catch (_) {}

    // Silence detection
    const silenceTimestamps = [];
    try {
        await new Promise((resolve) => {
            execFile('ffmpeg', [
                '-i', srcPath,
                '-af', 'silencedetect=noise=-30dB:duration=0.8',
                '-f', 'null', '-'
            ], { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
                const combined = (stdout || '') + (stderr || '');
                const re = /silence_end:\s*([\d.]+)/g;
                let m;
                while ((m = re.exec(combined)) !== null) {
                    const t = parseFloat(m[1]);
                    if (!isNaN(t)) silenceTimestamps.push(t);
                }
                resolve();
            });
        });
    } catch (_) {}

    // Merge, sort, deduplicate within 1.5s, filter < 2s and > (duration - 2s)
    const all = [...sceneTimestamps, ...silenceTimestamps].sort((a, b) => a - b);
    const merged = [];
    for (const t of all) {
        if (t < 2) continue;
        if (totalDuration > 0 && t > totalDuration - 2) continue;
        if (merged.length === 0 || t - merged[merged.length - 1] >= 1.5) {
            merged.push(Math.round(t * 10) / 10);
        }
    }

    res.json({ timestamps: merged });
});

// POST /lv-split-at-timestamps  →  { chunkCount, scenes }
app.post('/lv-split-at-timestamps', async (req, res) => {
    const { execFile } = require('child_process');
    const { filename, timestamps = [], transcriptText = '' } = req.body;
    if (!filename) return res.status(400).json({ error: 'filename required' });
    const srcPath = path.join(__dirname, 'public', 'long-video-input', filename);
    if (!fs.existsSync(srcPath)) return res.status(404).json({ error: 'File not found' });

    // Sort and validate timestamps
    const sorted = [...timestamps]
        .map(t => parseFloat(t))
        .filter(t => !isNaN(t) && t > 0)
        .sort((a, b) => a - b);

    const ts = Date.now();
    const bgDir = path.join(__dirname, 'public', 'backgrounds');
    if (!fs.existsSync(bgDir)) fs.mkdirSync(bgDir, { recursive: true });
    const outPattern = path.join(bgDir, `lv-${ts}-%04d.mp4`);

    // Build ffmpeg args: -segment_times "t1,t2,t3"
    const segTimes = sorted.join(',');
    const args = [
        '-i', srcPath,
        '-c', 'copy',
        '-f', 'segment',
    ];
    if (segTimes) {
        args.push('-segment_times', segTimes);
    }
    args.push(
        '-reset_timestamps', '1',
        '-avoid_negative_ts', 'make_zero',
        outPattern
    );

    try {
        await new Promise((resolve, reject) => {
            execFile('ffmpeg', args, { maxBuffer: 50 * 1024 * 1024 }, (err) => {
                if (err) reject(err); else resolve();
            });
        });
    } catch (e) {
        return res.status(500).json({ error: 'ffmpeg split failed: ' + e.message });
    }

    // Collect created chunks
    const chunks = fs.readdirSync(bgDir)
        .filter(f => f.startsWith(`lv-${ts}-`) && f.endsWith('.mp4'))
        .sort();

    if (!chunks.length) {
        return res.status(500).json({ error: 'ffmpeg produced no output chunks.' });
    }

    // Distribute transcript lines evenly across scenes
    const transcriptLines = transcriptText
        ? transcriptText.split('\n').map(l => l.trim()).filter(Boolean)
        : [];

    const settings = readSettings();
    const scenes = await Promise.all(chunks.map(async (file, i) => {
        const fp = path.join(bgDir, file);
        let dur = 5;
        try {
            const probe = JSON.parse(await new Promise((resolve, reject) => {
                execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', fp],
                    (e, out) => e ? reject(e) : resolve(out));
            }));
            dur = parseFloat(probe.format?.duration) || 5;
        } catch (_) {}

        const text = transcriptLines.length
            ? (transcriptLines[Math.floor(i / chunks.length * transcriptLines.length)] || '')
            : '';

        return {
            text,
            voiceover_text: '',
            background_url: file,
            background_type: 'video',
            video_duration: Math.round(dur * 100) / 100,
            duration: Math.round(dur * 100) / 100,
            videoAudioVolume: 100,
            backgroundMusicEnabled: false,
            textStyle: settings.textStyle || 'box',
            textAnimation: 'pop',
            textFadeInDuration: 1.5,
            textFadeOutDuration: 1.5,
            glowColor: settings.glowColor || '#00ffff',
            glowSize: settings.glowSize ?? 1,
            font: settings.font || 'noto',
            blockColor: settings.blockColor || '#ffdd00',
            textColor: settings.textColor || '#000000',
            textStrokeColor: settings.textStrokeColor || '#000000',
            textStrokeSize: settings.textStrokeSize ?? 0,
            boxBorderRadius: settings.boxBorderRadius ?? 20,
            blockBorderRadius: settings.blockBorderRadius ?? 10,
            sceneFadeInDuration: 1.5,
            sceneFadeOutDuration: 1.5,
            textNoWrap: true,
        };
    }));

    writeJsonFile(CONTENT_PATH, scenes);
    res.json({ chunkCount: chunks.length, scenes });
});

// ─────────────────────────────────────────
// SCREEN RECORDER ROUTES
// ─────────────────────────────────────────

const screenRecordSessions = {};
const RECORDINGS_DIR = path.join(__dirname, 'Recordings');
const SR_TEMP_DIR    = path.join(__dirname, 'public', 'screen-recordings');

// Check ffmpeg availability once at startup
let ffmpegAvailable = false;
try { execSync('ffmpeg -version 2>/dev/null'); ffmpegAvailable = true; }
catch (_) { console.log('⚠️  ffmpeg not found — screen recordings will save as WebM until installed'); }

app.post('/screen-record/start', (req, res) => {
    try {
        // Clean up any previous undownloaded recordings
        if (fs.existsSync(RECORDINGS_DIR)) {
            for (const f of fs.readdirSync(RECORDINGS_DIR)) {
                try { fs.unlinkSync(path.join(RECORDINGS_DIR, f)); } catch (_) {}
            }
        } else {
            fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
        }
        // Also purge orphaned temp webm files from crashed sessions
        if (fs.existsSync(SR_TEMP_DIR)) {
            for (const f of fs.readdirSync(SR_TEMP_DIR)) {
                try { fs.unlinkSync(path.join(SR_TEMP_DIR, f)); } catch (_) {}
            }
        } else {
            fs.mkdirSync(SR_TEMP_DIR, { recursive: true });
        }

        const sessionId = `sr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const filePath = path.join(SR_TEMP_DIR, `${sessionId}.webm`);
        const stream = fs.createWriteStream(filePath);
        screenRecordSessions[sessionId] = { filePath, stream };
        res.json({ sessionId });
    } catch (e) {
        console.error('screen-record/start error:', e);
        res.status(500).json({ error: 'Failed to start session: ' + e.message });
    }
});

app.post('/screen-record/chunk/:sessionId',
    express.raw({ type: 'application/octet-stream', limit: '100mb' }),
    (req, res) => {
        const session = screenRecordSessions[req.params.sessionId];
        if (!session) return res.status(404).json({ error: 'Session not found' });
        session.stream.write(Buffer.from(req.body));
        res.json({ ok: true });
    }
);

app.post('/screen-record/stop/:sessionId', (req, res) => {
    const session = screenRecordSessions[req.params.sessionId];
    if (!session) return res.status(404).json({ error: 'Session not found' });
    delete screenRecordSessions[req.params.sessionId];
    session.stream.end(() => {
        const { execFile } = require('child_process');
        const webmPath = session.filePath;
        const ts = Date.now();
        const finalName = `screen-recording-${ts}.mp4`;
        const finalPath = path.join(RECORDINGS_DIR, finalName);
        execFile('ffmpeg', [
            '-i', webmPath,
            '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
            '-c:a', 'aac', '-b:a', '128k',
            '-movflags', '+faststart',
            finalPath,
        ], (err) => {
            if (!err) {
                // ffmpeg succeeded — remove temp webm, return mp4
                try { fs.unlinkSync(webmPath); } catch (_) {}
                const size = fs.existsSync(finalPath) ? fs.statSync(finalPath).size : 0;
                return res.json({ filename: finalName, size });
            }
            if (err.code === 'ENOENT') {
                // ffmpeg not installed — save the raw webm so the recording isn't lost
                const webmName = `screen-recording-${ts}.webm`;
                const webmFinal = path.join(RECORDINGS_DIR, webmName);
                try {
                    fs.renameSync(webmPath, webmFinal);
                    const size = fs.statSync(webmFinal).size;
                    return res.json({ filename: webmName, size, noFfmpeg: true });
                } catch (e2) {
                    return res.status(500).json({ error: 'Failed to save recording: ' + e2.message });
                }
            }
            // other ffmpeg error
            try { fs.unlinkSync(webmPath); } catch (_) {}
            return res.status(500).json({ error: 'Conversion failed: ' + err.message });
        });
    });
});

app.get('/screen-record/download/:filename', (req, res) => {
    const { filename } = req.params;
    if (!/^screen-recording-\d+\.(mp4|webm)$/.test(filename)) {
        return res.status(400).json({ error: 'Invalid filename' });
    }
    const filePath = path.join(RECORDINGS_DIR, filename);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    res.download(filePath, filename);
});

app.get('/ffmpeg-check', (req, res) => res.json({ available: ffmpegAvailable }));

app.post('/ffmpeg-install', (req, res) => {
    // Check brew is available first
    let brewOk = false;
    try { execSync('brew --version 2>/dev/null'); brewOk = true; } catch (_) {}
    if (!brewOk) {
        return res.json({ started: false, error: 'no-brew' });
    }
    res.json({ started: true });
    const proc = spawn('brew', ['install', 'ffmpeg'], { stdio: 'pipe' });
    proc.stdout.on('data', d => io.emit('ffmpeg-install-log', d.toString()));
    proc.stderr.on('data', d => io.emit('ffmpeg-install-log', d.toString()));
    proc.on('close', code => {
        if (code === 0) {
            ffmpegAvailable = true;
            io.emit('ffmpeg-install-done', { ok: true });
            console.log('✅ ffmpeg installed successfully');
        } else {
            io.emit('ffmpeg-install-done', { ok: false });
        }
    });
    proc.on('error', () => io.emit('ffmpeg-install-done', { ok: false }));
});

// ─────────────────────────────────────────
// AUTO-UPDATE ROUTES
// ─────────────────────────────────────────
const UPDATE_REPO_RAW = 'https://raw.githubusercontent.com/keithforit/pc-auto-vid-updates/main';
const UPDATABLE_FILES = ['index.html', 'server.js'];

function getLocalVersion() {
    // pc-auto-vid tracks its version in version.json
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')).version || '0.0.0'; }
    catch { return '0.0.0'; }
}

// GET /version — returns the local installed version
app.get('/version', (req, res) => {
    res.json({ version: getLocalVersion() });
});

function compareVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
}

// GET /check-update  — returns { current, latest, upToDate, notes }
app.get('/check-update', async (req, res) => {
    try {
        const https = require('https');
        const data = await new Promise((resolve, reject) => {
            https.get(`${UPDATE_REPO_RAW}/version.json?t=${Date.now()}`, r => {
                let body = '';
                r.on('data', c => body += c);
                r.on('end', () => resolve(body));
            }).on('error', reject);
        });
        const remote = JSON.parse(data);
        const local = getLocalVersion();
        res.json({
            current: local,
            latest: remote.version,
            notes: remote.notes || '',
            notes_ja: remote.notes_ja || '',   // optional Japanese release notes
            date: remote.date || '',
            upToDate: compareVersions(local, remote.version) >= 0
        });
    } catch (e) {
        res.status(500).json({ error: 'Could not reach update server: ' + e.message });
    }
});

// POST /apply-update  — downloads and replaces updatable files, then restarts
app.post('/apply-update', async (req, res) => {
    try {
        const https = require('https');
        function downloadFile(url) {
            return new Promise((resolve, reject) => {
                https.get(url, r => {
                    const chunks = [];
                    r.on('data', c => chunks.push(c));
                    r.on('end', () => resolve(Buffer.concat(chunks)));
                }).on('error', reject);
            });
        }
        // Fetch remote version.json (pc-auto-vid update track)
        const versionBuf = await downloadFile(`${UPDATE_REPO_RAW}/version.json?t=${Date.now()}`);
        const remote = JSON.parse(versionBuf.toString());
        const filesToUpdate = [...new Set(remote.files || UPDATABLE_FILES)];
        // Download everything first and only then write, so a failed download can't leave the
        // install half-updated. downloadFile() resolves on any status — a missing file would
        // otherwise be saved as a "404: Not Found" text file, so check the status here.
        const fetchRepoFile = async (remoteFile) => {
            const url = `${UPDATE_REPO_RAW}/${remoteFile}?t=${Date.now()}`;
            const buf = await downloadFile(url);
            const head = buf.subarray(0, 40).toString('utf8');
            if (buf.length === 0 || /^404: Not Found/.test(head)) throw new Error(`Update file missing in the release: ${remoteFile}`);
            return buf;
        };
        const downloaded = new Map();
        for (let idx = 0; idx < filesToUpdate.length; idx++) {
            const remoteFile = filesToUpdate[idx];
            io.emit('update-progress', { file: remoteFile, current: idx + 1, total: filesToUpdate.length });
            downloaded.set(remoteFile, await fetchRepoFile(remoteFile));
        }
        // A newer server.js may require local modules that an older release never shipped (a user
        // several versions behind would otherwise get a server that can't start). Pull any that
        // are neither downloaded nor already on disk.
        const newServer = downloaded.get('server.js');
        if (newServer) {
            const wanted = [...newServer.toString('utf8').matchAll(/require\('\.\/([\w./-]+)'\)/g)]
                .map(m => m[1].endsWith('.js') ? m[1] : `${m[1]}.js`);
            for (const mod of wanted) {
                if (downloaded.has(mod) || fs.existsSync(path.join(__dirname, mod))) continue;
                io.emit('update-progress', { file: mod, current: filesToUpdate.length, total: filesToUpdate.length });
                downloaded.set(mod, await fetchRepoFile(mod));
            }
        }
        for (const [localFile, buf] of downloaded) {
            fs.mkdirSync(path.dirname(path.join(__dirname, localFile)), { recursive: true });
            fs.writeFileSync(path.join(__dirname, localFile), buf);
        }
        // Update local version.json
        fs.writeFileSync(path.join(__dirname, 'version.json'), JSON.stringify({ version: remote.version }, null, 2));
        res.json({ ok: true, version: remote.version, notes: remote.notes });
        // Re-launch a FRESH node process so the new server.js code is actually loaded — an in-process
        // server.close()+listen() would keep running the OLD code in memory. The replacement binds the
        // same port (so the client's /ping poll + socket reconnect find it), and its single-instance
        // guard clears that port + SIGTERMs us during startup. We also exit ourselves as a backstop.
        setTimeout(() => {
            // Don't hand off to a broken update: make sure the freshly downloaded server.js parses,
            // otherwise we'd exit into a process that can't start and leave no server at all.
            try {
                execSync(`"${process.execPath}" -c "${path.join(__dirname, 'server.js')}"`, { stdio: 'ignore' });
            } catch (e) {
                console.error('⚠️  Updated server.js failed its syntax check — keeping the current server running. Restart manually after this is fixed.');
                io.emit('log', '⚠️ Update downloaded, but the new server failed a safety check — keeping the current version running. A manual restart will be needed.');
                return;
            }
            console.log(`\n🔄 Relaunching after update to v${remote.version}...`);
            try {
                const child = spawn(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
                    cwd: __dirname,
                    // NO_OPEN_TAB: the existing dashboard tab reloads itself in place once the
                    // successor is back up, so the fresh process must NOT open a second tab.
                    env: { ...process.env, PORT: String(activePort), PCAV_NO_OPEN_TAB: '1' },
                    detached: true,
                    stdio: 'inherit',
                });
                child.unref();
            } catch (e) {
                // Couldn't spawn a successor — fall back to the old in-process re-listen so we at least
                // stay up (on the old code) rather than going dark.
                console.error('Relaunch failed, falling back to in-process re-listen:', e);
                try { server.close(() => server.listen(activePort, BIND_HOST, () => console.log(`🚀 Dashboard at http://localhost:${activePort}`))); } catch (_) {}
                return;
            }
            // Release our listening port and exit so the fresh instance can bind it.
            try { server.close(); } catch (_) {}
            setTimeout(() => process.exit(0), 700);
        }, 1500);
    } catch (e) {
        res.status(500).json({ error: 'Update failed: ' + e.message });
    }
});

// Simple liveness probe — client polls this to know when the server is back up after a restart
app.get('/ping', (req, res) => res.json({ ok: true }));

const startPort = parseInt(process.env.PORT, 10) || 3000;
let activePort = startPort;
// Bind to localhost only — the dashboard has no login, so it must not be reachable
// from other machines on the network. Set HOST=0.0.0.0 to opt out deliberately.
const BIND_HOST = process.env.HOST || '127.0.0.1';
const OPEN_CMD = process.platform === 'win32' ? 'start ""' : process.platform === 'darwin' ? 'open' : 'xdg-open';
(function tryListen(port) {
    server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.log(`⚠️  Port ${port} in use, trying ${port + 1}...`);
            tryListen(port + 1);
        } else throw err;
    });
    server.listen(port, BIND_HOST, () => {
        activePort = port;
        if (port !== startPort) console.log(`⚠️  Port ${startPort} in use — running on http://localhost:${port}`);
        console.log(`🚀 Dashboard at http://localhost:${port}`);
        // Skip the browser-open after an in-app update relaunch — the existing tab reloads
        // itself in place, so opening another here would leave the user with a duplicate tab.
        if (process.env.PCAV_NO_OPEN_TAB !== '1') exec(`${OPEN_CMD} http://localhost:${port}`);
    // Backfill video_duration for any existing segments that are missing it.
    // Runs once at startup so scenes already in the project loop correctly.
    (async () => {
        try {
            const contentPath = './src/Content.json';
            const segs = JSON.parse(fs.readFileSync(contentPath, 'utf8'));
            let changed = false;
            for (const seg of segs) {
                if (
                    seg.background_url &&
                    seg.background_type !== 'image' &&
                    seg.background_type !== 'color' &&
                    seg.background_type !== 'gradient' &&
                    (seg.video_duration == null)
                ) {
                    const filepath = `./public/backgrounds/${seg.background_url}`;
                    if (fs.existsSync(filepath)) {
                        const dur = await getVideoDuration(filepath);
                        if (dur != null) {
                            seg.video_duration = dur;
                            changed = true;
                        }
                    }
                }
            }
            if (changed) {
                fs.writeFileSync(contentPath, JSON.stringify(segs, null, 2));
                console.log('✅ Backfilled video_duration for existing scenes');
            }
        } catch (e) {
            console.warn('⚠️  video_duration backfill failed:', e.message);
        }
    })();
    });
})(startPort);
