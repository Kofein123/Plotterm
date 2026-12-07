import { h } from '../dom.ts';
import { app, SAMPLE_TEXT, saveImages, type SubjectProfile } from '../../app/state.ts';
import { docxToDocument, missingImages, pdfToDocument, pptxToDocument } from '../../io/document.ts';
import { vectorize, type VectorMode, type VectorDrawing } from '../../io/vectorize.ts';
import type { Gray } from '../../io/templateImport.ts';
import { signal } from '../reactive.ts';
import { imageFileToGray } from '../../io/image.ts';
import { Btn, Icon, Note, Section, Segmented, Toggle } from '../components.tsx';
import { readTextFile, svgToStrokes } from '../../io/importers.ts';
import { recognizeImage } from '../../io/ocr.ts';
import { pickFile, toast, fmtTime } from '../../app/notify.ts';

async function importText() {
  const f = await pickFile('.pdf,.docx,.pptx,.txt,.md,.markdown,text/plain,application/pdf');
  if (!f) return;
  const name = f.name.toLowerCase();
  try {
    if (name.endsWith('.pdf') || name.endsWith('.docx') || name.endsWith('.pptx')) {
      toast(`Читаю «${f.name}»: текст и рисунки…`, 'info', 4000);
      const buf = await f.arrayBuffer();
      const d = name.endsWith('.pdf')
        ? await pdfToDocument(buf, (m) => toast(m, 'info', 1500))
        : name.endsWith('.pptx')
          ? await pptxToDocument(buf, (m) => toast(m, 'info', 1500))
          : await docxToDocument(buf, (m) => toast(m, 'info', 1500));
      await saveImages(d.images.map((im) => ({ ...im, id: im.id })));
      app.text.value = d.text;
      app.source.value = { kind: 'text' };
      app.currentPage.value = 0;
      const marked = [...d.text.matchAll(/\(img:[\w-]+ (место|карандаш)\)/g)];
      toast(
        `Загружено: ${f.name} · рисунков ${d.images.length}` +
          (marked.length ? ` (из них ${marked.filter((m) => m[1] === 'место').length} — место под распечатку, ${marked.filter((m) => m[1] === 'карандаш').length} — карандашом)` : '') +
          '. Проверьте текст и страницы в предпросмотре.',
        'ok',
        8000,
      );
      return;
    }
    const t = await readTextFile(f);
    app.text.value = t;
    app.source.value = { kind: 'text' };
    toast(`Загружено: ${f.name}`, 'ok');
  } catch (e: any) {
    toast('Не удалось прочитать файл: ' + (e?.message ?? e), 'err');
  }
}

/** Картинка (фото схемы, скриншот) → линии; в текст вставляется строка-рисунок. */
async function insertPicture(insert: (s: string) => void) {
  const f = await pickFile('image/*,.svg');
  if (!f) return;
  try {
    const g = await imageFileToGray(f, 2400);
    const d = vectorize(g, { mode: 'auto' });
    if (!d.paths.length) return toast('На картинке не нашлось линий.', 'warn');
    const id = 'r' + Date.now().toString(36);
    await saveImages([{ id, name: f.name, ...d }]);
    insert(`\n![](img:${id})\n`);
    toast(`Рисунок «${f.name}»: ${d.paths.length} линий, во всю ширину строки. В строке можно дописать «70%», «карандаш» или «место».`, 'ok', 8000);
  } catch (e: any) {
    toast('Не удалось открыть картинку: ' + (e?.message ?? e), 'err');
  }
}

/** Распознавание текста на картинке идёт долго — показываем это на самой кнопке. */
const ocrBusy = signal<string | null>(null);

/** Скриншот или фото страницы → текст: плоттер напишет его почерком, а не обведёт как рисунок. */
async function insertRecognized(insert: (s: string) => void) {
  const f = await pickFile('image/*');
  if (!f) return;
  ocrBusy.value = 'Готовлю распознаватель…';
  try {
    const text = await recognizeImage(f, { onProgress: (m) => (ocrBusy.value = m) });
    if (!text.trim()) return toast('На картинке не нашлось текста. Если это схема, вставьте её кнопкой «+ рисунок».', 'warn', 8000);
    insert('\n' + text.trim() + '\n');
    toast(`Текст с «${f.name}» распознан: ${text.trim().length} знаков. Проверьте его глазами — распознавание ошибается в цифрах и формулах.`, 'ok', 9000);
  } catch (e: any) {
    toast('Не удалось распознать: ' + (e?.message ?? e) + '. Нужен интернет: распознаватель загружается при первом запуске.', 'err', 9000);
  } finally {
    ocrBusy.value = null;
  }
}

