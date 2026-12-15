const httpStatus = require('http-status');
const { PrismaClient } = require('@prisma/client');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { buildStatementData, renderStatementPdf, StatementIntegrityError } = require('../utils/cycleStatement');
const {
  getCycleRange,
  getRecurringDate,
  getTodayInBrazil,
  calculateBalances,
  suggestTransfers,
  sumExpenses,
  formatDayMonth,
  parseDateOnly,
  calculateExpenseShares,
} = require('../utils/financial');
const config = require('../config/config');
const { getActiveWorkspaceId } = require('./workspace.service'); // WORKSPACE

const prisma = new PrismaClient();

const s3Client = new S3Client({
  region: config.awsBucketRegion,
  credentials: {
    accessKeyId: config.awsAccessKey,
    secretAccessKey: config.awsSecretKey,
  },
});

const CASHBOX_NAME = 'Caixa';
const STATEMENT_ISSUER = process.env.STATEMENT_ISSUER || ''; // nome da clínica no topo do PDF
const STATEMENT_LINK_TTL = 60 * 60; // o link do PDF no histórico vale 1 hora (a tela renova a cada consulta)

// ───────────── includes/selects reutilizados ─────────────

const exclusionsInclude = { select: { professional: { select: { id: true, name: true } } } };

const expenseInclude = {
  paidBy: { select: { id: true, name: true, isCashbox: true } },
  category: { select: { id: true, name: true, type: true } },
  exclusions: exclusionsInclude,
};
const expenseTotalsSelect = {
  cycleId: true,
  amountCents: true,
  paidById: true,
  category: { select: { type: true } },
};
// o rateio precisa saber quem ficou de fora de cada gasto
const expenseSplitSelect = {
  ...expenseTotalsSelect,
  exclusions: { select: { professionalId: true } },
};
const closedCycleInclude = {
  participants: { include: { professional: { select: { name: true, isCashbox: true } } } },
  settlements: {
    orderBy: { amountCents: 'desc' },
    include: {
      from: { select: { name: true, isCashbox: true } },
      to: { select: { name: true, isCashbox: true } },
    },
  },
};
const recurringInclude = {
  category: { select: { id: true, name: true, type: true } },
  defaultPaidBy: { select: { id: true, name: true } },
  exclusions: exclusionsInclude,
};
const categorySelect = { id: true, name: true, type: true, active: true };
const cashboxSelect = { id: true, name: true, isCashbox: true };

// tudo que o extrato em PDF precisa para detalhar cada gasto
const statementProfessionalSelect = { id: true, name: true, role: true, isCashbox: true };
const statementExpenseSelect = {
  id: true,
  description: true,
  amountCents: true,
  date: true,
  createdAt: true,
  paidById: true,
  category: { select: { name: true, type: true } },
  exclusions: { select: { professionalId: true, professional: { select: statementProfessionalSelect } } },
};
const statementCycleInclude = {
  participants: { include: { professional: { select: statementProfessionalSelect } } },
  settlements: true,
};

// ───────────── helpers internos (lançam ApiError; sempre chamados dentro de um try/catch) ─────────────
// WORKSPACE: todo helper recebe o workspaceId (vindo de getActiveWorkspaceId) e filtra por ele.
// O userId continua sendo gravado nos registros novos (quem criou), mas não é mais o filtro.

const pickCycle = (cycle) => ({
  id: cycle.id,
  startDate: cycle.startDate,
  endDate: cycle.endDate,
  status: cycle.status,
  closedAt: cycle.closedAt,
  hasStatement: Boolean(cycle.statementKey),
});

const NO_PAYER_VALUES = ['', 'none'];

const normalizePayerId = (value) => (NO_PAYER_VALUES.includes(value) ? null : value);

// exclusions: [{ professional: { id, name } }] -> excluded: [{ id, name }] (formato que o front espera)
const withExcluded = ({ exclusions = [], ...rest }) => ({
  ...rest,
  excluded: exclusions.map((item) => item.professional).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
});

const toCreateExclusions = (ids) => ({ create: ids.map((professionalId) => ({ professionalId })) });

