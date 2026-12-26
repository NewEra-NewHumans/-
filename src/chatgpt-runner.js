/* ChatGPT 单任务执行（后台）：通用执行器见 gen-runner-core.js，选择器见 chatgpt-page-lib.js。 */
(function (root) {
  'use strict';
  root.BAMChatgptRunner = {
    createChatgptRunner: api => root.BAMGenRunner.createGenRunner('chatgpt', api)
  };
})(typeof globalThis === 'object' ? globalThis : this);
