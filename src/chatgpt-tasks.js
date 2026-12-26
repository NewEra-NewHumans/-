/* ChatGPT 任务引擎（后台）：通用引擎见 gen-tasks-core.js，平台口径见 platforms/chatgpt/meta.js。 */
(function (root) {
  'use strict';
  root.BAMChatgptTasks = {
    createChatgptTasks: deps => root.BAMGenTasks.createGenTasks('chatgpt', deps)
  };
})(typeof globalThis === 'object' ? globalThis : this);