// get-or-create: o @@unique([workspaceId, startDate]) evita ciclo duplicado em requisições simultâneas.
// Usa findFirst + create (em vez de upsert) para não depender do tipo do unique composto com campo opcional.
const getOrCreateCycle = async (userId, workspaceId, { startDate, endDate }) => {
  const find = () => prisma.cycle.findFirst({ where: { workspaceId, startDate } });

  const existing = await find();
  if (existing) return existing;

  try {
    return await prisma.cycle.create({ data: { userId, workspaceId, startDate, endDate } });
  } catch (error) {
    if (error.code === 'P2002') return find(); // outra requisição criou primeiro
    throw error;
  }
};

const getOrCreateCycleByDate = (userId, workspaceId, date) => getOrCreateCycle(userId, workspaceId, getCycleRange(date));

const assertCycleOpen = (cycle) => {
  if (cycle.status === 'CLOSED') {
    throw new ApiError(
      httpStatus.CONFLICT,
      'O ciclo desse período já foi fechado. Não é possível alterar os lançamentos dele.'
    );
  }
};

// get-or-create. O índice único parcial (por workspaceId) garante um caixa por workspace mesmo com requisições simultâneas.
// Chame FORA de $transaction (um erro de unique dentro de tx aborta a transação inteira no Postgres).
const getOrCreateCashbox = async (userId, workspaceId) => {
  const find = () => prisma.professional.findFirst({ where: { workspaceId, isCashbox: true }, select: cashboxSelect });

  const existing = await find();
  if (existing) return existing;

  try {
    return await prisma.professional.create({
      data: { userId, workspaceId, name: CASHBOX_NAME, isCashbox: true },
      select: cashboxSelect,
    });
  } catch (error) {
    if (error.code === 'P2002') return find(); // outra requisição criou primeiro
    throw error;
  }
};

const assertProfessional = async (workspaceId, professionalId) => {
  const professional = await prisma.professional.findFirst({
    where: { id: professionalId, workspaceId },
    select: { active: true, isCashbox: true },
  });

  if (!professional) throw new ApiError(httpStatus.NOT_FOUND, 'Profissional não encontrado.');
  if (!professional.active) {
    throw new ApiError(httpStatus.NOT_ACCEPTABLE, 'Esse profissional está inativo e não pode receber novos lançamentos.');
  }
  return professional;
};

// Valida a lista de quem não entra no rateio e devolve os ids sem repetição.
// - todos precisam ser do workspace (inativos são aceitos: o lançamento antigo pode já ter um)
// - o caixa não participa do rateio, então não faz sentido excluí-lo
// - pelo menos um profissional ativo precisa continuar no rateio
const assertExclusions = async (workspaceId, excludedIds = []) => {
  const ids = [...new Set(excludedIds)];
  if (ids.length === 0) return ids;

  const [selected, eligible] = await Promise.all([
    prisma.professional.findMany({ where: { id: { in: ids }, workspaceId }, select: { id: true, isCashbox: true } }),
    prisma.professional.findMany({ where: { workspaceId, active: true, isCashbox: false }, select: { id: true } }),
  ]);

  if (selected.length !== ids.length) throw new ApiError(httpStatus.NOT_FOUND, 'Profissional não encontrado.');

  if (selected.some((professional) => professional.isCashbox)) {
    throw new ApiError(httpStatus.NOT_ACCEPTABLE, 'O caixa não participa do rateio, então não pode ser excluído dele.');
  }

  if (eligible.length > 0 && eligible.every((professional) => ids.includes(professional.id))) {
    throw new ApiError(httpStatus.NOT_ACCEPTABLE, 'Pelo menos uma pessoa precisa entrar no rateio.');
  }

  return ids;
};

// pagador padrão do custo fixo: vazio ou o próprio caixa viram null ("Caixa")
const resolveDefaultPayer = async (workspaceId, value) => {
  const id = normalizePayerId(value) || null;
  if (!id) return null;

  const professional = await assertProfessional(workspaceId, id);
  return professional.isCashbox ? null : id;
};

