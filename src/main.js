// SEO & AI Search Readiness Monitor + llms.txt Generator — Apify Actor
// Audits one or more websites (same hostname only, respects robots.txt) for SEO and
// AI-search (GEO/AEO) readiness. Built to run on a schedule: every run is compared with
// the previous run of the same site, and regressions (score drops, new noindex pages,
// newly blocked AI crawlers, new broken links, removed llms.txt/sitemap…) are reported
// and can be pushed to a webhook (Slack, Discord, Make, Zapier, n8n…).
// Outputs:
//   - dataset: one row per page (worst first) with change vs. previous run
//   - SUMMARY: site score, AI-readiness score, AI crawler access, top issues, changes
//   - CHANGES: what changed since the previous run, per site
//   - REPORT.html: shareable report (English or Japanese)
//   - llms.txt: ready-to-publish draft (first site; llms-<host>.txt for every site)
// Pricing: pay per event — one "page-audited" event per audited page. No platform usage fees.
import { Actor, log } from 'apify';
import { CheerioCrawler, RequestQueue } from 'crawlee';
import { load as cheerioLoad } from 'cheerio';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
    startUrl,
    startUrls = [],
    maxPages = 50,
    checkExternalLinks = false,
    generateLlmsTxt = true,
    language = 'en',
    monitorChanges = true,
    alertWebhookUrl = '',
    alertOn = 'regressions',
    scoreDropThreshold = 3,
    failOnRegression = false,
    competitorUrls = [],
    pagesPerCompetitor = 1,
    generateFixPrompts = true,
} = input;
const MAX_COMPETITORS = 100;

const ja = language === 'ja';
const t = (en, jp) => (ja ? jp : en);

// Accept a single startUrl, a list of strings, or a list of { url } objects.
const sites = [...new Set(
    [startUrl, ...(Array.isArray(startUrls) ? startUrls : [])]
        .map((s) => (typeof s === 'string' ? s : s?.url))
        .filter(Boolean)
        .map((s) => s.trim()),
)];
const competitorsAll = [...new Set((Array.isArray(competitorUrls) ? competitorUrls : [])
    .map((s) => (typeof s === 'string' ? s : s?.url)).filter(Boolean).map((s) => s.trim()))]
    .filter((s) => !sites.includes(s));
if (competitorsAll.length > MAX_COMPETITORS) log.warning(`Only the first ${MAX_COMPETITORS} competitor URLs are audited.`);
const competitors = competitorsAll.slice(0, MAX_COMPETITORS);
const badUrl = [...sites, ...competitors].find((s) => !/^https?:\/\//i.test(s));
if ((!sites.length && !competitors.length) || badUrl) {
    await Actor.fail(t(
        `Enter at least one website URL starting with http:// or https://${badUrl ? ` (invalid: ${badUrl})` : ''}`,
        `http:// または https:// で始まるサイトURLを1つ以上入力してください${badUrl ? `（不正なURL: ${badUrl}）` : ''}`,
    ));
}

// Previous results are kept in a named key-value store in the user's own account,
// so scheduled runs can compare against the last run of the same site.
const stateStore = monitorChanges ? await Actor.openKeyValueStore('seo-ai-monitor-state') : null;
const stateKey = (url) => {
    const u = new URL(url);
    const raw = `${u.host}${u.pathname.replace(/\/+$/, '')}`;
    return `site-${raw.replace(/[^a-zA-Z0-9.-]+/g, '_')}`.slice(0, 250);
};

// Issue catalogue: code -> [English label, Japanese label]
const LABELS = {
    'missing-title': ['Missing <title>', '<title>がない'],
    'title-too-short': ['Title too short', 'タイトルが短すぎる'],
    'title-too-long': ['Title too long', 'タイトルが長すぎる'],
    'missing-meta-description': ['Missing meta description', 'meta descriptionがない'],
    'meta-description-too-long': ['Meta description too long', 'meta descriptionが長すぎる'],
    'missing-h1': ['Missing H1', 'H1がない'],
    'multiple-h1': ['Multiple H1 tags', 'H1が複数ある'],
    'missing-canonical': ['Missing canonical link', 'canonicalタグがない'],
    noindex: ['Page is set to noindex', 'noindexが設定されている'],
    'missing-lang': ['Missing <html lang>', '<html lang>がない'],
    'missing-viewport': ['Missing mobile viewport meta', 'スマホ用viewport設定がない'],
    'missing-og': ['Missing Open Graph title/image', 'OGPが不足'],
    'no-structured-data': ['No structured data (JSON-LD)', '構造化データがない'],
    'images-without-alt': ['Images without alt text', 'alt属性のない画像'],
    'thin-content': ['Thin content', '本文が少ない'],
    'broken-links': ['Broken links', 'リンク切れ'],
};
const label = (code) => (LABELS[code] ? t(...LABELS[code]) : code);

// AI crawlers. "search" bots fetch pages to answer users in AI search/chat — blocking them
// removes the site from AI answers. "training" bots collect data for model training — blocking is a policy choice.
const AI_BOTS = [
    { name: 'OAI-SearchBot', owner: 'OpenAI (ChatGPT search)', kind: 'search' },
    { name: 'ChatGPT-User', owner: 'OpenAI (ChatGPT browsing)', kind: 'search' },
    { name: 'Claude-SearchBot', owner: 'Anthropic (Claude search)', kind: 'search' },
    { name: 'Claude-User', owner: 'Anthropic (Claude browsing)', kind: 'search' },
    { name: 'PerplexityBot', owner: 'Perplexity', kind: 'search' },
    { name: 'Perplexity-User', owner: 'Perplexity (browsing)', kind: 'search' },
    { name: 'GPTBot', owner: 'OpenAI (training)', kind: 'training' },
    { name: 'ClaudeBot', owner: 'Anthropic (training)', kind: 'training' },
    { name: 'Google-Extended', owner: 'Google (Gemini)', kind: 'training' },
    { name: 'Applebot-Extended', owner: 'Apple (Apple Intelligence)', kind: 'training' },
    { name: 'CCBot', owner: 'Common Crawl', kind: 'training' },
    { name: 'meta-externalagent', owner: 'Meta AI', kind: 'training' },
    { name: 'Bytespider', owner: 'ByteDance', kind: 'training' },
    { name: 'Amazonbot', owner: 'Amazon', kind: 'training' },
];

// ---------- helpers ----------
async function fetchText(url) {
    try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
        const text = res.ok ? await res.text() : '';
        return { status: res.status, text, type: res.headers.get('content-type') || '' };
    } catch (e) {
        return { status: 0, text: '', type: '', error: e.message };
    }
}

// Parse robots.txt into groups: [{ agents: ['gptbot'], rules: [{ type: 'disallow', path: '/' }] }]
function parseRobots(text) {
    const groups = [];
    let current = null;
    let lastWasAgent = false;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, '').trim();
        if (!line) continue;
        const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const value = m[2].trim();
        if (key === 'user-agent') {
            if (!lastWasAgent || !current) {
                current = { agents: [], rules: [] };
                groups.push(current);
            }
            current.agents.push(value.toLowerCase());
            lastWasAgent = true;
        } else {
            if ((key === 'allow' || key === 'disallow') && current) current.rules.push({ type: key, path: value });
            lastWasAgent = false;
        }
    }
    return groups;
}

// Is the whole site blocked for this bot? Uses the bot's own group if present, else the "*" group.
function isSiteBlocked(groups, bot) {
    const name = bot.toLowerCase();
    const own = groups.filter((g) => g.agents.includes(name));
    const applicable = own.length ? own : groups.filter((g) => g.agents.includes('*'));
    const rules = applicable.flatMap((g) => g.rules);
    const disallowAll = rules.some((r) => r.type === 'disallow' && r.path === '/');
    const allowAll = rules.some((r) => r.type === 'allow' && r.path === '/');
    return { blocked: disallowAll && !allowAll, viaWildcard: !own.length };
}

