/* Dreamina 单任务执行（后台）：通用执行器见 gen-runner-core.js，选择器见 dreamina-page-lib.js。 */
(function (root) {
  'use strict';
  root.BAMDreaminaRunner = {
    createDreaminaRunner: api => root.BAMGenRunner.createGenRunner('dreamina', api)
  };
})(typeof globalThis === 'object' ? globalThis : this);
