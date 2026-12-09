const CYCLE_START_DAY = 15;
const BRAZIL_UTC_OFFSET_HOURS = -3;

// "YYYY-MM-DD" -> Date em UTC (compatível com colunas @db.Date)
const parseDateOnly = (value) => new Date(`${value}T00:00:00.000Z`);

// "hoje" no fuso de Brasília, como data sem horário (UTC 00:00)
const getTodayInBrazil = () => {
  const shifted = new Date(Date.now() + BRAZIL_UTC_OFFSET_HOURS * 60 * 60 * 1000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
};

// Ciclo de 15 a 14. Date.UTC resolve virada de mês/ano (mês -1 vira dezembro do ano anterior).
const getCycleRange = (date) => {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const startMonth = date.getUTCDate() >= CYCLE_START_DAY ? month : month - 1;

  return {
    startDate: new Date(Date.UTC(year, startMonth, CYCLE_START_DAY)),
    endDate: new Date(Date.UTC(year, startMonth + 1, CYCLE_START_DAY - 1)),
  };
};

// Dia do custo fixo dentro do ciclo: dias 15-31 caem no mês de início, dias 1-14 no mês de fim.
// Dia inexistente no mês (ex.: 31 em fevereiro) vira o último dia do mês.
const getRecurringDate = (dayOfMonth, { startDate, endDate }) => {
  const base = dayOfMonth >= CYCLE_START_DAY ? startDate : endDate;
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

  return new Date(Date.UTC(year, month, Math.min(dayOfMonth, lastDay)));
};

const formatDayMonth = (date) =>
  `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

const sumExpenses = (expenses) =>
  expenses.reduce(
    (acc, expense) => ({
      totalCents: acc.totalCents + expense.amountCents,
      fixedCents: acc.fixedCents + (expense.category.type === 'FIXED' ? expense.amountCents : 0),
      variableCents: acc.variableCents + (expense.category.type === 'FIXED' ? 0 : expense.amountCents),
      expensesCount: acc.expensesCount,
    }),
    { totalCents: 0, fixedCents: 0, variableCents: 0, expensesCount: expenses.length }
  );

// ids de quem NÃO entra no rateio do gasto (expense.exclusions = [{ professionalId }])
const getExcludedIds = (expense) => new Set((expense.exclusions || []).map((item) => item.professionalId));

/**
 * Rateio em centavos, respeitando quem ficou de fora de cada gasto.
 *
 * - Cada gasto é dividido só entre os participantes dele (membros menos os excluídos).
 *   Quem pagou e foi excluído fica com parte 0 nesse gasto e paidCents cheio, então o saldo sobe.
 * - Gastos com o mesmo grupo de participantes são somados antes de dividir. Sem nenhuma exclusão
 *   existe um único grupo, e o resultado é idêntico ao rateio igual de antes.
 * - Sobra de centavos: vai para quem tem menos "centavos extras" acumulados (empate: ordem alfabética).
 *   Assim, com vários grupos, ninguém paga sempre o centavo a mais.
 * - A soma das partes é exatamente o total e a soma dos saldos é sempre zero.
 * - Se um gasto excluir todos os membros (ex.: os restantes foram desativados), ele volta a ser
 *   dividido entre todos, para nunca dividir por zero.
 */
const calculateBalances = (professionals, expenses) => {
  const members = professionals.filter((professional) => !professional.isCashbox);
  const cashbox = professionals.find((professional) => professional.isCashbox);

  if (members.length === 0) return [];

  const sorted = [...members].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id));

  const paidByProfessional = new Map();
  const groups = new Map(); // chave dos participantes -> { participants, totalCents }

  expenses.forEach((expense) => {
    paidByProfessional.set(expense.paidById, (paidByProfessional.get(expense.paidById) || 0) + expense.amountCents);

    const excluded = getExcludedIds(expense);
    let participants = sorted.filter((professional) => !excluded.has(professional.id));
    if (participants.length === 0) participants = sorted;

    const key = participants.map((professional) => professional.id).join('|');
    const group = groups.get(key) || { participants, totalCents: 0 };
    group.totalCents += expense.amountCents;
    groups.set(key, group);
  });

  const shares = new Map(sorted.map((professional) => [professional.id, 0]));
  const extras = new Map(sorted.map((professional) => [professional.id, 0]));

  [...groups.entries()]
    .sort(([keyA], [keyB]) => keyA.localeCompare(keyB))
    .forEach(([, { participants, totalCents }]) => {
      const baseShare = Math.floor(totalCents / participants.length);
      const remainder = totalCents - baseShare * participants.length;

      participants.forEach((professional) => {
        shares.set(professional.id, shares.get(professional.id) + baseShare);
      });

      // sort é estável: em empate de extras, mantém a ordem alfabética
      [...participants]
        .sort((a, b) => extras.get(a.id) - extras.get(b.id))
        .slice(0, remainder)
        .forEach((professional) => {
          shares.set(professional.id, shares.get(professional.id) + 1);
          extras.set(professional.id, extras.get(professional.id) + 1);
        });
    });

  const balances = sorted.map((professional) => {
    const paidCents = paidByProfessional.get(professional.id) || 0;
    const shareCents = shares.get(professional.id);

    return {
      professionalId: professional.id,
      name: professional.name,
      isCashbox: false,
      paidCents,
      shareCents,
      balanceCents: paidCents - shareCents,
    };
  });

  if (cashbox) {
    const paidCents = paidByProfessional.get(cashbox.id) || 0;
    balances.push({
      professionalId: cashbox.id,
      name: cashbox.name,
      isCashbox: true,
      paidCents,
      shareCents: 0,
      balanceCents: paidCents,
    });
  }

  return balances;
};

const buildTransfer = (from, to, amountCents) => ({
  fromId: from.id,
  fromName: from.name,
  fromIsCashbox: Boolean(from.isCashbox),
  toId: to.id,
  toName: to.name,
  toIsCashbox: Boolean(to.isCashbox),
  amountCents,
});

const suggestHubTransfers = (balances, cashbox) => {
  const hub = { id: cashbox.professionalId, name: cashbox.name, isCashbox: true };
  const toParty = (b) => ({ id: b.professionalId, name: b.name, isCashbox: false });

  const members = balances.filter((b) => !b.isCashbox);
  const debtors = members.filter((b) => b.balanceCents < 0).sort((a, b) => a.balanceCents - b.balanceCents);
  const creditors = members.filter((b) => b.balanceCents > 0).sort((a, b) => b.balanceCents - a.balanceCents);

  return [
    ...debtors.map((b) => buildTransfer(toParty(b), hub, -b.balanceCents)),
    ...creditors.map((b) => buildTransfer(hub, toParty(b), b.balanceCents)),
  ];
};

/**
 * Transferências diretas (sem caixa): primeiro pares de valor idêntico,
 * depois o maior devedor paga o maior credor. No máximo (participantes - 1) transferências.
 */
const suggestDirectTransfers = (balances) => {
  const debtors = balances
    .filter((b) => b.balanceCents < 0)
    .map((b) => ({ id: b.professionalId, name: b.name, amount: -b.balanceCents }))
    .sort((a, b) => b.amount - a.amount);

  const creditors = balances
    .filter((b) => b.balanceCents > 0)
    .map((b) => ({ id: b.professionalId, name: b.name, amount: b.balanceCents }))
    .sort((a, b) => b.amount - a.amount);

  const transfers = [];
  const addTransfer = (from, to, amountCents) => transfers.push(buildTransfer(from, to, amountCents));

  for (let index = 0; index < debtors.length; index += 1) {
    const debtor = debtors[index];
    const match = creditors.find((creditor) => creditor.amount === debtor.amount);

    if (match) {
      addTransfer(debtor, match, debtor.amount);
      debtor.amount = 0;
      match.amount = 0;
    }
  }

  const pendingDebtors = debtors.filter((d) => d.amount > 0);
  const pendingCreditors = creditors.filter((c) => c.amount > 0);

  let i = 0;
  let j = 0;

  while (i < pendingDebtors.length && j < pendingCreditors.length) {
    const debtor = pendingDebtors[i];
    const creditor = pendingCreditors[j];
    const amount = Math.min(debtor.amount, creditor.amount);

    addTransfer(debtor, creditor, amount);
    debtor.amount -= amount;
    creditor.amount -= amount;

    if (debtor.amount === 0) i += 1;
    if (creditor.amount === 0) j += 1;
  }

  return transfers;
};

// com lançamento do caixa no ciclo -> hub; sem -> transferência direta (comportamento anterior)
const suggestTransfers = (balances) => {
  const cashbox = balances.find((b) => b.isCashbox);
  return cashbox ? suggestHubTransfers(balances, cashbox) : suggestDirectTransfers(balances);
};

module.exports = {
  parseDateOnly,
  getTodayInBrazil,
  getCycleRange,
  getRecurringDate,
  formatDayMonth,
  sumExpenses,
  calculateBalances,
  suggestTransfers,
};