function normalizeUrl(u) {
    try {
        const x = new URL(u);
        x.hash = '';
        return x.href;
    } catch {
        return u;
    }
}

let spendingLimitReached = false;
let totalCharged = 0;

// One "page-audited" charge. Returns true when the user's spending limit is reached.
async function chargePage() {
    const chargeResult = await Actor.charge({ eventName: 'page-audited' });
    totalCharged++;
    if (chargeResult?.eventChargeLimitReached) {
        spendingLimitReached = true;
        log.info('Spending limit reached — stopping.');
        return true;
    }
    return false;
}

async function fetchPage(url) {
    try {
        const res = await fetch(url, {
            redirect: 'follow',
            signal: AbortSignal.timeout(20000),
            headers: {
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
                accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
                'accept-language': 'en-US,en;q=0.8,ja;q=0.6',
            },
        });
        const type = res.headers.get('content-type') || '';
        if (!res.ok || !/html/i.test(type)) return { ok: false, status: res.status };
        return { ok: true, status: res.status, url: res.url || url, text: await res.text(), headers: Object.fromEntries(res.headers) };
    } catch (e) {
        return { ok: false, status: 0, error: e.message };
    }
}

// ---------- audit one site ----------
async function auditSite(siteUrl, index, role = 'site') {
    const isCompetitor = role === 'competitor';
    const pageLimit = isCompetitor ? Math.max(1, Math.min(50, Number(pagesPerCompetitor) || 1)) : maxPages;
    const origin = new URL(siteUrl).origin;
    const host = new URL(siteUrl).host;

    // site-level checks (robots.txt / sitemap / llms.txt)
    const robots = await fetchText(`${origin}/robots.txt`);
    const robotsGroups = robots.status === 200 ? parseRobots(robots.text) : [];
    const sitemapFromRobots = (robots.text.match(/^\s*sitemap:\s*(\S+)/gim) || [])
        .map((l) => l.replace(/^\s*sitemap:\s*/i, '').trim());
    const basePath = new URL(siteUrl).pathname.replace(/\/[^/]*$/, '/');
    const sitemapUrl = sitemapFromRobots[0] || `${origin}/sitemap.xml`;
    let sitemap = await fetchText(sitemapUrl);
    // Sites that live in a sub-folder (e.g. GitHub Pages project sites) often keep the sitemap there.
    if (!(sitemap.status === 200 && /<urlset|<sitemapindex/i.test(sitemap.text)) && basePath !== '/') {
        const alt = await fetchText(`${origin}${basePath}sitemap.xml`);
        if (alt.status === 200 && /<urlset|<sitemapindex/i.test(alt.text)) sitemap = alt;
    }
    const hasRobotsTxt = robots.status === 200;
    const hasSitemap = sitemap.status === 200 && /<urlset|<sitemapindex/i.test(sitemap.text);
    const llms = await fetchText(`${origin}/llms.txt`);
    const hasLlmsTxt = llms.status === 200 && llms.text.trim().length > 0 && !/<html/i.test(llms.text.slice(0, 500));
    const llmsTxtValid = hasLlmsTxt && /^#\s+\S/m.test(llms.text.trim().split(/\r?\n/)[0]);

    const aiCrawlerAccess = AI_BOTS.map((b) => {
        const r = isSiteBlocked(robotsGroups, b.name);
        return { bot: b.name, owner: b.owner, kind: b.kind, blocked: r.blocked, blockedByWildcard: r.blocked && r.viaWildcard };
    });
    const blockedSearchBots = aiCrawlerAccess.filter((b) => b.blocked && b.kind === 'search').map((b) => b.bot);
    const blockedTrainingBots = aiCrawlerAccess.filter((b) => b.blocked && b.kind === 'training').map((b) => b.bot);

    const siteIssues = [];
    if (!hasRobotsTxt) siteIssues.push(t('robots.txt not found', 'robots.txtがありません'));
    if (!hasSitemap) siteIssues.push(t('XML sitemap not found', 'XMLサイトマップが見つかりません'));
    if (!hasLlmsTxt) siteIssues.push(t('llms.txt not found — a draft was generated for you (AI search readiness)', 'llms.txtがありません（下書きを自動生成しました・AI検索対応）'));
    else if (!llmsTxtValid) siteIssues.push(t('llms.txt does not start with a "# Site name" heading', 'llms.txtの1行目が「# サイト名」の形式になっていません'));
    if (blockedSearchBots.length) {
        siteIssues.push(t(`AI search crawlers blocked in robots.txt (site will not appear in AI answers): ${blockedSearchBots.join(', ')}`,
            `robots.txtでAI検索用クローラーをブロック中（AIの回答に表示されません）: ${blockedSearchBots.join(', ')}`));
    }

    // page crawl
    const linkStatus = new Map(); // internal url -> status code
    const pageResults = [];
    const enqueued = new Set([normalizeUrl(siteUrl)]);
    if (isCompetitor && pageLimit === 1) {
        // Lightweight path for comparing many competitors: one page, no crawler instance.
        if (!spendingLimitReached && !isSiteBlocked(robotsGroups, '*').blocked) {
            const r = await fetchPage(siteUrl);
            if (r.ok) {
                pageResults.push(analyzePage(cheerioLoad(r.text), r.url, r.status, r.headers, role, origin, host));
                await chargePage();
            } else {
                log.warning(`Competitor not reachable: ${siteUrl} (HTTP ${r.status || r.error})`);
            }
        }
    } else {
        // A separate, unnamed-per-run queue for each site so sites never share crawl state.
        const queue = await RequestQueue.open(`${role}-${index}-${Date.now()}`);

        const crawler = new CheerioCrawler({
            requestQueue: queue,
            maxConcurrency: 5,
            respectRobotsTxtFile: true,
            requestHandlerTimeoutSecs: 60,
            ignoreHttpErrorStatusCodes: [404, 410, 500, 502, 503],
            async requestHandler({ request, $, response, enqueueLinks }) {
                if (spendingLimitReached) return;
                const url = request.loadedUrl || request.url;
                const status = response.statusCode;
                linkStatus.set(normalizeUrl(request.url), status);
                if (status >= 400) return; // recorded as broken; not audited, not charged

                pageResults.push(analyzePage($, url, status, response.headers, role, origin, host));

                // Pay per event: one charge per audited page. Stops when the user's spending limit is reached.
                if (await chargePage()) {
                    await crawler.autoscaledPool?.abort();
                    return;
                }

                // Cap the crawl at maxPages unique URLs for this site.
                await enqueueLinks({
                    strategy: 'same-hostname',
                    transformRequestFunction: (req) => {
                        const key = normalizeUrl(req.url);
                        if (enqueued.has(key)) return req;
                        if (enqueued.size >= pageLimit) return false;
                        enqueued.add(key);
                        return req;
                    },
                });
            },
            failedRequestHandler({ request }, error) {
                linkStatus.set(normalizeUrl(request.url), 0);
                log.warning(`Failed: ${request.url} — ${error.message}`);
            },
        });

        await crawler.run([siteUrl]);
        await queue.drop().catch(() => {});
    }

    // broken links
    const brokenInternal = [...linkStatus].filter(([, s]) => s >= 400 || s === 0);
    const brokenInternalSet = new Set(brokenInternal.map(([u]) => u));
    const externalBroken = [];
    if (checkExternalLinks && !spendingLimitReached) {
        const externals = [...new Set(pageResults.flatMap((p) => p.externalLinks))].slice(0, 300);
        for (const u of externals) {
            const r = await fetchText(u);
            if (r.status >= 400 || r.status === 0) externalBroken.push({ url: u, status: r.status });
        }
    }
    const externalBrokenSet = new Set(externalBroken.map((b) => b.url));
    for (const p of pageResults) {
        const broken = [...new Set(p.internalLinks.map(normalizeUrl).filter((l) => brokenInternalSet.has(l)))];
        const brokenExt = [...new Set(p.externalLinks.filter((l) => externalBrokenSet.has(l)))];
        const nb = broken.length + brokenExt.length;
        if (nb) {
            p.score = Math.max(0, p.score - Math.min(15, nb * 5));
            p.issues.push(t(`${nb} broken link(s) on this page`, `このページにリンク切れが${nb}件あります`));
            p.codes.push('broken-links');
        }
        p.brokenLinks = [...broken, ...brokenExt];
        delete p.internalLinks;
        delete p.externalLinks;
    }

    // scores
    const n = pageResults.length;
    const share = (fn) => (n ? pageResults.filter(fn).length / n : 0);
    const avg = n ? Math.round(pageResults.reduce((s, p) => s + p.score, 0) / n) : 0;
    const siteScore = Math.max(0, avg - siteIssues.length * 3);

    let aiReadinessScore = 100;
    const aiChecks = [];
    const aiCheck = (ok, points, en, jp) => {
        aiChecks.push({ check: t(en, jp), passed: ok });
        if (!ok) aiReadinessScore -= points;
    };
    aiCheck(!blockedSearchBots.length, Math.min(40, blockedSearchBots.length * 10), 'AI search crawlers are allowed in robots.txt', 'robots.txtでAI検索クローラーを許可している');
    aiCheck(hasLlmsTxt, 15, 'llms.txt is published', 'llms.txtを公開している');
    aiCheck(!hasLlmsTxt || llmsTxtValid, 5, 'llms.txt starts with a "# Site name" heading', 'llms.txtが「# サイト名」で始まっている');
    aiCheck(hasSitemap, 10, 'XML sitemap is available', 'XMLサイトマップがある');
    aiCheck(share((p) => p.structuredDataTypes.length > 0) >= 0.5, 10, 'At least half of pages have structured data (JSON-LD)', '半数以上のページに構造化データがある');
    aiCheck(share((p) => p.metaDescriptionLength > 0) >= 0.8, 10, 'At least 80% of pages have a meta description', '80%以上のページにmeta descriptionがある');
    aiCheck(share((p) => p.textLength < 300) <= 0.3, 5, 'Most pages have enough readable text', 'ほとんどのページに十分な本文がある');
    aiCheck(share((p) => p.noindex) < 0.2, 5, 'Few pages are set to noindex', 'noindexのページが少ない');
    aiReadinessScore = Math.max(0, aiReadinessScore);

    // llms.txt draft
    let llmsTxtDraft = null;
    if (generateLlmsTxt && n && !isCompetitor) {
        const home = pageResults.find((p) => new URL(p.url).pathname === '/') || pageResults[0];
        const name = (home?.siteName || home?.title || host).replace(/\s+/g, ' ').trim();
        const summaryLine = (home?.metaDescription || '').replace(/\s+/g, ' ').trim();
        const sections = new Map();
        for (const p of [...pageResults].sort((a, b) => a.url.localeCompare(b.url))) {
            if (p.noindex || p.status >= 400) continue;
            const seg = new URL(p.url).pathname.split('/').filter(Boolean)[0];
            const key = seg ? decodeURIComponent(seg).replace(/[-_]+/g, ' ') : 'Pages';
            const sec = key.charAt(0).toUpperCase() + key.slice(1);
            if (!sections.has(sec)) sections.set(sec, []);
            const list = sections.get(sec);
            if (list.length < 50) {
                const linkTitle = (p.title || p.url).replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
                const d = p.metaDescription.replace(/\s+/g, ' ').trim();
                list.push(`- [${linkTitle}](${p.url})${d ? `: ${d}` : ''}`);
            }
        }
        const order = [...sections.keys()].sort((a, b) => (a === 'Pages' ? -1 : b === 'Pages' ? 1 : a.localeCompare(b)));
        const out = [`# ${name}`, ''];
        if (summaryLine) out.push(`> ${summaryLine}`, '');
        for (const s of order) out.push(`## ${s}`, '', ...sections.get(s), '');
        llmsTxtDraft = `${out.join('\n').trim()}\n`;
    }

    pageResults.sort((a, b) => a.score - b.score);
    const issueCounts = {};
    for (const p of pageResults) for (const c of p.codes) issueCounts[c] = (issueCounts[c] || 0) + 1;

    const current = {
        checkedAt: new Date().toISOString(),
        siteScore,
        aiReadinessScore,
        hasRobotsTxt,
        hasSitemap,
        hasLlmsTxt,
        blockedSearchBots,
        blockedTrainingBots,
        brokenUrls: brokenInternal.map(([u]) => u),
        pages: Object.fromEntries(pageResults.map((p) => [normalizeUrl(p.url), { score: p.score, codes: p.codes, noindex: p.noindex }])),
    };

    // compare with the previous run of the same site
    const key = stateKey(siteUrl);
    const previous = stateStore && !isCompetitor ? await stateStore.getValue(key) : null;
    const changes = previous ? diff(previous, current) : [];
    const regressions = changes.filter((c) => c.severity === 'regression');
    const improvements = changes.filter((c) => c.severity === 'improvement');
    const changeStatus = !stateStore || isCompetitor ? 'not-monitored'
        : !previous ? 'baseline'
            : regressions.length ? 'regressed'
                : improvements.length ? 'improved' : 'unchanged';

    // per-page change columns for the dataset
    for (const p of pageResults) {
        const prev = previous?.pages?.[normalizeUrl(p.url)];
        p.scoreChange = prev ? p.score - prev.score : null;
        p.newIssues = prev ? p.codes.filter((c) => !prev.codes.includes(c)).map(label) : [];
        p.isNewPage = !!previous && !prev;
    }

    // Save state only when the crawl was complete enough to be a fair baseline.
    if (stateStore && !isCompetitor && n && !spendingLimitReached) await stateStore.setValue(key, current);

    const homePage = pageResults.find((p) => new URL(p.url).pathname === '/') || pageResults.find((p) => normalizeUrl(p.url) === normalizeUrl(siteUrl)) || pageResults[0];
    const home = homePage ? {
        url: homePage.url, title: homePage.title, titleLength: homePage.titleLength,
        metaDescription: homePage.metaDescription, metaDescriptionLength: homePage.metaDescriptionLength,
        h1: homePage.h1Text, h2s: homePage.h2s, textLength: homePage.textLength,
        structuredDataTypes: homePage.structuredDataTypes, hasOpenGraph: homePage.hasOpenGraph,
        hasCanonical: homePage.hasCanonical, htmlLang: homePage.htmlLang, score: homePage.score,
    } : null;
    if (generateFixPrompts && !isCompetitor) {
        for (const p of pageResults) {
            p.fixSnippets = buildSnippets(p, origin);
            p.fixPrompt = p.codes.length ? buildPrompt(p) : null;
        }
    }
    const robotsFix = blockedSearchBots.length ? buildRobotsFix(blockedSearchBots) : null;
    for (const p of pageResults) { delete p.codes; delete p.siteName; delete p.textExcerpt; }

    const summary = {
        site: origin,
        checkedAt: current.checkedAt,
        siteScore,
        aiReadinessScore,
        pagesAudited: n,
        changeStatus,
        previousCheckAt: previous?.checkedAt ?? null,
        siteScoreChange: previous ? siteScore - previous.siteScore : null,
        aiReadinessScoreChange: previous ? aiReadinessScore - previous.aiReadinessScore : null,
        regressions: regressions.length,
        improvements: improvements.length,
        changes,
        siteIssues,
        aiReadinessChecks: aiChecks,
        hasLlmsTxt,
        llmsTxtValid,
        llmsTxtDraftGenerated: !!llmsTxtDraft,
        hasSitemap,
        aiCrawlerAccess,
        blockedAiSearchCrawlers: blockedSearchBots,
        blockedAiTrainingCrawlers: blockedTrainingBots,
        brokenInternalUrls: brokenInternal.map(([url, status]) => ({ url, status })),
        brokenExternalUrls: externalBroken,
        topIssues: Object.entries(issueCounts).sort((a, b) => b[1] - a[1]).slice(0, 10)
            .map(([code, pages]) => ({ issue: label(code), pages })),
        worstPages: pageResults.slice(0, 10).map((p) => ({ url: p.url, score: p.score })),
        role,
        home,
        robotsTxtFix: robotsFix,
    };
    return { summary, pageResults, llmsTxtDraft, host, role };
}

