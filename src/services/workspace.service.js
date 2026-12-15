const httpStatus = require('http-status');
const { PrismaClient } = require('@prisma/client');
const ApiError = require('../utils/ApiError');

const prisma = new PrismaClient();

const DEFAULT_NAME = 'Principal';
const CASHBOX_NAME = 'Caixa';

// Todo workspace nasce com o seu Caixa (profissional "invisível", isCashbox = true).
// Receba `tx` (ou prisma) para rodar na mesma transação da criação do workspace.
const createWithCashbox = async (db, ownerId, name) => {
  const workspace = await db.workspace.create({ data: { name, ownerId }, select: { id: true, name: true } });

  await db.professional.create({
    data: { name: CASHBOX_NAME, isCashbox: true, userId: ownerId, workspaceId: workspace.id },
  });

  return workspace;
};

// SEMPRE DENTRO DE UM TRY/CATCH COM IF PARA ERROS
// (ApiError é repassado como está; só erros inesperados viram 500)
const rethrow = (error, message) => {
  if (error instanceof ApiError) throw error;
  throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, message);
};

const findOwned = async (db, userId, workspaceId) => {
  const workspace = await db.workspace.findFirst({ where: { id: workspaceId, ownerId: userId } });
  if (!workspace) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Workspace not found');
  }
  return workspace;
};

/**
 * USE ESTA FUNÇÃO EM TODA CONSULTA DO SISTEMA.
 * O workspace vem SEMPRE do banco (User.activeWorkspaceId), nunca do cliente.
 *
 *   const workspaceId = await workspaceService.getActiveWorkspaceId(userId);
 *   prisma.expense.findMany({ where: { workspaceId, cycleId } });
 *   prisma.expense.create({ data: { ...dados, userId, workspaceId } });
 */
const getActiveWorkspaceId = async (userId) => {
  try {
    const user = await prisma.user.findUnique({
      where: { clerkId: userId },
      select: { activeWorkspaceId: true },
    });

    if (!user) {
      throw new ApiError(httpStatus.UNAUTHORIZED, 'User not found');
    }

    if (user.activeWorkspaceId) return user.activeWorkspaceId;

    // fallback: usuário sem workspace ativo -> pega o primeiro ou cria o padrão
    const first = await prisma.workspace.findFirst({ where: { ownerId: userId }, orderBy: { createdAt: 'asc' } });
    const workspace = first || (await prisma.$transaction((tx) => createWithCashbox(tx, userId, DEFAULT_NAME)));

    await prisma.user.update({ where: { clerkId: userId }, data: { activeWorkspaceId: workspace.id } });
    return workspace.id;
  } catch (error) {
    return rethrow(error, 'An error occurred during get active workspace');
  }
};

const listWorkspaces = async (userId) => {
  try {
    const activeId = await getActiveWorkspaceId(userId);
    const workspaces = await prisma.workspace.findMany({
      where: { ownerId: userId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true },
    });
    return { activeId, workspaces };
  } catch (error) {
    return rethrow(error, 'An error occurred during list workspaces');
  }
};

// Cria e já seleciona o novo workspace. Chame também no cadastro de usuário novo.
const createWorkspace = async (userId, name) => {
  try {
    if (!name || !name.trim()) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Workspace name is required');
    }

    const workspace = await prisma.$transaction(async (tx) => {
      const created = await createWithCashbox(tx, userId, name.trim());
      await tx.user.update({ where: { clerkId: userId }, data: { activeWorkspaceId: created.id } });
      return created;
    });

    return { activeId: workspace.id, workspace };
  } catch (error) {
    return rethrow(error, 'An error occurred during create workspace');
  }
};

const renameWorkspace = async (userId, workspaceId, name) => {
  try {
    await findOwned(prisma, userId, workspaceId);
    const workspace = await prisma.workspace.update({
      where: { id: workspaceId },
      data: { name: name.trim() },
      select: { id: true, name: true },
    });
    return { workspace };
  } catch (error) {
    return rethrow(error, 'An error occurred during rename workspace');
  }
};

const activateWorkspace = async (userId, workspaceId) => {
  try {
    await findOwned(prisma, userId, workspaceId);
    await prisma.user.update({ where: { clerkId: userId }, data: { activeWorkspaceId: workspaceId } });
    return { activeId: workspaceId };
  } catch (error) {
    return rethrow(error, 'An error occurred during activate workspace');
  }
};

const getCurrent = async (db, userId) => {
  const user = await db.user.findUnique({ where: { clerkId: userId }, select: { activeWorkspaceId: true } });
  return user ? user.activeWorkspaceId : null;
};

// Apaga o workspace e TODOS os dados dele. Não permite apagar o último.
const removeWorkspace = async (userId, workspaceId) => {
  try {
    const activeId = await prisma.$transaction(
      async (tx) => {
        await findOwned(tx, userId, workspaceId);

        const others = await tx.workspace.findMany({
          where: { ownerId: userId, id: { not: workspaceId } },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });

        if (others.length === 0) {
          throw new ApiError(httpStatus.BAD_REQUEST, 'You must keep at least one workspace');
        }

        const current = await getCurrent(tx, userId);
        const nextActive = current === workspaceId ? others[0].id : current;

        await tx.user.update({ where: { clerkId: userId }, data: { activeWorkspaceId: nextActive } });

        // ordem importa por causa dos onDelete: Restrict
        await tx.expense.deleteMany({ where: { workspaceId } }); // cascata: exclusões
        await tx.recurringExpense.deleteMany({ where: { workspaceId } }); // cascata: exclusões
        await tx.cycle.deleteMany({ where: { workspaceId } }); // cascata: participantes e acertos
        await tx.professional.deleteMany({ where: { workspaceId } });
        await tx.category.deleteMany({ where: { workspaceId } });
        await tx.workspace.delete({ where: { id: workspaceId } });

        return nextActive;
      },
      { timeout: 60000 }
    );

    return { activeId };
  } catch (error) {
    return rethrow(error, 'An error occurred during remove workspace');
  }
};

module.exports = {
  createWithCashbox,
  getActiveWorkspaceId,
  listWorkspaces,
  createWorkspace,
  renameWorkspace,
  activateWorkspace,
  removeWorkspace,
};
