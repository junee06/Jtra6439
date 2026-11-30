/**
 * JavTrailers.com Zero-Dependency Nuxt 3 + JSON-LD + HTML Parser
 */

import { BASE_URL } from './config.js';

export function cleanText(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function extractAndUnflattenNuxtData(html) {
    if (!html) return null;
    const match = html.match(/<script[^>]*id=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) return null;

    try {
        const raw = JSON.parse(match[1]);
        if (!Array.isArray(raw)) return null;

        function resolve(val, visited = new Set()) {
            if (typeof val !== 'number') return val;
            if (val < 0 || val >= raw.length) return val;
            if (visited.has(val)) return '[Circular]';

            const target = raw[val];
            if (target === null || target === undefined || typeof target !== 'object') {
                return target;
            }

            visited.add(val);
            if (Array.isArray(target)) {
                if (target[0] === 'Reactive' || target[0] === 'ShallowReactive') {
                    return resolve(target[1], visited);
                }
                return target.map(item => resolve(item, new Set(visited)));
            }

            const res = {};
            for (const [k, v] of Object.entries(target)) {
                res[k] = resolve(v, new Set(visited));
            }
            return res;
        }

        return resolve(0);
    } catch {
        return null;
    }
}

export function parseVideosListPage(html, page = 1) {
    const nuxt = extractAndUnflattenNuxtData(html);
    let vData = null;

    if (nuxt?.data && typeof nuxt.data === 'object') {
        for (const [k, v] of Object.entries(nuxt.data)) {
            if (k.startsWith('videos-') && v && Array.isArray(v.videos)) {
                vData = v;
                break;
            }
        }
    }

    const items = [];
    const seen = new Set();
    const rawVideos = vData?.videos || [];

    if (Array.isArray(rawVideos) && rawVideos.length > 0) {
        for (const v of rawVideos) {
            if (!v || (!v.contentId && !v.dvdId)) continue;
            const cId = String(v.contentId || v.dvdId).trim();
            if (seen.has(cId)) continue;
            seen.add(cId);

            items.push({
                id: v._id || v.id || cId,
                dvd_id: v.dvdId || '',
                content_id: cId,
                title: cleanText(v.title || ''),
                jp_title: v.jpTitle || null,
                url: `${BASE_URL}/video/${cId}`,
                release_date: v.releaseDate || null,
                duration: v.duration || null,
                cover_image: v.image || null
            });
        }
    } else {
        // Regex fallback for /video/<contentId> links
        const linkRegex = /href=["'](?:https?:\/\/javtrailers\.com)?\/video\/([a-zA-Z0-9_-]+)["']/gi;
        let m;
        while ((m = linkRegex.exec(html)) !== null) {
            const cId = m[1];
            if (seen.has(cId)) continue;
            seen.add(cId);
            items.push({
                id: cId,
                dvd_id: cId.toUpperCase(),
                content_id: cId,
                title: cId.toUpperCase(),
                jp_title: null,
                url: `${BASE_URL}/video/${cId}`,
                release_date: null,
                duration: null,
                cover_image: null
            });
        }
    }

    const totalVideos = Number(vData?.count || items.length);
    const totalPages = Math.max(1, Math.ceil(totalVideos / 24));

    return {
        page,
        total_videos: totalVideos,
        total_pages: totalPages,
        items
    };
}

function parseIsoDurationMinutes(iso) {
    if (!iso || typeof iso !== 'string') return null;
    const h = iso.match(/(\d+)H/i);
    const m = iso.match(/(\d+)M/i);
    if (!h && !m) return null;
    return (h ? parseInt(h[1], 10) * 60 : 0) + (m ? parseInt(m[1], 10) : 0);
}

export function parseVideoPage(html, pageUrl = '') {
    if (!html) return null;
    const nuxt = extractAndUnflattenNuxtData(html);

    let vData = null;
    let sData = null;

    if (nuxt?.data && typeof nuxt.data === 'object') {
        for (const [k, v] of Object.entries(nuxt.data)) {
            if (k.startsWith('video-suggestions-')) {
                sData = v;
            } else if (k.startsWith('video-') && v?.video) {
                vData = v.video;
            } else if (k.startsWith('video-') && v?.dvdId) {
                vData = v;
            }
        }
    }

    let ldVideo = null;
    const ldMatches = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
    for (const lm of ldMatches) {
        try {
            const parsed = JSON.parse(lm[1]);
            if (parsed && parsed['@type'] === 'VideoObject') {
                ldVideo = parsed;
                break;
            }
        } catch {}
    }

    let contentId = vData?.contentId || '';
    if (!contentId && pageUrl) {
        const m = pageUrl.match(/\/video\/([a-zA-Z0-9_-]+)/i);
        if (m) contentId = m[1].toLowerCase();
    }
    if (!contentId && ldVideo?.contentUrl) {
        const m = ldVideo.contentUrl.match(/\/video\/([a-zA-Z0-9_-]+)/i);
        if (m) contentId = m[1].toLowerCase();
    }

    const dvdId = vData?.dvdId || (contentId ? contentId.toUpperCase() : '');
    const title = cleanText(vData?.title || ldVideo?.description || ldVideo?.name || '');
    if (!contentId && !title) return null;

    let dmmHls = vData?.trailer || null;
    let javtrailersHls = vData?.trailerG || null;
    if (!dmmHls || !javtrailersHls) {
        const hlsMatches = [...html.matchAll(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/gi)].map(m => m[0]);
        for (const s of hlsMatches) {
            if (s.includes('dmm.co.jp') && !dmmHls) dmmHls = s;
            else if ((s.includes('javtrailers.com') || s.includes('b-cdn.net')) && !javtrailersHls) javtrailersHls = s;
        }
    }

    const mp4Streams = [];
    for (const m of html.matchAll(/https?:\/\/[^\s"'<>]+\.mp4[^\s"'<>]*/gi)) {
        if (!mp4Streams.includes(m[0])) mp4Streams.push(m[0]);
    }

    const gallery = [];
    if (Array.isArray(vData?.gallery)) {
        for (const g of vData.gallery) {
            if (typeof g === 'string' && g.startsWith('http') && !gallery.includes(g)) {
                gallery.push(g);
            }
        }
    }

    const categories = [];
    if (Array.isArray(vData?.categories)) {
        for (const cat of vData.categories) {
            if (cat && cat.slug) {
                categories.push({
                    id: cat._id,
                    slug: cat.slug,
                    name: cleanText(cat.name),
                    jp_name: cat.jpName || null,
                    zh_name: cat.zhName || null,
                    url: `${BASE_URL}/categories/${cat.slug}`
                });
            }
        }
    }

    const casts = [];
    if (Array.isArray(vData?.casts)) {
        for (const c of vData.casts) {
            if (c && (c.slug || c.name)) {
                casts.push({
                    id: c._id,
                    name: cleanText(c.name),
                    jp_name: c.jpName || null,
                    slug: c.slug,
                    url: c.slug ? `${BASE_URL}/casts/${c.slug}` : null,
                    avatar: c.avatar || null,
                    measurements: {
                        bust: c.bust ? String(c.bust) : null,
                        waist: c.waist ? String(c.waist) : null,
                        hip: c.hip ? String(c.hip) : null,
                        height: c.height ? String(c.height) : null,
                        cup_size: c.cup_size || null
                    }
                });
            }
        }
    }

    const suggestions = [];
    const rawSugs = sData?.hotVideos || sData?.videos || [];
    if (Array.isArray(rawSugs)) {
        for (const sug of rawSugs) {
            if (sug && (sug.contentId || sug.dvdId)) {
                suggestions.push({
                    id: sug._id || sug.id,
                    dvd_id: sug.dvdId || '',
                    content_id: sug.contentId || '',
                    title: cleanText(sug.title || ''),
                    jp_title: sug.jpTitle || null,
                    url: `${BASE_URL}/video/${sug.contentId}`,
                    release_date: sug.releaseDate || null,
                    duration: sug.duration || null,
                    cover_image: sug.image || null
                });
            }
        }
    }

    return {
        id: vData?._id || contentId,
        dvd_id: dvdId,
        content_id: contentId,
        url: `${BASE_URL}/video/${contentId}`,
        title,
        jp_title: vData?.jpTitle || null,
        zh_title: vData?.zhTitle || null,
        release_date: vData?.releaseDate || ldVideo?.uploadDate || null,
        duration_minutes: vData?.duration || parseIsoDurationMinutes(ldVideo?.duration) || null,
        director: vData?.director ? cleanText(vData.director) : null,
        jp_director: vData?.jpDirector ? cleanText(vData.jpDirector) : null,
        studio: vData?.studio ? {
            id: vData.studio._id,
            slug: vData.studio.slug,
            name: cleanText(vData.studio.name),
            jp_name: vData.studio.jpName || null,
            url: vData.studio.slug ? `${BASE_URL}/studios/${vData.studio.slug}` : null
        } : null,
        series: vData?.series ? {
            id: vData.series._id,
            slug: vData.series.slug,
            name: cleanText(vData.series.name),
            jp_name: vData.series.jpName || null,
            url: vData.series.slug ? `${BASE_URL}/series/${vData.series.slug}` : null
        } : null,
        cover_image: vData?.image || ldVideo?.thumbnailUrl || null,
        trailers: {
            dmm_hls: dmmHls,
            javtrailers_hls: javtrailersHls,
            mp4_streams: mp4Streams
        },
        gallery,
        categories,
        casts,
        suggestions,
        scraped_at: new Date().toISOString()
    };
}