function analyzePage($, url, status, headers, role, origin, host) {
    const issues = [];
    const codes = [];
    let score = 100;
    const add = (code, points, en, jp) => { score -= points; issues.push(t(en, jp)); codes.push(code); };

    const title = $('head > title').first().text().trim();
    const desc = $('meta[name="description"]').attr('content')?.trim() ?? '';
    const h1s = $('h1');
    const canonical = $('link[rel="canonical"]').attr('href');
    const robotsMeta = ($('meta[name="robots"]').attr('content') || '').toLowerCase();
    const robotsHeader = String(headers?.['x-robots-tag'] || '').toLowerCase();
    const noindex = robotsMeta.includes('noindex') || robotsHeader.includes('noindex');
    const lang = $('html').attr('lang');
    const viewport = $('meta[name="viewport"]').length > 0;
    const ogTitle = $('meta[property="og:title"]').length > 0;
    const ogImage = $('meta[property="og:image"]').length > 0;
    const siteName = $('meta[property="og:site_name"]').attr('content')?.trim() || '';
    const schemaTypes = new Set();
    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const collect = (node) => {
                if (!node || typeof node !== 'object') return;
                if (Array.isArray(node)) { node.forEach(collect); return; }
                const tp = node['@type'];
                if (tp) (Array.isArray(tp) ? tp : [tp]).forEach((x) => schemaTypes.add(String(x)));
                if (node['@graph']) collect(node['@graph']);
            };
            collect(JSON.parse($(el).contents().text()));
        } catch { /* invalid JSON-LD is reported as missing types */ }
    });
    const noAltImgs = $('img').filter((_, el) => $(el).attr('alt') === undefined);
    const imgsNoAlt = noAltImgs.length;
    const imagesWithoutAltSrc = noAltImgs.slice(0, 10).map((_, el) => {
        try { return new URL($(el).attr('src') || $(el).attr('data-src') || '', url).href; } catch { return ''; }
    }).get().filter(Boolean);
    const bodyText = $('body').clone().find('script,style,noscript,svg').remove().end()
        .text().replace(/\s+/g, ' ').trim();
    const textLength = bodyText.length;
    const h1Text = h1s.first().text().replace(/\s+/g, ' ').trim();
    const h2s = $('h2').slice(0, 10).map((_, el) => $(el).text().replace(/\s+/g, ' ').trim()).get().filter(Boolean);

    if (!title) add('missing-title', 15, 'Missing <title>', '<title>がありません');
    else if (title.length < 10) add('title-too-short', 5, `Title too short (${title.length} chars)`, `タイトルが短すぎます（${title.length}文字）`);
    else if (title.length > 65) add('title-too-long', 5, `Title too long (${title.length} chars)`, `タイトルが長すぎます（${title.length}文字）`);
    if (!desc) add('missing-meta-description', 10, 'Missing meta description', 'meta descriptionがありません');
    else if (desc.length > 160) add('meta-description-too-long', 3, `Meta description too long (${desc.length} chars)`, `meta descriptionが長すぎます（${desc.length}文字）`);
    if (h1s.length === 0) add('missing-h1', 10, 'Missing H1', 'H1がありません');
    else if (h1s.length > 1) add('multiple-h1', 3, `Multiple H1 tags (${h1s.length})`, `H1が複数あります（${h1s.length}個）`);
    if (!canonical) add('missing-canonical', 5, 'Missing canonical link', 'canonicalタグがありません');
    if (noindex) add('noindex', 20, 'Page is set to noindex', 'noindexが設定されています');
    if (!lang) add('missing-lang', 3, 'Missing <html lang>', '<html lang>がありません');
    if (!viewport) add('missing-viewport', 10, 'Missing mobile viewport meta', 'スマホ用viewport設定がありません');
    if (!ogTitle || !ogImage) add('missing-og', 3, 'Missing Open Graph title/image', 'OGP（og:title / og:image）が不足しています');
    if (!schemaTypes.size) add('no-structured-data', 5, 'No structured data (JSON-LD)', '構造化データ（JSON-LD）がありません');
    if (imgsNoAlt > 0) add('images-without-alt', Math.min(10, imgsNoAlt * 2), `${imgsNoAlt} image(s) without alt text`, `alt属性のない画像が${imgsNoAlt}枚あります`);
    if (textLength < 300) add('thin-content', 5, 'Thin content (very little text)', '本文が非常に少ないページです');

    const outLinks = [];
    $('a[href]').each((_, el) => {
        try {
            const u = new URL($(el).attr('href'), url);
            if (/^https?:$/.test(u.protocol)) { u.hash = ''; outLinks.push(u.href); }
        } catch { /* ignore malformed */ }
    });

    return {
        site: origin,
        url,
        status,
        score: Math.max(0, score),
        title,
        titleLength: title.length,
        metaDescription: desc,
        metaDescriptionLength: desc.length,
        h1Count: h1s.length,
        h1Text,
        h2s,
        imagesWithoutAlt: imgsNoAlt,
        imagesWithoutAltSrc,
        textExcerpt: bodyText.slice(0, 1500),
        hasOpenGraph: ogTitle && ogImage,
        htmlLang: lang || '',
        role,
        hasCanonical: !!canonical,
        noindex,
        structuredDataTypes: [...schemaTypes],
        textLength,
        issues,
        codes,
        siteName,
        internalLinks: outLinks.filter((l) => new URL(l).host === host),
        externalLinks: outLinks.filter((l) => new URL(l).host !== host),
    };
}

