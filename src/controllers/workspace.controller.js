const httpStatus = require('http-status');
const catchAsync = require('../utils/catchAsync');
const { workspaceService } = require('../services');
const ApiError = require('../utils/ApiError');

const getUserId = (req) => {
  const { userId } = req.payload || {};
  if (!userId) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'User not identified');
  }

  return userId;
};

const list = catchAsync(async (req, res) => {
  const data = await workspaceService.listWorkspaces(getUserId(req));
  res.status(httpStatus.OK).send(data);
});

const create = catchAsync(async (req, res) => {
  const data = await workspaceService.createWorkspace(getUserId(req), req.body.name);
  res.status(httpStatus.CREATED).send(data);
});

const rename = catchAsync(async (req, res) => {
  const data = await workspaceService.renameWorkspace(getUserId(req), req.params.workspaceId, req.body.name);
  res.status(httpStatus.OK).send(data);
});

const activate = catchAsync(async (req, res) => {
  const data = await workspaceService.activateWorkspace(getUserId(req), req.params.workspaceId);
  res.status(httpStatus.OK).send(data);
});

const remove = catchAsync(async (req, res) => {
  const data = await workspaceService.removeWorkspace(getUserId(req), req.params.workspaceId);
  res.status(httpStatus.OK).send(data);
});

module.exports = {
  list,
  create,
  rename,
  activate,
  remove,
};