const assertCategory = async (workspaceId, categoryId) => {
  const category = await prisma.category.findFirst({ where: { id: categoryId, workspaceId }, select: { active: true } });
  if (!category) throw new ApiError(httpStatus.NOT_FOUND, 'Categoria não encontrada.');
  if (!category.active) {
    throw new ApiError(httpStatus.NOT_ACCEPTABLE, 'Essa categoria está arquivada. Escolha outra ou reative-a.');
  }
};

const assertCategoryNameAvailable = async (workspaceId, name, ignoreId) => {
  const duplicated = await prisma.category.findFirst({
    where: { workspaceId, name: { equals: name, mode: 'insensitive' }, ...(ignoreId && { NOT: { id: ignoreId } }) },
    select: { id: true },
  });
  if (duplicated) throw new ApiError(httpStatus.CONFLICT, 'Já existe uma categoria com esse nome.');
};

// Cria os lançamentos dos custos fixos ativos que ainda não existem no ciclo.
// Sem pagador padrão ativo, o lançamento sai no caixa. As exclusões do custo fixo são copiadas para o gasto.
const generateRecurringExpenses = async (userId, workspaceId, cycle) => {
  const recurring = await prisma.recurringExpense.findMany({
    where: { workspaceId, active: true, expenses: { none: { cycleId: cycle.id } } }, // só os que faltam
    include: {
      defaultPaidBy: { select: { active: true } },
      exclusions: { select: { professionalId: true } },
    },
  });

  if (recurring.length === 0) return;

  const hasPayer = (item) => Boolean(item.defaultPaidById && item.defaultPaidBy?.active);
  const cashboxId = recurring.every(hasPayer) ? null : (await getOrCreateCashbox(userId, workspaceId)).id;

  // createMany não cria relações aninhadas, então cada gasto é criado com suas exclusões.
  // P2002 (@@unique([recurringId, cycleId])) = outra requisição gerou primeiro: ignora, como o skipDuplicates.
  await Promise.all(
    recurring.map(async (item) => {
      try {
        await prisma.expense.create({
          data: {
            description: item.description,
            amountCents: item.amountCents,
            date: getRecurringDate(item.dayOfMonth, cycle),
            userId,
            workspaceId,
            cycleId: cycle.id,
            paidById: hasPayer(item) ? item.defaultPaidById : cashboxId,
            categoryId: item.categoryId,
            recurringId: item.id,
            exclusions: toCreateExclusions(item.exclusions.map((exclusion) => exclusion.professionalId)),
          },
        });
      } catch (error) {
        if (error.code !== 'P2002') throw error;
      }
    })
  );
};

const syncCurrentCycle = async (userId, workspaceId) => {
  const cycle = await getOrCreateCycleByDate(userId, workspaceId, getTodayInBrazil());
  if (cycle.status === 'OPEN') await generateRecurringExpenses(userId, workspaceId, cycle);
  return cycle;
};

// participantes do rateio em um ciclo aberto: profissionais ativos + quem pagou algo no ciclo.
// O caixa só entra se pagou algo no ciclo, e nunca como "ativo".
// `expenses` precisa vir com `exclusions` (expenseSplitSelect) para o rateio respeitar quem ficou de fora.
const computeLiveBalances = async (client, workspaceId, expenses) => {
  const payerIds = [...new Set(expenses.map((expense) => expense.paidById))];
  const professionals = await client.professional.findMany({
    where: {
      workspaceId,
      OR: [{ active: true, isCashbox: false }, { id: { in: payerIds } }],
    },
    select: { id: true, name: true, isCashbox: true },
  });
  return calculateBalances(professionals, expenses);
};

const buildOpenSummary = async (cycle, expenses, workspaceId) => {
  const balances = await computeLiveBalances(prisma, workspaceId, expenses);
  const transfers = suggestTransfers(balances).map((transfer) => ({ id: null, paidAt: null, ...transfer }));

  return { cycle: pickCycle(cycle), ...sumExpenses(expenses), balances, transfers };
};