// ---------- change detection ----------
function diff(prev, cur) {
    const out = [];
    const add = (severity, type, en, jp, url) => out.push({ severity, type, message: t(en, jp), ...(url ? { url } : {}) });
    const th = Math.max(1, scoreDropThreshold);

    const ds = cur.siteScore - prev.siteScore;
    if (ds <= -th) add('regression', 'site-score-drop', `SEO score dropped ${prev.siteScore} → ${cur.siteScore} (${ds})`, `SEOスコアが下がりました ${prev.siteScore} → ${cur.siteScore}（${ds}）`);
    else if (ds >= th) add('improvement', 'site-score-up', `SEO score improved ${prev.siteScore} → ${cur.siteScore} (+${ds})`, `SEOスコアが上がりました ${prev.siteScore} → ${cur.siteScore}（+${ds}）`);
    const da = cur.aiReadinessScore - prev.aiReadinessScore;
    if (da <= -th) add('regression', 'ai-score-drop', `AI search readiness dropped ${prev.aiReadinessScore} → ${cur.aiReadinessScore} (${da})`, `AI検索対応スコアが下がりました ${prev.aiReadinessScore} → ${cur.aiReadinessScore}（${da}）`);
    else if (da >= th) add('improvement', 'ai-score-up', `AI search readiness improved ${prev.aiReadinessScore} → ${cur.aiReadinessScore} (+${da})`, `AI検索対応スコアが上がりました ${prev.aiReadinessScore} → ${cur.aiReadinessScore}（+${da}）`);

    const newlyBlocked = cur.blockedSearchBots.filter((b) => !prev.blockedSearchBots.includes(b));
    if (newlyBlocked.length) add('regression', 'ai-search-bot-blocked', `AI search crawler newly blocked in robots.txt: ${newlyBlocked.join(', ')}`, `robots.txtでAI検索クローラーが新たにブロックされました: ${newlyBlocked.join(', ')}`);
    const unblocked = prev.blockedSearchBots.filter((b) => !cur.blockedSearchBots.includes(b));
    if (unblocked.length) add('improvement', 'ai-search-bot-allowed', `AI search crawler now allowed: ${unblocked.join(', ')}`, `AI検索クローラーが許可されました: ${unblocked.join(', ')}`);
    const newTraining = cur.blockedTrainingBots.filter((b) => !(prev.blockedTrainingBots || []).includes(b));
    if (newTraining.length) add('info', 'ai-training-bot-blocked', `AI training crawler newly blocked: ${newTraining.join(', ')}`, `AI学習用クローラーが新たにブロックされました: ${newTraining.join(', ')}`);

    const flag = (key, type, lostEn, lostJp, backEn, backJp) => {
        if (prev[key] && !cur[key]) add('regression', `${type}-removed`, lostEn, lostJp);
        else if (!prev[key] && cur[key]) add('improvement', `${type}-added`, backEn, backJp);
    };
    flag('hasRobotsTxt', 'robots-txt', 'robots.txt is no longer reachable', 'robots.txtにアクセスできなくなりました', 'robots.txt is now published', 'robots.txtが公開されました');
    flag('hasSitemap', 'sitemap', 'XML sitemap is no longer reachable', 'XMLサイトマップにアクセスできなくなりました', 'XML sitemap is now published', 'XMLサイトマップが公開されました');
    flag('hasLlmsTxt', 'llms-txt', 'llms.txt is no longer reachable', 'llms.txtにアクセスできなくなりました', 'llms.txt is now published', 'llms.txtが公開されました');

    const prevBroken = new Set(prev.brokenUrls || []);
    const curBroken = new Set(cur.brokenUrls || []);
    for (const u of [...curBroken].filter((x) => !prevBroken.has(x)).slice(0, 50)) add('regression', 'new-broken-link', `New broken URL: ${u}`, `新しいリンク切れ: ${u}`, u);
    const fixed = [...prevBroken].filter((x) => !curBroken.has(x));
    if (fixed.length) add('improvement', 'broken-links-fixed', `${fixed.length} broken URL(s) fixed`, `リンク切れが${fixed.length}件直りました`);

    let pageDrops = 0;
    for (const [u, p] of Object.entries(cur.pages)) {
        const before = prev.pages?.[u];
        if (!before) continue;
        if (p.noindex && !before.noindex) {
            add('regression', 'page-noindex', `Page became noindex (will drop out of Google and AI search): ${u}`, `ページがnoindexになりました（Google・AI検索から消えます）: ${u}`, u);
            continue;
        }
        const d = p.score - before.score;
        if (d <= -th && pageDrops < 50) {
            pageDrops++;
            const added = p.codes.filter((c) => !before.codes.includes(c)).map(label);
            add('regression', 'page-score-drop', `Page score ${before.score} → ${p.score}${added.length ? ` (new: ${added.join(', ')})` : ''}: ${u}`,
                `ページの点数 ${before.score} → ${p.score}${added.length ? `（新しい問題: ${added.join('、')}）` : ''}: ${u}`, u);
        }
    }
    const newPages = Object.keys(cur.pages).filter((u) => !prev.pages?.[u]);
    if (newPages.length) add('info', 'new-pages', `${newPages.length} new page(s) found`, `新しいページが${newPages.length}件見つかりました`);
    return out;
}

