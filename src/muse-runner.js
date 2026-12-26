/* Muse 单任务执行（后台）：通用执行器见 gen-runner-core.js，选择器见 muse-page-lib.js。 */
(function (root) {
  'use strict';
  root.BAMMuseRunner = {
    createMuseRunner: api => root.BAMGenRunner.createGenRunner('muse', api)
  };
})(typeof globalThis === 'object' ? globalThis : this);
