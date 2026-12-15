const httpStatus = require('http-status');
const { PrismaClient } = require('@prisma/client');
const ApiError = require('../utils/ApiError');
const { getActiveWorkspaceId } = require('./workspace.service');

const prisma = new PrismaClient();

/**
 * Busca o profissional garantindo que pertence ao workspace ativo do usuário.
 * Lança 404 se não existir, for de outro workspace/usuário ou for o Caixa
 * (o Caixa é invisível: não pode ser editado, inativado nem excluído por aqui).
 */
const findOwnedProfessional = async (id, workspaceId) => {
  const professional = await prisma.professional.findFirst({ where: { id, workspaceId, isCashbox: false } });
  if (!professional) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Professional not found');
  }
  return professional;
};

const getProfessionals = async ({ status = 'all', q = '' }, userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);

    const where = {
      isCashbox: false,
      workspaceId,
    };

    if (status === 'active') where.active = true;
    if (status === 'inactive') where.active = false;

    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { role: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
      ];
    }

    return await prisma.professional.findMany({
      where,
      orderBy: { name: 'asc' },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'It was not possible to list the professionals');
  }
};

const createProfessional = async ({ name, role, phone, pixKey }, userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);

    return await prisma.professional.create({
      data: { name, role, phone, pixKey, userId, workspaceId },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'It was not possible to create the professional');
  }
};

const updateProfessional = async (id, { name, role, phone, pixKey }, userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    await findOwnedProfessional(id, workspaceId);

    return await prisma.professional.update({
      where: { id },
      data: { name, role, phone, pixKey },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'It was not possible to update the professional');
  }
};

const toggleProfessionalStatus = async (id, active, userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    await findOwnedProfessional(id, workspaceId);

    return await prisma.professional.update({
      where: { id },
      data: {
        active,
        leftAt: active ? null : new Date(),
      },
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'It was not possible to change the professional status');
  }
};

const deleteProfessional = async (id, userId) => {
  try {
    const workspaceId = await getActiveWorkspaceId(userId);
    await findOwnedProfessional(id, workspaceId);

    await prisma.professional.delete({ where: { id } });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'It was not possible to delete the professional');
  }
};

module.exports = {
  getProfessionals,
  createProfessional,
  updateProfessional,
  toggleProfessionalStatus,
  deleteProfessional,
};
