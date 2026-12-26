/* Muse 任务引擎（后台）：通用引擎见 gen-tasks-core.js，平台口径见 platforms/muse/meta.js。 */
(function (root) {
  'use strict';
  root.BAMMuseTasks = {
    createMuseTasks: deps => root.BAMGenTasks.createGenTasks('muse', deps)
  };
})(typeof globalThis === 'object' ? globalThis : this);