// ciclo fechado: lê a "foto" congelada (CycleParticipant e Settlement), sem recalcular
const buildClosedSummary = (cycle, expenses) => ({
  cycle: pickCycle(cycle),
  ...sumExpenses(expenses),
  balances: cycle.participants
    .map((participant) => ({
      professionalId: participant.professionalId,
      name: participant.professional.name,
      isCashbox: participant.professional.isCashbox,
      paidCents: participant.paidCents,
      shareCents: participant.shareCents,
      balanceCents: participant.balanceCents,
    }))
    .sort((a, b) => Number(a.isCashbox) - Number(b.isCashbox) || a.name.localeCompare(b.name, 'pt-BR')),
  transfers: cycle.settlements.map((settlement) => ({
    id: settlement.id,
    fromId: settlement.fromId,
    fromName: settlement.from.name,
    fromIsCashbox: settlement.from.isCashbox,
    toId: settlement.toId,
    toName: settlement.to.name,
    toIsCashbox: settlement.to.isCashbox,
    amountCents: settlement.amountCents,
    paidAt: settlement.paidAt,
  })),
});

// ───────────── extrato em PDF ─────────────

// a chave no S3 continua com o userId (cycleId já é único), então extratos antigos seguem válidos
const statementKeyOf = (userId, cycleId) => `private/statements/${userId}/${cycleId}.pdf`;

// Gera o PDF de um ciclo FECHADO, sobe ao S3 (privado) e grava chave + hash no ciclo.
// Idempotente: pode ser chamada de novo para regenerar. Só emite se tudo conciliar com o fechamento.
const buildAndStoreStatement = async (userId, workspaceId, cycleId) => {
  const [cycle, expenses] = await Promise.all([
    prisma.cycle.findFirst({ where: { id: cycleId, workspaceId }, include: statementCycleInclude }),
    prisma.expense.findMany({ where: { cycleId, workspaceId }, select: statementExpenseSelect }),
  ]);
  if (!cycle) throw new ApiError(httpStatus.NOT_FOUND, 'Ciclo não encontrado.');
  if (cycle.status !== 'CLOSED') throw new ApiError(httpStatus.CONFLICT, 'O extrato só existe para ciclos fechados.');

  // participantes + quem ficou de fora de algum gasto (pode não ser participante), sem repetição
  const professionals = [
    ...new Map(
      [
        ...cycle.participants.map((participant) => participant.professional),
        ...expenses.flatMap((expense) => expense.exclusions.map((exclusion) => exclusion.professional)),
      ].map((professional) => [professional.id, professional])
    ).values(),
  ];

  // MESMA alocação do calculateBalances (que gravou o fechamento): a parte de cada pessoa em cada gasto
  const sharesByExpense = calculateExpenseShares(
    cycle.participants.map((participant) => participant.professional),
    expenses
  );

  const data = buildStatementData({
    cycle,
    expenses,
    professionals,
    participants: cycle.participants,
    settlements: cycle.settlements,
    splitExpense: (expense) => sharesByExpense.get(expense.id) || {},
  });

  const { buffer } = await renderStatementPdf(data, { issuer: STATEMENT_ISSUER });

  const key = statementKeyOf(userId, cycleId);
  await s3Client.send(
    new PutObjectCommand({
      Bucket: config.awsBucketName,
      Key: key,
      Body: buffer,
      ContentType: 'application/pdf',
      ServerSideEncryption: 'AES256', // documento financeiro: privado (sem ACL public-read)
      Metadata: { verification: data.verificationCode },
    })
  );

  await prisma.cycle.update({
    where: { id: cycleId },
    data: { statementKey: key, statementHash: data.hash, statementGeneratedAt: new Date() },
  });

  return { key, verificationCode: data.verificationCode };
};

// Tentativa logo após o fechamento. Nunca desfaz o fechamento: se falhar, o PDF é gerado sob demanda no download.
const generateStatementAfterClose = async (userId, workspaceId, cycleId) => {
  try {
    await buildAndStoreStatement(userId, workspaceId, cycleId);
  } catch (error) {
    // StatementIntegrityError = alerta sério: o fechamento gravado não bate com os gastos
    if (error instanceof StatementIntegrityError) {
      logger.error({ message: 'Extrato não conciliou com o fechamento', cycleId, details: error.details });
    } else {
      logger.error(error);
    }
  }
};