// ---------- run all sites ----------
const results = [];
for (const [i, s] of sites.entries()) {
    if (spendingLimitReached) break;
    log.info(`Auditing ${s} (${i + 1}/${sites.length})`);
    results.push(await auditSite(s, i));
}
const competitorResults = [];
if (competitors.length) {
    log.info(`Auditing ${competitors.length} competitor site(s), ${Math.max(1, Math.min(50, Number(pagesPerCompetitor) || 1))} page(s) each`);
    let next = 0;
    const worker = async () => {
        while (next < competitors.length && !spendingLimitReached) {
            const i = next++;
            try {
                const r = await auditSite(competitors[i], i, 'competitor');
                competitorResults[i] = r;
            } catch (e) {
                log.warning(`Competitor failed: ${competitors[i]} — ${e.message}`);
            }
        }
    };
    // Single-page comparisons are light, so several run at once; multi-page crawls run one at a time to stay within memory.
    const parallel = (Number(pagesPerCompetitor) || 1) <= 1 ? 6 : 1;
    await Promise.all(Array.from({ length: Math.min(parallel, competitors.length) }, worker));
}
const compResults = competitorResults.filter(Boolean);

await Actor.pushData([...results, ...compResults].flatMap((r) => r.pageResults));
const summaries = results.map((r) => r.summary);
await Actor.setValue('SUMMARY', summaries.length === 1 ? summaries[0] : { sites: summaries });
await Actor.setValue('CHANGES', summaries.map((s) => ({
    site: s.site,
    changeStatus: s.changeStatus,
    previousCheckAt: s.previousCheckAt,
    siteScore: s.siteScore,
    siteScoreChange: s.siteScoreChange,
    aiReadinessScore: s.aiReadinessScore,
    aiReadinessScoreChange: s.aiReadinessScoreChange,
    changes: s.changes,
})));
const comparison = compResults.length ? buildComparison(results.map((r) => r.summary), compResults.map((r) => r.summary)) : null;
if (comparison) {
    await Actor.setValue('COMPARISON.csv', comparison.csv, { contentType: 'text/csv; charset=utf-8' });
    await Actor.setValue('COMPARISON', { rows: comparison.rows, gaps: comparison.gaps });
}
if (generateFixPrompts && results.length) {
    await Actor.setValue('FIX_PROMPTS.md', buildPromptsFile(results, comparison), { contentType: 'text/markdown; charset=utf-8' });
}
await Actor.setValue('REPORT.html', renderHtml(summaries, results, comparison), { contentType: 'text/html; charset=utf-8' });
for (const [i, r] of results.entries()) {
    if (!r.llmsTxtDraft) continue;
    if (i === 0) await Actor.setValue('llms.txt', r.llmsTxtDraft, { contentType: 'text/plain; charset=utf-8' });
    if (results.length > 1) await Actor.setValue(`llms-${r.host.replace(/[^a-zA-Z0-9.-]+/g, '_')}.txt`, r.llmsTxtDraft, { contentType: 'text/plain; charset=utf-8' });
}

// ---------- alerts ----------
const regressed = summaries.filter((s) => s.changeStatus === 'regressed');
const shouldAlert = alertWebhookUrl && (alertOn === 'always' || (alertOn === 'changes' && summaries.some((s) => s.changes.length)) || (alertOn === 'regressions' && regressed.length));
if (shouldAlert) {
    const env = Actor.getEnv();
    const reportUrl = env.defaultKeyValueStoreId ? `https://api.apify.com/v2/key-value-stores/${env.defaultKeyValueStoreId}/records/REPORT.html` : '';
    const lines = [];
    for (const s of summaries) {
        const head = `${s.site} — SEO ${s.siteScore}${s.siteScoreChange != null ? ` (${s.siteScoreChange >= 0 ? '+' : ''}${s.siteScoreChange})` : ''}, AI ${s.aiReadinessScore}${s.aiReadinessScoreChange != null ? ` (${s.aiReadinessScoreChange >= 0 ? '+' : ''}${s.aiReadinessScoreChange})` : ''}`;
        lines.push(`${s.changeStatus === 'regressed' ? '🔴' : s.changeStatus === 'improved' ? '🟢' : '⚪'} ${head}`);
        for (const c of s.changes.filter((x) => x.severity === 'regression').slice(0, 10)) lines.push(`  • ${c.message}`);
    }
    if (reportUrl) lines.push(t(`Report: ${reportUrl}`, `レポート: ${reportUrl}`));
    const text = `${t('SEO & AI search monitor', 'SEO・AI検索 監視')}: ${regressed.length ? t(`${regressed.length} site(s) regressed`, `${regressed.length}サイトで悪化`) : t('no regressions', '悪化なし')}\n${lines.join('\n')}`;
    try {
        const res = await fetch(alertWebhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // "text" is read by Slack/Make/Zapier/n8n, "content" by Discord; full data for custom handlers.
            body: JSON.stringify({ text, content: text.slice(0, 1900), event: 'seo-ai-monitor', reportUrl, sites: summaries.map((s) => ({ site: s.site, changeStatus: s.changeStatus, siteScore: s.siteScore, siteScoreChange: s.siteScoreChange, aiReadinessScore: s.aiReadinessScore, aiReadinessScoreChange: s.aiReadinessScoreChange, changes: s.changes })) }),
            signal: AbortSignal.timeout(15000),
        });
        log.info(`Alert webhook sent (HTTP ${res.status}).`);
    } catch (e) {
        log.warning(`Alert webhook failed: ${e.message}`);
    }
}

