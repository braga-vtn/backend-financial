const express = require('express');
const validate = require('../../middlewares/validate');
const auth = require('../../middlewares/auth');
const { workspaceValidation } = require('../../validations');
const { workspaceController } = require('../../controllers');

const router = express.Router();

router
  .get('/', auth('system'), workspaceController.list)
  .post('/', auth('system'), validate(workspaceValidation.create), workspaceController.create);

router
  .patch('/:workspaceId', auth('system'), validate(workspaceValidation.rename), workspaceController.rename)
  .delete('/:workspaceId', auth('system'), validate(workspaceValidation.remove), workspaceController.remove);

router.put('/:workspaceId/activate', auth('system'), validate(workspaceValidation.activate), workspaceController.activate);

module.exports = router;