// (re)gera o extrato de um ciclo fechado, por exemplo se a geração automática falhou
const regenerateCycleStatement = async (userId, cycleId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const { verificationCode } = await buildAndStoreStatement(userId, workspaceId, cycleId);
    return { verificationCode };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof StatementIntegrityError) {
      logger.error({ message: 'Extrato não conciliou com o fechamento', cycleId, details: error.details });
      throw new ApiError(
        httpStatus.INTERNAL_SERVER_ERROR,
        'O extrato não bate com o fechamento gravado, então não foi emitido. Verifique os lançamentos do ciclo.'
      );
    }
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível gerar o extrato do ciclo.');
  }
};

// Link assinado do PDF. O que fica gravado no ciclo é a CHAVE do arquivo (statementKey): um link assinado expira
// (no máximo 7 dias), então ele é gerado a cada consulta. Assinar é um cálculo local, sem chamada de rede.
// Falha ao assinar nunca derruba a tela: devolve null.
const signStatementUrl = async ({ statementKey, startDate }) => {
  if (!statementKey) return null;
  try {
    return await getSignedUrl(
      s3Client,
      new GetObjectCommand({
        Bucket: config.awsBucketName,
        Key: statementKey,
        ResponseContentType: 'application/pdf',
        ResponseContentDisposition: `attachment; filename="fechamento-${startDate.toISOString().slice(0, 10)}.pdf"`,
      }),
      { expiresIn: STATEMENT_LINK_TTL }
    );
  } catch (error) {
    logger.error(error);
    return null;
  }
};

// link para baixar o PDF; se ainda não existir (a geração automática falhou), gera na hora
const getCycleStatementUrl = async (userId, cycleId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const cycle = await prisma.cycle.findFirst({
      where: { id: cycleId, workspaceId },
      select: { status: true, statementKey: true, startDate: true },
    });
    if (!cycle) throw new ApiError(httpStatus.NOT_FOUND, 'Ciclo não encontrado.');
    if (cycle.status !== 'CLOSED') throw new ApiError(httpStatus.CONFLICT, 'O extrato só existe para ciclos fechados.');

    const statementKey = cycle.statementKey || (await buildAndStoreStatement(userId, workspaceId, cycleId)).key;
    return { url: await signStatementUrl({ statementKey, startDate: cycle.startDate }) };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof StatementIntegrityError) {
      logger.error({ message: 'Extrato não conciliou com o fechamento', cycleId, details: error.details });
      throw new ApiError(
        httpStatus.INTERNAL_SERVER_ERROR,
        'O extrato não bate com o fechamento gravado, então não foi emitido. Verifique os lançamentos do ciclo.'
      );
    }
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível obter o extrato do ciclo.');
  }
};

// ───────────── ciclos ─────────────

const getCurrentCycle = async (userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const cycle = await syncCurrentCycle(userId, workspaceId);
    return pickCycle(cycle);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar o ciclo atual.');
  }
};

const getCycleSummary = async (userId, cycleId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const cycle = await prisma.cycle.findFirst({ where: { id: cycleId, workspaceId }, include: closedCycleInclude });
    if (!cycle) throw new ApiError(httpStatus.NOT_FOUND, 'Ciclo não encontrado.');

    // ciclo aberto recalcula o rateio (precisa das exclusões); o fechado só lê a foto congelada
    const isOpen = cycle.status === 'OPEN';
    const expenses = await prisma.expense.findMany({
      where: { cycleId, workspaceId },
      select: isOpen ? expenseSplitSelect : expenseTotalsSelect,
    });

    if (isOpen) return await buildOpenSummary(cycle, expenses, workspaceId);
    return { ...buildClosedSummary(cycle, expenses), statementUrl: await signStatementUrl(cycle) };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar o resumo do ciclo.');
  }
};

