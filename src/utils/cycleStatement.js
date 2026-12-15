/* eslint-disable import/no-unresolved */
const fs = require('fs');
const crypto = require('crypto');
const PDFDocument = require('pdfkit'); // pdfkit exporta a classe como default

class StatementIntegrityError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'StatementIntegrityError';
    this.details = details;
  }
}

/* ------------------------------ logo ------------------------------ */

const DEFAULT_LOGO_URL = 'https://cdn.zafy.ai/cdn/assets/a352353f-c6c2-430d-90b1-5cbbfa335b59';

let logoCache = null;

/**
 * Carrega a logo como Buffer. Aceita:
 *  - caminho de arquivo local (recomendado: sem depender de rede)
 *  - URL http(s) (Node 18+, usa fetch)
 * O PDFKit só aceita PNG e JPEG.
 */
const loadLogo = async (source = DEFAULT_LOGO_URL) => {
  if (Buffer.isBuffer(source)) return source;
  if (logoCache && source === DEFAULT_LOGO_URL) return logoCache;

  let buf;
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Falha ao baixar a logo: HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    buf = fs.readFileSync(source);
  }
  if (source === DEFAULT_LOGO_URL) logoCache = buf;
  return buf;
};

/* ------------------------------ formatação ------------------------------ */

const brl = (cents) => {
  const abs = Math.abs(cents);
  const reais = Math.floor(abs / 100).toLocaleString('pt-BR');
  return `${cents < 0 ? '-' : ''}R$ ${reais},${String(abs % 100).padStart(2, '0')}`;
};

// campos @db.Date chegam como meia-noite UTC: sempre getters UTC
const fmtDate = (d) => {
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
};

const fmtDateTimeBR = (d) =>
  new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(
    new Date(d)
  );

const situation = (balance) => {
  if (balance > 0) return 'A receber';
  if (balance < 0) return 'A pagar';
  return 'Quitado';
};

const byName = (a, b) => a.localeCompare(b, 'pt-BR');
const sum = (list) => list.reduce((acc, n) => acc + n, 0);

/* ------------------------------ dados + conciliação ------------------------------ */

/**
 * @param {object} p
 * @param {object} p.cycle          { id, startDate, endDate, closedAt }
 * @param {Array}  p.expenses       { id, description, amountCents, date, createdAt, paidById,
 *                                    category:{name,type}, exclusions:[{professionalId}] }
 * @param {Array}  p.professionals  { id, name, role, isCashbox } (participantes + excluídos)
 * @param {Array}  p.participants   CycleParticipant gravados no fechamento
 * @param {Array}  p.settlements    Settlement gravados no fechamento
 * @param {Function} p.splitExpense   (expense) => { [professionalId]: shareCents }  (use calculateExpenseShares)
 */
