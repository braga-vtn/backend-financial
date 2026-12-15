const Joi = require('joi');

const name = Joi.string().trim().min(1).max(60).required();
const workspaceId = Joi.string().required();

const create = {
  body: Joi.object().keys({
    name,
  }),
};

const rename = {
  params: Joi.object().keys({ workspaceId }),
  body: Joi.object().keys({ name }),
};

const activate = {
  params: Joi.object().keys({ workspaceId }),
};

const remove = {
  params: Joi.object().keys({ workspaceId }),
};

module.exports = {
  create,
  rename,
  activate,
  remove,
};