const getClosedCycles = async (userId, limit = 24) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const cycles = await prisma.cycle.findMany({
      where: { workspaceId, status: 'CLOSED' },
      orderBy: { startDate: 'desc' },
      take: Number(limit),
      include: closedCycleInclude,
    });
    if (cycles.length === 0) return [];

    const expenses = await prisma.expense.findMany({
      where: { workspaceId, cycleId: { in: cycles.map((cycle) => cycle.id) } },
      select: expenseTotalsSelect,
    });

    return await Promise.all(
      cycles.map(async (cycle) => ({
        ...buildClosedSummary(
          cycle,
          expenses.filter((expense) => expense.cycleId === cycle.id)
        ),
        statementUrl: await signStatementUrl(cycle),
      }))
    );
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar o histórico de ciclos.');
  }
};

const closeCycle = async (userId, cycleId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const cycle = await prisma.cycle.findFirst({ where: { id: cycleId, workspaceId } });
    if (!cycle) throw new ApiError(httpStatus.NOT_FOUND, 'Ciclo não encontrado.');
    if (cycle.status === 'CLOSED') throw new ApiError(httpStatus.CONFLICT, 'Este ciclo já está fechado.');

    if (getTodayInBrazil() < cycle.endDate) {
      throw new ApiError(
        httpStatus.CONFLICT,
        `O ciclo só pode ser fechado a partir do dia ${formatDayMonth(cycle.endDate)}.`
      );
    }

    await prisma.$transaction(
      async (tx) => {
        // trava o ciclo: se outra requisição fechou primeiro, count = 0
        const locked = await tx.cycle.updateMany({
          where: { id: cycleId, workspaceId, status: 'OPEN' },
          data: { status: 'CLOSED', closedAt: new Date() },
        });
        if (locked.count === 0) throw new ApiError(httpStatus.CONFLICT, 'Este ciclo já está fechado.');

        const expenses = await tx.expense.findMany({ where: { cycleId, workspaceId }, select: expenseSplitSelect });
        if (expenses.length === 0) {
          throw new ApiError(httpStatus.NOT_ACCEPTABLE, 'Não há gastos neste ciclo para fechar.');
        }

        const balances = await computeLiveBalances(tx, workspaceId, expenses);
        const transfers = suggestTransfers(balances);

        await tx.cycleParticipant.createMany({
          data: balances.map((balance) => ({
            cycleId,
            professionalId: balance.professionalId,
            paidCents: balance.paidCents,
            shareCents: balance.shareCents,
            balanceCents: balance.balanceCents,
          })),
        });

        if (transfers.length > 0) {
          await tx.settlement.createMany({
            data: transfers.map((transfer) => ({
              cycleId,
              fromId: transfer.fromId,
              toId: transfer.toId,
              amountCents: transfer.amountCents,
            })),
          });
        }
      },
      { timeout: 15000 }
    );

    // fora da transação: upload ao S3 não pode estourar o timeout nem desfazer o fechamento
    await generateStatementAfterClose(userId, workspaceId, cycleId);

    return await getCycleSummary(userId, cycleId);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível fechar o ciclo.');
  }
};

// ───────────── caixa ─────────────

const getCashbox = async (userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    return await getOrCreateCashbox(userId, workspaceId);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar o caixa.');
  }
};

// ───────────── gastos ─────────────

const getExpenses = async (userId, { cycleId, paidById, categoryId }) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const expenses = await prisma.expense.findMany({
      where: {
        workspaceId,
        cycleId,
        ...(paidById && { paidById }),
        ...(categoryId && { categoryId }),
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      include: expenseInclude,
    });

    return expenses.map(withExcluded);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar os gastos.');
  }
};