const picMode = signal<VectorMode>('auto');
/** последняя загруженная картинка — чтобы пересчитать её при смене режима без повторного выбора файла */
let lastPic: { name: string; g: Gray } | null = null;

const picSize = signal(100);

/**
 * Место под рисунок: поля листа, но не дальше откалиброванного края тетради.
 * Без этого рисунок строился по настройкам бумаги и у края, измеренного калибровкой, уезжал за лист.
 */
export function drawingBox() {
  const p = app.paper.peek();
  const f = app.frame.peek();
  const sheetW = f.ready && f.width > 20 ? Math.min(p.width, f.width) : p.width;
  const sheetH = f.ready && f.height > 20 ? Math.min(p.height, f.height) : p.height;
  return {
    left: p.marginLeft,
    top: p.marginTop,
    maxW: Math.max(5, sheetW - p.marginLeft - p.marginRight),
    maxH: Math.max(5, sheetH - p.marginTop - p.marginBottom),
  };
}

/**
 * Рисунок (доли ширины) → штрихи в мм, растянутые на всё место под рисунок, по центру.
 * Считаем по самим линиям, а не по размеру файла: у картинки обычно есть пустые поля,
 * и по ним рисунок выходил заметно мельче, чем мог бы.
 */
function placeDrawing(d: VectorDrawing) {
  const b = drawingBox();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of d.paths)
    for (let i = 0; i < p.length; i += 2) {
      x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]);
      y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]);
    }
  if (!Number.isFinite(x0)) return [];
  const dw = Math.max(1e-4, x1 - x0), dh = Math.max(1e-4, y1 - y0);
  const k = Math.min(b.maxW / dw, b.maxH / dh) * (picSize.peek() / 100);
  const left = b.left + (b.maxW - dw * k) / 2;
  const top = b.top + (b.maxH - dh * k) / 2;
  return d.paths.map((pts) => ({
    pts: pts.map((v, i) => (i % 2 === 0 ? left + (v - x0) * k : top + (v - y0) * k)),
    line: 0,
  }));
}

function showPicture() {
  if (!lastPic) return;
  const d = vectorize(lastPic.g, { mode: picMode.peek() });
  if (!d.paths.length) return toast('На картинке не нашлось линий: попробуйте картинку контрастнее (тёмный рисунок на светлом фоне).', 'warn', 8000);
  app.source.value = { kind: 'drawing', name: lastPic.name, strokes: placeDrawing(d) };
  app.currentPage.value = 0;
  return d.paths.length;
}

/** Обычная картинка (PNG, JPG, SVG…) → линии для ручки на весь лист. */
export async function importPicture() {
  const f = await pickFile('image/*,.svg');
  if (!f) return;
  try {
    lastPic = { name: f.name, g: await imageFileToGray(f, 2000) };
    const n = showPicture();
    if (n) toast(`Картинка «${f.name}»: ${n} линий, вписана в поля. Если вышло не так — смените «Как рисовать» под кнопкой.`, 'ok', 8000);
  } catch (e: any) {
    toast('Не удалось открыть картинку: ' + (e?.message ?? e), 'err');
  }
}

export async function importSvg() {
  const f = await pickFile('.svg,image/svg+xml');
  if (!f) return;
  try {
    const b = drawingBox();
    const strokes = svgToStrokes(await f.text(), {
      width: 0, left: b.left, top: b.top,
      maxWidth: b.maxW * (picSize.peek() / 100), maxHeight: b.maxH * (picSize.peek() / 100),
    });
    if (!strokes.length) return toast('В SVG не нашлось линий.', 'warn');
    app.source.value = { kind: 'drawing', name: f.name, strokes };
    app.currentPage.value = 0;
    toast(`Рисунок «${f.name}»: ${strokes.length} линий, вписан в поля листа.`, 'ok');
  } catch (e: any) {
    toast('Не удалось открыть SVG: ' + (e?.message ?? e), 'err');
  }
}

export async function importGcode() {
  const f = await pickFile('.gcode,.nc,.ngc,.txt,.tap');
  if (!f) return;
  const lines = (await f.text()).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^%/.test(l));
  app.source.value = { kind: 'gcode', name: f.name, lines };
  app.currentPage.value = 0;
  toast(`G-код «${f.name}»: ${lines.length} строк. Будет отправлен как есть — проверьте предпросмотр.`, 'warn', 8000);
}