const buildStatementData = ({ cycle, expenses, professionals, participants, settlements, splitExpense }) => {
  const byId = new Map(professionals.map((p) => [p.id, p]));
  const who = (id) => {
    const found = byId.get(id);
    if (!found) throw new StatementIntegrityError(`Profissional ${id} não encontrado.`, { id });
    return found;
  };

  if (typeof splitExpense !== 'function') throw new StatementIntegrityError('splitExpense é obrigatório.', {});
  const split = splitExpense;

  const sorted = [...expenses].sort(
    (a, b) =>
      new Date(a.date) - new Date(b.date) || new Date(a.createdAt) - new Date(b.createdAt) || a.id.localeCompare(b.id)
  );

  const lines = sorted.map((e) => {
    const entries = Object.entries(split(e)).filter(([, v]) => v !== 0);
    const total = sum(entries.map(([, v]) => v));
    if (!Number.isInteger(e.amountCents) || total !== e.amountCents) {
      throw new StatementIntegrityError(`Divisão do gasto "${e.description}" não fecha com o valor total.`, {
        expenseId: e.id,
        amountCents: e.amountCents,
        total,
      });
    }
    return {
      id: e.id,
      date: e.date,
      description: e.description,
      category: e.category.name,
      costType: e.category.type,
      amountCents: e.amountCents,
      paidById: e.paidById,
      paidByName: who(e.paidById).name,
      split: entries
        .map(([id, shareCents]) => ({ professionalId: id, name: who(id).name, shareCents }))
        .sort((a, b) => byName(a.name, b.name)),
      excluded: e.exclusions.map((x) => who(x.professionalId).name).sort(byName),
    };
  });

  // ---- conciliação com o fechamento gravado ----
  const ids = [
    ...new Set([
      ...participants.map((p) => p.professionalId),
      ...lines.map((l) => l.paidById),
      ...lines.flatMap((l) => l.split.map((s) => s.professionalId)),
    ]),
  ];
  const calc = new Map(
    ids.map((id) => [
      id,
      {
        paid: sum(lines.filter((l) => l.paidById === id).map((l) => l.amountCents)),
        share: sum(
          lines
            .flatMap((l) => l.split)
            .filter((s) => s.professionalId === id)
            .map((s) => s.shareCents)
        ),
      },
    ])
  );
  const stored = new Map(participants.map((p) => [p.professionalId, p]));
  const netOf = (id) =>
    sum(settlements.map((s) => (s.toId === id ? s.amountCents : 0) - (s.fromId === id ? s.amountCents : 0)));

  const problems = [
    ...ids.flatMap((id) => {
      const c = calc.get(id);
      const s = stored.get(id);
      if (!s) return [{ id, reason: 'sem CycleParticipant', calc: c }];
      return [
        ['paidCents', c.paid],
        ['shareCents', c.share],
        ['balanceCents', c.paid - c.share],
      ]
        .filter(([field, value]) => s[field] !== value)
        .map(([field, value]) => ({ id, field, stored: s[field], calc: value }));
    }),
    ...(sum(participants.map((p) => p.balanceCents)) !== 0 ? [{ field: 'soma dos saldos diferente de zero' }] : []),
    ...participants
      .filter((p) => netOf(p.professionalId) !== p.balanceCents)
      .map((p) => ({ id: p.professionalId, field: 'acertos', stored: p.balanceCents, calc: netOf(p.professionalId) })),
  ];
  if (problems.length > 0) throw new StatementIntegrityError('O extrato não concilia com o fechamento.', problems);

  // ---- extrato individual com saldo acumulado ----
  const people = participants
    .map((p) => {
      const info = who(p.professionalId);
      const rows = lines
        .map((l) => ({
          date: l.date,
          description: l.description,
          category: l.category,
          credit: l.paidById === p.professionalId ? l.amountCents : 0,
          debit: l.split.find((s) => s.professionalId === p.professionalId)?.shareCents || 0,
        }))
        .filter((r) => r.credit || r.debit)
        .reduce((acc, r) => {
          acc.push({ ...r, running: (acc.length ? acc[acc.length - 1].running : 0) + r.credit - r.debit });
          return acc;
        }, []);
      return {
        id: p.professionalId,
        name: info.name,
        role: info.role || '',
        paidCents: p.paidCents,
        shareCents: p.shareCents,
        balanceCents: p.balanceCents,
        rows,
      };
    })
    .sort((a, b) => byName(a.name, b.name));

  const transfers = settlements
    .map((s) => ({ from: who(s.fromId).name, to: who(s.toId).name, amountCents: s.amountCents }))
    .sort((a, b) => byName(a.from, b.from) || byName(a.to, b.to));

  const canonical = JSON.stringify({
    cycle: [cycle.id, fmtDate(cycle.startDate), fmtDate(cycle.endDate)],
    lines: lines.map((l) => [
      l.id,
      fmtDate(l.date),
      l.amountCents,
      l.paidById,
      l.split.map((s) => [s.professionalId, s.shareCents]),
    ]),
    people: people.map((p) => [p.id, p.paidCents, p.shareCents, p.balanceCents]),
    transfers: settlements.map((s) => [s.fromId, s.toId, s.amountCents]).sort(),
  });
  const hash = crypto.createHash('sha256').update(canonical).digest('hex');

  return {
    cycle: { id: cycle.id, startDate: cycle.startDate, endDate: cycle.endDate, closedAt: cycle.closedAt },
    totalCents: sum(lines.map((l) => l.amountCents)),
    lines,
    people,
    transfers,
    hash,
    verificationCode: hash
      .slice(0, 16)
      .toUpperCase()
      .replace(/(.{4})(?=.)/g, '$1-'),
  };
};