const createExpense = async (userId, body) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const date = parseDateOnly(body.date);
    const cycle = await getOrCreateCycleByDate(userId, workspaceId, date);
    assertCycleOpen(cycle);

    await assertProfessional(workspaceId, body.paidById);
    await assertCategory(workspaceId, body.categoryId);
    const excludedIds = await assertExclusions(workspaceId, body.excludedIds);

    const expense = await prisma.expense.create({
      data: {
        description: body.description,
        amountCents: body.amountCents,
        date,
        userId,
        workspaceId,
        cycleId: cycle.id,
        paidById: body.paidById,
        categoryId: body.categoryId,
        exclusions: toCreateExclusions(excludedIds),
      },
      include: expenseInclude,
    });

    return withExcluded(expense);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível registrar o gasto.');
  }
};

const updateExpense = async (userId, expenseId, body) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const existing = await prisma.expense.findFirst({ where: { id: expenseId, workspaceId }, include: { cycle: true } });
    if (!existing) throw new ApiError(httpStatus.NOT_FOUND, 'Lançamento não encontrado.');
    if (existing.cycle.status === 'CLOSED') {
      throw new ApiError(httpStatus.CONFLICT, 'Este lançamento pertence a um ciclo fechado e não pode ser alterado.');
    }

    const date = parseDateOnly(body.date);
    const cycle = await getOrCreateCycleByDate(userId, workspaceId, date);
    assertCycleOpen(cycle);

    // só revalida quem pagou/categoria se mudaram (lançamentos antigos podem ter inativos)
    if (body.paidById !== existing.paidById) await assertProfessional(workspaceId, body.paidById);
    if (body.categoryId !== existing.categoryId) await assertCategory(workspaceId, body.categoryId);

    // undefined = não mexe nas exclusões
    const excludedIds = body.excludedIds === undefined ? undefined : await assertExclusions(workspaceId, body.excludedIds);

    const update = prisma.expense.update({
      where: { id: expenseId },
      data: {
        description: body.description,
        amountCents: body.amountCents,
        date,
        cycleId: cycle.id,
        paidById: body.paidById,
        categoryId: body.categoryId,
        ...(excludedIds !== undefined && { exclusions: toCreateExclusions(excludedIds) }),
      },
      include: expenseInclude,
    });

    if (excludedIds === undefined) return withExcluded(await update);

    // substitui a lista: apaga as antigas e cria as novas, atomicamente
    const [, expense] = await prisma.$transaction([prisma.expenseExclusion.deleteMany({ where: { expenseId } }), update]);
    return withExcluded(expense);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível atualizar o gasto.');
  }
};

const deleteExpense = async (userId, expenseId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const existing = await prisma.expense.findFirst({ where: { id: expenseId, workspaceId }, include: { cycle: true } });
    if (!existing) throw new ApiError(httpStatus.NOT_FOUND, 'Lançamento não encontrado.');
    assertCycleOpen(existing.cycle);

    await prisma.expense.delete({ where: { id: expenseId } }); // as exclusões saem junto (onDelete: Cascade)
    return true;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível excluir o gasto.');
  }
};

// ───────────── categorias ─────────────

const getCategories = async (userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    return await prisma.category.findMany({
      where: { workspaceId },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
      select: categorySelect,
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar as categorias.');
  }
};

const createCategory = async (userId, { name, type }) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    await assertCategoryNameAvailable(workspaceId, name);
    return await prisma.category.create({ data: { userId, workspaceId, name, type }, select: categorySelect });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível criar a categoria.');
  }
};

const updateCategory = async (userId, categoryId, body) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const existing = await prisma.category.findFirst({ where: { id: categoryId, workspaceId }, select: { id: true } });
    if (!existing) throw new ApiError(httpStatus.NOT_FOUND, 'Categoria não encontrada.');

    if (body.name) await assertCategoryNameAvailable(workspaceId, body.name, categoryId);

    return await prisma.category.update({
      where: { id: categoryId },
      data: {
        ...(body.name !== undefined && { name: body.name }),
        ...(body.type !== undefined && { type: body.type }),
        ...(body.active !== undefined && { active: body.active }),
      },
      select: categorySelect,
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível atualizar a categoria.');
  }
};

// ───────────── custos fixos ─────────────

const getRecurring = async (userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const recurring = await prisma.recurringExpense.findMany({
      where: { workspaceId },
      orderBy: [{ active: 'desc' }, { description: 'asc' }],
      include: recurringInclude,
    });

    return recurring.map(withExcluded);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível carregar os custos fixos.');
  }
};