function applyProfile(p: SubjectProfile) {
  app.typo.value = { ...p.typo };
  app.paper.value = { ...p.paper };
  app.speed.value = { ...p.speed };
  app.pen.value = { ...p.pen };
  toast(`Профиль «${p.name}» применён.`, 'ok');
}

function saveProfile() {
  const name = prompt('Название профиля (например: «Физика, клетка»):');
  if (!name) return;
  const p: SubjectProfile = { name, typo: { ...app.typo.peek() }, paper: { ...app.paper.peek() }, speed: { ...app.speed.peek() }, pen: { ...app.pen.peek() } };
  app.profiles.value = [...app.profiles.peek().filter((x) => x.name !== name), p];
  toast(`Профиль «${name}» сохранён.`, 'ok');
}

export function TextTab() {
  let ta!: HTMLTextAreaElement;
  const insert = (s: string) => {
    const a = ta.selectionStart, b = ta.selectionEnd;
    const v = ta.value;
    ta.value = v.slice(0, a) + s + v.slice(b);
    ta.selectionStart = ta.selectionEnd = a + s.length;
    app.text.value = ta.value;
    ta.focus();
  };
  return (
    <div class="tab">
      {() =>
        app.source.value.kind !== 'text' ? (
          <Note kind="warn">
            Сейчас на листе {app.source.value.kind === 'drawing' ? 'рисунок' : 'G-код'} «{(app.source.value as any).name}».{' '}
            <a href="#" onClick={(e: Event) => { e.preventDefault(); app.source.value = { kind: 'text' }; }}>Вернуться к тексту</a>
          </Note>
        ) : null
      }
      <Section
        title="Текст конспекта"
        aside={
          <span class="row">
            <Btn small kind="ghost" onClick={() => importText()} title="PDF, Word (.docx), презентация (.pptx), .txt, .md — вместе с рисунками"><Icon name="upload" size={14} /> Файл лекции</Btn>
          </span>
        }
      >
        <textarea
          class="text-input"
          ref={(el: HTMLTextAreaElement) => (ta = el)}
          spellcheck={true}
          lang="ru"
          placeholder="Вставьте или напечатайте текст…"
          value={() => app.text.value}
          onInput={(e: Event) => {
            app.text.value = (e.target as HTMLTextAreaElement).value;
            if (app.source.peek().kind !== 'text') app.source.value = { kind: 'text' };
          }}
        />
        <div class="text-tools">
          <button class="chip" title="Заголовок по центру" onClick={() => insert('# ')}># Заголовок</button>
          <button class="chip" title="Степень" onClick={() => insert('^{}')}>x²</button>
          <button class="chip" title="Индекс" onClick={() => insert('_{}')}>x₁</button>
          <button class="chip" title="Корень с чертой: √(…)" onClick={() => insert('√()')}>√</button>
          <button class="chip" title="Дробь столбиком: (числитель)/(знаменатель). В строке с «=» любая a/b пишется дробью; «\/» — просто косая черта" onClick={() => insert('()/()')}>a/b</button>
          <button class="chip" title="Подчеркнуть" onClick={() => insert('____')}>подчеркнуть</button>
          <button class="chip" title="Новая страница" onClick={() => insert('\n===\n')}>новая стр.</button>
          <button class="chip" title="Рисунок из фото или картинки: плоттер нарисует его линиями" onClick={() => insertPicture(insert)}>+ рисунок</button>
          <button
            class="chip"
            title="Текст со скриншота или фото страницы: распознать и написать почерком, а не обводить"
            disabled={() => !!ocrBusy.value}
            onClick={() => insertRecognized(insert)}
          >
            {() => ocrBusy.value ?? '+ текст с картинки'}
          </button>
        </div>
        <div class="text-stats muted">
          {() => {
            const l = app.layout.value;
            const n = l.pages.length;
            return `${l.chars} знаков · ${n} стр. · ≈ ${fmtTime(app.totalEstimate.value)}`;
          }}
        </div>
        {() => {
          const miss = missingImages(app.text.value, app.images.value);
          return miss.length ? <Note kind="warn">Нет рисунков: {miss.join(', ')} — на их месте останется пустое место. Загрузите файл лекции заново на этом устройстве.</Note> : null;
        }}
        <Toggle
          value={() => !!app.prefs.value.pencilImages}
          onChange={(v: boolean) => app.prefs.patch({ pencilImages: v })}
          label="Все рисунки — карандашом"
          hint="Текст страницы пишется ручкой, потом плоттер остановится и попросит вставить карандаш, нарисует все схемы и попросит вернуть ручку"
        />
        {() => {
          const pics = app.layout.value.pages.reduce((a, p) => a + p.images.filter((im) => im.tool === 'pencil').length, 0);
          return pics ? <div class="muted small">Карандашом: {pics} рисунк{pics % 10 === 1 && pics % 100 !== 11 ? '' : 'ов'} — на каждой странице с ними будет пауза на смену ручки.</div> : null;
        }}
        <div class="muted small">
          «+ текст с картинки» распознаёт печатный текст (русский и казахский) и вставляет его как текст — почерком. Рукописный текст так не читается.
          Рисунок — строка <code>![подпись](img:…)</code>: по умолчанию во всю ширину, добавьте «50%», чтобы сделать уже, «карандаш» — нарисовать карандашом после текста
          страницы (плоттер попросит сменить ручку), «место» — оставить место под распечатку.
        </div>
        {() =>
          app.layout.value.missingChars.length ? (
            <Note kind="warn">В шрифте нет символов: {app.layout.value.missingChars.join(' ')} — они заменены.</Note>
          ) : null
        }
        <div class="muted small">Орфографию подчёркивает браузер (красная волна) — исправьте до печати, чтобы не тратить лист.</div>
      </Section>
      <Section title="Профили под предмет" aside={<Btn small kind="ghost" onClick={saveProfile}>Сохранить текущие</Btn>}>
        {() =>
          app.profiles.value.length ? (
            <div class="profiles">
              {app.profiles.value.map((p) => (
                <span class="profile">
                  <button class="chip" onClick={() => applyProfile(p)} title="Применить: шрифт, бумага, ручка, скорость">{p.name}</button>
                  <button class="icon-btn" title="Удалить" onClick={() => { if (confirm(`Удалить профиль «${p.name}»?`)) app.profiles.value = app.profiles.peek().filter((x) => x !== p); }}>
                    <Icon name="trash" size={14} />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <div class="muted small">Сохраните шрифт, бумагу, ручку и скорость одной кнопкой — например «Физика, клетка, 4 мм» — и выбирайте в один клик.</div>
          )
        }
      </Section>
      <Section title="Другое на лист">
        <div class="row wrap">
          <Btn small kind="primary" onClick={() => importPicture()}><Icon name="upload" size={14} /> Картинка (PNG, JPG, SVG)</Btn>
          <Btn small onClick={() => importSvg()} title="Для чертежей, где SVG уже нарисован линиями: линии берутся как есть"><Icon name="upload" size={14} /> SVG-чертёж как есть</Btn>
          <Btn small onClick={() => importGcode()}><Icon name="upload" size={14} /> Готовый G-код</Btn>
          <Btn small kind="ghost" onClick={() => { if (confirm('Вернуть пример текста?')) app.text.value = SAMPLE_TEXT; }}>Пример текста</Btn>
        </div>
        <div class="row wrap" style="margin-top:6px">
          <span class="small muted">Как рисовать картинку:</span>
          <Segmented
            small
            value={() => picMode.value}
            onChange={(v) => { picMode.value = v; if (lastPic && app.source.peek().kind === 'drawing') showPicture(); }}
            options={[
              { value: 'auto', label: 'Авто' },
              { value: 'lines', label: 'Линиями' },
              { value: 'outline', label: 'Контуром' },
              { value: 'draft', label: 'Чертёж' },
            ]}
          />
        </div>
        <div class="row gap wrap">
          <span class="small muted">Размер на листе:</span>
          <Segmented
            value={() => String(picSize.value)}
            onChange={(v) => { picSize.value = Number(v); if (lastPic && app.source.peek().kind === 'drawing') showPicture(); }}
            options={[
              { value: '100', label: 'Во всё поле' },
              { value: '75', label: '¾' },
              { value: '50', label: '½' },
              { value: '35', label: '⅓' },
            ]}
          />
        </div>
        <div class="muted small">«Чертёж» — для чертежей и схем: длинные линии выпрямляются, горизонтали и вертикали становятся ровными. «Линиями» — для рисунков линией, «Контуром» — для залитых силуэтов и жирных букв, «Авто» решает для каждого пятна. Размер считается от полей листа и от края, который вы задали калибровкой. Конвертировать в SVG заранее не нужно.</div>
      </Section>
    </div>
  );
}
