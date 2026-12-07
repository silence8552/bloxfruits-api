const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const puppeteer = require('puppeteer');

const listUrl = 'https://bloxfruitsvalues.com/value-list';

function findValueList(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.items) && typeof value.place?.more === 'boolean') return value;

    for (const child of Object.values(value)) {
        const list = findValueList(child);
        if (list) return list;
    }
}

function readValueList(html, pageNumber) {
    const count = html.match(/data-testid="result-count"[^>]*>\s*([\d,]+)\s+items?\b/);
    const total = Number(count?.[1].replaceAll(',', ''));

    // Next.js splits the list data across script tags. Reassemble the chunks before reading JSON.
    const chunks = [];
    for (const [, payload] of html.matchAll(/<script>self\.__next_f\.push\((\[[^<]*\])\)<\/script>/g)) {
        const [type, data] = JSON.parse(payload);
        if (type === 1) chunks.push(data);
    }

    for (const row of chunks.join('').split('\n')) {
        const match = row.match(/^[\da-f]+:([\[{].*)$/);
        if (!match || !row.includes('"items":') || !row.includes('"place":')) continue;

        const list = findValueList(JSON.parse(match[1]));
        if (list?.place.page === pageNumber && list.items.length > 0 && total >= list.items.length) {
            return { items: list.items, more: list.place.more, total };
        }
    }

    throw new Error(`No complete value list found in the response for page ${pageNumber}`);
}

async function loadPage(page, pageNumber) {
    const url = new URL(listUrl);
    if (pageNumber > 1) url.searchParams.set('page', pageNumber);

    for (let attempt = 1; ; attempt++) {
        try {
            const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
            if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? 'response missing'}`);
            return readValueList(await response.text(), pageNumber);
        } catch (error) {
            if (attempt === 3) throw new Error(`Could not load value-list page ${pageNumber}`, { cause: error });
            console.warn(`Page ${pageNumber}, attempt ${attempt} failed (${error.message}). Retrying.`);
            await delay(1000 * attempt);
        }
    }
}

function formatValuation(name, item) {
    const { value, demand, trend, unpriced } = item;
    const hasDemand = Number.isInteger(demand) && demand >= 0 && demand <= 10;
    const hasValue = typeof value === 'string' && value.trim().length > 0;
    if ((!hasValue && !unpriced) || (!hasDemand && !unpriced) || (!trend?.text && !unpriced)) {
        throw new Error(`Incomplete valuation for ${name}`);
    }

    const displayValue = hasValue ? value.trim() : 'N/A';
    return {
        Value: unpriced || /^not known$/i.test(displayValue) ? 'N/A' : displayValue,
        Demand: hasDemand ? `${demand}/10` : 'N/A',
        Trend: trend?.text ?? 'N/A'
    };
}

async function scrapeValues(page) {
    const base = new Map();
    const permanent = new Map();
    let total;

    for (let pageNumber = 1; ; pageNumber++) {
        const list = await loadPage(page, pageNumber);
        total ??= list.total;
        if (list.total !== total) throw new Error('The source item count changed during pagination');

        for (const item of list.items) {
            const name = item.name;
            if (typeof name !== 'string' || !name.trim() || base.has(name)) {
                throw new Error(`Missing or duplicate item name on page ${pageNumber}: ${name}`);
            }
            base.set(name, formatValuation(name, item));

            const permanentName = `Permanent ${name}`;
            const variant = item.faces?.Permanent;
            if (variant) {
                permanent.set(permanentName, formatValuation(permanentName, variant));
            } else if (item.toggles?.some(toggle => toggle.choices?.some(choice => choice?.value === 'Permanent' && choice.unvalued))) {
                permanent.set(permanentName, formatValuation(permanentName, { unpriced: true }));
            }
        }

        console.log(`Read page ${pageNumber} (${base.size}/${total} items).`);
        if (!list.more) break;
        if (base.size >= total) throw new Error('The source advertised an extra page after all items were read');
    }

    if (base.size !== total || permanent.size === 0 || [...permanent.keys()].some(name => base.has(name))) {
        throw new Error(`Unexpected item counts (${base.size}/${total} base, ${permanent.size} permanent)`);
    }

    return Object.fromEntries([...base, ...permanent]);
}

async function main() {
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let values;
    try {
        const page = await browser.newPage();
        // The server response contains the values, including permanent variants.
        await page.setJavaScriptEnabled(false);
        values = await scrapeValues(page);
    } finally {
        await browser.close();
    }

    const staged = `values.json.${process.pid}.tmp`;
    try {
        fs.writeFileSync(staged, JSON.stringify(values, null, 2));
        fs.renameSync(staged, 'values.json');
    } finally {
        fs.rmSync(staged, { force: true });
    }
    console.log(`Updated values.json with ${Object.keys(values).length} entries.`);
}

main().catch(error => {
    console.error('Scraper execution failed:', error);
    process.exitCode = 1;
});
