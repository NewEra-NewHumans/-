/* Dreamina 任务引擎（后台）：通用引擎见 gen-tasks-core.js，平台口径见 platforms/dreamina/meta.js。 */
(function (root) {
  'use strict';
  root.BAMDreaminaTasks = {
    createDreaminaTasks: deps => root.BAMGenTasks.createGenTasks('dreamina', deps)
  };
})(typeof globalThis === 'object' ? globalThis : this);
