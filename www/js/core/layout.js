import { resolveGlyph } from "../fonts/fonts.js";
import { parseMarkup } from "./markup.js";
import { hyphenPoints } from "./hyphen.js";
import { rng } from "./rng.js";
import { connector, strokeTangent, trimEnd, trimStart } from "./cursive.js";
const SCRIPT_SCALE = 0.62;
/** Базовые линии всех строк страницы. */
export function pageBaselines(paper, capMm, descMm, gridOrigin) {
    let step;
    let origin;
    if (paper.template === 'grid') {
        step = Math.max(1, paper.cell * Math.max(1, paper.gridLineCells));
        origin = gridOrigin ? gridOrigin[1] : 0;
    }
    else if (paper.template === 'ruled') {
        step = Math.max(2, paper.rulePitch);
        origin = gridOrigin ? gridOrigin[1] : 0;
    }
    else {
        step = Math.max(1, paper.blankLineStep);
        origin = paper.marginTop + capMm;
    }
    const minFirst = paper.marginTop + capMm * 0.9;
    let b = origin + Math.ceil((minFirst - origin) / step - 1e-9) * step;
    const out = [];
    const maxB = paper.height - paper.marginBottom - descMm * 0.3;
    while (b <= maxB + 1e-9 && out.length < 500) {
        out.push(b);
        b += step;
    }
    return out;
}
export function layoutText(inp) {
    const { font, typo, paper } = inp;
    const s = typo.xHeight / font.xHeight;
    const capMm = font.capHeight * s;
    const descMm = font.descender * s;
    // у импортированных шрифтов собственный интервал 0 — тогда регулятор работает от 30 % x-высоты
    const letterGap = (font.letterSpacing + (typo.letterSpacing - 1) * (font.letterSpacing || font.xHeight * 0.3)) * s;
    const spaceW = font.wordSpacing * s * typo.wordSpacing;
    const live = Math.max(0, Math.min(10, typo.liveliness)) / 10;
    const r = rng(typo.seed);
    const missing = new Set();
    let charCount = 0;
    const lastVariant = new Map();
    const slantK = Math.tan((typo.slant * Math.PI) / 180);
    const cursive = typo.cursive !== false;
    const joinTrim = typo.xHeight * 0.18;
    const joinProbe = Math.max(0.2, typo.xHeight * 0.12);
    const trace = inp.trace ? { glyphs: [], runs: [] } : undefined;
    // --- формулы: дробь столбиком и корень с чертой (размеры в мм при масштабе sc) ---
    const FRAC_SCALE = 0.8;
    const fracPad = (sc) => typo.xHeight * 0.18 * sc;
    const rootW = (sc) => typo.xHeight * 0.9 * sc;
    const runWidth = (items, sc) => items.reduce((a, it) => a + (it.ch === ' ' && !it.script ? spaceW * 0.6 * sc : itemWidth(it, sc)), 0);
    /** высота над базовой линией и глубина под ней, мм */
    const runExtent = (items, sc) => {
        let up = typo.xHeight * sc, down = 0;
        for (const it of items) {
            const [u, d] = itemExtent(it, sc);
            up = Math.max(up, u);
            down = Math.max(down, d);
        }
        return [up, down];
    };
    const fracAxis = (sc) => typo.xHeight * 0.5 * sc;
    function itemExtent(it, sc) {
        if (it.frac) {
            const fs = sc * FRAC_SCALE;
            const [nu] = runExtent(it.frac.num, fs);
            const [du, dd] = runExtent(it.frac.den, fs);
            const gap = typo.xHeight * 0.32 * sc;
            return [fracAxis(sc) + gap + nu, -fracAxis(sc) + gap + du + dd];
        }
        if (it.sqrt) {
            const [u, d] = runExtent(it.sqrt, sc);
            return [u + typo.xHeight * 0.35 * sc, d];
        }
        const k = it.script ? SCRIPT_SCALE : 1;
        const up = (it.script === 1 ? typo.xHeight * 0.55 : 0) + capMm * k;
        return [up * sc, (it.script === -1 ? typo.xHeight * 0.3 + descMm * 0.4 * k : descMm * 0.4) * sc];
    }
    function itemWidth(it, sc) {
        if (it.frac) {
            const fs = sc * FRAC_SCALE;
            return Math.max(runWidth(it.frac.num, fs), runWidth(it.frac.den, fs)) + fracPad(sc) * 2 + letterGap * sc;
        }
        if (it.sqrt)
            return rootW(sc) + runWidth(it.sqrt, sc) + typo.xHeight * 0.25 * sc + letterGap * sc;
        return charWidth(it) * sc;
    }
    const charWidth = (it) => {
        if (it.frac || it.sqrt)
            return itemWidth(it, 1);
        const g = resolveGlyph(font, it.ch);
        if (g.missing)
            missing.add(it.ch);
        const sc = it.script ? SCRIPT_SCALE : 1;
        return (g.glyph.w * g.k * s + letterGap) * sc;
    };
    const hyphenItem = (u) => {
        const item = { ch: '-', script: 0, underline: u };
        return { item, w: charWidth(item) };
    };
    const baselines = pageBaselines(paper, capMm, descMm, inp.gridOrigin);
    const pages = [];
    const marginsFor = (pi) => {
        // разворот: страницы идут не одна за другой по листам, а по половинам одного листа —
        // чётная слева, нечётная справа, поля у правой половины зеркальные (красная линия снаружи)
        if (paper.spread) {
            const half = paper.width / 2;
            // широкое поле (с красной линией) — у внешнего края разворота, как в тетради
            const wide = Math.max(paper.marginLeft, paper.marginRight);
            const narrow = Math.min(paper.marginLeft, paper.marginRight);
            return pi % 2 === 1
                ? { left: half + narrow, right: paper.width - wide, mirrored: paper.marginLeft > paper.marginRight }
                : { left: wide, right: half - narrow, mirrored: paper.marginLeft < paper.marginRight };
        }
        // чередование: по умолчанию первая страница правая, но тетрадь могли начать и с левой
        const altLeft = paper.leftFirst ? pi % 2 === 0 : pi % 2 === 1;
        const mirrored = paper.side === 'left' || (paper.side === 'alternate' && altLeft);
        return mirrored
            ? { left: paper.marginRight, right: paper.width - paper.marginLeft, mirrored }
            : { left: paper.marginLeft, right: paper.width - paper.marginRight, mirrored };
    };
    let page = null;
    let slot = 0;
    // глубина последней строки под базовой линией (для строк с дробями) и её номер
    let prevDown = 0;
    let prevSlot = -10;
    const newPage = () => {
        const m = marginsFor(pages.length);
        page = { index: pages.length, strokes: [], usedLines: 0, totalLines: baselines.length, mirrored: m.mirrored, baselines, images: [] };
        pages.push(page);
        slot = pages.length === 1 ? Math.max(0, Math.min(baselines.length - 1, paper.startLine - 1)) : 0;
        page.usedLines = slot;
    };
    const takeSlot = () => {
        if (!page || slot >= baselines.length)
            newPage();
        const res = { page: page, slot };
        slot++;
        page.usedLines = slot;
        return res;
    };
    if (!baselines.length)
        return { pages: [], missingChars: [], chars: 0 };
    const paragraphs = parseMarkup(inp.text);
    for (let pi = 0; pi < paragraphs.length; pi++) {
        const para = paragraphs[pi];
        if (para.kind === 'row') {
            const rows = [];
            while (pi < paragraphs.length && paragraphs[pi].kind === 'row')
                rows.push(paragraphs[pi++].cells);
            pi--;
            placeTable(rows);
            continue;
        }
        if (para.kind === 'page') {
            if (page)
                slot = baselines.length; // следующая строка начнёт новую страницу
            continue;
        }
        if (para.kind === 'blank') {
            // «Пустая строка между абзацами» выключена — абзацы идут подряд, страниц уходит меньше
            if (typo.paraGap !== false)
                takeSlot();
            continue;
        }
        if (para.kind === 'image') {
            placeImage(para.id, para.width, inp.pencilImages && para.tool === 'pen' ? 'pencil' : para.tool);
            continue;
        }
        // слова
        const words = [];
        let cur = [];
        for (const it of para.chars) {
            if (it.ch === ' ' && it.script === 0) {
                if (cur.length)
                    words.push(cur);
                cur = [];
            }
            else {
                cur.push({ item: it, w: charWidth(it) });
                charCount++;
            }
        }
        if (cur.length)
            words.push(cur);
        if (!words.length) {
            takeSlot();
            continue;
        }
        // разбиение на строки (ширина берётся по первой странице — поля симметричны по ширине)
        const m0 = marginsFor(pages.length ? pages.length - 1 : 0);
        // наклонённые буквы выступают вправо на высоту прописной × tg(наклона)
        const slantPad = Math.max(0, capMm * slantK);
        const full = m0.right - m0.left - slantPad;
        const lines = [];
        let line = { words: [], heading: para.heading, firstOfPara: true, lastOfPara: false };
        let lineW = 0;
        const avail = () => full - (line.firstOfPara && !para.heading ? typo.indent : 0);
        const pushLine = () => {
            lines.push(line);
            line = { words: [], heading: para.heading, firstOfPara: false, lastOfPara: false };
            lineW = 0;
        };
        const wordW = (w) => w.reduce((a, c) => a + c.w, 0);
        const queue = [...words];
        while (queue.length) {
            const w = queue.shift();
            const ww = wordW(w);
            const need = (line.words.length ? spaceW : 0) + ww;
            if (lineW + need <= avail() + 1e-6) {
                line.words.push(w);
                lineW += need;
                continue;
            }
            // перенос по слогам
            if (typo.hyphenate && w.length >= 4) {
                const text = w.map((c) => c.item.ch).join('');
                const pts = hyphenPoints(text).reverse();
                let done = false;
                for (const p of pts) {
                    const head = w.slice(0, p);
                    const hy = hyphenItem(head[head.length - 1].item.underline);
                    const hw = wordW(head) + hy.w + (line.words.length ? spaceW : 0);
                    if (lineW + hw <= avail() + 1e-6) {
                        line.words.push([...head, hy]);
                        lineW += hw;
                        pushLine();
                        queue.unshift(w.slice(p));
                        done = true;
                        break;
                    }
                }
                if (done)
                    continue;
            }
            if (line.words.length) {
                pushLine();
                queue.unshift(w);
                continue;
            }
            // слово длиннее строки — режем по символам
            let acc = 0;
            let cut = 0;
            while (cut < w.length && acc + w[cut].w <= avail())
                acc += w[cut++].w;
            cut = Math.max(1, cut);
            line.words.push(w.slice(0, cut));
            lineW = acc;
            pushLine();
            if (cut < w.length)
                queue.unshift(w.slice(cut));
        }
        if (line.words.length)
            lines.push(line);
        if (lines.length)
            lines[lines.length - 1].lastOfPara = true;
        // размещение; строке с дробями нужно больше места по высоте — если она заденет соседнюю, пропускаем строку
        const pitch = baselines.length > 1 ? baselines[1] - baselines[0] : 10;
        for (const lb of lines) {
            const [up, down] = runExtent(lb.words.flat().map((c) => c.item), 1);
            if (up > capMm + 0.3 || prevDown > descMm * 0.4 + 0.3) {
                if (page && slot > 0 && slot < baselines.length && prevSlot === slot - 1 && prevDown + up > pitch - 0.4)
                    takeSlot();
            }
            const { page: pg, slot: sl } = takeSlot();
            prevDown = down;
            prevSlot = sl;
            const m = marginsFor(pg.index);
            const width = m.right - m.left - Math.max(0, capMm * slantK);
            const indent = lb.firstOfPara && !lb.heading ? typo.indent : 0;
            const natural = lb.words.reduce((a, w) => a + wordW(w), 0) + spaceW * Math.max(0, lb.words.length - 1);
            let x = m.left + indent;
            let gap = spaceW;
            if (lb.heading)
                x = m.left + Math.max(0, (width - natural) / 2);
            else if (typo.align === 'justify' && !lb.lastOfPara && lb.words.length > 1) {
                const g = spaceW + (width - indent - natural) / (lb.words.length - 1);
                if (g <= spaceW * 3.5)
                    gap = g;
            }
            renderLine(pg, sl, x, gap, lb.words);
        }
    }
    function toWords(items) {
        const words = [];
        let cur = [];
        for (const it of items) {
            if (it.ch === ' ' && it.script === 0) {
                if (cur.length)
                    words.push(cur);
                cur = [];
            }
            else {
                cur.push({ item: it, w: charWidth(it) });
                charCount++;
            }
        }
        if (cur.length)
            words.push(cur);
        return words;
    }
    /** Жадная разбивка слов ячейки на строки; слишком длинное слово режется по буквам. */
    function breakWords(words, width) {
        const out = [];
        let line = [];
        let lw = 0;
        const ww = (w) => w.reduce((a, c) => a + c.w, 0);
        const queue = [...words];
        while (queue.length) {
            const w = queue.shift();
            const need = (line.length ? spaceW : 0) + ww(w);
            if (lw + need <= width + 1e-6) {
                line.push(w);
                lw += need;
                continue;
            }
            if (line.length) {
                out.push(line);
                line = [];
                lw = 0;
                queue.unshift(w);
                continue;
            }
            let acc = 0, cut = 0;
            while (cut < w.length && acc + w[cut].w <= width)
                acc += w[cut++].w;
            cut = Math.max(1, cut);
            out.push([w.slice(0, cut)]);
            if (cut < w.length)
                queue.unshift(w.slice(cut));
        }
        if (line.length)
            out.push(line);
        return out.length ? out : [[]];
    }
    /** Линия от руки: чуть неровная, как по линейке без линейки. */
    function handLine(pg, x0, y0, x1, y1) {
        const len = Math.hypot(x1 - x0, y1 - y0);
        const n = Math.max(2, Math.ceil(len / 6));
        const wob = 0.12 * live;
        const ph = r.next() * Math.PI * 2;
        const pts = [];
        for (let i = 0; i <= n; i++) {
            const t = i / n;
            const off = wob * Math.sin(t * Math.PI * 2 * Math.max(1, len / 60) + ph) * Math.sin(t * Math.PI);
            pts.push(x0 + (x1 - x0) * t - ((y1 - y0) / (len || 1)) * off, y0 + (y1 - y0) * t + ((x1 - x0) / (len || 1)) * off);
        }
        pg.strokes.push({ pts, line: 0 });
    }
    /** Таблица на всю ширину строки: рамка от руки, текст в ячейках переносится, ряды не разрываются между страницами. */
    function placeTable(rows) {
        const step = baselines.length > 1 ? baselines[1] - baselines[0] : Math.max(capMm * 2, 5);
        const nCol = Math.max(...rows.map((r) => r.length));
        const cellWords = rows.map((r) => Array.from({ length: nCol }, (_, j) => toWords(r[j] ?? [])));
        const pad = Math.max(1, typo.xHeight * 0.5);
        const m0 = marginsFor(page ? page.index : 0);
        const full = m0.right - m0.left;
        // ширина колонки — по самому длинному тексту, но узкие не меньше 12 % и широкие делят остаток
        const nat = Array.from({ length: nCol }, (_, j) => Math.max(...cellWords.map((cw) => cw[j].reduce((a, w) => a + w.reduce((b, c) => b + c.w, 0), 0) + spaceW * Math.max(0, cw[j].length - 1))) + pad * 2);
        // колонка не уже самого длинного слова в ней — иначе слова рвутся по буквам
        const longest = Array.from({ length: nCol }, (_, j) => Math.max(0, ...cellWords.flatMap((cw) => cw[j].map((w) => w.reduce((b, c) => b + c.w, 0)))));
        const minW = longest.map((l) => Math.min(full * 0.45, Math.max(full * 0.12, l + pad * 2)));
        let widths = nat.map((w, j) => Math.max(minW[j], w));
        const sum = widths.reduce((a, b) => a + b, 0);
        if (sum > full) {
            // ужимаем только широкие колонки
            // ужимаем до длинного слова: сначала самые широкие колонки, пропорционально запасу
            const slack = widths.map((w, j) => w - minW[j]);
            const totalSlack = slack.reduce((a, b) => a + b, 0);
            const over = sum - full;
            widths = widths.map((w, j) => (totalSlack > 0 ? w - (over * slack[j]) / totalSlack : (w * full) / sum));
        }
        else
            widths = widths.map((w) => (w * full) / sum);
        const top = (sl) => baselines[sl] - step * 0.72;
        let first = true;
        for (const cw of cellWords) {
            const lines = cw.map((words, j) => breakWords(words, widths[j] - pad * 2));
            const need = Math.max(1, ...lines.map((l) => l.length));
            if (!page || slot + need > baselines.length) {
                newPage();
                first = true;
            }
            const pg = page;
            const m = marginsFor(pg.index);
            const y0 = top(slot);
            const y1 = top(slot) + need * step;
            if (first)
                handLine(pg, m.left, y0, m.left + full, y0);
            first = false;
            let x = m.left;
            for (let j = 0; j < nCol; j++) {
                lines[j].forEach((ln, k) => { if (ln.length)
                    renderLine(pg, slot + k, x + pad, spaceW, ln); });
                x += widths[j];
            }
            handLine(pg, m.left, y1, m.left + full, y1);
            x = m.left;
            for (let j = 0; j <= nCol; j++) {
                handLine(pg, x, y0, x, y1);
                x += widths[j] ?? 0;
            }
            slot += need;
            pg.usedLines = slot;
        }
    }
    /** Рисунок на всю ширину строки: занимает целые строки страницы, не помещается — переходит на следующую. */
    function placeImage(id, frac, tool) {
        const d = inp.images?.[id];
        const aspect = d?.aspect ?? 0.6;
        const step = baselines.length > 1 ? baselines[1] - baselines[0] : Math.max(capMm * 2, 5);
        const m0 = marginsFor(page ? page.index : 0);
        const full = m0.right - m0.left;
        let w = full * frac;
        let h = w * aspect;
        const pageH = step * baselines.length;
        if (h > pageH * 0.92) {
            h = pageH * 0.92;
            w = h / aspect;
        }
        const lines = Math.max(1, Math.ceil(h / step + 0.4));
        if (!page || slot + lines > baselines.length)
            newPage();
        const pg = page;
        const m = marginsFor(pg.index);
        const top = baselines[slot] - step + (lines * step - h) / 2;
        const left = m.left + (m.right - m.left - w) / 2;
        if (d && tool !== 'space') {
            for (const p of d.paths) {
                const pts = new Array(p.length);
                for (let i = 0; i < p.length; i += 2) {
                    pts[i] = left + p[i] * w;
                    pts[i + 1] = top + p[i + 1] * w;
                }
                pg.strokes.push(tool === 'pencil' ? { pts, line: 0, tool: 'pencil' } : { pts, line: 0 });
            }
        }
        pg.images.push({ id, u: left, v: top, w, h, tool });
        slot += lines;
        pg.usedLines = slot;
    }
    function renderLine(pg, sl, x0, gap, words) {
        const baseline = baselines[sl];
        const lineNo = sl + 1;
        // дрейф строки
        const amp = 0.45 * live;
        const phase = r.next() * Math.PI * 2;
        const lambda = r.range(60, 130);
        const tilt = r.sym() * 0.022 * live;
        // вся строка садится чуть выше или ниже линейки и целиком немного крупнее или мельче
        const lineDy = r.sym() * 0.55 * live;
        const lineScale = 1 + r.sym() * 0.05 * live;
        const drift = (u) => lineDy + amp * Math.sin(((u - x0) / lambda) * Math.PI * 2 + phase) + tilt * (u - x0);
        // рука «плывёт»: от слова к слову чуть меняются наклон, размер и высота букв,
        // иначе страница выглядит набранной шрифтом, а не написанной
        const wander = (prev, center, amp) => prev + ((center + r.sym() * amp - prev) * 0.55);
        let mood = { slant: r.sym() * 0.26 * live, scale: lineScale, dy: r.sym() * 0.9 * live };
        const nextMood = () => {
            mood = {
                slant: wander(mood.slant, 0, 0.26 * live),
                scale: wander(mood.scale, lineScale, 0.09 * live),
                dy: wander(mood.dy, 0, 0.9 * live),
            };
        };
        // строки начинаются не по линейке
        let x = x0 + Math.abs(r.sym()) * 1.2 * live;
        // межбуквенное расстояние гуляет, но накопленный сдвиг держим в пределах 1 мм,
        // иначе строка уедет за поле
        let advSum = 0;
        const adv = () => {
            const d = Math.max(-1 - advSum, Math.min(1 - advSum, r.sym() * 0.22 * live));
            advSum += d;
            return d;
        };
        let ulStart = null;
        const ulY = baseline + Math.max(descMm * 0.35, 0.5);
        const flushUnderline = (xEnd) => {
            if (ulStart === null)
                return;
            const pts = [];
            const n = Math.max(2, Math.ceil((xEnd - ulStart) / 5));
            for (let i = 0; i <= n; i++) {
                const u = ulStart + ((xEnd - ulStart) * i) / n;
                pts.push(u, ulY + drift(u));
            }
            pg.strokes.push({ pts, line: lineNo });
            ulStart = null;
        };
        words.forEach((w, wi) => {
            nextMood();
            // связное письмо: копим один непрерывный штрих на слово
            let run = [];
            let joints = [];
            let prev = null;
            let prevStart = 0;
            const flushRun = () => {
                if (run.length >= 4) {
                    pg.strokes.push({ pts: run, line: lineNo });
                    if (trace && joints.length)
                        trace.runs.push({ page: pg.index, pts: run, joints });
                }
                run = [];
                joints = [];
                prev = null;
            };
            for (const c of w) {
                if (c.item.underline && ulStart === null)
                    ulStart = x;
                if (!c.item.underline)
                    flushUnderline(x);
                if (c.item.frac || c.item.sqrt) {
                    flushRun();
                    for (const st of renderMath(c.item, x, baseline, drift, 1))
                        pg.strokes.push({ pts: st, line: lineNo });
                    x += c.w;
                    continue;
                }
                const out = renderChar(c, x, baseline, drift, r, 1, mood);
                if (trace && out.strokes.length)
                    trace.glyphs.push({ ch: c.item.ch, page: pg.index, strokes: out.strokes });
                const joinable = cursive && out.aIn !== null && out.aOut !== null && !c.item.script;
                if (joinable) {
                    let main = out.strokes[0];
                    if (prev !== null && run.length) {
                        // концы букв у стыка срезаем: связке нужен разгон, чтобы плавно повернуть из одной буквы в другую
                        const keep = Math.max(prevStart + 4, trimEnd(run, joinTrim));
                        run.length = keep;
                        main = main.slice(trimStart(main, joinTrim));
                        joints.push(run.length / 2 - 1);
                        const from = { x: run[run.length - 2], y: run[run.length - 1] };
                        const tOut = strokeTangent(run, true, joinProbe) ?? [1, 0];
                        const tIn = strokeTangent(main, false, joinProbe) ?? [1, 0];
                        run.push(...connector(from, { x: main[0], y: main[1] }, tOut, tIn));
                        joints.push(run.length / 2);
                    }
                    prevStart = run.length;
                    run.push(...main);
                    for (let i = 1; i < out.strokes.length; i++)
                        if (i !== out.oi)
                            pg.strokes.push({ pts: out.strokes[i], line: lineNo });
                    if (out.oi) {
                        // выход из буквы — другой штрих (хвостик): он начинает следующий связный штрих
                        flushRun();
                        prevStart = 0;
                        run.push(...out.strokes[out.oi]);
                    }
                    prev = out.aOut;
                }
                else {
                    flushRun();
                    for (const st of out.strokes)
                        pg.strokes.push({ pts: st, line: lineNo });
                }
                x += c.w + adv();
            }
            flushRun();
            if (wi < words.length - 1) {
                const nextUl = words[wi + 1][0]?.item.underline;
                if (!nextUl)
                    flushUnderline(x - letterGap);
                x += gap * (1 + r.sym() * 0.3 * live);
            }
        });
        flushUnderline(x - letterGap);
    }
    /** Линия формулы (черта дроби, корень): чуть неровная, как от руки. */
    function mathLine(pts, drift) {
        const out = [];
        for (let i = 0; i < pts.length; i++) {
            const [u, v] = pts[i];
            if (i) {
                const [pu, pv] = pts[i - 1];
                const n = Math.max(1, Math.ceil(Math.hypot(u - pu, v - pv) / 3));
                for (let j = 1; j < n; j++) {
                    const t = j / n, uu = pu + (u - pu) * t;
                    out.push(uu, pv + (v - pv) * t + drift(uu) + r.sym() * 0.06 * live);
                }
            }
            out.push(u, v + drift(u));
        }
        return out;
    }
    /** Строка формулы в масштабе sc: буквы, вложенные дроби и корни. */
    function renderRun(items, x, baseline, drift, sc) {
        const out = [];
        for (const it of items) {
            if (it.ch === ' ' && !it.script) {
                x += spaceW * 0.6 * sc;
                continue;
            }
            if (it.frac || it.sqrt)
                out.push(...renderMath(it, x, baseline, drift, sc));
            else
                out.push(...renderChar({ item: it, w: 0 }, x, baseline, drift, r, sc).strokes);
            x += itemWidth(it, sc);
        }
        return out;
    }
    function renderMath(it, x, baseline, drift, sc) {
        const out = [];
        if (it.frac) {
            const fs = sc * FRAC_SCALE;
            const w = itemWidth(it, sc) - letterGap * sc;
            const nw = runWidth(it.frac.num, fs), dw = runWidth(it.frac.den, fs);
            const axisY = baseline - fracAxis(sc);
            const gap = typo.xHeight * 0.32 * sc;
            const [, nd] = runExtent(it.frac.num, fs);
            const [du] = runExtent(it.frac.den, fs);
            out.push(...renderRun(it.frac.num, x + (w - nw) / 2, axisY - gap - nd * 0.6, drift, fs));
            out.push(...renderRun(it.frac.den, x + (w - dw) / 2, axisY + gap + du, drift, fs));
            const tilt = r.sym() * 0.12 * live;
            out.push(mathLine([[x + fracPad(sc) * 0.3, axisY - tilt], [x + w - fracPad(sc) * 0.3, axisY + tilt]], drift));
        }
        else if (it.sqrt) {
            const h0 = typo.xHeight * sc;
            const [up, down] = runExtent(it.sqrt, sc);
            const top = baseline - up - h0 * 0.3;
            const bottom = baseline + Math.min(down, h0 * 0.3) * 0.5;
            const cw = runWidth(it.sqrt, sc);
            const rw = rootW(sc);
            out.push(mathLine([[x, baseline - h0 * 0.45], [x + rw * 0.18, baseline - h0 * 0.55], [x + rw * 0.45, bottom], [x + rw * 0.85, top], [x + rw + cw + h0 * 0.15, top]], drift));
            out.push(...renderRun(it.sqrt, x + rw, baseline, drift, sc));
        }
        return out;
    }
    function renderChar(c, x, baseline, drift, rr, extra = 1, mood = { slant: 0, scale: 1, dy: 0 }) {
        const first = resolveGlyph(font, c.item.ch);
        let variant = 0;
        if (first.variants > 1) {
            variant = rr.int(first.variants);
            if (variant === lastVariant.get(c.item.ch))
                variant = (variant + 1) % first.variants;
            lastVariant.set(c.item.ch, variant);
        }
        const g = variant ? resolveGlyph(font, c.item.ch, variant) : first;
        const sc = (c.item.script ? SCRIPT_SCALE : 1) * (1 + rr.sym() * 0.1 * live) * mood.scale * extra;
        const rot = ((rr.sym() * 5 * Math.PI) / 180) * live;
        const dx = rr.sym() * 0.45 * live;
        const dy = rr.sym() * 0.4 * live + mood.dy;
        const scriptDy = (c.item.script === 1 ? typo.xHeight * 0.55 : c.item.script === -1 ? -typo.xHeight * 0.3 : 0) * extra;
        const k = g.k * s * sc;
        const cx = (g.glyph.w * k) / 2;
        const cy = (typo.xHeight * sc) / 2;
        const cos = Math.cos(rot);
        const sin = Math.sin(rot);
        const tp = (ax, ay) => {
            let X = ax * k - cx;
            let Y = ay * k - cy;
            const X2 = X * cos - Y * sin;
            const Y2 = X * sin + Y * cos;
            X = X2 + cx;
            Y = Y2 + cy;
            X += Y * (slantK + mood.slant);
            const u = x + X + dx;
            return [u, baseline + drift(u) - (Y + scriptDy) + dy];
        };
        const strokes = [];
        for (const st of g.glyph.s) {
            const pts = new Array(st.length);
            for (let i = 0; i < st.length; i += 2) {
                const [u, v] = tp(st[i], st[i + 1]);
                pts[i] = u;
                pts[i + 1] = v;
            }
            strokes.push(pts);
        }
        // связка идёт от настоящего конца главного штриха к настоящему началу следующего:
        // i/o шрифта лишь говорят, что буква соединяется, и могут стоять в стороне от штриха
        let aIn = null;
        let aOut = null;
        const oi = g.glyph.oi && g.glyph.oi < strokes.length ? g.glyph.oi : 0;
        if (g.glyph.i && g.glyph.o && strokes.length) {
            const m = strokes[0];
            const e = strokes[oi];
            aIn = { x: m[0], y: m[1], t: [1, 0] };
            aOut = { x: e[e.length - 2], y: e[e.length - 1], t: [1, 0] };
        }
        return { strokes, aIn, aOut, oi };
    }
    return { pages, missingChars: [...missing], chars: charCount, trace };
}
/** Габариты набора штрихов. */
export function strokesBounds(strokes) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const st of strokes)
        for (let i = 0; i < st.pts.length; i += 2) {
            const u = st.pts[i], v = st.pts[i + 1];
            if (u < minU)
                minU = u;
            if (u > maxU)
                maxU = u;
            if (v < minV)
                minV = v;
            if (v > maxV)
                maxV = v;
        }
    return { minU, minV, maxU, maxV, empty: minU === Infinity };
}
