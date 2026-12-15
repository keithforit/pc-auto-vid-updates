const fs = require('fs');
const path = require('path');
const axios = require('axios');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const match = line.match(/^([^#=]+)=(.*)$/);
        if (match) process.env[match[1].trim()] = match[2].trim().replace(/^["']|["']$/g, '');
    });
}
const PEXELS_API_KEY  = process.env.PEXELS_API_KEY;
const PIXABAY_API_KEY = process.env.PIXABAY_API_KEY;
// Order to try the stock providers in. The server sets this from a live health check so a
// provider that's down is tried last (or not at all). Default: Pexels first, Pixabay fallback.
const PROVIDER_ORDER = (process.env.STOCK_PROVIDER_ORDER || 'pexels,pixabay')
    .split(',').map(s => s.trim().toLowerCase()).filter(p => p === 'pexels' || p === 'pixabay');

// Stock sites list every rendition of a clip, up to 4K. We render at 1080x1920, so take the
// best one no bigger than 2K on its longest side; if a clip only exists in 4K, its smallest.
// Keep in step with pickPexelsVideoFile in server.js.
const MAX_SOURCE_DIM = 2200;
function pickVideoFile(files) {
    const byArea = [...files].sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
    const fits = byArea.find(f => Math.max(f.width || 0, f.height || 0) <= MAX_SOURCE_DIM);
    return fits || byArea[byArea.length - 1];
}

// Some Pexels links serve a smaller rendition than their label says (a "1080x1920" link that
// is really 720x1280). The listed size gives it away: the real file is far smaller. When that
// happens step up to the next larger rendition, so the clip never ends up below 1080p needlessly.
async function pickPexelsUrl(files) {
    const area = f => (f.width || 0) * (f.height || 0);
    const preferred = pickVideoFile(files);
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

const STALL_MS = 30000;      // no bytes at all for this long -> give up
const HARD_CAP_MS = 300000;  // absolute ceiling on one download
const PROGRESS_MS = 5000;    // how often a slow download reports in the log

// Download a remote video to public/backgrounds/ and return the local filename.
// `provider` becomes the filename prefix so cleanup can recognise auto-fetched backgrounds.
// Rejects (and removes the partial file) if the transfer stalls, breaks or takes too long, so
// fetchStockVideo can try the next provider and a truncated mp4 never reaches the renderer.
async function downloadVideo(url, provider = 'pexels') {
    if (!fs.existsSync('./public/backgrounds')) fs.mkdirSync('./public/backgrounds', { recursive: true });
    const filename = `${provider}-${Date.now()}.mp4`;
    const dest = `./public/backgrounds/${filename}`;
    const response = await axios.get(url, { responseType: 'stream', timeout: STALL_MS });
    const total = Number(response.headers['content-length']) || 0;
    const mb = (bytes) => (bytes / 1e6).toFixed(1);
    let received = 0, stall, hard, progress;
    try {
        await new Promise((resolve, reject) => {
            const writer = fs.createWriteStream(dest);
            const fail = (err) => { response.data.destroy(); writer.destroy(); reject(err); };
            const armStall = () => {
                clearTimeout(stall);
                stall = setTimeout(() => fail(new Error(`download stalled (no data for ${STALL_MS / 1000}s)`)), STALL_MS);
            };
            hard = setTimeout(() => fail(new Error(`download too slow (over ${HARD_CAP_MS / 60000} min)`)), HARD_CAP_MS);
            progress = setInterval(() => {
                const pct = total ? ` / ${mb(total)} MB (${Math.floor(received / total * 100)}%)` : ' MB';
                console.log(`   … ${mb(received)}${pct}`);
            }, PROGRESS_MS);
            response.data.on('error', fail);
            writer.on('error', fail);
            writer.on('finish', resolve);
            response.data.pipe(writer);
            response.data.on('data', (chunk) => { received += chunk.length; armStall(); });
            armStall();
        });
    } catch (e) {
        try { fs.unlinkSync(dest); } catch {}
        throw e;
    } finally {
        clearTimeout(stall); clearTimeout(hard); clearInterval(progress);
    }
    return filename;
}

function clearOldAutoBackgrounds() {
    const dir = './public/backgrounds';
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
        if (!/^(pexels|pixabay)-.*\.(mp4|mov|webm)$/i.test(file)) continue;
        try {
            fs.unlinkSync(path.join(dir, file));
            console.log(`🧹 Removed old stock background: ${file}`);
        } catch (e) {
            console.log(`⚠ Could not remove old stock background ${file}: ${e.message}`);
        }
    }
}

// ── Stock-video providers ────────────────────────────────────────────────────
// Each returns a downloadable portrait video URL for the query, or null if none found.
// Throws on a real failure (bad key, network/outage) so fetchStockVideo can fall through.
async function searchPexels(query) {
    if (!PEXELS_API_KEY) return null;
    const res = await axios.get(
        `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=5&orientation=portrait`,
        { headers: { Authorization: PEXELS_API_KEY }, timeout: 15000 }
    );
    const vids = res.data.videos || [];
    if (!vids.length) return null;
    const chosen = vids[vids.length > 1 ? 1 : 0];
    return await pickPexelsUrl(chosen.video_files);
}

async function searchPixabay(query) {
    if (!PIXABAY_API_KEY) return null;
    const res = await axios.get(
        `https://pixabay.com/api/videos/?key=${encodeURIComponent(PIXABAY_API_KEY)}&q=${encodeURIComponent(query)}&per_page=5&video_type=film&order=popular`,
        { timeout: 15000 }
    );
    const hits = res.data.hits || [];
    if (!hits.length) return null;
    const chosen = hits[hits.length > 1 ? 1 : 0];
    // A missing rendition is listed with an empty url, so drop those before choosing.
    const files = Object.values(chosen.videos || {}).filter(v => v && v.url);
    if (!files.length) return null;
    // Pixabay clips are often landscape and get cropped to portrait, so take the smallest one
    // that still covers a 1080x1920 frame; if none does, the largest there is.
    files.sort((a, b) => a.width * a.height - b.width * b.height);
    return (files.find(f => f.width >= 1080 && f.height >= 1920) || files[files.length - 1]).url;
}

// Try each provider in PROVIDER_ORDER; the first that returns a video wins. If one errors
// (key rejected, provider down) or has no match, fall through to the next. Returns '' if all fail.
async function fetchStockVideo(query) {
    for (const provider of PROVIDER_ORDER) {
        try {
            const url = provider === 'pixabay' ? await searchPixabay(query) : await searchPexels(query);
            if (url) {
                console.log(`⬇ Downloading ${provider} video for: ${query}`);
                const file = await downloadVideo(url, provider);
                console.log(`✅ Saved: ${file}`);
                return file;
            }
            console.log(`· No ${provider} match for: ${query}`);
        } catch (e) {
            console.log(`⚠ ${provider} failed for "${query}": ${e.message} — trying next provider`);
        }
    }
    return '';
}

async function parse() {
    clearOldAutoBackgrounds();
    const rawText = fs.readFileSync('temp_input.txt', 'utf8');

    // ── Topic / title ────────────────────────────────────────────────────────
    // Handles: "1. VIDEO TOPIC" / "VIDEO TOPIC" / "1. VIDEO_TOPIC" / "VIDEO_TOPIC"
    const topicMatch = rawText.match(/(?:\d+\.\s*)?VIDEO[_ ]TOPIC\s*\n\s*(.+)/i);
    const title = topicMatch
        ? topicMatch[1].trim().replace(/[^a-z0-9]/gi, '_').toLowerCase()
        : 'vid_' + Date.now();
    fs.writeFileSync('temp_title.txt', title);

    // ── Split into blocks on any recognised scene header ─────────────────────
    // Handles (with or without leading number+dot):
    //   "2. HOOK" / "HOOK" / "フック"
    //   "3. SCENES" / "SCENES"  (header-only, skipped below)
    //   "4. CTA"  / "CTA"
    //   "Scene #2" / "Scene 2" / "シーン2" / "場面2"
    //   "第N位"
    // "Spoken hook:" / "Spoken CTA:" are narration labels, not headers.
    const HEADER_RE = /(?=(?:\d+\.\s*)?(?<!Spoken[ \t]+)(?:HOOK|フック|SCENES?|CTA)\b|Scene\s*#?\d+|シーン\s*#?\d+|場面\s*#?\d+|第\d+位)/i;
    const blocks = rawText.split(HEADER_RE);

    const segments = [];

    for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;

        // Skip pure section headers that carry no scene content
        if (/^(?:\d+\.\s*)?(?:SCENES?|VIDEO[_ ]TOPIC)\s*$/i.test(trimmed)) continue;

        // ── On-screen text ───────────────────────────────────────────────────
        // Use [\s\S]*? so multi-line on-screen text is captured in full,
        // stopping when the next known label (Narration/Spoken/Visual) appears.
        // Labels may carry extra words: "Spoken narration:", "Visual / stock footage idea:".
        // Also accepts Japanese aliases: キャプション / テロップ / 画面テキスト
        const textMatch = trimmed.match(
            /(?:On-screen text|キャプション|テロップ|画面テキスト|画面テロップ)[:：]\s*([\s\S]*?)(?=\n[ \t]*(?:Narration|ナレーション|Spoken[^:：\n]*|Visual[^:：\n]*|視覚案|ビジュアルアイデア|映像素材[^:：\n]*)[ \t]*[:：]|\s*$)/i
        );
        if (!textMatch) continue;

        // ── Narration / voiceover ────────────────────────────────────────────
        // Accepts: "Narration:", "ナレーション:", "Spoken narration:", "Spoken hook:", "Spoken CTA:", etc.
        const narrationMatch = trimmed.match(
            /(?:Narration|ナレーション|Spoken\s+\S+?)[:：]\s*[「""]?([\s\S]*?)[」""]?\s*(?=\r?\n\s*(?:Visual|視覚案|ビジュアルアイデア|映像素材|グラフ|On-screen|テロップ|キャプション|画面テキスト|画面テロップ|ナレーション|Scene|シーン|場面|フック|HOOK|CTA|\d+\.|$)|$)/i
        );

        // ── Visual / stock footage query ─────────────────────────────────────
        const visualMatch = trimmed.match(/(?:Visual idea|Visual \/ stock footage idea|視覚案|ビジュアルアイデア|映像素材のアイデア|映像素材)[:：]\s*(.*)/i);

        let query = visualMatch ? visualMatch[1].trim() : textMatch[1].trim();
        query = query.replace(/(Person looking |Close-up of |Quick flash of )/gi, '');

        // Warn if query is non-English — stock searches work best with English search terms
        if (/[぀-ヿ一-鿿]/.test(query)) {
            console.log(`⚠️ Visual idea "${query}" contains non-English text — stock searches work best in English. / 視覚案が日本語です。英語で入力すると動画が見つかりやすくなります。`);
        }

        const videoFile = await fetchStockVideo(query);

        segments.push({
            text: textMatch[1].trim(),
            voiceover_text: narrationMatch
                ? narrationMatch[1].trim().replace(/\r?\n|\r/g, ' ')
                : textMatch[1].trim().replace(/\r?\n|\r/g, ' '),
            background_url: videoFile,
            textPosition: 'center',
            textAlign: 'center',
            duration: 5,
            backgroundMusicEnabled: false
        });
    }

    fs.writeFileSync('./src/Content.json', JSON.stringify(segments, null, 2));
}

parse();