const createRecurring = async (userId, body) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    await assertCategory(workspaceId, body.categoryId);
    const defaultPaidById = await resolveDefaultPayer(workspaceId, body.defaultPaidById);
    const excludedIds = await assertExclusions(workspaceId, body.excludedIds);

    const recurring = await prisma.recurringExpense.create({
      data: {
        userId,
        workspaceId,
        description: body.description,
        amountCents: body.amountCents,
        dayOfMonth: body.dayOfMonth,
        categoryId: body.categoryId,
        defaultPaidById,
        exclusions: toCreateExclusions(excludedIds),
      },
      include: recurringInclude,
    });

    await syncCurrentCycle(userId, workspaceId); // já aparece no ciclo atual (com as exclusões copiadas)
    return withExcluded(recurring);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível criar o custo fixo.');
  }
};

const updateRecurring = async (userId, recurringId, body) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const existing = await prisma.recurringExpense.findFirst({ where: { id: recurringId, workspaceId } });
    if (!existing) throw new ApiError(httpStatus.NOT_FOUND, 'Custo fixo não encontrado.');

    let defaultPaidById; // undefined = não alterar
    if (body.defaultPaidById !== undefined) {
      const requested = normalizePayerId(body.defaultPaidById) || null;
      defaultPaidById =
        requested && requested === existing.defaultPaidById ? requested : await resolveDefaultPayer(workspaceId, requested);
    }

    if (body.categoryId && body.categoryId !== existing.categoryId) await assertCategory(workspaceId, body.categoryId);

    // undefined = não mexe nas exclusões (ex.: ativar/desativar manda só { active })
    const excludedIds = body.excludedIds === undefined ? undefined : await assertExclusions(workspaceId, body.excludedIds);

    const update = prisma.recurringExpense.update({
      where: { id: recurringId },
      data: {
        ...(body.description !== undefined && { description: body.description }),
        ...(body.amountCents !== undefined && { amountCents: body.amountCents }),
        ...(body.dayOfMonth !== undefined && { dayOfMonth: body.dayOfMonth }),
        ...(body.categoryId !== undefined && { categoryId: body.categoryId }),
        ...(defaultPaidById !== undefined && { defaultPaidById }),
        ...(body.active !== undefined && { active: body.active }),
        ...(excludedIds !== undefined && { exclusions: toCreateExclusions(excludedIds) }),
      },
      include: recurringInclude,
    });

    let recurring;
    if (excludedIds === undefined) {
      recurring = await update;
    } else {
      // substitui a lista: apaga as antigas e cria as novas, atomicamente
      [, recurring] = await prisma.$transaction([prisma.recurringExclusion.deleteMany({ where: { recurringId } }), update]);
    }

    // lançamentos já gerados não mudam; só entra no ciclo atual se ainda não existir
    await syncCurrentCycle(userId, workspaceId);
    return withExcluded(recurring);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível atualizar o custo fixo.');
  }
};

// ───────────── acertos ─────────────

const markSettlementPaid = async (userId, settlementId, paid) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    const settlement = await prisma.settlement.findFirst({
      where: { id: settlementId, cycle: { workspaceId } },
      select: { id: true },
    });
    if (!settlement) throw new ApiError(httpStatus.NOT_FOUND, 'Acerto não encontrado.');

    return await prisma.settlement.update({
      where: { id: settlementId },
      data: { paidAt: paid ? new Date() : null },
      select: { id: true, paidAt: true },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(error);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Não foi possível atualizar o acerto.');
  }
};

module.exports = {
  getCurrentCycle,
  getCycleSummary,
  getClosedCycles,
  closeCycle,
  getCycleStatementUrl,
  regenerateCycleStatement,
  getCashbox,
  getExpenses,
  createExpense,
  updateExpense,
  deleteExpense,
  getCategories,
  createCategory,
  updateCategory,
  getRecurring,
  createRecurring,
  updateRecurring,
  markSettlementPaid,
};