/* ------------------------------ renderização ------------------------------ */

// paleta neutra (escala "neutral")
const C = {
  ink: '#171717',
  body: '#262626',
  mid: '#525252',
  soft: '#737373',
  rule: '#d4d4d4',
  hair: '#e5e5e5',
  wash: '#f5f5f5',
};
const M = 42;
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const CW = PAGE_W - M * 2;
const BOTTOM = PAGE_H - 64;
const TOP = 70;

// logo: caixa máxima (largura x altura, em pt) e posição Y
const LOGO_FIRST = { w: 110, h: 34, y: M }; // primeira página (cabeçalho grande)
const LOGO_NEXT = { w: 72, h: 18, y: 10 }; // demais páginas (cabeçalho de continuação)

/**
 * @param {object} data   retorno de buildStatementData
 * @param {object} opts
 * @param {Buffer|null} opts.logo  PNG ou JPEG já carregado (use loadLogo). Opcional.
 */
const renderStatementPdf = (data, { title = 'Fechamento do mês', issuer = '', issuedAt = new Date(), logo = null } = {}) =>
  new Promise((resolve, reject) => {
    const periodLabel = `${fmtDate(data.cycle.startDate)} a ${fmtDate(data.cycle.endDate)}`;
    const doc = new PDFDocument({
      size: 'A4',
      margin: M,
      bufferPages: true,
      info: {
        Title: `${title} ${periodLabel}`,
        Author: issuer || 'Sistema',
        Subject: `Código de verificação ${data.verificationCode}`,
      },
    });
    const chunks = [];
    let pageCount = 0;
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), pages: pageCount }));
    doc.on('error', reject);

    let y = M;
    const hline = (at, weight = 0.5, color = C.rule) =>
      doc
        .moveTo(M, at)
        .lineTo(M + CW, at)
        .lineWidth(weight)
        .strokeColor(color)
        .stroke();

    // textos do cabeçalho de continuação ficam em y=32 para abrir espaço para a logo (y=10..28)
    const continuationHeader = () => {
      doc.font('Helvetica').fontSize(8).fillColor(C.soft);
      doc.text(issuer ? `${issuer}  /  ${title}` : title, M, 32, { width: CW * 0.65, lineBreak: false });
      doc.text(`Ciclo ${periodLabel}`, M + CW * 0.65, 32, { width: CW * 0.35, align: 'right', lineBreak: false });
      hline(46, 0.5, C.rule);
      y = TOP;
    };
    const newPage = () => {
      doc.addPage();
      continuationHeader();
    };
    const ensure = (h) => (y + h > BOTTOM ? newPage() : undefined);

    const sectionTitle = (text) => {
      ensure(80);
      doc
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .fillColor(C.ink)
        .text(text.toUpperCase(), M, y, { characterSpacing: 0.6, lineBreak: false });
      hline(y + 16, 0.8, C.ink);
      y += 28;
    };
    const note = (text) => {
      doc.font('Helvetica').fontSize(8).fillColor(C.soft);
      const h = doc.heightOfString(text, { width: CW });
      ensure(h + 8);
      doc.text(text, M, y, { width: CW });
      y += h + 14;
    };

    const cellOf = (c) => (typeof c === 'object' && c !== null ? c : { t: String(c) });

    /** cols: [{ key, label, w, align }]  rows: [{ cells, sub?, kind?: 'total' }] */
    const table = (cols, rows, onContinue) => {
      const pad = 4;
      const header = () => {
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.soft);
        cols.reduce((x, c) => {
          doc.text(c.label.toUpperCase(), x + pad, y + 2, {
            width: c.w - pad * 2,
            align: c.align || 'left',
            lineBreak: false,
            characterSpacing: 0.4,
          });
          return x + c.w;
        }, M);
        hline(y + 16, 0.8, C.ink);
        y += 20;
      };
      ensure(70);
      header();
      rows.map((row) => {
        const total = row.kind === 'total';
        const fontOf = (cell) => (total || cell.bold ? 'Helvetica-Bold' : 'Helvetica');
        const h =
          Math.max(
            ...cols.map((c) => {
              const cell = cellOf(row.cells[c.key] ?? '');
              doc.font(fontOf(cell)).fontSize(8.5);
              return doc.heightOfString(cell.t, { width: c.w - pad * 2 });
            })
          ) + 10;
        doc.font('Helvetica').fontSize(7.5);
        const subH = row.sub ? doc.heightOfString(row.sub, { width: CW - pad * 2 - 10 }) + 5 : 0;
        if (y + h + subH > BOTTOM) {
          newPage();
          if (onContinue) onContinue();
          header();
        }
        if (total) hline(y, 0.8, C.ink);
        cols.reduce((x, c) => {
          const cell = cellOf(row.cells[c.key] ?? '');
          doc
            .font(fontOf(cell))
            .fontSize(8.5)
            .fillColor(cell.color || C.body)
            .text(cell.t, x + pad, y + 5, { width: c.w - pad * 2, align: c.align || 'left' });
          return x + c.w;
        }, M);
        if (row.sub)
          doc
            .font('Helvetica')
            .fontSize(7.5)
            .fillColor(C.soft)
            .text(row.sub, M + pad + 10, y + h - 3, { width: CW - pad * 2 - 10 });
        if (!total) hline(y + h + subH, 0.4, C.hair);
        y += h + subH;
        return null;
      });
      y += 18;
    };

    const bal = (cents) => ({ t: `${cents > 0 ? '+' : ''}${brl(cents)}`, bold: true, color: C.ink });

    /* ---------- cabeçalho ---------- */
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor(C.soft)
      .text((issuer || 'Fechamento financeiro').toUpperCase(), M, M, { characterSpacing: 1.2, lineBreak: false });
    doc
      .font('Helvetica-Bold')
      .fontSize(21)
      .fillColor(C.ink)
      .text(title, M, M + 18, { width: CW - LOGO_FIRST.w - 16 }); // reserva espaço para a logo à direita
    hline(M + 54, 1.2, C.ink);
    y = M + 68;

    const meta = [
      ['Período', periodLabel],
      ['Fechado em', data.cycle.closedAt ? fmtDateTimeBR(data.cycle.closedAt) : '-'],
      ['Emitido em', fmtDateTimeBR(issuedAt)],
      ['Código de verificação', data.verificationCode],
    ];
    const half = CW / 2;
    meta.map(([label, value], i) => {
      const x = M + (i % 2) * half;
      const rowY = y + Math.floor(i / 2) * 30;
      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(C.soft)
        .text(label.toUpperCase(), x, rowY, { characterSpacing: 0.4, lineBreak: false });
      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor(C.ink)
        .text(value, x, rowY + 11, { width: half - 10, lineBreak: false });
      return null;
    });
    y += 70;

    const stats = [
      ['Total de gastos', brl(data.totalCents)],
      ['Lançamentos', String(data.lines.length)],
      ['Profissionais', String(data.people.length)],
      ['A transferir', brl(sum(data.transfers.map((t) => t.amountCents)))],
    ];
    hline(y, 0.5, C.rule);
    stats.map(([label, value], i) => {
      const x = M + (CW / 4) * i;
      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(C.soft)
        .text(label.toUpperCase(), x, y + 10, { characterSpacing: 0.4, lineBreak: false });
      doc
        .font('Helvetica-Bold')
        .fontSize(13)
        .fillColor(C.ink)
        .text(value, x, y + 23, { width: CW / 4 - 8, lineBreak: false });
      return null;
    });
    hline(y + 50, 0.5, C.rule);
    y += 76;

    /* ---------- 1. resumo ---------- */
    sectionTitle('1. Resumo por profissional');
    table(
      [
        { key: 'name', label: 'Profissional', w: 200 },
        { key: 'paid', label: 'Pagou', w: 82, align: 'right' },
        { key: 'share', label: 'Parte', w: 82, align: 'right' },
        { key: 'bal', label: 'Saldo', w: 88, align: 'right' },
        { key: 'sit', label: 'Situação', w: CW - 452, align: 'right' },
      ],
      [
        ...data.people.map((p) => ({
          cells: {
            name: p.role ? `${p.name} (${p.role})` : p.name,
            paid: brl(p.paidCents),
            share: brl(p.shareCents),
            bal: bal(p.balanceCents),
            sit: situation(p.balanceCents),
          },
        })),
        {
          kind: 'total',
          cells: {
            name: 'Total',
            paid: brl(sum(data.people.map((p) => p.paidCents))),
            share: brl(sum(data.people.map((p) => p.shareCents))),
            bal: brl(sum(data.people.map((p) => p.balanceCents))),
            sit: '',
          },
        },
      ]
    );
    note(
      'Saldo = o que a pessoa pagou menos a parte dela nos gastos. Positivo: tem a receber. Negativo: tem a pagar. A soma dos saldos é sempre R$ 0,00.'
    );

    /* ---------- 2. acertos ---------- */
    sectionTitle('2. Acertos');
    if (data.transfers.length === 0) note('Nenhum acerto necessário: todos os saldos estão quitados.');
    else {
      table(
        [
          { key: 'from', label: 'Quem paga', w: 210 },
          { key: 'to', label: 'Quem recebe', w: 210 },
          { key: 'amount', label: 'Valor', w: CW - 420, align: 'right' },
        ],
        [
          ...data.transfers.map((t) => ({
            cells: { from: t.from, to: t.to, amount: { t: brl(t.amountCents), bold: true } },
          })),
          { kind: 'total', cells: { from: 'Total', to: '', amount: brl(sum(data.transfers.map((t) => t.amountCents))) } },
        ]
      );
    }

    /* ---------- 3. lançamentos ---------- */
    newPage();
    sectionTitle('3. Lançamentos do ciclo');
    note('Cada gasto com a divisão exata. A linha em cinza abaixo de cada gasto mostra o valor atribuído a cada pessoa.');
    table(
      [
        { key: 'date', label: 'Data', w: 58 },
        { key: 'desc', label: 'Descrição', w: 168 },
        { key: 'cat', label: 'Categoria', w: 100 },
        { key: 'paidBy', label: 'Pago por', w: 92 },
        { key: 'amount', label: 'Valor', w: CW - 418, align: 'right' },
      ],
      [
        ...data.lines.map((l) => ({
          cells: {
            date: fmtDate(l.date),
            desc: l.description,
            cat: `${l.category} (${l.costType === 'FIXED' ? 'fixo' : 'variável'})`,
            paidBy: l.paidByName,
            amount: { t: brl(l.amountCents), bold: true },
          },
          sub: `Dividido entre ${l.split.length}: ${l.split
            .map((s) => `${s.name} ${brl(s.shareCents)}`.replace(/ /g, '\u00A0'))
            .join('  |  ')}${l.excluded.length ? `   -   Não participam: ${l.excluded.join(', ')}` : ''}`,
        })),
        {
          kind: 'total',
          cells: {
            date: '',
            desc: `Total (${data.lines.length} lançamentos)`,
            cat: '',
            paidBy: '',
            amount: brl(data.totalCents),
          },
        },
      ]
    );

    /* ---------- 4. extrato individual ---------- */
    data.people.map((p, idx) => {
      newPage();
      if (idx === 0) sectionTitle('4. Extrato individual');
      doc
        .font('Helvetica-Bold')
        .fontSize(12)
        .fillColor(C.ink)
        .text(p.name, M, y, { width: CW * 0.55, lineBreak: false });
      if (p.role)
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor(C.soft)
          .text(p.role, M, y + 16, { width: CW * 0.55, lineBreak: false });
      doc
        .font('Helvetica')
        .fontSize(7.5)
        .fillColor(C.soft)
        .text('SALDO FINAL', M + CW * 0.55, y, {
          width: CW * 0.45,
          align: 'right',
          characterSpacing: 0.4,
          lineBreak: false,
        });
      doc
        .font('Helvetica-Bold')
        .fontSize(12)
        .fillColor(C.ink)
        .text(
          `${p.balanceCents > 0 ? '+' : ''}${brl(p.balanceCents)}  (${situation(p.balanceCents)})`,
          M + CW * 0.55,
          y + 11,
          { width: CW * 0.45, align: 'right', lineBreak: false }
        );
      y += 40;

      table(
        [
          { key: 'date', label: 'Data', w: 58 },
          { key: 'desc', label: 'Descrição', w: 186 },
          { key: 'cat', label: 'Categoria', w: 82 },
          { key: 'credit', label: 'Pagou (+)', w: 63, align: 'right' },
          { key: 'debit', label: 'Parte (-)', w: 63, align: 'right' },
          { key: 'run', label: 'Saldo', w: CW - 452, align: 'right' },
        ],
        [
          { cells: { date: '', desc: { t: 'Saldo inicial', bold: true }, cat: '', credit: '', debit: '', run: brl(0) } },
          ...p.rows.map((r) => ({
            cells: {
              date: fmtDate(r.date),
              desc: r.description,
              cat: r.category,
              credit: r.credit ? brl(r.credit) : '',
              debit: r.debit ? brl(r.debit) : '',
              run: bal(r.running),
            },
          })),
          {
            kind: 'total',
            cells: {
              date: '',
              desc: 'Totais / saldo final',
              cat: '',
              credit: brl(p.paidCents),
              debit: brl(p.shareCents),
              run: brl(p.balanceCents),
            },
          },
        ],
        () => {
          doc
            .font('Helvetica-Bold')
            .fontSize(9)
            .fillColor(C.mid)
            .text(`${p.name} (continuação)`, M, y, { lineBreak: false });
          y += 16;
        }
      );
      return null;
    });

    /* ---------- conferência ---------- */
    ensure(90);
    hline(y, 0.5, C.rule);
    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .fillColor(C.ink)
      .text('Conferência e autenticidade', M, y + 10, { lineBreak: false });
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor(C.mid)
      .text(
        'Todos os valores foram calculados em centavos inteiros e conferidos com o fechamento gravado no sistema: a divisão de cada gasto soma exatamente o valor do gasto, ' +
          'o total pago e a parte de cada pessoa coincidem com o registro, e os acertos zeram todos os saldos. Este documento só é emitido quando todas as conferências passam.',
        M,
        y + 24,
        { width: CW }
      );
    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .fillColor(C.ink)
      .text(`Código de verificação: ${data.verificationCode}`, M, y + 62, { lineBreak: false });

    /* ---------- logo + rodapé (todas as páginas) ---------- */
    const range = doc.bufferedPageRange();
    pageCount = range.count;
    Array.from({ length: range.count }, (_, i) => i).map((i) => {
      doc.switchToPage(range.start + i);
      doc.page.margins.bottom = 0; // evita quebra automática ao escrever no rodapé

      // logo pequena no canto superior direito, alinhada à margem direita
      if (logo) {
        const box = i === 0 ? LOGO_FIRST : LOGO_NEXT;
        try {
          doc.image(logo, M + CW - box.w, box.y, { fit: [box.w, box.h], align: 'right', valign: 'top' });
        } catch (err) {
          // logo inválida (ex.: formato não suportado) não deve impedir a emissão do extrato
        }
      }

      hline(PAGE_H - 46, 0.5, C.rule);
      doc.font('Helvetica').fontSize(7.5).fillColor(C.soft);
      doc.text(`Código ${data.verificationCode}`, M, PAGE_H - 38, { width: CW / 2, lineBreak: false });
      doc.text(`Página ${i + 1} de ${range.count}`, M + CW / 2, PAGE_H - 38, {
        width: CW / 2,
        align: 'right',
        lineBreak: false,
      });
      return null;
    });
    doc.end();
  });

module.exports = { buildStatementData, renderStatementPdf, StatementIntegrityError, brl, loadLogo };