const statusMsg = (comparison ? `${t('Compared with', '比較')} ${compResults.length} ${t('competitors', '競合')} | ` : '') + summaries.map((s) => `${new URL(s.site).host}: SEO ${s.siteScore}, AI ${s.aiReadinessScore}, ${s.changeStatus}${s.regressions ? ` (${s.regressions} regressions)` : ''}`).join(' | ');
log.info(`Done. ${statusMsg}. ${totalCharged} pages charged.`);
await Actor.setStatusMessage(statusMsg.slice(0, 900) || 'Done');

if (failOnRegression && regressed.length) {
    await Actor.fail(t(`Regression detected on ${regressed.length} site(s) — see CHANGES / REPORT.html`, `${regressed.length}サイトで悪化を検知しました（CHANGES / REPORT.html を確認）`));
} else {
    await Actor.exit();
}

// ---------- HTML report ----------
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmtDelta(d) { return d == null ? '' : ` <span class="${d < 0 ? 'bad' : d > 0 ? 'ok' : 'muted'}">(${d > 0 ? '+' : ''}${d})</span>`; }
function renderSite(s, pages) {
    const statusText = {
        baseline: t('First check — saved as the baseline. The next run will show what changed.', '初回チェックです。基準として保存しました。次回から変化を表示します。'),
        regressed: t(`${s.regressions} regression(s) since ${s.previousCheckAt?.slice(0, 10)}`, `${s.previousCheckAt?.slice(0, 10)} から ${s.regressions}件の悪化`),
        improved: t(`Improved since ${s.previousCheckAt?.slice(0, 10)}`, `${s.previousCheckAt?.slice(0, 10)} から改善`),
        unchanged: t(`No significant change since ${s.previousCheckAt?.slice(0, 10)}`, `${s.previousCheckAt?.slice(0, 10)} から大きな変化なし`),
        'not-monitored': t('Change monitoring is off.', '変化の監視はオフです。'),
    }[s.changeStatus];
    const changes = s.changes.map((c) => `<li class="${c.severity === 'regression' ? 'bad' : c.severity === 'improvement' ? 'ok' : 'muted'}">${c.severity === 'regression' ? '▼' : c.severity === 'improvement' ? '▲' : '•'} ${esc(c.message)}</li>`).join('');
    const rows = pages.map((p) => `<tr><td>${p.score}${fmtDelta(p.scoreChange)}</td><td><a href="${esc(p.url)}">${esc(p.url)}</a></td><td>${p.issues.map(esc).join('<br>') || '—'}</td></tr>`).join('');
    const bots = s.aiCrawlerAccess.map((b) => `<tr><td>${esc(b.bot)}</td><td>${esc(b.owner)}</td><td>${b.kind === 'search' ? t('AI search', 'AI検索') : t('Training', '学習')}</td><td class="${b.blocked ? 'bad' : 'ok'}">${b.blocked ? t('Blocked', 'ブロック') : t('Allowed', '許可')}</td></tr>`).join('');
    const checks = s.aiReadinessChecks.map((c) => `<li class="${c.passed ? 'ok' : 'bad'}">${c.passed ? '✓' : '✗'} ${esc(c.check)}</li>`).join('');
    return `<section><h1>${esc(s.site)}</h1>
<div class="scores"><div><div class="score">${s.siteScore}/100${fmtDelta(s.siteScoreChange)}</div><div class="label">${t('SEO score', 'SEOスコア')}</div></div><div><div class="score">${s.aiReadinessScore}/100${fmtDelta(s.aiReadinessScoreChange)}</div><div class="label">${t('AI search readiness', 'AI検索対応スコア')}</div></div></div>
<p class="status ${s.changeStatus}">${esc(statusText)}</p>
${changes ? `<h2>${t('Changes since last check', '前回からの変化')}</h2><ul class="plain">${changes}</ul>` : ''}
<p>${t('Pages audited', '診断ページ数')}: ${s.pagesAudited} / ${t('Broken internal URLs', '内部リンク切れ')}: ${s.brokenInternalUrls.length}${s.llmsTxtDraftGenerated ? ` / ${t('llms.txt draft: see the key-value store', 'llms.txtの下書き: キーバリューストア')}` : ''}</p>
<h2>${t('Site-level issues', 'サイト全体の問題')}</h2><ul>${s.siteIssues.map((i) => `<li>${esc(i)}</li>`).join('') || `<li>${t('None', 'なし')}</li>`}</ul>
<h2>${t('AI search readiness checks', 'AI検索対応チェック')}</h2><ul class="plain">${checks}</ul>
<h2>${t('AI crawler access (robots.txt)', 'AIクローラーのアクセス（robots.txt）')}</h2><table><tr><th>${t('Crawler', 'クローラー')}</th><th>${t('Owner', '提供元')}</th><th>${t('Purpose', '用途')}</th><th>${t('Status', '状態')}</th></tr>${bots}</table>
<h2>${t('Most common issues', 'よくある問題')}</h2><ul>${s.topIssues.map((i) => `<li>${esc(i.issue)} — ${i.pages} ${t('pages', 'ページ')}</li>`).join('') || `<li>${t('None', 'なし')}</li>`}</ul>
<h2>${t('Pages (worst first)', 'ページ別（スコアの低い順）')}</h2><table><tr><th>${t('Score', '点')}</th><th>URL</th><th>${t('Issues', '問題点')}</th></tr>${rows}</table></section>`;
}
function renderHtml(summaries, res, comparison) {
    const overview = summaries.length > 1
        ? `<h1>${t('All sites', '全サイト')}</h1><table><tr><th>${t('Site', 'サイト')}</th><th>SEO</th><th>AI</th><th>${t('Status', '状態')}</th></tr>${summaries.map((s) => `<tr><td>${esc(s.site)}</td><td>${s.siteScore}${fmtDelta(s.siteScoreChange)}</td><td>${s.aiReadinessScore}${fmtDelta(s.aiReadinessScoreChange)}</td><td class="${s.changeStatus === 'regressed' ? 'bad' : s.changeStatus === 'improved' ? 'ok' : 'muted'}">${esc(s.changeStatus)}${s.regressions ? ` (${s.regressions})` : ''}</td></tr>`).join('')}</table>`
        : '';
    return `<!doctype html><html lang="${ja ? 'ja' : 'en'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t('SEO & AI Search Monitor', 'SEO・AI検索 監視レポート')}</title>
<style>body{font-family:system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#222;line-height:1.5}h1{font-size:22px;margin-top:36px}h2{font-size:18px;margin-top:28px}.scores{display:flex;gap:32px;flex-wrap:wrap}.score{font-size:40px;font-weight:700}.score span{font-size:20px}.label{font-size:13px;color:#666}table{border-collapse:collapse;width:100%;font-size:14px}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left;vertical-align:top;word-break:break-word}ul{padding-left:20px}ul.plain{list-style:none;padding-left:0}.ok{color:#1a7f37}.bad{color:#cf222e}.muted{color:#666}.status{padding:8px 12px;border-radius:6px;background:#f3f4f6}.status.regressed{background:#ffebe9}.status.improved{background:#dafbe1}section+section{border-top:2px solid #ddd;margin-top:40px}tr.me{background:#fff8c5}</style>
<p class="muted">${t('SEO & AI Search Readiness Monitor', 'SEO・AI検索対応 監視レポート')} — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</p>
${overview}
${comparison ? renderComparison(comparison) : ''}
${res.map((r) => renderSite(r.summary, r.pageResults)).join('\n')}</html>`;
}

// ---------- fix snippets & improvement prompts ----------
// Ready-to-paste code for problems that have one correct fix, and a prompt for ChatGPT / Claude /
// Gemini for problems that need writing (titles, descriptions, FAQ, alt text). No AI API is used here.
function attr(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function guessLang(p) {
    if (p.htmlLang) return p.htmlLang;
    return /[぀-ヿ一-龯]/.test(`${p.title}${p.textExcerpt}`) ? 'ja' : 'en';
}
function buildSnippets(p, origin) {
    const out = [];
    const codes = new Set(p.codes);
    const isHome = new URL(p.url).pathname === '/';
    if (codes.has('missing-viewport')) out.push({ issue: label('missing-viewport'), where: '<head>', code: '<meta name="viewport" content="width=device-width, initial-scale=1">' });
    if (codes.has('missing-canonical')) out.push({ issue: label('missing-canonical'), where: '<head>', code: `<link rel="canonical" href="${attr(p.url)}">` });
    if (codes.has('missing-lang')) out.push({ issue: label('missing-lang'), where: t('first line of the page', 'ページの先頭'), code: `<html lang="${guessLang(p)}">` });
    if (codes.has('missing-og')) {
        out.push({ issue: label('missing-og'), where: '<head>', code: [
            `<meta property="og:title" content="${attr(p.title || p.h1Text)}">`,
            `<meta property="og:description" content="${attr(p.metaDescription)}">`,
            `<meta property="og:url" content="${attr(p.url)}">`,
            '<meta property="og:type" content="website">',
            `<meta property="og:image" content="${attr(origin)}/og-image.png">`,
        ].join('\n') + `\n<!-- ${t('Replace og-image.png with a real 1200x630 image', 'og-image.png は実際の画像（1200×630）に差し替えてください')} -->` });
    }
    if (codes.has('no-structured-data')) {
        const name = (p.siteName || p.title || new URL(origin).host).trim();
        const data = isHome
            ? { '@context': 'https://schema.org', '@graph': [
                { '@type': 'WebSite', name, url: `${origin}/`, ...(p.metaDescription ? { description: p.metaDescription } : {}) },
                { '@type': 'Organization', name, url: `${origin}/` },
            ] }
            : { '@context': 'https://schema.org', '@type': 'WebPage', name: p.title || p.h1Text, url: p.url, ...(p.metaDescription ? { description: p.metaDescription } : {}) };
        out.push({ issue: label('no-structured-data'), where: '<head>', code: `<script type="application/ld+json">\n${JSON.stringify(data, null, 2)}\n</script>` });
    }
    if (codes.has('noindex')) out.push({ issue: label('noindex'), where: '<head>', code: t('Remove <meta name="robots" content="noindex"> (or the "X-Robots-Tag: noindex" response header) if this page should appear in Google and AI search.', 'このページを検索に出したい場合は <meta name="robots" content="noindex">（またはレスポンスヘッダーの X-Robots-Tag: noindex）を削除してください。') });
    return out;
}
function buildRobotsFix(bots) {
    return `${t('# Add to robots.txt to let AI search engines show your site in their answers', '# AI検索の回答にサイトを表示させるため、robots.txt に追加')}\n${bots.map((b) => `User-agent: ${b}\nAllow: /`).join('\n\n')}\n`;
}
function buildPrompt(p) {
    const codes = new Set(p.codes);
    const lines = [];
    const L = (en, jp) => lines.push(t(en, jp));
    L('You are an expert in SEO and AI search (ChatGPT search, Perplexity, Google AI Overviews). Improve this web page.',
        'あなたはSEOとAI検索（ChatGPT検索・Perplexity・GoogleのAI概要）の専門家です。次のWebページを改善してください。');
    lines.push('', `URL: ${p.url}`);
    L(`Current title (${p.titleLength} chars): ${p.title || '(none)'}`, `現在のタイトル（${p.titleLength}文字）: ${p.title || '（なし）'}`);
    L(`Current meta description (${p.metaDescriptionLength} chars): ${p.metaDescription || '(none)'}`, `現在のmeta description（${p.metaDescriptionLength}文字）: ${p.metaDescription || '（なし）'}`);
    L(`H1: ${p.h1Text || '(none)'}`, `H1: ${p.h1Text || '（なし）'}`);
    if (p.h2s.length) L(`H2 headings: ${p.h2s.join(' | ')}`, `H2見出し: ${p.h2s.join(' | ')}`);
    L(`Structured data: ${p.structuredDataTypes.join(', ') || 'none'}`, `構造化データ: ${p.structuredDataTypes.join(', ') || 'なし'}`);
    lines.push('', t('Problems found by an automated audit:', '自動診断で見つかった問題:'), ...p.issues.map((i) => `- ${i}`));
    if (p.textExcerpt) lines.push('', t('Page text (excerpt):', 'ページ本文（抜粋）:'), '"""', p.textExcerpt, '"""');
    lines.push('', t('Give me the following, ready to paste:', '次のものを、そのまま貼り付けられる形で出してください:'));
    let n = 0;
    const task = (en, jp) => lines.push(`${++n}. ${t(en, jp)}`);
    task('A better <title> tag (50–60 characters) with the main search keyword near the start. Give 3 options.',
        'より良い<title>タグ（全角30字前後）。主要な検索キーワードを前半に入れて3案。');
    task('A meta description (120–155 characters) that makes people want to click. Give 2 options.',
        'クリックしたくなるmeta description（全角80〜120字）を2案。');
    if (codes.has('missing-h1') || codes.has('multiple-h1')) task('One clear H1 for this page.', 'このページにふさわしいH1を1つ。');
    if (codes.has('no-structured-data')) task('A complete JSON-LD block with the schema.org type that fits this page best, filled with real values from the page.',
        'このページに最も合うschema.orgタイプのJSON-LDを、ページの実際の内容で埋めた完成形で。');
    if (codes.has('thin-content')) task('An outline of 3–5 sections to add so the page fully answers the visitor\'s question (heading + 1-line summary each).',
        '訪問者の疑問に十分答えられるよう、追加すべきセクション3〜5個の構成（見出し＋1行の要約）。');
    if (codes.has('images-without-alt') && p.imagesWithoutAltSrc.length) {
        task(`Short, descriptive alt text for these images (guess from the file names and page topic): ${p.imagesWithoutAltSrc.join(' , ')}`,
            `次の画像の短いalt属性（ファイル名とページ内容から推測）: ${p.imagesWithoutAltSrc.join(' , ')}`);
    }
    task('3 questions people ask about this topic, each with a 2–3 sentence answer, for an FAQ section that AI search engines can quote. Include FAQPage JSON-LD.',
        'このテーマでよく聞かれる質問3つと、それぞれ2〜3文の回答（AI検索に引用されやすいFAQ用）。FAQPageのJSON-LDも付けて。');
    lines.push('', t('Write in the same language as the page. Do not invent facts that are not on the page.', 'ページと同じ言語で書いてください。ページにない事実は作らないでください。'));
    return lines.join('\n');
}
function buildPromptsFile(res, comparison) {
    const out = [`# ${t('Fix prompts and code', '改善プロンプトと修正コード')}`, '',
        t('Paste each prompt into ChatGPT, Claude or Gemini. Code blocks can be pasted into your site as they are.', '各プロンプトをChatGPT・Claude・Geminiに貼り付けて使ってください。コードはそのままサイトに貼り付けられます。'), ''];
    for (const r of res) {
        const s = r.summary;
        out.push(`## ${s.site}`, '');
        if (s.robotsTxtFix) out.push(`### robots.txt`, '', '```', s.robotsTxtFix.trim(), '```', '');
        if (comparison && s.home) {
            const top = comparison.rows.filter((x) => x.role === 'competitor' && x.status === 'ok' && x.homeTitle).slice(0, 10);
            if (top.length) {
                out.push(`### ${t('Homepage vs. competitors', 'トップページ × 競合')}`, '', '```', [
                    t('You are an SEO copywriter. Here is my homepage and the homepages of my top competitors.', 'あなたはSEOコピーライターです。私のトップページと、上位の競合サイトのトップページです。'),
                    '', `${t('My site', '自分のサイト')}: ${s.home.url}`, `Title: ${s.home.title}`, `Meta description: ${s.home.metaDescription}`, `H1: ${s.home.h1}`, '',
                    t('Competitors:', '競合:'), ...top.map((c) => `- ${c.site}\n  Title: ${c.homeTitle}\n  Meta description: ${c.homeMetaDescription}\n  H1: ${c.homeH1}`), '',
                    t('1. What do the competitors promise that I don\'t? List the gaps.', '1. 競合が打ち出していて、私が打ち出していないことは？差を箇条書きで。'),
                    t('2. Write 3 new homepage titles and 2 meta descriptions that stand out from these competitors.', '2. 競合と差がつく、新しいトップページのタイトル3案とmeta description2案を。'),
                    t('3. Suggest a new H1 and 3 H2 sections for my homepage.', '3. トップページの新しいH1と、H2セクション3つを提案して。'),
                ].join('\n'), '```', '');
            }
        }
        const pages = r.pageResults.filter((p) => p.fixPrompt || p.fixSnippets?.length).slice(0, 30);
        for (const p of pages) {
            out.push(`### ${p.url} (${t('score', 'スコア')} ${p.score})`, '');
            for (const sn of p.fixSnippets || []) out.push(`**${sn.issue}** — ${t('paste into', '貼る場所')} ${sn.where}`, '', '```html', sn.code, '```', '');
            if (p.fixPrompt) out.push(`**${t('Prompt', 'プロンプト')}**`, '', '```', p.fixPrompt, '```', '');
        }
    }
    return out.join('\n');
}

// ---------- competitor comparison ----------
function csvCell(v) {
    const s = Array.isArray(v) ? v.join(' | ') : v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function buildComparison(own, comps) {
    const all = [...own, ...comps];
    const row = (s) => ({
        role: s.role === 'competitor' ? 'competitor' : 'you',
        site: s.site,
        status: s.pagesAudited > 0 ? 'ok' : 'unreachable (blocked or down)',
        seoScore: s.pagesAudited > 0 ? s.siteScore : null,
        aiReadinessScore: s.pagesAudited > 0 ? s.aiReadinessScore : null,
        pagesAudited: s.pagesAudited,
        homeTitle: s.home?.title ?? '',
        homeTitleLength: s.home?.titleLength ?? 0,
        homeMetaDescription: s.home?.metaDescription ?? '',
        homeMetaDescriptionLength: s.home?.metaDescriptionLength ?? 0,
        homeH1: s.home?.h1 ?? '',
        homeH2s: s.home?.h2s ?? [],
        homeTextLength: s.home?.textLength ?? 0,
        structuredDataTypes: s.home?.structuredDataTypes ?? [],
        hasOpenGraph: !!s.home?.hasOpenGraph,
        hasCanonical: !!s.home?.hasCanonical,
        hasLlmsTxt: s.hasLlmsTxt,
        hasSitemap: s.hasSitemap,
        blockedAiSearchCrawlers: s.blockedAiSearchCrawlers,
        brokenInternalUrls: s.brokenInternalUrls.length,
        topIssues: s.topIssues.slice(0, 5).map((i) => i.issue),
    });
    const okRows = all.filter((s) => s.pagesAudited > 0).map(row).sort((a, b) => b.seoScore - a.seoScore || b.aiReadinessScore - a.aiReadinessScore);
    okRows.forEach((r, i) => { r.rank = i + 1; });
    const failed = all.filter((s) => !(s.pagesAudited > 0)).map(row);
    failed.forEach((r) => { r.rank = null; });
    const rows = [...okRows, ...failed];
    const cols = ['rank', 'role', 'site', 'status', 'seoScore', 'aiReadinessScore', 'pagesAudited', 'homeTitle', 'homeTitleLength', 'homeMetaDescription', 'homeMetaDescriptionLength', 'homeH1', 'homeH2s', 'homeTextLength', 'structuredDataTypes', 'hasOpenGraph', 'hasCanonical', 'hasLlmsTxt', 'hasSitemap', 'blockedAiSearchCrawlers', 'brokenInternalUrls', 'topIssues'];
    const csv = `﻿${cols.join(',')}\n${rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')).join('\n')}\n`;

    // What most competitors have that you don't
    const gaps = [];
    const compRows = okRows.filter((r) => r.role === 'competitor');
    const N = compRows.length;
    for (const me of okRows.filter((r) => r.role === 'you')) {
        const check = (has, en, jp) => {
            const k = compRows.filter(has).length;
            if (!has(me) && k > 0) gaps.push({ site: me.site, competitorsWithIt: k, competitors: N, message: t(`${k} of ${N} competitors ${en} — you don't`, `競合${N}社中${k}社が${jp}。あなたのサイトはまだです`) });
        };
        check((r) => r.hasLlmsTxt, 'publish llms.txt', 'llms.txtを公開しています');
        check((r) => r.hasSitemap, 'have an XML sitemap', 'XMLサイトマップがあります');
        check((r) => r.structuredDataTypes.length > 0, 'use structured data on the homepage', 'トップページに構造化データを入れています');
        check((r) => r.hasOpenGraph, 'have Open Graph tags on the homepage', 'トップページにOGPを設定しています');
        check((r) => r.hasCanonical, 'set a canonical link on the homepage', 'トップページにcanonicalを設定しています');
        check((r) => r.homeMetaDescriptionLength > 0, 'have a homepage meta description', 'トップページにmeta descriptionがあります');
        check((r) => r.blockedAiSearchCrawlers.length === 0, 'allow AI search crawlers', 'AI検索クローラーを許可しています');
        const avgText = N ? Math.round(compRows.reduce((a, r) => a + r.homeTextLength, 0) / N) : 0;
        if (N && me.homeTextLength < avgText * 0.5) {
            gaps.push({ site: me.site, message: t(`Your homepage has ${me.homeTextLength} characters of text; competitors average ${avgText}`, `トップページの本文が${me.homeTextLength}文字。競合の平均は${avgText}文字です`) });
        }
        gaps.push({ site: me.site, message: t(`You rank #${me.rank} of ${okRows.length} on SEO score`, `SEOスコアは${okRows.length}サイト中${me.rank}位です`) });
    }
    if (failed.length) {
        gaps.push({ message: t(`${failed.length} competitor site(s) could not be audited (they block automated visits or were down)`, `${failed.length}件の競合サイトは診断できませんでした（自動アクセスをブロックしているか、表示できませんでした）`) });
    }
    return { rows, gaps, csv };
}
function renderComparison(c) {
    const rows = c.rows.map((r) => `<tr class="${r.role === 'you' ? 'me' : ''}"><td>${r.rank ?? '—'}</td><td>${esc(r.site)}${r.role === 'you' ? ` <b>(${t('you', 'あなた')})</b>` : ''}</td><td>${r.seoScore ?? '—'}</td><td>${r.aiReadinessScore ?? '—'}</td><td>${r.hasLlmsTxt ? '✓' : '—'}</td><td>${r.structuredDataTypes.length ? '✓' : '—'}</td><td>${esc(r.homeTitle)}</td></tr>`).join('');
    const gaps = c.gaps.map((g) => `<li>${esc(g.message)}</li>`).join('');
    return `<section><h1>${t('You vs. competitors', '競合との比較')}</h1>
${gaps ? `<ul>${gaps}</ul>` : ''}
<p class="muted">${t('Full table: COMPARISON.csv in the key-value store (opens in Excel / Google Sheets).', '全項目の表は、キーバリューストアの COMPARISON.csv（Excel・Googleスプレッドシートで開けます）。')}</p>
<table><tr><th>#</th><th>${t('Site', 'サイト')}</th><th>SEO</th><th>AI</th><th>llms.txt</th><th>${t('Schema', '構造化')}</th><th>${t('Homepage title', 'トップのタイトル')}</th></tr>${rows}</table></section>`;
}
